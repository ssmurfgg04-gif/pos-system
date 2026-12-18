package services

import (
	"context"
	"errors"
	"strings"
	"testing"

	"posapp/internal/models"
)

func laybyStock(t *testing.T, f *moneyFixture) int64 {
	t.Helper()
	var q int64
	f.s.db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID).Scan(&q)
	return q
}

// TestLaybyDepositInstalmentsAndSale: the deposit holds the goods, the
// instalments add up, the last one rings up an ordinary paid sale at
// the locked price, and the drawer and the books see the money once.
func TestLaybyDepositInstalmentsAndSale(t *testing.T) {
	f := newMoneyTill(t)
	p := f.principal()
	items := []LaybyLineInput{{ProductID: f.prodID, QtyMilli: 2000}}

	if _, err := f.s.CreateLayby(p, LaybyCreateRequest{CustomerID: f.cust.ID, Items: items, DepositCents: 10000}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("a deposit under 20%% must be refused, got %v", err)
	}
	if _, err := f.s.CreateLayby(p, LaybyCreateRequest{Items: items, DepositCents: 30000}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("a lay-by with no customer must be refused, got %v", err)
	}
	if _, err := f.s.CreateLayby(p, LaybyCreateRequest{CustomerID: f.cust.ID, Items: items, DepositCents: 120000}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("paying it all today is a normal sale, got %v", err)
	}
	if _, err := f.s.CreateLayby(p, LaybyCreateRequest{CustomerID: f.cust.ID, Items: []LaybyLineInput{{ProductID: f.prodID, QtyMilli: 1500}}, DepositCents: 30000}); err == nil || !strings.Contains(err.Error(), "whole units") {
		t.Fatalf("half a unit must be refused, got %v", err)
	}
	if _, err := f.s.CreateLayby(p, LaybyCreateRequest{CustomerID: f.cust.ID, Items: []LaybyLineInput{{ProductID: f.prodID, QtyMilli: 60000}}, DepositCents: 900000}); !errors.Is(err, ErrInsufficientStock) {
		t.Fatalf("more than the shelf holds must be refused, got %v", err)
	}
	if got := laybyStock(t, f); got != 50000 {
		t.Fatalf("refused lay-bys moved stock: %d", got)
	}

	lb, err := f.s.CreateLayby(p, LaybyCreateRequest{CustomerID: f.cust.ID, Items: items, DepositCents: 30000, DueDate: "2027-02-28", Note: "school shoes"})
	if err != nil {
		t.Fatal(err)
	}
	if lb.Status != LaybyOpen || lb.TotalCents != 120000 || lb.PaidCents != 30000 || lb.BalanceCents != 90000 || !strings.HasPrefix(lb.Number, "LB") {
		t.Fatalf("lay-by = %+v", lb)
	}
	if len(lb.Items) != 1 || lb.Items[0].HeldMilli != 2000 || lb.Items[0].UnitPriceCents != 60000 {
		t.Fatalf("items = %+v", lb.Items)
	}
	if got := laybyStock(t, f); got != 48000 {
		t.Fatalf("the goods must be held off the shelf: stock %d", got)
	}
	var holds int64
	f.s.db.QueryRow(`SELECT COALESCE(SUM(delta_milli),0) FROM stock_movements WHERE kind = 'LAYBY_HOLD'`).Scan(&holds)
	if holds != -2000 {
		t.Fatalf("hold movement = %d", holds)
	}

	// The shelf price goes up; the lay-by keeps its price.
	if _, err := f.s.db.Exec(`UPDATE products SET price_cents = 70000 WHERE id = ?`, f.prodID); err != nil {
		t.Fatal(err)
	}

	if _, err := f.s.PayLayby(p, lb.ID, LaybyPayRequest{AmountCents: 100000}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("overpaying must be refused, got %v", err)
	}
	if _, err := f.s.PayLayby(p, lb.ID, LaybyPayRequest{AmountCents: 40000, Method: "mpesa", Reference: "QWE1234567"}); err == nil || !strings.Contains(err.Error(), "permission") {
		t.Fatalf("an M-Pesa code needs payments.manual, got %v", err)
	}
	mp := f.principal()
	mp.Permissions = map[string]bool{"payments.manual": true}
	if _, err := f.s.PayLayby(mp, lb.ID, LaybyPayRequest{AmountCents: 40000, Method: "mpesa", Reference: "qwe1234567"}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.PayLayby(mp, lb.ID, LaybyPayRequest{AmountCents: 1000, Method: "mpesa", Reference: "QWE1234567"}); !errors.Is(err, ErrDuplicateReceipt) {
		t.Fatalf("the same M-Pesa code twice must be refused, got %v", err)
	}

	done, err := f.s.PayLayby(p, lb.ID, LaybyPayRequest{AmountCents: 50000, Method: "cash"})
	if err != nil {
		t.Fatal(err)
	}
	if done.Status != LaybyCompleted || done.OrderID == 0 || done.CompleteError != "" || done.OrderNumber == "" {
		t.Fatalf("the last instalment must finish the sale: %+v", done)
	}
	order, err := f.s.GetOrder(done.OrderID)
	if err != nil {
		t.Fatal(err)
	}
	if order.Status != models.OrderPaid || order.TotalCents != 120000 {
		t.Fatalf("sale = %s %d", order.Status, order.TotalCents)
	}
	var method string
	var unit int64
	f.s.db.QueryRow(`SELECT method FROM payments WHERE order_id = ?`, done.OrderID).Scan(&method)
	f.s.db.QueryRow(`SELECT unit_price_cents FROM order_items WHERE order_id = ?`, done.OrderID).Scan(&unit)
	if method != "layby" || unit != 60000 {
		t.Fatalf("payment %q, unit price %d", method, unit)
	}
	if got := laybyStock(t, f); got != 48000 {
		t.Fatalf("collecting must not move stock twice: %d", got)
	}
	var held int64
	f.s.db.QueryRow(`SELECT COALESCE(SUM(held_milli),0) FROM layby_items WHERE layby_id = ?`, lb.ID).Scan(&held)
	if held != 0 {
		t.Fatalf("held left after collection: %d", held)
	}
	if _, err := f.s.PayLayby(p, lb.ID, LaybyPayRequest{AmountCents: 100}); !errors.Is(err, ErrLaybyClosed) {
		t.Fatalf("a finished lay-by takes no more money, got %v", err)
	}

	// The cashier's drawer counts the cash instalments once (not the sale).
	tabIn, out := f.s.drawerMoves(p.ID, "2000-01-01", "")
	if tabIn != 80000 || out != 0 {
		t.Fatalf("drawer = in %d out %d", tabIn, out)
	}

	// The day's books still balance with lay-by money in them.
	today := eatToday()
	j, err := f.s.Journal(today, today)
	if err != nil {
		t.Fatal(err)
	}
	d := j.Days[0]
	if d.DebitCents != d.CreditCents {
		t.Fatalf("journal unbalanced: %+v", d)
	}
	var dep int64
	for _, l := range d.Lines {
		if l.Account == "layby_deposits" {
			dep += l.CreditCents - l.DebitCents
		}
	}
	if dep != 0 {
		t.Fatalf("a collected lay-by leaves no money held: %d", dep)
	}

	// Voiding the collected sale flags the money owed back.
	vp := f.principal()
	vp.Permissions = map[string]bool{"pos.void": true}
	if _, err := f.s.Void(done.OrderID, "wrong size", vp); err != nil {
		t.Fatal(err)
	}
	var disc int
	var desc string
	f.s.db.QueryRow(`SELECT discrepancy FROM orders WHERE id = ?`, done.OrderID).Scan(&disc)
	f.s.db.QueryRow(`SELECT result_desc FROM payments WHERE order_id = ?`, done.OrderID).Scan(&desc)
	if disc != 1 || !strings.Contains(desc, "lay-by money to refund") {
		t.Fatalf("void of a lay-by sale: discrepancy %d, %q", disc, desc)
	}
}

// TestLaybyCancelPutsGoodsBack: cancelling gives the goods back to the
// shelf, hands back the agreed cash and books what the shop keeps.
func TestLaybyCancelPutsGoodsBack(t *testing.T) {
	f := newMoneyTill(t)
	p := f.principal()
	lb, err := f.s.CreateLayby(p, LaybyCreateRequest{CustomerID: f.cust.ID, Items: []LaybyLineInput{{ProductID: f.prodID, QtyMilli: 3000}}, DepositCents: 50000})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.CancelLayby(p, lb.ID, LaybyCancelRequest{RefundCents: 10000}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("a cancel needs a reason, got %v", err)
	}
	if _, err := f.s.CancelLayby(p, lb.ID, LaybyCancelRequest{Reason: "changed mind", RefundCents: 60000}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("refunding more than was paid must be refused, got %v", err)
	}
	c, err := f.s.CancelLayby(p, lb.ID, LaybyCancelRequest{Reason: "changed mind", RefundCents: 40000})
	if err != nil {
		t.Fatal(err)
	}
	if c.Status != LaybyCancelled || c.KeptCents != 10000 || c.CancelReason != "changed mind" {
		t.Fatalf("cancelled = %+v", c)
	}
	if got := laybyStock(t, f); got != 50000 {
		t.Fatalf("cancelled goods must be back on the shelf: %d", got)
	}
	if _, err := f.s.CancelLayby(p, lb.ID, LaybyCancelRequest{Reason: "again"}); !errors.Is(err, ErrLaybyClosed) {
		t.Fatalf("cancelling twice must be refused, got %v", err)
	}
	if _, err := f.s.CompleteLayby(p, lb.ID); !errors.Is(err, ErrLaybyClosed) {
		t.Fatalf("a cancelled lay-by can't be sold, got %v", err)
	}
	in, out := f.s.drawerMoves(p.ID, "2000-01-01", "")
	if in != 50000 || out != 40000 {
		t.Fatalf("drawer = in %d out %d", in, out)
	}
	j, err := f.s.Journal(eatToday(), eatToday())
	if err != nil {
		t.Fatal(err)
	}
	if d := j.Days[0]; d.DebitCents != d.CreditCents {
		t.Fatalf("journal unbalanced: %+v", d)
	}
	list, err := f.s.ListLaybys(LaybyCancelled, f.cust.ID)
	if err != nil || len(list) != 1 {
		t.Fatalf("list = %v %v", list, err)
	}
}

// TestLaybyMethodIsServerOnly: the "layby" tender can't be used to ring
// up a sale for free from the till.
func TestLaybyMethodIsServerOnly(t *testing.T) {
	f := newMoneyTill(t)
	_, err := f.s.Checkout(context.Background(), f.principal(), models.CheckoutRequest{
		Items: []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}}, PaymentMethod: models.MethodLayby,
	})
	if err == nil || !strings.Contains(err.Error(), "invalid payment method") {
		t.Fatalf("a bare lay-by checkout must be refused, got %v", err)
	}
	if got := laybyStock(t, f); got != 50000 {
		t.Fatalf("stock moved: %d", got)
	}
	// An open lay-by that isn't paid can't be finished.
	lb, err := f.s.CreateLayby(f.principal(), LaybyCreateRequest{CustomerID: f.cust.ID, Items: []LaybyLineInput{{ProductID: f.prodID, QtyMilli: 1000}}, DepositCents: 20000})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.CompleteLayby(f.principal(), lb.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("an unpaid lay-by can't be finished, got %v", err)
	}
	if _, err := f.s.settings.Update(map[string]string{"layby_min_deposit_pct": "150"}); err == nil {
		t.Fatal("a deposit percent over 99 was accepted")
	}
}
