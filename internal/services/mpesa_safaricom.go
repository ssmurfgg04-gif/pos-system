package services

// Check typed M-Pesa codes with Safaricom (v1.15, item 2).
//
// Statement imports (mpesa_reconcile.go) catch an invented or reused code,
// but only once the owner imports the next statement, which can be days
// later. A shop with its own Daraja app (Transaction Status API) can now
// have each hand-typed code checked with Safaricom within minutes:
//
//   1. the sale is saved as before (a check never blocks or completes a sale);
//   2. the code is queued here and the sweeper asks the cloud function
//      mpesa-code-check, which asks Safaricom with the shop's own keys;
//   3. Safaricom's answer is stored as one more statement line (source
//      "safaricom"), and the same MatchCode rules as a statement import
//      decide matched / amount_mismatch / wrong_time / already_used;
//   4. "Safaricom has no record of this code" flags the sale not_found.
//
// Off by default: it turns on only when the owner saves Safaricom keys.
// Written for LedgerPOS from Safaricom's public Daraja documentation; the
// study's source (etims-pos verifyManualTransaction) has no licence, so no
// code was taken from it.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"posapp/internal/mpesa"
)

const (
	safaricomSetting     = "safaricom_code_check"
	safaricomAskBatch    = 10
	safaricomMaxAttempts = 5
	safaricomAnswerWait  = 30 * time.Minute
	safaricomNotFoundMsg = "Safaricom has no record of this code for your shop"
)

// codeCheckers holds the test fake per service (tests only).
var codeCheckers sync.Map // *Service -> mpesa.CodeChecker

var safaricomSweeping sync.Map // one sweep at a time per service

// SafaricomCheckSettings is what Settings → Payments shows.
type SafaricomCheckSettings struct {
	Linked         bool   `json:"linked"`
	Enabled        bool   `json:"enabled"`
	Environment    string `json:"environment"`
	Shortcode      string `json:"shortcode"`
	IdentifierType int    `json:"identifierType"`
	Initiator      string `json:"initiator"`
	HasKeys        bool   `json:"hasKeys"`
	HasCredential  bool   `json:"hasCredential"`
	Waiting        int    `json:"waiting"`
	LastProblem    string `json:"lastProblem"`
}

// SafaricomCheckUpdate is the owner saving or turning off the check. A nil
// secret keeps the one stored in the cloud.
type SafaricomCheckUpdate struct {
	Enabled            bool    `json:"enabled"`
	Environment        string  `json:"environment"`
	Shortcode          string  `json:"shortcode"`
	IdentifierType     int     `json:"identifierType"`
	Initiator          string  `json:"initiator"`
	ConsumerKey        *string `json:"consumerKey"`
	ConsumerSecret     *string `json:"consumerSecret"`
	SecurityCredential *string `json:"securityCredential"`
}

type safaricomWire struct {
	OK             bool   `json:"ok"`
	Error          string `json:"error"`
	Enabled        bool   `json:"enabled"`
	Environment    string `json:"environment"`
	Shortcode      string `json:"shortcode"`
	IdentifierType int    `json:"identifier_type"`
	Initiator      string `json:"initiator"`
	HasKeys        bool   `json:"has_keys"`
	HasCredential  bool   `json:"has_credential"`
}

func (w safaricomWire) settings() SafaricomCheckSettings {
	env := w.Environment
	if env == "" {
		env = "production"
	}
	it := w.IdentifierType
	if it != 2 {
		it = 4
	}
	return SafaricomCheckSettings{Linked: true, Enabled: w.Enabled, Environment: env, Shortcode: w.Shortcode,
		IdentifierType: it, Initiator: w.Initiator, HasKeys: w.HasKeys, HasCredential: w.HasCredential}
}

func (s *Service) safaricomLocal(out SafaricomCheckSettings) SafaricomCheckSettings {
	if out.Environment == "" {
		out.Environment = "production"
	}
	if out.IdentifierType == 0 {
		out.IdentifierType = 4
	}
	s.db.QueryRow(`SELECT COUNT(*) FROM mpesa_safaricom_checks WHERE state IN ('queued','asked')`).Scan(&out.Waiting)
	since := time.Now().UTC().Add(-7 * 24 * time.Hour).Format(nowStampLayout)
	s.db.QueryRow(s.db.Rebind(`SELECT note FROM mpesa_safaricom_checks WHERE state = 'error' AND done_at >= ?
		ORDER BY done_at DESC LIMIT 1`), since).Scan(&out.LastProblem)
	return out
}

// SafaricomCheckGet reads the setting from the cloud (and caches on/off).
func (s *Service) SafaricomCheckGet() SafaricomCheckSettings {
	c, ok := s.syncConfig()
	if !ok || c.mode != "rpc" || !s.settings.GetBool("sync_approved", false) {
		return s.safaricomLocal(SafaricomCheckSettings{Enabled: s.settings.GetBool(safaricomSetting, false)})
	}
	var w safaricomWire
	if err := rpcCall(c.base, "daraja_keys_get", map[string]any{
		"p_device_id": c.device, "p_secret_hash": c.secretHash,
	}, &w); err != nil || !w.OK {
		return s.safaricomLocal(SafaricomCheckSettings{Linked: true, Enabled: s.settings.GetBool(safaricomSetting, false)})
	}
	_ = s.settings.Set(safaricomSetting, boolStr(w.Enabled))
	return s.safaricomLocal(w.settings())
}

// SafaricomCheckSet saves the keys in the cloud (never on the till).
func (s *Service) SafaricomCheckSet(u SafaricomCheckUpdate) (SafaricomCheckSettings, error) {
	short, okShort := digitsOnly(u.Shortcode, 10)
	env := strings.TrimSpace(u.Environment)
	if env == "" {
		env = "production"
	}
	it := u.IdentifierType
	if it == 0 {
		it = 4
	}
	initiator := strings.TrimSpace(u.Initiator)
	if u.Enabled {
		if !okShort || len(short) < 5 {
			return SafaricomCheckSettings{}, fmt.Errorf("enter the till or paybill number the keys belong to")
		}
		if env != "production" && env != "sandbox" {
			return SafaricomCheckSettings{}, fmt.Errorf("unknown Safaricom environment")
		}
		if it != 2 && it != 4 {
			return SafaricomCheckSettings{}, fmt.Errorf("unknown number type")
		}
		if initiator == "" || len(initiator) > 60 {
			return SafaricomCheckSettings{}, fmt.Errorf("enter the initiator name from your M-Pesa business account")
		}
	}
	for _, v := range []*string{u.ConsumerKey, u.ConsumerSecret} {
		if v != nil && len(strings.TrimSpace(*v)) > 200 {
			return SafaricomCheckSettings{}, fmt.Errorf("one of the keys is too long")
		}
	}
	if u.SecurityCredential != nil && len(strings.TrimSpace(*u.SecurityCredential)) > 2000 {
		return SafaricomCheckSettings{}, fmt.Errorf("the security credential is too long")
	}
	c, ok := s.syncConfig()
	if !ok || c.mode != "rpc" || !s.settings.GetBool("sync_approved", false) {
		return SafaricomCheckSettings{}, fmt.Errorf("connect the shop to LedgerPOS online (Settings → Team) first. The keys are kept safe online, not on the till")
	}
	args := map[string]any{
		"p_device_id": c.device, "p_secret_hash": c.secretHash, "p_owner_capability": nil,
		"p_enabled": u.Enabled, "p_environment": env, "p_shortcode": short,
		"p_identifier_type": it, "p_initiator": initiator,
	}
	if tok := ownerCapabilityTokenFor(c); tok != "" {
		args["p_owner_capability"] = tok
	}
	for name, v := range map[string]*string{"p_consumer_key": u.ConsumerKey, "p_consumer_secret": u.ConsumerSecret,
		"p_security_credential": u.SecurityCredential} {
		if v != nil && strings.TrimSpace(*v) != "" {
			args[name] = strings.TrimSpace(*v)
		}
	}
	var w safaricomWire
	if err := rpcCall(c.base, "daraja_keys_set", args, &w); err != nil {
		return SafaricomCheckSettings{}, fmt.Errorf("could not reach LedgerPOS online. Check the internet and try again")
	}
	if !w.OK {
		return SafaricomCheckSettings{}, fmt.Errorf("%s", w.Error)
	}
	_ = s.settings.Set(safaricomSetting, boolStr(w.Enabled))
	what := "turned off"
	if w.Enabled {
		what = "keys saved for " + w.Shortcode + " (" + w.Environment + ")"
	}
	s.Audit(0, "system", "SAFARICOM_CODE_CHECK", "settings", "", what)
	return s.safaricomLocal(w.settings()), nil
}

// codeChecker is the cloud client for this link, or the test fake.
func (s *Service) codeChecker() mpesa.CodeChecker {
	if v, ok := codeCheckers.Load(s); ok {
		return v.(mpesa.CodeChecker)
	}
	c, ok := s.syncConfig()
	if !ok || c.mode != "rpc" {
		return nil
	}
	return mpesa.NewCloudCodeChecker(c.base, c.key, c.device, c.secretHash)
}

// queueSafaricomCheck puts a typed code in line for Safaricom (best-effort,
// never blocks a sale).
func (s *Service) queueSafaricomCheck(paymentID int64, receipt string) {
	if paymentID <= 0 || receipt == "" || !s.settings.GetBool(safaricomSetting, false) {
		return
	}
	now := nowStamp()
	s.db.Exec(s.db.Rebind(`INSERT INTO mpesa_safaricom_checks (payment_id, receipt, state, next_at, created_at)
		VALUES (?, ?, 'queued', ?, ?) ON CONFLICT(payment_id) DO NOTHING`), paymentID, mpesa.CanonicalReceipt(receipt), now, now)
}

// SweepSafaricomChecks asks about queued codes and applies answers.
func (s *Service) SweepSafaricomChecks(ctx context.Context) {
	if _, busy := safaricomSweeping.LoadOrStore(s, true); busy {
		return
	}
	defer safaricomSweeping.Delete(s)
	if !s.settings.GetBool(safaricomSetting, false) {
		return
	}
	chk := s.codeChecker()
	if chk == nil {
		return
	}
	now := time.Now().UTC()
	type q struct {
		pid      int64
		receipt  string
		attempts int
	}
	rows, err := s.db.Query(s.db.Rebind(`SELECT payment_id, receipt, attempts FROM mpesa_safaricom_checks
		WHERE state = 'queued' AND next_at <= ? ORDER BY payment_id LIMIT `+fmt.Sprint(safaricomAskBatch)), now.Format(nowStampLayout))
	if err != nil {
		return
	}
	var ask []q
	for rows.Next() {
		var r q
		if rows.Scan(&r.pid, &r.receipt, &r.attempts) == nil {
			ask = append(ask, r)
		}
	}
	rows.Close()
	for _, r := range ask {
		id, err := chk.Ask(ctx, r.receipt)
		switch {
		case errors.Is(err, mpesa.ErrCodeCheckOff):
			// the keys were removed in the cloud: stop asking, the statement
			// import still checks these codes
			_ = s.settings.Set(safaricomSetting, "false")
			s.db.Exec(`UPDATE mpesa_safaricom_checks SET state = 'off' WHERE state IN ('queued','asked')`)
			return
		case err != nil:
			r.attempts++
			if r.attempts >= safaricomMaxAttempts {
				s.db.Exec(s.db.Rebind(`UPDATE mpesa_safaricom_checks SET state = 'error', attempts = ?, note = ?, done_at = ? WHERE payment_id = ?`),
					r.attempts, truncStr("could not ask Safaricom: "+err.Error(), 200), nowStamp(), r.pid)
				continue
			}
			wait := time.Minute << uint(r.attempts)
			s.db.Exec(s.db.Rebind(`UPDATE mpesa_safaricom_checks SET attempts = ?, next_at = ?, note = ? WHERE payment_id = ?`),
				r.attempts, now.Add(wait).Format(nowStampLayout), truncStr(err.Error(), 200), r.pid)
		default:
			s.db.Exec(s.db.Rebind(`UPDATE mpesa_safaricom_checks SET state = 'asked', cloud_id = ?, asked_at = ?, note = '' WHERE payment_id = ?`),
				id, nowStamp(), r.pid)
		}
	}

	type a struct {
		pid     int64
		cloudID int64
		receipt string
		asked   string
	}
	rows, err = s.db.Query(`SELECT payment_id, cloud_id, receipt, asked_at FROM mpesa_safaricom_checks WHERE state = 'asked' ORDER BY payment_id LIMIT 50`)
	if err != nil {
		return
	}
	var waiting []a
	for rows.Next() {
		var r a
		if rows.Scan(&r.pid, &r.cloudID, &r.receipt, &r.asked) == nil {
			waiting = append(waiting, r)
		}
	}
	rows.Close()
	if len(waiting) == 0 {
		return
	}
	ids := make([]int64, 0, len(waiting))
	for _, r := range waiting {
		ids = append(ids, r.cloudID)
	}
	answers, err := chk.Answers(ctx, ids)
	if err != nil {
		return
	}
	byID := map[int64]mpesa.CodeCheckAnswer{}
	for _, ans := range answers {
		byID[ans.ID] = ans
	}
	for _, r := range waiting {
		ans, ok := byID[r.cloudID]
		if !ok || ans.State == "pending" || ans.State == "" {
			if t, ok := parseStamp(r.asked); ok && now.Sub(t) > safaricomAnswerWait {
				s.db.Exec(s.db.Rebind(`UPDATE mpesa_safaricom_checks SET state = 'error', note = ?, done_at = ? WHERE payment_id = ?`),
					"Safaricom did not answer; the statement import will still check this code", nowStamp(), r.pid)
			}
			continue
		}
		s.applySafaricomAnswer(r.pid, r.receipt, ans)
	}
}

// applySafaricomAnswer turns one answer into a statement line (or a
// not_found verdict) and re-runs the usual code check for that sale.
func (s *Service) applySafaricomAnswer(paymentID int64, receipt string, ans mpesa.CodeCheckAnswer) {
	done := func(state, verdict, note string) {
		s.db.Exec(s.db.Rebind(`UPDATE mpesa_safaricom_checks SET state = ?, verdict = ?, note = ?, done_at = ? WHERE payment_id = ?`),
			state, verdict, truncStr(note, 200), nowStamp(), paymentID)
	}
	if ans.Receipt != "" && !strings.EqualFold(ans.Receipt, receipt) {
		done("error", "", "Safaricom answered about another code")
		return
	}
	switch ans.State {
	case "not_found":
		done("done", "not_found", safaricomNotFoundMsg)
	case "done":
		paid := ans.AmountCents
		status := strings.TrimSpace(ans.TxnStatus)
		if !strings.EqualFold(status, "Completed") {
			paid = 0 // reversed, failed or anything not plainly paid
		}
		at := ""
		if t := parseAnyStamp(ans.FinalisedAt); !t.IsZero() {
			at = t.Format(nowStampLayout)
		}
		details := "Checked with Safaricom: " + status
		if ans.CreditParty != "" {
			details += ", paid to " + ans.CreditParty
		}
		if _, err := s.db.Exec(s.db.Rebind(`INSERT INTO mpesa_statement_lines (receipt, completed_at, details, other_party, paid_in_cents, withdrawn_cents, import_id, created_at)
			VALUES (?, ?, ?, ?, ?, 0, ?, ?) ON CONFLICT(receipt) DO NOTHING`),
			mpesa.CanonicalReceipt(receipt), at, truncStr(details, 200), truncStr(ans.DebitParty, 120), paid, s.safaricomImportID(), nowStamp()); err != nil {
			done("error", "", "could not save Safaricom's answer: "+err.Error())
			return
		}
		done("done", "found", "")
	default:
		desc := strings.TrimSpace(ans.ResultDesc)
		if desc == "" {
			desc = "no reason given"
		}
		done("error", "", "Safaricom could not check it: "+desc)
		return
	}
	s.verifyTypedCodeOnly(paymentID)
}

// verifyTypedCodeOnly re-runs the statement match for one payment without
// queuing another Safaricom check.
func (s *Service) verifyTypedCodeOnly(paymentID int64) {
	if _, err := s.reconcileCodes(paymentID, nil); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return
	}
}

// safaricomImportID is the one import row Safaricom's answers hang off.
// Its period stays empty, so it never makes a time "covered" by itself.
func (s *Service) safaricomImportID() int64 {
	var id int64
	if err := s.db.QueryRow(`SELECT id FROM mpesa_statement_imports WHERE source = 'safaricom' ORDER BY id LIMIT 1`).Scan(&id); err == nil {
		return id
	}
	s.db.Exec(s.db.Rebind(`INSERT INTO mpesa_statement_imports (filename, source, total_rows, new_rows, period_from, period_to, imported_by, created_at)
		VALUES ('Safaricom code checks', 'safaricom', 0, 0, '', '', 'system', ?)`), nowStamp())
	s.db.QueryRow(`SELECT id FROM mpesa_statement_imports WHERE source = 'safaricom' ORDER BY id LIMIT 1`).Scan(&id)
	return id
}

// safaricomVerdict is Safaricom's not_found word on a payment, if any.
func (s *Service) safaricomVerdict(paymentID int64) string {
	var v string
	s.db.QueryRow(s.db.Rebind(`SELECT verdict FROM mpesa_safaricom_checks WHERE payment_id = ?`), paymentID).Scan(&v)
	return v
}
