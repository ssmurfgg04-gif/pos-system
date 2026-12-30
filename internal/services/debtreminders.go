package services

// debtreminders.go — SMS reminders to customers who owe the shop.
//
// Who owes and for how long comes from the receivables ageing
// (receivables.go), and messages go out through the same SMS account and
// sender as promotions (promotions.go sendSMSBatch). This file only joins
// the two.
//
// The owner stays in charge:
//   - Nothing goes out unless someone allowed to message customers presses
//     Send, or the owner has switched automatic reminders on (off for
//     every shop until then).
//   - The owner writes the message, the number of days to wait, the days
//     between messages and the most messages one customer can get. A
//     payment starts that count again.
//   - One till sends for the whole shop (setting debt_auto_till holds its
//     device id), so a shop with three tills never sends three messages.
//     Every reminder is shared with the other tills (sync "debtreminder").
//   - Nothing goes out in quiet hours (the promotions quiet hours), to a
//     customer marked "no reminders", or from a till that hasn't heard
//     from the shop's other tills lately: the customer may have paid there.
//   - Each reminder is sent AT MOST once: the row is written before the
//     SMS account is called, and a till that stops in between marks it
//     "unknown", which counts as sent.
//
// A reminder about money already owed is not an offer, so it does not use
// the offers consent (customers.marketing_opt_in) or its opt-out line.

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"posapp/internal/auth"
	"posapp/internal/database"
	"posapp/internal/printer"
)

const (
	debtRunEvery     = 10 * time.Minute
	debtRunBatch     = 50               // messages per automatic run; the rest go in the next one
	debtMinGap       = 10 * time.Minute // a second tap on Send can't text the customer twice
	debtMaxSyncAge   = 30 * time.Minute
	debtMessageLimit = 480 // three SMS

	debtManual = "manual"
	debtAuto   = "auto"

	debtSending = "sending"
	debtSent    = "sent"
	debtFailed  = "failed"
	debtUnknown = "unknown" // the till or the line stopped mid-send: it may have gone
)

// DebtReminderConfig is what the owner chooses.
type DebtReminderConfig struct {
	Message   string `json:"message"`
	AfterDays int    `json:"afterDays"` // wait this long before the first message
	EveryDays int    `json:"everyDays"` // days between messages
	MaxTimes  int    `json:"maxTimes"`  // most messages until the customer pays something
}

// DebtReminderDue is a customer the automatic reminders would message now.
type DebtReminderDue struct {
	CustomerID   int64  `json:"customerId"`
	Name         string `json:"name"`
	Phone        string `json:"phone"`
	BalanceCents int64  `json:"balanceCents"`
	OldestDays   int    `json:"oldestDays"`
}

// DebtReminderPreview shows the owner what a set of choices would do.
type DebtReminderPreview struct {
	Body     string            `json:"body"` // the message as the first customer would read it
	Parts    int               `json:"parts"`
	Due      []DebtReminderDue `json:"due"` // the first 20
	DueCount int               `json:"dueCount"`
	NoPhone  int               `json:"noPhone"` // would be due, but no Kenyan mobile number is saved
}

// DebtReminderLog is one reminder that was sent or tried.
type DebtReminderLog struct {
	ID          int64  `json:"id"`
	CustomerID  int64  `json:"customerId"`
	Name        string `json:"name"`
	Phone       string `json:"phone"`
	AmountCents int64  `json:"amountCents"`
	Kind        string `json:"kind"`
	Status      string `json:"status"`
	Error       string `json:"error"`
	By          string `json:"by"`
	At          string `json:"at"`
}

// DebtReminderSetup is the whole reminders screen.
type DebtReminderSetup struct {
	Config         DebtReminderConfig  `json:"config"`
	DefaultMessage string              `json:"defaultMessage"`
	Auto           string              `json:"auto"` // off | here | elsewhere (another till sends)
	AutoNote       string              `json:"autoNote"`
	ProviderSet    bool                `json:"providerSet"`
	QuietNow       bool                `json:"quietNow"`
	QuietStart     string              `json:"quietStart"`
	QuietEnd       string              `json:"quietEnd"`
	Preview        DebtReminderPreview `json:"preview"`
	Recent         []DebtReminderLog   `json:"recent"`
}

// SaveDebtRemindersRequest: Auto nil leaves the automatic switch alone.
type SaveDebtRemindersRequest struct {
	DebtReminderConfig
	Auto *bool `json:"auto"`
}

// CustomerReminder is what the Send reminder window shows for one customer.
type CustomerReminder struct {
	CustomerID   int64  `json:"customerId"`
	Name         string `json:"name"`
	Phone        string `json:"phone"`
	PhoneOK      bool   `json:"phoneOk"`
	BalanceCents int64  `json:"balanceCents"`
	OldestDays   int    `json:"oldestDays"`
	Message      string `json:"message"`
	Parts        int    `json:"parts"`
	LastAt       string `json:"lastAt"`
	Off          bool   `json:"off"`
	ProviderSet  bool   `json:"providerSet"`
	QuietNow     bool   `json:"quietNow"`
	QuietStart   string `json:"quietStart"`
	QuietEnd     string `json:"quietEnd"`
}

// ---- the message ---------------------------------------------------------------

func defaultDebtMessage() string { return database.DefaultSettings["debt_message"] }

func (s *Service) debtConfig() DebtReminderConfig {
	c := DebtReminderConfig{
		Message:   strings.TrimSpace(s.settings.Get("debt_message")),
		AfterDays: s.settings.GetInt("debt_after_days", 30),
		EveryDays: s.settings.GetInt("debt_every_days", 7),
		MaxTimes:  s.settings.GetInt("debt_max_times", 3),
	}
	if c.Message == "" {
		c.Message = defaultDebtMessage()
	}
	return c
}

func (c *DebtReminderConfig) check() error {
	c.Message = strings.TrimSpace(c.Message)
	if utf8.RuneCountInString(c.Message) > debtMessageLimit {
		return fmt.Errorf("%w: the message is too long. Keep it under %d letters", ErrInvalidInput, debtMessageLimit)
	}
	if c.AfterDays < 1 || c.AfterDays > 365 {
		return fmt.Errorf("%w: the days to wait must be from 1 to 365", ErrInvalidInput)
	}
	if c.EveryDays < 1 || c.EveryDays > 365 {
		return fmt.Errorf("%w: the days between messages must be from 1 to 365", ErrInvalidInput)
	}
	if c.MaxTimes < 1 || c.MaxTimes > 20 {
		return fmt.Errorf("%w: the most messages must be from 1 to 20", ErrInvalidInput)
	}
	return nil
}

// phoneSentence matches a sentence that mentions {phone}.
var phoneSentence = regexp.MustCompile(`[^.!?\n]*\{phone\}[^.!?\n]*[.!?]?`)

// debtMessageFor fills {name} {amount} {days} {shop} {phone}. With no shop
// phone saved, the sentence that would give it is left out.
func (s *Service) debtMessageFor(tpl, name string, cents int64, days int) string {
	phone := strings.TrimSpace(s.settings.Get("store_phone"))
	if phone == "" {
		tpl = phoneSentence.ReplaceAllString(tpl, "")
	}
	shop := firstNonEmpty(s.settings.Get("store_name"), s.settings.Get("app_name"), "the shop")
	amount := strings.TrimSuffix(printer.FormatMoney(cents, s.settings.GetString("currency_symbol", "KES")), ".00")
	return strings.TrimSpace(strings.NewReplacer("{name}", firstName(name), "{amount}", amount,
		"{days}", fmt.Sprint(days), "{shop}", shop, "{phone}", phone).Replace(tpl))
}

// ---- what was sent before --------------------------------------------------------

type debtPast struct {
	kind, status string
	at           time.Time
}

// debtHistory is every customer's reminders, newest first.
func (s *Service) debtHistory() (map[int64][]debtPast, error) {
	rows, err := s.db.Query(`SELECT customer_id, kind, status, created_at FROM debt_reminders ORDER BY created_at DESC, id DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64][]debtPast{}
	for rows.Next() {
		var id int64
		var p debtPast
		var at string
		if err := rows.Scan(&id, &p.kind, &p.status, &at); err != nil {
			return nil, err
		}
		p.at = ledgerStampTime(at)
		out[id] = append(out[id], p)
	}
	return out, rows.Err()
}

// lastDebtReminders is when each customer was last reminded (failed tries
// don't count).
func (s *Service) lastDebtReminders() map[int64]string {
	out := map[int64]string{}
	rows, err := s.db.Query(s.db.Rebind(`SELECT customer_id, MAX(created_at) FROM debt_reminders WHERE status != ? GROUP BY customer_id`), debtFailed)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var at string
		if rows.Scan(&id, &at) == nil {
			out[id] = at
		}
	}
	return out
}

// debtDue lists who the automatic reminders would message now, and how
// many more would be due but have no Kenyan mobile number saved.
func (s *Service) debtDue(cfg DebtReminderConfig, now time.Time) ([]DebtReminderDue, int, error) {
	rep, err := s.DebtAgeing()
	if err != nil {
		return nil, 0, err
	}
	skip := map[int64]bool{}
	rows, err := s.db.Query(`SELECT id FROM customers WHERE is_active != 1 OR debt_remind_off = 1`)
	if err != nil {
		return nil, 0, err
	}
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			skip[id] = true
		}
	}
	rows.Close()
	past, err := s.debtHistory()
	if err != nil {
		return nil, 0, err
	}
	due := []DebtReminderDue{}
	noPhone := 0
	for _, c := range rep.Customers {
		if skip[c.CustomerID] || c.BalanceCents <= 0 || c.OldestDays < cfg.AfterDays {
			continue
		}
		if !debtTurn(cfg, past[c.CustomerID], ledgerStampTime(c.LastPaymentAt), now) {
			continue
		}
		ph, perr := normalizeWhatsappPhone(c.Phone)
		if perr != nil || len(ph) != 12 {
			noPhone++
			continue
		}
		due = append(due, DebtReminderDue{CustomerID: c.CustomerID, Name: c.Name, Phone: ph, BalanceCents: c.BalanceCents, OldestDays: c.OldestDays})
	}
	return due, noPhone, nil
}

// debtTurn: long enough since the last message, and not yet at the most
// messages allowed since the customer last paid something.
func debtTurn(cfg DebtReminderConfig, past []debtPast, lastPaid, now time.Time) bool {
	sent := 0
	for _, p := range past { // newest first
		if p.status == debtFailed && p.kind == debtManual {
			continue // someone saw it fail; it doesn't hold back the next one
		}
		if now.Sub(p.at) < time.Duration(cfg.EveryDays)*24*time.Hour {
			return false
		}
		if p.status != debtFailed && p.at.After(lastPaid) {
			sent++
		}
	}
	return sent < cfg.MaxTimes
}

// ---- the owner's screen ------------------------------------------------------------

func (s *Service) debtAutoState() string {
	switch s.settings.Get("debt_auto_till") {
	case "":
		return "off"
	case s.deviceID():
		return "here"
	}
	return "elsewhere"
}

// PreviewDebtReminders shows what cfg would send, without saving it.
func (s *Service) PreviewDebtReminders(cfg DebtReminderConfig) (*DebtReminderPreview, error) {
	if err := cfg.check(); err != nil {
		return nil, err
	}
	if cfg.Message == "" {
		cfg.Message = defaultDebtMessage()
	}
	due, noPhone, err := s.debtDue(cfg, time.Now())
	if err != nil {
		return nil, err
	}
	p := &DebtReminderPreview{Due: due, DueCount: len(due), NoPhone: noPhone}
	name, cents, days := "Wanjiku", int64(120000), cfg.AfterDays
	if len(due) > 0 {
		name, cents, days = due[0].Name, due[0].BalanceCents, due[0].OldestDays
	}
	p.Body = s.debtMessageFor(cfg.Message, name, cents, days)
	p.Parts = smsParts(p.Body)
	for _, d := range due { // the longest message decides the cost
		if n := smsParts(s.debtMessageFor(cfg.Message, d.Name, d.BalanceCents, d.OldestDays)); n > p.Parts {
			p.Parts = n
		}
	}
	if len(p.Due) > 20 {
		p.Due = p.Due[:20]
	}
	return p, nil
}

// DebtReminders is the reminders screen: choices, who is due, what went out.
func (s *Service) DebtReminders() (*DebtReminderSetup, error) {
	s.settleStuckReminders(time.Now())
	cfg := s.debtConfig()
	prev, err := s.PreviewDebtReminders(cfg)
	if err != nil {
		return nil, err
	}
	out := &DebtReminderSetup{
		Config: cfg, DefaultMessage: defaultDebtMessage(), Auto: s.debtAutoState(),
		ProviderSet: s.promoProviderReady("sms"), QuietNow: s.promoQuietNow(time.Now()),
		QuietStart: s.settings.GetString("promo_quiet_start", "20:00"), QuietEnd: s.settings.GetString("promo_quiet_end", "08:00"),
		Preview: *prev, Recent: []DebtReminderLog{},
	}
	if out.Auto == "here" {
		out.AutoNote = s.settings.Get("debt_auto_note")
	}
	rows, err := s.db.Query(`SELECT r.id, r.customer_id, COALESCE(c.name,''), r.phone, r.amount_cents, r.kind, r.status, r.error, r.created_by_name, r.created_at
		FROM debt_reminders r LEFT JOIN customers c ON c.id = r.customer_id ORDER BY r.created_at DESC, r.id DESC LIMIT 50`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var l DebtReminderLog
		if err := rows.Scan(&l.ID, &l.CustomerID, &l.Name, &l.Phone, &l.AmountCents, &l.Kind, &l.Status, &l.Error, &l.By, &l.At); err != nil {
			return nil, err
		}
		out.Recent = append(out.Recent, l)
	}
	return out, rows.Err()
}

// SaveDebtReminders keeps the owner's choices and turns automatic
// reminders on (from this till) or off (for the whole shop).
func (s *Service) SaveDebtReminders(req SaveDebtRemindersRequest, p *auth.Principal) (*DebtReminderSetup, error) {
	cfg := req.DebtReminderConfig
	if err := cfg.check(); err != nil {
		return nil, err
	}
	if cfg.Message == "" {
		cfg.Message = defaultDebtMessage()
	}
	if req.Auto != nil && *req.Auto && !s.promoProviderReady("sms") {
		return nil, fmt.Errorf("%w: set up SMS sending first", ErrInvalidState)
	}
	want := map[string]string{
		"debt_message": cfg.Message, "debt_after_days": fmt.Sprint(cfg.AfterDays),
		"debt_every_days": fmt.Sprint(cfg.EveryDays), "debt_max_times": fmt.Sprint(cfg.MaxTimes),
	}
	if req.Auto != nil {
		want["debt_auto_till"] = ""
		if *req.Auto {
			want["debt_auto_till"] = s.deviceID()
		}
	}
	var changed []string
	for _, k := range debtSettingKeys {
		v, ok := want[k]
		if !ok || s.settings.Get(k) == v {
			continue
		}
		if err := s.settings.Set(k, v); err != nil {
			return nil, err
		}
		changed = append(changed, k)
	}
	if len(changed) > 0 {
		s.Audit(p.ID, p.Username, "DEBT_REMINDERS_CHANGED", "settings", "", strings.Join(changed, ", "))
		s.EmitConfigAs(changed, p.RoleName, p.Username)
	}
	_ = s.settings.Set("debt_auto_note", "")
	s.debtNextRun.Store(0) // look again on the next tick
	return s.DebtReminders()
}

// debtSettingKeys are the reminder settings every till of the shop shares.
// Only the owner's word counts for them (configOwnerOnly): the message is
// texted to customers in the shop's name.
var debtSettingKeys = []string{"debt_message", "debt_after_days", "debt_every_days", "debt_max_times", "debt_auto_till"}

// ---- one customer --------------------------------------------------------------------

// CustomerReminderFor fills the Send reminder window.
func (s *Service) CustomerReminderFor(id int64) (*CustomerReminder, error) {
	a, err := s.CustomerAgeingNow(id)
	if err != nil {
		return nil, err
	}
	ph, perr := normalizeWhatsappPhone(a.Phone)
	r := &CustomerReminder{
		CustomerID: id, Name: a.Name, Phone: a.Phone, PhoneOK: perr == nil && len(ph) == 12,
		BalanceCents: a.BalanceCents, OldestDays: a.OldestDays,
		Message:     s.debtMessageFor(s.debtConfig().Message, a.Name, a.BalanceCents, a.OldestDays),
		LastAt:      s.lastDebtReminders()[id],
		ProviderSet: s.promoProviderReady("sms"), QuietNow: s.promoQuietNow(time.Now()),
		QuietStart: s.settings.GetString("promo_quiet_start", "20:00"), QuietEnd: s.settings.GetString("promo_quiet_end", "08:00"),
	}
	r.Parts = smsParts(r.Message)
	var off int
	_ = s.db.QueryRow(s.db.Rebind(`SELECT debt_remind_off FROM customers WHERE id = ?`), id).Scan(&off)
	r.Off = off == 1
	return r, nil
}

// SendDebtReminder texts one customer now. body is the message as the
// sender saw (and maybe changed) it; empty means the shop's own message.
func (s *Service) SendDebtReminder(id int64, body string, p *auth.Principal) (*CustomerReminder, error) {
	return s.sendDebtReminderAt(id, body, p, time.Now())
}

func (s *Service) sendDebtReminderAt(id int64, body string, p *auth.Principal, now time.Time) (*CustomerReminder, error) {
	if !s.promoProviderReady("sms") {
		return nil, fmt.Errorf("%w: set up SMS sending first", ErrInvalidState)
	}
	body = strings.TrimSpace(body)
	if utf8.RuneCountInString(body) > debtMessageLimit {
		return nil, fmt.Errorf("%w: the message is too long. Keep it under %d letters", ErrInvalidInput, debtMessageLimit)
	}
	if s.promoQuietNow(now) {
		return nil, fmt.Errorf("%w: it's quiet hours now. You can send after %s", ErrInvalidState, s.settings.GetString("promo_quiet_end", "08:00"))
	}
	s.debtMu.Lock()
	defer s.debtMu.Unlock()
	a, err := s.CustomerAgeingNow(id)
	if err != nil {
		return nil, err
	}
	if a.BalanceCents <= 0 {
		return nil, fmt.Errorf("%w: %s owes nothing now", ErrInvalidState, a.Name)
	}
	ph, perr := normalizeWhatsappPhone(a.Phone)
	if perr != nil || len(ph) != 12 {
		return nil, fmt.Errorf("%w: save a Kenyan mobile number for %s first", ErrInvalidInput, a.Name)
	}
	if last := ledgerStampTime(s.lastDebtReminders()[id]); now.Sub(last) < debtMinGap {
		return nil, fmt.Errorf("%w: %s was reminded a few minutes ago", ErrInvalidState, a.Name)
	}
	if body == "" {
		body = s.debtMessageFor(s.debtConfig().Message, a.Name, a.BalanceCents, a.OldestDays)
	}
	res := s.deliverDebtReminder(DebtReminderDue{CustomerID: id, Name: a.Name, Phone: ph, BalanceCents: a.BalanceCents, OldestDays: a.OldestDays},
		body, debtManual, p.Username, now)
	s.Audit(p.ID, p.Username, "DEBT_REMINDER", "customer", fmt.Sprint(id), res.status)
	switch res.status {
	case debtFailed:
		return nil, fmt.Errorf("%w: %s", ErrInvalidState, res.msg)
	case debtUnknown:
		return nil, fmt.Errorf("%w: %s", ErrInvalidState, "the SMS service stopped answering, so the message may or may not have gone. Ask the customer before you send another")
	}
	return s.CustomerReminderFor(id)
}

// SetDebtReminderOff marks a customer who should never get automatic
// reminders, on every till.
func (s *Service) SetDebtReminderOff(id int64, off bool, p *auth.Principal) error {
	var phone, name string
	if err := s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(phone,''), name FROM customers WHERE id = ?`), id).Scan(&phone, &name); err != nil {
		return ErrNotFound
	}
	now := nowStamp()
	if _, err := s.db.Exec(s.db.Rebind(`UPDATE customers SET debt_remind_off = ?, debt_remind_updated_at = ? WHERE id = ?`), btoi(off), now, id); err != nil {
		return err
	}
	s.Audit(p.ID, p.Username, "DEBT_REMINDERS_OFF", "customer", fmt.Sprint(id), fmt.Sprint(off))
	s.Emit("debtreminder", "pref", debtReminderEvent{CustomerUID: s.ensureCustomerUID(id), Phone: phone, Name: name, Off: off, At: now})
	return nil
}

// TestDebtReminder sends the message, filled in with sample details, to
// the owner's own phone.
func (s *Service) TestDebtReminder(phone, message string) error {
	ph, err := normalizeWhatsappPhone(phone)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	if !s.promoProviderReady("sms") {
		return fmt.Errorf("%w: set up SMS sending first", ErrInvalidState)
	}
	cfg := s.debtConfig()
	if m := strings.TrimSpace(message); m != "" {
		cfg.Message = m
	}
	if err := cfg.check(); err != nil {
		return err
	}
	res, err := s.sendSMSBatch([]string{ph}, s.debtMessageFor(cfg.Message, "Wanjiku", 120000, cfg.AfterDays))
	if err != nil {
		return fmt.Errorf("%w: %s", ErrInvalidState, plainSMSError(err.Error()))
	}
	if !res[0].ok {
		return fmt.Errorf("%w: %s", ErrInvalidState, plainSMSError(res[0].errMsg))
	}
	return nil
}

// ---- sending ---------------------------------------------------------------------------

type debtResult struct {
	status string
	msg    string // plain words, when it didn't go
	halt   bool   // the SMS account or the line is the problem, not this customer
}

// deliverDebtReminder writes the reminder down, then calls the SMS
// account. Callers hold debtMu.
func (s *Service) deliverDebtReminder(d DebtReminderDue, body, kind, by string, now time.Time) debtResult {
	uuid := randToken(12)
	at := now.UTC().Format(nowStampLayout)
	if _, err := s.db.Exec(s.db.Rebind(`INSERT INTO debt_reminders (client_uuid, customer_id, phone, body, amount_cents, days, kind, status, created_by_name, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`), uuid, d.CustomerID, d.Phone, body, d.BalanceCents, d.OldestDays, kind, debtSending, by, at); err != nil {
		// Not written down means not sent: a message nobody can see would
		// be sent again.
		return debtResult{status: debtFailed, msg: "the till could not save the reminder, so it was not sent", halt: true}
	}
	out := debtResult{status: debtSent}
	ref := ""
	res, err := s.sendSMSBatch([]string{d.Phone}, body)
	switch {
	case err != nil:
		out = debtResult{status: debtFailed, msg: plainSMSError(err.Error()), halt: true}
		if smsMayHaveGone(err) {
			out.status = debtUnknown
		}
	case !res[0].ok:
		out = debtResult{status: debtFailed, msg: plainSMSError(res[0].errMsg), halt: res[0].stopping}
	default:
		ref = res[0].ref
	}
	if _, err := s.db.Exec(s.db.Rebind(`UPDATE debt_reminders SET status = ?, error = ?, provider_ref = ? WHERE client_uuid = ?`),
		out.status, truncStr(out.msg, 200), truncStr(ref, 80), uuid); err != nil {
		log.Printf("[debt] reminder %s: %v", uuid, err) // left "sending": counts as sent
	}
	if out.status != debtFailed {
		s.Emit("debtreminder", "sent", debtReminderEvent{UUID: uuid, CustomerUID: s.ensureCustomerUID(d.CustomerID), Phone: d.Phone, Name: d.Name,
			AmountCents: d.BalanceCents, Days: d.OldestDays, Kind: kind, Status: out.status, By: by, At: at})
	}
	return out
}

// smsMayHaveGone: the request left the till but no clear answer came back.
// Not reaching the service at all is a plain failure.
func smsMayHaveGone(err error) bool {
	if errors.Is(err, errSMSUnclear) {
		return true
	}
	var ue *url.Error
	if !errors.As(err, &ue) {
		return false
	}
	var op *net.OpError
	var dns *net.DNSError
	if errors.As(err, &dns) || (errors.As(err, &op) && (op.Op == "dial" || op.Op == "proxyconnect")) {
		return false
	}
	return !strings.Contains(err.Error(), "waiting for connection") && !strings.Contains(err.Error(), "TLS handshake") &&
		!strings.Contains(err.Error(), "x509") && !strings.Contains(err.Error(), "unsupported protocol")
}

// plainSMSError says an SMS account problem the way a shop owner would.
func plainSMSError(msg string) string {
	l := strings.ToLower(strings.ReplaceAll(msg, " ", ""))
	switch {
	case strings.Contains(l, "insufficientbalance"):
		return "your SMS account has run out of credit. Top it up, then try again"
	case strings.Contains(l, "invalidsenderid"):
		return "the sender name is not approved yet. Clear it in Sending setup, or wait for Africa's Talking to approve it"
	case strings.Contains(l, "blacklist"):
		return "this customer has blocked messages from the shop"
	case strings.Contains(l, "invalidphonenumber"), strings.Contains(l, "unsupportednumber"), strings.Contains(l, "couldnotroute"):
		return "that number can't get SMS. Check the customer's number"
	case strings.Contains(l, "didnotaccepttheusername"):
		return "the SMS account's username or key is wrong. Fix it in Sending setup"
	case strings.Contains(l, "dialtcp"), strings.Contains(l, "nosuchhost"), strings.Contains(l, "connectionrefused"), strings.Contains(l, "timeout"),
		strings.Contains(l, "deadlineexceeded"), strings.HasSuffix(l, "eof"), strings.Contains(l, "connectionreset"):
		return "can't reach the SMS service. Check the internet and try again"
	}
	return truncStr(msg, 160)
}

// DrainDebtReminders runs the automatic reminders when they are on, on
// this till, and it is time. Returns how many messages went out.
func (s *Service) DrainDebtReminders(now time.Time) int {
	if s.settings.Get("debt_auto_till") == "" || s.debtAutoState() != "here" {
		return 0
	}
	if now.UnixMilli() < s.debtNextRun.Load() {
		return 0
	}
	again := func(d time.Duration) { s.debtNextRun.Store(now.Add(d).UnixMilli()) }
	again(debtRunEvery)
	s.settleStuckReminders(now)
	if s.promoQuietNow(now) {
		return 0
	}
	if !s.promoProviderReady("sms") {
		s.debtNote("SMS sending is not set up on this till, so no reminders are going out")
		return 0
	}
	if s.debtTeamStale(now) {
		again(time.Minute)
		s.debtNote("waiting to hear from your other tills, in case a customer has paid there")
		return 0
	}
	cfg := s.debtConfig()
	due, _, err := s.debtDue(cfg, now)
	if err != nil {
		log.Printf("[debt] who is due: %v", err)
		return 0
	}
	if len(due) > debtRunBatch {
		due = due[:debtRunBatch] // the rest go in the next run
	}
	sent := 0
	for _, d := range due {
		if s.debtAutoState() != "here" {
			return sent // the owner switched it off, or another till took over
		}
		res := s.autoRemindOne(d, cfg, now)
		if res.status == debtSent {
			sent++
		}
		if res.halt {
			again(time.Hour)
			s.debtNote(res.msg)
			return sent
		}
	}
	s.debtNote("")
	if sent > 0 {
		s.Audit(0, "system", "DEBT_REMINDERS_SENT", "customer", "", fmt.Sprintf("%d automatic", sent))
	}
	return sent
}

// autoRemindOne looks again at what the customer owes (sending the ones
// before took time, and someone may have pressed Send) and texts them.
func (s *Service) autoRemindOne(d DebtReminderDue, cfg DebtReminderConfig, now time.Time) debtResult {
	s.debtMu.Lock()
	defer s.debtMu.Unlock()
	a, err := s.CustomerAgeingNow(d.CustomerID)
	if err != nil || a.BalanceCents <= 0 || a.OldestDays < cfg.AfterDays {
		return debtResult{}
	}
	if now.Sub(ledgerStampTime(s.lastDebtReminders()[d.CustomerID])) < time.Duration(cfg.EveryDays)*24*time.Hour {
		return debtResult{}
	}
	d.BalanceCents, d.OldestDays = a.BalanceCents, a.OldestDays
	res := s.deliverDebtReminder(d, s.debtMessageFor(cfg.Message, d.Name, d.BalanceCents, d.OldestDays), debtAuto, "automatic", now)
	if res.halt && res.status == debtFailed {
		// Nothing went out and it isn't this customer's fault: forget the
		// try, so they are not held back for days because of it.
		s.db.Exec(s.db.Rebind(`DELETE FROM debt_reminders WHERE customer_id = ? AND kind = ? AND status = ? AND created_at = ?`),
			d.CustomerID, debtAuto, debtFailed, now.UTC().Format(nowStampLayout))
	}
	return res
}

// settleStuckReminders: a till that stopped mid-send left the row
// "sending". The message may have gone, so it is never sent again.
func (s *Service) settleStuckReminders(now time.Time) {
	s.db.Exec(s.db.Rebind(`UPDATE debt_reminders SET status = ? WHERE status = ? AND created_at < ?`),
		debtUnknown, debtSending, now.Add(-promoStuckAfter).UTC().Format(nowStampLayout))
}

// debtNote keeps the one line the owner sees when automatic reminders are
// held up.
func (s *Service) debtNote(msg string) {
	if s.settings.Get("debt_auto_note") != msg {
		_ = s.settings.Set("debt_auto_note", msg)
	}
}

// debtTeamStale: the shop has other tills and this one hasn't heard from
// them lately, so a payment taken there may not have arrived.
func (s *Service) debtTeamStale(now time.Time) bool {
	if _, on := s.syncConfig(); !on {
		return false
	}
	return s.RestoreRecoveryPending() || now.Sub(ledgerStampTime(s.settings.Get("sync_last_pull"))) > debtMaxSyncAge
}

// ---- sharing with the other tills --------------------------------------------------------

// debtReminderEvent travels as sync entity "debtreminder": op "sent" is a
// reminder that went out, op "pref" is a customer's no-reminders mark. The
// text of the message stays on the till that sent it.
type debtReminderEvent struct {
	UUID        string `json:"uuid,omitempty"`
	CustomerUID string `json:"customerUid"`
	Phone       string `json:"phone"`
	Name        string `json:"name"`
	AmountCents int64  `json:"amountCents,omitempty"`
	Days        int    `json:"days,omitempty"`
	Kind        string `json:"kind,omitempty"`
	Status      string `json:"status,omitempty"`
	By          string `json:"by,omitempty"`
	Off         bool   `json:"off"`
	At          string `json:"at"`
}

func (s *Service) applyDebtReminder(op string, payload json.RawMessage) error {
	var ev debtReminderEvent
	if err := json.Unmarshal(payload, &ev); err != nil {
		return err
	}
	at, err := time.Parse(nowStampLayout, ev.At)
	if err != nil {
		return fmt.Errorf("debt reminder event has no time")
	}
	if now := time.Now().UTC(); at.After(now) {
		at = now // a till whose clock runs ahead must not hold reminders back
	}
	stamp := at.Format(nowStampLayout)
	id, _, err := s.lookupCustomerTx(s.db, ev.CustomerUID, ev.Phone, ev.Name)
	if err == sql.ErrNoRows && ev.Phone != "" {
		// Saved separately on two tills: the same phone is the same person
		// as far as a text message goes.
		id, _, err = s.lookupCustomerTx(s.db, "", ev.Phone, "")
	}
	if err == sql.ErrNoRows {
		return nil // a customer this till doesn't know can't be reminded from it
	}
	if err != nil {
		return err
	}
	switch op {
	case "pref":
		_, err = s.db.Exec(s.db.Rebind(`UPDATE customers SET debt_remind_off = ?, debt_remind_updated_at = ? WHERE id = ? AND debt_remind_updated_at < ?`),
			btoi(ev.Off), stamp, id, stamp)
		return err
	case "sent":
		if ev.UUID == "" || (ev.Status != debtSent && ev.Status != debtUnknown) || (ev.Kind != debtManual && ev.Kind != debtAuto) {
			return nil
		}
		_, err = s.db.Exec(s.db.Rebind(`INSERT INTO debt_reminders (client_uuid, customer_id, phone, body, amount_cents, days, kind, status, created_by_name, created_at)
			VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?) ON CONFLICT (client_uuid) DO NOTHING`),
			ev.UUID, id, ev.Phone, ev.AmountCents, ev.Days, ev.Kind, ev.Status, truncStr(ev.By, 80), stamp)
		return err
	}
	return nil // a newer till's op
}
