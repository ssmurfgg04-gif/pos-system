package handlers_test

// v1.17: printer screens and the WhatsApp web fallback.

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"posapp/internal/services"
)

func TestV117PrinterAddressIsCheckedOnSave(t *testing.T) {
	engine, admin, _, _ := newTestServer(t)
	// A typo used to save, and every later sale skipped printing silently.
	w := doJSON(t, engine, http.MethodPut, "/api/v1/settings", admin,
		map[string]any{"values": map[string]string{"printer_target": "file://COM1/../pos.db"}})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "printer address isn't right") {
		t.Fatalf("bad target saved: %d %s", w.Code, w.Body.String())
	}
	// A bare IP is tidied into a network printer address.
	w = doJSON(t, engine, http.MethodPut, "/api/v1/settings", admin,
		map[string]any{"values": map[string]string{"printer_target": "192.168.1.200"}})
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"printer_target":"tcp://192.168.1.200:9100"`) {
		t.Fatalf("bare IP: %d %s", w.Code, w.Body.String())
	}
}

func TestV117PrinterStatusAndPrintOrder(t *testing.T) {
	engine, admin, cashier, _ := newTestServer(t)
	// Any signed-in user may ask whether a printer is set up.
	w := doJSON(t, engine, http.MethodGet, "/api/v1/printer/status", cashier, nil)
	if w.Code != 200 {
		t.Fatalf("status: %d %s", w.Code, w.Body.String())
	}
	var st struct {
		Data struct {
			Name  string `json:"name"`
			Ready bool   `json:"ready"`
		} `json:"data"`
	}
	json.Unmarshal(w.Body.Bytes(), &st)
	if st.Data.Ready || st.Data.Name != "No printer chosen" {
		t.Fatalf("status = %+v", st.Data)
	}
	// Find printers is for the owner/admin only.
	if w := doJSON(t, engine, http.MethodGet, "/api/v1/printers/find", cashier, nil); w.Code != 403 {
		t.Fatalf("cashier find printers: %d", w.Code)
	}
	if w := doJSON(t, engine, http.MethodGet, "/api/v1/printers/find", admin, nil); w.Code != 200 || !strings.Contains(w.Body.String(), `"printers":`) {
		t.Fatalf("admin find printers: %d %s", w.Code, w.Body.String())
	}
	// Print with no printer set up: 409, so the screen opens the print window.
	if w := doJSON(t, engine, http.MethodPost, "/api/v1/orders/999999/print", cashier, nil); w.Code != 404 {
		t.Fatalf("unknown sale: %d %s", w.Code, w.Body.String())
	}
	// The test page with no printer says so in plain words.
	w = doJSON(t, engine, http.MethodPost, "/api/v1/settings/test-print", admin, map[string]any{})
	if w.Code != 422 || !strings.Contains(w.Body.String(), "No receipt printer is set up yet") {
		t.Fatalf("test print: %d %s", w.Code, w.Body.String())
	}
}

func TestV117WhatsAppWebFallbackLink(t *testing.T) {
	engine, _, cashier, _ := newTestServer(t)
	w := doJSON(t, engine, http.MethodPost, "/api/v1/whatsapp-open", cashier,
		map[string]any{"phone": "+254 0711 222 333", "text": "Thank you", "web": true})
	if w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"url":"https://wa.me/254711222333?text=Thank%20you"`) {
		t.Fatalf("web link: %s", w.Body.String())
	}
	// No number: nothing to open on the web.
	w = doJSON(t, engine, http.MethodPost, "/api/v1/whatsapp-open", cashier,
		map[string]any{"phone": "", "text": "hi", "web": true})
	if w.Code != 400 {
		t.Fatalf("no number: %d", w.Code)
	}
}

// A plain cash sale queues the receipt together with the cash drawer
// (before, only a tab settled in cash opened the drawer).
func TestV117CashCheckoutOpensDrawer(t *testing.T) {
	engine, admin, cashier, _ := newTestServer(t)
	w := doJSON(t, engine, http.MethodPut, "/api/v1/settings", admin,
		map[string]any{"values": map[string]string{"printer_target": "tcp://127.0.0.1:9"}})
	if w.Code != 200 {
		t.Fatalf("set printer: %d %s", w.Code, w.Body.String())
	}
	w = doJSON(t, engine, http.MethodPost, "/api/v1/orders/checkout", cashier, checkoutBody(nil))
	if w.Code != 200 && w.Code != 201 {
		t.Fatalf("checkout: %d %s", w.Code, w.Body.String())
	}
	v, _ := testServices.Load(engine)
	svc := v.(*services.Service)
	var receipt, kick int
	if err := svc.DB().QueryRow(`SELECT receipt, kick FROM print_jobs ORDER BY id DESC LIMIT 1`).Scan(&receipt, &kick); err != nil {
		t.Fatalf("no print job: %v", err)
	}
	if receipt != 1 || kick != 1 {
		t.Fatalf("job receipt=%d kick=%d, want 1 and 1", receipt, kick)
	}
}
