package escpos

import (
	"bytes"
	"testing"
)

// M2: a customer/product name carrying ESC/POS commands must print as
// text only — the drawer pulse (DLE DC4), cut (GS V) and reset (ESC @)
// never reach the printer through Write.
func TestWriteStripsControlBytes(t *testing.T) {
	var buf bytes.Buffer
	e := New(&buf)
	e.Size(1, 1)
	evil := "Jane\x10\x14\x01\x00\x05 Doe\x1dV\x00\x1b@\x7f\tX\n"
	if _, err := e.Write(evil); err != nil {
		t.Fatal(err)
	}
	if err := e.Print(); err != nil {
		t.Fatal(err)
	}
	out := buf.Bytes()
	// Write first emits its own style prefix (ESC E, ESC -, GS B, ESC V,
	// ESC {, ESC a, GS ! = 7 commands, 3 bytes each); the text follows.
	prefix, text := out[:21], out[21:]
	if !bytes.Equal(text, []byte("Jane DoeV@ X\n")) {
		t.Fatalf("text bytes = %q", text)
	}
	if bytes.Contains(out, []byte{0x10, 0x14}) {
		t.Fatal("drawer-pulse command reached the printer")
	}
	if prefix[0] != esc || prefix[1] != 'E' {
		t.Fatalf("printer's own style commands must still be sent: %q", prefix)
	}
	// The printer's own commands are unaffected.
	buf.Reset()
	e.KickDrawer(0, 25, 250)
	e.Print()
	if !bytes.Equal(buf.Bytes(), []byte{esc, 'p', 0, 25, 250}) {
		t.Fatalf("kick bytes changed: %q", buf.Bytes())
	}
}

func TestSanitizeTextKeepsNonASCII(t *testing.T) {
	if got := string(SanitizeText("Café ✓\n")); got != "Café ✓\n" {
		t.Fatalf("got %q", got)
	}
}
