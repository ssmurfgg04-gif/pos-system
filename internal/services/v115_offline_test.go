package services

import (
	"context"
	"errors"
	"testing"
	"time"

	"posapp/internal/models"
)

// v1.15 wider offline cover: the sale fingerprint and offline tab sales.

func TestFingerprintIgnoresWhatAReplayAdds(t *testing.T) {
	live := models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: 2, QtyMilli: 1000}, {ProductID: 1, QtyMilli: 500}, {ProductID: 2, QtyMilli: 1000}},
		PaymentMethod: models.MethodCash, ClientUUID: "a",
	}
	queued := models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: 1, QtyMilli: 500, UnitPriceCents: 900}, {ProductID: 2, QtyMilli: 2000, UnitPriceCents: 100}},
		PaymentMethod: models.MethodCash, ClientUUID: "a",
		OfflineCapturedAt: time.Now().Format(time.RFC3339Nano), OfflineCashierID: 9, Note: "x", CustomerPhone: "0711",
	}
	if checkoutFingerprint(live) != checkoutFingerprint(queued) {
		t.Fatal("the same sale sent live and from the queue must match")
	}
	other := queued
	other.Items = []models.CheckoutItem{{ProductID: 1, QtyMilli: 500}, {ProductID: 2, QtyMilli: 3000}}
	if checkoutFingerprint(other) == checkoutFingerprint(queued) {
		t.Fatal("a different basket must not match")
	}
	pack := live
	pack.Items = []models.CheckoutItem{{ProductID: 2, UnitID: 4, QtyMilli: 2000}, {ProductID: 1, QtyMilli: 500}}
	if checkoutFingerprint(pack) == checkoutFingerprint(live) {
		t.Fatal("two packs are not two pieces")
	}
	tab := live
	tab.PaymentMethod = models.MethodAccount
	if checkoutFingerprint(tab) == checkoutFingerprint(live) {
		t.Fatal("a tab sale is not a cash sale")
	}
}

func TestReusedIDLiveIsRefusedNotAnsweredWithTheOldSale(t *testing.T) {
	f := newMoneyTill(t)
	ctx := context.Background()
	first, err := f.s.Checkout(ctx, f.principal(), models.CheckoutRequest{
		Items: []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}}, PaymentMethod: models.MethodCash, ClientUUID: "fp-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	again, err := f.s.Checkout(ctx, f.principal(), models.CheckoutRequest{
		Items: []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}}, PaymentMethod: models.MethodCash, ClientUUID: "fp-1",
	})
	if err != nil || again.ID != first.ID {
		t.Fatalf("a double send must return the same sale: %v %v", again, err)
	}
	_, err = f.s.Checkout(ctx, f.principal(), models.CheckoutRequest{
		Items: []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 3000}}, PaymentMethod: models.MethodCash, ClientUUID: "fp-1",
	})
	if !errors.Is(err, ErrClientUUIDReused) {
		t.Fatalf("want ErrClientUUIDReused, got %v", err)
	}
	// A sale from before v1.15 has no fingerprint and keeps the old rule.
	f.s.db.Exec(`UPDATE orders SET client_fingerprint = '' WHERE id = ?`, first.ID)
	old, err := f.s.Checkout(ctx, f.principal(), models.CheckoutRequest{
		Items: []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 3000}}, PaymentMethod: models.MethodCash, ClientUUID: "fp-1",
	})
	if err != nil || old.ID != first.ID {
		t.Fatalf("pre-v1.15 row: %v %v", old, err)
	}
}

func TestReusedIDOnReplayIsRecordedAsItsOwnSaleOnce(t *testing.T) {
	f := newMoneyTill(t)
	ctx := context.Background()
	at := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339Nano)
	first := f.s.Sync(ctx, f.principal(), []models.CheckoutRequest{{
		Items: []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}}, PaymentMethod: models.MethodCash,
		ClientUUID: "dup-id", OfflineCapturedAt: at,
	}})
	if first[0].Error != "" {
		t.Fatalf("first: %+v", first[0])
	}
	other := models.CheckoutRequest{
		Items: []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 2000}}, PaymentMethod: models.MethodCash,
		ClientUUID: "dup-id", OfflineCapturedAt: at,
	}
	res := f.s.Sync(ctx, f.principal(), []models.CheckoutRequest{other})
	if res[0].Error != "" || res[0].OrderID == first[0].OrderID || !res[0].NeedsReview || res[0].ClientUUID != "dup-id" {
		t.Fatalf("second sale under a used id: %+v", res[0])
	}
	// Sent again: lands on the same row, no third sale, one warning.
	res2 := f.s.Sync(ctx, f.principal(), []models.CheckoutRequest{other})
	if res2[0].OrderID != res[0].OrderID {
		t.Fatalf("resend made another sale: %+v vs %+v", res2[0], res[0])
	}
	var n, warn int
	f.s.db.QueryRow(`SELECT COUNT(*) FROM orders`).Scan(&n)
	f.s.db.QueryRow(`SELECT COUNT(*) FROM order_events WHERE order_id = ? AND kind = 'needs_review' AND message LIKE '%id of a different sale%'`, res[0].OrderID).Scan(&warn)
	if n != 2 || warn != 1 {
		t.Fatalf("orders %d warnings %d", n, warn)
	}
	var stock int64
	f.s.db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID).Scan(&stock)
	if stock != 50000-3000 {
		t.Fatalf("stock %d", stock)
	}
}

func offlineTab(f *moneyFixture, uuid string, qty int64) models.CheckoutRequest {
	return models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: qty}},
		PaymentMethod: models.MethodAccount, CustomerID: f.cust.ID, ClientUUID: uuid,
		OfflineCapturedAt: time.Now().Add(-30 * time.Minute).UTC().Format(time.RFC3339Nano),
	}
}

func TestOfflineTabSaleIsRecordedAndCheckedAgainstTheLimit(t *testing.T) {
	f := newMoneyTill(t)
	ctx := context.Background()
	if got := f.s.PaymentConfig().OfflineTabCapCents; got != 200000 {
		t.Fatalf("default offline tab limit %d", got)
	}
	// KES 1,200 on the tab: under the KES 2,000 limit, recorded cleanly.
	ok := f.s.Sync(ctx, f.principal(), []models.CheckoutRequest{offlineTab(f, "tab-off-1", 2000)})
	if ok[0].Error != "" || ok[0].NeedsReview {
		t.Fatalf("under the limit: %+v", ok[0])
	}
	var owed int64
	f.s.db.QueryRow(`SELECT balance_cents FROM customers WHERE id = ?`, f.cust.ID).Scan(&owed)
	if owed != 120000 {
		t.Fatalf("tab balance %d", owed)
	}
	// KES 3,000: over the limit, still recorded, flagged for the owner.
	over := f.s.Sync(ctx, f.principal(), []models.CheckoutRequest{offlineTab(f, "tab-off-2", 5000)})
	if over[0].Error != "" || !over[0].NeedsReview {
		t.Fatalf("over the limit must be recorded and flagged: %+v", over[0])
	}
	// The customer was switched off before the sale arrived: still recorded.
	f.s.db.Exec(`UPDATE customers SET is_active = 0 WHERE id = ?`, f.cust.ID)
	gone := f.s.Sync(ctx, f.principal(), []models.CheckoutRequest{offlineTab(f, "tab-off-3", 1000)})
	if gone[0].Error != "" || !gone[0].NeedsReview {
		t.Fatalf("inactive customer offline tab: %+v", gone[0])
	}
	// Live, an inactive customer is still refused.
	live := offlineTab(f, "tab-live", 1000)
	live.OfflineCapturedAt = ""
	if _, err := f.s.Checkout(ctx, f.principal(), live); err == nil {
		t.Fatal("live tab sale for an inactive customer must be refused")
	}
	// Offline tabs switched off: the sale that happened is kept and flagged.
	f.s.db.Exec(`UPDATE customers SET is_active = 1 WHERE id = ?`, f.cust.ID)
	_ = f.s.settings.Set("offline_tab_cap_cents", "0")
	if f.s.PaymentConfig().OfflineTabCapCents != 0 {
		t.Fatal("limit 0 must reach the till")
	}
	off := f.s.Sync(ctx, f.principal(), []models.CheckoutRequest{offlineTab(f, "tab-off-4", 1000)})
	if off[0].Error != "" || !off[0].NeedsReview {
		t.Fatalf("offline tabs off: %+v", off[0])
	}
}
