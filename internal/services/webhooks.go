package services

// webhooks.go — v1.15 (item 15): signed events for add-ons.
//
// A sector add-on (a pharmacy register, a hardware quote tool, an
// accounting sync) lives outside the till and hears about sales through a
// webhook instead of patches to the core. The owner adds an address and
// picks the events; each event is written to an outbox row first and sent
// by the sweeper, so a slow or offline add-on never holds up a sale, and
// a failed send is retried with growing gaps.
//
// Every request is signed: header LedgerPOS-Signature is
// "t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>", the same
// scheme Stripe-style receivers already check. The idea of core events
// for plugins follows OpenSourcePOS's app/Libraries/Plugins (MIT); this
// code is LedgerPOS's own.

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"posapp/internal/models"
)

// Webhook events an add-on can ask for.
const (
	WebhookSaleCompleted = "sale.completed"
	WebhookSaleVoided    = "sale.voided"
	WebhookSaleRefunded  = "sale.refunded"
	WebhookStockLow      = "stock.low"
)

var webhookEvents = []string{WebhookSaleCompleted, WebhookSaleVoided, WebhookSaleRefunded, WebhookStockLow}

const (
	webhookMaxHooks    = 10
	webhookMaxAttempts = 10
	webhookBatch       = 20
)

type Webhook struct {
	ID          int64    `json:"id"`
	URL         string   `json:"url"`
	Events      []string `json:"events"`
	Active      bool     `json:"active"`
	CreatedAt   string   `json:"createdAt"`
	LastStatus  string   `json:"lastStatus"` // "", "ok", "failing"
	LastError   string   `json:"lastError"`
	LastAt      string   `json:"lastAt"`
	Pending     int      `json:"pending"`
	SecretShown string   `json:"secret,omitempty"` // only on create / new secret
}

type WebhookRequest struct {
	URL    string   `json:"url"`
	Events []string `json:"events"`
	Active *bool    `json:"active"`
}

// webhookURLOK accepts https anywhere, and plain http only to this
// machine or the shop's own network (an add-on on the back-office PC).
func webhookURLOK(raw string) error {
	raw = strings.TrimSpace(raw)
	if len(raw) > 500 {
		return fmt.Errorf("%w: that address is too long", ErrInvalidInput)
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil {
		return fmt.Errorf("%w: enter a full web address, like https://addon.example.com/hook", ErrInvalidInput)
	}
	switch u.Scheme {
	case "https":
		return nil
	case "http":
		host := u.Hostname()
		if host == "localhost" {
			return nil
		}
		if ip := net.ParseIP(host); ip != nil && (ip.IsLoopback() || ip.IsPrivate()) {
			return nil
		}
		return fmt.Errorf("%w: use https, or http only for an add-on on the shop's own network", ErrInvalidInput)
	default:
		return fmt.Errorf("%w: the address must start with https://", ErrInvalidInput)
	}
}

func cleanWebhookEvents(in []string) ([]string, error) {
	seen := map[string]bool{}
	var out []string
	for _, e := range in {
		e = strings.TrimSpace(e)
		ok := false
		for _, k := range webhookEvents {
			if e == k {
				ok = true
			}
		}
		if !ok {
			return nil, fmt.Errorf("%w: unknown event %q", ErrInvalidInput, e)
		}
		if !seen[e] {
			seen[e] = true
			out = append(out, e)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%w: pick at least one event", ErrInvalidInput)
	}
	sort.Strings(out)
	return out, nil
}

func newWebhookSecret() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return "whsec_" + hex.EncodeToString(b)
}

// SignWebhook returns the LedgerPOS-Signature header value. Exported so
// add-on authors (and tests) can check a delivery the same way.
func SignWebhook(secret string, unix int64, body []byte) string {
	m := hmac.New(sha256.New, []byte(secret))
	fmt.Fprintf(m, "%d.", unix)
	m.Write(body)
	return fmt.Sprintf("t=%d,v1=%s", unix, hex.EncodeToString(m.Sum(nil)))
}

// VerifyWebhookSignature checks a header against the body, refusing
// stamps older than tolerance (a replayed delivery).
func VerifyWebhookSignature(secret, header string, body []byte, now time.Time, tolerance time.Duration) bool {
	var t int64
	var sig string
	for _, part := range strings.Split(header, ",") {
		k, v, _ := strings.Cut(strings.TrimSpace(part), "=")
		switch k {
		case "t":
			fmt.Sscan(v, &t)
		case "v1":
			sig = v
		}
	}
	if t == 0 || sig == "" {
		return false
	}
	if d := now.Sub(time.Unix(t, 0)); d > tolerance || d < -tolerance {
		return false
	}
	want := SignWebhook(secret, t, body)
	_, wantSig, _ := strings.Cut(want, ",v1=")
	return hmac.Equal([]byte(wantSig), []byte(sig))
}

func (s *Service) ListWebhooks() ([]Webhook, error) {
	rows, err := s.db.Query(`SELECT id, url, events, active, created_at, last_status, last_error, last_at FROM webhooks ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Webhook{}
	for rows.Next() {
		var w Webhook
		var ev string
		var active int
		if err := rows.Scan(&w.ID, &w.URL, &ev, &active, &w.CreatedAt, &w.LastStatus, &w.LastError, &w.LastAt); err != nil {
			return nil, err
		}
		w.Active = active == 1
		w.Events = splitEvents(ev)
		out = append(out, w)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range out {
		s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM webhook_deliveries WHERE webhook_id = ? AND status = 'PENDING'`), out[i].ID).Scan(&out[i].Pending)
	}
	return out, nil
}

func splitEvents(v string) []string {
	out := []string{}
	for _, e := range strings.Split(v, ",") {
		if e = strings.TrimSpace(e); e != "" {
			out = append(out, e)
		}
	}
	return out
}

func (s *Service) getWebhook(id int64) (Webhook, error) {
	list, err := s.ListWebhooks()
	if err != nil {
		return Webhook{}, err
	}
	for _, w := range list {
		if w.ID == id {
			return w, nil
		}
	}
	return Webhook{}, ErrNotFound
}

func (s *Service) CreateWebhook(userID int64, username string, in WebhookRequest) (Webhook, error) {
	if err := webhookURLOK(in.URL); err != nil {
		return Webhook{}, err
	}
	ev, err := cleanWebhookEvents(in.Events)
	if err != nil {
		return Webhook{}, err
	}
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM webhooks`).Scan(&n)
	if n >= webhookMaxHooks {
		return Webhook{}, fmt.Errorf("%w: a shop can have up to %d webhooks", ErrInvalidInput, webhookMaxHooks)
	}
	secret := newWebhookSecret()
	res, err := s.db.Exec(s.db.Rebind(`INSERT INTO webhooks (url, secret, events, active, created_at) VALUES (?, ?, ?, 1, ?)`),
		strings.TrimSpace(in.URL), secret, strings.Join(ev, ","), nowStamp())
	if err != nil {
		return Webhook{}, err
	}
	id, _ := res.LastInsertId()
	if id == 0 {
		s.db.QueryRow(s.db.Rebind(`SELECT id FROM webhooks WHERE secret = ?`), secret).Scan(&id)
	}
	s.Audit(userID, username, "WEBHOOK_ADDED", "webhook", fmt.Sprint(id), truncStr(in.URL, 120))
	w, err := s.getWebhook(id)
	w.SecretShown = secret
	return w, err
}

func (s *Service) UpdateWebhook(userID int64, username string, id int64, in WebhookRequest) (Webhook, error) {
	cur, err := s.getWebhook(id)
	if err != nil {
		return Webhook{}, err
	}
	if strings.TrimSpace(in.URL) != "" {
		if err := webhookURLOK(in.URL); err != nil {
			return Webhook{}, err
		}
		cur.URL = strings.TrimSpace(in.URL)
	}
	if in.Events != nil {
		ev, err := cleanWebhookEvents(in.Events)
		if err != nil {
			return Webhook{}, err
		}
		cur.Events = ev
	}
	if in.Active != nil {
		cur.Active = *in.Active
	}
	active := 0
	if cur.Active {
		active = 1
	}
	if _, err := s.db.Exec(s.db.Rebind(`UPDATE webhooks SET url = ?, events = ?, active = ? WHERE id = ?`),
		cur.URL, strings.Join(cur.Events, ","), active, id); err != nil {
		return Webhook{}, err
	}
	s.Audit(userID, username, "WEBHOOK_CHANGED", "webhook", fmt.Sprint(id), truncStr(cur.URL, 120))
	return s.getWebhook(id)
}

func (s *Service) RotateWebhookSecret(userID int64, username string, id int64) (Webhook, error) {
	if _, err := s.getWebhook(id); err != nil {
		return Webhook{}, err
	}
	secret := newWebhookSecret()
	if _, err := s.db.Exec(s.db.Rebind(`UPDATE webhooks SET secret = ? WHERE id = ?`), secret, id); err != nil {
		return Webhook{}, err
	}
	s.Audit(userID, username, "WEBHOOK_SECRET_CHANGED", "webhook", fmt.Sprint(id), "")
	w, err := s.getWebhook(id)
	w.SecretShown = secret
	return w, err
}

func (s *Service) DeleteWebhook(userID int64, username string, id int64) error {
	if _, err := s.getWebhook(id); err != nil {
		return err
	}
	if _, err := s.db.Exec(s.db.Rebind(`DELETE FROM webhook_deliveries WHERE webhook_id = ?`), id); err != nil {
		return err
	}
	if _, err := s.db.Exec(s.db.Rebind(`DELETE FROM webhooks WHERE id = ?`), id); err != nil {
		return err
	}
	s.Audit(userID, username, "WEBHOOK_REMOVED", "webhook", fmt.Sprint(id), "")
	return nil
}

// TestWebhook queues a "ping" delivery so the owner can see it arrive.
func (s *Service) TestWebhook(id int64) error {
	if _, err := s.getWebhook(id); err != nil {
		return err
	}
	return s.queueDelivery(id, "ping", fmt.Sprintf("ping-%d", time.Now().UnixNano()), map[string]any{"message": "LedgerPOS test delivery"})
}

// fireWebhook writes one outbox row per active webhook that asked for
// this event. ref makes it idempotent (a re-emitted sale queues once);
// at is when the event happened, so a backfill of old sales never
// reaches a webhook added after them.
func (s *Service) fireWebhook(event, ref, at string, data any) {
	rows, err := s.db.Query(s.db.Rebind(`SELECT id, events, created_at FROM webhooks WHERE active = 1`))
	if err != nil {
		return
	}
	type hook struct {
		id      int64
		events  string
		created string
	}
	var hooks []hook
	for rows.Next() {
		var h hook
		if rows.Scan(&h.id, &h.events, &h.created) == nil {
			hooks = append(hooks, h)
		}
	}
	rows.Close()
	for _, h := range hooks {
		wants := false
		for _, e := range splitEvents(h.events) {
			if e == event {
				wants = true
			}
		}
		if !wants || (at != "" && at < h.created) {
			continue
		}
		_ = s.queueDelivery(h.id, event, ref, data)
	}
}

func (s *Service) queueDelivery(hookID int64, event, ref string, data any) error {
	var exists int
	s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM webhook_deliveries WHERE webhook_id = ? AND event = ? AND ref = ?`),
		hookID, event, ref).Scan(&exists)
	if exists > 0 {
		return nil
	}
	now := nowStamp()
	body, err := json.Marshal(map[string]any{"event": event, "ref": ref, "createdAt": now, "data": data})
	if err != nil {
		return err
	}
	// The unique index (webhook_id, event, ref) settles a race between two
	// emitters; the loser's insert fails quietly.
	_, _ = s.db.Exec(s.db.Rebind(`INSERT INTO webhook_deliveries (webhook_id, event, ref, body, status, attempts, next_at, created_at)
                VALUES (?, ?, ?, ?, 'PENDING', 0, ?, ?)`), hookID, event, ref, string(body), now, now)
	return nil
}

// webhookBackoff: 30s, 1m, 2m, 4m ... capped at 6 hours.
func webhookBackoff(attempts int) time.Duration {
	d := 30 * time.Second
	for i := 1; i < attempts && d < 6*time.Hour; i++ {
		d *= 2
	}
	if d > 6*time.Hour {
		d = 6 * time.Hour
	}
	return d
}

var webhookHTTP = &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse // a signed body is never re-sent to a new address
}}

var webhookSending sync.Map // per-service guard: one sender at a time

// DeliverWebhooks sends what is due. Called from the sweeper; returns how
// many were sent.
func (s *Service) DeliverWebhooks(ctx context.Context) int {
	if _, busy := webhookSending.LoadOrStore(s, true); busy {
		return 0
	}
	defer webhookSending.Delete(s)
	now := time.Now().UTC()
	rows, err := s.db.Query(s.db.Rebind(`SELECT d.id, d.webhook_id, d.event, d.body, d.attempts, w.url, w.secret
                FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
                WHERE d.status = 'PENDING' AND w.active = 1 AND d.next_at <= ?
                ORDER BY d.id LIMIT `+fmt.Sprint(webhookBatch)), now.Format(nowStampLayout))
	if err != nil {
		return 0
	}
	type due struct {
		id, hook       int64
		event, body    string
		attempts       int
		target, secret string
	}
	var list []due
	for rows.Next() {
		var d due
		if rows.Scan(&d.id, &d.hook, &d.event, &d.body, &d.attempts, &d.target, &d.secret) == nil {
			list = append(list, d)
		}
	}
	rows.Close()
	sent := 0
	failing := map[int64]bool{}
	for _, d := range list {
		if ctx.Err() != nil || failing[d.hook] {
			continue // one dead add-on waits once per round, not once per event
		}
		errText := s.postWebhook(ctx, d.target, d.secret, d.id, d.event, []byte(d.body))
		stamp := nowStamp()
		if errText == "" {
			s.db.Exec(s.db.Rebind(`UPDATE webhook_deliveries SET status = 'SENT', attempts = attempts + 1, sent_at = ?, last_error = '' WHERE id = ?`), stamp, d.id)
			s.db.Exec(s.db.Rebind(`UPDATE webhooks SET last_status = 'ok', last_error = '', last_at = ? WHERE id = ?`), stamp, d.hook)
			sent++
			continue
		}
		failing[d.hook] = true
		attempts := d.attempts + 1
		status := "PENDING"
		if attempts >= webhookMaxAttempts {
			status = "DEAD"
		}
		next := time.Now().UTC().Add(webhookBackoff(attempts)).Format(nowStampLayout)
		s.db.Exec(s.db.Rebind(`UPDATE webhook_deliveries SET status = ?, attempts = ?, next_at = ?, last_error = ? WHERE id = ?`),
			status, attempts, next, truncStr(errText, 200), d.id)
		s.db.Exec(s.db.Rebind(`UPDATE webhooks SET last_status = 'failing', last_error = ?, last_at = ? WHERE id = ?`),
			truncStr(errText, 200), stamp, d.hook)
	}
	// Keep the outbox small: sent rows go after 30 days, given-up rows
	// after 90.
	s.db.Exec(s.db.Rebind(`DELETE FROM webhook_deliveries WHERE (status = 'SENT' AND created_at < ?) OR (status = 'DEAD' AND created_at < ?)`),
		now.Add(-30*24*time.Hour).Format(nowStampLayout), now.Add(-90*24*time.Hour).Format(nowStampLayout))
	return sent
}

func (s *Service) postWebhook(ctx context.Context, target, secret string, id int64, event string, body []byte) string {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return "bad address"
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "LedgerPOS-Webhooks/1")
	req.Header.Set("LedgerPOS-Event", event)
	req.Header.Set("LedgerPOS-Delivery", fmt.Sprint(id))
	req.Header.Set("LedgerPOS-Signature", SignWebhook(secret, time.Now().Unix(), body))
	resp, err := webhookHTTP.Do(req)
	if err != nil {
		return "could not reach the add-on"
	}
	resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return fmt.Sprintf("the add-on answered %d", resp.StatusCode)
	}
	return ""
}

// ---- event hooks (called next to the team-sync emitters) ----

func (s *Service) webhookSale(orderID int64) {
	if !s.hasWebhooks() {
		return
	}
	o, err := s.GetOrder(orderID)
	if err != nil || o.Status != "PAID" {
		return
	}
	s.fireWebhook(WebhookSaleCompleted, o.Number, o.PaidAt, webhookOrderData(o))
}

func (s *Service) webhookVoid(orderID int64, reason string) {
	if !s.hasWebhooks() {
		return
	}
	o, err := s.GetOrder(orderID)
	if err != nil {
		return
	}
	d := webhookOrderData(o)
	d["reason"] = reason
	s.fireWebhook(WebhookSaleVoided, o.Number, o.VoidedAt, d)
}

func (s *Service) webhookStockAfter(sku string, delta int64) {
	if delta >= 0 || sku == "" || !s.hasWebhooks() {
		return
	}
	var id, milli, low int64
	var name string
	var track int
	if s.db.QueryRow(s.db.Rebind(`SELECT id, name, stock_qty_milli, COALESCE(low_stock_units,0), COALESCE(track_stock,1) FROM products WHERE sku = ?`), sku).
		Scan(&id, &name, &milli, &low, &track) != nil || track != 1 {
		return
	}
	if low <= 0 {
		low = int64(s.settings.GetInt("low_stock_threshold", 5))
	}
	limit := low * 1000
	// Only when this movement crossed the line, so a shelf that stays low
	// is reported once per day, not on every sale.
	if milli > limit || milli-delta <= limit {
		return
	}
	day := eatToday()
	s.fireWebhook(WebhookStockLow, sku+"@"+day, "", map[string]any{
		"productId": id, "sku": sku, "name": name, "stockQtyMilli": milli, "lowStockAtMilli": limit,
	})
}

func (s *Service) hasWebhooks() bool {
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM webhooks WHERE active = 1`).Scan(&n)
	return n > 0
}

func (s *Service) webhookReturn(doc *models.ReturnDoc) {
	if doc == nil || !s.hasWebhooks() {
		return
	}
	items := []map[string]any{}
	for _, it := range doc.Items {
		items = append(items, map[string]any{"name": it.Name, "qtyMilli": it.QtyMilli, "amountCents": it.LineTotalCents})
	}
	s.fireWebhook(WebhookSaleRefunded, doc.Number, doc.CreatedAt, map[string]any{
		"number": doc.Number, "orderNumber": doc.OrderNumber, "totalCents": doc.TotalCents,
		"method": doc.Method, "reason": doc.Reason, "createdAt": doc.CreatedAt, "items": items,
	})
}

// webhookOrderData is what an add-on sees of a sale: enough to book it,
// with no staff IDs and only the customer's name.
func webhookOrderData(o *models.Order) map[string]any {
	items := []map[string]any{}
	for _, it := range o.Items {
		items = append(items, map[string]any{
			"sku": it.SKU, "name": it.Name, "qtyMilli": it.QtyMilli,
			"unitPriceCents": it.UnitPriceCents, "lineTotalCents": it.LineTotalCents, "unitName": it.UnitName,
		})
	}
	pays := []map[string]any{}
	for _, p := range o.Payments {
		if p.Status != "COMPLETED" {
			continue
		}
		pays = append(pays, map[string]any{"method": p.Method, "amountCents": p.AmountCents, "mpesaReceipt": p.MpesaReceipt})
	}
	return map[string]any{
		"number": o.Number, "status": o.Status, "totalCents": o.TotalCents, "taxCents": o.TaxCents,
		"discountCents": o.DiscountCents, "customerName": o.CustomerName, "cashierName": o.CashierName,
		"createdAt": o.CreatedAt, "paidAt": o.PaidAt, "voidedAt": o.VoidedAt, "items": items, "payments": pays,
	}
}
