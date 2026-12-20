package services

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"posapp/internal/printer"
	"strings"
	"time"

	"posapp/internal/auth"
	"posapp/internal/models"
	"posapp/internal/money"
	"posapp/internal/mpesa"
)

// Lay-by (v1.15): the customer picks the goods, leaves a deposit, and
// pays the rest in instalments. The goods come off the shelf count the
// day the lay-by opens (held, so nobody sells them twice), the price is
// locked at that day's shelf price, and the last instalment turns the
// lay-by into an ordinary paid sale: receipt, eTIMS, loyalty and reports
// see it like any other sale. Cancelling puts the goods back and hands
// back what the shop agrees to refund.
//
// The money paid in instalments is a deposit the shop holds, not a sale
// yet: cash instalments count in the cashier's drawer (drawer_moves), and
// the finished sale is recorded with the payment method "layby" so the
// same money is not counted twice.

const (
	LaybyOpen      = "OPEN"
	LaybyCompleted = "COMPLETED"
	LaybyCancelled = "CANCELLED"

	DrawerLaybyPayment = "LAYBY_PAYMENT" // a cash instalment into the drawer
	DrawerLaybyRefund  = "LAYBY_REFUND"  // cash handed back on a cancelled lay-by
)

// ErrLaybyClosed: the lay-by is already finished or cancelled.
var ErrLaybyClosed = errors.New("this lay-by is closed")

type LaybyItem struct {
	ID             int64  `json:"id"`
	ProductID      int64  `json:"productId"`
	Name           string `json:"name"`
	QtyMilli       int64  `json:"qtyMilli"`
	UnitPriceCents int64  `json:"unitPriceCents"`
	LineTotalCents int64  `json:"lineTotalCents"`
	HeldMilli      int64  `json:"heldMilli"`
}

type LaybyPayment struct {
	ID          int64  `json:"id"`
	AmountCents int64  `json:"amountCents"` // negative = money handed back
	Method      string `json:"method"`
	Reference   string `json:"reference"`
	UserName    string `json:"userName"`
	CreatedAt   string `json:"createdAt"`
}

type Layby struct {
	ID            int64          `json:"id"`
	Number        string         `json:"number"`
	CustomerID    int64          `json:"customerId"`
	CustomerName  string         `json:"customerName"`
	Status        string         `json:"status"`
	TotalCents    int64          `json:"totalCents"`
	PaidCents     int64          `json:"paidCents"`
	BalanceCents  int64          `json:"balanceCents"`
	DueDate       string         `json:"dueDate"`
	Note          string         `json:"note"`
	OrderID       int64          `json:"orderId"`
	OrderNumber   string         `json:"orderNumber"`
	CreatedByName string         `json:"createdByName"`
	CreatedAt     string         `json:"createdAt"`
	ClosedAt      string         `json:"closedAt"`
	CancelReason  string         `json:"cancelReason"`
	KeptCents     int64          `json:"keptCents"`
	Overdue       bool           `json:"overdue"`
	Items         []LaybyItem    `json:"items"`
	Payments      []LaybyPayment `json:"payments"`
	// Set when the last instalment landed but turning it into a sale
	// failed (say a product was switched off since): the money is safe
	// on the lay-by and "Finish sale" retries.
	CompleteError string `json:"completeError,omitempty"`
}

type LaybyLineInput struct {
	ProductID int64 `json:"productId"`
	QtyMilli  int64 `json:"qtyMilli"`
}

type LaybyCreateRequest struct {
	CustomerID   int64            `json:"customerId"`
	Items        []LaybyLineInput `json:"items"`
	DepositCents int64            `json:"depositCents"`
	Method       string           `json:"method"`    // cash | mpesa
	Reference    string           `json:"reference"` // M-Pesa code for mpesa
	DueDate      string           `json:"dueDate"`   // YYYY-MM-DD, optional
	Note         string           `json:"note"`
}

type LaybyPayRequest struct {
	AmountCents int64  `json:"amountCents"`
	Method      string `json:"method"`
	Reference   string `json:"reference"`
}

type LaybyCancelRequest struct {
	Reason      string `json:"reason"`
	RefundCents int64  `json:"refundCents"` // cash handed back; the rest is kept
}

// laybyMinDepositPct is the smallest deposit, as a share of the total.
func (s *Service) laybyMinDepositPct() int64 {
	v := int64(s.settings.GetInt("layby_min_deposit_pct", 20))
	if v < 0 || v > 100 {
		return 20
	}
	return v
}

func laybyBad(format string, a ...any) error {
	return fmt.Errorf("%w: lay-by: %s", ErrInvalidInput, fmt.Sprintf(format, a...))
}

// checkLaybyTender validates one instalment's method and reference.
func (s *Service) checkLaybyTender(tx *sql.Tx, p *auth.Principal, method, ref string) (string, string, error) {
	switch method {
	case "", models.MethodCash:
		return models.MethodCash, "", nil
	case models.MethodMpesa:
		if !p.Can("payments.manual") {
			return "", "", fmt.Errorf("recording an M-Pesa code needs the payments.manual permission")
		}
		if err := mpesa.ValidateReceiptCode(ref); err != nil {
			return "", "", laybyBad("the M-Pesa code should be 10 letters and numbers")
		}
		code := mpesa.CanonicalReceipt(ref)
		var n int
		if err := tx.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM layby_payments WHERE reference = ? AND method = 'mpesa'`), code).Scan(&n); err != nil {
			return "", "", err
		}
		if n == 0 {
			if err := tx.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM payments WHERE mpesa_receipt = ?`), code).Scan(&n); err != nil {
				return "", "", err
			}
		}
		if n > 0 {
			return "", "", fmt.Errorf("%w: %s", ErrDuplicateReceipt, code)
		}
		return models.MethodMpesa, code, nil
	default:
		return "", "", laybyBad("pay by cash or M-Pesa")
	}
}

// laybyTotal prices locked lines exactly as Checkout will price the sale.
func (s *Service) laybyTotal(lines []LaybyItem, taxTypes []string) (int64, error) {
	pct := s.settings.GetFloat("tax_percent", 16)
	if !(pct >= 0 && pct <= models.MaxTaxPercent) {
		return 0, fmt.Errorf("tax_percent misconfigured (0-%d)", models.MaxTaxPercent)
	}
	included := s.settings.GetBool("tax_included", true)
	ml := make([]money.Line, len(lines))
	for i, l := range lines {
		_, rate := s.vatFor(taxTypes[i], false, pct)
		ml[i] = money.Line{AmountCents: l.LineTotalCents, Rate: rate}
	}
	return money.ComputeLines(ml, 0, 0, included).TotalCents, nil
}

func validDueDate(d string) bool {
	if d == "" {
		return true
	}
	_, err := time.Parse("2006-01-02", d)
	return err == nil
}

// CreateLayby opens a lay-by: holds the goods and takes the deposit.
func (s *Service) CreateLayby(p *auth.Principal, req LaybyCreateRequest) (*Layby, error) {
	if req.CustomerID == 0 {
		return nil, laybyBad("a lay-by needs a customer")
	}
	cust, err := s.GetCustomer(req.CustomerID)
	if err != nil {
		return nil, err
	}
	if !cust.Active {
		return nil, fmt.Errorf("customer is inactive")
	}
	if len(req.Items) == 0 {
		return nil, laybyBad("add at least one item")
	}
	if len(req.Items) > models.MaxOrderLines {
		return nil, fmt.Errorf("too many lines (max %d)", models.MaxOrderLines)
	}
	req.DueDate = strings.TrimSpace(req.DueDate)
	if !validDueDate(req.DueDate) {
		return nil, laybyBad("the due date should look like 2027-01-31")
	}

	// Merge repeated products; load and check each one.
	type held struct {
		item     LaybyItem
		sku      string
		taxType  string
		track    bool
		fraction bool
	}
	var order []int64
	byID := map[int64]*held{}
	for _, it := range req.Items {
		if it.QtyMilli <= 0 {
			return nil, errors.New("quantity must be positive")
		}
		if it.QtyMilli > models.MaxOrderQtyMilli {
			return nil, fmt.Errorf("quantity exceeds maximum (%d milli)", models.MaxOrderQtyMilli)
		}
		if h, ok := byID[it.ProductID]; ok {
			h.item.QtyMilli += it.QtyMilli
			if h.item.QtyMilli > models.MaxOrderQtyMilli {
				return nil, fmt.Errorf("quantity exceeds maximum (%d milli)", models.MaxOrderQtyMilli)
			}
			continue
		}
		h := &held{}
		var track, active, batches, fraction, gift int
		err := s.db.QueryRow(s.db.Rebind(`SELECT id, name, COALESCE(sku,''), price_cents, COALESCE(track_stock,1), COALESCE(is_active,1),
                        COALESCE(track_batches,0), COALESCE(allow_fraction,0), COALESCE(is_gift_card,0), COALESCE(etims_tax_type,'')
                        FROM products WHERE id = ?`), it.ProductID).
			Scan(&h.item.ProductID, &h.item.Name, &h.sku, &h.item.UnitPriceCents, &track, &active, &batches, &fraction, &gift, &h.taxType)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return nil, fmt.Errorf("product %d: %w", it.ProductID, ErrNotFound)
			}
			return nil, err
		}
		if active != 1 {
			return nil, fmt.Errorf("%s is inactive", h.item.Name)
		}
		if gift == 1 {
			return nil, laybyBad("gift cards can't go on lay-by")
		}
		if batches == 1 {
			return nil, laybyBad("%s is tracked by batch and can't go on lay-by", h.item.Name)
		}
		if h.item.UnitPriceCents < 0 || h.item.UnitPriceCents > models.MaxPriceCents {
			return nil, fmt.Errorf("product %d price out of range", it.ProductID)
		}
		h.track, h.fraction = track == 1, fraction == 1
		h.item.QtyMilli = it.QtyMilli
		byID[it.ProductID] = h
		order = append(order, it.ProductID)
	}
	lines := make([]LaybyItem, 0, len(order))
	taxTypes := make([]string, 0, len(order))
	for _, id := range order {
		h := byID[id]
		if !h.fraction && h.item.QtyMilli%models.MilliPerUnit != 0 {
			return nil, fmt.Errorf("%s is sold in whole units", h.item.Name)
		}
		h.item.LineTotalCents = milliLineTotal(h.item.UnitPriceCents, h.item.QtyMilli)
		if h.track {
			h.item.HeldMilli = h.item.QtyMilli
		}
		lines = append(lines, h.item)
		taxTypes = append(taxTypes, h.taxType)
	}
	total, err := s.laybyTotal(lines, taxTypes)
	if err != nil {
		return nil, err
	}
	if total <= 0 {
		return nil, laybyBad("the total must be more than zero")
	}
	minDeposit := (total*s.laybyMinDepositPct() + 99) / 100
	if req.DepositCents < minDeposit {
		return nil, laybyBad("the deposit must be at least %d (%d%% of %d)", minDeposit, s.laybyMinDepositPct(), total)
	}
	if req.DepositCents > total {
		return nil, laybyBad("the deposit is more than the total; sell it as a normal sale")
	}
	if req.DepositCents == total {
		return nil, laybyBad("that pays it all today; sell it as a normal sale")
	}

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	method, ref, err := s.checkLaybyTender(tx, p, req.Method, req.Reference)
	if err != nil {
		return nil, err
	}
	now := nowStamp()
	number := ""
	var id int64
	for attempt := 0; attempt < 5; attempt++ {
		var n int64
		if err := tx.QueryRow(`SELECT COUNT(*) FROM laybys`).Scan(&n); err != nil {
			return nil, err
		}
		number = fmt.Sprintf("LB%05d", n+1+int64(attempt))
		var clash int
		if err := tx.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM laybys WHERE number = ?`), number).Scan(&clash); err != nil {
			return nil, err
		}
		if clash == 0 {
			break
		}
	}
	res, err := tx.Exec(s.db.Rebind(`INSERT INTO laybys (number, customer_id, customer_name, status, total_cents, paid_cents, due_date, note,
                created_by, created_by_name, created_at) VALUES (?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, ?)`),
		number, cust.ID, cust.Name, total, req.DepositCents, req.DueDate, truncStr(strings.TrimSpace(req.Note), 300),
		p.ID, principalDisplayName(p), now)
	if err != nil {
		return nil, err
	}
	id, err = res.LastInsertId()
	if err != nil || id == 0 {
		if err := tx.QueryRow(s.db.Rebind(`SELECT id FROM laybys WHERE number = ?`), number).Scan(&id); err != nil {
			return nil, err
		}
	}
	type emit struct {
		sku   string
		delta int64
	}
	var emits []emit
	for i, l := range lines {
		if l.HeldMilli > 0 {
			g, err := tx.Exec(s.db.Rebind(`UPDATE products SET stock_qty_milli = stock_qty_milli - ?, stock_qty = (stock_qty_milli - ?) / 1000 WHERE id = ? AND stock_qty_milli >= ?`),
				l.HeldMilli, l.HeldMilli, l.ProductID, l.HeldMilli)
			if err != nil {
				return nil, err
			}
			if n, _ := g.RowsAffected(); n != 1 {
				return nil, fmt.Errorf("%w: %s", ErrInsufficientStock, l.Name)
			}
			if err := recordStockMoveTx(s, tx, l.ProductID, -l.HeldMilli, models.MoveLaybyHold, number, "set aside for "+cust.Name, p.ID, p.Username); err != nil {
				return nil, err
			}
			emits = append(emits, emit{byID[l.ProductID].sku, -l.HeldMilli})
		}
		if _, err := tx.Exec(s.db.Rebind(`INSERT INTO layby_items (layby_id, product_id, name, qty_milli, unit_price_cents, line_total_cents, held_milli)
                        VALUES (?, ?, ?, ?, ?, ?, ?)`), id, l.ProductID, l.Name, l.QtyMilli, l.UnitPriceCents, l.LineTotalCents, lines[i].HeldMilli); err != nil {
			return nil, err
		}
	}
	if err := s.insertLaybyPaymentTx(tx, p, id, number, req.DepositCents, method, ref, now); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	for _, e := range emits {
		if e.sku != "" {
			s.EmitStockDelta(e.sku, e.delta)
		}
	}
	for _, l := range lines {
		if l.HeldMilli > 0 {
			s.EmitProduct(l.ProductID, false)
		}
	}
	s.Audit(p.ID, p.Username, "LAYBY_OPENED", "layby", number,
		fmt.Sprintf("%s, total %d, deposit %d %s", cust.Name, total, req.DepositCents, method))
	if req.DepositCents > 0 {
		s.printSlip(printer.KindLayby, s.lastLaybyPayment(id), 0, number) // v1.17: proof of the deposit
	}
	return s.GetLayby(id)
}

func (s *Service) insertLaybyPaymentTx(tx *sql.Tx, p *auth.Principal, id int64, number string, amount int64, method, ref, now string) error {
	if _, err := tx.Exec(s.db.Rebind(`INSERT INTO layby_payments (layby_id, amount_cents, method, reference, user_id, user_name, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`), id, amount, method, ref, p.ID, principalDisplayName(p), now); err != nil {
		return err
	}
	if method == models.MethodCash {
		kind := DrawerLaybyPayment
		if amount < 0 {
			kind = DrawerLaybyRefund
		}
		return recordDrawerMoveTx(s, tx, p.ID, kind, amount, "lay-by "+number)
	}
	return nil
}

// PayLayby records an instalment; the one that clears the balance turns
// the lay-by into a paid sale.
func (s *Service) PayLayby(p *auth.Principal, id int64, req LaybyPayRequest) (*Layby, error) {
	if req.AmountCents <= 0 {
		return nil, laybyBad("the amount must be more than zero")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var number, status string
	var total, paid int64
	err = tx.QueryRow(s.db.Rebind(`SELECT number, status, total_cents, paid_cents FROM laybys WHERE id = ?`)+s.db.ForUpdate(), id).
		Scan(&number, &status, &total, &paid)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if status != LaybyOpen {
		return nil, ErrLaybyClosed
	}
	if paid >= total {
		return nil, laybyBad("this lay-by is already paid; finish the sale instead")
	}
	if req.AmountCents > total-paid {
		return nil, laybyBad("that is more than the %d still owed", total-paid)
	}
	method, ref, err := s.checkLaybyTender(tx, p, req.Method, req.Reference)
	if err != nil {
		return nil, err
	}
	g, err := tx.Exec(s.db.Rebind(`UPDATE laybys SET paid_cents = paid_cents + ? WHERE id = ? AND status = 'OPEN' AND paid_cents = ?`), req.AmountCents, id, paid)
	if err != nil {
		return nil, err
	}
	if n, _ := g.RowsAffected(); n != 1 {
		return nil, fmt.Errorf("%w: the lay-by changed, try again", ErrInvalidState)
	}
	if err := s.insertLaybyPaymentTx(tx, p, id, number, req.AmountCents, method, ref, nowStamp()); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.Audit(p.ID, p.Username, "LAYBY_PAYMENT", "layby", number, fmt.Sprintf("%d %s", req.AmountCents, method))
	if paid+req.AmountCents >= total {
		return s.CompleteLayby(p, id) // the sale's receipt is the proof
	}
	s.printSlip(printer.KindLayby, s.lastLaybyPayment(id), 0, number) // v1.17: proof of each instalment
	return s.GetLayby(id)
}

// CompleteLayby turns a fully paid lay-by into a paid sale. Safe to call
// again: the lay-by closes inside the sale's own transaction.
func (s *Service) CompleteLayby(p *auth.Principal, id int64) (*Layby, error) {
	l, err := s.GetLayby(id)
	if err != nil {
		return nil, err
	}
	if l.Status != LaybyOpen {
		return nil, ErrLaybyClosed
	}
	if l.PaidCents < l.TotalCents {
		return nil, laybyBad("%d is still owed", l.TotalCents-l.PaidCents)
	}
	req := models.CheckoutRequest{
		PaymentMethod: models.MethodLayby,
		CustomerID:    l.CustomerID,
		CustomerName:  l.CustomerName,
		Note:          "Lay-by " + l.Number,
		ClientUUID:    "layby-" + s.deviceID() + "-" + l.Number,
		LaybyID:       l.ID,
	}
	if c, err := s.GetCustomer(l.CustomerID); err == nil {
		req.CustomerPhone = c.Phone
	}
	for _, it := range l.Items {
		req.Items = append(req.Items, models.CheckoutItem{ProductID: it.ProductID, QtyMilli: it.QtyMilli, UnitPriceCents: it.UnitPriceCents})
	}
	order, err := s.Checkout(context.Background(), p, req)
	if err != nil {
		out, gerr := s.GetLayby(id)
		if gerr != nil {
			return nil, err
		}
		out.CompleteError = err.Error()
		s.Audit(p.ID, p.Username, "LAYBY_COMPLETE_FAILED", "layby", l.Number, truncStr(err.Error(), 200))
		return out, nil
	}
	s.Audit(p.ID, p.Username, "LAYBY_COMPLETED", "layby", l.Number, "sale "+order.Number)
	return s.GetLayby(id)
}

// laybyRelease is held stock given back when a lay-by closes.
type laybyRelease struct {
	productID int64
	sku       string
	milli     int64
}

// releaseLaybyStockTx puts a lay-by's held goods back on the shelf.
func (s *Service) releaseLaybyStockTx(tx *sql.Tx, p *auth.Principal, id int64, number, note string) ([]laybyRelease, error) {
	rows, err := tx.Query(s.db.Rebind(`SELECT li.product_id, COALESCE(pr.sku,''), li.held_milli FROM layby_items li
                LEFT JOIN products pr ON pr.id = li.product_id WHERE li.layby_id = ? AND li.held_milli > 0`), id)
	if err != nil {
		return nil, err
	}
	var out []laybyRelease
	for rows.Next() {
		var r laybyRelease
		if err := rows.Scan(&r.productID, &r.sku, &r.milli); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, r)
	}
	rows.Close()
	for _, r := range out {
		if _, err := tx.Exec(s.db.Rebind(`UPDATE products SET stock_qty_milli = stock_qty_milli + ?, stock_qty = (stock_qty_milli + ?) / 1000 WHERE id = ?`),
			r.milli, r.milli, r.productID); err != nil {
			return nil, err
		}
		if err := recordStockMoveTx(s, tx, r.productID, r.milli, models.MoveLaybyRelease, number, note, p.ID, p.Username); err != nil {
			return nil, err
		}
	}
	if _, err := tx.Exec(s.db.Rebind(`UPDATE layby_items SET held_milli = 0 WHERE layby_id = ?`), id); err != nil {
		return nil, err
	}
	return out, nil
}

// closeLaybyForSaleTx runs inside Checkout's transaction: it closes the
// lay-by against the new sale and gives back the held goods, which the
// sale then takes off the shelf as an ordinary sale.
func (s *Service) closeLaybyForSaleTx(tx *sql.Tx, p *auth.Principal, laybyID, orderID int64, payable int64, now string) ([]laybyRelease, string, error) {
	var number string
	var total, paid int64
	if err := tx.QueryRow(s.db.Rebind(`SELECT number, total_cents, paid_cents FROM laybys WHERE id = ? AND status = 'OPEN'`), laybyID).
		Scan(&number, &total, &paid); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, "", ErrLaybyClosed
		}
		return nil, "", err
	}
	if paid < total {
		return nil, "", laybyBad("%d is still owed", total-paid)
	}
	g, err := tx.Exec(s.db.Rebind(`UPDATE laybys SET status = 'COMPLETED', order_id = ?, closed_at = ? WHERE id = ? AND status = 'OPEN' AND paid_cents >= total_cents`),
		orderID, now, laybyID)
	if err != nil {
		return nil, "", err
	}
	if n, _ := g.RowsAffected(); n != 1 {
		return nil, "", ErrLaybyClosed
	}
	rel, err := s.releaseLaybyStockTx(tx, p, laybyID, number, "lay-by collected")
	if err != nil {
		return nil, "", err
	}
	note := ""
	if payable != paid {
		// Tax settings changed while the lay-by was open: the sale is
		// recorded at today's sum, the owner reviews the difference.
		note = fmt.Sprintf("lay-by %s took %d; the sale adds up to %d today", number, paid, payable)
	}
	return rel, note, nil
}

// CancelLayby puts the goods back and hands back refundCents in cash.
func (s *Service) CancelLayby(p *auth.Principal, id int64, req LaybyCancelRequest) (*Layby, error) {
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		return nil, laybyBad("say why the lay-by is cancelled")
	}
	if req.RefundCents < 0 {
		return nil, laybyBad("the refund can't be negative")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var number, status string
	var paid int64
	err = tx.QueryRow(s.db.Rebind(`SELECT number, status, paid_cents FROM laybys WHERE id = ?`)+s.db.ForUpdate(), id).Scan(&number, &status, &paid)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if status != LaybyOpen {
		return nil, ErrLaybyClosed
	}
	if req.RefundCents > paid {
		return nil, laybyBad("the refund is more than the %d paid", paid)
	}
	now := nowStamp()
	kept := paid - req.RefundCents
	g, err := tx.Exec(s.db.Rebind(`UPDATE laybys SET status = 'CANCELLED', closed_at = ?, cancel_reason = ?, kept_cents = ?, paid_cents = paid_cents - ?
                WHERE id = ? AND status = 'OPEN'`), now, truncStr(reason, 300), kept, req.RefundCents, id)
	if err != nil {
		return nil, err
	}
	if n, _ := g.RowsAffected(); n != 1 {
		return nil, ErrLaybyClosed
	}
	rel, err := s.releaseLaybyStockTx(tx, p, id, number, "lay-by cancelled")
	if err != nil {
		return nil, err
	}
	if req.RefundCents > 0 {
		if err := s.insertLaybyPaymentTx(tx, p, id, number, -req.RefundCents, models.MethodCash, "refund", now); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	for _, r := range rel {
		if r.sku != "" {
			s.EmitStockDelta(r.sku, r.milli)
		}
		s.EmitProduct(r.productID, false)
	}
	s.Audit(p.ID, p.Username, "LAYBY_CANCELLED", "layby", number,
		fmt.Sprintf("refunded %d cash, kept %d: %s", req.RefundCents, kept, truncStr(reason, 150)))
	return s.GetLayby(id)
}

const laybyColumns = `l.id, l.number, l.customer_id, l.customer_name, l.status, l.total_cents, l.paid_cents, l.due_date, l.note,
        l.order_id, COALESCE(o.number,''), l.created_by_name, l.created_at, l.closed_at, l.cancel_reason, l.kept_cents`

func scanLayby(scan func(...any) error) (Layby, error) {
	var l Layby
	err := scan(&l.ID, &l.Number, &l.CustomerID, &l.CustomerName, &l.Status, &l.TotalCents, &l.PaidCents, &l.DueDate, &l.Note,
		&l.OrderID, &l.OrderNumber, &l.CreatedByName, &l.CreatedAt, &l.ClosedAt, &l.CancelReason, &l.KeptCents)
	if l.Status == LaybyOpen {
		l.BalanceCents = l.TotalCents - l.PaidCents
		if l.DueDate != "" && l.DueDate < time.Now().Format("2006-01-02") {
			l.Overdue = true
		}
	}
	return l, err
}

// GetLayby loads one lay-by with its lines and payments.
func (s *Service) GetLayby(id int64) (*Layby, error) {
	l, err := scanLayby(func(d ...any) error {
		return s.db.QueryRow(s.db.Rebind(`SELECT `+laybyColumns+` FROM laybys l LEFT JOIN orders o ON o.id = l.order_id WHERE l.id = ?`), id).Scan(d...)
	})
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	l.Items = []LaybyItem{}
	l.Payments = []LaybyPayment{}
	rows, err := s.db.Query(s.db.Rebind(`SELECT id, product_id, name, qty_milli, unit_price_cents, line_total_cents, held_milli FROM layby_items WHERE layby_id = ? ORDER BY id`), id)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var it LaybyItem
		if err := rows.Scan(&it.ID, &it.ProductID, &it.Name, &it.QtyMilli, &it.UnitPriceCents, &it.LineTotalCents, &it.HeldMilli); err != nil {
			rows.Close()
			return nil, err
		}
		l.Items = append(l.Items, it)
	}
	rows.Close()
	rows, err = s.db.Query(s.db.Rebind(`SELECT id, amount_cents, method, reference, user_name, created_at FROM layby_payments WHERE layby_id = ? ORDER BY id`), id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var pm LaybyPayment
		if err := rows.Scan(&pm.ID, &pm.AmountCents, &pm.Method, &pm.Reference, &pm.UserName, &pm.CreatedAt); err != nil {
			return nil, err
		}
		l.Payments = append(l.Payments, pm)
	}
	return &l, nil
}

// ListLaybys lists lay-bys: status "" = open ones first, newest first.
func (s *Service) ListLaybys(status string, customerID int64) ([]Layby, error) {
	q := `SELECT ` + laybyColumns + ` FROM laybys l LEFT JOIN orders o ON o.id = l.order_id WHERE 1=1`
	var args []any
	switch status {
	case "":
	case LaybyOpen, LaybyCompleted, LaybyCancelled:
		q += ` AND l.status = ?`
		args = append(args, status)
	default:
		return nil, laybyBad("unknown status %q", status)
	}
	if customerID > 0 {
		q += ` AND l.customer_id = ?`
		args = append(args, customerID)
	}
	q += ` ORDER BY CASE WHEN l.status = 'OPEN' THEN 0 ELSE 1 END, l.id DESC LIMIT 500`
	rows, err := s.db.Query(s.db.Rebind(q), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Layby{}
	for rows.Next() {
		l, err := scanLayby(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, nil
}
