package services

import (
	"context"
	"testing"

	"posapp/internal/models"
	"posapp/internal/mpesa"
)

// v1.17.1: an M-Pesa sale's receipt goes to the number the M-Pesa request
// went to, and when the cashier fixes a wrong number the receipt follows
// the fixed one, with nothing typed again.
func TestV1171ReceiptFollowsFixedMpesaNumber(t *testing.T) {
	f := newMoneyTill(t)
	f.s.mock = mpesa.NewMock(0, 0)
	f.s.Settings().Set("mpesa_env", "mock")
	t.Setenv("ALLOW_MOCK_PAYMENTS", "true")
	ctx := context.Background()

	order, err := f.s.Checkout(ctx, f.principal(), models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}},
		PaymentMethod: models.MethodMpesa,
		CustomerPhone: "0745111222",
		ClientUUID:    "v1171-fix-number",
	})
	if err != nil {
		t.Fatalf("checkout: %v", err)
	}
	if order.CustomerPhone != "254745111222" {
		t.Fatalf("receipt number = %q, want the M-Pesa number", order.CustomerPhone)
	}
	fixed, err := f.s.RetrySTKWithPhone(ctx, order.ID, "0746333444", f.principal())
	if err != nil {
		t.Fatalf("resend to fixed number: %v", err)
	}
	if fixed.CustomerPhone != "254746333444" {
		t.Fatalf("after the fix the receipt number = %q, want 254746333444", fixed.CustomerPhone)
	}
}

// A saved customer's own number still comes first.
func TestV1171SavedCustomerNumberFirst(t *testing.T) {
	f := newMoneyTill(t)
	ctx := context.Background()
	c, err := f.s.CreateCustomer("Achieng", "0733444555", "", "", 0, "retail", f.principal())
	if err != nil {
		t.Fatal(err)
	}
	order, err := f.s.Checkout(ctx, f.principal(), models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}},
		PaymentMethod: models.MethodCash,
		CustomerID:    c.ID,
		CustomerPhone: "0712000000",
		ClientUUID:    "v1171-saved-first",
	})
	if err != nil {
		t.Fatalf("checkout: %v", err)
	}
	if order.CustomerPhone != "254733444555" {
		t.Fatalf("got %q, want the saved customer's number", order.CustomerPhone)
	}
}
