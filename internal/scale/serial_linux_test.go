//go:build linux

package scale

import (
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// openPTY gives a pseudo-terminal: the test plays the scale on the master
// side while the reader opens the slave path like a real serial port.
func openPTY(t *testing.T) (*os.File, string) {
	t.Helper()
	fd, err := unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Skipf("no pseudo-terminals here: %v", err)
	}
	if err := unix.IoctlSetPointerInt(fd, unix.TIOCSPTLCK, 0); err != nil {
		t.Skipf("unlockpt: %v", err)
	}
	n, err := unix.IoctlGetInt(fd, unix.TIOCGPTN)
	if err != nil {
		t.Skipf("ptsname: %v", err)
	}
	m := os.NewFile(uintptr(fd), "ptmx")
	t.Cleanup(func() { m.Close() })
	return m, fmt.Sprintf("/dev/pts/%d", n)
}

func TestReadAnswersARequest(t *testing.T) {
	m, slave := openPTY(t)
	go func() {
		buf := make([]byte, 16)
		n, _ := m.Read(buf) // the till's request
		if strings.Contains(string(buf[:n]), "W") {
			m.Write([]byte("US,GS,+  1.230kg\r\n"))
			time.Sleep(50 * time.Millisecond)
			m.Write([]byte("ST,GS,+  1.234kg\r\n"))
		}
	}()
	r, err := readFrom(slave, 9600, `W\r`, 3*time.Second)
	if err != nil || r.WeightMilli != 1234 || !r.Stable {
		t.Fatalf("got %+v %v", r, err)
	}
}

func TestReadStreamingScaleThatNeverSettles(t *testing.T) {
	m, slave := openPTY(t)
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			default:
			}
			m.Write([]byte("US,GS,+  0.800kg\r\n"))
			time.Sleep(40 * time.Millisecond)
		}
	}()
	r, err := readFrom(slave, 9600, "", 500*time.Millisecond)
	if err != nil || r.WeightMilli != 800 || r.Stable {
		t.Fatalf("got %+v %v", r, err)
	}
}

func TestReadSilentScale(t *testing.T) {
	_, slave := openPTY(t)
	start := time.Now()
	if _, err := readFrom(slave, 9600, "", 300*time.Millisecond); err == nil {
		t.Fatal("a silent scale must be an error")
	}
	if time.Since(start) > 2*time.Second {
		t.Fatal("the reader must give up near its timeout")
	}
}

func TestOpenRefusesANonSerialFile(t *testing.T) {
	f, _ := os.CreateTemp(t.TempDir(), "x")
	f.Close()
	if _, err := openPort(f.Name(), 9600); err == nil {
		t.Fatal("a plain file is not a serial port")
	}
}
