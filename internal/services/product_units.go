package services

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"posapp/internal/auth"
	"posapp/internal/models"
)

// v1.15 packs and pieces. A product keeps its stock in its base unit (a
// bottle, a kilo); a pack is another way to sell or receive it — a crate
// of 24 bottles, a 50 kg bag. A pack line on a sale stores the BASE
// quantity (so stock, returns, reports and KRA stay right) plus the pack
// it was sold as, and its line total is exactly packs × pack price.

// ProductUnit is one pack size of a product.
type ProductUnit struct {
	ID          int64  `json:"id"`
	ProductID   int64  `json:"productId"`
	Name        string `json:"name"`
	FactorMilli int64  `json:"factorMilli"` // base milli-units in one pack: a crate of 24 = 24000
	Barcode     string `json:"barcode"`
	PriceCents  int64  `json:"priceCents"` // 0 = bought this way only, not sold
	Active      bool   `json:"active"`
}

// ProductUnitInput is a create or edit of a pack size.
type ProductUnitInput struct {
	Name        string `json:"name"`
	FactorMilli int64  `json:"factorMilli"`
	Barcode     string `json:"barcode"`
	PriceCents  int64  `json:"priceCents"`
	Active      *bool  `json:"active"`
}

const maxUnitsPerProduct = 10

func (s *Service) validUnit(productID int64, in *ProductUnitInput) error {
	in.Name = strings.TrimSpace(in.Name)
	in.Barcode = strings.TrimSpace(in.Barcode)
	if in.Name == "" || len(in.Name) > 40 {
		return fmt.Errorf("pack name must be 1 to 40 characters: %w", ErrInvalidInput)
	}
	if in.FactorMilli <= models.MilliPerUnit || in.FactorMilli > 100_000*models.MilliPerUnit {
		return fmt.Errorf("a pack must hold more than one unit: %w", ErrInvalidInput)
	}
	if in.PriceCents < 0 || in.PriceCents > models.MaxPriceCents {
		return fmt.Errorf("pack price out of range: %w", ErrInvalidInput)
	}
	if len(in.Barcode) > 64 {
		return fmt.Errorf("barcode too long: %w", ErrInvalidInput)
	}
	var fraction int
	var barcode string
	err := s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(allow_fraction,0), COALESCE(barcode,'') FROM products WHERE id = ?`), productID).Scan(&fraction, &barcode)
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("product %d: %w", productID, ErrNotFound)
	}
	if err != nil {
		return err
	}
	if fraction != 1 && in.FactorMilli%models.MilliPerUnit != 0 {
		return fmt.Errorf("this product is sold in whole units, so a pack must hold a whole number of them: %w", ErrInvalidInput)
	}
	if in.Barcode != "" && in.Barcode == barcode {
		return fmt.Errorf("the pack barcode is the same as the single item's: %w", ErrInvalidInput)
	}
	return nil
}

// barcodeTaken reports whether another product or pack already uses code.
func (s *Service) barcodeTaken(code string, exceptUnit int64) bool {
	if code == "" {
		return false
	}
	var n int
	s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM products WHERE barcode = ?`), code).Scan(&n)
	if n > 0 {
		return true
	}
	s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM product_units WHERE barcode = ? AND id <> ? AND is_active = 1`), code, exceptUnit).Scan(&n)
	return n > 0
}

// ListProductUnits returns the pack sizes of one product (productID > 0)
// or of every product (0, active ones only) for the till's scanner.
func (s *Service) ListProductUnits(productID int64) ([]ProductUnit, error) {
	q := `SELECT id, product_id, name, factor_milli, COALESCE(barcode,''), price_cents, is_active FROM product_units WHERE `
	var args []any
	if productID > 0 {
		q += `product_id = ? ORDER BY factor_milli, id`
		args = append(args, productID)
	} else {
		q += `is_active = 1 ORDER BY product_id, factor_milli, id`
	}
	rows, err := s.db.Query(s.db.Rebind(q), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ProductUnit{}
	for rows.Next() {
		var u ProductUnit
		var active int
		if err := rows.Scan(&u.ID, &u.ProductID, &u.Name, &u.FactorMilli, &u.Barcode, &u.PriceCents, &active); err != nil {
			return nil, err
		}
		u.Active = active == 1
		out = append(out, u)
	}
	return out, rows.Err()
}

func (s *Service) productUnit(id int64) (*ProductUnit, error) {
	var u ProductUnit
	var active int
	err := s.db.QueryRow(s.db.Rebind(`SELECT id, product_id, name, factor_milli, COALESCE(barcode,''), price_cents, is_active FROM product_units WHERE id = ?`), id).
		Scan(&u.ID, &u.ProductID, &u.Name, &u.FactorMilli, &u.Barcode, &u.PriceCents, &active)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, fmt.Errorf("pack %d: %w", id, ErrNotFound)
	}
	if err != nil {
		return nil, err
	}
	u.Active = active == 1
	return &u, nil
}

// CreateProductUnit adds a pack size to a product.
func (s *Service) CreateProductUnit(productID int64, in ProductUnitInput, p *auth.Principal) (*ProductUnit, error) {
	if err := s.validUnit(productID, &in); err != nil {
		return nil, err
	}
	var n int
	s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM product_units WHERE product_id = ?`), productID).Scan(&n)
	if n >= maxUnitsPerProduct {
		return nil, fmt.Errorf("a product can have at most %d pack sizes: %w", maxUnitsPerProduct, ErrInvalidInput)
	}
	if s.barcodeTaken(in.Barcode, 0) {
		return nil, fmt.Errorf("barcode %s is already used: %w", in.Barcode, ErrInvalidInput)
	}
	active := in.Active == nil || *in.Active
	var id int64
	err := s.db.QueryRow(s.db.Rebind(`INSERT INTO product_units (product_id, name, factor_milli, barcode, price_cents, is_active, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`), productID, in.Name, in.FactorMilli, in.Barcode, in.PriceCents, btoi(active), nowStamp()).Scan(&id)
	if err != nil {
		return nil, err
	}
	s.Audit(p.ID, p.Username, "PRODUCT_UNIT_ADD", "product", fmt.Sprint(productID), fmt.Sprintf("%s = %s units, price %d", in.Name, milliText(in.FactorMilli), in.PriceCents))
	s.EmitProduct(productID, false)
	return s.productUnit(id)
}

// UpdateProductUnit edits a pack size. Past sales keep the pack they were
// sold as (the sale line stores its own copy).
func (s *Service) UpdateProductUnit(id int64, in ProductUnitInput, p *auth.Principal) (*ProductUnit, error) {
	cur, err := s.productUnit(id)
	if err != nil {
		return nil, err
	}
	if err := s.validUnit(cur.ProductID, &in); err != nil {
		return nil, err
	}
	if s.barcodeTaken(in.Barcode, id) {
		return nil, fmt.Errorf("barcode %s is already used: %w", in.Barcode, ErrInvalidInput)
	}
	active := cur.Active
	if in.Active != nil {
		active = *in.Active
	}
	if _, err := s.db.Exec(s.db.Rebind(`UPDATE product_units SET name = ?, factor_milli = ?, barcode = ?, price_cents = ?, is_active = ? WHERE id = ?`),
		in.Name, in.FactorMilli, in.Barcode, in.PriceCents, btoi(active), id); err != nil {
		return nil, err
	}
	s.Audit(p.ID, p.Username, "PRODUCT_UNIT_EDIT", "product", fmt.Sprint(cur.ProductID), fmt.Sprintf("%s = %s units, price %d, active %v", in.Name, milliText(in.FactorMilli), in.PriceCents, active))
	s.EmitProduct(cur.ProductID, false)
	return s.productUnit(id)
}

// DeleteProductUnit removes a pack size.
func (s *Service) DeleteProductUnit(id int64, p *auth.Principal) error {
	cur, err := s.productUnit(id)
	if err != nil {
		return err
	}
	if _, err := s.db.Exec(s.db.Rebind(`DELETE FROM product_units WHERE id = ?`), id); err != nil {
		return err
	}
	s.Audit(p.ID, p.Username, "PRODUCT_UNIT_DELETE", "product", fmt.Sprint(cur.ProductID), cur.Name)
	s.EmitProduct(cur.ProductID, false)
	return nil
}

// milliText renders milli-units plainly: 24000 → "24", 2500 → "2.5".
func milliText(m int64) string {
	return models.OrderItem{QtyMilli: m}.QtyDisplay()
}

// syncedUnit is a pack size as it travels in a product sync event.
type syncedUnit struct {
	Name        string `json:"name"`
	FactorMilli int64  `json:"factorMilli"`
	Barcode     string `json:"barcode"`
	PriceCents  int64  `json:"priceCents"`
	Active      bool   `json:"active"`
}

func (s *Service) unitsForSync(productID int64) []syncedUnit {
	units, _ := s.ListProductUnits(productID)
	out := make([]syncedUnit, 0, len(units))
	for _, u := range units {
		out = append(out, syncedUnit{u.Name, u.FactorMilli, u.Barcode, u.PriceCents, u.Active})
	}
	return out
}

// applySyncedUnits replaces this till's pack sizes of a product with the
// ones another till sent (the product event already passed its LWW check).
func (s *Service) applySyncedUnits(productID int64, units []syncedUnit) {
	if len(units) > maxUnitsPerProduct {
		units = units[:maxUnitsPerProduct]
	}
	tx, err := s.db.Begin()
	if err != nil {
		return
	}
	defer tx.Rollback()
	if _, err := tx.Exec(s.db.Rebind(`DELETE FROM product_units WHERE product_id = ?`), productID); err != nil {
		return
	}
	for _, u := range units {
		name := strings.TrimSpace(u.Name)
		if name == "" || len(name) > 40 || u.FactorMilli <= models.MilliPerUnit || u.PriceCents < 0 || u.PriceCents > models.MaxPriceCents || len(u.Barcode) > 64 {
			continue
		}
		if _, err := tx.Exec(s.db.Rebind(`INSERT INTO product_units (product_id, name, factor_milli, barcode, price_cents, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`),
			productID, name, u.FactorMilli, strings.TrimSpace(u.Barcode), u.PriceCents, btoi(u.Active), nowStamp()); err != nil {
			return
		}
	}
	_ = tx.Commit()
}

// saleUnit loads the pack a checkout line names and checks it belongs to
// the product and is on sale.
func (s *Service) saleUnit(productID, unitID int64) (*ProductUnit, error) {
	u, err := s.productUnit(unitID)
	if err != nil {
		return nil, err
	}
	if u.ProductID != productID {
		return nil, fmt.Errorf("pack %d is not a pack of product %d: %w", unitID, productID, ErrInvalidInput)
	}
	if !u.Active || u.PriceCents <= 0 {
		return nil, fmt.Errorf("%s is not sold as a pack: %w", u.Name, ErrInvalidInput)
	}
	return u, nil
}
