package services

import (
	"context"
	"strings"
	"testing"

	"posapp/internal/models"
	"posapp/internal/mpesa"
)

// v1.16: one M-Pesa sale sent the prompt twice. Checkout pushed it, then
// the till called Resend straight away, which superseded the live prompt
// and pushed a second one. The order now says the prompt went out, and a
// Resend moments later leaves the live prompt alone.
func TestV116CheckoutSendsOnePrompt(t *testing.T) {
	f := newMoneyTill(t)
	f.s.mock = mpesa.NewMock(0, 0)
	f.s.Settings().Set("mpesa_env", "mock")
	t.Setenv("ALLOW_MOCK_PAYMENTS", "true")
	ctx := context.Background()

	order, err := f.s.Checkout(ctx, f.principal(), models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}},
		PaymentMethod: models.MethodMpesa,
		CustomerPhone: "0711223344",
		ClientUUID:    "v116-stk-once",
	})
	if err != nil {
		t.Fatalf("checkout: %v", err)
	}
	last := order.Payments[len(order.Payments)-1]
	if last.Status != models.PaymentPending || !last.PromptSent {
		t.Fatalf("checkout leg: status=%s promptSent=%v, want PENDING with the prompt sent", last.Status, last.PromptSent)
	}

	// The old till called Resend at once: it must not push again.
	again, err := f.s.RetrySTKWithPhone(ctx, order.ID, "0711223344", f.principal())
	if err != nil {
		t.Fatalf("resend: %v", err)
	}
	if n := auditCountFor(t, f, "STK_INITIATED", order.Number); n != 1 {
		t.Fatalf("STK pushes = %d, want 1", n)
	}
	pending := 0
	for _, pm := range again.Payments {
		if pm.Status == models.PaymentFailed && strings.Contains(pm.ResultDesc, "superseded") {
			t.Fatalf("the live prompt was superseded: %+v", pm)
		}
		if pm.Status == models.PaymentPending {
			pending++
		}
	}
	if pending != 1 {
		t.Fatalf("pending legs = %d, want 1", pending)
	}

	// A different number is a real correction: it pushes.
	if _, err := f.s.RetrySTKWithPhone(ctx, order.ID, "0722000111", f.principal()); err != nil {
		t.Fatalf("resend to new number: %v", err)
	}
	if n := auditCountFor(t, f, "STK_INITIATED", order.Number); n != 2 {
		t.Fatalf("after a new number, pushes = %d, want 2", n)
	}

	// Past the window, a Resend to the same number pushes again.
	old := stkRepushWindow
	stkRepushWindow = 0
	t.Cleanup(func() { stkRepushWindow = old })
	if _, err := f.s.RetrySTKWithPhone(ctx, order.ID, "0722000111", f.principal()); err != nil {
		t.Fatalf("late resend: %v", err)
	}
	if n := auditCountFor(t, f, "STK_INITIATED", order.Number); n != 3 {
		t.Fatalf("late resend pushes = %d, want 3", n)
	}
}

// The training (mock) provider never reported an amount, so every training
// M-Pesa sale completed flagged "check amount".
func TestV116MockSaleIsNotFlagged(t *testing.T) {
	f := newMoneyTill(t)
	f.s.mock = mpesa.NewMock(0, 0)
	f.s.Settings().Set("mpesa_env", "mock")
	f.s.Settings().Set("mpesa_mock_delay_ms", "0")
	t.Setenv("ALLOW_MOCK_PAYMENTS", "true")
	ctx := context.Background()
	f.s.mock.Configure(0, 0)

	order, err := f.s.Checkout(ctx, f.principal(), models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}},
		PaymentMethod: models.MethodMpesa,
		CustomerPhone: "0711223344",
		ClientUUID:    "v116-mock-amount",
	})
	if err != nil {
		t.Fatalf("checkout: %v", err)
	}
	var payID int64
	var checkoutID string
	f.s.db.QueryRow(`SELECT id, checkout_request_id FROM payments WHERE order_id = ? AND status = 'PENDING'`, order.ID).Scan(&payID, &checkoutID)
	f.s.mock.Configure(0, 0)
	res, err := f.s.mock.QuerySTK(ctx, checkoutID)
	if err != nil {
		t.Fatalf("query: %v", err)
	}
	if res.AmountCents != 60000 {
		t.Fatalf("mock amount = %d, want 60000", res.AmountCents)
	}
	if _, err := f.s.completePayment(payID, res.MpesaReceiptNumber, res.AmountCents, res.ResultDesc); err != nil {
		t.Fatalf("complete: %v", err)
	}
	got, _ := f.s.GetOrder(order.ID)
	if got.Status != models.OrderPaid {
		t.Fatalf("status = %s, want PAID", got.Status)
	}
	for _, pm := range got.Payments {
		if pm.Discrepancy {
			t.Fatalf("training sale flagged for review: %+v", pm)
		}
	}
}

func auditCountFor(t *testing.T, f *moneyFixture, action, number string) int {
	t.Helper()
	var n int
	if err := f.s.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action = ? AND entity_id = ?`, action, number).Scan(&n); err != nil {
		t.Fatalf("audit count: %v", err)
	}
	return n
}

// v1.16: the cash handed over is kept on the cash leg, so the receipt can
// show cash given and change. Less than the amount due is not recorded.
func TestV116CashTenderedIsKept(t *testing.T) {
	f := newMoneyTill(t)
	ctx := context.Background()
	order, err := f.s.Checkout(ctx, f.principal(), models.CheckoutRequest{
		Items:             []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}},
		PaymentMethod:     models.MethodCash,
		ClientUUID:        "v116-tendered",
		CashTenderedCents: 100000,
	})
	if err != nil {
		t.Fatalf("checkout: %v", err)
	}
	if got := order.Payments[0].TenderedCents; got != 100000 {
		t.Fatalf("tendered = %d, want 100000", got)
	}
	short, err := f.s.Checkout(ctx, f.principal(), models.CheckoutRequest{
		Items:             []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}},
		PaymentMethod:     models.MethodCash,
		ClientUUID:        "v116-tendered-short",
		CashTenderedCents: 100,
	})
	if err != nil {
		t.Fatalf("checkout: %v", err)
	}
	if got := short.Payments[0].TenderedCents; got != 0 {
		t.Fatalf("tendered below the total kept as %d, want 0", got)
	}
}

// v1.16: a tab sale's receipt didn't name the customer.
func TestV116TabSaleCarriesCustomerName(t *testing.T) {
	f := newMoneyTill(t)
	o, err := f.checkout(models.MethodAccount, f.cust.ID, "v116-tab-name")
	if err != nil {
		t.Fatalf("tab sale: %v", err)
	}
	if o.CustomerName != "Money Test" {
		t.Fatalf("customer name = %q, want Money Test", o.CustomerName)
	}
}
