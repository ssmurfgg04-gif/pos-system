package services

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"posapp/internal/auth"
	"posapp/internal/models"
	"posapp/internal/mpesa"
)

// offline_replay.go — how a sale rung up while the till could not reach the
// server is recorded when it finally arrives through /sync.
//
// Rule: a sale that already happened is never refused for a business reason
// the till could not know about. The customer paid and left. So the replay
//   - keeps the original time (right shift, right day report),
//   - keeps the shelf price of that moment when the price changed since,
//   - keeps the cashier who rang it up,
//   - records the sale even when stock ran out meanwhile (count goes below
//     zero) and flags the order for the owner,
//   - confirms a typed M-Pesa code now; a code that is badly formed or
//     already used elsewhere leaves the order waiting for payment with a
//     flag — the owner sees it and fixes it, the sale is not lost.

// maxOfflineAge bounds how far back a replayed time may claim to be; older
// (or future) stamps fall back to "now" and are flagged.
const maxOfflineAge = 45 * 24 * time.Hour

type replayCtx struct {
	capturedAt  time.Time // zero when not a replay / unknown
	stamp       string    // nowStamp-shaped capturedAt ("" = use now)
	cashierID   int64
	cashierName string
	note        string // set when a claim was not honoured
}

func (s *Service) replayContext(req models.CheckoutRequest, p *auth.Principal) replayCtx {
	rc := replayCtx{cashierID: p.ID, cashierName: principalDisplayName(p)}
	if !req.Replay {
		return rc
	}
	if req.OfflineCapturedAt != "" {
		t, err := time.Parse(time.RFC3339Nano, req.OfflineCapturedAt)
		now := time.Now()
		switch {
		case err != nil:
			rc.note = "offline time unreadable, recorded at sync time"
		case t.After(now.Add(5 * time.Minute)):
			rc.note = "offline time was in the future (till clock wrong?), recorded at sync time"
		case now.Sub(t) > maxOfflineAge:
			rc.note = "offline time older than 45 days, recorded at sync time"
		default:
			rc.capturedAt = t.UTC()
			rc.stamp = rc.capturedAt.Format(nowStampLayout)
		}
	}
	if req.OfflineCashierID > 0 && req.OfflineCashierID != p.ID {
		var full, username string
		var active int
		err := s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(full_name,''), username, is_active FROM users WHERE id = ?`), req.OfflineCashierID).
			Scan(&full, &username, &active)
		if err == nil && active == 1 {
			rc.cashierID = req.OfflineCashierID
			rc.cashierName = strings.TrimSpace(full)
			if rc.cashierName == "" {
				rc.cashierName = username
			}
		}
	}
	return rc
}

func (rc replayCtx) describe() string {
	msg := "Rung up while offline"
	if !rc.capturedAt.IsZero() {
		msg += " at " + rc.capturedAt.Format("2006-01-02 15:04 UTC")
	}
	msg += ", sent " + time.Now().UTC().Format("2006-01-02 15:04 UTC")
	if rc.note != "" {
		msg += " (" + rc.note + ")"
	}
	return msg
}

// productChangedSince reports whether the product row was edited after t
// (i.e. the till's price could legitimately be the older shelf price).
func (s *Service) productChangedSince(productID int64, t time.Time) bool {
	if t.IsZero() {
		return false
	}
	var raw interface{}
	if err := s.db.QueryRow(s.db.Rebind(`SELECT updated_at FROM products WHERE id = ?`), productID).Scan(&raw); err != nil {
		return false
	}
	var u time.Time
	switch v := raw.(type) {
	case time.Time:
		u = v
	case string:
		u = parseLooseStamp(v)
	case []byte:
		u = parseLooseStamp(string(v))
	}
	return !u.IsZero() && u.After(t)
}

// shelfPriceAt is the product's shelf price at time t: the old price of
// the first recorded change after t, or current when nothing changed
// since (v42 price history).
func (s *Service) shelfPriceAt(productID int64, t time.Time, current int64) int64 {
	if t.IsZero() {
		return current
	}
	var old int64
	err := s.db.QueryRow(s.db.Rebind(`SELECT old_price_cents FROM product_price_history
                WHERE product_id = ? AND changed_at > ? ORDER BY changed_at, id LIMIT 1`),
		productID, t.UTC().Format(nowStampLayout)).Scan(&old)
	if err != nil {
		return current
	}
	return old
}

func parseLooseStamp(v string) time.Time {
	for _, layout := range []string{nowStampLayout, time.RFC3339Nano, "2006-01-02 15:04:05", "2006-01-02T15:04:05"} {
		if t, err := time.Parse(layout, strings.TrimSpace(v)); err == nil {
			return t
		}
	}
	return time.Time{}
}

// deductBelowZeroTx takes stock the shop no longer shows (offline replay
// only): the count goes negative so the owner sees the gap at the next
// stock count instead of the sale disappearing.
func (s *Service) deductBelowZeroTx(tx *sql.Tx, productID, qtyMilli int64) error {
	_, err := tx.Exec(s.db.Rebind(`UPDATE products SET stock_qty_milli = stock_qty_milli - ?, stock_qty = (stock_qty_milli - ?) / 1000 WHERE id = ?`),
		qtyMilli, qtyMilli, productID)
	return err
}

// errNoManualPerm: the replaying user lacks payments.manual.
var errNoManualPerm = errors.New("no payments.manual permission")

// replayOne records one queued sale and, for an offline M-Pesa sale, checks
// the typed receipt code. A code problem never loses the sale.
func (s *Service) replayOne(ctx context.Context, p *auth.Principal, r models.CheckoutRequest) models.SyncResult {
	res := models.SyncResult{ClientUUID: r.ClientUUID}
	r.Replay = true
	code := mpesa.CanonicalReceipt(r.MpesaReceipt)
	if code != "" && r.PaymentMethod == models.MethodMpesa {
		r.PaymentMode = models.ModeManual // a typed code is a manual payment, never an STK prompt
	}
	order, err := s.Checkout(ctx, p, r)
	reusedID := ""
	if errors.Is(err, ErrClientUUIDReused) {
		// v1.15: the id belongs to a different sale. This one still
		// happened, so it is recorded under an id of its own (stable, so a
		// second send lands on the same row) and shown to the owner.
		reusedID = r.ClientUUID
		r.ClientUUID = reusedIDFor(r.ClientUUID, checkoutFingerprint(r))
		order, err = s.Checkout(ctx, p, r)
	}
	if err != nil {
		res.Error = err.Error()
		res.Rejected = isSyncRejection(err)
		return res
	}
	if order == nil {
		res.Error = "no order returned"
		return res
	}
	if reusedID != "" {
		note := "This offline sale arrived with the id of a different sale. It was recorded as its own sale; check it is not a double."
		if !s.hasOrderEvent(order.ID, note) {
			s.db.Exec(s.db.Rebind(`UPDATE orders SET discrepancy = 1 WHERE id = ?`), order.ID)
			s.AddOrderEvent(order.ID, "needs_review", note, p)
			s.Audit(p.ID, p.Username, "OFFLINE_ID_REUSED", "order", order.Number, "offline id "+reusedID+" already belonged to another sale")
		}
	}
	// A typed code is only trusted from someone allowed to confirm codes
	// by hand online (payments.manual) — /sync itself needs only pos.sell,
	// and offline must not be a way around that permission.
	var noPerm error
	if code != "" && !p.Can("payments.manual") {
		noPerm = errNoManualPerm
	}
	if code != "" && order.Status == models.OrderPending {
		var done *models.Order
		cerr := noPerm
		if cerr == nil {
			done, cerr = s.manualConfirm(order.ID, code, p, false)
		}
		if cerr == nil && done != nil {
			// The money moved when the sale was rung up, not now.
			s.db.Exec(s.db.Rebind(`UPDATE orders SET paid_at = created_at WHERE id = ?`), order.ID)
			s.db.Exec(s.db.Rebind(`UPDATE payments SET completed_at = created_at WHERE order_id = ? AND status = 'COMPLETED'`), order.ID)
			if pid := s.manualPaymentID(order.ID, code); pid > 0 {
				s.verifyTypedCode(pid, p)
			}
			if o, gerr := s.GetOrder(order.ID); gerr == nil {
				done = o
			}
			order = done
		} else {
			why := "could not be checked"
			switch {
			case errors.Is(cerr, mpesa.ErrInvalidReceipt):
				why = "is not a valid M-Pesa code"
			case errors.Is(cerr, errNoManualPerm):
				why = "was typed by a user who may not confirm M-Pesa codes"
			case errors.Is(cerr, ErrDuplicateReceipt):
				why = "was already used on another sale"
			case cerr != nil:
				why = "could not be checked: " + cerr.Error()
			}
			note := fmt.Sprintf("M-Pesa code %s %s. Check the M-Pesa statement, then enter the right code or void the sale.", code, why)
			s.db.Exec(s.db.Rebind(`UPDATE orders SET discrepancy = 1 WHERE id = ?`), order.ID)
			s.AddOrderEvent(order.ID, "needs_review", note, p)
			s.Audit(p.ID, p.Username, "OFFLINE_MPESA_UNVERIFIED", "order", order.Number, note)
			res.NeedsReview = true
			res.ReviewNote = note
			if o, gerr := s.GetOrder(order.ID); gerr == nil {
				order = o
			}
		}
	}
	if !res.NeedsReview {
		var flagged int
		s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(discrepancy,0) FROM orders WHERE id = ?`), order.ID).Scan(&flagged)
		if flagged == 1 {
			res.NeedsReview = true
			res.ReviewNote = "Recorded, but check it in Sales: " + lastReviewNote(s, order.ID)
		}
	}
	res.OrderID = order.ID
	res.OrderNumber = order.Number
	res.Status = order.Status
	return res
}

// hasOrderEvent reports whether this exact note is already on the order's
// timeline (a resent sale must not stack the same warning twice).
func (s *Service) hasOrderEvent(orderID int64, message string) bool {
	var n int
	s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM order_events WHERE order_id = ? AND message = ?`), orderID, message).Scan(&n)
	return n > 0
}

func lastReviewNote(s *Service, orderID int64) string {
	var msg string
	s.db.QueryRow(s.db.Rebind(`SELECT message FROM order_events WHERE order_id = ? AND kind = 'needs_review' ORDER BY id DESC LIMIT 1`), orderID).Scan(&msg)
	if msg == "" {
		return "flagged for review"
	}
	return msg
}
