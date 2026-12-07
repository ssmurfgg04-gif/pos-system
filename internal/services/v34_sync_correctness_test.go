package services

// v34 team-sync correctness regressions (review findings C1-C3, M2, M4,
// M6, M10, H1, H2). Each test failed before the fix.

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"posapp/internal/auth"
	"posapp/internal/models"
)

func v34Tills(t *testing.T) (a, b *Service, ca, cb *syncClient, pr *auth.Principal, prodID, custA int64) {
	t.Helper()
	fake := newVaultCloud(t)
	vaultLink(t, fake.srv.URL)
	dir := t.TempDir()
	a = p0OpenTill(t, filepath.Join(dir, "a.db"))
	b = p0OpenTill(t, filepath.Join(dir, "b.db"))
	var uid, rid int64
	a.db.QueryRow(`SELECT id FROM products WHERE sku='SKU-P0'`).Scan(&prodID)
	a.db.QueryRow(`SELECT id FROM users WHERE username='cash1'`).Scan(&uid)
	a.db.QueryRow(`SELECT id FROM roles WHERE name='Cashier'`).Scan(&rid)
	pr = &auth.Principal{ID: uid, Username: "cash1", RoleID: rid, RoleName: "Cashier", Active: true}
	for _, s := range []*Service{a, b} {
		s.db.Exec(`INSERT INTO customers (name, phone, is_active) VALUES ('Tab Guy','0711000111',1)`)
	}
	a.db.QueryRow(`SELECT id FROM customers WHERE phone='0711000111'`).Scan(&custA)
	ca = vaultProbeRegister(t, a)
	cb = vaultProbeRegister(t, b)
	return
}

func v34Balance(s *Service) int64 {
	var b int64
	s.db.QueryRow(`SELECT balance_cents FROM customers WHERE phone='0711000111'`).Scan(&b)
	return b
}

func v34Tab(t *testing.T, a *Service, pr *auth.Principal, prodID, custA int64, uuid string) *models.Order {
	t.Helper()
	o, err := a.Checkout(context.Background(), pr, models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: prodID, QtyMilli: 1000}},
		PaymentMethod: models.MethodAccount, CustomerID: custA, ClientUUID: uuid})
	if err != nil {
		t.Fatal(err)
	}
	return o
}

// C1: settling a tab erased the debt twice on other tills.
func TestV34SettleTabAppliesOnceOnEveryTill(t *testing.T) {
	a, b, _, cb, pr, prodID, custA := v34Tills(t)
	o := v34Tab(t, a, pr, prodID, custA, "tab-1")
	a.TeamSyncNow("t")
	cb.pull(b)
	if _, err := a.SettleTab(o.ID, models.MethodCash, "", pr); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		a.TeamSyncNow("t")
		cb.pull(b)
	}
	if ba, bb := v34Balance(a), v34Balance(b); ba != bb || ba != 0 {
		t.Fatalf("balances diverged: A=%d B=%d (want 0/0)", ba, bb)
	}
}

// C2: a voided tab was reversed twice on receivers.
func TestV34VoidTabReversesOnceOnEveryTill(t *testing.T) {
	a, b, _, cb, pr, prodID, custA := v34Tills(t)
	o := v34Tab(t, a, pr, prodID, custA, "tab-2")
	a.TeamSyncNow("t")
	cb.pull(b)
	if _, err := a.Void(o.ID, "test", pr); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		a.TeamSyncNow("t")
		cb.pull(b)
		b.TeamSyncNow("t")
	}
	if ba, bb := v34Balance(a), v34Balance(b); ba != bb || ba != 0 {
		t.Fatalf("balances diverged: A=%d B=%d (want 0/0)", ba, bb)
	}
	if sa, sb := vaultStock(a, "SKU-P0"), vaultStock(b, "SKU-P0"); sa != sb {
		t.Fatalf("stock diverged after void: A=%d B=%d", sa, sb)
	}
}

// C3: a tab created on A and settled on B deducted twice on B, never on A.
func TestV34SettleOnReceiverMovesStockOnce(t *testing.T) {
	a, b, _, cb, pr, prodID, custA := v34Tills(t)
	start := vaultStock(a, "SKU-P0")
	v34Tab(t, a, pr, prodID, custA, "tab-3")
	a.TeamSyncNow("t")
	cb.pull(b)
	var bid, buid int64
	b.db.QueryRow(`SELECT id FROM orders WHERE client_uuid='tab-3'`).Scan(&bid)
	b.db.QueryRow(`SELECT id FROM users WHERE username='cash1'`).Scan(&buid)
	prb := *pr
	prb.ID = buid
	if _, err := b.SettleTab(bid, models.MethodCash, "", &prb); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		b.TeamSyncNow("t")
		a.TeamSyncNow("t")
	}
	sa, sb := vaultStock(a, "SKU-P0"), vaultStock(b, "SKU-P0")
	if sa != start-1 || sb != start-1 {
		t.Fatalf("stock after cross-till settle: A=%d B=%d, want %d on both", sa, sb, start-1)
	}
	if ba, bb := v34Balance(a), v34Balance(b); ba != bb {
		t.Fatalf("balances diverged: A=%d B=%d", ba, bb)
	}
}

// M6: a receiver's backfill re-broadcast orders it had only received.
func TestV34BackfillDoesNotEchoRemoteOrders(t *testing.T) {
	a, b, _, cb, pr, prodID, _ := v34Tills(t)
	if _, err := a.Checkout(context.Background(), pr, models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: prodID, QtyMilli: 1000}},
		PaymentMethod: models.MethodCash, ClientUUID: "cash-echo"}); err != nil {
		t.Fatal(err)
	}
	a.TeamSyncNow("t")
	cb.pull(b)
	b.BackfillMissingEvents()
	var n int
	b.db.QueryRow(`SELECT COUNT(*) FROM sync_outbox WHERE entity IN ('order','stock','void')`).Scan(&n)
	if n != 0 {
		t.Fatalf("receiver re-emitted %d event(s) it only received", n)
	}
}

// M4: a void that arrives before its order is parked, not consumed.
func TestV34VoidBeforeOrderIsParked(t *testing.T) {
	_, b, _, _, _, _, _ := v34Tills(t)
	raw, _ := json.Marshal(map[string]any{"orderClientUuid": "not-here-yet", "reason": "x"})
	if err := b.applyVoid(raw); err == nil {
		t.Fatal("void for an unknown order must error (dead-letter + retry), not succeed")
	}
}

// M4: backfillVoids matched 'voided' while statuses are uppercase.
func TestV34BackfillVoidsFindsUppercaseStatus(t *testing.T) {
	a, _, _, _, pr, prodID, _ := v34Tills(t)
	o, err := a.Checkout(context.Background(), pr, models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: prodID, QtyMilli: 1000}},
		PaymentMethod: models.MethodCash, ClientUUID: "void-bf"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.Void(o.ID, "x", pr); err != nil {
		t.Fatal(err)
	}
	a.db.Exec(`DELETE FROM sync_outbox WHERE entity = 'void'`) // the lost emit
	if n := a.backfillVoids(); n != 1 {
		t.Fatalf("backfillVoids re-emitted %d, want 1", n)
	}
}

// M10: a cashier's till cannot redirect M-Pesa payments shop-wide.
func TestV34ConfigFromCashierCannotChangePaybill(t *testing.T) {
	_, b, _, _, _, _, _ := v34Tills(t)
	b.settings.Set("paybill_number", "111111")
	for _, role := range []string{"Cashier", ""} {
		raw, _ := json.Marshal(map[string]any{"values": map[string]string{"paybill_number": "999999", "store_name": "X"}, "actorRole": role})
		if err := b.applyConfig(raw); err != nil {
			t.Fatal(err)
		}
		if got := b.settings.Get("paybill_number"); got != "111111" {
			t.Fatalf("role %q changed paybill to %s", role, got)
		}
	}
	if b.settings.Get("store_name") != "X" {
		t.Fatal("non-payment keys must still sync")
	}
	raw, _ := json.Marshal(map[string]any{"values": map[string]string{"paybill_number": "222222"}, "actorRole": "Owner"})
	b.applyConfig(raw)
	if b.settings.Get("paybill_number") != "222222" {
		t.Fatal("an owner's change must apply")
	}
}

// H1 + C1: the same ledger movement delivered twice (a re-emit with a new
// event id, or a crash before the cursor moved) moves the balance once.
func TestV34LedgerAppliesExactlyOnce(t *testing.T) {
	_, b, _, _, _, _, _ := v34Tills(t)
	raw, _ := json.Marshal(map[string]any{"phone": "0711000111", "name": "Tab Guy", "kind": models.LedgerAdjust,
		"amountCents": 500, "ledgerUuid": "L-1"})
	for _, id := range []int64{41, 41, 42} {
		if err := b.applyEventID(id, "ledger", "upsert", raw); err != nil {
			t.Fatal(err)
		}
	}
	if got := v34Balance(b); got != 500 {
		t.Fatalf("balance %d, want 500", got)
	}
}

// M1 + H1: deltas commute (no clamp at zero) and apply once per event id.
func TestV34StockDeltasConverge(t *testing.T) {
	_, b, _, _, _, _, _ := v34Tills(t)
	start := vaultStock(b, "SKU-P0")
	d := func(id, q int64) {
		raw, _ := json.Marshal(map[string]any{"sku": "SKU-P0", "deltaMilli": q})
		if err := b.applyEventID(id, "stock", "upsert", raw); err != nil {
			t.Fatal(err)
		}
	}
	d(1, -int64(start+3)*1000)
	d(2, 5000)
	d(2, 5000) // redelivery
	if got := vaultStock(b, "SKU-P0"); got != 2 { // clamped at zero this was 5
		t.Fatalf("stock %d, want 2", got)
	}
}

// M2: a SKU rename on one till renames (not duplicates) on the others.
func TestV34SkuRenameDoesNotDuplicate(t *testing.T) {
	a, b, _, cb, _, prodID, _ := v34Tills(t)
	a.EmitProduct(prodID, false)
	a.TeamSyncNow("t")
	cb.pull(b)
	a.db.Exec(`UPDATE products SET sku='SKU-RENAMED' WHERE id = ?`, prodID)
	a.EmitProduct(prodID, false)
	a.TeamSyncNow("t")
	cb.pull(b)
	var n, renamed int
	b.db.QueryRow(`SELECT COUNT(*) FROM products WHERE sku IN ('SKU-P0','SKU-RENAMED')`).Scan(&n)
	b.db.QueryRow(`SELECT COUNT(*) FROM products WHERE sku = 'SKU-RENAMED'`).Scan(&renamed)
	if n != 1 || renamed != 1 {
		t.Fatalf("after rename: %d matching rows, %d renamed (want 1/1)", n, renamed)
	}
}

// H2: an event committed with a lower id after the cursor moved past it
// is recovered by the gap rescan.
func TestV34GapRescanRecoversOutOfOrderCommit(t *testing.T) {
	_, b, _, cb, _, _, _ := v34Tills(t)
	team := cb.team
	start := vaultStock(b, "SKU-P0")
	b.syncSetInt("last_event_"+team, 1000)
	late := pulledEvent{ID: 900, DeviceID: "other", Entity: "stock", Op: "upsert",
		Payload: json.RawMessage(`{"sku":"SKU-P0","deltaMilli":-1000}`)}
	n := applyPulledEvents(b, team, []pulledEvent{late}, false)
	if n != 1 || vaultStock(b, "SKU-P0") != start-1 {
		t.Fatalf("rescan applied %d, stock %d", n, vaultStock(b, "SKU-P0"))
	}
	if b.syncGetInt("last_event_"+team) != 1000 {
		t.Fatal("rescan must not move the cursor backwards")
	}
}
