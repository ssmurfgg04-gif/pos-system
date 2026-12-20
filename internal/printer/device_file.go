package printer

import (
	"os"
	"time"
)

// fileDevice is a Linux USB printer device (/dev/usb/lpN). The kernel
// driver gives no status back to us, so Status reports "unknown".
type fileDevice struct{ f *os.File }

func openDeviceFile(path string) (Device, error) {
	f, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		return nil, err
	}
	return &fileDevice{f: f}, nil
}

func (d *fileDevice) Write(p []byte) (int, error) {
	_ = d.f.SetWriteDeadline(time.Now().Add(writeTimeout))
	return d.f.Write(p)
}
func (d *fileDevice) Close() error                                 { return d.f.Close() }
func (d *fileDevice) Status(time.Duration) (DeviceStatus, bool) { return DeviceStatus{}, false }
