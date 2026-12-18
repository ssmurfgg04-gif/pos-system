package services

import (
	"testing"
	"time"

	"posapp/internal/auth"
	"posapp/internal/models"
	"posapp/internal/mpesa"
)

func TestAgeMovesFIFO(t *testing.T) {
	now := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	ago := func(d int) time.Time { return now.AddDate(0, 0, -d) }
	moves := []ledgerMove{
		{ago(100), 10_000}, // over 90
		{ago(70), 20_000},  // 61-90
		{ago(40), 30_000},  // 31-60
		{ago(5), 40_000},   // current
		{ago(2), -15_000},  // pays the 100-day charge and 5,000 of the 70-day one
	}
	b, oldest := ageMoves(moves, 85_000, now)
	want := AgeingBuckets{Current: 40_000, D31to60: 30_000, D61to90: 15_000}
	if b != want || oldest != 70 {
		t.Fatalf("buckets = %+v oldest %d, want %+v oldest 70", b, oldest, want)
	}
	// The till's balance is higher than the ledger explains: the gap is old.
	b, _ = ageMoves(moves, 95_000, now)
	if b.Over90 != 10_000 || b.Total() != 95_000 {
		t.Fatalf("undated gap = %+v", b)
	}
	// Lower than the ledger: the oldest open debt goes first.
	b, _ = ageMoves(moves, 50_000, now)
	if b != (AgeingBuckets{Current: 40_000, D31to60: 10_000}) {
		t.Fatalf("trimmed = %+v", b)
	}
	// Overpaid, then charged again: the spare payment covers the new charge.
	b, _ = ageMoves([]ledgerMove{{ago(50), 1000}, {ago(45), -3000}, {ago(1), 5000}}, 3000, now)
	if b != (AgeingBuckets{Current: 3000}) {
		t.Fatalf("spare = %+v", b)
	}
	if b, _ := ageMoves(moves, 0, now); b.Total() != 0 {
		t.Fatal("a customer who owes nothing has debt buckets")
	}
}

func TestDebtAgeingAndStatement(t *testing.T) {
	f := newMoneyTill(t)
	old, err := f.checkout(models.MethodAccount, f.cust.ID, "v115-age-1")
	if err != nil {
		t.Fatal(err)
	}
	past := time.Now().UTC().AddDate(0, 0, -75).Format(nowStampLayout)
	f.s.db.Exec(`UPDATE customer_ledger SET created_at = ? WHERE order_id = ?`, past, old.ID)
	if _, err := f.checkout(models.MethodAccount, f.cust.ID, "v115-age-2"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.RecordCustomerPayment(f.cust.ID, 30_000, "part payment", f.principal()); err != nil {
		t.Fatal(err)
	}
	rep, err := f.s.DebtAgeing()
	if err != nil {
		t.Fatal(err)
	}
	if len(rep.Customers) != 1 {
		t.Fatalf("customers = %+v", rep.Customers)
	}
	a := rep.Customers[0]
	if a.BalanceCents != 90_000 || a.Buckets.D61to90 != 30_000 || a.Buckets.Current != 60_000 || a.OldestDays < 74 {
		t.Fatalf("ageing = %+v", a)
	}
	if rep.Totals.Total() != 90_000 {
		t.Fatalf("totals = %+v", rep.Totals)
	}

	from := time.Now().UTC().AddDate(0, 0, -10).Format("2006-01-02")
	st, err := f.s.CustomerStatementFor(f.cust.ID, from, "")
	if err != nil {
		t.Fatal(err)
	}
	if st.OpeningCents != 60_000 || st.ChargesCents != 60_000 || st.PaymentsCents != 30_000 || st.ClosingCents != 90_000 {
		t.Fatalf("statement = %+v", st)
	}
	if len(st.Lines) != 2 || st.Lines[1].BalanceCents != 90_000 {
		t.Fatalf("lines = %+v", st.Lines)
	}
	if len(st.OpenTabOrders) != 2 {
		t.Fatalf("open tabs = %+v", st.OpenTabOrders)
	}
	if _, err := f.s.CustomerStatementFor(f.cust.ID, "2026-12-10", "2026-12-01"); err == nil {
		t.Fatal("a statement ending before it starts was accepted")
	}
}

// seedTabOrder makes a pending tab sale of amount for a new customer, with
// its charge on the customer's account. Returns (orderID, accountLegID, customerID).
func seedTabOrder(t *testing.T, s *Service, amount int64) (int64, int64, int64) {
	t.Helper()
	cashier := seedCashierOnce(t, s)
	cust, err := s.CreateCustomer("Tab Customer", "0711000111", "", "", 1_000_000, "retail", &auth.Principal{ID: cashier, Username: "bf-cashier"})
	if err != nil {
		t.Fatal(err)
	}
	res, err := s.db.Exec(s.db.Rebind(`INSERT INTO orders (number, status, subtotal_cents, total_cents, cashier_id, client_uuid, customer_id, created_at)
                VALUES ('ORD-TAB-1', 'PENDING', ?, ?, ?, 'uuid-tab-1', ?, ?)`), amount, amount, cashier, cust.ID, nowStamp())
	if err != nil {
		t.Fatal(err)
	}
	orderID, _ := res.LastInsertId()
	res, err = s.db.Exec(s.db.Rebind(`INSERT INTO payments (order_id, method, mode, amount_cents, status, created_at)
                VALUES (?, 'account', '', ?, 'PENDING', ?)`), orderID, amount, nowStamp())
	if err != nil {
		t.Fatal(err)
	}
	legID, _ := res.LastInsertId()
	tx, _ := s.db.Begin()
	if err := recordLedgerTx(tx, s.db.Rebind, cust.ID, orderID, models.LedgerCharge, amount, 0, "tab charge ORD-TAB-1", cashier); err != nil {
		t.Fatal(err)
	}
	tx.Commit()
	return orderID, legID, cust.ID
}

func custBalance(s *Service, id int64) int64 {
	var b int64
	s.db.QueryRow(`SELECT balance_cents FROM customers WHERE id = ?`, id).Scan(&b)
	return b
}

func TestSettleTabByMpesaPrompt(t *testing.T) {
	s := seedSTKLegService(t)
	oldURL := cloudBaseURL
	pushes := 0
	srv := buniCloudFake(t, func(in map[string]any) map[string]any {
		pushes++
		if in["amount"] != float64(116000) || in["phone"] != "254711000111" {
			t.Errorf("push = %v", in)
		}
		return map[string]any{"ok": true, "merchant_request_id": "m-1", "checkout_request_id": "ws_CO_TAB" + string(rune('0'+pushes)), "customer_message": "ok"}
	}, nil)
	cloudBaseURL = srv.URL
	t.Cleanup(func() { cloudBaseURL = oldURL })
	armBuni(s)
	orderID, legID, custID := seedTabOrder(t, s, 116000)
	p := &auth.Principal{ID: 1, Username: "admin", Active: true}

	// First prompt: the customer cancels. The tab stays exactly as it was.
	if _, err := s.SettleTabSTK(t.Context(), orderID, "0711000111", p); err != nil {
		t.Fatalf("send prompt: %v", err)
	}
	cb, _ := mpesa.ParseCallback(buniCallback("ws_CO_TAB1", 1032, 0, ""))
	s.HandleCallback(cb)
	assertOrderStatus(t, s, orderID, models.OrderPending)
	assertPaymentStatus(t, s, legID, "PENDING")
	if custBalance(s, custID) != 116000 {
		t.Fatal("a cancelled prompt changed what the customer owes")
	}

	// Second prompt: paid.
	if s.stkPromptBusy(orderID, 0) {
		s.db.Exec(`UPDATE payments SET created_at = ? WHERE order_id = ? AND method = 'mpesa'`, time.Now().UTC().Add(-10*time.Minute).Format(nowStampLayout), orderID)
	}
	if _, err := s.SettleTabSTK(t.Context(), orderID, "0711000111", p); err != nil {
		t.Fatalf("second prompt: %v", err)
	}
	cb, _ = mpesa.ParseCallback(buniCallback("ws_CO_TAB2", 0, 1160.00, "TABPAID001"))
	if _, err := s.HandleCallback(cb); err != nil {
		t.Fatalf("callback: %v", err)
	}
	assertOrderStatus(t, s, orderID, models.OrderPaid)
	assertPaymentStatus(t, s, legID, "VOIDED")
	if b := custBalance(s, custID); b != 0 {
		t.Fatalf("balance after M-Pesa settle = %d, want 0", b)
	}
	// The till's own settle can't post it again.
	if _, err := s.SettleTab(orderID, "cash", "", p); err == nil {
		t.Fatal("a settled tab was settled again")
	}
	var payments int
	s.db.QueryRow(`SELECT COUNT(*) FROM customer_ledger WHERE order_id = ? AND kind = 'payment'`, orderID).Scan(&payments)
	if payments != 1 {
		t.Fatalf("ledger payments = %d, want 1", payments)
	}
}

func TestSettleTabPromptNeedsATab(t *testing.T) {
	f := newMoneyTill(t)
	o, err := f.checkout(models.MethodCash, 0, "v115-cash-tab")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.SettleTabSTK(t.Context(), o.ID, "0711000111", f.principal()); err == nil {
		t.Fatal("a paid cash sale took an M-Pesa prompt")
	}
}
