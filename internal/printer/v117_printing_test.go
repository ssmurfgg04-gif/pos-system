package printer

import (
	"bytes"
	"context"
	"io"
	"net"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"posapp/internal/database"
	"posapp/internal/dbtest"
	"posapp/internal/models"
	"posapp/internal/settings"
)

// v1.17: every body line used to send GS ! 0xFF (Size(0,0) wrapped round),
// the largest text size the printer has.
func TestV117ReceiptSizesAreNormalAndDouble(t *testing.T) {
	o := &models.Order{
		Number: "ORD1", Status: models.OrderPaid, SubtotalCents: 23000, TotalCents: 23000,
		Items: []models.OrderItem{{ID: 1, Name: "Unga", QtyMilli: 1000, UnitPriceCents: 23000, LineTotalCents: 23000}},
	}
	raw, err := Render(BuildReceiptData(o, "Mama Njeri Shop", "", "", "", "KES"), 32)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte{0x1d, '!', 0xff}) {
		t.Fatal("receipt still sends the largest text size")
	}
	if !bytes.Contains(raw, []byte{0x1d, '!', 0x00}) {
		t.Fatal("no normal-size text")
	}
	if !bytes.Contains(raw, []byte{0x1d, '!', 0x11}) {
		t.Fatal("shop name and TOTAL should print double size")
	}
	for _, b := range raw {
		if b == 0xff {
			t.Fatal("0xFF byte in a receipt with no logo")
		}
	}
}

// v1.17: a cut product name ended with UTF-8 "…" (three junk characters
// on the printer) and accented letters printed as junk too.
func TestV117ReceiptTextIsPlainASCII(t *testing.T) {
	o := &models.Order{
		Number: "ORD2", Status: models.OrderPaid, SubtotalCents: 100, TotalCents: 100,
		CustomerName: "José Mwangi",
		Items:        []models.OrderItem{{ID: 1, Name: "Unga wa Ndovu 2kg – Premium maize flour, the long one", QtyMilli: 1000, UnitPriceCents: 100, LineTotalCents: 100}},
	}
	raw, err := Render(BuildReceiptData(o, "Café Mama’s", "", "", "Asante sana — karibu tena!", "KES"), 32)
	if err != nil {
		t.Fatal(err)
	}
	for i, b := range raw {
		if b >= 0x80 && b != 0xff {
			t.Fatalf("non-ASCII byte 0x%02x at %d in %q", b, i, extractPrintable(raw))
		}
	}
	text := extractPrintable(raw)
	for _, want := range []string{"CAFE MAMA'S", "Jose Mwangi", "Unga wa Ndovu 2kg - Premium", "maize flour, the long one", "Asante sana - karibu tena!"} {
		if !strings.Contains(text, want) {
			t.Errorf("receipt lacks %q:\n%s", want, text)
		}
	}
}

func TestV117TargetsAreStrict(t *testing.T) {
	defer func(g string) { goos = g }(goos)
	goos = "windows"
	for _, bad := range []string{
		"file://COM1/../pos.db", `file://COM1\..\pos.db`, "file://COM1:", "file://COMX", "serial://COM1/../x",
		"serial://COM3?baud=12345", "winprint://", "tcp://", "tcp://host/path:9100", "file:///dev/usb/lp0",
	} {
		if Target(bad).Valid() {
			t.Errorf("windows: %q must be rejected", bad)
		}
	}
	for raw, want := range map[string]Spec{
		"file://COM3":                     {KindSerial, "COM3", 9600},
		"serial://com12?baud=115200":      {KindSerial, "COM12", 115200},
		"winprint://POS-80":               {KindWindows, "POS-80", 0},
		"winprint://XP%2058%20(copy%201)": {KindWindows, "XP 58 (copy 1)", 0},
		"tcp://192.168.1.50":              {KindNetwork, "192.168.1.50:9100", 0},
	} {
		got, err := Target(raw).Parse()
		if err != nil || got != want {
			t.Errorf("Parse(%q) = %+v, %v; want %+v", raw, got, err, want)
		}
	}
	if got := NormalizeTarget("COM5"); got != "serial://COM5?baud=9600" {
		t.Errorf("NormalizeTarget(COM5) = %q", got)
	}
	goos = "linux"
	for _, bad := range []string{"file:///dev/usb/lp/../../etc/passwd", "winprint://POS-80", "serial:///dev/sda1", "file://COM3"} {
		if Target(bad).Valid() {
			t.Errorf("linux: %q must be rejected", bad)
		}
	}
	for _, good := range []string{"file:///dev/usb/lp1", "serial:///dev/ttyUSB0?baud=19200", "serial:///dev/rfcomm0"} {
		if !Target(good).Valid() {
			t.Errorf("linux: %q must be valid", good)
		}
	}
	for in, want := range map[string]string{
		"192.168.1.200":   "tcp://192.168.1.200:9100",
		" 10.0.0.9:9101 ": "tcp://10.0.0.9:9101",
		"tcp://10.0.0.9":  "tcp://10.0.0.9",
		"":                "",
	} {
		if got := string(NormalizeTarget(in)); got != want {
			t.Errorf("NormalizeTarget(%q) = %q, want %q", in, got, want)
		}
	}
}

// fakePrinter is a network receipt printer: it records what it is sent
// and answers DLE EOT status queries with the status bytes it is given.
type fakePrinter struct {
	ln       net.Listener
	mu       sync.Mutex
	got      []byte
	paperOut bool
	silent   bool // never answers status (most cheap printers)
}

func newFakePrinter(t *testing.T) *fakePrinter {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakePrinter{ln: ln}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go f.serve(c)
		}
	}()
	t.Cleanup(func() { ln.Close() })
	return f
}

func (f *fakePrinter) serve(c net.Conn) {
	defer c.Close()
	buf := make([]byte, 4096)
	var pending []byte
	for {
		n, err := c.Read(buf)
		if n > 0 {
			f.mu.Lock()
			pending = append(pending, buf[:n]...)
			for {
				i := bytes.Index(pending, []byte{0x10, 0x04})
				if i < 0 || i+2 >= len(pending) {
					break
				}
				q := pending[i+2]
				f.got = append(f.got, pending[:i]...)
				pending = pending[i+3:]
				if !f.silent {
					ans := byte(0x12)
					switch {
					case q == 2 && f.paperOut:
						ans |= 0x20
					case q == 4 && f.paperOut:
						ans |= 0x60
					case q == 1 && f.paperOut:
						ans |= 0x08
					}
					c.Write([]byte{ans})
				}
			}
			if len(pending) > 2 {
				f.got = append(f.got, pending[:len(pending)-2]...)
				pending = pending[len(pending)-2:]
			}
			f.mu.Unlock()
		}
		if err != nil {
			f.mu.Lock()
			f.got = append(f.got, pending...)
			f.mu.Unlock()
			if err != io.EOF {
				return
			}
			return
		}
	}
}

func (f *fakePrinter) received() []byte {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]byte(nil), f.got...)
}

func (f *fakePrinter) target() string { return "tcp://" + f.ln.Addr().String() }

// testShop is a migrated shop database with one paid cash sale.
func testShop(t *testing.T) (*database.DB, *settings.Store, *models.Order) {
	t.Helper()
	db, err := dbtest.Open(filepath.Join(t.TempDir(), "shop.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if err := db.Migrate(); err != nil {
		t.Fatal(err)
	}
	st, err := settings.New(db)
	if err != nil {
		t.Fatal(err)
	}
	st.Set("receipt_logo", "false")
	if _, err := db.Exec(`INSERT INTO roles (name) VALUES ('t-role')`); err != nil {
		t.Logf("roles insert: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO users (username, password_hash, role_id) VALUES ('t-cashier', 'x', (SELECT id FROM roles ORDER BY id LIMIT 1))`); err != nil {
		t.Logf("users insert: %v", err)
	}
	var uid int64
	if err := db.QueryRow(`SELECT id FROM users ORDER BY id LIMIT 1`).Scan(&uid); err != nil {
		t.Fatal(err)
	}
	res, err := db.Exec(`INSERT INTO orders (number, status, subtotal_cents, total_cents, cashier_id, paid_at) VALUES ('ORD-T1', 'PAID', 50000, 50000, ?, '2026-12-20T10:00:00Z')`, uid)
	if err != nil {
		t.Fatal(err)
	}
	oid, _ := res.LastInsertId()
	if _, err := db.Exec(`INSERT INTO categories (name, slug) VALUES ('T', 't')`); err != nil {
		t.Fatal(err)
	}
	pres, err := db.Exec(`INSERT INTO products (name, sku, price_cents, category_id) VALUES ('Sugar 1kg', 'SUG1', 50000, (SELECT id FROM categories LIMIT 1))`)
	if err != nil {
		t.Fatal(err)
	}
	pid, _ := pres.LastInsertId()
	if _, err := db.Exec(`INSERT INTO order_items (order_id, product_id, name, qty, qty_milli, unit_price_cents, line_total_cents) VALUES (?, ?, 'Sugar 1kg', 1, 1000, 50000, 50000)`, oid, pid); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO payments (order_id, method, amount_cents, status) VALUES (?, 'cash', 50000, 'COMPLETED')`, oid); err != nil {
		t.Fatal(err)
	}
	order := &models.Order{ID: oid, Number: "ORD-T1", Status: models.OrderPaid,
		Payments: []models.Payment{{Method: models.MethodCash, AmountCents: 50000, Status: "COMPLETED"}}}
	return db, st, order
}

func runOne(t *testing.T, w *Worker) {
	t.Helper()
	w.tick(context.Background())
}

func jobState(t *testing.T, db *database.DB, id int64) (status, lastErr string, attempts int) {
	t.Helper()
	if err := db.QueryRow(`SELECT status, last_error, attempts FROM print_jobs WHERE id = ?`, id).Scan(&status, &lastErr, &attempts); err != nil {
		t.Fatal(err)
	}
	return
}

// A cash sale prints the receipt and opens the drawer in one job.
func TestV117CashSaleOpensDrawerWithReceipt(t *testing.T) {
	db, st, order := testShop(t)
	fp := newFakePrinter(t)
	st.Set("printer_target", fp.target())
	w := NewWorker(db, st)
	id, err := w.EnqueueSale(order, true)
	if err != nil || id == 0 {
		t.Fatalf("enqueue: %d %v", id, err)
	}
	runOne(t, w)
	time.Sleep(200 * time.Millisecond)
	got := fp.received()
	if !bytes.HasPrefix(got, []byte{0x1b, 'p', 0, 25, 250}) {
		t.Fatalf("drawer pulse not sent first: %q", got[:min(12, len(got))])
	}
	if !strings.Contains(string(got), "Sugar 1kg") {
		t.Fatal("receipt not printed")
	}
	if s, e, _ := jobState(t, db, id); s != "printed" {
		t.Fatalf("job %s (%s)", s, e)
	}
	// Auto-print off: the drawer still opens, no receipt.
	st.Set("auto_print_receipts", "false")
	id, _ = w.EnqueueSale(order, true)
	if id == 0 {
		t.Fatal("drawer-only job not queued")
	}
	before := len(fp.received())
	runOne(t, w)
	time.Sleep(200 * time.Millisecond)
	if extra := fp.received()[before:]; !bytes.Equal(extra, []byte{0x1b, 'p', 0, 25, 250}) {
		t.Fatalf("drawer-only job sent %q", extra)
	}
	// Not cash, auto-print off: nothing.
	if id, _ := w.EnqueueSale(order, false); id != 0 {
		t.Fatal("job queued with nothing to do")
	}
}

// A printer that says it is out of paper stops the job at once, with the
// reason in plain words, and the cashier is told.
func TestV117PaperOutStopsAndTellsCashier(t *testing.T) {
	db, st, order := testShop(t)
	fp := newFakePrinter(t)
	fp.paperOut = true
	st.Set("printer_target", fp.target())
	w := NewWorker(db, st)
	var events []Event
	w.OnEvent = func(e Event) { events = append(events, e) }
	id, _ := w.Enqueue(order)
	runOne(t, w)
	s, e, n := jobState(t, db, id)
	if s != "failed" || n != 1 || e != "The printer is out of paper." {
		t.Fatalf("job = %s, %q, attempts %d", s, e, n)
	}
	if len(events) != 1 || events[0].Kind != "failed" || events[0].OrderNumber != "ORD-T1" || events[0].Message != e {
		t.Fatalf("events = %+v", events)
	}
	if strings.Contains(string(fp.received()), "Sugar") {
		t.Fatal("receipt sent to a printer with no paper")
	}
	// Paper back in, Print again: it prints.
	fp.paperOut = false
	id, err := w.Reprint(order.ID)
	if err != nil {
		t.Fatal(err)
	}
	runOne(t, w)
	if s, e, _ := jobState(t, db, id); s != "printed" {
		t.Fatalf("reprint %s %s", s, e)
	}
}

// Printers that never answer status queries still print.
func TestV117SilentPrinterStillPrints(t *testing.T) {
	db, st, order := testShop(t)
	fp := newFakePrinter(t)
	fp.silent = true
	st.Set("printer_target", fp.target())
	w := NewWorker(db, st)
	id, _ := w.Enqueue(order)
	start := time.Now()
	runOne(t, w)
	if s, e, _ := jobState(t, db, id); s != "printed" {
		t.Fatalf("job %s %s", s, e)
	}
	if time.Since(start) > 6*time.Second {
		t.Fatalf("silent printer took %v", time.Since(start))
	}
}

// A network printer that got a new address from the router is found
// again when it is the only printer answering.
func TestV117MovedNetworkPrinterIsFoundAgain(t *testing.T) {
	db, st, order := testShop(t)
	fp := newFakePrinter(t)
	dead, _ := net.Listen("tcp", "127.0.0.1:0")
	deadAddr := dead.Addr().String()
	dead.Close() // nothing listens here now: connection refused
	st.Set("printer_target", "tcp://"+deadAddr)
	defer func(f func(context.Context, int, time.Duration) []Found) { scanNetwork = f }(scanNetwork)
	scanNetwork = func(context.Context, int, time.Duration) []Found {
		return []Found{{Target: fp.target(), How: "network"}}
	}
	w := NewWorker(db, st)
	var events []Event
	w.OnEvent = func(e Event) { events = append(events, e) }
	id, _ := w.Enqueue(order)
	runOne(t, w)
	if s, e, _ := jobState(t, db, id); s != "printed" {
		t.Fatalf("job %s %s", s, e)
	}
	if st.Get("printer_target") != fp.target() {
		t.Fatalf("target not updated: %s", st.Get("printer_target"))
	}
	if len(events) != 1 || events[0].Kind != "moved" {
		t.Fatalf("events %+v", events)
	}
	// Owner switched it off: no rescan.
	st.Set("printer_target", "tcp://"+deadAddr)
	st.Set("printer_auto_find", "false")
	w.lastFind = time.Time{}
	id, _ = w.Enqueue(order)
	runOne(t, w)
	if s, e, _ := jobState(t, db, id); s != "queued" || !strings.Contains(e, "didn't accept") {
		t.Fatalf("job %s %q", s, e)
	}
}

// A second shop on the same till prints its own sale from its own
// records, on the till's printer when it has none of its own.
func TestV117SecondShopPrintsItsOwnSale(t *testing.T) {
	dbA, stA, _ := testShop(t)
	dbB, stB, orderB := testShop(t)
	// Shop A has a different sale with the same id as shop B's.
	dbA.Exec(`UPDATE orders SET number = 'SHOP-A-SALE'`)
	dbA.Exec(`UPDATE order_items SET name = 'Shop A item'`)
	fp := newFakePrinter(t)
	stA.Set("printer_target", fp.target())
	a := NewWorker(dbA, stA)
	b := NewWorker(dbB, stB)
	b.SetFallback(a.Settings())
	if b.Target() != Target(fp.target()) {
		t.Fatalf("shop B target %q", b.Target())
	}
	if _, err := b.Enqueue(orderB); err != nil {
		t.Fatal(err)
	}
	runOne(t, a) // shop A's queue has nothing of shop B's
	runOne(t, b)
	time.Sleep(200 * time.Millisecond)
	got := string(fp.received())
	if !strings.Contains(got, "Sugar 1kg") || strings.Contains(got, "Shop A item") {
		t.Fatalf("shop B printed the wrong sale:\n%s", extractPrintable(fp.received()))
	}
}

func TestV117PlainErrors(t *testing.T) {
	cases := map[error]string{
		&HandsOff{Msg: "The printer's lid is open."}: "The printer's lid is open.",
		ErrNoPrinter: "No receipt printer is set up yet. Choose one in Settings, Printer and scale.",
		&net.OpError{Op: "dial", Err: errString("connect: connection refused")}: "The printer didn't accept the connection. Check that it's switched on, then try again.",
	}
	for err, want := range cases {
		if got := PlainError(err); got != want {
			t.Errorf("PlainError(%v) = %q, want %q", err, got, want)
		}
	}
}

type errString string

func (e errString) Error() string { return string(e) }
