// Package services holds the transactional business logic: checkout,
// payment completion (STK callback/query + manual receipt), voiding,
// offline sync, the STK sweeper, shifts, design board, and reports.
//
// CONCURRENCY DISCIPLINE (mandatory): SQLite runs with a single pooled
// connection. Never issue a query while rows from another query are open —
// collect first, close rows, then enrich. Settings reads go through the
// in-memory cache (settings.Store) and are always safe mid-iteration.
package services

import (
	"fmt"
	"log"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"posapp/internal/database"
	"posapp/internal/models"
	"posapp/internal/mpesa"
	"posapp/internal/offsite"
	"posapp/internal/printer"
	"posapp/internal/settings"
	"posapp/internal/ws"
)

type Service struct {
	db       *database.DB
	settings *settings.Store
	hub      *ws.Hub
	printer  *printer.Worker
	offsite  *offsite.Worker
	mock     *mpesa.Mock

	buniKey string
	buni    *mpesa.BuniCloud

	// claimBuniEventsForTest, when set, replaces the cloud claim call
	// (tests only — never wired in production).
	claimBuniEventsForTest func([]string) []buniClaimedEvent

	// v1.18 Buni result-check pacing (SweepBuni): when only FAILED legs
	// are left, the last time the cloud was asked about them.
	buniSweepMu      sync.Mutex
	buniFailedOnlyAt time.Time

	appVersion string

	// lanAddr is this till's LAN delivery address (host:port of the
	// landelivery listener). The heartbeat publishes it so sibling tills
	// can reach this machine directly even on WiFi that blocks multicast.
	lanAddr string

	shopID string // ws broadcast scoping (set by the ShopPool)

	orderSeqMu sync.Mutex

	clockMu    sync.Mutex // v1.12 timecard punches/edits (no double clock-in)
	transferMu sync.Mutex // v1.12 stock transfers (send/receive/cancel one at a time)
	promoMu    sync.Mutex // v1.12 promotion sender (one drain at a time)

	debtMu      sync.Mutex   // reminders to customers who owe (one at a time)
	debtNextRun atomic.Int64 // when the automatic reminders look again (unix ms)

	// v34 hybrid logical clock for team-sync LWW stamps (syncStamp).
	hlcMu     sync.Mutex
	hlcLast   time.Time
	hlcSeeded bool

	rosterCheckedAt time.Time // v34 rollout gate (refreshTeamProtocol)

	// transferRPCForTest replaces the cloud for stock-transfer tests.
	transferRPCForTest transferRPCFunc
	// promo senders replaced in tests
	promoSMSForTest      func(phones []string, body string) ([]promoSendResult, error)
	promoWhatsappForTest func(phone, body string) error
}

func New(db *database.DB, st *settings.Store, hub *ws.Hub, pw *printer.Worker) *Service {
	s := &Service{db: db, settings: st, hub: hub, printer: pw, mock: mpesa.NewMock(4*time.Second, 0)}
	if db != nil && st != nil {
		// Mint this till's id now. Left to its first use, a brand-new till
		// whose first act was a stock change tried to save it while that
		// change held the write lock, and sat out the 5 s lock timeout on
		// every line of it.
		s.deviceID()
	}
	return s
}

// Settings exposes the shop's settings store (per-tenant).
func (s *Service) Settings() *settings.Store { return s.settings }

// DB exposes the shop's database handle.
func (s *Service) DB() *database.DB { return s.db }

// SetPrinter swaps the shop's printer worker (pool wiring after construction).
func (s *Service) SetPrinter(pw *printer.Worker) {
	s.printer = pw
	if pw != nil {
		pw.OnEvent = s.onPrintEvent
		// v1.17: paper receipts load the sale like the screens do
		// (discount, VAT rate, buyer PIN), and slips come from here.
		pw.LoadOrder = s.GetOrder
		pw.LoadSlip = s.LoadSlip
	}
}

// Printer is the shop's print queue.
func (s *Service) Printer() *printer.Worker { return s.printer }

// onPrintEvent tells every screen of this shop that a receipt didn't
// print (so the cashier can fix the printer and press Print again), or
// that a moved network printer was found again.
func (s *Service) onPrintEvent(ev printer.Event) {
	s.broadcast(EventPrintProblem, ev)
	if ev.Kind == "moved" {
		s.Audit(0, "system", "PRINTER_FOUND_AGAIN", "printer", s.settings.Get("printer_target"), ev.Message)
	}
}

// printSale queues the receipt of a paid sale, and the cash drawer when
// money changed hands in cash. Printing never fails a sale.
func (s *Service) printSale(order *models.Order) {
	if s.printer == nil || order == nil {
		return
	}
	if _, err := s.printer.EnqueueSale(order, saleTookCash(order)); err != nil {
		s.Audit(0, "system", "PRINT_NOT_QUEUED", "order", order.Number, printer.PlainError(err))
	}
}

// saleTookCash: the sale has a completed cash leg with money in it.
func saleTookCash(o *models.Order) bool {
	for _, p := range o.Payments {
		if p.Method == models.MethodCash && p.Status == "COMPLETED" && p.AmountCents > 0 {
			return true
		}
	}
	return false
}

// AttachOffsite wires the encrypted-upload worker (set by main; nil = local only).
func (s *Service) AttachOffsite(w *offsite.Worker) {
	s.offsite = w
}

// enqueueOffsite schedules an encrypted push; no-op unless attached and
// either mode is on (own key, or v1.18 online through the cloud link).
func (s *Service) enqueueOffsite(snapshotPath string) {
	if s.offsite == nil || !s.offsite.Active() {
		return
	}
	s.offsite.Enqueue(snapshotPath)
}

// Audit records an action in the audit log (best-effort).
func (s *Service) Audit(userID int64, username, action, entity, entityID, details string) {
	_, err := s.db.Exec(s.db.Rebind(
		`INSERT INTO audit_log (user_id, username, action, entity, entity_id, details) VALUES (?, ?, ?, ?, ?, ?)`),
		userID, username, action, entity, entityID, details)
	if err != nil {
		log.Printf("[audit] write failed: %v", err)
	}
}

// SetShopID tags this service's broadcasts with the shop (ws routing).
func (s *Service) SetShopID(id string) { s.shopID = id }

// broadcast pushes a ws event if the hub is wired. Scoped to this shop —
// another shop's till or browser tab must never see it.
func (s *Service) broadcast(event string, data any) {
	if s.hub != nil {
		s.hub.BroadcastJSONForShop(event, data, s.shopID)
	}
}

// ---- Events ----

const (
	EventOrderCreated   = "ORDER_CREATED"
	EventOrderPaid      = "ORDER_PAID"
	EventOrderVoided    = "ORDER_VOIDED"
	EventDesignUpdate   = "DESIGN_JOB_UPDATED"
	EventShiftUpdate    = "SHIFT_UPDATED"
	EventSettingsUpdate = "SETTINGS_UPDATED"
	EventHeldUpdate     = "HELD_SALES_UPDATED"
	EventSyncUpdate     = "TEAM_SYNC_UPDATED"
	EventPrintProblem   = "PRINT_PROBLEM" // v1.17: a receipt didn't print
)

// ---- M-Pesa provider factory ----

// GetProvider returns the active STK provider per settings.
//
// v1.4.4: the direct Safaricom Daraja provider is RETIRED — real M-Pesa STK
// rides the KCB Buni cloud route (see payments_buni_cloud.go) or nothing.
// FAKE-MONEY GUARD: the auto-succeeding mock provider is ONLY available
// when ALLOW_MOCK_PAYMENTS=true (demos/tests). Shops without the Buni link
// get "manual" mode — the cashier types the M-Pesa receipt code; nothing
// ever completes by itself. A till still set to sandbox/production gets a
// LOUD error, never a silent fall back to fake money.
func (s *Service) GetProvider() (mpesa.Provider, error) {
	env := s.settings.GetString("mpesa_env", "manual")
	switch env {
	case "sandbox", "production":
		return nil, fmt.Errorf("this till has an old M-Pesa setting (%s) that no longer works, so no M-Pesa request was sent. In Settings, set M-Pesa to: type the M-Pesa code", env)
	case "mock":
		// Training wheels: only with the explicit env opt-in. This is what
		// keeps a till from "confirming" payments nobody made.
		if os.Getenv("ALLOW_MOCK_PAYMENTS") == "true" {
			s.applyMockConfig()
			return s.mock, nil
		}
		return nil, fmt.Errorf("mock M-Pesa is disabled (ALLOW_MOCK_PAYMENTS!=true), real shops never auto-complete payments")
	default: // "manual" or anything else: no local STK provider.
		return nil, nil
	}
}

// stkProviderReady reports whether a local STK provider is usable (mock
// training mode only, since the Daraja retirement).
func (s *Service) stkProviderReady() bool {
	p, err := s.GetProvider()
	return err == nil && p != nil
}

// MpesaRoute tells the till how M-Pesa STK currently runs:
//   - "buni":   real STK through the KCB Buni cloud route (the ONLY STK
//     rail since v1.4.4 — keys live in Edge Function secrets, never in
//     the binary)
//   - "mock":   training mode (ALLOW_MOCK_PAYMENTS=true only)
//   - "manual": no STK — cashier enters the receipt code
func (s *Service) MpesaRoute() string {
	if s.buniUsable() {
		return "buni"
	}
	if s.stkProviderReady() {
		if p, _ := s.GetProvider(); p != nil {
			return p.Name()
		}
	}
	return "manual"
}

func (s *Service) applyMockConfig() {
	delay := time.Duration(s.settings.GetInt("mpesa_mock_delay_ms", 4000)) * time.Millisecond
	rc := s.settings.GetInt("mpesa_mock_result_code", 0)
	s.mock.Configure(delay, rc)
}

// SetVersion stamps the build version (used in team-sync heartbeats so
// the roster shows which till runs which release). Main calls this once.
func (s *Service) SetVersion(v string) { s.appVersion = v }

// SetLanAddr publishes this till's LAN delivery address (host:port).
// Empty strings are ignored — a till without a listener keeps whatever it
// published before rather than wiping the roster entry.
func (s *Service) SetLanAddr(addr string) {
	if addr == "" {
		return
	}
	s.lanAddr = addr
}

// HasUnfinishedWork reports whether an auto-update restart right now
// could disturb money or a person actively selling: any payment still in
// flight (money — never interrupt), or an order touched in the last 15
// minutes (someone is mid-sale; their cart survives a restart, but the
// interruption is rude). Open shifts are durable on disk and do NOT
// block — a forgotten overnight shift must never wedge updates.
func (s *Service) HasUnfinishedWork() bool {
	return s.hasUnfinishedWorkAt(time.Now())
}

// Busy windows for the auto-update gate.
const (
	otaPaymentWindow = 10 * time.Minute // an M-Pesa/card prompt in flight (STK times out in ~2 min)
	otaSellingWindow = 15 * time.Minute // someone rang up a sale just now
)

// hasUnfinishedWorkAt decides in Go, never by comparing time strings in
// SQL: the app writes "2006-01-02T15:04:05.000Z" while SQLite's
// datetime('now') is "2006-01-02 15:04:05" — compared as text, every
// order of the day looked "recent" ('T' > ' '), so a till that is switched
// off at night never found a quiet moment and never updated (v1.12 fix).
// Tab sales keep a PENDING 'account' leg until the customer pays — that
// is a debt, not money in flight, and must not block updates forever;
// neither may an abandoned prompt from last week.
func (s *Service) hasUnfinishedWorkAt(now time.Time) bool {
	recent := func(raw string, window time.Duration) bool {
		t, err := time.Parse(time.RFC3339, normTime(raw))
		if err != nil {
			return false
		}
		return now.Sub(t) < window && t.Sub(now) < time.Hour // clock skew guard
	}
	if s.paymentInFlightAt(recent) {
		return true
	}
	rows, err := s.db.Query(`SELECT COALESCE(created_at,'') FROM orders ORDER BY id DESC LIMIT 20`)
	if err != nil {
		return false
	}
	defer rows.Close()
	for rows.Next() {
		var at string
		if rows.Scan(&at) == nil && recent(at, otaSellingWindow) {
			return true
		}
	}
	return false
}

// HasPaymentInFlight reports a recent pending (non-tab) payment leg — an
// STK/card prompt the customer may still be answering. Undo-update refuses
// while one is open; unlike HasUnfinishedWork it ignores recent cash sales.
func (s *Service) HasPaymentInFlight() bool {
	now := time.Now()
	return s.paymentInFlightAt(func(raw string, window time.Duration) bool {
		t, err := time.Parse(time.RFC3339, normTime(raw))
		return err == nil && now.Sub(t) < window && t.Sub(now) < time.Hour
	})
}

func (s *Service) paymentInFlightAt(recent func(string, time.Duration) bool) bool {
	rows, err := s.db.Query(s.db.Rebind(`SELECT COALESCE(created_at,'') FROM payments
		WHERE status = ? AND method != 'account' ORDER BY id DESC LIMIT 50`), models.PaymentPending)
	if err != nil {
		return false
	}
	defer rows.Close()
	for rows.Next() {
		var at string
		if rows.Scan(&at) == nil && recent(at, otaPaymentWindow) {
			return true
		}
	}
	return false
}

// AppVersion returns the stamped build version ("dev" when unset).
func (s *Service) AppVersion() string {
	if s.appVersion == "" {
		return "dev"
	}
	return s.appVersion
}
