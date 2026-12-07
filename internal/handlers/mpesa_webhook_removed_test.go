package handlers_test

import (
	"strings"
	"testing"
)

// H1: the unauthenticated Daraja webhook let anyone who knew a checkout id
// (sent to every orders.view client) mark a sale PAID with a forged
// envelope. Daraja was retired in v1.4.4 and Buni callbacks are
// token-checked by the cloud function, so the route is gone and the
// checkout id never leaves the server.
func TestMpesaWebhookRemovedAndCheckoutIDHidden(t *testing.T) {
	engine, _, cashier, _ := newTestServer(t)
	cb := map[string]any{"Body": map[string]any{"stkCallback": map[string]any{
		"CheckoutRequestID": "ws_CO_X", "ResultCode": 0,
	}}}
	if c := do(t, engine, "POST", "/api/v1/payments/mpesa/callback", "", cb).Code; c == 200 {
		t.Fatalf("public M-Pesa webhook still answers 200")
	}

	w := do(t, engine, "POST", "/api/v1/orders/checkout", cashier, map[string]any{
		"items":         []map[string]any{{"productId": 1, "qtyMilli": 1000}},
		"paymentMethod": "mpesa", "paymentMode": "stk",
		"customerPhone": "0722123456", "clientUuid": "h1-hidden",
	})
	if w.Code != 201 {
		t.Fatalf("checkout: %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "checkoutRequestId") {
		t.Fatalf("checkout response leaks checkoutRequestId: %s", w.Body.String())
	}
	o := dataMap(t, w)
	pays, _ := o["payments"].([]any)
	if id := checkoutIDOf(t, engine, pays[0].(map[string]any)); id == "" {
		t.Fatal("checkout id must still be stored server-side for the relay")
	}
	r := do(t, engine, "GET", "/api/v1/orders/"+itoa64(o["id"]), cashier, nil)
	if strings.Contains(r.Body.String(), "checkoutRequestId") {
		t.Fatalf("order read leaks checkoutRequestId")
	}
}
