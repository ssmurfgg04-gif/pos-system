//go:build windows

package printer

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"posapp/internal/models"
)

// These run on a Windows machine that has a test printer installed
// (the CI job "windows printing" sets one up): LEDGERPOS_TEST_PRINTER is
// its name and LEDGERPOS_TEST_PRINTER_FILE the file its port writes to.

func testPrinter(t *testing.T) (string, string) {
	name, out := os.Getenv("LEDGERPOS_TEST_PRINTER"), os.Getenv("LEDGERPOS_TEST_PRINTER_FILE")
	if name == "" || out == "" {
		t.Skip("no test printer on this machine")
	}
	return name, out
}

// A printer installed in Windows shows up in Find printers.
func TestWindowsFindPrintersListsInstalledPrinter(t *testing.T) {
	name, _ := testPrinter(t)
	found := installedPrinters()
	for _, f := range found {
		if f.Name == name {
			if f.Target != string(WindowsTarget(name)) || f.How != "usb" {
				t.Fatalf("found %+v", f)
			}
			if !f.Receipt {
				t.Fatalf("a %q printer should look like a receipt printer", name)
			}
			return
		}
	}
	t.Fatalf("%q not in %+v", name, found)
}

// The receipt goes through the Windows print queue as RAW bytes: the
// printer gets exactly the ESC/POS LedgerPOS made (cut, drawer and all).
func TestWindowsPrintQueueRawReceipt(t *testing.T) {
	name, out := testPrinter(t)
	_ = os.Remove(out)
	o := &models.Order{Number: "WIN-RAW-1", Status: models.OrderPaid, SubtotalCents: 5000, TotalCents: 5000,
		Items: []models.OrderItem{{ID: 1, Name: "Sugar 1kg", QtyMilli: 1000, UnitPriceCents: 5000, LineTotalCents: 5000}}}
	raw, err := Render(BuildReceiptData(o, "Windows Test Shop", "", "", "", "KES"), 48)
	if err != nil {
		t.Fatal(err)
	}
	raw = append(drawerBytes(), raw...)
	w := &Worker{}
	if err := w.send(WindowsTarget(name), raw, true); err != nil {
		t.Fatalf("print through the Windows queue: %v (%s)", err, PlainError(err))
	}
	var got []byte
	for i := 0; i < 40; i++ {
		got, _ = os.ReadFile(out)
		if len(got) >= len(raw) {
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	if string(got) != string(raw) {
		t.Fatalf("the printer got %d bytes, want the %d LedgerPOS sent (RAW must pass them unchanged)", len(got), len(raw))
	}
	if !strings.Contains(string(got), "Sugar 1kg") {
		t.Fatal("receipt text missing")
	}
}

// A printer that Windows has removed gives a plain answer.
func TestWindowsMissingPrinterPlainError(t *testing.T) {
	err := (&Worker{}).send(WindowsTarget("No Such Printer 7781"), []byte("x"), false)
	if err == nil {
		t.Fatal("printing to a missing printer worked")
	}
	if got := PlainError(err); got != "Windows doesn't have this printer any more. Choose it again in Settings, Printer and scale." {
		t.Fatalf("plain error = %q (%v)", got, err)
	}
}

// The old address check only looked at the start of the address. On
// Windows, "COM1/../pos.db" really opens the file next to the app (the
// data folder): show it, then show the new check refuses it.
func TestWindowsComPathTrickIsRefused(t *testing.T) {
	dir := t.TempDir()
	old, _ := os.Getwd()
	defer os.Chdir(old)
	os.Chdir(dir)
	if err := os.WriteFile(filepath.Join(dir, "pos.db"), []byte("SQLite format 3"), 0o644); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile("COM1/../pos.db", os.O_WRONLY, 0)
	if err == nil {
		f.Write([]byte("XX"))
		f.Close()
		b, _ := os.ReadFile(filepath.Join(dir, "pos.db"))
		t.Logf("before v1.17: file://COM1/../pos.db wrote over the database: now %q", b)
	} else {
		t.Logf("before v1.17: Windows refused COM1/../pos.db here: %v", err)
	}
	for _, bad := range []string{"file://COM1/../pos.db", `file://COM1\..\pos.db`, "serial://COM1/../pos.db"} {
		if Target(bad).Valid() {
			t.Fatalf("%q must be refused", bad)
		}
		if _, err := Target(bad).Open(); err == nil {
			t.Fatalf("%q opened", bad)
		}
	}
}

// COM10 and higher need the \\.\COM10 form; the open reaches Windows with
// that name (no such port here, so "not found", not "bad name").
func TestWindowsHighComPortName(t *testing.T) {
	_, err := openSerial("COM187", 9600)
	if err == nil {
		t.Skip("this machine has a COM187")
	}
	if got := PlainError(err); got != "The printer isn't plugged in or switched on." {
		t.Fatalf("COM187: %v -> %q", err, got)
	}
}
