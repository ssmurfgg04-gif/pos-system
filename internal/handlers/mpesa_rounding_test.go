package handlers_test

import (
	"strings"
	"testing"
)

// L5: an STK leg rounded to whole shillings records the difference
// against the exact payable instead of leaving the books silently off.
func TestMpesaRoundingDifferenceRecorded(t *testing.T) {
	engine, admin, cashier, _ := newTestServer(t)
	w := do(t, engine, "POST", "/api/v1/products", admin, map[string]any{
		"name": "Odd cents item", "sku": "ODD-CENTS-1", "priceCents": 9940, "stockQtyMilli": 10000,
	})
	if w.Code != 201 {
		t.Fatalf("product: %d %s", w.Code, w.Body.String())
	}
	pid := dataMap(t, w)["id"]
	w = do(t, engine, "POST", "/api/v1/orders/checkout", cashier, map[string]any{
		"items":         []map[string]any{{"productId": pid, "qtyMilli": 1000}},
		"paymentMethod": "mpesa", "paymentMode": "stk",
		"customerPhone": "0722123456", "clientUuid": "l5-rounding",
	})
	if w.Code != 201 {
		t.Fatalf("checkout: %d %s", w.Code, w.Body.String())
	}
	o := dataMap(t, w)
	pay := o["payments"].([]any)[0].(map[string]any)
	total, amt := int64(o["totalCents"].(float64)), int64(pay["amountCents"].(float64))
	if total == amt {
		t.Skipf("payable %d is already whole shillings", total)
	}
	var details string
	if err := testService(t, engine).DB().QueryRow(
		`SELECT details FROM audit_log WHERE action = 'MPESA_ROUNDING' AND entity_id = ?`, o["number"]).Scan(&details); err != nil {
		t.Fatalf("no MPESA_ROUNDING record (total %d, STK %d): %v", total, amt, err)
	}
	if !strings.Contains(details, "difference") {
		t.Fatalf("details = %q", details)
	}
}
