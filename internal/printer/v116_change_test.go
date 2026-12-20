package printer

import (
	"strings"
	"testing"

	"posapp/internal/models"
)

// v1.16: a cash sale's paper receipt showed only "Paid by cash", with no
// cash given or change.
func TestV116ReceiptPrintsCashGivenAndChange(t *testing.T) {
	o := &models.Order{
		Number: "ORD202612200001", Status: models.OrderPaid,
		SubtotalCents: 155000, TotalCents: 155000,
		CreatedAt: "2026-12-20T10:00:00Z", PaidAt: "2026-12-20T10:00:00Z",
		Items: []models.OrderItem{
			{ID: 1, ProductID: 1, Name: "Tee", SKU: "T-1", QtyMilli: 1000, UnitPriceCents: 155000, LineTotalCents: 155000},
		},
		Payments: []models.Payment{
			{ID: 1, Method: models.MethodCash, AmountCents: 155000, TenderedCents: 200000, Status: "COMPLETED"},
		},
	}
	raw, err := Render(BuildReceiptData(o, "Shop", "", "", "", "KES"), 48)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	text := extractPrintable(raw)
	for _, want := range []string{"Cash given: KES 2,000.00", "Change: KES 450.00"} {
		if !strings.Contains(text, want) {
			t.Fatalf("receipt lacks %q:\n%s", want, text)
		}
	}
	// No tendered amount recorded (older sales): no change lines.
	o.Payments[0].TenderedCents = 0
	raw, _ = Render(BuildReceiptData(o, "Shop", "", "", "", "KES"), 48)
	if strings.Contains(extractPrintable(raw), "Change:") {
		t.Fatal("printed change for a sale with no cash given recorded")
	}
}
