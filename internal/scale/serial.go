package scale

import (
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Reading is one weight from a scale wired to the till.
type Reading struct {
	WeightMilli int64  `json:"weightMilli"` // thousandths of a kg (grams)
	Stable      bool   `json:"stable"`
	Raw         string `json:"raw"`
}

// Bauds a till scale may use.
var Bauds = []int{1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200}

// ErrNoScale means no scale port is set on this till.
var ErrNoScale = errors.New("no scale is set up on this till; add its port in Settings")

// ErrUnsupported means this computer's system has no serial reader here.
var ErrUnsupported = errors.New("reading a scale is supported on Windows and Linux tills")

var (
	winPort   = regexp.MustCompile(`^COM[1-9][0-9]?$`)
	linuxPort = regexp.MustCompile(`^/dev/(ttyUSB[0-9]{1,2}|ttyACM[0-9]{1,2}|ttyS[0-9]{1,2}|serial/by-id/[A-Za-z0-9._:+-]{1,120})$`)
)

// ValidPort accepts only serial port names (COM3, /dev/ttyUSB0, …), so
// the setting can never point the till at another file.
func ValidPort(p string) bool {
	return winPort.MatchString(p) || (linuxPort.MatchString(p) && !strings.Contains(p, ".."))
}

// ValidBaud reports whether b is a supported speed.
func ValidBaud(b int) bool {
	for _, x := range Bauds {
		if x == b {
			return true
		}
	}
	return false
}

// weightRe finds "1.234 kg", "+  0512g", "1.2" in a line of scale output.
var weightRe = regexp.MustCompile(`([+-]?)\s*([0-9]+(?:[.,][0-9]+)?)\s*(kg|KG|Kg|g|G|lb|LB|oz|OZ)?`)

// ParseReading reads the newest weight in raw scale output. Most scales
// send lines like "ST,GS,+  1.234kg" (ST stable, US unstable) or
// "  1.234 kg"; a bare number is taken as kilograms.
func ParseReading(raw string) (Reading, error) {
	lines := strings.FieldsFunc(raw, func(r rune) bool { return r == '\r' || r == '\n' || r == 0x02 || r == 0x03 })
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		m := weightRe.FindAllStringSubmatch(line, -1)
		if len(m) == 0 {
			continue
		}
		last := m[len(m)-1]
		unit := strings.ToLower(last[3])
		if unit == "lb" || unit == "oz" {
			return Reading{Raw: line}, errors.New("the scale is set to pounds; set it to kilograms")
		}
		v, err := strconv.ParseFloat(strings.ReplaceAll(last[2], ",", "."), 64)
		if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
			continue
		}
		if last[1] == "-" && v > 0 {
			return Reading{Raw: line}, errors.New("the scale reads below zero; zero it and weigh again")
		}
		var milli int64
		if unit == "g" {
			milli = int64(math.Round(v))
		} else {
			milli = int64(math.Round(v * 1000))
		}
		up := strings.ToUpper(line)
		stable := !strings.HasPrefix(up, "US") && !strings.Contains(up, "?") && !strings.Contains(up, "MOTION")
		return Reading{WeightMilli: milli, Stable: stable, Raw: line}, nil
	}
	return Reading{Raw: strings.TrimSpace(raw)}, errors.New("the scale sent no weight; check its cable and that it is switched on")
}

// Read asks the scale on port for a weight. request is sent first (many
// scales answer "W\r" or "P"); leave it empty for a scale that sends its
// weight all the time. It waits up to timeout for a weight.
func Read(port string, baud int, request string, timeout time.Duration) (Reading, error) {
	if port == "" {
		return Reading{}, ErrNoScale
	}
	if !ValidPort(port) {
		return Reading{}, errors.New("the scale port must be like COM3 or /dev/ttyUSB0")
	}
	if !ValidBaud(baud) {
		return Reading{}, errors.New("the scale speed (baud) isn't one scales use")
	}
	return readFrom(devicePath(port), baud, request, timeout)
}

// readFrom opens path, sends request and collects output until a weight
// line arrives or timeout passes. Tests call it with a pseudo-terminal.
func readFrom(path string, baud int, request string, timeout time.Duration) (Reading, error) {
	p, err := openPort(path, baud)
	if err != nil {
		return Reading{}, err
	}
	defer p.Close()
	if request != "" {
		if _, err := p.Write([]byte(unescape(request))); err != nil {
			return Reading{}, errors.New("couldn't send to the scale: " + err.Error())
		}
	}
	deadline := time.Now().Add(timeout)
	var buf []byte
	chunk := make([]byte, 256)
	var last Reading
	var lastErr error = errors.New("the scale didn't answer; check its cable, port and speed")
	for time.Now().Before(deadline) {
		n, rerr := p.Read(chunk)
		if n > 0 {
			buf = append(buf, chunk[:n]...)
			if len(buf) > 4096 {
				buf = buf[len(buf)-4096:]
			}
			// Only whole lines count; a scale that ends lines with
			// nothing is read at the deadline below.
			s := string(buf)
			if cut := strings.LastIndexAny(s, "\r\n\x03"); cut > 0 {
				r, perr := ParseReading(s[:cut])
				if perr == nil {
					last, lastErr = r, nil
					if r.Stable {
						return r, nil
					}
				} else {
					lastErr = perr
				}
			}
		}
		if rerr != nil && n == 0 && !isTimeout(rerr) {
			return Reading{}, errors.New("couldn't read the scale: " + rerr.Error())
		}
	}
	if lastErr == nil {
		return last, nil // only unstable readings came: the till shows it as moving
	}
	if len(buf) > 0 {
		if r, perr := ParseReading(string(buf)); perr == nil {
			return r, nil
		}
	}
	return Reading{}, lastErr
}

// unescape turns the setting's \r, \n and \x05 into bytes.
func unescape(s string) string {
	r := strings.NewReplacer(`\r`, "\r", `\n`, "\n", `\x05`, "\x05", `\x02`, "\x02")
	return r.Replace(s)
}

// port is the small part of an open serial port the reader uses.
type port interface {
	Read([]byte) (int, error)
	Write([]byte) (int, error)
	Close() error
}
