package printer

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"log"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"posapp/internal/database"
	"posapp/internal/escpos"
	"posapp/internal/models"
	"posapp/internal/settings"
)

// logoFileName mirrors the upload handler's stored file (brand logo).
const logoFileName = "brand-logo.png"

// loadLogo decodes the brand logo scaled to dots wide (nil on any failure —
// receipts must print with or without a logo).
func loadLogo(dots int) image.Image {
	f, err := os.Open(logoFileName)
	if err != nil {
		return nil
	}
	defer f.Close()
	src, _, err := image.Decode(f)
	if err != nil {
		return nil
	}
	return scaleToWidth(src, dots)
}

// scaleToWidth nearest-neighbor scales src to width dots, keeping aspect
// (height capped so a tall logo can't waterfall paper).
func scaleToWidth(src image.Image, width int) image.Image {
	b := src.Bounds()
	sw, sh := b.Dx(), b.Dy()
	if sw <= 0 || sh <= 0 {
		return nil
	}
	dh := sh * width / sw
	if dh > 256 {
		dh = 256
	}
	if dh <= 0 {
		dh = 1
	}
	dst := image.NewRGBA(image.Rect(0, 0, width, dh))
	for y := 0; y < dh; y++ {
		for x := 0; x < width; x++ {
			dst.Set(x, y, src.At(b.Min.X+x*sw/width, b.Min.Y+y*sh/dh))
		}
	}
	return dst
}

// Worker drains a persistent print_jobs queue. Jobs survive reboots: on
// startup anything stuck "printing" is re-queued (power-loss = reprint).
// Failed jobs retry up to 5 attempts, then park as "failed" and the
// cashier is told. v1.17: one worker per shop (each shop's queue lives in
// its own database), a job can open the cash drawer, and a printer that
// reports no paper or an open lid stops the job at once with that reason.
type Worker struct {
	db       *database.DB
	settings *settings.Store
	// fallback is the first shop's settings: a second shop on the same
	// till that has no printer of its own prints on the till's printer.
	fallback *settings.Store
	interval time.Duration
	// OnEvent tells the app about a receipt that didn't print, or a
	// network printer that moved to a new address (set by the service).
	OnEvent func(Event)
	// LoadOrder loads a sale the same way the screens do (set by the
	// service), so the paper receipt has the discount, VAT rate and buyer
	// PIN too. nil = the worker's own reader (tests, old callers).
	LoadOrder func(orderID int64) (*models.Order, error)
	// LoadSlip builds a refund slip or a lay-by payment slip (set by the
	// service). nil = such jobs can't print.
	LoadSlip func(kind string, refID int64) (*Slip, error)

	findMu   sync.Mutex
	lastFind time.Time
}

// Event is something the cashier or owner should hear about.
type Event struct {
	Kind        string `json:"kind"` // "failed" | "moved"
	JobID       int64  `json:"jobId,omitempty"`
	OrderID     int64  `json:"orderId,omitempty"`
	OrderNumber string `json:"orderNumber,omitempty"`
	Message     string `json:"message"`
}

func NewWorker(db *database.DB, s *settings.Store) *Worker {
	return &Worker{db: db, settings: s, interval: 2 * time.Second}
}

// DB and Settings are the shop store this queue belongs to.
func (w *Worker) DB() *database.DB          { return w.db }
func (w *Worker) Settings() *settings.Store { return w.settings }

// SetFallback sets the settings a shop without its own printer borrows
// the printer from (the till's first shop).
func (w *Worker) SetFallback(s *settings.Store) {
	if s != w.settings {
		w.fallback = s
	}
}

// Target is the printer this shop prints on: its own, or the till's.
func (w *Worker) Target() Target {
	if t := Target(w.settings.Get("printer_target")); t.Enabled() {
		return t
	}
	if w.fallback != nil {
		return Target(w.fallback.Get("printer_target"))
	}
	return ""
}

// targetStore is the settings store that holds the printer in use.
func (w *Worker) targetStore() *settings.Store {
	if Target(w.settings.Get("printer_target")).Enabled() || w.fallback == nil {
		return w.settings
	}
	return w.fallback
}

// Recover resets jobs interrupted by a crash (status=printing at boot).
func (w *Worker) Recover() error {
	if _, err := w.db.Exec(`UPDATE print_jobs SET status = 'queued' WHERE status = 'printing'`); err != nil {
		return err
	}
	_, err := w.db.Exec(`UPDATE print_slips SET status = 'queued' WHERE status = 'printing'`)
	return err
}

// Enqueue creates the receipt job for a paid order when a printer is
// configured and auto-print is on. Returns the job id (0 = skipped).
func (w *Worker) Enqueue(order *models.Order) (int64, error) {
	return w.EnqueueSale(order, false)
}

// EnqueueSale is Enqueue that also opens the cash drawer when the sale
// took cash (and the shop leaves "open the drawer on cash sales" on). The
// drawer opens even with auto-print off, as long as a printer is set.
func (w *Worker) EnqueueSale(order *models.Order, cash bool) (int64, error) {
	target := w.Target()
	if !target.Enabled() {
		return 0, nil
	}
	receipt := w.settings.GetBool("auto_print_receipts", true)
	kick := cash && w.settings.GetBool("drawer_on_cash", true)
	if !receipt && !kick {
		return 0, nil
	}
	if !target.Valid() {
		return 0, fmt.Errorf("invalid printer target %q", target)
	}
	return w.insertJob(order.ID, target, receipt, kick)
}

// Reprint queues a receipt for the printer whatever the auto-print
// setting says (the cashier pressed Print or Print again).
func (w *Worker) Reprint(orderID int64) (int64, error) {
	target := w.Target()
	if !target.Enabled() {
		return 0, ErrNoPrinter
	}
	if !target.Valid() {
		return 0, errors.New(PlainError(fmt.Errorf("invalid printer target %q", target)))
	}
	return w.insertJob(orderID, target, true, false)
}

// ErrNoPrinter: no receipt printer is chosen for this till.
var ErrNoPrinter = errors.New("no receipt printer is set up on this till")

func (w *Worker) insertJob(orderID int64, target Target, receipt, kick bool) (int64, error) {
	res, err := w.db.Exec(w.db.Rebind(`INSERT INTO print_jobs (order_id, target, receipt, kick) VALUES (?, ?, ?, ?)`),
		orderID, string(target), boolInt(receipt), boolInt(kick))
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// EnqueueSlip queues a refund slip or lay-by payment slip (v1.17). It
// prints when a printer is set and the shop prints receipts by itself;
// orderID is the sale it belongs to, 0 when none.
func (w *Worker) EnqueueSlip(kind string, refID, orderID int64) (int64, error) {
	target := w.Target()
	if !target.Enabled() || !w.settings.GetBool("auto_print_receipts", true) {
		return 0, nil
	}
	return w.QueueSlip(kind, refID, orderID)
}

// QueueSlip queues a slip whatever the auto-print setting says (the
// cashier pressed Print).
func (w *Worker) QueueSlip(kind string, refID, orderID int64) (int64, error) {
	target := w.Target()
	if !target.Enabled() {
		return 0, ErrNoPrinter
	}
	if !target.Valid() {
		return 0, errors.New(PlainError(fmt.Errorf("invalid printer target %q", target)))
	}
	res, err := w.db.Exec(w.db.Rebind(`INSERT INTO print_slips (kind, ref_id, order_id, target, created_at) VALUES (?, ?, ?, ?, ?)`),
		kind, refID, orderID, string(target), time.Now().UTC().Format(time.RFC3339))
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// slipBytes renders a slip job.
func (w *Worker) slipBytes(kind string, refID int64) ([]byte, error) {
	if w.LoadSlip == nil {
		return nil, errors.New("this kind of slip can't be printed on this till")
	}
	s, err := w.LoadSlip(kind, refID)
	if err != nil {
		return nil, err
	}
	cols, dots := w.paper()
	shop := SlipShop{
		Name:     w.settings.GetString("store_name", "My Store"),
		Address:  w.settings.Get("store_address"),
		Phone:    w.settings.Get("store_phone"),
		KraPin:   w.settings.Get("kra_pin"),
		Footer:   w.settings.Get("receipt_footer"),
		Currency: w.settings.GetString("currency_symbol", "KES"),
		QRNative: w.settings.Get("printer_qr_mode") == "native",
	}
	if w.settings.GetBool("receipt_logo", true) {
		shop.Logo = loadLogo(logoDots(dots))
	}
	return RenderSlip(*s, shop, cols)
}

// logoDots is the logo's printed width: about 60% of the paper, on a
// whole byte (8 dots), so a logo doesn't take a third of the receipt.
func logoDots(paperDots int) int {
	return (paperDots * 3 / 5) / 8 * 8
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// Run polls the queue until the context is cancelled.
func (w *Worker) Run(ctx context.Context) {
	t := time.NewTicker(w.interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			w.tick(ctx)
		}
	}
}

// tick claims one queued job and prints it.
func (w *Worker) tick(ctx context.Context) {
	// Cheap read-only probe first: Begin() is an IMMEDIATE transaction —
	// it takes the same write lock a checkout commit needs. An idle till
	// used to grab that lock every 2s for nothing.
	var probe int
	if err := w.db.QueryRow(w.db.Rebind(`SELECT 1 FROM print_jobs WHERE status = 'queued' LIMIT 1`)).Scan(&probe); err != nil {
		w.tickSlips(ctx) // receipts first; then refund and lay-by slips
		return           // no queued job (or probe failed — next tick retries)
	}
	tx, err := w.db.Begin()
	if err != nil {
		return
	}
	// Claim: oldest queued job → printing (guarded update = single consumer).
	res, err := tx.Exec(`UPDATE print_jobs SET status = 'printing'
                WHERE id = (SELECT id FROM print_jobs WHERE status = 'queued' ORDER BY id LIMIT 1) AND status = 'queued'`)
	if err != nil {
		tx.Rollback()
		return
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		tx.Rollback()
		return
	}
	var jobID int64
	if err := tx.QueryRow(`SELECT id FROM print_jobs WHERE status = 'printing' ORDER BY id LIMIT 1`).Scan(&jobID); err != nil {
		tx.Rollback()
		return
	}
	if err := tx.Commit(); err != nil {
		return
	}
	w.printJob(ctx, jobID)
}

func (w *Worker) printJob(ctx context.Context, jobID int64) {
	job, order, ok := w.loadJob(jobID)
	if !ok {
		// The sale is gone (or unreadable): don't leave the job stuck.
		w.db.Exec(w.db.Rebind(`UPDATE print_jobs SET status = ?, last_error = ? WHERE id = ? AND status = 'printing'`),
			models.PrintFailed, "The sale for this receipt could not be found.", jobID)
		return
	}
	var raw []byte
	if job.kick {
		raw = append(raw, drawerBytes()...)
	}
	if job.receipt {
		receipt, err := w.receiptBytes(ctx, order)
		if err != nil {
			w.fail(job, order, err)
			return
		}
		raw = append(raw, receipt...)
	}
	target := Target(job.target)
	err := w.send(target, raw, job.receipt)
	if err != nil && w.refind(ctx, target, err) {
		target = w.Target()
		w.db.Exec(w.db.Rebind(`UPDATE print_jobs SET target = ? WHERE id = ?`), string(target), jobID)
		err = w.send(target, raw, job.receipt)
	}
	if err == nil {
		w.db.Exec(w.db.Rebind(`UPDATE print_jobs SET status = 'printed', printed_at = ?, last_error = '' WHERE id = ?`),
			time.Now().UTC().Format(time.RFC3339), jobID)
		return
	}
	w.fail(job, order, err)
}

// fail records a failed attempt: retried up to 5 times, except when a
// person has to act first (paper, lid, power), which stops it at once.
func (w *Worker) fail(job jobRow, order *models.Order, err error) {
	attempts := job.attempts + 1
	status := models.PrintQueued
	var hands *HandsOff
	if attempts >= 5 || errors.As(err, &hands) {
		status = models.PrintFailed
	}
	plain := PlainError(err)
	w.db.Exec(w.db.Rebind(`UPDATE print_jobs SET status = ?, attempts = ?, last_error = ? WHERE id = ?`),
		status, attempts, truncateErr(plain), job.id)
	log.Printf("[printer] job %d attempt %d failed: %v", job.id, attempts, err)
	if status == models.PrintFailed && w.OnEvent != nil {
		ev := Event{Kind: "failed", JobID: job.id, Message: plain}
		if order != nil {
			ev.OrderID, ev.OrderNumber = order.ID, order.Number
		}
		if !job.receipt {
			ev.Message = "The cash drawer didn't open. " + plain
		}
		w.OnEvent(ev)
	}
}

// send writes one job to the printer: check it can print (paper, lid),
// send, then look again so paper that ran out part way is caught.
func (w *Worker) send(target Target, raw []byte, checkAfter bool) error {
	unlock := lockDevice(target)
	defer unlock()
	dev, err := target.Open()
	if err != nil {
		return err
	}
	if st, ok := dev.Status(900 * time.Millisecond); ok && st.Problem() != "" {
		dev.Close()
		return &HandsOff{Msg: st.Problem()}
	}
	if _, err := dev.Write(raw); err != nil {
		dev.Close()
		return err
	}
	if checkAfter {
		if st, ok := dev.Status(1500 * time.Millisecond); ok && st.PaperOut {
			dev.Close()
			return &HandsOff{Msg: "The printer ran out of paper while printing."}
		}
	}
	return dev.Close()
}

// receiptBytes renders the order as ESC/POS.
func (w *Worker) receiptBytes(ctx context.Context, order *models.Order) ([]byte, error) {
	data := BuildReceiptData(order,
		w.settings.GetString("store_name", "My Store"),
		w.settings.Get("store_address"),
		w.settings.Get("store_phone"),
		w.settings.Get("receipt_footer"),
		w.settings.GetString("currency_symbol", "KES"))
	data.KraPin = w.settings.Get("kra_pin") // eTIMS header on paper too
	// v1.10: with eTIMS on, give KRA a few seconds to sign a just-paid
	// sale so the PAPER receipt is the tax invoice. Only while the first
	// attempt is still in flight; offline or refused prints at once.
	if w.settings.GetBool("etims_enabled", false) && order.Status == models.OrderPaid {
		for i := 0; i < 14; i++ {
			st := w.etimsStamp(order.ID)
			if st != nil && (st.Status != "pending" || st.Attempts > 0) {
				break
			}
			if st == nil && !w.paidJustNow(order) {
				break
			}
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(500 * time.Millisecond):
			}
		}
	}
	data.Etims = w.etimsStamp(order.ID)
	data.QRNative = w.settings.Get("printer_qr_mode") == "native"
	// Loyalty redemption as MONEY — the printed rows must reconcile
	// (Subtotal − Discount − Points ± VAT = TOTAL), like the branded
	// image. Points are minted whole, so cents are exact.
	if order.PointsRedeemed > 0 {
		pc := w.settings.GetInt("loyalty_point_cents", 100)
		if pc < 0 {
			pc = 100
		}
		data.PointsPts = order.PointsRedeemed
		data.PointsCents = order.PointsRedeemed * int64(pc)
	}
	// Gift-card codes minted by this sale — the printed slip is the
	// customer's copy of the value, same as the branded image.
	if rows, err := w.db.Query(w.db.Rebind(`SELECT code FROM gift_cards WHERE order_id = ? ORDER BY id`), order.ID); err == nil {
		for rows.Next() {
			var code string
			if rows.Scan(&code) == nil {
				data.GiftCards = append(data.GiftCards, code)
			}
		}
		rows.Close()
	}
	cols, dots := w.paper()
	if w.settings.GetBool("receipt_logo", true) {
		data.Logo = loadLogo(logoDots(dots))
	}
	return Render(data, cols)
}

// paper returns the columns and dot width for the paper in use.
func (w *Worker) paper() (cols, dots int) {
	if w.settings.GetInt("printer_width", 80) <= 58 {
		return 32, 384
	}
	return 48, 576
}

// drawerBytes is the ESC/POS drawer pulse (pin 0, 50 ms on, 500 ms off).
func drawerBytes() []byte {
	var buf bytes.Buffer
	e := escpos.New(&buf)
	e.KickDrawer(0, 25, 250)
	e.Print()
	return buf.Bytes()
}

// refind: a network printer that stopped answering may just have a new
// address from the router (after a power cut). When the shop allows it,
// look on the network once (at most every 5 minutes); if exactly one
// receipt printer answers, switch to it and say so.
func (w *Worker) refind(ctx context.Context, target Target, err error) bool {
	sp, perr := target.Parse()
	if perr != nil || sp.Kind != KindNetwork || !isUnreachable(err) {
		return false
	}
	store := w.targetStore()
	if !store.GetBool("printer_auto_find", true) {
		return false
	}
	w.findMu.Lock()
	defer w.findMu.Unlock()
	if time.Since(w.lastFind) < 5*time.Minute {
		return false
	}
	w.lastFind = time.Now()
	_, port, _ := net.SplitHostPort(sp.Addr)
	p, _ := strconv.Atoi(port)
	sctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	found := scanNetwork(sctx, p, 450*time.Millisecond)
	if len(found) != 1 || found[0].Target == string(target) {
		return false
	}
	if err := store.Set("printer_target", found[0].Target); err != nil {
		return false
	}
	newAddr := strings.TrimPrefix(found[0].Target, "tcp://")
	log.Printf("[printer] %s stopped answering; switched to the only printer found, %s", sp.Addr, newAddr)
	if w.OnEvent != nil {
		w.OnEvent(Event{Kind: "moved", Message: "The receipt printer got a new network address (" + newAddr + "). LedgerPOS found it and now prints there."})
	}
	return true
}

// scanNetwork is ScanNetwork, swappable in tests.
var scanNetwork = ScanNetwork

func isUnreachable(err error) bool {
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return true
	}
	var oe *net.OpError
	return errors.As(err, &oe) && oe.Op == "dial"
}

// PlainError turns a printing error into words a shop owner understands.
func PlainError(err error) string {
	if err == nil {
		return ""
	}
	var hands *HandsOff
	if errors.As(err, &hands) {
		return hands.Msg
	}
	if errors.Is(err, ErrNoPrinter) || errors.Is(err, errNoTarget) {
		return "No receipt printer is set up yet. Choose one in Settings, Printer and scale."
	}
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "unsupported printer target") || strings.Contains(msg, "invalid printer target"):
		return "The printer address isn't right. Choose the printer again in Settings, Printer and scale."
	case strings.Contains(msg, "windows has no printer named"):
		return "Windows doesn't have this printer any more. Choose it again in Settings, Printer and scale."
	case strings.Contains(msg, "access is denied") || strings.Contains(msg, "permission denied") || strings.Contains(msg, "busy"):
		return "Another program is using the printer. Close it, then try again."
	case strings.Contains(msg, "cannot find the file") || strings.Contains(msg, "no such file") || strings.Contains(msg, "no such device"):
		return "The printer isn't plugged in or switched on."
	case strings.Contains(msg, "refused"):
		return "The printer didn't accept the connection. Check that it's switched on, then try again."
	case strings.Contains(msg, "timeout") || strings.Contains(msg, "time limit") || strings.Contains(msg, "no route") || strings.Contains(msg, "unreachable") || strings.Contains(msg, "i/o timeout"):
		return "The printer didn't answer. Check it's switched on and on the same WiFi or cable as this till."
	case strings.Contains(msg, "only be used on a windows till") || strings.Contains(msg, "not supported on this computer"):
		return "This kind of printer can't be used on this computer."
	}
	return "The receipt couldn't be printed. Check the printer is on, then try again."
}

type jobRow struct {
	id       int64
	target   string
	attempts int
	receipt  bool
	kick     bool
}

func (w *Worker) loadJob(jobID int64) (jobRow, *models.Order, bool) {
	var j jobRow
	var orderID int64
	var receipt, kick int
	err := w.db.QueryRow(w.db.Rebind(`SELECT id, COALESCE(target,''), attempts, order_id, COALESCE(receipt,1), COALESCE(kick,0) FROM print_jobs WHERE id = ?`), jobID).
		Scan(&j.id, &j.target, &j.attempts, &orderID, &receipt, &kick)
	if err != nil {
		return j, nil, false
	}
	j.receipt, j.kick = receipt != 0, kick != 0
	order, err := w.order(orderID)
	if err != nil {
		return j, nil, false
	}
	return j, order, true
}

// order loads a sale through the service when it is wired in.
func (w *Worker) order(id int64) (*models.Order, error) {
	if w.LoadOrder != nil {
		return w.LoadOrder(id)
	}
	return w.loadOrder(id)
}

// loadOrder is a self-contained order loader (order + items + payments)
// using strictly sequential queries — never nested while rows are open.
func (w *Worker) loadOrder(orderID int64) (*models.Order, error) {
	var o models.Order
	var paidAt, voidedAt sql.NullString
	err := w.db.QueryRow(w.db.Rebind(`
                SELECT o.id, o.number, o.status, o.subtotal_cents, o.tax_cents, o.total_cents,
                        COALESCE(u.full_name, u.username, ''), COALESCE(o.customer_name,''), COALESCE(o.note,''),
                        COALESCE(o.discrepancy,0), o.created_at, o.paid_at, o.voided_at, COALESCE(o.void_reason,'')
                FROM orders o LEFT JOIN users u ON u.id = o.cashier_id
                WHERE o.id = ?`), orderID).
		Scan(&o.ID, &o.Number, &o.Status, &o.SubtotalCents, &o.TaxCents, &o.TotalCents,
			&o.CashierName, &o.CustomerName, &o.Note, &o.Discrepancy, &o.CreatedAt, &paidAt, &voidedAt, &o.VoidReason)
	if err != nil {
		return nil, err
	}
	o.PaidAt, o.VoidedAt = paidAt.String, voidedAt.String

	itemRows, err := w.db.Query(w.db.Rebind(`SELECT id, product_id, name, COALESCE(sku,''), qty_milli, unit_price_cents, line_total_cents,
                COALESCE(tax_type,''), COALESCE(tax_rate,0), COALESCE(tax_cents,0), COALESCE(paid_cents,0)
                FROM order_items WHERE order_id = ? ORDER BY id`), orderID)
	if err != nil {
		return nil, err
	}
	for itemRows.Next() {
		var it models.OrderItem
		if err := itemRows.Scan(&it.ID, &it.ProductID, &it.Name, &it.SKU, &it.QtyMilli, &it.UnitPriceCents, &it.LineTotalCents,
			&it.TaxType, &it.TaxRate, &it.TaxCents, &it.PaidCents); err != nil {
			itemRows.Close()
			return nil, err
		}
		o.Items = append(o.Items, it)
	}
	itemRows.Close()
	if err := itemRows.Err(); err != nil {
		return nil, err
	}

	payRows, err := w.db.Query(w.db.Rebind(`SELECT id, order_id, method, COALESCE(mode,''), amount_cents, status,
                COALESCE(phone,''), COALESCE(mpesa_receipt,''), COALESCE(result_desc,''), COALESCE(discrepancy,0),
                created_at, COALESCE(completed_at,''), COALESCE(tendered_cents,0)
                FROM payments WHERE order_id = ? ORDER BY id`), orderID)
	if err != nil {
		return nil, err
	}
	for payRows.Next() {
		var pm models.Payment
		if err := payRows.Scan(&pm.ID, &pm.OrderID, &pm.Method, &pm.Mode, &pm.AmountCents, &pm.Status,
			&pm.Phone, &pm.MpesaReceipt, &pm.ResultDesc, &pm.Discrepancy, &pm.CreatedAt, &pm.CompletedAt, &pm.TenderedCents); err != nil {
			payRows.Close()
			return nil, err
		}
		o.Payments = append(o.Payments, pm)
	}
	payRows.Close()
	if err := payRows.Err(); err != nil {
		return nil, err
	}
	return &o, nil
}

// TestPrint prints a short test receipt on the printer in use, or on
// the given target when one is passed (trying a printer before saving).
func (w *Worker) TestPrint(try ...Target) error {
	t := w.Target()
	if len(try) > 0 && try[0].Enabled() {
		t = try[0]
	}
	if !t.Enabled() {
		return ErrNoPrinter
	}
	if !t.Valid() {
		return fmt.Errorf("invalid printer target %q", t)
	}
	cols, dots := w.paper()
	items := []models.OrderItem{{ID: 1, ProductID: 0, Name: "Test item", QtyMilli: 1000, UnitPriceCents: 100, LineTotalCents: 100}}
	var logo image.Image
	if w.settings.GetBool("receipt_logo", true) {
		logo = loadLogo(logoDots(dots)) // v1.17: sized to the paper in use
	}
	data := ReceiptData{
		StoreName:   w.settings.GetString("store_name", "My Store"),
		Logo:        logo,
		Footer:      w.settings.Get("receipt_footer"),
		OrderNumber: "TEST",
		When:        time.Now().Format("02/01/2006 15:04"),
		Items:       items, SubtotalCents: 100, TaxCents: 0, TotalCents: 100,
		Currency: w.settings.GetString("currency_symbol", "KES"),
		Title:    "PRINTER TEST PAGE",
		PayLines: []PayLine{{Label: "If you can read this, printing works.", NoAmount: true}},
	}
	raw, err := Render(data, cols)
	if err != nil {
		return err
	}
	return w.send(t, raw, true)
}

// Kick opens the cash drawer on the printer in use (Settings button).
func (w *Worker) Kick() error {
	t := w.Target()
	if !t.Enabled() {
		return ErrNoPrinter
	}
	return w.send(t, drawerBytes(), false)
}

// Status is the printer line the Settings screen shows.
type Status struct {
	Target      string `json:"target"`
	Name        string `json:"name"`
	Ready       bool   `json:"ready"`
	Borrowed    bool   `json:"borrowed"` // printing on the till's first shop's printer
	LastStatus  string `json:"lastStatus"`
	LastAt      string `json:"lastAt"`
	LastError   string `json:"lastError"`
	LastOrderNo string `json:"lastOrderNumber"`
	Waiting     int    `json:"waiting"`
}

// Summary describes the printer and how the last receipt went.
func (w *Worker) Summary() Status {
	t := w.Target()
	st := Status{Target: string(t), Name: t.Describe(), Ready: t.Enabled() && t.Valid()}
	st.Borrowed = t.Enabled() && !Target(w.settings.Get("printer_target")).Enabled()
	_ = w.db.QueryRow(`SELECT (SELECT COUNT(*) FROM print_jobs WHERE status IN ('queued','printing')) + (SELECT COUNT(*) FROM print_slips WHERE status IN ('queued','printing'))`).Scan(&st.Waiting)
	if jobs := w.ListJobs(1); len(jobs) == 1 {
		j := jobs[0]
		st.LastStatus, st.LastError, st.LastOrderNo = j.Status, j.LastError, j.OrderNumber
		st.LastAt = j.PrintedAt
		if st.LastAt == "" {
			st.LastAt = j.CreatedAt
		}
	}
	return st
}

// ListJobs returns recent print jobs (admin diagnostics).
func (w *Worker) ListJobs(limit int) []models.PrintJob {
	rows, err := w.db.Query(w.db.Rebind(`
                SELECT p.id, p.order_id, COALESCE(o.number,''), p.status, COALESCE(p.target,''), p.attempts,
                        COALESCE(p.last_error,''), p.created_at, COALESCE(p.printed_at,'')
                FROM print_jobs p LEFT JOIN orders o ON o.id = p.order_id
                ORDER BY p.id DESC LIMIT ?`), limit)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []models.PrintJob
	for rows.Next() {
		var j models.PrintJob
		if err := rows.Scan(&j.ID, &j.OrderID, &j.OrderNumber, &j.Status, &j.Target, &j.Attempts, &j.LastError, &j.CreatedAt, &j.PrintedAt); err != nil {
			return out
		}
		out = append(out, j)
	}
	return out
}

func truncateErr(s string) string {
	if len(s) > 300 {
		return s[:300]
	}
	return s
}

// etimsStamp reads the KRA eTIMS stamp of a sale (v1.10); nil when none.
func (w *Worker) etimsStamp(orderID int64) *models.EtimsStamp {
	var st models.EtimsStamp
	err := w.db.QueryRow(w.db.Rebind(`SELECT status, invc_no, cur_rcpt_no, tot_rcpt_no, intrl_data, rcpt_sign,
		sdc_date_time, sdc_id, mrc_no, qr, attempts FROM etims_receipts WHERE kind = 'S' AND ref_id = ?`), orderID).
		Scan(&st.Status, &st.InvcNo, &st.CurRcptNo, &st.TotRcptNo, &st.IntrlData, &st.RcptSign,
			&st.SdcDateTime, &st.SdcID, &st.MrcNo, &st.QR, &st.Attempts)
	if err != nil {
		return nil
	}
	return &st
}

// paidJustNow: the sale was paid in the last 20s (a reprint of an old
// sale must not wait for a signature that will never come).
func (w *Worker) paidJustNow(o *models.Order) bool {
	t, err := time.Parse(time.RFC3339, o.PaidAtOrCreated())
	return err == nil && time.Since(t) < 20*time.Second
}

// RenderJob renders a queued job's paper bytes without sending them
// (tests, and checking what a receipt will look like).
func (w *Worker) RenderJob(ctx context.Context, jobID int64) ([]byte, error) {
	_, order, ok := w.loadJob(jobID)
	if !ok {
		return nil, errors.New("print job not found")
	}
	return w.receiptBytes(ctx, order)
}

// RenderSlipJob renders a queued slip's paper bytes without sending them.
func (w *Worker) RenderSlipJob(id int64) ([]byte, error) {
	var kind string
	var refID int64
	if err := w.db.QueryRow(w.db.Rebind(`SELECT kind, ref_id FROM print_slips WHERE id = ?`), id).Scan(&kind, &refID); err != nil {
		return nil, errors.New("slip not found")
	}
	return w.slipBytes(kind, refID)
}

// tickSlips prints the oldest queued refund or lay-by slip (v1.17): the
// same claim, retries and "didn't print" bar as receipts.
func (w *Worker) tickSlips(ctx context.Context) {
	var probe int
	if err := w.db.QueryRow(`SELECT 1 FROM print_slips WHERE status = 'queued' LIMIT 1`).Scan(&probe); err != nil {
		return
	}
	tx, err := w.db.Begin()
	if err != nil {
		return
	}
	res, err := tx.Exec(`UPDATE print_slips SET status = 'printing'
                WHERE id = (SELECT id FROM print_slips WHERE status = 'queued' ORDER BY id LIMIT 1) AND status = 'queued'`)
	if err != nil {
		tx.Rollback()
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		tx.Rollback()
		return
	}
	var id, refID, orderID int64
	var kind, target string
	var attempts int
	if err := tx.QueryRow(`SELECT id, kind, ref_id, order_id, target, attempts FROM print_slips WHERE status = 'printing' ORDER BY id LIMIT 1`).
		Scan(&id, &kind, &refID, &orderID, &target, &attempts); err != nil {
		tx.Rollback()
		return
	}
	if err := tx.Commit(); err != nil {
		return
	}
	raw, err := w.slipBytes(kind, refID)
	t := Target(target)
	if err == nil {
		err = w.send(t, raw, true)
		if err != nil && w.refind(ctx, t, err) {
			t = w.Target()
			w.db.Exec(w.db.Rebind(`UPDATE print_slips SET target = ? WHERE id = ?`), string(t), id)
			err = w.send(t, raw, true)
		}
	}
	if err == nil {
		w.db.Exec(w.db.Rebind(`UPDATE print_slips SET status = 'printed', printed_at = ?, last_error = '' WHERE id = ?`),
			time.Now().UTC().Format(time.RFC3339), id)
		return
	}
	attempts++
	status := models.PrintQueued
	var hands *HandsOff
	if attempts >= 5 || errors.As(err, &hands) {
		status = models.PrintFailed
	}
	plain := PlainError(err)
	w.db.Exec(w.db.Rebind(`UPDATE print_slips SET status = ?, attempts = ?, last_error = ? WHERE id = ?`),
		status, attempts, truncateErr(plain), id)
	log.Printf("[printer] slip %d attempt %d failed: %v", id, attempts, err)
	if status == models.PrintFailed && w.OnEvent != nil {
		what := "The refund slip didn't print. "
		if kind == KindLayby {
			what = "The lay-by payment slip didn't print. "
		}
		w.OnEvent(Event{Kind: "failed", OrderID: orderID, Message: what + plain})
	}
}
