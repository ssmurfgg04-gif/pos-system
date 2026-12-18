package services

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"time"

	"posapp/internal/auth"
	"posapp/internal/models"
)

var ErrShiftOpen = errors.New("a shift is already open for this user")

// OpenShift starts a cash-drawer session with an opening float.
func (s *Service) OpenShift(p *auth.Principal, openingFloatCents int64) (*models.Shift, error) {
	var id int64
	err := s.db.QueryRow(`SELECT id FROM shifts WHERE user_id = ? AND closed_at = '' ORDER BY id DESC LIMIT 1`, p.ID).Scan(&id)
	if err == nil {
		return nil, ErrShiftOpen
	}
	if err != sql.ErrNoRows {
		return nil, err
	}
	res, err := s.db.Exec(s.db.Rebind(`INSERT INTO shifts (user_id, opening_float_cents, opened_at, client_uuid) VALUES (?, ?, ?, ?)`),
		p.ID, openingFloatCents, nowStamp(), randToken(12))
	if err != nil {
		return nil, err
	}
	sid, _ := res.LastInsertId()
	s.Audit(p.ID, p.Username, "SHIFT_OPENED", "shift", fmt.Sprint(sid), fmt.Sprintf("float %d", openingFloatCents))
	shift, err := s.GetShift(sid)
	if err == nil {
		s.broadcast(EventShiftUpdate, shift)
		s.EmitShift(sid) // the team's admin sees this session the moment it opens
	}
	return shift, err
}

// GetShift loads one shift.
func (s *Service) GetShift(id int64) (*models.Shift, error) {
	var sh models.Shift
	var openedRaw, closedRaw, detail string
	err := s.db.QueryRow(s.db.Rebind(`
                SELECT sh.id, sh.user_id, COALESCE(u.full_name, u.username, ''), sh.opening_float_cents,
                        sh.expected_cents, sh.counted_cents, sh.variance_cents, sh.opened_at, COALESCE(sh.closed_at,''),
                        COALESCE(sh.count_detail,''), COALESCE(sh.signoff_by,''), COALESCE(sh.close_note,'')
                FROM shifts sh JOIN users u ON u.id = sh.user_id WHERE sh.id = ?`), id).
		Scan(&sh.ID, &sh.UserID, &sh.UserName, &sh.OpeningFloatCents, &sh.ExpectedCents, &sh.CountedCents,
			&sh.VarianceCents, &openedRaw, &closedRaw, &detail, &sh.SignoffBy, &sh.CloseNote)
	if err != nil {
		return nil, ErrNotFound
	}
	if detail != "" {
		_ = json.Unmarshal([]byte(detail), &sh.CountDetail)
	}
	sh.OpenedAt = normTime(openedRaw)
	sh.ClosedAt = normTime(closedRaw)
	return &sh, nil
}

// CurrentShift returns the caller's open shift (nil when none).
func (s *Service) CurrentShift(userID int64) (*models.Shift, error) {
	var id int64
	err := s.db.QueryRow(`SELECT id FROM shifts WHERE user_id = ? AND closed_at = '' ORDER BY id DESC LIMIT 1`, userID).Scan(&id)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return s.GetShift(id)
}

// CloseShift counts the drawer. Expected = opening float + cash payments
// completed during the shift + cash taken against tabs - cash refunds;
// variance = counted − expected.
func (s *Service) CloseShift(p *auth.Principal, countedCents int64) (*models.Shift, error) {
	return s.CloseShiftCounted(p, CloseShiftInput{CountedCents: countedCents})
}

// CashDenominations are Kenya's notes and coins in shillings, largest
// first: the cash-up screen asks for a count of each.
var CashDenominations = []int64{1000, 500, 200, 100, 50, 40, 20, 10, 5, 1}

// CloseShiftInput (v1.15.0): the drawer can be counted note by note. When
// Counts is given the server adds it up (the typed total is ignored), and
// the breakdown is kept on the shift. A variance over the owner's limit
// needs someone with shifts.signoff: the cashier themselves if their role
// has it, otherwise a supervisor's PIN.
type CloseShiftInput struct {
	CountedCents int64            `json:"countedCents"`
	Counts       map[string]int64 `json:"counts"` // shillings ("1000") -> how many
	Note         string           `json:"note"`
	Approval
}

// CountDrawer adds up a note-and-coin count. Unknown denominations and
// negative counts are refused so a typo can't move the total silently.
func CountDrawer(counts map[string]int64) (int64, error) {
	allowed := map[int64]bool{}
	for _, d := range CashDenominations {
		allowed[d] = true
	}
	var total int64
	for k, n := range counts {
		d, err := strconv.ParseInt(k, 10, 64)
		if err != nil || !allowed[d] {
			return 0, fmt.Errorf("%w: %q is not a Kenyan note or coin", ErrInvalidInput, k)
		}
		if n < 0 || n > 100000 {
			return 0, fmt.Errorf("%w: count for %s must be between 0 and 100000", ErrInvalidInput, k)
		}
		total += d * 100 * n
	}
	return total, nil
}

func (s *Service) CloseShiftCounted(p *auth.Principal, in CloseShiftInput) (*models.Shift, error) {
	countedCents := in.CountedCents
	detail := ""
	if len(in.Counts) > 0 {
		total, err := CountDrawer(in.Counts)
		if err != nil {
			return nil, err
		}
		countedCents = total
		keys := make([]string, 0, len(in.Counts))
		clean := map[string]int64{}
		for k, n := range in.Counts {
			if n > 0 {
				keys = append(keys, k)
				clean[k] = n
			}
		}
		sort.Strings(keys)
		b, _ := json.Marshal(clean)
		detail = string(b)
	}
	if countedCents < 0 {
		return nil, fmt.Errorf("%w: counted cash can't be negative", ErrInvalidInput)
	}
	note := in.Note
	if len(note) > 300 {
		note = note[:300]
	}
	shift, err := s.CurrentShift(p.ID)
	if err != nil || shift == nil {
		return nil, errors.New("no open shift")
	}
	var expected int64
	// Expected = opening float + cash payments completed since the shift
	// opened. Compared against the RAW stored opened_at (millisecond
	// stamp) — display-normalized values would round to whole seconds.
	var openedRaw string
	if err := s.db.QueryRow(`SELECT opened_at FROM shifts WHERE id = ?`, shift.ID).Scan(&openedRaw); err != nil {
		return nil, err
	}
	err = s.db.QueryRow(s.db.Rebind(`
                SELECT COALESCE(SUM(p.amount_cents), 0)
                FROM payments p JOIN orders o ON o.id = p.order_id
                WHERE p.method = 'cash' AND p.status = 'COMPLETED' AND o.cashier_id = ? AND p.completed_at >= ?`),
		p.ID, openedRaw).Scan(&expected)
	if err != nil {
		expected = 0
	}
	// Cash taken against tabs and cash handed back for returns (v41).
	tabIn, refundsOut := s.drawerMoves(p.ID, openedRaw, "")
	expected += shift.OpeningFloatCents + tabIn - refundsOut
	variance := countedCents - expected

	// Over the owner's limit: someone with shifts.signoff has to approve.
	signoff := ""
	if limit := s.settings.GetInt("cashup_variance_limit_cents", 0); limit > 0 && absI64(variance) > int64(limit) {
		ap, err := s.VerifyApprover(p, "shifts.signoff", in.Approval,
			fmt.Sprintf("The drawer is %s by %s, more than the %s allowed. A supervisor needs to sign off.",
				map[bool]string{true: "over", false: "short"}[variance > 0], kes(absI64(variance)), kes(int64(limit))))
		if err != nil {
			return nil, err
		}
		signoff = ap.Username
		if ap.FullName != "" {
			signoff = ap.FullName
		}
	}

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	res, err := tx.Exec(s.db.Rebind(`UPDATE shifts SET expected_cents = ?, counted_cents = ?, variance_cents = ?, closed_at = ?,
                count_detail = ?, signoff_by = ?, close_note = ?
                WHERE id = ? AND closed_at = ''`), expected, countedCents, variance, nowStamp(), detail, signoff, note, shift.ID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil, errors.New("shift already closed")
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	msg := fmt.Sprintf("counted %d, expected %d, variance %d", countedCents, expected, variance)
	if signoff != "" {
		msg += ", signed off by " + signoff
	}
	s.Audit(p.ID, p.Username, "SHIFT_CLOSED", "shift", fmt.Sprint(shift.ID), msg)
	out, err := s.GetShift(shift.ID)
	if err == nil {
		s.broadcast(EventShiftUpdate, out)
		s.EmitShift(shift.ID) // the frozen close-out travels with it
	}
	return out, err
}

// ListShifts returns recent shifts (optionally per user).
func (s *Service) ListShifts(userID int64, limit int) []models.Shift {
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	q := `
                SELECT sh.id, sh.user_id, COALESCE(u.full_name, u.username, ''), sh.opening_float_cents,
                        sh.expected_cents, sh.counted_cents, sh.variance_cents, sh.opened_at, COALESCE(sh.closed_at,'')
                FROM shifts sh JOIN users u ON u.id = sh.user_id`
	var args []any
	if userID != 0 {
		q += ` WHERE sh.user_id = ?`
		args = append(args, userID)
	}
	q += ` ORDER BY sh.id DESC`
	rows, err := s.db.Query(s.db.Rebind(q+fmt.Sprintf(" LIMIT %d", limit)), args...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []models.Shift
	for rows.Next() {
		var sh models.Shift
		var openedRaw, closedRaw string
		if err := rows.Scan(&sh.ID, &sh.UserID, &sh.UserName, &sh.OpeningFloatCents, &sh.ExpectedCents,
			&sh.CountedCents, &sh.VarianceCents, &openedRaw, &closedRaw); err != nil {
			return out
		}
		sh.OpenedAt = normTime(openedRaw)
		sh.ClosedAt = normTime(closedRaw)
		out = append(out, sh)
	}
	return out
}

// normTime normalizes sqlite datetime() or RFC3339 strings to RFC3339.
func normTime(raw string) string {
	if raw == "" {
		return ""
	}
	for _, layout := range []string{time.RFC3339, "2006-01-02 15:04:05", "2006-01-02T15:04:05Z07:00"} {
		if t, err := time.Parse(layout, raw); err == nil {
			return t.UTC().Format(time.RFC3339)
		}
	}
	return raw
}

// ShiftReport is the X/Z cash report for one session. X (open shift): live
// totals so far — sales by tender, voids, cash expected in the drawer now.
// Z (closed shift): the same numbers frozen at close, with the counted cash
// and the variance the cashier signed off.
type ShiftReport struct {
	Shift         models.Shift `json:"shift"`
	Open          bool         `json:"open"`
	OrdersCount   int64        `json:"ordersCount"`
	VoidsCount    int64        `json:"voidsCount"`
	GrossCents    int64        `json:"grossCents"`
	CashCents     int64        `json:"cashCents"`
	MpesaCents    int64        `json:"mpesaCents"`
	PaystackCents int64        `json:"paystackCents"`
	CreditCents   int64        `json:"creditCents"`
	OtherCents    int64        `json:"otherCents"`
	// v41: cash taken against customer tabs (walk-in payments and tabs
	// settled in cash) and cash handed back for returns in this shift.
	TabCashCents     int64 `json:"tabCashCents"`
	CashRefundsCents int64 `json:"cashRefundsCents"`
	// ExpectedCash is what should be IN the drawer: opening float + cash
	// sales + tab cash - cash refunds (X: so far; Z: as counted at close).
	ExpectedCashCents int64 `json:"expectedCashCents"`
	CountedCents      int64 `json:"countedCents"`
	VarianceCents     int64 `json:"varianceCents"`
}

// GetShiftReport builds the X/Z report for one shift. Cash expectation and
// per-tender sums follow the SAME completed-payments window the close flow
// uses (opened_at → now or closed_at), so X never disagrees with the Z the
// cashier later signs.
// CanViewShift reports whether p may read shiftID's X/Z report: their own
// shift always; other people's shift reports are management visibility
// (reports.view). Unknown shifts are invisible to everyone.
func (s *Service) CanViewShift(p *auth.Principal, shiftID int64) bool {
	if p == nil {
		return false
	}
	var uid int64
	if err := s.db.QueryRow(s.db.Rebind(`SELECT user_id FROM shifts WHERE id = ?`), shiftID).Scan(&uid); err != nil {
		return false
	}
	return uid == p.ID || p.Can("reports.view")
}

func (s *Service) GetShiftReport(shiftID int64) (*ShiftReport, error) {
	shift, err := s.GetShift(shiftID)
	if err != nil {
		return nil, err
	}
	rep := &ShiftReport{Shift: *shift, Open: shift.ClosedAt == ""}
	// Window end: for an open shift it's now (live X totals); for a
	// closed shift it's frozen at the close stamp (Z reproducibility).
	var openedRaw string
	if err := s.db.QueryRow(`SELECT opened_at FROM shifts WHERE id = ?`, shiftID).Scan(&openedRaw); err != nil {
		return nil, err
	}
	endRaw := nowStamp()
	if !rep.Open {
		var closedRaw string
		s.db.QueryRow(`SELECT COALESCE(closed_at,'') FROM shifts WHERE id = ?`, shiftID).Scan(&closedRaw)
		if closedRaw != "" {
			endRaw = closedRaw
		}
	}
	// Clock-skew tolerance: the window end is padded +2s. A sandboxed VM
	// (and any NTP-steered box) can step the wall clock BACKWARD between
	// "payment completed_at = now" and "report end = now" — the strict
	// string compare then silently EXCLUDED real money from the X/Z
	// totals (repro'd as a flaky 0/0 X report). Padding is safe: it can
	// only include payments that already exist and belong to this
	// cashier's session; the next shift opens hours later, far past 2s.
	if t, err := time.Parse(nowStampLayout, endRaw); err == nil {
		endRaw = t.Add(2 * time.Second).Format(nowStampLayout)
	}
	// Payments in the shift window, scoped to the shift owner (the
	// till's session boundary is per cashier, matching shifts today).
	rows, err := s.db.Query(s.db.Rebind(`
                SELECT COALESCE(p.method,'other'), COALESCE(SUM(p.amount_cents),0)
                FROM payments p JOIN orders o ON o.id = p.order_id
                WHERE p.status = 'COMPLETED' AND o.cashier_id = ? AND p.completed_at >= ? AND p.completed_at < ?
                GROUP BY 1`), shift.UserID, openedRaw, endRaw)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var method string
			var sum int64
			if err := rows.Scan(&method, &sum); err != nil {
				break
			}
			switch method {
			case "cash":
				rep.CashCents = sum
			case "mpesa":
				rep.MpesaCents = sum
			case "paystack":
				rep.PaystackCents = sum
			case "credit":
				rep.CreditCents = sum
			default:
				rep.OtherCents += sum
			}
		}
	}
	rep.GrossCents = rep.CashCents + rep.MpesaCents + rep.PaystackCents + rep.CreditCents + rep.OtherCents
	rep.TabCashCents, rep.CashRefundsCents = s.drawerMoves(shift.UserID, openedRaw, endRaw)
	rep.ExpectedCashCents = shift.OpeningFloatCents + rep.CashCents + rep.TabCashCents - rep.CashRefundsCents

	_ = s.db.QueryRow(s.db.Rebind(`
                SELECT COUNT(*) FROM orders
                WHERE cashier_id = ? AND created_at >= ? AND created_at < ?
                        AND status IN ('PAID','PENDING')`), shift.UserID, openedRaw, endRaw).Scan(&rep.OrdersCount)
	_ = s.db.QueryRow(s.db.Rebind(`
                SELECT COUNT(*) FROM orders
                WHERE cashier_id = ? AND created_at >= ? AND created_at < ? AND status = 'VOIDED'`),
		shift.UserID, openedRaw, endRaw).Scan(&rep.VoidsCount)

	if rep.Open {
		rep.CountedCents = 0 // counted only at close
		rep.VarianceCents = 0
	} else {
		rep.CountedCents = shift.CountedCents
		rep.VarianceCents = shift.VarianceCents
	}
	return rep, nil
}

// CurrentShiftReport builds the live X report for a user's open shift.
func (s *Service) CurrentShiftReport(userID int64) (*ShiftReport, error) {
	shift, err := s.CurrentShift(userID)
	if err != nil {
		return nil, err
	}
	if shift == nil {
		return nil, ErrNotFound
	}
	return s.GetShiftReport(shift.ID)
}

// Drawer move kinds (v41, table drawer_moves). Amounts are signed: cash in
// is positive, cash out is negative.
const (
	DrawerTabPayment = "TAB_PAYMENT" // walk-in cash against a customer tab
	DrawerTabSettle  = "TAB_SETTLE"  // a tab order settled in cash
	DrawerCashRefund = "CASH_REFUND" // cash handed back for a return
)

// recordDrawerMoveTx notes cash that went into (+) or out of (-) the
// drawer outside a sale's own cash payment, for the user handling it.
func recordDrawerMoveTx(s *Service, tx *sql.Tx, userID int64, kind string, amountCents int64, ref string) error {
	if amountCents == 0 {
		return nil
	}
	_, err := tx.Exec(s.db.Rebind(`INSERT INTO drawer_moves (user_id, kind, amount_cents, ref, created_at) VALUES (?, ?, ?, ?, ?)`),
		userID, kind, amountCents, truncStr(ref, 120), nowStamp())
	return err
}

// drawerMoves sums one user's drawer moves in [from, to) (to "" = open
// ended): cash taken against tabs, and cash refunded (as a positive number).
func (s *Service) drawerMoves(userID int64, from, to string) (tabIn, refundsOut int64) {
	q := `SELECT kind, COALESCE(SUM(amount_cents),0) FROM drawer_moves WHERE user_id = ? AND created_at >= ?`
	args := []any{userID, from}
	if to != "" {
		q += ` AND created_at < ?`
		args = append(args, to)
	}
	rows, err := s.db.Query(s.db.Rebind(q+` GROUP BY kind`), args...)
	if err != nil {
		return 0, 0
	}
	defer rows.Close()
	for rows.Next() {
		var kind string
		var sum int64
		if rows.Scan(&kind, &sum) != nil {
			break
		}
		switch kind {
		case DrawerCashRefund, DrawerLaybyRefund:
			refundsOut += -sum
		default:
			tabIn += sum
		}
	}
	return tabIn, refundsOut
}
