//go:build linux

package printer

import (
	"errors"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

var linuxBauds = map[int]uint32{
	2400: unix.B2400, 4800: unix.B4800, 9600: unix.B9600, 19200: unix.B19200,
	38400: unix.B38400, 57600: unix.B57600, 115200: unix.B115200,
}

type serialDevice struct{ f *os.File }

// openSerial opens a Linux serial device raw (8N1, no echo, no line
// editing) at the chosen speed.
func openSerial(dev string, baud int) (Device, error) {
	speed, ok := linuxBauds[baud]
	if !ok {
		return nil, errors.New("unsupported port speed")
	}
	f, err := os.OpenFile(dev, os.O_RDWR|unix.O_NOCTTY|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	fd := int(f.Fd())
	t, err := unix.IoctlGetTermios(fd, unix.TCGETS)
	if err == nil {
		t.Iflag &^= unix.IGNBRK | unix.BRKINT | unix.PARMRK | unix.ISTRIP | unix.INLCR | unix.IGNCR | unix.ICRNL | unix.IXON
		t.Oflag &^= unix.OPOST
		t.Lflag &^= unix.ECHO | unix.ECHONL | unix.ICANON | unix.ISIG | unix.IEXTEN
		t.Cflag &^= unix.CSIZE | unix.PARENB | unix.CBAUD
		t.Cflag |= unix.CS8 | unix.CREAD | unix.CLOCAL | speed
		t.Ispeed, t.Ospeed = speed, speed
		err = unix.IoctlSetTermios(fd, unix.TCSETS, t)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return &serialDevice{f: f}, nil
}

func (d *serialDevice) Write(p []byte) (int, error) {
	_ = d.f.SetWriteDeadline(time.Now().Add(writeTimeout))
	return d.f.Write(p)
}
func (d *serialDevice) Close() error         { return d.f.Close() }
func (d *serialDevice) write(p []byte) error { _, err := d.Write(p); return err }
func (d *serialDevice) readByte(deadline time.Time) (byte, bool) {
	_ = d.f.SetReadDeadline(deadline)
	var b [1]byte
	if n, _ := d.f.Read(b[:]); n == 1 {
		return b[0], true
	}
	return 0, false
}
func (d *serialDevice) Status(wait time.Duration) (DeviceStatus, bool) { return askStatus(d, wait) }
