package printer

import (
	"net"
	"time"
)

// Time limits for one receipt. A printer that stops reading (lid open,
// paper out on some models) used to hold the queue for as long as the
// operating system let a send wait.
const (
	dialTimeout  = 4 * time.Second
	writeTimeout = 20 * time.Second
)

type netDevice struct{ c net.Conn }

func openNetwork(addr string) (Device, error) {
	c, err := net.DialTimeout("tcp", addr, dialTimeout)
	if err != nil {
		return nil, err
	}
	return &netDevice{c: c}, nil
}

func (d *netDevice) Write(p []byte) (int, error) {
	_ = d.c.SetWriteDeadline(time.Now().Add(writeTimeout))
	return d.c.Write(p)
}

func (d *netDevice) Close() error { return d.c.Close() }

func (d *netDevice) write(p []byte) error {
	_, err := d.Write(p)
	return err
}

func (d *netDevice) readByte(deadline time.Time) (byte, bool) {
	_ = d.c.SetReadDeadline(deadline)
	var b [1]byte
	n, err := d.c.Read(b[:])
	if n == 1 {
		return b[0], true
	}
	_ = err
	return 0, false
}

func (d *netDevice) Status(wait time.Duration) (DeviceStatus, bool) { return askStatus(d, wait) }
