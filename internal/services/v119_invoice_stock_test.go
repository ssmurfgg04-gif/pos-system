package services

// v1.19: stock from a photo of a supplier's invoice. The cloud reading is
// faked; everything after it is the real till code.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"posapp/internal/auth"
)

func stockKeeper(f *moneyFixture) *auth.Principal {
	p := f.principal()
	p.Permissions = map[string]bool{"suppliers.manage": true, "products.manage": true}
	return p
}

// onlineTill is an approved till whose cloud is the given fake.
func onlineTill(t *testing.T, h http.HandlerFunc) *moneyFixture {
	f := newMoneyTill(t)
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	for k, v := range map[string]string{"sync_enabled": "true", "sync_approved": "true", "sync_team_code": "T",
		"sync_source": "cloud", "sync_endpoint": srv.URL, "sync_bootstrap_at": nowStamp()} {
		if err := f.s.settings.Set(k, v); err != nil {
			t.Fatal(err)
		}
	}
	return f
}

var onePage = []InvoicePage{{Type: "image/jpeg", Data: []byte{0xFF, 0xD8, 0xFF}}}

func count(f *moneyFixture, q string, args ...any) (n int64) {
	f.s.db.QueryRow(f.s.db.Rebind(q), args...).Scan(&n)
	return
}

const readBody = `{"ok":true,"invoice":{"supplier_name":"Mwangi  Wholesalers\u0007","supplier_phone":"0722 000 111",
 "invoice_no":"INV-88","invoice_date":"2026-12-28","subtotal":3340,"vat":534.4,"total":3874.4,"vat_mode":"added","lines":[
 {"description":"KABRAS SUGAR 1KG","barcode":"6161100000018","qty":2,"pack_size":20,"unit_price":1500,"line_total":3000,"vat_percent":16,"unsure":false},
 {"description":"Bread 400g","barcode":"123","qty":10,"pack_size":null,"unit_price":54,"line_total":340,"vat_percent":0,"unsure":false},
 {"description":"Soap","barcode":"","qty":4,"pack_size":null,"unit_price":null,"line_total":100,"vat_percent":null,"unsure":false},
 {"description":"Smudge","barcode":"","qty":-3,"pack_size":null,"unit_price":1e30,"line_total":null,"vat_percent":null,"unsure":false},
 {"description":" ","barcode":"","qty":1,"pack_size":null,"unit_price":1,"line_total":1,"vat_percent":null,"unsure":false}]}}`

func TestInvoiceReadingIsCleanedAndSavesNothing(t *testing.T) {
	var sent map[string]any
	f := onlineTill(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/functions/v1/invoice-read" || r.Header.Get("apikey") == "" {
			t.Errorf("unexpected call %s", r.URL.Path)
		}
		json.NewDecoder(r.Body).Decode(&sent)
		w.Write([]byte(readBody))
	})
	r, err := f.s.ReadInvoicePhotos(context.Background(), onePage, f.principal())
	if err != nil {
		t.Fatal(err)
	}
	page := sent["pages"].([]any)[0].(map[string]any)
	if page["media_type"] != "image/jpeg" || page["data"] != "/9j/" || sent["p_device_id"] == "" || sent["p_secret_hash"] == "" {
		t.Fatalf("sent = %v", sent)
	}
	if r.SupplierName != "Mwangi Wholesalers" || r.InvoiceNo != "INV-88" || r.InvoiceDate != "2026-12-28" || r.VatMode != "added" {
		t.Fatalf("header = %+v", r)
	}
	if r.TotalCents != 387440 || r.VatCents != 53440 || r.SubtotalCents != 334000 {
		t.Fatalf("totals = %+v", r)
	}
	if len(r.Lines) != 4 {
		t.Fatalf("lines = %d, want 4 (the blank one dropped)", len(r.Lines))
	}
	a, b, c, d := r.Lines[0], r.Lines[1], r.Lines[2], r.Lines[3]
	if a.QtyMilli != 2000 || a.PackSize != 20 || a.CostCents != 150000 || a.TotalCents != 300000 || a.VatPercent != 16 || a.Unsure || a.Barcode != "6161100000018" {
		t.Fatalf("sugar = %+v", a)
	}
	if !b.Unsure || b.Barcode != "" || b.VatPercent != 0 {
		t.Fatalf("10 x 54 is not 340, and 123 is no barcode: %+v", b)
	}
	if c.CostCents != 2500 || c.Unsure || c.VatPercent != -1 {
		t.Fatalf("a missing price comes from the line total: %+v", c)
	}
	if !d.Unsure || d.QtyMilli != 0 || d.CostCents != 0 {
		t.Fatalf("nonsense numbers are dropped and flagged: %+v", d)
	}
	if n := count(f, `SELECT COUNT(*) FROM purchase_orders`) + count(f, `SELECT COUNT(*) FROM suppliers`); n != 0 {
		t.Fatalf("reading must save nothing, found %d rows", n)
	}
}

// The online reader is an extra: off unless the service plainly says it is on.
func TestOnlineInvoiceReaderIsOffUnlessSwitchedOn(t *testing.T) {
	asked := 0
	for name, c := range map[string]struct {
		code int
		body string
		want bool
	}{
		"key added":    {200, `{"on":true}`, true},
		"no key":       {200, `{"on":false}`, false},
		"not deployed": {404, `{"code":"NOT_FOUND"}`, false},
		"old answer":   {405, `{"ok":false,"error":"POST only"}`, false},
		"nonsense":     {200, `<html>`, false},
	} {
		f := onlineTill(t, func(w http.ResponseWriter, r *http.Request) {
			asked++
			if r.Method != "GET" || r.URL.Path != "/functions/v1/invoice-read" {
				t.Errorf("unexpected call %s %s", r.Method, r.URL.Path)
			}
			w.WriteHeader(c.code)
			w.Write([]byte(c.body))
		})
		for i := 0; i < 2; i++ {
			if got := f.s.OnlineInvoiceReader(context.Background()); got != c.want {
				t.Errorf("%s: online = %v", name, got)
			}
		}
	}
	if asked != 5 {
		t.Errorf("asked %d times, want once per service", asked)
	}
	if newMoneyTill(t).s.OnlineInvoiceReader(context.Background()) {
		t.Error("a till with no online service has an online reader")
	}
}

func TestInvoiceReadAnswersInPlainWords(t *testing.T) {
	answers := []struct {
		status int
		body   string
		says   string
	}{
		{429, `{"ok":false,"error":"This shop has read 40 photos today."}`, "This shop has read 40 photos today."},
		{404, `{"code":"NOT_FOUND","message":"Requested function was not found"}`, "Photos can't be read just now"},
		{502, `<html>`, "Photos can't be read just now"},
		{200, `{"ok":true,"invoice":{"lines":[]}}`, "No items could be read"},
	}
	i := 0
	f := onlineTill(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(answers[i].status)
		w.Write([]byte(answers[i].body))
	})
	for ; i < len(answers); i++ {
		_, err := f.s.ReadInvoicePhotos(context.Background(), onePage, f.principal())
		var plain *InvoiceReadError
		if !errors.As(err, &plain) || !strings.Contains(plain.Msg, answers[i].says) {
			t.Errorf("status %d: %v", answers[i].status, err)
		}
	}
	f.s.settings.Set("sync_disabled", "1")
	if _, err := f.s.ReadInvoicePhotos(context.Background(), onePage, f.principal()); !errors.Is(err, ErrInvoiceNotLinked) {
		t.Fatalf("a till that isn't online: %v", err)
	}
	if _, err := f.s.ReadInvoicePhotos(context.Background(), nil, f.principal()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("no photo: %v", err)
	}
	big := []InvoicePage{{Type: "image/jpeg", Data: make([]byte, MaxInvoicePageBytes+1)}}
	if _, err := f.s.ReadInvoicePhotos(context.Background(), big, f.principal()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("too big: %v", err)
	}
}

func invoiceInput(f *moneyFixture, uuid string) InvoiceStockInput {
	return InvoiceStockInput{
		ClientUUID: uuid, SupplierName: "Mwangi Wholesalers", SupplierPhone: "0722000111", InvoiceNo: "INV-88", InvoiceDate: "2026-12-28",
		Lines: []InvoiceStockLine{
			{InvoiceName: "M-ONE  CTN", ProductID: f.prodID, QtyMilli: 2000, PackSize: 20, TotalCents: 300000},
			{InvoiceName: "Soap bar", New: &InvoiceNewProduct{Name: "Soap bar", PriceCents: 4000}, QtyMilli: 4000, TotalCents: 10001},
		},
	}
}

func TestInvoiceStockAddsOnceAndRemembers(t *testing.T) {
	f := newMoneyTill(t)
	p := stockKeeper(f)
	f.s.db.Exec(`UPDATE products SET cost_cents = 10000 WHERE id = ?`, f.prodID) // 50 in stock at KES 100
	po, err := f.s.AddInvoiceStock(invoiceInput(f, "u-1"), p)
	if err != nil {
		t.Fatal(err)
	}
	if po.Status != "RECEIVED" || po.SubtotalCents != 310001 || len(po.Items) != 2 || po.Note != "Invoice INV-88, 2026-12-28" {
		t.Fatalf("order = %+v", po)
	}
	if it := po.Items[0]; it.QtyMilli != 40000 || it.CostCents != 7500 || it.UnitFactorMilli != 20000 || it.LineTotalCents != 300000 {
		t.Fatalf("2 packs of 20 at 1,500 = 40 at 75: %+v", it)
	}
	if n := count(f, `SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID); n != 90000 {
		t.Fatalf("stock = %d, want 90000", n)
	}
	if n := count(f, `SELECT cost_cents FROM products WHERE id = ?`, f.prodID); n != 8889 { // (50*100 + 40*75)/90
		t.Fatalf("average cost = %d, want 8889", n)
	}
	soap := count(f, `SELECT id FROM products WHERE name = 'Soap bar'`)
	if n := count(f, `SELECT stock_qty_milli FROM products WHERE id = ?`, soap); n != 4000 {
		t.Fatalf("new product stock = %d", n)
	}
	if n := count(f, `SELECT cost_cents FROM products WHERE id = ?`, soap); n != 2500 {
		t.Fatalf("new product cost = %d", n)
	}
	if n := count(f, `SELECT COUNT(*) FROM stock_movements WHERE kind = 'PO_RECEIVE'`); n != 2 {
		t.Fatalf("stock history rows = %d, want 2", n)
	}
	// A till that has never sold yet still signs its stock history with its
	// own lasting id (and doesn't stall 5 seconds a line making one).
	if n := count(f, `SELECT COUNT(*) FROM stock_movements WHERE kind = 'PO_RECEIVE' AND device_id = ?`, f.s.deviceID()); n != 2 {
		t.Fatalf("stock history rows signed by this till = %d, want 2", n)
	}
	// "New supplier" typed for one the shop has goes to that supplier.
	other := invoiceInput(f, "u-same-name")
	other.SupplierName = strings.ToUpper(other.SupplierName)
	var same *DuplicateInvoiceError
	if _, err := f.s.AddInvoiceStock(other, p); !errors.As(err, &same) {
		t.Fatalf("same supplier typed as new skipped the same-invoice check: %v", err)
	}

	// The same save again (a retry after a dropped connection) adds nothing.
	again, err := f.s.AddInvoiceStock(invoiceInput(f, "u-1"), p)
	if err != nil || again.ID != po.ID {
		t.Fatalf("retry = %+v, %v", again, err)
	}
	if n := count(f, `SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID); n != 90000 {
		t.Fatalf("a retry added stock twice: %d", n)
	}
	if n := count(f, `SELECT COUNT(*) FROM products WHERE name = 'Soap bar'`); n != 1 {
		t.Fatalf("a retry made the product twice: %d", n)
	}

	// The supplier's wording is remembered.
	names, err := f.s.SupplierItemNames(po.SupplierID)
	if err != nil || len(names) != 2 {
		t.Fatalf("names = %+v, %v", names, err)
	}
	got := map[string]SupplierItemName{}
	for _, n := range names {
		got[n.Name] = n
	}
	if n := got["m-one ctn"]; n.ProductID != f.prodID || n.PackSize != 20 {
		t.Fatalf("remembered = %+v", got)
	}

	// The same paper again is caught, and goes in only when asked to.
	in := invoiceInput(f, "u-2")
	in.SupplierID, in.InvoiceNo = po.SupplierID, "inv-88"
	in.Lines = in.Lines[:1]
	var dup *DuplicateInvoiceError
	if _, err := f.s.AddInvoiceStock(in, p); !errors.As(err, &dup) || dup.Number != po.Number {
		t.Fatalf("duplicate = %v", err)
	}
	in.AllowDuplicate = true
	if _, err := f.s.AddInvoiceStock(in, p); err != nil {
		t.Fatal(err)
	}
}

func TestInvoiceStockFinishesAnInterruptedSave(t *testing.T) {
	f := newMoneyTill(t)
	p := stockKeeper(f)
	po, err := f.s.AddInvoiceStock(invoiceInput(f, "u-3"), p)
	if err != nil {
		t.Fatal(err)
	}
	// Put the till back to the moment between the two steps.
	f.s.db.Exec(`UPDATE purchase_orders SET status = 'PENDING' WHERE id = ?`, po.ID)
	f.s.db.Exec(`UPDATE products SET stock_qty_milli = 50000 WHERE id = ?`, f.prodID)
	po, err = f.s.AddInvoiceStock(invoiceInput(f, "u-3"), p)
	if err != nil || po.Status != "RECEIVED" {
		t.Fatalf("finish = %+v, %v", po, err)
	}
	if n := count(f, `SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID); n != 90000 {
		t.Fatalf("stock = %d", n)
	}
}

func TestInvoiceStockRefusesBadLinesWithoutSavingAnything(t *testing.T) {
	f := newMoneyTill(t)
	p := stockKeeper(f)
	f.s.db.Exec(`UPDATE products SET barcode = '6161100000018' WHERE id = ?`, f.prodID)
	cases := map[string]struct {
		change func(*InvoiceStockInput)
		says   string
	}{
		"no supplier":       {func(i *InvoiceStockInput) { i.SupplierName = " " }, "supplier"},
		"no quantity":       {func(i *InvoiceStockInput) { i.Lines[1].QtyMilli = 0 }, "how many"},
		"not matched":       {func(i *InvoiceStockInput) { i.Lines[1].New = nil }, "which product"},
		"no selling price":  {func(i *InvoiceStockInput) { i.Lines[1].New.PriceCents = 0 }, "selling price"},
		"barcode taken":     {func(i *InvoiceStockInput) { i.Lines[1].New.Barcode = "6161100000018" }, "already has the barcode"},
		"half a piece":      {func(i *InvoiceStockInput) { i.Lines[0].QtyMilli, i.Lines[0].PackSize = 1500, 1 }, "whole units"},
		"unknown product":   {func(i *InvoiceStockInput) { i.Lines[0].ProductID = 9999 }, "not found"},
		"bad expiry":        {func(i *InvoiceStockInput) { i.Lines[0].ExpiryDate = "2026-02-31" }, "expiry"},
		"no items":          {func(i *InvoiceStockInput) { i.Lines = nil }, "no items"},
		"overflowing packs": {func(i *InvoiceStockInput) { i.Lines[0].QtyMilli, i.Lines[0].PackSize = 100000000, 10000 }, "too big"},
	}
	for name, c := range cases {
		in := invoiceInput(f, "bad-"+name)
		c.change(&in)
		if _, err := f.s.AddInvoiceStock(in, p); err == nil || !strings.Contains(err.Error(), c.says) {
			t.Errorf("%s: err = %v, want it to say %q", name, err, c.says)
		}
	}
	if n := count(f, `SELECT COUNT(*) FROM suppliers`) + count(f, `SELECT COUNT(*) FROM purchase_orders`) + count(f, `SELECT COUNT(*) FROM supplier_item_names`); n != 0 {
		t.Fatalf("a refused invoice left %d rows behind", n)
	}
	if n := count(f, `SELECT COUNT(*) FROM products`); n != 1 {
		t.Fatalf("a refused invoice left a product behind (%d)", n)
	}
	p.Permissions = map[string]bool{"suppliers.manage": true}
	if _, err := f.s.AddInvoiceStock(invoiceInput(f, "np"), p); !errors.Is(err, ErrCantAddProducts) {
		t.Fatalf("new products need products.manage: %v", err)
	}
}

func TestValidEAN(t *testing.T) {
	for code, want := range map[string]bool{
		"6161100000018": true, "6161100000017": false, "96385074": true, "036000291452": true, "": false, "61611000000l4": false, "123": false,
	} {
		if validEAN(code) != want {
			t.Errorf("validEAN(%q) = %v", code, !want)
		}
	}
}
