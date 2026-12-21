package services

import (
	"context"
	"log"
	"sync"

	"posapp/internal/database"
	"posapp/internal/offsite"
	"posapp/internal/printer"
	"posapp/internal/settings"
	"posapp/internal/tenants"
	"posapp/internal/ws"
)

// ShopPool serves one Service (own DB + settings + offsite worker + print
// queue) per shop. The hub is shared box-wide. v1.17: each shop has its own
// print queue; before, one queue tied to the first shop's database printed
// a second shop's sale numbers from the first shop's records.
type ShopPool struct {
	mu      sync.Mutex
	dbPool  *tenants.Pool
	hub     *ws.Hub
	printer *printer.Worker // the first shop's queue (its printer is the till's)
	svcs    map[string]*Service
	ups     map[string]*offsite.Worker
	started map[string]bool
	version string

	printCtx     context.Context // set by StartPrinters; queues run from then on
	printRunning map[*printer.Worker]bool
}

// NewShopPool builds the pool (shops open lazily on first request).
func NewShopPool(dbPool *tenants.Pool, hub *ws.Hub, pw *printer.Worker) *ShopPool {
	return &ShopPool{
		dbPool:  dbPool,
		hub:     hub,
		printer: pw,
		svcs:    map[string]*Service{},
		ups:     map[string]*offsite.Worker{},
		started: map[string]bool{},

		printRunning: map[*printer.Worker]bool{},
	}
}

// Service returns the cached service for a shop, building it on first use.
// Exactly one Service (and one settings.Store) exists per shop process-wide.
func (p *ShopPool) Service(shopID string) (*Service, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if s, ok := p.svcs[shopID]; ok {
		return s, nil
	}
	db, err := p.dbPool.Open(shopID)
	if err != nil {
		return nil, err
	}
	st, err := settings.New(db)
	if err != nil {
		return nil, err
	}
	pw := printer.NewWorker(db, st)
	if p.printer != nil {
		pw.SetFallback(p.printer.Settings())
	}
	svc := New(db, st, p.hub, nil)
	svc.SetPrinter(pw)
	svc.SetShopID(shopID)
	p.startPrinterLocked(pw)
	ow := offsite.NewWorker(st, func(action, entity, entityID, details string) {
		svc.Audit(0, "system", action, entity, entityID, details)
	})
	// v1.17.2: approved cloud tills save off-till backups through
	// LedgerPOS online (no service key needed).
	ow.SetCloudRoute(svc.TillFiles)
	svc.AttachOffsite(ow)
	p.svcs[shopID] = svc
	p.ups[shopID] = ow
	return svc, nil
}

// SetPrinter names the till's own printer queue: the shop whose database
// pw uses keeps pw as its queue, and every other shop without a printer of
// its own borrows that shop's printer (same pointers handlers hold).
func (p *ShopPool) SetPrinter(pw *printer.Worker) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.printer = pw
	for _, s := range p.svcs {
		if s.DB() == pw.DB() {
			if s.printer != pw {
				s.SetPrinter(pw)
				p.startPrinterLocked(pw)
			}
			continue
		}
		if s.printer != nil {
			s.printer.SetFallback(pw.Settings())
		}
	}
}

// StartPrinters runs every shop's print queue until ctx ends, and the
// queue of each shop opened later as it opens.
func (p *ShopPool) StartPrinters(ctx context.Context) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.printCtx = ctx
	for _, s := range p.svcs {
		if s.printer != nil {
			p.startPrinterLocked(s.printer)
		}
	}
}

func (p *ShopPool) startPrinterLocked(pw *printer.Worker) {
	if p.printCtx == nil || pw == nil || p.printRunning[pw] {
		return
	}
	p.printRunning[pw] = true
	if err := pw.Recover(); err != nil {
		log.Printf("[printer] recover: %v", err)
	}
	go pw.Run(p.printCtx)
}

// Uploader returns the shop's offsite worker (for the status endpoint).
func (p *ShopPool) Uploader(shopID string) (*offsite.Worker, error) {
	if _, err := p.Service(shopID); err != nil {
		return nil, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.ups[shopID], nil
}

// ShopIDs lists registered shop ids.
func (p *ShopPool) ShopIDs() []string { return p.dbPool.ShopIDs() }

// DB returns the shop's database handle (for handlers that query directly).
func (p *ShopPool) DB(shopID string) (*database.DB, error) {
	return p.dbPool.Open(shopID)
}

// FindUserShop locates the shop holding a user id (PIN login path).
func (p *ShopPool) FindUserShop(userID int64) (string, bool) {
	return p.dbPool.FindUserShop(userID)
}

// Settings returns the shop's settings store.
func (p *ShopPool) Settings(shopID string) (*settings.Store, error) {
	svc, err := p.Service(shopID)
	if err != nil {
		return nil, err
	}
	return svc.Settings(), nil
}

// CloseAll closes every pooled database handle (tests; Windows locks open
// files so TempDir cleanup fails otherwise).
func (p *ShopPool) CloseAll() {
	p.dbPool.CloseAll()
}

// StartAll boots backup schedulers, upload workers, and STK sweepers for
// every registered shop (call once at startup; shops created later start on
// first open via EnsureStarted).
func (p *ShopPool) StartAll(ctx context.Context) {
	for _, id := range p.dbPool.ShopIDs() {
		p.EnsureStarted(ctx, id)
	}
}

// EnsureStarted boots a shop's background loops (idempotent).
func (p *ShopPool) EnsureStarted(ctx context.Context, shopID string) {
	svc, err := p.Service(shopID)
	if err != nil {
		return
	}
	p.mu.Lock()
	ow := p.ups[shopID]
	if p.started[shopID] {
		p.mu.Unlock()
		return
	}
	p.started[shopID] = true
	version := p.version
	p.mu.Unlock()
	if version != "" {
		svc.SetVersion(version)
	}
	svc.StartBackupScheduler()
	go ow.Run(ctx)
	go NewSweeper(svc).Run(ctx)
	// WhatsApp receipts: drains whatsapp_jobs (auto-send path). No-ops
	// unless the shop configured a gateway + auto-send.
	go NewWhatsappWorker(svc).Run(ctx)
	go NewPromoWorker(svc).Run(ctx) // v1.12 bulk promotions (quiet hours, at-most-once)
	// Team sync: links this till to the rest of the team through the
	// Supabase event log. The loop no-ops while sync is disabled.
	go svc.TeamSyncLoop(ctx, svc.AppVersion())
	// v1.10 KRA eTIMS: sign this till's sales in the background.
	go svc.EtimsLoop(ctx)
}

// SetVersion stamps the build version; started services pick it up on
// their next loop boot (and existing ones immediately).
func (p *ShopPool) SetVersion(v string) {
	p.mu.Lock()
	p.version = v
	ids := make([]string, 0, len(p.svcs))
	svcs := make([]*Service, 0, len(p.svcs))
	for id, s := range p.svcs {
		ids = append(ids, id)
		svcs = append(svcs, s)
	}
	p.mu.Unlock()
	for _, s := range svcs {
		s.SetVersion(v)
	}
}
