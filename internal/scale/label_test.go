package scale

import (
	"testing"
	"time"
)

func TestFormatsAreChecked(t *testing.T) {
	good := []string{"21IIIIIWWWWWC", "22IIIIIPPPPPC", "2XIIIIIWWWWWC", "20IIIIPPPP"}
	for _, f := range good {
		if err := ValidateFormat(f); err != nil {
			t.Errorf("%s: %v", f, err)
		}
	}
	bad := []string{
		"IIIIIIWWWWWWC", // no prefix: every shelf barcode would match
		"21IIIIICWWWWW", // C not last
		"21IIWIIWWWWWC", // two weight groups
		"21IIIIIWWPPPC", // weight and price
		"21PPPPPPPPPPC", // no item code
		"21IIIII-WWWWC", // stray symbol
		"21IIW",         // too short
	}
	for _, f := range bad[1:] {
		if err := ValidateFormat(f); err == nil {
			t.Errorf("%s: want an error", f)
		}
	}
	if err := ValidateFormat(bad[0]); err == nil {
		t.Error("a format with no prefix digits must be refused")
	}
	if _, err := ParseFormats("21IIIIIWWWWWC, 22iiiiipppppc"); err != nil {
		t.Fatalf("lower case and commas: %v", err)
	}
	if fs, err := ParseFormats(""); err != nil || len(fs) != 0 {
		t.Fatalf("empty setting: %v %v", fs, err)
	}
}

func TestCheckDigit(t *testing.T) {
	for _, c := range []string{"4006381333931", "5901234123457", "96385074", "036000291452"} {
		if !CheckDigitOK(c) {
			t.Errorf("%s should pass", c)
		}
	}
	if CheckDigitOK("4006381333932") {
		t.Error("a wrong check digit must fail")
	}
}

// withCheck appends the right GTIN check digit to 12 digits.
func withCheck(s string) string {
	for d := byte('0'); d <= '9'; d++ {
		if CheckDigitOK(s + string(d)) {
			return s + string(d)
		}
	}
	panic("no check digit")
}

func TestWeightAndPriceLabels(t *testing.T) {
	fs, _ := ParseFormats("21IIIIIWWWWWC,22IIIIIPPPPPC")
	code := withCheck("210012301234") // item 00123, 1.234 kg
	l, ok := Match(fs, code, 0)
	if !ok || l.Kind != KindWeight || l.ItemCode != "00123" || l.Value != 1234 {
		t.Fatalf("weight label: %+v %v", l, ok)
	}
	// One wrong digit: the check digit catches a misread.
	bad := []byte(code)
	bad[8] = '9'
	if _, ok := Match(fs, string(bad), 0); ok {
		t.Fatal("a misread label must not match")
	}
	p := withCheck("220004500450") // item 00045, KES 450
	l, ok = Match(fs, p, 0)
	if !ok || l.Kind != KindPrice || l.Value != 45000 || l.ItemCode != "00045" {
		t.Fatalf("price label: %+v %v", l, ok)
	}
	if l, _ = Match(fs, p, 2); l.Value != 450 {
		t.Fatalf("price with 2 decimals: %+v", l)
	}
	// An ordinary product barcode is left alone.
	if _, ok := Match(fs, "5901234123457", 0); ok {
		t.Fatal("a normal EAN-13 must not read as a scale label")
	}
	if _, ok := Match(fs, "21abc", 0); ok {
		t.Fatal("letters never match")
	}
	// A zero weight is no sale.
	if _, ok := Match(fs, withCheck("210012300000"), 0); ok {
		t.Fatal("zero weight must not match")
	}
}

func TestItemCodeAndQuantity(t *testing.T) {
	if !ItemCodeMatches("00123", "123") || !ItemCodeMatches("00123", "00123") {
		t.Fatal("leading zeros are ignored")
	}
	if ItemCodeMatches("00123", "1234") || ItemCodeMatches("00000", "0") || ItemCodeMatches("00123", "SKU-123") {
		t.Fatal("only the same number matches")
	}
	w := &Label{Kind: KindWeight, Value: 1234}
	if q, err := QtyMilli(w, "kg", 70000, true, 1e8); err != nil || q != 1234 {
		t.Fatalf("kg: %d %v", q, err)
	}
	if q, _ := QtyMilli(w, "g", 70, true, 1e8); q != 1234000 {
		t.Fatalf("grams: %d", q)
	}
	if _, err := QtyMilli(w, "pc", 5000, false, 1e8); err != ErrWholeUnits {
		t.Fatalf("whole units: %v", err)
	}
	pr := &Label{Kind: KindPrice, Value: 45000} // KES 450 of beef at KES 700/kg
	if q, err := QtyMilli(pr, "kg", 70000, true, 1e8); err != nil || q != 643 {
		t.Fatalf("price label: %d %v", q, err)
	}
	if q, err := QtyMilli(&Label{Kind: KindPrice, Value: 15000}, "pc", 5000, false, 1e8); err != nil || q != 3000 {
		t.Fatalf("3 loaves: %d %v", q, err)
	}
	if _, err := QtyMilli(pr, "kg", 0, true, 1e8); err == nil {
		t.Fatal("no price, no quantity")
	}
	if _, err := QtyMilli(&Label{Kind: KindWeight, Value: 99999}, "kg", 1, true, 1000); err == nil {
		t.Fatal("over the limit must fail")
	}
}

func TestParseReading(t *testing.T) {
	cases := []struct {
		raw    string
		milli  int64
		stable bool
	}{
		{"ST,GS,+  1.234kg\r\n", 1234, true},
		{"US,GS,+  1.230kg\r\nST,GS,+  1.235kg\r\n", 1235, true},
		{"US,GS,+  0.500kg\r\n", 500, false},
		{"   0.512 kg\r\n", 512, true},
		{"\x02  2.5\x03", 2500, true},
		{"N.W. 0750 g\r\n", 750, true},
		{"1,250kg\n", 1250, true},
	}
	for _, c := range cases {
		r, err := ParseReading(c.raw)
		if err != nil || r.WeightMilli != c.milli || r.Stable != c.stable {
			t.Errorf("%q: got %+v %v", c.raw, r, err)
		}
	}
	for _, raw := range []string{"", "\r\n", "ST,GS,-  0.010kg\r\n", "ST,GS,+  2.00lb\r\n"} {
		if _, err := ParseReading(raw); err == nil {
			t.Errorf("%q: want an error", raw)
		}
	}
}

func TestPortNamesAreSerialOnly(t *testing.T) {
	for _, p := range []string{"COM3", "COM12", "/dev/ttyUSB0", "/dev/ttyACM1", "/dev/ttyS0", "/dev/serial/by-id/usb-Prolific_PL2303-if00-port0"} {
		if !ValidPort(p) {
			t.Errorf("%s should be allowed", p)
		}
	}
	for _, p := range []string{"", "COM0", "/etc/passwd", "/dev/sda", "/dev/serial/by-id/../../sda", "C:\\x", "/dev/ttyUSB0/../x", "com3"} {
		if ValidPort(p) {
			t.Errorf("%s must be refused", p)
		}
	}
	if _, err := Read("", 9600, "", time.Millisecond); err != ErrNoScale {
		t.Fatalf("no port: %v", err)
	}
	if _, err := Read("/etc/passwd", 9600, "", time.Millisecond); err == nil {
		t.Fatal("a file must never be opened as a scale")
	}
	if _, err := Read("COM3", 1234, "", time.Millisecond); err == nil {
		t.Fatal("odd baud must be refused")
	}
}
