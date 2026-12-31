package handlers

import (
	"database/sql"
	"fmt"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"posapp/internal/auth"
	"posapp/internal/database"
	"posapp/internal/models"
	"posapp/internal/services"
)

// csvHeader is the canonical import/export column order.
var csvHeader = []string{"sku", "barcode", "name", "category", "price", "cost", "stock", "track_stock", "active"}

// csvVariantHeader (v1.19) are optional columns after the canonical ones:
// rows with the same product_group are one product in several sizes and
// colours. A file without them imports exactly as before.
var csvVariantHeader = []string{"product_group", "size", "colour"}

// ProductsExport streams the catalog as CSV (products.manage).
func (h *H) ProductsExport(c *gin.Context) {
	rows, err := h.db(c).Query(h.db(c).Rebind(`
                SELECT COALESCE(p.sku,''), COALESCE(p.barcode,''), p.name, COALESCE(c.name,''),
                        p.price_cents, p.cost_cents, p.stock_qty_milli, COALESCE(p.track_stock,1), COALESCE(p.is_active,1),
                        COALESCE(p.variant_name,''), COALESCE(p.variant_size,''), COALESCE(p.variant_colour,'')
                FROM products p LEFT JOIN categories c ON c.id = p.category_id
                ORDER BY p.id`))
	if err != nil {
		h.fail(c, 500, err.Error())
		return
	}
	defer rows.Close()
	var b strings.Builder
	b.WriteString(strings.Join(append(append([]string{}, csvHeader...), csvVariantHeader...), ",") + "\n")
	for rows.Next() {
		var sku, barcode, name, cat, group, size, colour string
		var price, cost, stock int64
		var track, active int
		if err := rows.Scan(&sku, &barcode, &name, &cat, &price, &cost, &stock, &track, &active, &group, &size, &colour); err != nil {
			break
		}
		b.WriteString(fmt.Sprintf("%s,%s,%s,%s,%.2f,%.2f,%s,%s,%s,%s,%s,%s\n",
			csv(sku), csv(barcode), csv(name), csv(cat), float64(price)/100, float64(cost)/100,
			formatQtyMilli(stock), boolCSV(track == 1), boolCSV(active == 1),
			csv(group), csv(size), csv(colour)))
	}
	c.Header("Content-Type", "text/csv; charset=utf-8")
	c.Header("Content-Disposition", `attachment; filename="products.csv"`)
	c.String(http.StatusOK, b.String())
}

// csv quotes a field when needed and neutralizes spreadsheet formula
// injection: cells starting with = + - @ get a leading single quote so
// Excel/LibreOffice open them as text, never as formulas.
func csv(s string) string {
	if s != "" && strings.ContainsRune("=+-@", rune(s[0])) {
		s = "'" + s
	}
	if strings.ContainsAny(s, ",\"\n") {
		return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
	}
	return s
}

func boolCSV(b bool) string {
	if b {
		return "true"
	}
	return "false"
}

// ProductsTemplate streams a one-row sample for importers (products.manage).
func (h *H) ProductsTemplate(c *gin.Context) {
	c.Header("Content-Type", "text/csv; charset=utf-8")
	c.Header("Content-Disposition", `attachment; filename="products-template.csv"`)
	c.String(http.StatusOK, strings.Join(csvHeader, ",")+"\nTS-101,4001234500103,Sample T-Shirt,T-Shirts,550.00,320.00,40,true,true\n")
}

// ProductsImport upserts by SKU inside ONE transaction (all-or-nothing —
// pattern taken from OSPOS's importer, minus its flaws). Columns:
// sku,barcode,name,category,price,cost,stock,track_stock,active
// and, optional since v1.19: product_group,size,colour
func (h *H) ProductsImport(c *gin.Context) {
	p := h.principal(c)
	file, _, err := c.Request.FormFile("file")
	if err != nil {
		h.fail(c, 400, "CSV file required (multipart field 'file')")
		return
	}
	defer file.Close()
	records, err := readCSV(file, 2000)
	if err != nil {
		h.fail(c, 400, err.Error())
		return
	}
	if len(records) == 0 {
		h.fail(c, 400, "empty CSV")
		return
	}
	// Validate the header.
	header := records[0]
	col := map[string]int{}
	for i, name := range header {
		col[strings.ToLower(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(name), "\ufeff")))] = i
	}
	for _, want := range csvHeader {
		if _, ok := col[want]; !ok {
			h.fail(c, 400, "missing column "+want+" (use the template endpoint)")
			return
		}
	}

	type row struct {
		sku, barcode, name, category string
		group, size, colour          string
		price, cost                  int64
		stockMilli                   int64
		track, active                int
	}
	var rows []row
	for i, r := range records[1:] {
		get := func(key string) string {
			idx, ok := col[key]
			if ok && idx < len(r) {
				return strings.TrimSpace(r[idx])
			}
			return ""
		}
		name := get("name")
		if name == "" {
			name = get("product_group") // the size and colour finish it below
		}
		if name == "" {
			h.fail(c, 400, fmt.Sprintf("row %d: name is required", i+2))
			return
		}
		price, err := parseMoneyToCents(get("price"))
		if err != nil {
			h.fail(c, 400, fmt.Sprintf("row %d: bad price %q", i+2, get("price")))
			return
		}
		cost, err := parseMoneyToCents(get("cost"))
		if err != nil {
			h.fail(c, 400, fmt.Sprintf("row %d: bad cost %q", i+2, get("cost")))
			return
		}
		// CSV stock is whole units (the human format); convert to milli.
		units := int64(0)
		fmt.Sscanf(get("stock"), "%d", &units)
		stockMilli := units * 1000
		if err := models.CheckProductInput(name, get("sku"), get("barcode"), price, cost, stockMilli); err != nil {
			h.fail(c, 400, fmt.Sprintf("row %d: %s", i+2, err.Error()))
			return
		}
		rows = append(rows, row{
			sku: get("sku"), barcode: get("barcode"), name: name, category: get("category"),
			group: get("product_group"), size: get("size"), colour: get("colour"),
			price: price, cost: cost, stockMilli: stockMilli,
			track: parseBoolCSV(get("track_stock")), active: parseBoolCSV(get("active")),
		})
	}

	// Resolve categories once (name → id), creating missing ones.
	tx, err := h.db(c).Begin()
	if err != nil {
		h.fail(c, 500, err.Error())
		return
	}
	defer tx.Rollback()
	catIDs := map[string]int64{}
	for _, r := range rows {
		if r.category == "" {
			continue
		}
		if _, done := catIDs[strings.ToLower(r.category)]; done {
			continue
		}
		var id int64
		err := tx.QueryRow(h.db(c).Rebind(`SELECT id FROM categories WHERE LOWER(name) = LOWER(?)`), r.category).Scan(&id)
		if err != nil {
			res, err := tx.Exec(h.db(c).Rebind(
				`INSERT INTO categories (name, slug, sort_order) VALUES (?, ?, (SELECT COALESCE(MAX(sort_order),0)+1 FROM categories))`),
				r.category, slugify(r.category))
			if err != nil {
				h.fail(c, 500, err.Error())
				return
			}
			id, _ = res.LastInsertId()
		}
		catIDs[strings.ToLower(r.category)] = id
	}
	var catID int64
	_ = tx.QueryRow(`SELECT id FROM categories ORDER BY id LIMIT 1`).Scan(&catID) // fallback bucket

	created, updated := 0, 0
	var touchedIDs []int64
	for _, r := range rows {
		cid := catID
		if id, ok := catIDs[strings.ToLower(r.category)]; ok && r.category != "" {
			cid = id
		}
		if r.sku != "" {
			var exists int
			if err := tx.QueryRow(`SELECT COUNT(*) FROM products WHERE sku = ?`, r.sku).Scan(&exists); err == nil && exists > 0 {
				if _, err := tx.Exec(h.db(c).Rebind(`
                                        UPDATE products SET barcode = ?, name = ?, category_id = ?, price_cents = ?, cost_cents = ?,
                                                stock_qty_milli = ?, stock_qty = ? / 1000, track_stock = ?, is_active = ?, updated_at = ?
                                        WHERE sku = ?`), r.barcode, r.name, cid, r.price, r.cost, r.stockMilli, r.stockMilli/1000, r.track, r.active, services.NowStamp(), r.sku); err != nil {
					h.fail(c, 500, fmt.Sprintf("row sku %s: %v", r.sku, err))
					return
				}
				var pid int64
				tx.QueryRow(`SELECT id FROM products WHERE sku = ?`, r.sku).Scan(&pid)
				if !h.fileVariant(c, tx, pid, r.group, r.size, r.colour) {
					return
				}
				touchedIDs = append(touchedIDs, pid)
				updated++
				continue
			}
		}
		sku := r.sku
		if sku == "" {
			sku = uniqueSKUTx(tx, r.name)
		}
		res, err := tx.Exec(h.db(c).Rebind(`
                        INSERT INTO products (sku, barcode, name, category_id, price_cents, cost_cents, stock_qty_milli, stock_qty, track_stock, is_active)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`), sku, r.barcode, r.name, cid, r.price, r.cost, r.stockMilli, r.stockMilli/1000, r.track, r.active)
		if err != nil {
			h.fail(c, 500, fmt.Sprintf("row %s: %v", r.name, err))
			return
		}
		if pid, err := res.LastInsertId(); err == nil {
			if !h.fileVariant(c, tx, pid, r.group, r.size, r.colour) {
				return
			}
			touchedIDs = append(touchedIDs, pid)
			if r.stockMilli != 0 && r.track == 1 {
				// Anchor the stock ledger at the imported quantity.
				if err := recordOpeningTx(tx, h.db(c), pid, r.stockMilli, "initial import", p); err != nil {
					h.fail(c, 500, fmt.Sprintf("row %s: %v", r.name, err))
					return
				}
			}
		}
		created++
	}
	if err := tx.Commit(); err != nil {
		h.fail(c, 500, err.Error())
		return
	}
	h.svc(c).Audit(p.ID, p.Username, "PRODUCTS_IMPORTED", "product", "", fmt.Sprintf("created %d, updated %d", created, updated))
	// The import IS a catalog change — every touched row follows the team
	// (stock included: the CSV carries absolute counts). Skipping this
	// made bulk price/stock updates silently fork across tills.
	for _, pid := range touchedIDs {
		if pid != 0 {
			h.svc(c).EmitProduct(pid, true)
		}
	}
	h.ok(c, gin.H{"created": created, "updated": updated})
}

// fileVariant puts an imported row under its product_group (none = an
// ordinary product, left as it is). It answers the request on failure.
func (h *H) fileVariant(c *gin.Context, tx *sql.Tx, id int64, group, size, colour string) bool {
	if group == "" {
		return true
	}
	if err := h.svc(c).PutInVariantGroupTx(tx, id, group, size, colour); err != nil {
		h.mapErr(c, err)
		return false
	}
	return true
}

func uniqueSKUTx(tx *sql.Tx, name string) string {
	// Fallback SKU from name slug + counter.
	base := slugify(name)
	if len(base) > 12 {
		base = base[:12]
	}
	for i := 1; i < 100; i++ {
		candidate := fmt.Sprintf("%s-%02d", base, i)
		var count int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM products WHERE sku = ?`, candidate).Scan(&count); err == nil && count == 0 {
			return candidate
		}
	}
	// 99 rows already share this name-slug: switch to date+random instead of a
	// constant that may itself already be taken (the create-path constant
	// fallback is what broke product creation fleet-wide in Oct 2026).
	for i := 0; i < 10; i++ {
		candidate := services.AutoSKU()
		var count int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM products WHERE sku = ?`, candidate).Scan(&count); err == nil && count == 0 {
			return candidate
		}
	}
	return services.AutoSKU()
}

func parseBoolCSV(s string) int {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "true", "1", "yes", "y":
		return 1
	}
	return 0
}

// parseMoneyToCents accepts "550", "550.00", "1,550.50".
func parseMoneyToCents(s string) (int64, error) {
	s = strings.TrimSpace(strings.ReplaceAll(s, ",", ""))
	if s == "" {
		return 0, nil
	}
	negative := strings.HasPrefix(s, "-")
	if negative {
		s = s[1:]
	}
	var whole, frac string
	if idx := strings.Index(s, "."); idx >= 0 {
		whole, frac = s[:idx], s[idx+1:]
		if len(frac) > 2 {
			frac = frac[:2]
		}
		for len(frac) < 2 {
			frac += "0"
		}
	} else {
		whole, frac = s, "00"
	}
	var w, f int64
	if whole != "" {
		if _, err := fmt.Sscanf(whole, "%d", &w); err != nil {
			return 0, fmt.Errorf("bad number %q", s)
		}
	}
	if frac != "" {
		fmt.Sscanf(frac, "%d", &f)
	}
	cents := w*100 + f
	if negative {
		return 0, fmt.Errorf("negative amounts not supported")
	}
	return cents, nil
}

// readCSV parses comma-separated CSV with quote support (stdlib-lean).
func readCSV(r interface{ Read([]byte) (int, error) }, maxRows int) ([][]string, error) {
	data := make([]byte, 0, 64*1024)
	buf := make([]byte, 8192)
	for {
		n, err := r.Read(buf)
		if n > 0 {
			data = append(data, buf[:n]...)
		}
		if err != nil {
			break
		}
		if len(data) > 4*1024*1024 {
			return nil, fmt.Errorf("file too large")
		}
	}
	var records [][]string
	var record []string
	var field strings.Builder
	inQuotes := false
	lines := 0
	flushField := func() {
		record = append(record, field.String())
		field.Reset()
	}
	flushRecord := func() {
		flushField()
		if len(record) > 1 || record[0] != "" {
			records = append(records, record)
			lines++
		}
		record = nil
	}
	for i := 0; i < len(data); i++ {
		ch := data[i]
		switch {
		case inQuotes:
			if ch == '"' {
				if i+1 < len(data) && data[i+1] == '"' {
					field.WriteByte('"')
					i++
				} else {
					inQuotes = false
				}
			} else {
				field.WriteByte(ch)
			}
		case ch == '"':
			inQuotes = true
		case ch == ',':
			flushField()
		case ch == '\r':
			// skip
		case ch == '\n':
			flushRecord()
			if lines > maxRows {
				return nil, fmt.Errorf("too many rows (max %d)", maxRows)
			}
		default:
			field.WriteByte(ch)
		}
	}
	if field.Len() > 0 || len(record) > 0 {
		flushRecord()
	}
	return records, nil
}

// recordOpeningTx appends an imported product's opening stock to the stock
// ledger, inside the import's own transaction. Written on another connection
// it waited out the lock timeout for every product (until v1.19.1).
func recordOpeningTx(tx *sql.Tx, db *database.DB, productID, milli int64, note string, p *auth.Principal) error {
	_, err := tx.Exec(db.Rebind(`INSERT INTO stock_movements
                (product_id, delta_milli, balance_after_milli, delta, balance_after, kind, reference, note, user_id, username, device_id, client_uuid)
                VALUES (?, ?, ?, ?, ?, 'OPENING', '', ?, ?, ?, '', '')`),
		productID, milli, milli, milli/1000, milli/1000, note, p.ID, p.Username)
	return err
}

// formatQtyMilli renders a milli-unit quantity for CSV export: whole
// numbers plain ("40"), fractional trimmed to three decimals ("0.5").
func formatQtyMilli(m int64) string {
	if m%1000 == 0 {
		return fmt.Sprintf("%d", m/1000)
	}
	s := fmt.Sprintf("%.3f", float64(m)/1000.0)
	s = strings.TrimRight(s, "0")
	s = strings.TrimRight(s, ".")
	return s
}
