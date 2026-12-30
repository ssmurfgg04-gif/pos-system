package handlers_test

// v1.19: who may add stock from an invoice photo, what a photo may be, and
// the same-invoice warning, through the real router.

import (
	"bytes"
	"mime/multipart"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func sendPhotos(t *testing.T, engine *gin.Engine, token string, pages ...[]byte) *httptest.ResponseRecorder {
	t.Helper()
	var b bytes.Buffer
	mw := multipart.NewWriter(&b)
	for _, p := range pages {
		fw, _ := mw.CreateFormFile("pages", "invoice.jpg")
		fw.Write(p)
	}
	mw.Close()
	req := httptest.NewRequest("POST", "/api/v1/stock-invoices/read", &b)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	engine.ServeHTTP(w, req)
	return w
}

func TestInvoicePhotoChecks(t *testing.T) {
	engine, admin, cashier, _ := newTestServer(t)
	jpg := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 'J', 'F', 'I', 'F', 0}

	if w := sendPhotos(t, engine, cashier, jpg); w.Code != 403 {
		t.Fatalf("a cashier read an invoice: %d", w.Code)
	}
	if w := do(t, engine, "POST", "/api/v1/stock-invoices", cashier, map[string]any{}); w.Code != 403 {
		t.Fatalf("a cashier added invoice stock: %d", w.Code)
	}
	if w := do(t, engine, "GET", "/api/v1/suppliers/1/item-names", cashier, nil); w.Code != 403 {
		t.Fatalf("a cashier read supplier names: %d", w.Code)
	}
	big := append(append([]byte{}, jpg...), make([]byte, 2<<20)...)
	for name, c := range map[string]struct {
		pages [][]byte
		code  int
		says  string
	}{
		"no photo":      {nil, 400, "1 to 4 photos"},
		"five photos":   {[][]byte{jpg, jpg, jpg, jpg, jpg}, 400, "1 to 4 photos"},
		"a web page":    {[][]byte{[]byte("<html><script>x</script>")}, 422, "not a photo"},
		"too big":       {[][]byte{big}, 413, "too big"},
		"not connected": {[][]byte{jpg}, 422, "connected"},
	} {
		w := sendPhotos(t, engine, admin, c.pages...)
		if w.Code != c.code || !strings.Contains(w.Body.String(), c.says) {
			t.Errorf("%s: want %d %q, got %d %s", name, c.code, c.says, w.Code, w.Body.String())
		}
	}
	w := do(t, engine, "GET", "/api/v1/stock-invoices/ready", admin, nil)
	if w.Code != 200 || dataMap(t, w)["online"] != false {
		t.Fatalf("a till with no cloud offers the online reader: %d %s", w.Code, w.Body.String())
	}
}

func TestInvoiceStockOverTheAPI(t *testing.T) {
	engine, admin, _, _ := newTestServer(t)
	_, before := prodState(t, engine, admin, 1)
	body := map[string]any{
		"clientUuid": "inv-api-1", "supplierName": "Mwangi Wholesalers", "invoiceNo": "INV-7", "invoiceDate": "2026-12-28",
		"lines": []map[string]any{{"invoiceName": "TEE BLK CTN", "productId": 1, "qtyMilli": 2000, "packSize": 12, "totalCents": 960000}},
	}
	w := do(t, engine, "POST", "/api/v1/stock-invoices", admin, body)
	if w.Code != 201 || dataMap(t, w)["status"] != "RECEIVED" {
		t.Fatalf("add: %d %s", w.Code, w.Body.String())
	}
	sid := itoa64(dataMap(t, w)["supplierId"])
	if _, now := prodState(t, engine, admin, 1); now != before+24 {
		t.Fatalf("2 cartons of 12 should add 24, went %d to %d", before, now)
	}

	// The same invoice again, as a new entry: warned, nothing added.
	body["clientUuid"] = "inv-api-2"
	w = do(t, engine, "POST", "/api/v1/stock-invoices", admin, body)
	if w.Code != 409 {
		t.Fatalf("same invoice twice: %d %s", w.Code, w.Body.String())
	}
	if out := decode(t, w); out["code"] != "duplicate_invoice" || out["invoiceNo"] != "INV-7" || out["orderNumber"] == "" {
		t.Fatalf("warning lacks its facts: %v", out)
	}
	if _, now := prodState(t, engine, admin, 1); now != before+24 {
		t.Fatalf("a warned invoice still changed stock: %d", now)
	}

	w = do(t, engine, "GET", "/api/v1/suppliers/"+sid+"/item-names", admin, nil)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "tee blk ctn") {
		t.Fatalf("the supplier's wording was not remembered: %d %s", w.Code, w.Body.String())
	}
	if w = do(t, engine, "POST", "/api/v1/stock-invoices", admin, map[string]any{"clientUuid": "x", "lines": []any{}}); w.Code < 400 || w.Code >= 500 {
		t.Fatalf("an empty invoice: %d", w.Code)
	}
}
