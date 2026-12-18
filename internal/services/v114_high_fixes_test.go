package services

// v114_high_fixes_test.go — one regression test per high finding of the
// December 2026 review. Each failed before its fix.

import (
	"context"
	"errors"
	"testing"
	"time"

	"posapp/internal/auth"
	"posapp/internal/models"
)

func (f *moneyFixture) manager() *auth.Principal {
	p := f.principal()
	p.Permissions = map[string]bool{"payments.apply_discount": true}
	return p
}

// Returns refunded the shelf price: a KES 1,200 basket sold for KES 1,000
// after a KES 200 discount refunded KES 600 per unit (KES 1,200 for both).
func TestV114ReturnRefundsWhatWasPaid(t *testing.T) {
	f := newMoneyTill(t)
	o, err := f.s.Checkout(context.Background(), f.manager(), models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 2000}},
		PaymentMethod: models.MethodCash, ClientUUID: "v114-ret-1", DiscountCents: 20000,
	})
	if err != nil {
		t.Fatalf("checkout: %v", err)
	}
	if o.TotalCents != 100000 {
		t.Fatalf("total = %d, want 100000", o.TotalCents)
	}
	line := o.Items[0].ID
	var got int64
	for i := 0; i < 3; i++ { // 0.7 + 0.7 + 0.6 units: odd splits still add up
		q := int64(700)
		if i == 2 {
			q = 600
		}
		r, err := f.s.CreateReturn(models.CreateReturnRequest{OrderID: o.ID, Method: models.RefundCash,
			Lines: []models.CreateReturnLine{{OrderItemID: line, QtyMilli: q}}}, f.principal())
		if err != nil {
			t.Fatalf("return %d: %v", i, err)
		}
		got += r.TotalCents
		if i == 0 && r.TotalCents != 35000 {
			t.Fatalf("0.7 of 2 units refunded %d, want 35000 (paid share, not shelf price 42000)", r.TotalCents)
		}
	}
	if got != 100000 {
		t.Fatalf("whole line refunded %d in parts, want exactly the 100000 paid", got)
	}

	// Older lines (no stored paid amount) share what the order took.
	o2, err := f.s.Checkout(context.Background(), f.manager(), models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}},
		PaymentMethod: models.MethodCash, ClientUUID: "v114-ret-2", DiscountCents: 10000,
	})
	if err != nil {
		t.Fatalf("checkout 2: %v", err)
	}
	f.s.db.Exec(`UPDATE order_items SET paid_cents = 0 WHERE order_id = ?`, o2.ID)
	r, err := f.s.CreateReturn(models.CreateReturnRequest{OrderID: o2.ID, Method: models.RefundCash,
		Lines: []models.CreateReturnLine{{OrderItemID: o2.Items[0].ID, QtyMilli: 1000}}}, f.principal())
	if err != nil {
		t.Fatalf("return 2: %v", err)
	}
	if r.TotalCents != 50000 {
		t.Fatalf("legacy line refunded %d, want 50000", r.TotalCents)
	}
}

// A void after a return put the whole sale back: stock and money for the
// returned part moved twice.
func TestV114VoidAfterReturnIsRefused(t *testing.T) {
	f := newMoneyTill(t)
	o, err := f.checkout(models.MethodCash, 0, "v114-void-1")
	if err != nil {
		t.Fatalf("checkout: %v", err)
	}
	if _, err := f.s.CreateReturn(models.CreateReturnRequest{OrderID: o.ID, Method: models.RefundCash,
		Lines: []models.CreateReturnLine{{OrderItemID: o.Items[0].ID, QtyMilli: 1000}}}, f.principal()); err != nil {
		t.Fatalf("return: %v", err)
	}
	var before int64
	f.s.db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID).Scan(&before)
	if _, err := f.s.Void(o.ID, "changed mind", f.principal()); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("void after return: err = %v, want ErrInvalidState", err)
	}
	var after int64
	var status string
	f.s.db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID).Scan(&after)
	f.s.db.QueryRow(`SELECT status FROM orders WHERE id = ?`, o.ID).Scan(&status)
	if after != before || status != models.OrderPaid {
		t.Fatalf("void moved stock %d -> %d / status %s", before, after, status)
	}
}

// Retrying the M-Pesa prompt on a split sale asked for the whole bill
// (KES 600) although KES 200 was already paid in cash.
func TestV114MpesaRetryAsksOnlyForTheRest(t *testing.T) {
	f := newMoneyTill(t)
	order, err := f.s.Checkout(context.Background(), f.principal(), models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}},
		PaymentMethod: models.MethodMpesa, CustomerPhone: "0711223344", ClientUUID: "v114-stk-1",
		SplitPayments: []models.SplitLeg{
			{Method: models.MethodCash, AmountCents: 20000},
			{Method: models.MethodMpesa, AmountCents: 40000, Phone: "0711223344"},
		},
	})
	if err != nil {
		t.Fatalf("split checkout: %v", err)
	}
	// No M-Pesa rail in tests: the push itself fails, the new leg is what matters.
	_, _ = f.s.RetrySTKWithPhone(context.Background(), order.ID, "0711223344", f.principal())
	var amount int64
	f.s.db.QueryRow(`SELECT amount_cents FROM payments WHERE order_id = ? AND method = 'mpesa' ORDER BY id DESC LIMIT 1`, order.ID).Scan(&amount)
	if amount != 40000 {
		t.Fatalf("retry asked for %d, want the remaining 40000", amount)
	}
}

// Cash taken against tabs and cash refunds never reached the expected
// drawer, so every such shift closed "over" or "short".
func TestV114CashUpCountsTabCashAndRefunds(t *testing.T) {
	f := newMoneyTill(t)
	p := f.principal()
	if _, err := f.s.OpenShift(p, 5000); err != nil {
		t.Fatalf("open shift: %v", err)
	}
	if _, err := f.checkout(models.MethodAccount, f.cust.ID, "v114-tab-1"); err != nil {
		t.Fatalf("tab 1: %v", err)
	}
	if _, err := f.s.RecordCustomerPayment(f.cust.ID, 10000, "walk-in", p); err != nil {
		t.Fatalf("tab payment: %v", err)
	}
	sale, err := f.checkout(models.MethodCash, 0, "v114-cash-1")
	if err != nil {
		t.Fatalf("cash sale: %v", err)
	}
	if _, err := f.s.CreateReturn(models.CreateReturnRequest{OrderID: sale.ID, Method: models.RefundCash,
		Lines: []models.CreateReturnLine{{OrderItemID: sale.Items[0].ID, QtyMilli: 1000}}}, p); err != nil {
		t.Fatalf("return: %v", err)
	}
	tab2, err := f.checkout(models.MethodAccount, f.cust.ID, "v114-tab-2")
	if err != nil {
		t.Fatalf("tab 2: %v", err)
	}
	if _, err := f.s.SettleTab(tab2.ID, models.MethodCash, "", p); err != nil {
		t.Fatalf("settle: %v", err)
	}
	// float 5000 + cash sale 60000 + tab cash 10000 - refund 60000 + settle 60000
	const want = 75000
	sh, _ := f.s.CurrentShift(p.ID)
	rep, err := f.s.GetShiftReport(sh.ID)
	if err != nil {
		t.Fatalf("report: %v", err)
	}
	if rep.ExpectedCashCents != want || rep.TabCashCents != 70000 || rep.CashRefundsCents != 60000 {
		t.Fatalf("X report expected %d (tab %d, refunds %d), want %d (70000, 60000)",
			rep.ExpectedCashCents, rep.TabCashCents, rep.CashRefundsCents, want)
	}
	closed, err := f.s.CloseShift(p, want)
	if err != nil {
		t.Fatalf("close: %v", err)
	}
	if closed.ExpectedCents != want || closed.VarianceCents != 0 {
		t.Fatalf("close expected %d variance %d, want %d / 0", closed.ExpectedCents, closed.VarianceCents, want)
	}
}

// A return rung up on another till never reached the till that sold the
// goods (the event was never sent, and its lines were dropped on arrival),
// so KRA never got a credit note for it.
func TestV114ReturnOnAnotherTillSendsCreditNote(t *testing.T) {
	a, b, ca, cb, pr, prodID, _ := v34Tills(t)
	fake := &fakeEtims{reply: func(body map[string]any) (map[string]any, int, error) {
		if body["kind"] == "R" {
			return signedReply(2), 200, nil
		}
		return signedReply(1), 200, nil
	}}
	useFakeEtims(t, fake)
	a.settings.Set("etims_enabled", "true")
	a.settings.Set("etims_enabled_at", "2000-01-01T00:00:00.000Z")
	o, err := a.Checkout(context.Background(), pr, models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: prodID, QtyMilli: 2000}},
		PaymentMethod: models.MethodCash, ClientUUID: "v114-xtill-1"})
	if err != nil {
		t.Fatalf("checkout: %v", err)
	}
	a.EtimsTick()
	if st := a.etimsStampFor("S", o.ID); st == nil || st.Status != "signed" {
		t.Fatalf("sale not signed: %+v", st)
	}
	a.TeamSyncNow("t")
	cb.pull(b)
	var bOrder, bItem int64
	b.db.QueryRow(`SELECT id FROM orders WHERE client_uuid = 'v114-xtill-1'`).Scan(&bOrder)
	b.db.QueryRow(`SELECT id FROM order_items WHERE order_id = ?`, bOrder).Scan(&bItem)
	if bOrder == 0 {
		t.Fatal("sale did not reach till B")
	}
	var bUser int64
	b.db.QueryRow(`SELECT id FROM users WHERE username='cash1'`).Scan(&bUser)
	if _, err := b.CreateReturn(models.CreateReturnRequest{OrderID: bOrder, Method: models.RefundCash,
		Lines: []models.CreateReturnLine{{OrderItemID: bItem, QtyMilli: 1000}}},
		&auth.Principal{ID: bUser, Username: "cash1", Active: true}); err != nil {
		t.Fatalf("return on B: %v", err)
	}
	b.TeamSyncNow("t")
	ca.pull(a)
	var aRet, aLineItem, aQty int64
	a.db.QueryRow(`SELECT id FROM returns WHERE order_id = ?`, o.ID).Scan(&aRet)
	a.db.QueryRow(`SELECT order_item_id, qty_milli FROM return_items WHERE return_id = ?`, aRet).Scan(&aLineItem, &aQty)
	if aRet == 0 || aLineItem != o.Items[0].ID || aQty != 1000 {
		t.Fatalf("return on A: id %d, line %d (want %d), qty %d (want 1000)", aRet, aLineItem, o.Items[0].ID, aQty)
	}
	a.EtimsTick()
	if st := a.etimsStampFor("R", aRet); st == nil || st.Status != "signed" {
		t.Fatalf("credit note for B's return not sent from A: %+v", st)
	}
}

// eTIMS reported only the till that pressed Connect; the other tills of
// the store sold without telling KRA.
func TestV114EtimsReachesEveryTill(t *testing.T) {
	a, b, _, cb, _, prodID, _ := v34Tills(t)
	fake := &fakeEtims{reply: func(body map[string]any) (map[string]any, int, error) { return signedReply(1), 200, nil }}
	useFakeEtims(t, fake)
	// A shop that connected before this release: on, with the audit row
	// of the owner who pressed Connect.
	// (Owner holds "Manage eTIMS and payment settings for every till",
	// as migration v43 gives every Owner and Admin role.)
	a.db.Exec(`INSERT INTO roles (name, permissions) VALUES ('Owner', '["settings.money"]')`)
	a.db.Exec(`INSERT INTO users (username, role_id) SELECT 'boss', id FROM roles WHERE name = 'Owner'`)
	var boss int64
	a.db.QueryRow(`SELECT id FROM users WHERE username = 'boss'`).Scan(&boss)
	a.settings.Set("etims_enabled", "true")
	a.settings.Set("etims_enabled_at", "2000-01-01T00:00:00.000Z")
	a.settings.Set("kra_pin", "P051234567X")
	a.Audit(boss, "boss", "ETIMS_CONNECTED", "settings", "", "production")
	a.TeamSyncNow("t") // the one-time share is queued at the end of a cycle
	a.TeamSyncNow("t") // and pushed by the next
	cb.pull(b)
	if !b.EtimsEnabled() || b.settings.Get("etims_enabled_at") != "2000-01-01T00:00:00.000Z" || b.settings.Get("kra_pin") != "P051234567X" {
		t.Fatalf("till B: enabled=%v at=%q pin=%q", b.EtimsEnabled(), b.settings.Get("etims_enabled_at"), b.settings.Get("kra_pin"))
	}
	var bUser, bProd int64
	b.db.QueryRow(`SELECT id FROM users WHERE username='cash1'`).Scan(&bUser)
	b.db.QueryRow(`SELECT id FROM products WHERE sku='SKU-P0'`).Scan(&bProd)
	_ = prodID
	o, err := b.Checkout(context.Background(), &auth.Principal{ID: bUser, Username: "cash1", Active: true}, models.CheckoutRequest{
		Items: []models.CheckoutItem{{ProductID: bProd, QtyMilli: 1000}}, PaymentMethod: models.MethodCash, ClientUUID: "v114-b-sale"})
	if err != nil {
		t.Fatalf("B checkout: %v", err)
	}
	b.EtimsTick()
	if st := b.etimsStampFor("S", o.ID); st == nil || st.Status != "signed" {
		t.Fatalf("till B's sale was not reported: %+v", st)
	}

	// A cashier's till cannot switch KRA reporting off for the store.
	raw := []byte(`{"values":{"etims_enabled":"false"},"actorRole":"Cashier"}`)
	if err := b.applyConfig(raw); err != nil {
		t.Fatal(err)
	}
	if !b.EtimsEnabled() {
		t.Fatal("a cashier's config event switched eTIMS off")
	}
}

// Review #6: typing an M-Pesa receipt code on a tab sale (instead of
// tapping Settle) marked the sale paid but left the customer's balance,
// so they were billed again.
func TestV114ReceiptCodeOnTabClearsBalance(t *testing.T) {
	f := newMoneyTill(t)
	order, err := f.checkout(models.MethodAccount, f.cust.ID, "v114-tab-code")
	if err != nil {
		t.Fatalf("tab checkout: %v", err)
	}
	if f.balance(f.cust.ID) != 60000 {
		t.Fatalf("balance after charge = %d, want 60000", f.balance(f.cust.ID))
	}
	o, err := f.s.ManualConfirm(order.ID, "QAB1C2D3E4", f.principal())
	if err != nil {
		t.Fatalf("manual confirm: %v", err)
	}
	if o.Status != models.OrderPaid {
		t.Fatalf("status = %s, want PAID", o.Status)
	}
	if got := f.balance(f.cust.ID); got != 0 {
		t.Fatalf("balance after the code = %d, want 0 (the tab is paid)", got)
	}
}

// Review #4: an offline upload could claim any price once the product had
// been edited at all. Only a price the shelf really had then is kept.
func TestV114OfflineUploadCannotNameAnyPrice(t *testing.T) {
	s, p, prod := replayFixture(t) // shelf 500
	captured := time.Now().Add(-2 * time.Hour).UTC()
	// The product is edited after the sale, but its price never changes.
	s.db.Exec(`UPDATE products SET name = 'Renamed', updated_at = ? WHERE id = ?`, time.Now().UTC().Format(nowStampLayout), prod)
	res := s.Sync(context.Background(), p, []models.CheckoutRequest{{
		Items:             []models.CheckoutItem{{ProductID: prod, QtyMilli: 1000, UnitPriceCents: 1}},
		PaymentMethod:     models.MethodCash,
		ClientUUID:        "v114-any-price",
		OfflineCapturedAt: captured.Format(time.RFC3339Nano),
	}})
	if res[0].Error == "" {
		o, _ := s.GetOrder(res[0].OrderID)
		t.Fatalf("an invented offline price was accepted: total %d", o.TotalCents)
	}
	// A real price change: the old shelf price is still honoured.
	s.db.Exec(`UPDATE products SET price_cents = 700, updated_at = ? WHERE id = ?`, time.Now().UTC().Format(nowStampLayout), prod)
	res = s.Sync(context.Background(), p, []models.CheckoutRequest{{
		Items:             []models.CheckoutItem{{ProductID: prod, QtyMilli: 1000, UnitPriceCents: 500}},
		PaymentMethod:     models.MethodCash,
		ClientUUID:        "v114-old-price",
		OfflineCapturedAt: captured.Format(time.RFC3339Nano),
	}})
	if res[0].Error != "" {
		t.Fatalf("the real old price was refused: %+v", res[0])
	}
	// Another cashier's name on the upload is kept but flagged.
	s.db.Exec(`INSERT INTO users (username, full_name, role_id) VALUES ('cash9','Otieno', ?)`, p.RoleID)
	var other int64
	s.db.QueryRow(`SELECT id FROM users WHERE username='cash9'`).Scan(&other)
	res = s.Sync(context.Background(), p, []models.CheckoutRequest{{
		Items:             []models.CheckoutItem{{ProductID: prod, QtyMilli: 1000}},
		PaymentMethod:     models.MethodCash,
		ClientUUID:        "v114-other-name",
		OfflineCapturedAt: captured.Format(time.RFC3339Nano),
		OfflineCashierID:  other,
	}})
	if res[0].Error != "" || !flagged(s, res[0].OrderID) {
		t.Fatalf("a sale sent under another cashier's name must be flagged: %+v", res[0])
	}
}
