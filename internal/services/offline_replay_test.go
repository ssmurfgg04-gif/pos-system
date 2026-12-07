package services

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"posapp/internal/auth"
	"posapp/internal/models"
)

// offline_replay_test.go — H3 + offline M-Pesa: a sale rung up offline is
// never lost at replay, keeps its time/price/cashier, and a typed M-Pesa
// code is checked at replay with problems flagged, not dropped.

func replayFixture(t *testing.T) (*Service, *auth.Principal, int64) {
	t.Helper()
	s := p0OpenTill(t, filepath.Join(t.TempDir(), "replay.db"))
	var prodID, userID, roleID int64
	s.db.QueryRow(`SELECT id FROM products WHERE sku='SKU-P0'`).Scan(&prodID)
	s.db.QueryRow(`SELECT id FROM users WHERE username='cash1'`).Scan(&userID)
	s.db.QueryRow(`SELECT id FROM roles WHERE name='Cashier'`).Scan(&roleID)
	p := &auth.Principal{ID: userID, Username: "cash1", RoleID: roleID, RoleName: "Cashier", Active: true,
		Permissions: map[string]bool{"pos.sell": true, "payments.manual": true}}
	return s, p, prodID
}

func flagged(s *Service, orderID int64) bool {
	var d int
	s.db.QueryRow(`SELECT COALESCE(discrepancy,0) FROM orders WHERE id = ?`, orderID).Scan(&d)
	return d == 1
}

func TestReplayInsufficientStockIsRecordedNotRejected(t *testing.T) {
	s, p, prod := replayFixture(t) // stock 10
	captured := time.Now().Add(-3 * time.Hour).UTC()
	res := s.Sync(context.Background(), p, []models.CheckoutRequest{{
		Items:             []models.CheckoutItem{{ProductID: prod, QtyMilli: 12000}},
		PaymentMethod:     models.MethodCash,
		ClientUUID:        "offline-short-1",
		OfflineCapturedAt: captured.Format(time.RFC3339Nano),
	}})
	if len(res) != 1 || res[0].Error != "" || res[0].Rejected {
		t.Fatalf("replay refused: %+v", res)
	}
	if !res[0].NeedsReview {
		t.Fatalf("short-stock replay must be flagged for review: %+v", res[0])
	}
	o, err := s.GetOrder(res[0].OrderID)
	if err != nil || o.Status != models.OrderPaid {
		t.Fatalf("order not recorded as paid: %+v %v", o, err)
	}
	if !flagged(s, o.ID) {
		t.Fatal("order must carry the discrepancy flag")
	}
	var stock int64
	s.db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, prod).Scan(&stock)
	if stock != -2000 {
		t.Fatalf("stock = %d, want -2000 (below zero, visible to the owner)", stock)
	}
	if got, _ := time.Parse(nowStampLayout, o.CreatedAt); !got.Equal(captured.Truncate(time.Millisecond)) {
		t.Fatalf("created_at = %s, want original %s", o.CreatedAt, captured)
	}
	// Exactly once on a second flush.
	again := s.Sync(context.Background(), p, []models.CheckoutRequest{{
		Items: []models.CheckoutItem{{ProductID: prod, QtyMilli: 12000}}, PaymentMethod: models.MethodCash, ClientUUID: "offline-short-1",
	}})
	if again[0].OrderID != o.ID {
		t.Fatalf("double replay minted a new order")
	}
}

func TestLiveCheckoutStillRefusesShortStock(t *testing.T) {
	s, p, prod := replayFixture(t)
	_, err := s.Checkout(context.Background(), p, models.CheckoutRequest{
		Items: []models.CheckoutItem{{ProductID: prod, QtyMilli: 12000}}, PaymentMethod: models.MethodCash,
	})
	if err == nil {
		t.Fatal("a live sale must still refuse to oversell")
	}
}

func TestReplayKeepsOfflinePriceAndCashier(t *testing.T) {
	s, p, prod := replayFixture(t)
	s.db.Exec(`INSERT INTO users (username, full_name, role_id) VALUES ('cash2','Wanjiku', ?)`, p.RoleID)
	var other int64
	s.db.QueryRow(`SELECT id FROM users WHERE username='cash2'`).Scan(&other)
	captured := time.Now().Add(-2 * time.Hour).UTC()
	// Price raised from 500 to 700 after the offline sale.
	s.db.Exec(`UPDATE products SET price_cents = 700, updated_at = ? WHERE id = ?`, time.Now().UTC().Format(nowStampLayout), prod)
	res := s.Sync(context.Background(), p, []models.CheckoutRequest{{
		Items:             []models.CheckoutItem{{ProductID: prod, QtyMilli: 1000, UnitPriceCents: 500}},
		PaymentMethod:     models.MethodCash,
		ClientUUID:        "offline-price-1",
		OfflineCapturedAt: captured.Format(time.RFC3339Nano),
		OfflineCashierID:  other,
	}})
	if res[0].Error != "" {
		t.Fatalf("replay failed: %+v", res[0])
	}
	o, _ := s.GetOrder(res[0].OrderID)
	if o.TotalCents != 500 {
		t.Fatalf("total = %d, want the offline price 500", o.TotalCents)
	}
	if o.CashierID != other {
		t.Fatalf("cashier = %d, want the till user %d", o.CashierID, other)
	}
	// A price claim on an UNCHANGED product still needs the permission.
	res = s.Sync(context.Background(), p, []models.CheckoutRequest{{
		Items:         []models.CheckoutItem{{ProductID: prod, QtyMilli: 1000, UnitPriceCents: 1}},
		PaymentMethod: models.MethodCash, ClientUUID: "offline-price-2",
		OfflineCapturedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}})
	if res[0].Error == "" {
		t.Fatal("an invented price must not slip through the offline path")
	}
}

func TestReplayOfflineMpesaCode(t *testing.T) {
	s, p, prod := replayFixture(t)
	captured := time.Now().Add(-time.Hour).UTC()
	res := s.Sync(context.Background(), p, []models.CheckoutRequest{{
		Items:             []models.CheckoutItem{{ProductID: prod, QtyMilli: 1000}},
		PaymentMethod:     models.MethodMpesa,
		PaymentMode:       models.ModeManual,
		MpesaReceipt:      "sjk1abc2de",
		ClientUUID:        "offline-mpesa-1",
		OfflineCapturedAt: captured.Format(time.RFC3339Nano),
	}})
	if res[0].Error != "" || res[0].NeedsReview {
		t.Fatalf("valid offline M-Pesa replay: %+v", res[0])
	}
	o, _ := s.GetOrder(res[0].OrderID)
	if o.Status != models.OrderPaid {
		t.Fatalf("status = %s, want PAID", o.Status)
	}
	if o.PaidAt != o.CreatedAt {
		t.Fatalf("paid_at %s should be the offline time %s", o.PaidAt, o.CreatedAt)
	}

	// Same code on a second offline sale: recorded, flagged, never lost.
	res = s.Sync(context.Background(), p, []models.CheckoutRequest{{
		Items:         []models.CheckoutItem{{ProductID: prod, QtyMilli: 1000}},
		PaymentMethod: models.MethodMpesa, PaymentMode: models.ModeManual,
		MpesaReceipt: "SJK1ABC2DE", ClientUUID: "offline-mpesa-2",
	}})
	if res[0].Error != "" || res[0].Rejected {
		t.Fatalf("duplicate code must not reject the sale: %+v", res[0])
	}
	if !res[0].NeedsReview || res[0].OrderID == 0 {
		t.Fatalf("duplicate code must be flagged on a recorded order: %+v", res[0])
	}
	if !flagged(s, res[0].OrderID) {
		t.Fatal("order must carry the discrepancy flag")
	}
	o2, _ := s.GetOrder(res[0].OrderID)
	if o2.Status != models.OrderPending {
		t.Fatalf("unverified sale should wait for the owner, got %s", o2.Status)
	}
}

func TestReplayMissingProductIsRejectedNotTransient(t *testing.T) {
	s, p, _ := replayFixture(t)
	res := s.Sync(context.Background(), p, []models.CheckoutRequest{{
		Items: []models.CheckoutItem{{ProductID: 99999, QtyMilli: 1000}}, PaymentMethod: models.MethodCash, ClientUUID: "gone-1",
	}})
	if res[0].Error == "" || !res[0].Rejected {
		t.Fatalf("missing product should be a definite refusal (till keeps it for the owner): %+v", res[0])
	}
}

// /sync needs only pos.sell; a typed code must not confirm payment for a
// user who could not confirm it by hand online (payments.manual).
func TestReplayOfflineMpesaNeedsManualPermission(t *testing.T) {
	s, p, prod := replayFixture(t)
	p.Permissions = map[string]bool{"pos.sell": true}
	res := s.Sync(context.Background(), p, []models.CheckoutRequest{{
		Items:         []models.CheckoutItem{{ProductID: prod, QtyMilli: 1000}},
		PaymentMethod: models.MethodMpesa, PaymentMode: models.ModeManual,
		MpesaReceipt: "QWE1RTY2UI", ClientUUID: "offline-mpesa-noperm",
	}})
	if res[0].Error != "" || res[0].Rejected || !res[0].NeedsReview {
		t.Fatalf("sale must be recorded and flagged, not confirmed: %+v", res[0])
	}
	o, _ := s.GetOrder(res[0].OrderID)
	if o.Status != models.OrderPending || !flagged(s, o.ID) {
		t.Fatalf("status=%s flagged=%v, want PENDING + flagged", o.Status, flagged(s, o.ID))
	}
}
