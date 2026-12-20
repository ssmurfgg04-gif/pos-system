//go:build windows

package printer

import (
	"errors"
	"time"

	"golang.org/x/sys/windows"
)

// DCB flag bits (winbase.h): binary mode, DTR and RTS held on.
const (
	dcbBinary    = 0x00000001
	dcbDtrEnable = 0x00000010
	dcbRtsEnable = 0x00001000
)

type serialDevice struct{ h windows.Handle }

// openSerial opens COMn the way Windows needs for every port number:
// "\\.\COM10" (plain "COM10" only works up to COM9, and Bluetooth printers
// often get COM10 or higher). It sets the speed, 8 data bits, no parity,
// one stop bit, and time limits so a printer that is switched off can't
// hold the queue forever.
func openSerial(port string, baud int) (Device, error) {
	path, err := windows.UTF16PtrFromString(`\\.\` + port)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(path, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		return nil, err
	}
	var dcb windows.DCB
	dcb.DCBlength = uint32(unsafeSizeofDCB)
	if err := windows.GetCommState(h, &dcb); err != nil {
		windows.CloseHandle(h)
		return nil, err
	}
	dcb.BaudRate = uint32(baud)
	dcb.ByteSize = 8
	dcb.Parity = 0   // NOPARITY
	dcb.StopBits = 0 // ONESTOPBIT
	dcb.Flags = dcbBinary | dcbDtrEnable | dcbRtsEnable
	if err := windows.SetCommState(h, &dcb); err != nil {
		windows.CloseHandle(h)
		return nil, err
	}
	to := windows.CommTimeouts{
		ReadIntervalTimeout:         0xFFFFFFFF, // return what is there...
		ReadTotalTimeoutMultiplier:  0xFFFFFFFF, // ...or wait up to the
		ReadTotalTimeoutConstant:    300,        // constant for one byte
		WriteTotalTimeoutMultiplier: 2,
		WriteTotalTimeoutConstant:   uint32(writeTimeout / time.Millisecond),
	}
	if err := windows.SetCommTimeouts(h, &to); err != nil {
		windows.CloseHandle(h)
		return nil, err
	}
	return &serialDevice{h: h}, nil
}

func (d *serialDevice) Write(p []byte) (int, error) {
	total := 0
	for total < len(p) {
		var n uint32
		if err := windows.WriteFile(d.h, p[total:], &n, nil); err != nil {
			return total, err
		}
		if n == 0 {
			return total, errors.New("the printer stopped taking data (time limit reached)")
		}
		total += int(n)
	}
	return total, nil
}

func (d *serialDevice) Close() error { return windows.CloseHandle(d.h) }

func (d *serialDevice) write(p []byte) error { _, err := d.Write(p); return err }

func (d *serialDevice) readByte(deadline time.Time) (byte, bool) {
	for time.Now().Before(deadline) {
		var b [1]byte
		var n uint32
		if err := windows.ReadFile(d.h, b[:], &n, nil); err != nil {
			return 0, false
		}
		if n == 1 {
			return b[0], true
		}
	}
	return 0, false
}

func (d *serialDevice) Status(wait time.Duration) (DeviceStatus, bool) { return askStatus(d, wait) }
