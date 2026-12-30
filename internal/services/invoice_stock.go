package services

// invoice_stock.go — v1.19: add stock from a photo of a supplier's invoice.
//
// Two separate steps, on purpose:
//
//	ReadInvoicePhotos  photo -> what the paper says. Changes NOTHING on the
//	                   till: the answer only fills the review screen.
//	AddInvoiceStock    what the owner confirmed -> supplier, new products and
//	                   a purchase order, received straight away, so the stock
//	                   ledger, average cost, lots, sharing and KRA stock
//	                   reports all work exactly as for a typed order.
//
// The reading itself happens in the cloud function `invoice-read` (the key
// for the reading service never reaches a till). Whatever comes back is
// treated as untrusted text: it is cut to size, stripped of control
// characters and range-checked here, and only ever shown for confirmation.

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode"

	"posapp/internal/auth"
	"posapp/internal/models"
)

// Limits the cloud function enforces too (checked here first, so a bad
// photo gets a plain answer without a round trip).
const (
	MaxInvoicePages     = 4
	MaxInvoicePageBytes = 2 << 20
	maxInvoicePack      = 10000
)

// InvoicePage is one photo.
type InvoicePage struct {
	Type string // image/jpeg, image/png or image/webp
	Data []byte
}

// InvoiceLine is one goods line as printed on the paper.
type InvoiceLine struct {
	Description string `json:"description"`
	Barcode     string `json:"barcode"`
	QtyMilli    int64  `json:"qtyMilli"`
	PackSize    int64  `json:"packSize"` // pieces in each carton/bale when the paper says so, else 1
	CostCents   int64  `json:"costCents"`
	TotalCents  int64  `json:"totalCents"`
	VatPercent  int64  `json:"vatPercent"` // -1 = the paper doesn't say
	Unsure      bool   `json:"unsure"`     // hard to read, or the numbers don't agree
}

// InvoiceReading is what the paper says. Nothing here is saved.
type InvoiceReading struct {
	SupplierName  string        `json:"supplierName"`
	SupplierPhone string        `json:"supplierPhone"`
	InvoiceNo     string        `json:"invoiceNo"`
	InvoiceDate   string        `json:"invoiceDate"` // YYYY-MM-DD or ""
	SubtotalCents int64         `json:"subtotalCents"`
	VatCents      int64         `json:"vatCents"`
	TotalCents    int64         `json:"totalCents"`
	VatMode       string        `json:"vatMode"` // none | included | added
	Lines         []InvoiceLine `json:"lines"`
}

// InvoiceReadError is a photo that could not be read, said plainly. The
// owner can always type the lines in instead.
type InvoiceReadError struct{ Msg string }

func (e *InvoiceReadError) Error() string { return e.Msg }

var (
	ErrInvoiceNotLinked = &InvoiceReadError{"Reading photos needs this shop connected to LedgerPOS online. Connect it in Settings → Team, or type the items in."}
	ErrInvoiceNoLines   = &InvoiceReadError{"No items could be read from this photo. Take it again in good light with the whole page in view, or type the items in."}
)

// InvoiceReadReady says whether this till may use the ONLINE reader. That one
// is an extra: every till reads photos by itself, for free
// (frontend/src/lib/invoiceReader.ts). The online one is used only where
// whoever runs the online service has added a paid key.
func (s *Service) InvoiceReadReady() bool {
	c, ok := s.syncConfig()
	return ok && c.mode == "rpc" && s.settings.GetBool("sync_approved", false)
}

// onlineReader remembers, per online service, whether its reader is on.
var onlineReader = struct {
	sync.Mutex
	at map[string]time.Time
	on map[string]bool
}{at: map[string]time.Time{}, on: map[string]bool{}}

// OnlineInvoiceReader asks the online service whether its reader is switched
// on. Anything but a plain yes means no, and the till reads the photo itself.
func (s *Service) OnlineInvoiceReader(ctx context.Context) bool {
	if !s.InvoiceReadReady() {
		return false
	}
	c, _ := s.syncConfig()
	if guardProduction(c.base) != nil {
		return false
	}
	onlineReader.Lock()
	on, fresh := onlineReader.on[c.base], time.Since(onlineReader.at[c.base]) < 15*time.Minute
	onlineReader.Unlock()
	if fresh {
		return on
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", c.base+"/functions/v1/invoice-read", nil)
	if err != nil {
		return false
	}
	req.Header.Set("apikey", c.key)
	req.Header.Set("Authorization", "Bearer "+c.key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false // no internet: ask again next time
	}
	defer resp.Body.Close()
	var out struct {
		On bool `json:"on"`
	}
	if resp.StatusCode == 200 {
		json.NewDecoder(io.LimitReader(resp.Body, 1<<10)).Decode(&out)
	}
	onlineReader.Lock()
	onlineReader.at[c.base], onlineReader.on[c.base] = time.Now(), out.On
	onlineReader.Unlock()
	return out.On
}

// invoiceReadCall posts the photos to the cloud function (tests replace it).
var invoiceReadCall = func(ctx context.Context, s *Service, pages []InvoicePage) ([]byte, int, error) {
	c, ok := s.syncConfig()
	if !ok || c.mode != "rpc" {
		return nil, 0, ErrInvoiceNotLinked
	}
	if err := guardProduction(c.base); err != nil {
		return nil, 0, err
	}
	imgs := make([]map[string]string, 0, len(pages))
	for _, p := range pages {
		imgs = append(imgs, map[string]string{"media_type": p.Type, "data": base64.StdEncoding.EncodeToString(p.Data)})
	}
	raw, err := json.Marshal(map[string]any{"p_device_id": c.device, "p_secret_hash": c.secretHash, "pages": imgs})
	if err != nil {
		return nil, 0, err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", c.base+"/functions/v1/invoice-read", bytes.NewReader(raw))
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("apikey", c.key)
	req.Header.Set("Authorization", "Bearer "+c.key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 140 * time.Second}).Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return b, resp.StatusCode, err
}

// wire shape of the cloud function's answer
type invoiceWire struct {
	OK      bool   `json:"ok"`
	Error   string `json:"error"`
	Invoice struct {
		SupplierName  string   `json:"supplier_name"`
		SupplierPhone string   `json:"supplier_phone"`
		InvoiceNo     string   `json:"invoice_no"`
		InvoiceDate   string   `json:"invoice_date"`
		Subtotal      *float64 `json:"subtotal"`
		Vat           *float64 `json:"vat"`
		Total         *float64 `json:"total"`
		VatMode       string   `json:"vat_mode"`
		Lines         []struct {
			Description string   `json:"description"`
			Barcode     string   `json:"barcode"`
			Qty         *float64 `json:"qty"`
			PackSize    *float64 `json:"pack_size"`
			UnitPrice   *float64 `json:"unit_price"`
			LineTotal   *float64 `json:"line_total"`
			VatPercent  *float64 `json:"vat_percent"`
			Unsure      bool     `json:"unsure"`
		} `json:"lines"`
	} `json:"invoice"`
}

// ReadInvoicePhotos asks the cloud to read the photos. Read-only on the till.
func (s *Service) ReadInvoicePhotos(ctx context.Context, pages []InvoicePage, p *auth.Principal) (*InvoiceReading, error) {
	if len(pages) == 0 {
		return nil, fmt.Errorf("%w: add a photo of the invoice first", ErrInvalidInput)
	}
	if len(pages) > MaxInvoicePages {
		return nil, fmt.Errorf("%w: up to %d photos at a time", ErrInvalidInput, MaxInvoicePages)
	}
	for _, pg := range pages {
		if len(pg.Data) == 0 || len(pg.Data) > MaxInvoicePageBytes {
			return nil, fmt.Errorf("%w: that photo is too big (over 2 MB)", ErrInvalidInput)
		}
	}
	if !s.InvoiceReadReady() {
		return nil, ErrInvoiceNotLinked
	}
	raw, status, err := invoiceReadCall(ctx, s, pages)
	if err != nil {
		var known *InvoiceReadError
		if errors.As(err, &known) {
			return nil, err
		}
		return nil, &InvoiceReadError{"The photo could not be sent. Check the internet and try again, or type the items in."}
	}
	var w invoiceWire
	if err := json.Unmarshal(raw, &w); err != nil || status != 200 || !w.OK {
		msg := cleanText(w.Error, 300)
		if msg == "" || status == 404 {
			msg = "Photos can't be read just now. Try again in a few minutes, or type the items in."
		}
		return nil, &InvoiceReadError{msg}
	}
	out := cleanReading(&w)
	if len(out.Lines) == 0 {
		return nil, ErrInvoiceNoLines
	}
	s.Audit(p.ID, p.Username, "INVOICE_PHOTO_READ", "invoice", out.InvoiceNo,
		fmt.Sprintf("%d page(s), %d line(s)", len(pages), len(out.Lines)))
	return out, nil
}

// cleanText keeps one line of printable text, at most n characters.
func cleanText(v string, n int) string {
	v = strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return ' '
		}
		if !unicode.IsPrint(r) {
			return -1
		}
		return r
	}, v)
	r := []rune(strings.Join(strings.Fields(v), " "))
	if len(r) > n {
		r = r[:n]
	}
	return strings.TrimSpace(string(r))
}

// scaled turns a printed number into an integer (cents or milli). ok=false
// for a missing, negative or absurd value.
func scaled(v *float64, by float64, max int64) (int64, bool) {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) || *v < 0 {
		return 0, false
	}
	f := math.Round(*v * by)
	if f > float64(max) {
		return 0, false
	}
	return int64(f), true
}

func cleanReading(w *invoiceWire) *InvoiceReading {
	in := &w.Invoice
	out := &InvoiceReading{
		SupplierName:  cleanText(in.SupplierName, 120),
		SupplierPhone: cleanText(in.SupplierPhone, 40),
		InvoiceNo:     cleanText(in.InvoiceNo, 60),
		VatMode:       "none",
		Lines:         []InvoiceLine{},
	}
	if d := strings.TrimSpace(in.InvoiceDate); d != "" && validExpiryDate(d) {
		out.InvoiceDate = d
	}
	if in.VatMode == "included" || in.VatMode == "added" {
		out.VatMode = in.VatMode
	}
	out.SubtotalCents, _ = scaled(in.Subtotal, 100, models.MaxPriceCents)
	out.VatCents, _ = scaled(in.Vat, 100, models.MaxPriceCents)
	out.TotalCents, _ = scaled(in.Total, 100, models.MaxPriceCents)
	for _, l := range in.Lines {
		if len(out.Lines) >= models.MaxOrderLines {
			break
		}
		x := InvoiceLine{Description: cleanText(l.Description, models.MaxNameLen), PackSize: 1, VatPercent: -1, Unsure: l.Unsure}
		if x.Description == "" {
			continue
		}
		if code := strings.ReplaceAll(cleanText(l.Barcode, models.MaxCodeLen), " ", ""); validEAN(code) {
			x.Barcode = code
		}
		if v, ok := scaled(l.PackSize, 1, maxInvoicePack); ok && v > 1 {
			x.PackSize = v
		}
		if v, ok := scaled(l.VatPercent, 1, 100); ok {
			x.VatPercent = v
		}
		qty, qtyOK := scaled(l.Qty, 1000, models.MaxOrderQtyMilli)
		unit, unitOK := scaled(l.UnitPrice, 100, models.MaxPriceCents)
		total, totalOK := scaled(l.LineTotal, 100, models.MaxPriceCents)
		qtyOK = qtyOK && qty > 0
		switch {
		case qtyOK && unitOK && totalOK:
			// A cent or so of rounding on the paper is normal; more means a
			// misread figure or a discount, so the owner looks at it.
			if diff := productMilli(unit, qty) - total; diff > 100 || diff < -100 {
				x.Unsure = true
			}
		case qtyOK && totalOK:
			unit = divRound(total*models.MilliPerUnit, qty)
		case qtyOK && unitOK:
			total = productMilli(unit, qty)
		default:
			x.Unsure = true
		}
		if !qtyOK {
			qty = 0
		}
		x.QtyMilli, x.CostCents, x.TotalCents = qty, unit, total
		out.Lines = append(out.Lines, x)
	}
	return out
}

// validEAN: an 8, 12, 13 or 14 digit barcode whose check digit is right (a
// misread digit must never become a product's barcode).
func validEAN(code string) bool {
	switch len(code) {
	case 8, 12, 13, 14:
	default:
		return false
	}
	sum := 0
	for i := 0; i < len(code); i++ {
		d := int(code[len(code)-1-i] - '0')
		if d < 0 || d > 9 {
			return false
		}
		if i%2 == 1 {
			d *= 3
		}
		sum += d
	}
	return sum%10 == 0
}

func divRound(a, b int64) int64 {
	if b <= 0 {
		return 0
	}
	return (a + b/2) / b
}

// productMilli is price × quantity, kept in range (both are already capped,
// but their product can still pass int64).
func productMilli(cents, milli int64) int64 {
	if cents > 0 && milli > math.MaxInt64/cents-1 {
		return models.MaxPriceCents
	}
	return milliLineTotal(cents, milli)
}

// ---- saving what the owner confirmed ---------------------------------------

// InvoiceNewProduct is a line the shop doesn't sell yet.
type InvoiceNewProduct struct {
	Name       string `json:"name"`
	Barcode    string `json:"barcode"`
	PriceCents int64  `json:"priceCents"`
	CategoryID int64  `json:"categoryId"`
	Unit       string `json:"unit"`
}

// InvoiceStockLine is one confirmed line. QtyMilli counts what the invoice
// counts (pieces, or cartons of PackSize pieces); TotalCents is what those
// goods cost altogether.
type InvoiceStockLine struct {
	InvoiceName string             `json:"invoiceName"` // the supplier's wording, remembered for next time
	ProductID   int64              `json:"productId"`
	New         *InvoiceNewProduct `json:"newProduct"`
	QtyMilli    int64              `json:"qtyMilli"`
	PackSize    int64              `json:"packSize"`
	TotalCents  int64              `json:"totalCents"`
	ExpiryDate  string             `json:"expiryDate"`
	BatchNo     string             `json:"batchNo"`
}

// InvoiceStockInput is everything the owner confirmed on the review screen.
type InvoiceStockInput struct {
	ClientUUID     string             `json:"clientUuid"`
	SupplierID     int64              `json:"supplierId"`
	SupplierName   string             `json:"supplierName"` // used when SupplierID is 0
	SupplierPhone  string             `json:"supplierPhone"`
	InvoiceNo      string             `json:"invoiceNo"`
	InvoiceDate    string             `json:"invoiceDate"`
	AllowDuplicate bool               `json:"allowDuplicate"`
	Lines          []InvoiceStockLine `json:"lines"`
}

// DuplicateInvoiceError: this supplier's invoice looks already added.
type DuplicateInvoiceError struct {
	Number    string // our purchase order number
	InvoiceNo string
	AddedAt   string
}

func (e *DuplicateInvoiceError) Error() string {
	return "this invoice looks already added, as order " + e.Number
}

// ItemNameKey is how a supplier's wording is remembered (the review screen
// uses the same rule: lib/invoice.ts itemNameKey).
func ItemNameKey(v string) string { return strings.ToLower(cleanText(v, models.MaxNameLen)) }

// SupplierItemName links a supplier's wording to one of the shop's products.
type SupplierItemName struct {
	Name      string `json:"name"`
	ProductID int64  `json:"productId"`
	PackSize  int64  `json:"packSize"`
}

// SupplierItemNames lists what past invoices from a supplier taught the till.
func (s *Service) SupplierItemNames(supplierID int64) ([]SupplierItemName, error) {
	rows, err := s.db.Query(s.db.Rebind(`SELECT n.name_key, n.product_id, n.pack_size FROM supplier_item_names n
		JOIN products p ON p.id = n.product_id AND COALESCE(p.is_active,1) = 1
		WHERE n.supplier_id = ? ORDER BY n.updated_at DESC LIMIT 5000`), supplierID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SupplierItemName{}
	for rows.Next() {
		var n SupplierItemName
		if err := rows.Scan(&n.Name, &n.ProductID, &n.PackSize); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// AddInvoiceStock saves a confirmed invoice and puts its goods in stock.
//
// The supplier, the new products and the purchase order are written in one
// transaction (all or nothing); ReceivePO then posts the stock in its own
// transaction. If the till stops between the two, the order simply waits as
// PENDING, and saving again with the same ClientUUID finishes it instead of
// adding anything twice.
func (s *Service) AddInvoiceStock(in InvoiceStockInput, p *auth.Principal) (*models.PurchaseOrder, error) {
	in.ClientUUID = strings.TrimSpace(in.ClientUUID)
	if in.ClientUUID == "" || len(in.ClientUUID) > 64 {
		return nil, fmt.Errorf("%w: missing clientUuid", ErrInvalidInput)
	}
	if po, err := s.finishInvoiceOrder(in.ClientUUID, p); po != nil || err != nil {
		return po, err
	}
	if len(in.Lines) == 0 {
		return nil, fmt.Errorf("%w: there are no items to add", ErrInvalidInput)
	}
	if len(in.Lines) > models.MaxOrderLines {
		return nil, fmt.Errorf("too many lines (max %d)", models.MaxOrderLines)
	}
	in.InvoiceNo = cleanText(in.InvoiceNo, 60)
	in.SupplierName = cleanText(in.SupplierName, 120)
	if in.SupplierID <= 0 && in.SupplierName == "" {
		return nil, fmt.Errorf("%w: choose the supplier first", ErrInvalidInput)
	}
	if !validExpiryDate(in.InvoiceDate) {
		return nil, fmt.Errorf("%w: the invoice date is not a real date", ErrInvalidInput)
	}
	var subtotal int64
	for i := range in.Lines {
		if err := checkInvoiceLine(i, &in.Lines[i], p); err != nil {
			return nil, err
		}
		subtotal += in.Lines[i].TotalCents
	}
	if in.SupplierID <= 0 {
		// "New supplier" typed for one the shop already has: use that one,
		// so its past invoices still count for the same-invoice check.
		in.SupplierID = s.supplierNamed(in.SupplierName)
	}
	if in.SupplierID > 0 && !in.AllowDuplicate {
		if dup := s.findDuplicateInvoice(in.SupplierID, in.InvoiceNo, subtotal); dup != nil {
			return nil, dup
		}
	}

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := nowStamp()

	newSupplier := false
	if in.SupplierID > 0 {
		var active int
		if err := tx.QueryRow(s.db.Rebind(`SELECT is_active FROM suppliers WHERE id = ?`), in.SupplierID).Scan(&active); err != nil {
			return nil, fmt.Errorf("supplier: %w", ErrNotFound)
		}
		if active != 1 {
			return nil, fmt.Errorf("supplier is inactive")
		}
	} else {
		res, err := tx.Exec(s.db.Rebind(`INSERT INTO suppliers (name, phone, email, address, notes, created_at, updated_at)
			VALUES (?, ?, '', '', '', ?, ?)`), in.SupplierName, cleanText(in.SupplierPhone, 40), now, now)
		if err != nil {
			return nil, err
		}
		in.SupplierID, _ = res.LastInsertId()
		newSupplier = true
	}

	var newProducts []int64
	uncategorised, madeCategory := int64(0), false
	for i := range in.Lines {
		l := &in.Lines[i]
		if l.New == nil {
			continue
		}
		cat := l.New.CategoryID
		if cat <= 0 {
			if uncategorised == 0 {
				if uncategorised, madeCategory, err = s.uncategorisedTx(tx); err != nil {
					return nil, err
				}
			}
			cat = uncategorised
		}
		if l.ProductID, err = s.insertInvoiceProductTx(tx, l, cat, now); err != nil {
			return nil, err
		}
		newProducts = append(newProducts, l.ProductID)
	}

	number, err := s.nextDocNumber(tx, "PO", 0)
	if err != nil {
		return nil, err
	}
	note := "From an invoice photo"
	if in.InvoiceNo != "" {
		note = "Invoice " + in.InvoiceNo
	}
	if in.InvoiceDate != "" {
		note += ", " + in.InvoiceDate
	}
	res, err := tx.Exec(s.db.Rebind(`INSERT INTO purchase_orders
		(number, supplier_id, status, subtotal_cents, note, created_by, created_at, client_uuid, invoice_no)
		VALUES (?, ?, 'PENDING', ?, ?, ?, ?, ?, ?)`),
		number, in.SupplierID, subtotal, note, p.ID, now, in.ClientUUID, in.InvoiceNo)
	if err != nil {
		// The same save arriving twice at once: the other one made the order.
		tx.Rollback()
		if po, ferr := s.finishInvoiceOrder(in.ClientUUID, p); po != nil {
			return po, ferr
		}
		return nil, err
	}
	poID, _ := res.LastInsertId()
	for i, l := range in.Lines {
		if err := s.insertInvoiceLineTx(tx, poID, i, l); err != nil {
			return nil, err
		}
		if err := s.rememberItemNameTx(tx, in.SupplierID, l, now); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}

	// Sharing and the audit trail, exactly as the one-at-a-time forms do.
	if newSupplier {
		s.Audit(p.ID, p.Username, "SUPPLIER_CREATED", "supplier", fmt.Sprint(in.SupplierID), in.SupplierName)
	}
	if madeCategory {
		s.EmitCategory("Uncategorised", "uncategorised", false)
	}
	for _, id := range newProducts {
		s.Audit(p.ID, p.Username, "PRODUCT_CREATED", "product", fmt.Sprint(id), "from invoice photo, order "+number)
		s.EmitProduct(id, true)
	}
	s.Audit(p.ID, p.Username, "PO_CREATED", "purchase_order", number,
		fmt.Sprintf("from invoice photo, invoice %q, total %d", in.InvoiceNo, subtotal))
	return s.ReceivePO(poID, p)
}

// checkInvoiceLine validates one confirmed line before anything is written.
func checkInvoiceLine(i int, l *InvoiceStockLine, p *auth.Principal) error {
	bad := func(msg string) error { return fmt.Errorf("%w: item %d on the list, %s", ErrInvalidInput, i+1, msg) }
	if l.PackSize <= 0 {
		l.PackSize = 1
	}
	switch {
	case l.QtyMilli <= 0:
		return bad("type how many came")
	case l.PackSize > maxInvoicePack || l.QtyMilli > models.MaxOrderQtyMilli/l.PackSize:
		return bad("that quantity is too big")
	case l.TotalCents < 0 || l.TotalCents > models.MaxPriceCents:
		return bad("that price is not right")
	case !validExpiryDate(l.ExpiryDate):
		return bad("the expiry date is not a real date")
	case (l.ProductID > 0) == (l.New != nil):
		return bad("choose which product this is")
	}
	if l.New == nil {
		return nil
	}
	if !p.Can("products.manage") {
		return ErrCantAddProducts
	}
	l.New.Name = cleanText(l.New.Name, models.MaxNameLen)
	l.New.Barcode = strings.TrimSpace(l.New.Barcode)
	if l.New.Unit == "" || !models.ValidUnit(l.New.Unit) {
		l.New.Unit = "pc"
	}
	if l.New.PriceCents <= 0 {
		return bad("type a selling price for " + l.New.Name)
	}
	if err := models.CheckProductInput(l.New.Name, "", l.New.Barcode, l.New.PriceCents, 0, 0); err != nil {
		return bad(err.Error())
	}
	return nil
}

// ErrCantAddProducts: the user may receive stock but not make new products.
var ErrCantAddProducts = errors.New("your role can't add new products. Choose a product the shop already has, or ask the owner")

// finishInvoiceOrder answers a repeated save: the order made the first time,
// received now if that step never happened. nil, nil when it is a new save.
func (s *Service) finishInvoiceOrder(clientUUID string, p *auth.Principal) (*models.PurchaseOrder, error) {
	var id int64
	var status string
	err := s.db.QueryRow(s.db.Rebind(`SELECT id, status FROM purchase_orders WHERE client_uuid = ?`), clientUUID).Scan(&id, &status)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if status == models.POPending {
		po, err := s.ReceivePO(id, p)
		if !errors.Is(err, ErrInvalidState) {
			return po, err
		}
	}
	return s.GetPO(id)
}

// supplierNamed is the active supplier with this name (any case), or 0.
func (s *Service) supplierNamed(name string) (id int64) {
	s.db.QueryRow(s.db.Rebind(`SELECT id FROM suppliers WHERE is_active = 1 AND LOWER(name) = ? ORDER BY id LIMIT 1`),
		strings.ToLower(name)).Scan(&id)
	return id
}

// findDuplicateInvoice: the same invoice number from this supplier or, for a
// paper with no number, the same total from them in the last 3 days.
func (s *Service) findDuplicateInvoice(supplierID int64, invoiceNo string, subtotal int64) *DuplicateInvoiceError {
	d := &DuplicateInvoiceError{}
	q := `SELECT number, invoice_no, created_at FROM purchase_orders
		WHERE supplier_id = ? AND status <> 'CANCELLED' AND client_uuid <> '' AND `
	var err error
	if invoiceNo != "" {
		err = s.db.QueryRow(s.db.Rebind(q+`LOWER(invoice_no) = LOWER(?) ORDER BY id DESC LIMIT 1`), supplierID, invoiceNo).
			Scan(&d.Number, &d.InvoiceNo, &d.AddedAt)
	} else {
		since := time.Now().UTC().AddDate(0, 0, -3).Format(nowStampLayout)
		err = s.db.QueryRow(s.db.Rebind(q+`invoice_no = '' AND subtotal_cents = ? AND created_at >= ? ORDER BY id DESC LIMIT 1`),
			supplierID, subtotal, since).Scan(&d.Number, &d.InvoiceNo, &d.AddedAt)
	}
	if err != nil {
		return nil
	}
	return d
}

func (s *Service) uncategorisedTx(tx *sql.Tx) (int64, bool, error) {
	var id int64
	err := tx.QueryRow(`SELECT id FROM categories WHERE slug = 'uncategorised'`).Scan(&id)
	if err == nil {
		return id, false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return 0, false, err
	}
	res, err := tx.Exec(`INSERT INTO categories (name, slug, sort_order)
		VALUES ('Uncategorised', 'uncategorised', (SELECT COALESCE(MAX(sort_order),0)+1 FROM categories))`)
	if err != nil {
		return 0, false, err
	}
	id, _ = res.LastInsertId()
	return id, true, nil
}

// insertInvoiceProductTx makes a new product with NO stock and no cost yet:
// receiving the order adds both, so the stock ledger shows where they came
// from.
func (s *Service) insertInvoiceProductTx(tx *sql.Tx, l *InvoiceStockLine, categoryID int64, now string) (int64, error) {
	n := l.New
	if n.Barcode != "" {
		var other string
		err := tx.QueryRow(s.db.Rebind(`SELECT name FROM products WHERE barcode = ? AND COALESCE(is_active,1) = 1 LIMIT 1`), n.Barcode).Scan(&other)
		if err == nil {
			return 0, fmt.Errorf("%w: %s already has the barcode %s. Choose that product for this line, or clear the barcode", ErrInvalidInput, other, n.Barcode)
		}
	}
	var catOK int
	if err := tx.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM categories WHERE id = ?`), categoryID).Scan(&catOK); err != nil || catOK == 0 {
		return 0, fmt.Errorf("%w: that category no longer exists", ErrInvalidInput)
	}
	fraction := 0
	if models.UnitFractionDefault(n.Unit) {
		fraction = 1
	}
	res, err := tx.Exec(s.db.Rebind(`INSERT INTO products
		(sku, barcode, name, category_id, price_cents, cost_cents, stock_qty_milli, stock_qty, track_stock, is_active, unit, allow_fraction, updated_at)
		VALUES (?, ?, ?, ?, ?, 0, 0, 0, 1, 1, ?, ?, ?)`),
		AutoSKU(), n.Barcode, n.Name, categoryID, n.PriceCents, n.Unit, fraction, now)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func (s *Service) insertInvoiceLineTx(tx *sql.Tx, poID int64, i int, l InvoiceStockLine) error {
	var name, sku string
	var active, fraction int
	if err := tx.QueryRow(s.db.Rebind(`SELECT name, COALESCE(sku,''), COALESCE(is_active,1), COALESCE(allow_fraction,0) FROM products WHERE id = ?`),
		l.ProductID).Scan(&name, &sku, &active, &fraction); err != nil {
		return fmt.Errorf("line %d: product: %w", i+1, ErrNotFound)
	}
	if active != 1 {
		return fmt.Errorf("%w: %s is archived. Restore it in Inventory, or choose another product", ErrInvalidInput, name)
	}
	base := l.QtyMilli * l.PackSize
	if fraction == 0 && base%models.MilliPerUnit != 0 {
		return fmt.Errorf("%w: %s is counted in whole units, so the quantity can't have a decimal", ErrInvalidInput, name)
	}
	unitName, unitFactor := "", int64(0)
	if l.PackSize > 1 {
		unitName, unitFactor = "Pack", l.PackSize*models.MilliPerUnit
	}
	_, err := tx.Exec(s.db.Rebind(`INSERT INTO purchase_order_items
		(po_id, product_id, name, sku, qty_milli, qty, cost_cents, line_total_cents, expiry_date, batch_no, unit_name, unit_factor_milli)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
		poID, l.ProductID, name, sku, base, base/models.MilliPerUnit, divRound(l.TotalCents*models.MilliPerUnit, base), l.TotalCents,
		l.ExpiryDate, truncStr(strings.TrimSpace(l.BatchNo), 80), unitName, unitFactor)
	return err
}

func (s *Service) rememberItemNameTx(tx *sql.Tx, supplierID int64, l InvoiceStockLine, now string) error {
	key := ItemNameKey(l.InvoiceName)
	if key == "" {
		return nil
	}
	_, err := tx.Exec(s.db.Rebind(`INSERT INTO supplier_item_names (supplier_id, name_key, product_id, pack_size, updated_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (supplier_id, name_key) DO UPDATE SET product_id = excluded.product_id, pack_size = excluded.pack_size, updated_at = excluded.updated_at`),
		supplierID, key, l.ProductID, l.PackSize, now)
	return err
}
