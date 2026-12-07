package handlers_test

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

// M8: undo warns with the number of sales recorded since the update,
// refuses without explicit confirmation, and on confirmation keeps those
// sales in a before-undo archive whose path it returns.
func TestUndoUpdateRequiresConfirmationForSalesSince(t *testing.T) {
	s := newAgent2Stack(t)
	pid := persistenceInsertProduct(t, s.db, "M8-1", "M8Cola", 10000)
	if _, err := s.h.PreUpdateSnapshot("v1.2.3"); err != nil {
		t.Fatalf("pre-update snapshot: %v", err)
	}
	time.Sleep(1100 * time.Millisecond) // archive stamps have 1s resolution

	w := do(t, s.engine, "POST", "/api/v1/orders/checkout", s.adminTok, map[string]any{
		"items": []map[string]any{{"productId": pid, "qtyMilli": 1000}}, "paymentMethod": "cash",
		"tenderedCents": 1000000, "clientUuid": "m8-sale",
	})
	if w.Code != 201 {
		t.Fatalf("checkout: %d %s", w.Code, w.Body.String())
	}

	w = do(t, s.engine, "POST", "/api/v1/system/update/undo", s.adminTok, nil)
	if w.Code != 409 {
		t.Fatalf("undo with a sale since the update must ask for confirmation, got %d %s", w.Code, w.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body["needsConfirm"] != true || body["ordersSince"].(float64) < 1 {
		t.Fatalf("409 must carry needsConfirm + counts: %v", body)
	}
	if _, err := os.Stat(s.dir + "/restore-pending.json"); !os.IsNotExist(err) {
		t.Fatal("unconfirmed undo must not stage a restore")
	}

	w = do(t, s.engine, "POST", "/api/v1/system/update/undo", s.adminTok, map[string]any{"confirm": true})
	if w.Code != 200 {
		t.Fatalf("confirmed undo: %d %s", w.Code, w.Body.String())
	}
	kept, _ := dataMap(t, w)["keptAt"].(string)
	if kept == "" {
		t.Fatal("confirmed undo must say where the newer sales were kept")
	}
	if _, err := os.Stat(kept); err != nil {
		t.Fatalf("kept archive missing: %v", err)
	}
}
