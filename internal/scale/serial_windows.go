//go:build windows

package scale

import (
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// devicePath turns COM12 into \\.\COM12 (needed from COM10 up).
func devicePath(p string) string { return `\\.\` + p }

type comPort struct{ h windows.Handle }

func openPort(path string, baud int) (port, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		return nil, fmt.Errorf("couldn't open the scale port (is another program using it?): %w", err)
	}
	var dcb windows.DCB
	dcb.DCBlength = uint32(unsafe.Sizeof(dcb))
	if err := windows.GetCommState(h, &dcb); err != nil {
		windows.CloseHandle(h)
		return nil, fmt.Errorf("that port is not a serial port: %w", err)
	}
	dcb.BaudRate = uint32(baud)
	dcb.ByteSize = 8
	dcb.Parity = windows.NOPARITY
	dcb.StopBits = windows.ONESTOPBIT
	// fBinary on; parity checking, flow control and abort-on-error off.
	dcb.Flags = 0x0001 | 0x0010 // fBinary | fDtrControl=DTR_CONTROL_ENABLE
	if err := windows.SetCommState(h, &dcb); err != nil {
		windows.CloseHandle(h)
		return nil, fmt.Errorf("couldn't set up the scale port: %w", err)
	}
	to := windows.CommTimeouts{ReadIntervalTimeout: 50, ReadTotalTimeoutConstant: 100, WriteTotalTimeoutConstant: 500}
	if err := windows.SetCommTimeouts(h, &to); err != nil {
		windows.CloseHandle(h)
		return nil, err
	}
	_ = windows.PurgeComm(h, windows.PURGE_RXCLEAR|windows.PURGE_TXCLEAR)
	return &comPort{h: h}, nil
}

func (p *comPort) Read(b []byte) (int, error) {
	var n uint32
	err := windows.ReadFile(p.h, b, &n, nil)
	return int(n), err
}

func (p *comPort) Write(b []byte) (int, error) {
	var n uint32
	err := windows.WriteFile(p.h, b, &n, nil)
	return int(n), err
}

func (p *comPort) Close() error { return windows.CloseHandle(p.h) }

func isTimeout(err error) bool { return errors.Is(err, windows.ERROR_TIMEOUT) }
