package handlers_test

// v1.17.1: the cashier never types the customer's WhatsApp number twice.
// Jack: "one blunder you made was having Cashier have to retype customers
// phone number when sending the receipt on whats app".

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/gin-gonic/gin"
)

func orderPhone(t *testing.T, engine *gin.Engine, token string, id int64) string {
	t.Helper()
	w := doJSON(t, engine, http.MethodGet, fmt.Sprintf("/api/v1/orders/%d", id), token, nil)
	if w.Code != 200 {
		t.Fatalf("get order: %d %s", w.Code, w.Body.String())
	}
	var out struct {
		Data struct {
			CustomerPhone string `json:"customerPhone"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out.Data.CustomerPhone
}

func checkoutID(t *testing.T, body []byte) int64 {
	t.Helper()
	var out struct {
		Data struct {
			ID            int64  `json:"id"`
			CustomerPhone string `json:"customerPhone"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &out); err != nil || out.Data.ID == 0 {
		t.Fatalf("checkout answer: %s", body)
	}
	return out.Data.ID
}

// A walk-in cash sale with only a number typed (no name, so no customer
// record is made): the number stays with the sale and comes back on it.
func TestV1171WalkInNumberTypedAtCheckoutComesBack(t *testing.T) {
	engine, _, cashier, _ := newTestServer(t)
	w := doJSON(t, engine, http.MethodPost, "/api/v1/orders/checkout", cashier, checkoutBody(map[string]any{
		"customerPhone": "0712 345 678",
	}))
	if w.Code != 200 && w.Code != 201 {
		t.Fatalf("checkout: %d %s", w.Code, w.Body.String())
	}
	id := checkoutID(t, w.Body.Bytes())
	var out struct {
		Data struct {
			CustomerPhone string `json:"customerPhone"`
		} `json:"data"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	if out.Data.CustomerPhone != "254712345678" {
		t.Fatalf("checkout answer must carry the typed number, got %q", out.Data.CustomerPhone)
	}
	if got := orderPhone(t, engine, cashier, id); got != "254712345678" {
		t.Fatalf("order must keep the typed number, got %q", got)
	}
}

// With customer auto-capture switched off the typed number is still kept.
func TestV1171NumberKeptWithAutoCaptureOff(t *testing.T) {
	engine, admin, cashier, _ := newTestServer(t)
	doJSON(t, engine, http.MethodPut, "/api/v1/settings", admin,
		map[string]any{"values": map[string]string{"crm_auto_capture": "false"}})
	w := doJSON(t, engine, http.MethodPost, "/api/v1/orders/checkout", cashier, checkoutBody(map[string]any{
		"customerPhone": "+254 111 222 333", "customerName": "Wanjiku",
	}))
	if w.Code != 200 && w.Code != 201 {
		t.Fatalf("checkout: %d %s", w.Code, w.Body.String())
	}
	id := checkoutID(t, w.Body.Bytes())
	if got := orderPhone(t, engine, cashier, id); got != "254111222333" {
		t.Fatalf("got %q", got)
	}
}

// A number typed when the receipt was sent is remembered on the sale, so
// reopening the receipt fills it in. Bad numbers are refused and change
// nothing.
func TestV1171ReceiptPhoneRemembered(t *testing.T) {
	engine, _, cashier, designer := newTestServer(t)
	w := doJSON(t, engine, http.MethodPost, "/api/v1/orders/checkout", cashier, checkoutBody(nil))
	if w.Code != 200 && w.Code != 201 {
		t.Fatalf("checkout: %d %s", w.Code, w.Body.String())
	}
	id := checkoutID(t, w.Body.Bytes())
	if got := orderPhone(t, engine, cashier, id); got != "" {
		t.Fatalf("a sale with no number has none, got %q", got)
	}
	path := fmt.Sprintf("/api/v1/orders/%d/receipt-phone", id)
	for _, bad := range []string{"0712", "hello", "07123456789012", ""} {
		w = doJSON(t, engine, http.MethodPost, path, cashier, map[string]any{"phone": bad})
		if w.Code != 400 {
			t.Fatalf("bad number %q must be refused, got %d %s", bad, w.Code, w.Body.String())
		}
	}
	if got := orderPhone(t, engine, cashier, id); got != "" {
		t.Fatalf("refused numbers must not be kept, got %q", got)
	}
	w = doJSON(t, engine, http.MethodPost, path, cashier, map[string]any{"phone": "0798 765 432"})
	if w.Code != 200 {
		t.Fatalf("save number: %d %s", w.Code, w.Body.String())
	}
	if got := orderPhone(t, engine, cashier, id); got != "254798765432" {
		t.Fatalf("got %q", got)
	}
	// A visitor's foreign number, in international form, works too.
	w = doJSON(t, engine, http.MethodPost, path, cashier, map[string]any{"phone": "+44 7700 900123"})
	if w.Code != 200 {
		t.Fatalf("foreign number: %d %s", w.Code, w.Body.String())
	}
	if got := orderPhone(t, engine, cashier, id); got != "447700900123" {
		t.Fatalf("got %q", got)
	}
	// Someone without orders.view can't write numbers onto sales.
	w = doJSON(t, engine, http.MethodPost, path, designer, map[string]any{"phone": "0711000000"})
	if w.Code == 200 {
		t.Fatalf("designer must not set a receipt number")
	}
	// Unknown sale.
	w = doJSON(t, engine, http.MethodPost, "/api/v1/orders/999999/receipt-phone", cashier, map[string]any{"phone": "0711000000"})
	if w.Code == 200 {
		t.Fatalf("unknown sale must fail")
	}
}
