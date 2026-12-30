package services

// receivables.go — v1.15.0 debt ageing and customer statements.
//
// Ageing is first-in, first-out: each payment or credit pays off the
// customer's oldest unpaid charge first, so what is left is the newest
// debt. What remains is put in buckets by how many days old it is (0–30,
// 31–60, 61–90, over 90), which is how shops decide whom to call first.
// The buckets always add up to the customer's balance: if the ledger and
// the balance disagree (old data), the gap counts as the oldest debt.

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"posapp/internal/models"
)

// AgeingBuckets splits what a customer owes by age.
type AgeingBuckets struct {
	Current int64 `json:"current"` // 0 to 30 days
	D31to60 int64 `json:"d31to60"` // 31 to 60 days
	D61to90 int64 `json:"d61to90"` // 61 to 90 days
	Over90  int64 `json:"over90"`  // more than 90 days
}

func (b *AgeingBuckets) add(days int, cents int64) {
	switch {
	case days <= 30:
		b.Current += cents
	case days <= 60:
		b.D31to60 += cents
	case days <= 90:
		b.D61to90 += cents
	default:
		b.Over90 += cents
	}
}

func (b AgeingBuckets) Total() int64 { return b.Current + b.D31to60 + b.D61to90 + b.Over90 }

// CustomerAgeing is one customer's line in the ageing report.
type CustomerAgeing struct {
	CustomerID       int64         `json:"customerId"`
	Name             string        `json:"name"`
	Phone            string        `json:"phone"`
	BalanceCents     int64         `json:"balanceCents"`
	CreditLimitCents int64         `json:"creditLimitCents"`
	Buckets          AgeingBuckets `json:"buckets"`
	OldestDays       int           `json:"oldestDays"` // age of the oldest unpaid charge
	LastPaymentAt    string        `json:"lastPaymentAt,omitempty"`
	LastReminderAt   string        `json:"lastReminderAt,omitempty"` // last SMS reminder (debtreminders.go)
}

// AgeingReport is every customer who owes money, worst first.
type AgeingReport struct {
	AsOf      string           `json:"asOf"`
	Totals    AgeingBuckets    `json:"totals"`
	Customers []CustomerAgeing `json:"customers"`
}

// ledgerMove is one balance movement (+ charge, − payment or credit).
type ledgerMove struct {
	at     time.Time
	amount int64
}

// balanceKind reports whether a ledger kind moves what the customer owes
// (store credit lives in its own column).
func balanceKind(kind string) bool {
	switch kind {
	case models.LedgerCreditTopup, models.LedgerCreditRedeem, models.LedgerRefund:
		return false
	}
	return true
}

func ledgerStampTime(s string) time.Time {
	for _, layout := range []string{nowStampLayout, "2006-01-02 15:04:05", time.RFC3339, "2006-01-02T15:04:05", "2006-01-02"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC()
		}
	}
	return time.Time{}
}

// ageMoves runs FIFO over moves (oldest first) and buckets what is still
// unpaid at now, then reconciles to balance.
func ageMoves(moves []ledgerMove, balance int64, now time.Time) (AgeingBuckets, int) {
	type open struct {
		at   time.Time
		left int64
	}
	var queue []open
	var spare int64 // payments larger than every charge so far
	for _, m := range moves {
		if m.amount > 0 {
			left := m.amount
			if spare > 0 {
				use := min(spare, left)
				spare -= use
				left -= use
			}
			if left > 0 {
				queue = append(queue, open{m.at, left})
			}
			continue
		}
		pay := -m.amount
		for pay > 0 && len(queue) > 0 {
			use := min(pay, queue[0].left)
			queue[0].left -= use
			pay -= use
			if queue[0].left == 0 {
				queue = queue[1:]
			}
		}
		spare += pay
	}
	var b AgeingBuckets
	if balance <= 0 {
		return b, 0
	}
	days := func(t time.Time) int {
		d := int(now.Sub(t).Hours() / 24)
		if d < 0 {
			d = 0
		}
		return d
	}
	// Reconcile to the balance the till holds before bucketing.
	var openTotal int64
	for _, o := range queue {
		openTotal += o.left
	}
	if gap := balance - openTotal; gap > 0 {
		// Debt the ledger can't date counts as the oldest, over 90 days.
		at := now.AddDate(0, 0, -91)
		if len(queue) > 0 && queue[0].at.Before(at) {
			at = queue[0].at
		}
		queue = append([]open{{at, gap}}, queue...)
	} else if gap < 0 {
		extra := -gap // more open than owed: take it off the oldest first
		for extra > 0 && len(queue) > 0 {
			use := min(extra, queue[0].left)
			queue[0].left -= use
			extra -= use
			if queue[0].left == 0 {
				queue = queue[1:]
			}
		}
	}
	for _, o := range queue {
		b.add(days(o.at), o.left)
	}
	oldest := 0
	if len(queue) > 0 {
		oldest = days(queue[0].at)
	}
	return b, oldest
}

func (s *Service) customerMoves(customerID int64, before string) ([]ledgerMove, string, error) {
	q := `SELECT kind, amount_cents, created_at FROM customer_ledger WHERE customer_id = ? AND amount_cents != 0`
	args := []any{customerID}
	if before != "" {
		q += ` AND created_at < ?`
		args = append(args, before)
	}
	rows, err := s.db.Query(s.db.Rebind(q+` ORDER BY id`), args...)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	var out []ledgerMove
	var lastPay string
	for rows.Next() {
		var kind, at string
		var amt int64
		if err := rows.Scan(&kind, &amt, &at); err != nil {
			return nil, "", err
		}
		if !balanceKind(kind) {
			continue
		}
		if kind == models.LedgerPayment && amt < 0 {
			lastPay = at
		}
		out = append(out, ledgerMove{at: ledgerStampTime(at), amount: amt})
	}
	return out, lastPay, rows.Err()
}

// CustomerAgeingNow ages one customer's balance today.
func (s *Service) CustomerAgeingNow(customerID int64) (*CustomerAgeing, error) {
	c, err := s.GetCustomer(customerID)
	if err != nil {
		return nil, err
	}
	return s.ageCustomer(c, time.Now().UTC())
}

func (s *Service) ageCustomer(c *models.Customer, now time.Time) (*CustomerAgeing, error) {
	moves, lastPay, err := s.customerMoves(c.ID, "")
	if err != nil {
		return nil, err
	}
	b, oldest := ageMoves(moves, c.BalanceCents, now)
	return &CustomerAgeing{
		CustomerID: c.ID, Name: c.Name, Phone: c.Phone,
		BalanceCents: max(c.BalanceCents, 0), CreditLimitCents: c.CreditLimitCents,
		Buckets: b, OldestDays: oldest, LastPaymentAt: lastPay,
	}, nil
}

// DebtAgeing lists every customer who owes money, the oldest debt first.
func (s *Service) DebtAgeing() (*AgeingReport, error) {
	rows, err := s.db.Query(`SELECT id FROM customers WHERE balance_cents > 0 ORDER BY id`)
	if err != nil {
		return nil, err
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	reminded := s.lastDebtReminders()
	now := time.Now().UTC()
	rep := &AgeingReport{AsOf: now.Format(nowStampLayout), Customers: []CustomerAgeing{}}
	for _, id := range ids {
		c, err := s.GetCustomer(id)
		if err != nil {
			continue
		}
		a, err := s.ageCustomer(c, now)
		if err != nil {
			return nil, err
		}
		a.LastReminderAt = reminded[id]
		rep.Customers = append(rep.Customers, *a)
		rep.Totals.Current += a.Buckets.Current
		rep.Totals.D31to60 += a.Buckets.D31to60
		rep.Totals.D61to90 += a.Buckets.D61to90
		rep.Totals.Over90 += a.Buckets.Over90
	}
	sort.SliceStable(rep.Customers, func(i, j int) bool {
		a, b := rep.Customers[i], rep.Customers[j]
		if a.Buckets.Over90 != b.Buckets.Over90 {
			return a.Buckets.Over90 > b.Buckets.Over90
		}
		if a.OldestDays != b.OldestDays {
			return a.OldestDays > b.OldestDays
		}
		return a.BalanceCents > b.BalanceCents
	})
	return rep, nil
}

// StatementLine is one row of a customer statement.
type StatementLine struct {
	At           string `json:"at"`
	Kind         string `json:"kind"`
	Description  string `json:"description"`
	OrderID      int64  `json:"orderId,omitempty"`
	ChargeCents  int64  `json:"chargeCents"`
	PaidCents    int64  `json:"paidCents"`
	BalanceCents int64  `json:"balanceCents"`
}

// CustomerStatement is what a customer is sent: opening balance, every
// charge and payment in the period, closing balance and the ageing.
type CustomerStatement struct {
	Customer      models.Customer `json:"customer"`
	From          string          `json:"from"`
	To            string          `json:"to"`
	OpeningCents  int64           `json:"openingCents"`
	ChargesCents  int64           `json:"chargesCents"`
	PaymentsCents int64           `json:"paymentsCents"`
	ClosingCents  int64           `json:"closingCents"`
	Lines         []StatementLine `json:"lines"`
	Ageing        AgeingBuckets   `json:"ageing"`
	OpenTabOrders []OpenTab       `json:"openTabs"`
}

// OpenTab is an unpaid tab sale the customer can settle by M-Pesa.
type OpenTab struct {
	OrderID     int64  `json:"orderId"`
	Number      string `json:"number"`
	AmountCents int64  `json:"amountCents"`
	CreatedAt   string `json:"createdAt"`
}

func statementLabel(kind, note string) string {
	switch kind {
	case models.LedgerCharge:
		return "Pay later sale"
	case models.LedgerPayment:
		return "Payment"
	case models.LedgerOpening:
		return "Opening balance"
	case models.LedgerAdjust:
		if strings.Contains(note, "void") {
			return "Sale cancelled"
		}
		return "Adjustment"
	}
	return kind
}

// CustomerStatementFor builds a statement for from..to (YYYY-MM-DD, both
// days included). Empty from = 30 days before to; empty to = today.
func (s *Service) CustomerStatementFor(customerID int64, from, to string) (*CustomerStatement, error) {
	c, err := s.GetCustomer(customerID)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	toDay := now
	if to != "" {
		t, err := time.Parse("2006-01-02", to)
		if err != nil {
			return nil, fmt.Errorf("%w: to must be YYYY-MM-DD", ErrInvalidInput)
		}
		toDay = t
	}
	fromDay := toDay.AddDate(0, 0, -30)
	if from != "" {
		t, err := time.Parse("2006-01-02", from)
		if err != nil {
			return nil, fmt.Errorf("%w: from must be YYYY-MM-DD", ErrInvalidInput)
		}
		fromDay = t
	}
	if fromDay.After(toDay) {
		return nil, fmt.Errorf("%w: the start date is after the end date", ErrInvalidInput)
	}
	if toDay.Sub(fromDay) > 366*24*time.Hour {
		return nil, fmt.Errorf("%w: a statement covers a year at most", ErrInvalidInput)
	}
	fromStamp := fromDay.Format("2006-01-02") + " 00:00:00"
	toStamp := toDay.AddDate(0, 0, 1).Format("2006-01-02") + " 00:00:00"

	st := &CustomerStatement{Customer: *c, From: fromDay.Format("2006-01-02"), To: toDay.Format("2006-01-02"), Lines: []StatementLine{}, OpenTabOrders: []OpenTab{}}
	before, _, err := s.customerMoves(customerID, fromStamp)
	if err != nil {
		return nil, err
	}
	for _, m := range before {
		st.OpeningCents += m.amount
	}
	rows, err := s.db.Query(s.db.Rebind(`SELECT kind, amount_cents, COALESCE(note,''), order_id, created_at
                FROM customer_ledger WHERE customer_id = ? AND amount_cents != 0 AND created_at >= ? AND created_at < ?
                ORDER BY id`), customerID, fromStamp, toStamp)
	if err != nil {
		return nil, err
	}
	bal := st.OpeningCents
	for rows.Next() {
		var kind, note, at string
		var amt, orderID int64
		if err := rows.Scan(&kind, &amt, &note, &orderID, &at); err != nil {
			rows.Close()
			return nil, err
		}
		if !balanceKind(kind) {
			continue
		}
		bal += amt
		line := StatementLine{At: at, Kind: kind, Description: statementLabel(kind, note), OrderID: orderID, BalanceCents: bal}
		if orderID > 0 {
			var number string
			_ = s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(number,'') FROM orders WHERE id = ?`), orderID).Scan(&number)
			if number != "" {
				line.Description += " " + number
			}
		}
		if amt > 0 {
			line.ChargeCents = amt
			st.ChargesCents += amt
		} else {
			line.PaidCents = -amt
			st.PaymentsCents += -amt
		}
		st.Lines = append(st.Lines, line)
	}
	rows.Close()
	st.ClosingCents = bal
	a, err := s.ageCustomer(c, now)
	if err != nil {
		return nil, err
	}
	st.Ageing = a.Buckets
	tabs, err := s.db.Query(s.db.Rebind(`SELECT o.id, o.number, p.amount_cents, o.created_at FROM orders o
                JOIN payments p ON p.order_id = o.id AND p.method = 'account' AND p.status = 'PENDING'
                WHERE o.customer_id = ? AND o.status = 'PENDING' ORDER BY o.id`), customerID)
	if err != nil {
		return nil, err
	}
	defer tabs.Close()
	for tabs.Next() {
		var t OpenTab
		if err := tabs.Scan(&t.OrderID, &t.Number, &t.AmountCents, &t.CreatedAt); err != nil {
			return nil, err
		}
		st.OpenTabOrders = append(st.OpenTabOrders, t)
	}
	return st, tabs.Err()
}
