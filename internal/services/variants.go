package services

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"posapp/internal/auth"
	"posapp/internal/models"
)

// v1.19 sizes and colours. Every size/colour is its own row in products:
// its own item code, barcode, price, stock and KRA item. The rows that are
// one product on the shelf share variant_group and variant_name. Nothing
// that sells, counts, returns, syncs or reports has to know about this:
// each row carries its full name ("Polo shirt (Red, L)"), so receipts, KRA
// and tills on an older version show the right thing by themselves.

const (
	maxVariantsPerGroup = 200
	maxVariantName      = 140 // leaves room for "(colour, size)" inside MaxNameLen
	maxVariantSize      = 20
	maxVariantColour    = 30
)

// VariantInput is one size/colour to add.
type VariantInput struct {
	Size          string `json:"size"`
	Colour        string `json:"colour"`
	SKU           string `json:"sku"`
	Barcode       string `json:"barcode"`
	PriceCents    *int64 `json:"priceCents"` // nil = the product's price
	StockQtyMilli int64  `json:"stockQtyMilli"`
}

// VariantBase is what every size and colour of a new product shares.
type VariantBase struct {
	Name                string
	CategoryID          int64
	PriceCents          int64
	CostCents           int64
	WholesalePriceCents int64
	LowStockUnits       int
	TrackStock          bool
	TrackBatches        bool
	Unit                string
	EtimsTaxType        string
	EtimsClsCd          string
}

// VariantResult tells the caller what was made.
type VariantResult struct {
	Group string  `json:"group"`
	IDs   []int64 `json:"ids"`
}

func cleanVariantText(s string) string { return strings.Join(strings.Fields(s), " ") }

// VariantLabel is how a size/colour reads: "Red, L", "Black, size 42".
// Mirrors variantLabel in frontend/src/lib/variants.ts.
func VariantLabel(size, colour string) string {
	if size != "" && size[0] >= '0' && size[0] <= '9' {
		size = "size " + size
	}
	switch {
	case colour == "":
		return size
	case size == "":
		return colour
	}
	return colour + ", " + size
}

// VariantFullName is the name on the shelf, the receipt and the KRA item.
func VariantFullName(name, size, colour string) string {
	if l := VariantLabel(size, colour); l != "" {
		return name + " (" + l + ")"
	}
	return name
}

func variantKey(size, colour string) string {
	return strings.ToLower(size) + "\x00" + strings.ToLower(colour)
}

func checkVariantName(name string) error {
	if name == "" {
		return fmt.Errorf("give the product a name: %w", ErrInvalidInput)
	}
	if len(name) > maxVariantName {
		return fmt.Errorf("the product name is too long for sizes and colours: %w", ErrInvalidInput)
	}
	return nil
}

func checkSizeColour(size, colour string) error {
	if size == "" && colour == "" {
		return fmt.Errorf("give it a size or a colour: %w", ErrInvalidInput)
	}
	if utf8.RuneCountInString(size) > maxVariantSize || utf8.RuneCountInString(colour) > maxVariantColour {
		return fmt.Errorf("that size or colour is too long: %w", ErrInvalidInput)
	}
	return nil
}

// variantRow is a product's place in its group.
type variantRow struct {
	id                        int64
	group, name, size, colour string
	active                    bool
}

func (s *Service) variantOf(productID int64) (*variantRow, string, error) {
	v := variantRow{id: productID}
	var full string
	err := s.db.QueryRow(s.db.Rebind(`SELECT name, COALESCE(variant_group,''), COALESCE(variant_name,''), COALESCE(variant_size,''), COALESCE(variant_colour,'')
		FROM products WHERE id = ?`), productID).Scan(&full, &v.group, &v.name, &v.size, &v.colour)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, "", fmt.Errorf("product %d: %w", productID, ErrNotFound)
	}
	return &v, full, err
}

func (s *Service) variantsInGroup(group string) ([]variantRow, error) {
	if group == "" {
		return nil, nil
	}
	rows, err := s.db.Query(s.db.Rebind(`SELECT id, variant_group, variant_name, variant_size, variant_colour, COALESCE(is_active,1)
		FROM products WHERE variant_group = ? ORDER BY id`), group)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []variantRow
	for rows.Next() {
		var v variantRow
		var active int
		if err := rows.Scan(&v.id, &v.group, &v.name, &v.size, &v.colour, &active); err != nil {
			return nil, err
		}
		v.active = active == 1
		out = append(out, v)
	}
	return out, rows.Err()
}

// checkVariants cleans the new sizes and colours and refuses a repeat, a
// used barcode or a used item code. Runs before the transaction opens
// (one database connection: no reads while it is held).
func (s *Service) checkVariants(name string, price, cost int64, existing []variantRow, items []VariantInput) error {
	if len(items) == 0 {
		return fmt.Errorf("add at least one size or colour: %w", ErrInvalidInput)
	}
	if len(existing)+len(items) > maxVariantsPerGroup {
		return fmt.Errorf("a product can have at most %d sizes and colours: %w", maxVariantsPerGroup, ErrInvalidInput)
	}
	seen := map[string]bool{}
	for _, v := range existing {
		k := variantKey(v.size, v.colour)
		seen[k] = true
		if !v.active {
			for _, it := range items {
				if variantKey(cleanVariantText(it.Size), cleanVariantText(it.Colour)) == k {
					return fmt.Errorf("%s was removed before; restore it from the archived products instead: %w", VariantLabel(v.size, v.colour), ErrInvalidInput)
				}
			}
		}
	}
	codes, skus := map[string]bool{}, map[string]bool{}
	for i := range items {
		it := &items[i]
		it.Size, it.Colour = cleanVariantText(it.Size), cleanVariantText(it.Colour)
		it.SKU, it.Barcode = strings.TrimSpace(it.SKU), strings.TrimSpace(it.Barcode)
		if err := checkSizeColour(it.Size, it.Colour); err != nil {
			return err
		}
		label := VariantLabel(it.Size, it.Colour)
		k := variantKey(it.Size, it.Colour)
		if seen[k] {
			return fmt.Errorf("%s is there twice: %w", label, ErrInvalidInput)
		}
		seen[k] = true
		own := price
		if it.PriceCents != nil {
			own = *it.PriceCents
		}
		if err := models.CheckProductInput(VariantFullName(name, it.Size, it.Colour), it.SKU, it.Barcode, own, cost, it.StockQtyMilli); err != nil {
			return fmt.Errorf("%s: %s: %w", label, err.Error(), ErrInvalidInput)
		}
		if it.StockQtyMilli%models.MilliPerUnit != 0 {
			return fmt.Errorf("%s: stock must be a whole number: %w", label, ErrInvalidInput)
		}
		if it.Barcode != "" {
			if codes[it.Barcode] || s.barcodeTaken(it.Barcode, 0) {
				return fmt.Errorf("barcode %s is already used: %w", it.Barcode, ErrInvalidInput)
			}
			codes[it.Barcode] = true
		}
		if it.SKU != "" {
			var n int
			s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM products WHERE sku = ?`), it.SKU).Scan(&n)
			if n > 0 || skus[it.SKU] {
				return fmt.Errorf("item code %s is already used: %w", it.SKU, ErrInvalidInput)
			}
			skus[it.SKU] = true
		}
	}
	return nil
}

func setVariantTx(s *Service, tx *sql.Tx, id int64, group, name, size, colour string) error {
	if group == "" {
		return nil
	}
	_, err := tx.Exec(s.db.Rebind(`UPDATE products SET variant_group = ?, variant_name = ?, variant_size = ?, variant_colour = ? WHERE id = ?`),
		truncStr(group, 64), truncStr(name, maxVariantName), truncStr(size, 4*maxVariantSize), truncStr(colour, 4*maxVariantColour), id)
	return err
}

// addVariantsTx writes the rows; every size/colour starts its stock ledger
// at the quantity typed for it.
func (s *Service) addVariantsTx(tx *sql.Tx, group string, b VariantBase, items []VariantInput, p *auth.Principal) ([]int64, error) {
	ids := make([]int64, 0, len(items))
	for _, it := range items {
		sku := it.SKU
		if sku == "" {
			sku = AutoSKU()
		}
		price, wholesale := b.PriceCents, b.WholesalePriceCents
		if it.PriceCents != nil && *it.PriceCents != price {
			price = *it.PriceCents
			if wholesale >= price {
				wholesale = 0 // a cheaper size must not cost wholesale buyers more
			}
		}
		stock := it.StockQtyMilli
		if !b.TrackStock {
			stock = 0
		}
		var id int64
		if err := tx.QueryRow(s.db.Rebind(`
			INSERT INTO products (sku, barcode, name, category_id, price_cents, cost_cents, stock_qty_milli, stock_qty, track_stock, is_active,
				wholesale_price_cents, low_stock_units, unit, allow_fraction, track_batches, etims_tax_type, etims_cls_cd,
				variant_group, variant_name, variant_size, variant_colour, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`),
			sku, it.Barcode, VariantFullName(b.Name, it.Size, it.Colour), b.CategoryID, price, b.CostCents, stock, stock/1000, btoi(b.TrackStock),
			wholesale, b.LowStockUnits, b.Unit, btoi(b.TrackBatches), b.EtimsTaxType, b.EtimsClsCd,
			group, b.Name, it.Size, it.Colour, nowStamp()).Scan(&id); err != nil {
			return nil, err
		}
		if stock != 0 {
			if err := recordStockMoveTx(s, tx, id, stock, models.MoveOpening, "", "first count of this size or colour", p.ID, p.Username); err != nil {
				return nil, err
			}
		}
		ids = append(ids, id)
	}
	return ids, nil
}

// afterVariants does what a normal product create does once the rows are in.
func (s *Service) afterVariants(ids []int64, batches bool) error {
	for _, id := range ids {
		if batches {
			if err := s.EnableBatchesIfNeeded(id); err != nil {
				return err
			}
		}
		s.EmitProduct(id, true)
	}
	return nil
}

// CreateVariantProduct makes a new product in several sizes and colours.
func (s *Service) CreateVariantProduct(b VariantBase, items []VariantInput, p *auth.Principal) (*VariantResult, error) {
	b.Name = cleanVariantText(b.Name)
	if err := checkVariantName(b.Name); err != nil {
		return nil, err
	}
	if err := s.checkVariants(b.Name, b.PriceCents, b.CostCents, nil, items); err != nil {
		return nil, err
	}
	group := "vg:" + randToken(12)
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	ids, err := s.addVariantsTx(tx, group, b, items, p)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.Audit(p.ID, p.Username, "PRODUCT_CREATED", "product", b.Name, fmt.Sprintf("in %d sizes and colours", len(ids)))
	return &VariantResult{Group: group, IDs: ids}, s.afterVariants(ids, b.TrackBatches)
}

// AddVariants adds sizes and colours to a product. An ordinary product
// becomes the first of them: ownSize/ownColour say which one the stock on
// the shelf today is, and its item code, barcode, stock and sales stay.
func (s *Service) AddVariants(productID int64, ownSize, ownColour string, items []VariantInput, p *auth.Principal) (*VariantResult, error) {
	own, full, err := s.variantOf(productID)
	if err != nil {
		return nil, err
	}
	var b VariantBase
	var track, batches, gift, fraction int
	if err := s.db.QueryRow(s.db.Rebind(`SELECT category_id, price_cents, cost_cents, COALESCE(wholesale_price_cents,0), COALESCE(low_stock_units,0),
			COALESCE(track_stock,1), COALESCE(track_batches,0), COALESCE(unit,'pc'), COALESCE(etims_tax_type,''), COALESCE(etims_cls_cd,''),
			COALESCE(is_gift_card,0), COALESCE(allow_fraction,0)
		FROM products WHERE id = ?`), productID).
		Scan(&b.CategoryID, &b.PriceCents, &b.CostCents, &b.WholesalePriceCents, &b.LowStockUnits, &track, &batches, &b.Unit, &b.EtimsTaxType, &b.EtimsClsCd, &gift, &fraction); err != nil {
		return nil, err
	}
	if gift == 1 || fraction == 1 {
		return nil, fmt.Errorf("gift cards and things sold by weight can't have sizes and colours: %w", ErrInvalidInput)
	}
	b.TrackStock, b.TrackBatches = track == 1, batches == 1
	becomes := own.group == ""
	if becomes {
		own.name, own.group = cleanVariantText(full), "vg:"+randToken(12)
		own.size, own.colour, own.active = cleanVariantText(ownSize), cleanVariantText(ownColour), true
		if err := checkSizeColour(own.size, own.colour); err != nil {
			return nil, fmt.Errorf("say which size or colour the stock you already have is: %w", ErrInvalidInput)
		}
	}
	b.Name = own.name
	if err := checkVariantName(b.Name); err != nil {
		return nil, err
	}
	existing := []variantRow{*own}
	if !becomes {
		if existing, err = s.variantsInGroup(own.group); err != nil {
			return nil, err
		}
	}
	if err := s.checkVariants(b.Name, b.PriceCents, b.CostCents, existing, items); err != nil {
		return nil, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if becomes {
		if err := setVariantTx(s, tx, productID, own.group, own.name, own.size, own.colour); err != nil {
			return nil, err
		}
		if _, err := tx.Exec(s.db.Rebind(`UPDATE products SET name = ?, updated_at = ? WHERE id = ?`), VariantFullName(own.name, own.size, own.colour), nowStamp(), productID); err != nil {
			return nil, err
		}
	}
	ids, err := s.addVariantsTx(tx, own.group, b, items, p)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.Audit(p.ID, p.Username, "PRODUCT_VARIANTS_ADDED", "product", b.Name, fmt.Sprintf("%d sizes and colours added", len(ids)))
	if becomes {
		s.EmitProduct(productID, false) // only its name and group changed
	}
	return &VariantResult{Group: own.group, IDs: ids}, s.afterVariants(ids, b.TrackBatches)
}

// VariantEdit is a checked edit of one size/colour, ready to save.
type VariantEdit struct {
	FullName string
	row      variantRow
	siblings []variantRow
	renamed  bool
}

// PrepareVariantEdit checks an edit of one size/colour before the product
// row is written. It returns nil for an ordinary product. A nil name, size
// or colour keeps the saved one, so an edit that knows nothing of sizes
// (restoring an archived product) can't break the name.
func (s *Service) PrepareVariantEdit(productID int64, name, size, colour *string) (*VariantEdit, error) {
	cur, _, err := s.variantOf(productID)
	if err != nil || cur.group == "" {
		if errors.Is(err, ErrNotFound) {
			err = nil // the update itself answers 404
		}
		return nil, err
	}
	e := &VariantEdit{row: *cur}
	if name != nil {
		e.row.name = cleanVariantText(*name)
	}
	if size != nil {
		e.row.size = cleanVariantText(*size)
	}
	if colour != nil {
		e.row.colour = cleanVariantText(*colour)
	}
	if err := checkVariantName(e.row.name); err != nil {
		return nil, err
	}
	if err := checkSizeColour(e.row.size, e.row.colour); err != nil {
		return nil, err
	}
	all, err := s.variantsInGroup(cur.group)
	if err != nil {
		return nil, err
	}
	for _, v := range all {
		if v.id == productID {
			continue
		}
		if variantKey(v.size, v.colour) == variantKey(e.row.size, e.row.colour) &&
			variantKey(cur.size, cur.colour) != variantKey(e.row.size, e.row.colour) {
			return nil, fmt.Errorf("this product already has %s: %w", VariantLabel(v.size, v.colour), ErrInvalidInput)
		}
		e.renamed = e.renamed || v.name != e.row.name
		e.siblings = append(e.siblings, v)
	}
	e.FullName = VariantFullName(e.row.name, e.row.size, e.row.colour)
	return e, nil
}

// SaveVariantEdit writes the size, colour and shared name, and with
// applyAll copies the price, buying price, category and VAT of this one to
// every other size and colour. Stock, item codes and barcodes never move.
func (s *Service) SaveVariantEdit(e *VariantEdit, applyAll bool) error {
	if e == nil {
		return nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := setVariantTx(s, tx, e.row.id, e.row.group, e.row.name, e.row.size, e.row.colour); err != nil {
		return err
	}
	touched := []int64{}
	for _, v := range e.siblings {
		if !e.renamed && !applyAll {
			break
		}
		if _, err := tx.Exec(s.db.Rebind(`UPDATE products SET variant_name = ?, name = ?, updated_at = ? WHERE id = ?`),
			e.row.name, VariantFullName(e.row.name, v.size, v.colour), nowStamp(), v.id); err != nil {
			return err
		}
		if applyAll {
			for _, col := range []string{"category_id", "price_cents", "cost_cents", "wholesale_price_cents", "low_stock_units", "etims_tax_type", "etims_cls_cd"} {
				if _, err := tx.Exec(s.db.Rebind(`UPDATE products SET `+col+` = (SELECT o.`+col+` FROM products o WHERE o.id = ?) WHERE id = ?`), e.row.id, v.id); err != nil {
					return err
				}
			}
		}
		touched = append(touched, v.id)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	for _, id := range touched {
		s.EmitProduct(id, false)
	}
	return nil
}

// applySyncedVariant stores the group another till sent with a product
// (the product event already passed its last-write check). A till that
// knows of no group never takes one away: false says ours was kept.
func (s *Service) applySyncedVariant(id int64, group, name, size, colour string) bool {
	if group == "" {
		cur, _, err := s.variantOf(id)
		return err != nil || cur.group == ""
	}
	if len(group) > 64 || len(name) > models.MaxNameLen || len(size) > 4*maxVariantSize || len(colour) > 4*maxVariantColour {
		return true
	}
	_, _ = s.db.Exec(s.db.Rebind(`UPDATE products SET variant_group = ?, variant_name = ?, variant_size = ?, variant_colour = ? WHERE id = ?`),
		group, name, size, colour, id)
	return true
}

// variantsMinVersion is the first release that reads the size and colour
// fields of a product event.
const variantsMinVersion = "1.19.0"

// variantOldTillsKey lists the team's tills last seen on an older version.
const variantOldTillsKey = "syncstate_variant_old_tills"

// catchUpVariants sends the sizes and colours again once a till that was on
// an older version has updated: it already sells them by their full names,
// and this files them under one product. One till of the team does it.
func (s *Service) catchUpVariants(devs []models.TeamDevice) {
	was := map[string]bool{}
	for _, id := range strings.Split(s.settings.Get(variantOldTillsKey), ",") {
		was[id] = id != ""
	}
	var old []string
	sender, updated := "", false
	for _, d := range devs {
		if !d.Approved || d.Revoked {
			continue
		}
		switch {
		case versionBefore(d.AppVersion, variantsMinVersion):
			old = append(old, d.DeviceID)
		case was[d.DeviceID]:
			updated = true
		case sender == "" || d.DeviceID < sender:
			sender = d.DeviceID
		}
	}
	s.settings.Set(variantOldTillsKey, strings.Join(old, ","))
	if !updated || sender != s.deviceID() {
		return
	}
	rows, err := s.db.Query(`SELECT id, COALESCE(updated_at,'') FROM products WHERE variant_group <> '' ORDER BY id`)
	if err != nil {
		return
	}
	type row struct {
		id    int64
		stamp string
	}
	var list []row
	for rows.Next() {
		var r row
		if rows.Scan(&r.id, &r.stamp) == nil {
			list = append(list, r)
		}
	}
	rows.Close()
	for _, r := range list {
		s.emitProduct(r.id, false, r.stamp)
	}
}

// PutInVariantGroupTx files one CSV row under the product named groupName,
// starting that group when the shop has none by that name.
func (s *Service) PutInVariantGroupTx(tx *sql.Tx, id int64, groupName, size, colour string) error {
	groupName, size, colour = cleanVariantText(groupName), cleanVariantText(size), cleanVariantText(colour)
	if err := checkVariantName(groupName); err != nil {
		return err
	}
	if err := checkSizeColour(size, colour); err != nil {
		return err
	}
	var group string
	err := tx.QueryRow(s.db.Rebind(`SELECT variant_group FROM products WHERE variant_group <> '' AND LOWER(variant_name) = LOWER(?) ORDER BY id LIMIT 1`), groupName).Scan(&group)
	if errors.Is(err, sql.ErrNoRows) {
		group = "vg:" + randToken(12)
	} else if err != nil {
		return err
	}
	var n int
	if err := tx.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM products WHERE variant_group = ? AND LOWER(variant_size) = LOWER(?) AND LOWER(variant_colour) = LOWER(?) AND id <> ?`), group, size, colour, id).Scan(&n); err != nil {
		return err
	}
	if n > 0 {
		return fmt.Errorf("%s already has %s: %w", groupName, VariantLabel(size, colour), ErrInvalidInput)
	}
	if err := setVariantTx(s, tx, id, group, groupName, size, colour); err != nil {
		return err
	}
	_, err = tx.Exec(s.db.Rebind(`UPDATE products SET name = ? WHERE id = ?`), VariantFullName(groupName, size, colour), id)
	return err
}
