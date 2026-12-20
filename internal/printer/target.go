package printer

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

// Target strings (stored in the printer_target setting):
//
//	tcp://HOST:9100            network receipt printer (port 9100 if left out)
//	winprint://NAME            a printer installed in Windows (USB and most
//	                           others), sent raw ESC/POS through the Windows
//	                           print queue (v1.17)
//	serial://COM5?baud=9600    a cable or Bluetooth port on Windows (v1.17)
//	serial:///dev/ttyUSB0?baud=9600  the same on Linux (ttyUSB, ttyACM, rfcomm, ttyS)
//	file:///dev/usb/lp0        a USB printer on Linux
//	file://COM3                older spelling of serial://COM3, still read
//	(empty)                    printing off
type Target string

// Kinds of printer connection.
const (
	KindNetwork = "network"
	KindWindows = "windows"
	KindSerial  = "serial"
	KindUSB     = "usb"
)

// DefaultBaud is the speed most receipt printers ship with on their
// cable or Bluetooth port.
const DefaultBaud = 9600

// Spec is a parsed, checked target.
type Spec struct {
	Kind string
	Addr string // host:port, printer name, COMn, or device path
	Baud int    // serial only
}

var (
	comRe       = regexp.MustCompile(`^(?i)COM([1-9][0-9]{0,2})$`)
	linuxLpRe   = regexp.MustCompile(`^/dev/usb/lp[0-9]{1,2}$`)
	linuxTtyRe  = regexp.MustCompile(`^/dev/(ttyUSB|ttyACM|rfcomm|ttyS)[0-9]{1,3}$`)
	validBauds  = map[int]bool{2400: true, 4800: true, 9600: true, 19200: true, 38400: true, 57600: true, 115200: true}
	errNoTarget = errors.New("no printer is chosen")
)

// goos is runtime.GOOS, swappable in tests.
var goos = runtime.GOOS

// Enabled reports whether printing is switched on (a target is set).
func (t Target) Enabled() bool { return strings.TrimSpace(string(t)) != "" }

// Valid reports whether the target parses to a supported, safe address.
// Empty (printing off) is valid.
func (t Target) Valid() bool {
	if !t.Enabled() {
		return true
	}
	_, err := t.Parse()
	return err == nil
}

// Parse checks the target strictly. v1.17: device paths must match a
// whole printer device name. The old check only looked at the start, so on
// Windows "file://COM1/../pos.db" could point a test print at the shop's
// own database.
func (t Target) Parse() (Spec, error) {
	s := strings.TrimSpace(string(t))
	if s == "" {
		return Spec{}, errNoTarget
	}
	bad := func() (Spec, error) { return Spec{}, fmt.Errorf("unsupported printer target %q", s) }
	switch {
	case strings.HasPrefix(s, "tcp://"):
		addr := strings.TrimSuffix(strings.TrimPrefix(s, "tcp://"), "/")
		if _, _, err := net.SplitHostPort(addr); err != nil {
			addr = net.JoinHostPort(strings.Trim(addr, "[]"), "9100")
		}
		host, port, err := net.SplitHostPort(addr)
		if err != nil || host == "" || strings.ContainsAny(host, "/?#@ \\") {
			return bad()
		}
		if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
			return bad()
		}
		return Spec{Kind: KindNetwork, Addr: net.JoinHostPort(host, port)}, nil
	case strings.HasPrefix(s, "winprint://"):
		if goos != "windows" {
			return bad()
		}
		name, err := url.PathUnescape(strings.TrimPrefix(s, "winprint://"))
		if err != nil || strings.TrimSpace(name) == "" || len(name) > 220 {
			return bad()
		}
		for _, r := range name {
			if unicode.IsControl(r) {
				return bad()
			}
		}
		return Spec{Kind: KindWindows, Addr: name}, nil
	case strings.HasPrefix(s, "serial://"):
		rest := strings.TrimPrefix(s, "serial://")
		dev, query, _ := strings.Cut(rest, "?")
		baud := DefaultBaud
		if query != "" {
			q, err := url.ParseQuery(query)
			if err != nil {
				return bad()
			}
			if b := q.Get("baud"); b != "" {
				n, err := strconv.Atoi(b)
				if err != nil || !validBauds[n] {
					return bad()
				}
				baud = n
			}
		}
		if dev, ok := serialDevicePath(dev); ok {
			return Spec{Kind: KindSerial, Addr: dev, Baud: baud}, nil
		}
		return bad()
	case strings.HasPrefix(s, "file://"):
		path := strings.TrimPrefix(s, "file://")
		if goos == "windows" && comRe.MatchString(path) {
			return Spec{Kind: KindSerial, Addr: strings.ToUpper(path), Baud: DefaultBaud}, nil
		}
		if goos != "windows" && linuxLpRe.MatchString(path) {
			return Spec{Kind: KindUSB, Addr: path}, nil
		}
		return bad()
	}
	return bad()
}

// serialDevicePath accepts COMn on Windows and the usual serial device names
// on Linux, nothing else.
func serialDevicePath(dev string) (string, bool) {
	if goos == "windows" {
		if comRe.MatchString(dev) {
			return strings.ToUpper(dev), true
		}
		return "", false
	}
	if linuxTtyRe.MatchString(dev) {
		return dev, true
	}
	return "", false
}

// NormalizeTarget tidies what an owner typed: "192.168.1.200" or
// "192.168.1.200:9100" become tcp://192.168.1.200:9100, and "COM5" becomes
// serial://COM5?baud=9600 on Windows. Anything else is returned trimmed.
func NormalizeTarget(s string) Target {
	s = strings.TrimSpace(s)
	if s == "" || strings.Contains(s, "://") {
		return Target(s)
	}
	if goos == "windows" && comRe.MatchString(s) {
		return SerialTarget(strings.ToUpper(s), DefaultBaud)
	}
	host := s
	if h, _, err := net.SplitHostPort(s); err == nil {
		host = h
	}
	if net.ParseIP(host) != nil || hostnameRe.MatchString(host) {
		t := NetworkTarget(s)
		if sp, err := t.Parse(); err == nil {
			return NetworkTarget(sp.Addr)
		}
	}
	return Target(s)
}

var hostnameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$`)

// NetworkTarget, WindowsTarget and SerialTarget build target strings.
func NetworkTarget(hostPort string) Target { return Target("tcp://" + hostPort) }
func WindowsTarget(name string) Target     { return Target("winprint://" + url.PathEscape(name)) }
func SerialTarget(dev string, baud int) Target {
	if baud <= 0 {
		baud = DefaultBaud
	}
	return Target(fmt.Sprintf("serial://%s?baud=%d", dev, baud))
}

// Describe says in plain words which printer a target is.
func (t Target) Describe() string {
	if !t.Enabled() {
		return "No printer chosen"
	}
	sp, err := t.Parse()
	if err != nil {
		return "Printer address not understood"
	}
	switch sp.Kind {
	case KindNetwork:
		return "Network printer at " + sp.Addr
	case KindWindows:
		return sp.Addr
	case KindSerial:
		return "Printer on port " + sp.Addr
	case KindUSB:
		return "USB printer " + sp.Addr
	}
	return string(t)
}

// Device is an open connection to a printer.
type Device interface {
	// Write sends bytes, giving up after the device's time limit.
	Write(p []byte) (int, error)
	// Close finishes the job (for the Windows queue: hands it over and
	// waits briefly to see it go through).
	Close() error
	// Status asks the printer how it is (paper, lid). ok=false when the
	// printer can't be asked or didn't answer.
	Status(wait time.Duration) (st DeviceStatus, ok bool)
}

// DeviceStatus is what a printer reported about itself.
type DeviceStatus struct {
	PaperOut  bool
	CoverOpen bool
	Offline   bool
	Error     bool
	Detail    string
}

// Problem returns the plain reason this status stops printing ("" = fine).
func (s DeviceStatus) Problem() string {
	switch {
	case s.PaperOut:
		return "The printer is out of paper."
	case s.CoverOpen:
		return "The printer's lid is open."
	case s.Offline:
		return "The printer is switched off or offline."
	case s.Error:
		if s.Detail != "" {
			return "The printer reports a problem: " + s.Detail + "."
		}
		return "The printer reports a problem, such as a paper jam."
	}
	return ""
}

// HandsOff errors mean a person has to do something at the printer before
// printing can work; retrying straight away only wastes the attempts.
type HandsOff struct{ Msg string }

func (e *HandsOff) Error() string { return e.Msg }

// Open connects to the printer.
func (t Target) Open() (Device, error) {
	sp, err := t.Parse()
	if err != nil {
		return nil, err
	}
	switch sp.Kind {
	case KindNetwork:
		return openNetwork(sp.Addr)
	case KindWindows:
		return openWindowsPrinter(sp.Addr)
	case KindSerial:
		return openSerial(sp.Addr, sp.Baud)
	case KindUSB:
		return openDeviceFile(sp.Addr)
	}
	return nil, fmt.Errorf("unsupported printer target %q", string(t))
}

// One printer is one physical device: the queue of every shop on this
// till, the test page and the drawer all take turns on it. Serial ports
// on Windows and most network printers accept only one connection.
var (
	deviceLocksMu sync.Mutex
	deviceLocks   = map[string]*sync.Mutex{}
)

func lockDevice(t Target) func() {
	key := strings.ToLower(strings.TrimSpace(string(t)))
	if sp, err := t.Parse(); err == nil {
		key = sp.Kind + "|" + strings.ToLower(sp.Addr)
	}
	deviceLocksMu.Lock()
	m, ok := deviceLocks[key]
	if !ok {
		m = &sync.Mutex{}
		deviceLocks[key] = m
	}
	deviceLocksMu.Unlock()
	m.Lock()
	return m.Unlock
}
