package printer

import (
	"bytes"
	"context"
	"image"
	"strings"
	"testing"

	"posapp/internal/models"
)

// v1.17 receipt findings: amounts on every payment line, the phone
// hidden, pay-later owed with a signature line, cancelled sales say the
// money was given back, long text wraps on 58 mm, pictures are centred.

func TestV117SplitPaymentShowsAmountsAndHidesPhone(t *testing.T) {
	o := &models.Order{Number: "ORD9", Status: models.OrderPaid, SubtotalCents: 85000, TotalCents: 85000,
		Items: []models.OrderItem{{Name: "Shirt", QtyMilli: 1000, UnitPriceCents: 85000, LineTotalCents: 85000}},
		Payments: []models.Payment{
			{Method: models.MethodCash, Status: "COMPLETED", AmountCents: 35000},
			{Method: models.MethodMpesa, Status: "COMPLETED", AmountCents: 50000, MpesaReceipt: "SLK4H7", Phone: "254712345678"},
		}}
	text := extractPrintable(mustRender(t, BuildReceiptData(o, "Shop", "", "", "", "KES"), 48))
	for _, want := range []string{"Paid by cash", "350.00", "Paid by M-Pesa SLK4H7 0712***678", "500.00", "SALES RECEIPT", "1 item"} {
		if !strings.Contains(text, want) {
			t.Fatalf("receipt lacks %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "254712345678") {
		t.Fatalf("full phone number printed:\n%s", text)
	}
}

func TestV117PayLaterReceiptShowsOwedAndSignature(t *testing.T) {
	o := &models.Order{Number: "ORD10", Status: models.OrderPending, SubtotalCents: 55000, TotalCents: 55000,
		CustomerName: "Kamau",
		Items:        []models.OrderItem{{Name: "Paint", QtyMilli: 2000, UnitPriceCents: 27500, LineTotalCents: 55000}},
		Payments:     []models.Payment{{Method: models.MethodAccount, Status: "PENDING", AmountCents: 55000}}}
	text := extractPrintable(mustRender(t, BuildReceiptData(o, "Shop", "", "", "", "KES"), 32))
	for _, want := range []string{"Pay later (still owed)", "Owed:", "KES 550.00", "Customer signature:", "2 items"} {
		if !strings.Contains(text, want) {
			t.Fatalf("receipt lacks %q:\n%s", want, text)
		}
	}
}

func TestV117CancelledReprintSaysGivenBack(t *testing.T) {
	o := &models.Order{Number: "ORD11", Status: models.OrderVoided, SubtotalCents: 1000, TotalCents: 1000, VoidReason: "Wrong item",
		Items:    []models.OrderItem{{Name: "Soap", QtyMilli: 1000, UnitPriceCents: 1000, LineTotalCents: 1000}},
		Payments: []models.Payment{{Method: models.MethodCash, Status: "VOIDED", AmountCents: 1000}}}
	text := extractPrintable(mustRender(t, BuildReceiptData(o, "Shop", "", "", "", "KES"), 48))
	if strings.Contains(text, "Paid by cash") {
		t.Fatalf("cancelled sale still says PAID:\n%s", text)
	}
	for _, want := range []string{"CANCELLED SALE", "Cash - given back", "*** CANCELLED ***", "Reason: Wrong item"} {
		if !strings.Contains(text, want) {
			t.Fatalf("receipt lacks %q:\n%s", want, text)
		}
	}
}

func TestV117LongTextWrapsOn58mm(t *testing.T) {
	st := &models.EtimsStamp{Status: "signed", SdcID: "KRACU0100000001", CurRcptNo: 7, TotRcptNo: 9,
		IntrlData: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", RcptSign: "SIGNATURE1", SdcDateTime: "20261114143005"}
	d := BuildReceiptData(&models.Order{Number: "ORD12", Status: models.OrderPaid, SubtotalCents: 100, TotalCents: 100,
		Items: []models.OrderItem{{Name: "Item", QtyMilli: 1000, UnitPriceCents: 100, LineTotalCents: 100, TaxType: "B"}}},
		"Shop", "Shop 4, Muthithi Road next to the mall, Westlands, Nairobi", "", "Exchange within 7 days with this receipt please", "KES")
	d.Etims = st
	text := extractPrintable(mustRender(t, d, 32))
	for _, want := range []string{"Shop 4, Muthithi Road next to", "Westlands, Nairobi",
		"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123", "456789", "Exchange within 7 days with this", "receipt please", "1.00 B", "TAX INVOICE"} {
		if !strings.Contains(text, want) {
			t.Fatalf("58mm receipt lacks %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "...") || strings.Contains(text, "Westlands, Nairobi.") {
		t.Fatalf("text was cut instead of wrapped:\n%s", text)
	}
}

func TestV117LogoIsCentredBeforeItPrints(t *testing.T) {
	d := BuildReceiptData(&models.Order{Number: "O", Status: models.OrderPaid}, "Shop", "", "", "", "KES")
	d.Logo = image.NewGray(image.Rect(0, 0, 64, 16))
	raw := mustRender(t, d, 48)
	img := bytes.Index(raw, []byte{0x1d, 'v', 48, 0})
	align := bytes.Index(raw, []byte{0x1b, 'a', 1})
	if img < 0 || align < 0 || align > img {
		t.Fatalf("centring (at %d) must be sent before the logo (at %d)", align, img)
	}
	if logoDots(576) != 344 || logoDots(384) != 224 {
		t.Fatalf("logo widths %d / %d", logoDots(576), logoDots(384))
	}
}

func TestV117RefundSlip(t *testing.T) {
	raw, err := RenderSlip(Slip{Title: "REFUND SLIP", Number: "RET-1", When: "20/12/2026 10:00",
		Before:     []SlipRow{{"For receipt:", "ORD202612200001"}},
		Items:      []SlipItem{{Name: "Shirt", QtyMilli: 1000, PriceCents: 55000, TotalCents: 55000}},
		TotalLabel: "REFUND", TotalCents: 55000,
		After: []SlipRow{{"Paid back by:", "Cash"}}}, SlipShop{Name: "Shop", Currency: "KES"}, 32)
	if err != nil {
		t.Fatal(err)
	}
	text := extractPrintable(raw)
	for _, want := range []string{"REFUND SLIP", "RET-1", "ORD202612200001", "Shirt", "REFUND", "KES 550.00", "Paid back by:"} {
		if !strings.Contains(text, want) {
			t.Fatalf("slip lacks %q:\n%s", want, text)
		}
	}
}

func TestMaskPhone(t *testing.T) {
	for in, want := range map[string]string{"254712345678": "0712***678", "0712345678": "0712***678", "+254 112 345 678": "0112***678", "123": "123"} {
		if got := MaskPhone(in); got != want {
			t.Errorf("MaskPhone(%q) = %q, want %q", in, got, want)
		}
	}
}

func mustRender(t *testing.T, d ReceiptData, cols int) []byte {
	t.Helper()
	raw, err := Render(d, cols)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// Slips print from their own queue after receipts, and a printer with no
// paper stops the slip and tells the cashier which slip it was.
func TestV117SlipQueuePrintsAndReportsFailure(t *testing.T) {
	db, st, _ := testShop(t)
	fp := newFakePrinter(t)
	st.Set("printer_target", fp.target())
	w := NewWorker(db, st)
	w.LoadSlip = func(kind string, refID int64) (*Slip, error) {
		return &Slip{Title: "LAY-BY PAYMENT", Number: "LBY-7", TotalLabel: "PAID NOW", TotalCents: 50000,
			After: []SlipRow{{"Balance left:", "KES 1,500.00"}}}, nil
	}
	var events []Event
	w.OnEvent = func(e Event) { events = append(events, e) }
	if _, err := w.EnqueueSlip(KindLayby, 3, 0); err != nil {
		t.Fatal(err)
	}
	w.tick(context.Background())
	got := string(fp.received())
	if !strings.Contains(got, "LAY-BY PAYMENT") || !strings.Contains(got, "Balance left:") {
		t.Fatalf("slip not printed: %q", got)
	}
	var status string
	db.QueryRow(`SELECT status FROM print_slips ORDER BY id DESC LIMIT 1`).Scan(&status)
	if status != "printed" {
		t.Fatalf("slip status %q", status)
	}
	fp.paperOut = true
	if _, err := w.QueueSlip(KindReturn, 9, 0); err != nil {
		t.Fatal(err)
	}
	w.tick(context.Background())
	db.QueryRow(`SELECT status FROM print_slips ORDER BY id DESC LIMIT 1`).Scan(&status)
	if status != "failed" || len(events) != 1 || !strings.HasPrefix(events[0].Message, "The refund slip didn't print.") {
		t.Fatalf("status %q events %+v", status, events)
	}
}
