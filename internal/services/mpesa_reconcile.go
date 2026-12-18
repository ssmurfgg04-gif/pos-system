package services

// M-Pesa code verification (v40).
//
// Hand-typed M-Pesa receipt codes (ManualConfirm online and offline replay,
// which both land as method='mpesa' mode='manual' COMPLETED payments) used
// to be checked only for format and "not used before". A cashier could take
// cash, record it as M-Pesa with an invented or old code and keep the cash.
//
// Here each such code is checked against M-Pesa statement lines the owner
// imports (CSV/XLSX from the M-Pesa portal). STK payments are NOT checked:
// their code and amount arrive from Safaricom (via Buni/Daraja callbacks)
// and are already verified. The Buni feed carries STK results only — it
// has no C2B/till notifications — so typed codes rely on statements.

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"posapp/internal/auth"
	"posapp/internal/mpesa"
)

// Verification statuses.
const (
	CodeMatched        = "matched"
	CodeAmountMismatch = "amount_mismatch"
	CodeWrongTime      = "wrong_time"
	CodeAlreadyUsed    = "already_used"
	CodeNotFound       = "not_found"
	CodePending        = "pending"
)

// CodeTimeWindow is how far a statement time may be from the sale.
const CodeTimeWindow = 48 * time.Hour

// CodeProblem reports whether a status flags the sale.
func CodeProblem(status string) bool {
	switch status {
	case CodeAmountMismatch, CodeWrongTime, CodeAlreadyUsed, CodeNotFound:
		return true
	}
	return false
}

// CodePayment is a typed code on a sale leg.
type CodePayment struct {
	PaymentID   int64
	Receipt     string
	AmountCents int64
	At          time.Time
}

// CodeLine is the statement line found for that code (nil if none).
type CodeLine struct {
	ID          int64
	PaidInCents int64
	At          time.Time
	// UsedByPayment is the payment already verified by this line (0 = free).
	UsedByPayment int64
}

// MatchCode decides one code's status. covered: an imported statement
// covers the sale's time, so a missing code is really missing.
func MatchCode(p CodePayment, line *CodeLine, covered bool) (string, string) {
	if line == nil {
		if covered {
			return CodeNotFound, "code is not on the M-Pesa statement for that time"
		}
		return CodePending, "no M-Pesa statement imported for this time yet"
	}
	if line.UsedByPayment != 0 && line.UsedByPayment != p.PaymentID {
		return CodeAlreadyUsed, "this statement payment already verified another sale"
	}
	if line.PaidInCents <= 0 {
		return CodeAmountMismatch, "statement shows no money received for this code"
	}
	if line.PaidInCents < p.AmountCents {
		return CodeAmountMismatch, fmt.Sprintf("statement shows KES %s, sale needed KES %s", centsStr(line.PaidInCents), centsStr(p.AmountCents))
	}
	if !p.At.IsZero() && !line.At.IsZero() {
		d := p.At.Sub(line.At)
		if d < 0 {
			d = -d
		}
		if d > CodeTimeWindow {
			return CodeWrongTime, fmt.Sprintf("statement payment was on %s, sale was on %s", line.At.In(kenyaTZ).Format("2 Jan 2006 15:04"), p.At.In(kenyaTZ).Format("2 Jan 2006 15:04"))
		}
	}
	return CodeMatched, ""
}

var kenyaTZ = time.FixedZone("EAT", 3*3600)

// parseAnyStamp reads the stamps payments carry (nowStamp, SQLite datetime,
// Postgres timestamp text).
func parseAnyStamp(s string) time.Time {
	s = strings.TrimSpace(s)
	for _, l := range []string{time.RFC3339Nano, "2006-01-02 15:04:05.999999999", "2006-01-02 15:04:05", "2006-01-02T15:04:05.999999999", "2006-01-02 15:04:05.999999999-07:00", "2006-01-02 15:04:05.999999999-07"} {
		if t, err := time.Parse(l, s); err == nil {
			return t.UTC()
		}
	}
	return time.Time{}
}

// StatementImportResult summarises one import.
type StatementImportResult struct {
	ImportID   int64  `json:"importId"`
	TotalRows  int    `json:"totalRows"`
	NewRows    int    `json:"newRows"`
	PeriodFrom string `json:"periodFrom"`
	PeriodTo   string `json:"periodTo"`
	ReconcileSummary
}

// ImportMpesaStatement parses, stores (dedupe by receipt) and re-matches.
func (s *Service) ImportMpesaStatement(filename string, data []byte, p *auth.Principal) (*StatementImportResult, error) {
	lines, err := mpesa.ParseStatement(filename, data)
	if err != nil {
		return nil, err
	}
	from, to := lines[0].CompletedAt, lines[0].CompletedAt
	for _, l := range lines {
		if l.CompletedAt.Before(from) {
			from = l.CompletedAt
		}
		if l.CompletedAt.After(to) {
			to = l.CompletedAt
		}
	}
	uname := ""
	var uid int64
	if p != nil {
		uid, uname = p.ID, p.Username
	}
	fromS, toS := from.UTC().Format(nowStampLayout), to.UTC().Format(nowStampLayout)
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	res, err := tx.Exec(s.db.Rebind(`INSERT INTO mpesa_statement_imports (filename, source, total_rows, new_rows, period_from, period_to, imported_by, created_at)
		VALUES (?, 'statement', ?, 0, ?, ?, ?, ?)`), truncStr(filename, 120), len(lines), fromS, toS, uname, nowStamp())
	if err != nil {
		return nil, err
	}
	importID, _ := res.LastInsertId()
	newRows := 0
	for _, l := range lines {
		r, err := tx.Exec(s.db.Rebind(`INSERT INTO mpesa_statement_lines (receipt, completed_at, details, other_party, paid_in_cents, withdrawn_cents, import_id, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(receipt) DO NOTHING`),
			l.Receipt, l.CompletedAt.UTC().Format(nowStampLayout), l.Details, l.OtherParty, l.PaidInCents, l.WithdrawnCents, importID, nowStamp())
		if err != nil {
			return nil, err
		}
		if n, _ := r.RowsAffected(); n > 0 {
			newRows++
		}
	}
	if _, err := tx.Exec(s.db.Rebind(`UPDATE mpesa_statement_imports SET new_rows = ? WHERE id = ?`), newRows, importID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.Audit(uid, uname, "MPESA_STATEMENT_IMPORT", "mpesa_statement", fmt.Sprint(importID),
		fmt.Sprintf("%s: %d lines (%d new), %s to %s", truncStr(filename, 80), len(lines), newRows, fromS, toS))
	sum, err := s.ReconcileMpesaCodes(p)
	if err != nil {
		return nil, err
	}
	return &StatementImportResult{ImportID: importID, TotalRows: len(lines), NewRows: newRows, PeriodFrom: fromS, PeriodTo: toS, ReconcileSummary: *sum}, nil
}

// ReconcileSummary counts statuses after a run.
type ReconcileSummary struct {
	Checked int            `json:"checked"`
	Counts  map[string]int `json:"counts"`
	Flagged int            `json:"newlyFlagged"`
}

type codeRow struct {
	CodePayment
	OrderID     int64
	OrderNumber string
	PrevStatus  string
}

// statementCovered reports whether an imported statement spans t.
func (s *Service) statementCovered(t time.Time) bool {
	if t.IsZero() {
		return false
	}
	ts := t.UTC().Format(nowStampLayout)
	var n int
	s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM mpesa_statement_imports WHERE period_from <= ? AND period_to >= ?`), ts, ts).Scan(&n)
	return n > 0
}

// ReconcileMpesaCodes (re)checks every typed code not yet matched.
func (s *Service) ReconcileMpesaCodes(p *auth.Principal) (*ReconcileSummary, error) {
	return s.reconcileCodes(0, p)
}

// verifyTypedCode checks one payment right after it was confirmed
// (best-effort; a statement may already be imported).
// typedCodeDesc marks a payment the cashier completed by typing an M-Pesa
// code. v1.15: such a code is checked even when it completed a failed
// prompt's leg or a tab leg (method account), not only a new manual leg,
// because that is where a made-up code would go.
const typedCodeDesc = "Manual receipt entry"

func (s *Service) verifyTypedCode(paymentID int64, p *auth.Principal) {
	if _, err := s.reconcileCodes(paymentID, p); err != nil && !errors.Is(err, sql.ErrNoRows) {
		// table may be missing on an un-migrated test DB: never block a sale
		return
	}
	// v1.15: shops with their own Daraja app also ask Safaricom straight away
	// (unless a statement already matched the code).
	var receipt, status string
	s.db.QueryRow(s.db.Rebind(`SELECT c.receipt, c.status FROM mpesa_code_checks c WHERE c.payment_id = ?`), paymentID).Scan(&receipt, &status)
	if receipt != "" && status != CodeMatched {
		s.queueSafaricomCheck(paymentID, receipt)
	}
}

func (s *Service) reconcileCodes(onlyPayment int64, p *auth.Principal) (*ReconcileSummary, error) {
	q := `SELECT pm.id, pm.mpesa_receipt, pm.amount_cents, COALESCE(pm.completed_at,''), o.id, o.number, COALESCE(c.status,'')
		FROM payments pm JOIN orders o ON o.id = pm.order_id
		LEFT JOIN mpesa_code_checks c ON c.payment_id = pm.id
		WHERE pm.status = 'COMPLETED' AND pm.mpesa_receipt != ''
		  AND ((pm.method = 'mpesa' AND pm.mode = 'manual') OR COALESCE(pm.result_desc,'') = '` + typedCodeDesc + `')
		  AND (c.status IS NULL OR c.status != 'matched')`
	args := []any{}
	if onlyPayment > 0 {
		q += ` AND pm.id = ?`
		args = append(args, onlyPayment)
	}
	rows, err := s.db.Query(s.db.Rebind(q), args...)
	if err != nil {
		return nil, err
	}
	var list []codeRow
	for rows.Next() {
		var r codeRow
		var at string
		if err := rows.Scan(&r.PaymentID, &r.Receipt, &r.AmountCents, &at, &r.OrderID, &r.OrderNumber, &r.PrevStatus); err != nil {
			rows.Close()
			return nil, err
		}
		r.At = parseAnyStamp(at)
		list = append(list, r)
	}
	rows.Close()
	sum := &ReconcileSummary{Counts: map[string]int{}}
	for _, r := range list {
		var line *CodeLine
		var l CodeLine
		var lt, details string
		err := s.db.QueryRow(s.db.Rebind(`SELECT l.id, l.paid_in_cents, l.completed_at, l.details,
				COALESCE((SELECT c.payment_id FROM mpesa_code_checks c WHERE c.statement_line_id = l.id), 0)
			FROM mpesa_statement_lines l WHERE l.receipt = ?`), r.Receipt).Scan(&l.ID, &l.PaidInCents, &lt, &details, &l.UsedByPayment)
		if err == nil {
			l.At = parseAnyStamp(lt)
			line = &l
		} else if !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		covered := line != nil || s.statementCovered(r.At)
		status, note := MatchCode(r.CodePayment, line, covered)
		// v1.15: Safaricom's own "no such payment" outranks a missing statement.
		if line == nil && s.safaricomVerdict(r.PaymentID) == "not_found" {
			status, note = CodeNotFound, safaricomNotFoundMsg
		}
		var lineID, stmtAmt int64
		stmtTime := ""
		if line != nil {
			stmtAmt, stmtTime = line.PaidInCents, lt
			if status == CodeMatched {
				lineID = line.ID
			}
		}
		if _, err := s.db.Exec(s.db.Rebind(`INSERT INTO mpesa_code_checks (payment_id, receipt, status, statement_line_id, statement_amount_cents, statement_time, statement_details, note, checked_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(payment_id) DO UPDATE SET receipt = excluded.receipt, status = excluded.status,
				statement_line_id = excluded.statement_line_id, statement_amount_cents = excluded.statement_amount_cents,
				statement_time = excluded.statement_time, statement_details = excluded.statement_details,
				note = excluded.note, checked_at = excluded.checked_at`),
			r.PaymentID, r.Receipt, status, lineID, stmtAmt, stmtTime, truncStr(details, 200), note, nowStamp()); err != nil {
			return nil, err
		}
		sum.Checked++
		sum.Counts[status]++
		if CodeProblem(status) && status != r.PrevStatus {
			sum.Flagged++
			msg := fmt.Sprintf("M-Pesa code %s does not check out: %s. Check with the cashier.", r.Receipt, note)
			s.db.Exec(s.db.Rebind(`UPDATE orders SET discrepancy = 1 WHERE id = ?`), r.OrderID)
			s.db.Exec(s.db.Rebind(`UPDATE payments SET discrepancy = 1 WHERE id = ?`), r.PaymentID)
			s.AddOrderEvent(r.OrderID, "needs_review", msg, p)
			uid, uname := int64(0), "system"
			if p != nil {
				uid, uname = p.ID, p.Username
			}
			s.Audit(uid, uname, "MPESA_CODE_"+strings.ToUpper(status), "order", r.OrderNumber, msg)
		}
	}
	return sum, nil
}

// MpesaCheckItem is one typed code in the owner report.
type MpesaCheckItem struct {
	PaymentID        int64  `json:"paymentId"`
	OrderID          int64  `json:"orderId"`
	OrderNumber      string `json:"orderNumber"`
	Cashier          string `json:"cashier"`
	Receipt          string `json:"receipt"`
	AmountCents      int64  `json:"amountCents"`
	At               string `json:"at"`
	Status           string `json:"status"`
	Note             string `json:"note"`
	StatementCents   int64  `json:"statementCents"`
	StatementAt      string `json:"statementAt"`
	StatementDetails string `json:"statementDetails"`
}

// MpesaCashierSummary is the per-cashier anti-theft view.
type MpesaCashierSummary struct {
	Cashier      string `json:"cashier"`
	Codes        int    `json:"codes"`
	Matched      int    `json:"matched"`
	Pending      int    `json:"pending"`
	Problems     int    `json:"problems"`
	ProblemCents int64  `json:"problemCents"`
}

// MpesaImportInfo lists past imports.
type MpesaImportInfo struct {
	ID         int64  `json:"id"`
	Filename   string `json:"filename"`
	TotalRows  int    `json:"totalRows"`
	NewRows    int    `json:"newRows"`
	PeriodFrom string `json:"periodFrom"`
	PeriodTo   string `json:"periodTo"`
	ImportedBy string `json:"importedBy"`
	CreatedAt  string `json:"createdAt"`
}

// MpesaCheckReport is the "Check M-Pesa codes" screen payload.
type MpesaCheckReport struct {
	Items    []MpesaCheckItem      `json:"items"`
	Cashiers []MpesaCashierSummary `json:"cashiers"`
	Imports  []MpesaImportInfo     `json:"imports"`
	Counts   map[string]int        `json:"counts"`
}

// MpesaCheckReport refreshes pending checks then lists everything not matched.
func (s *Service) MpesaCheckReport(p *auth.Principal) (*MpesaCheckReport, error) {
	if _, err := s.ReconcileMpesaCodes(p); err != nil {
		return nil, err
	}
	out := &MpesaCheckReport{Items: []MpesaCheckItem{}, Cashiers: []MpesaCashierSummary{}, Imports: []MpesaImportInfo{}, Counts: map[string]int{}}
	rows, err := s.db.Query(`SELECT pm.id, o.id, o.number, COALESCE(NULLIF(u.full_name,''), u.username, ''), c.receipt, pm.amount_cents,
			COALESCE(pm.completed_at,''), c.status, c.note, c.statement_amount_cents, c.statement_time, c.statement_details
		FROM mpesa_code_checks c JOIN payments pm ON pm.id = c.payment_id JOIN orders o ON o.id = pm.order_id
		LEFT JOIN users u ON u.id = o.cashier_id
		ORDER BY pm.id DESC LIMIT 5000`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byCashier := map[string]*MpesaCashierSummary{}
	var order []string
	for rows.Next() {
		var it MpesaCheckItem
		if err := rows.Scan(&it.PaymentID, &it.OrderID, &it.OrderNumber, &it.Cashier, &it.Receipt, &it.AmountCents,
			&it.At, &it.Status, &it.Note, &it.StatementCents, &it.StatementAt, &it.StatementDetails); err != nil {
			return nil, err
		}
		if t := parseAnyStamp(it.At); !t.IsZero() {
			it.At = t.Format(nowStampLayout)
		}
		out.Counts[it.Status]++
		cs, ok := byCashier[it.Cashier]
		if !ok {
			cs = &MpesaCashierSummary{Cashier: it.Cashier}
			byCashier[it.Cashier] = cs
			order = append(order, it.Cashier)
		}
		cs.Codes++
		switch {
		case it.Status == CodeMatched:
			cs.Matched++
		case it.Status == CodePending:
			cs.Pending++
		case CodeProblem(it.Status):
			cs.Problems++
			cs.ProblemCents += it.AmountCents
		}
		if it.Status != CodeMatched && len(out.Items) < 500 {
			out.Items = append(out.Items, it)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, k := range order {
		out.Cashiers = append(out.Cashiers, *byCashier[k])
	}
	// worst first
	for i := 1; i < len(out.Cashiers); i++ {
		for j := i; j > 0 && out.Cashiers[j].ProblemCents > out.Cashiers[j-1].ProblemCents; j-- {
			out.Cashiers[j], out.Cashiers[j-1] = out.Cashiers[j-1], out.Cashiers[j]
		}
	}
	ir, err := s.db.Query(`SELECT id, filename, total_rows, new_rows, period_from, period_to, imported_by, created_at
		FROM mpesa_statement_imports ORDER BY id DESC LIMIT 20`)
	if err != nil {
		return nil, err
	}
	defer ir.Close()
	for ir.Next() {
		var m MpesaImportInfo
		if err := ir.Scan(&m.ID, &m.Filename, &m.TotalRows, &m.NewRows, &m.PeriodFrom, &m.PeriodTo, &m.ImportedBy, &m.CreatedAt); err != nil {
			return nil, err
		}
		out.Imports = append(out.Imports, m)
	}
	return out, ir.Err()
}

func (s *Service) manualPaymentID(orderID int64, code string) int64 {
	var id int64
	s.db.QueryRow(s.db.Rebind(`SELECT id FROM payments WHERE order_id = ? AND mpesa_receipt = ?`), orderID, code).Scan(&id)
	return id
}
