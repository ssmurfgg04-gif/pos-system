package printer

import (
	"time"
)

// ESC/POS real-time status (DLE EOT n). Printers answer these even while
// they are stopped, one byte each. Bits 1 and 4 are always 1 and bits 0
// and 7 always 0, which is how a real answer is told from stray bytes.
var statusQueries = [][]byte{
	{0x10, 0x04, 0x01}, // printer: bit 3 = offline
	{0x10, 0x04, 0x02}, // offline cause: bit 2 = lid open, bit 5 = stopped for paper, bit 6 = error
	{0x10, 0x04, 0x04}, // paper sensor: bits 5+6 = paper end
}

func validStatusByte(b byte) bool { return b&0x93 == 0x12 }

// byteReader is a device that can read back what the printer answers.
type byteReader interface {
	write(p []byte) error
	readByte(deadline time.Time) (byte, bool)
}

// askStatus sends the three queries and reads the answers. ok=false when
// the printer didn't answer in time (many cheap printers never do).
func askStatus(d byteReader, wait time.Duration) (DeviceStatus, bool) {
	var st DeviceStatus
	deadline := time.Now().Add(wait)
	answered := 0
	for i, q := range statusQueries {
		if err := d.write(q); err != nil {
			return st, false
		}
		var got byte
		ok := false
		for !ok {
			b, more := d.readByte(deadline)
			if !more {
				break
			}
			if validStatusByte(b) {
				got, ok = b, true
			}
		}
		if !ok {
			break
		}
		answered++
		switch i {
		case 0:
			st.Offline = got&0x08 != 0
		case 1:
			st.CoverOpen = got&0x04 != 0
			if got&0x20 != 0 {
				st.PaperOut = true
			}
			if got&0x40 != 0 {
				st.Error = true
			}
		case 2:
			if got&0x60 == 0x60 {
				st.PaperOut = true
			}
		}
	}
	if answered == 0 {
		return DeviceStatus{}, false
	}
	// "offline" is also set by a lid or paper problem; report the cause.
	if st.PaperOut || st.CoverOpen || st.Error {
		st.Offline = false
	}
	return st, true
}
