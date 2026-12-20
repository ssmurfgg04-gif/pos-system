package services

import (
	"fmt"
	"time"

	"posapp/internal/models"
	"posapp/internal/printer"
)

// v1.17: the paper slips a customer keeps when money moves without a new
// sale receipt: a refund slip (a KRA credit note when KRA signed it) and
// a lay-by deposit or instalment slip.

// dayFirst turns a stored time into the receipt's day-first form.
func dayFirst(stamp string) string {
	for _, layout := range []string{time.RFC3339, time.RFC3339Nano, "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, stamp); err == nil {
			return t.Local().Format("02/01/2006 15:04")
		}
	}
	return stamp
}

// money formats cents with the shop's currency symbol.
func (s *Service) money(cents int64) string {
	return printer.FormatMoney(cents, s.settings.GetString("currency_symbol", "KES"))
}

// LoadSlip builds a slip for the print queue.
func (s *Service) LoadSlip(kind string, refID int64) (*printer.Slip, error) {
	switch kind {
	case printer.KindReturn:
		return s.returnSlip(refID)
	case printer.KindLayby:
		return s.laybySlip(refID)
	}
	return nil, fmt.Errorf("unknown slip %q", kind)
}

// refundMethodName is the plain name of how a return was paid back.
func refundMethodName(m string) string {
	switch m {
	case models.RefundCash:
		return "Cash"
	case models.RefundStoreCredit:
		return "Store credit"
	}
	return m
}

func (s *Service) returnSlip(id int64) (*printer.Slip, error) {
	d, err := s.GetReturn(id)
	if err != nil {
		return nil, err
	}
	slip := &printer.Slip{
		Title:      "REFUND SLIP",
		Number:     d.Number,
		When:       dayFirst(d.CreatedAt),
		Cashier:    d.CreatedByName,
		Before:     []printer.SlipRow{{Label: "For receipt:", Value: d.OrderNumber}},
		TotalLabel: "REFUND",
		TotalCents: d.TotalCents,
		After:      []printer.SlipRow{{Label: "Paid back by:", Value: refundMethodName(d.Method)}},
	}
	if o, err := s.GetOrder(d.OrderID); err == nil && o.CustomerName != "" {
		slip.Customer = o.CustomerName
	}
	for _, it := range d.Items {
		slip.Items = append(slip.Items, printer.SlipItem{Name: it.Name, QtyMilli: it.QtyMilli,
			PriceCents: it.UnitPriceCents, TotalCents: it.LineTotalCents})
	}
	if d.Reason != "" {
		slip.After = append(slip.After, printer.SlipRow{Label: "Reason:", Value: d.Reason})
	}
	if st := s.etimsStampFor("R", id); st != nil {
		slip.Etims = st
		if st.Status == "signed" {
			slip.Title = "CREDIT NOTE"
		}
	}
	return slip, nil
}

func (s *Service) laybySlip(paymentID int64) (*printer.Slip, error) {
	var laybyID, amount int64
	var method, ref, user, at string
	if err := s.db.QueryRow(s.db.Rebind(`SELECT layby_id, amount_cents, method, reference, user_name, created_at
		FROM layby_payments WHERE id = ?`), paymentID).Scan(&laybyID, &amount, &method, &ref, &user, &at); err != nil {
		return nil, ErrNotFound
	}
	l, err := s.GetLayby(laybyID)
	if err != nil {
		return nil, err
	}
	// What was paid up to and including this payment (a reprint later
	// shows the balance as it was then).
	var paidSoFar int64
	for _, pm := range l.Payments {
		if pm.ID <= paymentID {
			paidSoFar += pm.AmountCents
		}
	}
	title := "LAY-BY PAYMENT"
	if amount < 0 {
		title = "LAY-BY REFUND"
	}
	how := "Cash"
	if method == models.MethodMpesa {
		how = "M-Pesa"
		if ref != "" {
			how += " " + ref
		}
	}
	slip := &printer.Slip{
		Title:      title,
		Number:     l.Number,
		When:       dayFirst(at),
		Cashier:    user,
		Customer:   l.CustomerName,
		TotalLabel: "PAID NOW",
		TotalCents: amount,
		After: []printer.SlipRow{
			{Label: "Paid by:", Value: how},
			{Label: "Lay-by total:", Value: s.money(l.TotalCents)},
			{Label: "Paid so far:", Value: s.money(paidSoFar)},
			{Label: "Balance left:", Value: s.money(l.TotalCents - paidSoFar)},
		},
	}
	if amount < 0 {
		slip.TotalLabel = "GIVEN BACK"
		slip.TotalCents = -amount
	}
	if l.DueDate != "" && l.Status == LaybyOpen {
		slip.After = append(slip.After, printer.SlipRow{Label: "Pay by:", Value: dayFirst(l.DueDate)})
	}
	for _, it := range l.Items {
		slip.Items = append(slip.Items, printer.SlipItem{Name: it.Name, QtyMilli: it.QtyMilli,
			PriceCents: it.UnitPriceCents, TotalCents: it.LineTotalCents})
	}
	return slip, nil
}

// printSlip queues a slip; printing never fails the money move.
func (s *Service) printSlip(kind string, refID, orderID int64, what string) {
	if s.printer == nil {
		return
	}
	if _, err := s.printer.EnqueueSlip(kind, refID, orderID); err != nil {
		s.Audit(0, "system", "PRINT_NOT_QUEUED", kind, what, printer.PlainError(err))
	}
}

// lastLaybyPayment is the newest payment of a lay-by.
func (s *Service) lastLaybyPayment(laybyID int64) int64 {
	var id int64
	_ = s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(MAX(id),0) FROM layby_payments WHERE layby_id = ?`), laybyID).Scan(&id)
	return id
}
