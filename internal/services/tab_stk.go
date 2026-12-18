package services

// tab_stk.go — v1.15.0: settle a customer's tab with an M-Pesa prompt from
// the customer screen. The tab's own leg (method account) stays pending
// while the prompt is out, so a cancelled or failed prompt leaves the tab
// exactly as it was; only a completed prompt closes it (settleTabLegTx,
// called from completePayment).

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"posapp/internal/auth"
	"posapp/internal/models"
	"posapp/internal/mpesa"
)

// SettleTabSTK sends an M-Pesa prompt for what is owed on one tab sale.
func (s *Service) SettleTabSTK(ctx context.Context, orderID int64, phone string, p *auth.Principal) (*models.Order, error) {
	norm, err := mpesa.NormalizePhone(phone)
	if err != nil {
		return nil, fmt.Errorf("customer phone: %w", err)
	}
	order, err := s.GetOrder(orderID)
	if err != nil {
		return nil, err
	}
	if order.Status != models.OrderPending {
		return nil, fmt.Errorf("%w: this tab is already %s", ErrInvalidState, order.Status)
	}
	var acct *models.Payment
	for i := range order.Payments {
		if order.Payments[i].Method == models.MethodAccount && order.Payments[i].Status == models.PaymentPending {
			acct = &order.Payments[i]
		}
	}
	if acct == nil {
		return nil, fmt.Errorf("%w: order has no pending tab payment", ErrInvalidState)
	}
	if _, err := s.tabCustomerID(orderID); err != nil {
		return nil, err
	}
	// Refuse before touching anything when this till can't send prompts.
	if s.MpesaRoute() != "buni" {
		if prov, err := s.GetProvider(); err != nil || prov == nil {
			return nil, fmt.Errorf("%w: M-Pesa prompts are not set up on this till; take cash or the M-Pesa code instead", ErrNotConfigured)
		}
	}
	ask := roundToShilling(acct.AmountCents)
	if ask <= 0 {
		ask = 100
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	// One live prompt per tab: an earlier prompt's leg is superseded.
	if _, err := tx.Exec(s.db.Rebind(`UPDATE payments SET status = 'FAILED', result_desc = 'superseded by new STK push'
                WHERE order_id = ? AND method = 'mpesa' AND status = 'PENDING'`), orderID); err != nil {
		tx.Rollback()
		return nil, err
	}
	res, err := tx.Exec(s.db.Rebind(`INSERT INTO payments (order_id, method, mode, amount_cents, status, phone, created_at)
                VALUES (?, 'mpesa', 'stk', ?, 'PENDING', ?, ?)`), orderID, ask, norm, nowStamp())
	if err != nil {
		tx.Rollback()
		return nil, err
	}
	legID, _ := res.LastInsertId()
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.Audit(p.ID, p.Username, "TAB_STK_SENT", "order", order.Number, fmt.Sprintf("%d", ask))
	out, err := s.InitiateSTK(ctx, orderID, p)
	if err != nil {
		// The tab leg is untouched; only this prompt's leg is closed.
		s.db.Exec(s.db.Rebind(`UPDATE payments SET status = 'FAILED', result_desc = ? WHERE id = ? AND status = 'PENDING'`),
			truncStr(err.Error(), 200), legID)
		return nil, err
	}
	return out, nil
}

// settleTabLegTx runs inside completePayment when an M-Pesa leg wins the
// order: if the order still has a pending tab leg, that leg is closed and
// a payment for it goes on the customer's account (once, same note the
// till's own settle uses, so neither path can post it twice).
func (s *Service) settleTabLegTx(tx *sql.Tx, orderID int64) (bool, error) {
	var legID, amount int64
	err := tx.QueryRow(s.db.Rebind(`SELECT id, amount_cents FROM payments WHERE order_id = ? AND method = 'account' AND status = 'PENDING' ORDER BY id LIMIT 1`), orderID).
		Scan(&legID, &amount)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var customerID, cashier int64
	var number string
	if err := tx.QueryRow(s.db.Rebind(`SELECT customer_id, COALESCE(number,''), COALESCE(cashier_id,0) FROM orders WHERE id = ?`), orderID).
		Scan(&customerID, &number, &cashier); err != nil {
		return false, err
	}
	if _, err := tx.Exec(s.db.Rebind(`UPDATE payments SET status = 'VOIDED', result_desc = 'settled by M-Pesa prompt' WHERE id = ? AND status = 'PENDING'`), legID); err != nil {
		return false, err
	}
	if customerID == 0 {
		return true, nil
	}
	note := "tab settled " + number
	var posted int
	if err := tx.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM customer_ledger WHERE order_id = ? AND kind = ? AND note = ?`),
		orderID, models.LedgerPayment, note).Scan(&posted); err != nil {
		return false, err
	}
	if posted == 0 {
		if err := recordLedgerTx(tx, s.db.Rebind, customerID, orderID, models.LedgerPayment, -amount, 0, note, cashier); err != nil {
			return false, err
		}
	}
	return true, nil
}
