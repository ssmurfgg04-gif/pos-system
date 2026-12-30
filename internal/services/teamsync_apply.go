// teamsync_apply.go — the pull-side event application: turns a synced
// wire event into a local transaction (orders, products, customers,
// ledgers, voids, designs, config, quotes). Idempotency is owned by
// sync_events (isSyncApplied/markSyncApplied) in teamsync.go; the
// handlers here must tolerate replay and cross-till races the same
// way they always have. Split out of teamsync.go (file-level, same
// package — no behavior change).

package services

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"

	"posapp/internal/models"
)

// ---- Event application ----

func (s *Service) applyEvent(entity, op string, payload json.RawMessage) error {
	return s.applyEventID(0, entity, op, payload)
}

// applyEventID applies one cloud event. eventID (0 = unknown) lets the
// non-idempotent handlers (stock deltas, ledger moves) claim the event in
// sync_applied inside their own transaction (H1): the increment and its
// exactly-once record commit together, so a crash in between can neither
// double-apply nor lose the move.
func (s *Service) applyEventID(eventID int64, entity, op string, payload json.RawMessage) error {
	switch entity {
	case "category":
		if op == "delete" {
			return s.applyCategoryDelete(payload)
		}
		return s.applyCategory(payload)
	case "product":
		if op == "image" {
			return s.applyProductImage(payload)
		}
		return s.applyProduct(payload)
	case "stock":
		return s.applyStockDelta(eventID, payload)
	case "customer":
		return s.applyCustomer(payload)
	case "ledger":
		return s.applyLedger(eventID, payload)
	case "order":
		return s.applyOrder(payload)
	case "quote":
		return s.applyQuote(payload)
	case "void":
		return s.applyVoid(payload)
	case "design":
		return s.applyDesign(payload)
	case "config":
		return s.applyConfig(payload)
	case "voidreason":
		if op == "delete" {
			return s.applyVoidReasonDelete(payload)
		}
		return s.applyVoidReason(payload)
	case "shift":
		return s.applyShift(payload)
	case "return":
		return s.applyReturn(payload)
	case "expense":
		return s.applyExpense(payload)
	case "timecard":
		return s.applyTimecard(payload)
	case "consent":
		return s.applyConsent(payload)
	case "debtreminder":
		return s.applyDebtReminder(op, payload)
	default:
		return nil // unknown entity types are skipped (forward compatibility)
	}
}

// ---- Config sync ("updates over the air") ----

// configSyncWhitelist is the set of settings that propagate to every team
// device through the sync log — the "update via database, not reinstall"
// story: a price list change, tax tweak, loyalty rule, or branding refresh
// made on one till lands on the others within a sync tick. Secrets
// (keys, passkeys, JWT, storage) and per-device preferences (printer,
// device id) are deliberately absent — they must never leave the machine
// they were entered on.

var configSyncWhitelist = map[string]bool{
	"app_name": true, "store_name": true, "store_address": true,
	"store_phone": true, "receipt_footer": true,
	// The receipt watermark key MUST sync: any till must be able to
	// verify a receipt image any other till issued (it is a verification
	// secret, never exposed in the UI or on the receipt itself).
	"receipt_watermark_key": true,
	"currency_code":         true, "currency_symbol": true,
	"tax_percent": true, "tax_included": true, "brand_color": true, "vat_off_rate": true,
	"payment_mode": true, "till_number": true, "paybill_number": true,
	"loyalty_enabled": true, "loyalty_earn_per_cents": true,
	"loyalty_point_cents": true, "loyalty_max_percent": true,
	"credit_enabled": true, "low_stock_threshold": true,
	"cashup_variance_limit_cents": true, // v1.15: one limit for every till
	"offline_tab_cap_cents":       true,
	"discount_cap_pct":            true, "writeoff_cap_cents": true,
	// v1.15: scale label formats are the shop's; scale_port is per till.
	"scale_labels_enabled": true, "scale_label_formats": true, "scale_label_price_decimals": true,
	"layby_min_deposit_pct": true,
	"modules_off":           true, // v1.16: one menu for the whole shop
	"paystack_enabled":      true, "paystack_public_key": true,
	"paystack_currency": true, "paystack_callback_url": true,
	brandLogoDataKey: true, // synced logo — applyBrandLogoData materialises the file
	// v1.14: KRA eTIMS is one connection per store (the cloud signs for
	// any approved till of the team), so every till must know it is on.
	// Before this only the till that pressed Connect reported its sales.
	"etims_enabled": true, "etims_enabled_at": true, "kra_pin": true, "etims_default_tax": true,
	// Reminders to customers who owe: one message and one sending till
	// for the whole shop (debtSettingKeys).
	"debt_message": true, "debt_after_days": true, "debt_every_days": true, "debt_max_times": true,
	"debt_auto_till": true,
}

// EmitConfig queues a config delta (called from the settings API with the
// keys that actually changed).

func (s *Service) EmitConfig(keys []string) {
	s.EmitConfigAs(keys, "system", "")
}

// configOwnerOnly are the synced settings that move money or tax: a
// receiving till applies them only from an Owner/Admin (M10). Without this
// any approved till (a cashier's, or a stolen one) could point every
// till's M-Pesa prompts at its own paybill on the next sync tick.
var configOwnerOnly = map[string]bool{
	"payment_mode": true, "till_number": true, "paybill_number": true,
	"tax_percent": true, "tax_included": true, "currency_code": true, "vat_off_rate": true,
	"paystack_enabled": true, "paystack_public_key": true,
	"paystack_currency": true, "paystack_callback_url": true,
	"etims_enabled": true, "etims_enabled_at": true, "kra_pin": true, "etims_default_tax": true,
	// v1.15 controls: a cashier's till must not raise every till's limits.
	"cashup_variance_limit_cents": true, "discount_cap_pct": true, "writeoff_cap_cents": true,
	"offline_tab_cap_cents": true,
	// Texted to customers in the shop's name: a cashier's till must not
	// put its own words or number in, or switch sending on.
	"debt_message": true, "debt_after_days": true, "debt_every_days": true, "debt_max_times": true,
	"debt_auto_till": true,
}

// configActorTrusted reports whether a config event's author may change
// configOwnerOnly keys. Events from v1.14.1+ tills say so themselves
// (actorCanMoney: the author's role has settings.money on the sending
// till); older events are trusted only from roles named Owner or Admin,
// and events from tills older than v34 carry no role and are refused for
// those keys (set them on each till, or upgrade first).
func configActorTrusted(role string, canMoney *bool) bool {
	if canMoney != nil {
		return *canMoney
	}
	return configRoleNameTrusted(role)
}

func configRoleNameTrusted(role string) bool {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "owner", "admin":
		return true
	}
	return false
}

// EmitConfigAs is EmitConfig with the author recorded on the event, so
// receivers can enforce configOwnerOnly. role is the principal's role name
// ("system" for values a till generates itself, e.g. the watermark key).
func (s *Service) EmitConfigAs(keys []string, role, username string) {
	if len(keys) == 0 {
		return
	}
	values := map[string]string{}
	for _, k := range keys {
		if configSyncWhitelist[k] {
			values[k] = s.settings.Get(k)
		}
	}
	if len(values) == 0 {
		return
	}
	s.Emit("config", "upsert", map[string]any{"values": values, "updatedAt": nowStamp(),
		"actorRole": role, "actorUsername": username, "actorCanMoney": s.roleCanMoney(role)})
}

// roleCanMoney reports whether the named role on this till holds
// settings.money ("Manage eTIMS and payment settings for every till").
func (s *Service) roleCanMoney(role string) bool {
	if strings.TrimSpace(role) == "" || role == "system" {
		return false
	}
	var raw string
	if err := s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(permissions,'') FROM roles WHERE LOWER(name) = LOWER(?)`), role).Scan(&raw); err != nil {
		return false
	}
	var perms []string
	_ = json.Unmarshal([]byte(raw), &perms)
	for _, p := range perms {
		if p == "settings.money" {
			return true
		}
	}
	return false
}

// applyConfig merges a remote config delta. Only whitelisted keys apply;
// tax_percent is re-validated (defence in depth against a poisoned event).

func (s *Service) applyConfig(payload json.RawMessage) error {
	var cfg struct {
		Values        map[string]string `json:"values"`
		ActorRole     string            `json:"actorRole"`
		ActorUsername string            `json:"actorUsername"`
		ActorCanMoney *bool             `json:"actorCanMoney"`
	}
	if err := json.Unmarshal(payload, &cfg); err != nil {
		return err
	}
	var refused []string
	for k, v := range cfg.Values {
		if !configSyncWhitelist[k] {
			continue
		}
		if configOwnerOnly[k] && !configActorTrusted(cfg.ActorRole, cfg.ActorCanMoney) {
			if s.settings.Get(k) != v {
				refused = append(refused, k)
			}
			continue
		}
		if k == "store_name" || k == "store_address" {
			s.checkBranchIdentity(k, v, cfg.ActorUsername)
		}
		if k == "tax_percent" {
			var f float64
			// Affirmative range test only: NaN slips through
			// `f < 0 || f > 100` (every NaN compare is false)
			// and then poisons tax math on every checkout.
			if _, err := fmt.Sscanf(v, "%g", &f); err != nil || !(f >= 0 && f <= 100) {
				continue
			}
		}
		if err := s.settings.Set(k, v); err != nil {
			return err
		}
		if k == brandLogoDataKey {
			s.applyBrandLogoData(v) // write file + flag so /settings/logo serves it
		}
	}
	if len(refused) > 0 {
		who := cfg.ActorUsername
		if who == "" {
			who = "unknown (older till)"
		}
		role := cfg.ActorRole
		if role == "" {
			role = "none"
		}
		msg := fmt.Sprintf("Another till changed %s (author %s, role %s) but this till did not apply it: payment, tax and eTIMS settings sync only from someone whose role has the permission Manage eTIMS and payment settings for every till (Owner and Admin have it), on an updated till. Check the value and set it here if it is right.",
			strings.Join(refused, ", "), who, role)
		s.Audit(0, "sync", "SYNC_CONFIG_REFUSED", "settings", strings.Join(refused, ","), truncStr(msg, 300))
		s.settings.Set(syncNoticeKey, truncStr(msg, 400)) // shown in Settings → Team
	}
	s.broadcast(EventSettingsUpdate, s.settings.Branding())
	return nil
}

// ---- Void-reason catalog sync ----

// EmitVoidReason queues a reason catalog change so every till offers the
// same void reasons (audit consistency).

func (s *Service) EmitVoidReason(label string, active bool, sortOrder int) {
	s.Emit("voidreason", "upsert", map[string]any{
		"label": label, "active": active, "sortOrder": sortOrder, "updatedAt": nowStamp(),
	})
}

func (s *Service) applyVoidReason(payload json.RawMessage) error {
	var r struct {
		Label     string `json:"label"`
		Active    bool   `json:"active"`
		SortOrder int    `json:"sortOrder"`
	}
	if err := json.Unmarshal(payload, &r); err != nil {
		return err
	}
	if strings.TrimSpace(r.Label) == "" || len(r.Label) > 120 {
		return fmt.Errorf("void reason label invalid")
	}
	var id int64
	err := s.db.QueryRow(s.db.Rebind(`SELECT id FROM void_reasons WHERE label = ?`), r.Label).Scan(&id)
	if err == nil {
		_, err = s.db.Exec(s.db.Rebind(`UPDATE void_reasons SET is_active = ?, sort_order = ? WHERE id = ?`),
			btoi(r.Active), r.SortOrder, id)
		return err
	}
	if err != sql.ErrNoRows {
		return err
	}
	_, err = s.db.Exec(s.db.Rebind(`INSERT INTO void_reasons (label, is_active, sort_order) VALUES (?, ?, ?)`),
		r.Label, btoi(r.Active), r.SortOrder)
	return err
}

func (s *Service) applyVoidReasonDelete(payload json.RawMessage) error {
	var r struct {
		Label string `json:"label"`
	}
	if err := json.Unmarshal(payload, &r); err != nil {
		return err
	}
	_, err := s.db.Exec(s.db.Rebind(`DELETE FROM void_reasons WHERE label = ?`), r.Label)
	return err
}

func (s *Service) applyCategory(payload json.RawMessage) error {
	var cat struct {
		Name string `json:"name"`
		Slug string `json:"slug"`
	}
	if err := json.Unmarshal(payload, &cat); err != nil {
		return err
	}
	if cat.Slug == "" || cat.Name == "" {
		return fmt.Errorf("category event missing name/slug")
	}
	var id int64
	err := s.db.QueryRow(s.db.Rebind(`SELECT id FROM categories WHERE slug = ?`), cat.Slug).Scan(&id)
	if err == nil {
		_, err = s.db.Exec(s.db.Rebind(`UPDATE categories SET name = ? WHERE id = ?`), cat.Name, id)
		return err
	}
	if err != sql.ErrNoRows {
		return err
	}
	_, err = s.db.Exec(s.db.Rebind(`INSERT INTO categories (name, slug, sort_order) VALUES (?, ?, (SELECT COALESCE(MAX(sort_order),0)+1 FROM categories))`), cat.Name, cat.Slug)
	return err
}

func (s *Service) applyCategoryDelete(payload json.RawMessage) error {
	var cat struct {
		Slug string `json:"slug"`
	}
	if err := json.Unmarshal(payload, &cat); err != nil {
		return err
	}
	var count int
	if err := s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM products WHERE category_id = (SELECT id FROM categories WHERE slug = ?)`), cat.Slug).Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return nil // local products reference it — keep the category
	}
	_, err := s.db.Exec(s.db.Rebind(`DELETE FROM categories WHERE slug = ?`), cat.Slug)
	return err
}

func (s *Service) applyProduct(payload json.RawMessage) error {
	var pr struct {
		UID           string `json:"uid"` // v34 stable identity ("" from older tills)
		SKU           string `json:"sku"`
		Barcode       string `json:"barcode"`
		Name          string `json:"name"`
		CategorySlug  string `json:"categorySlug"`
		PriceCents    int64  `json:"priceCents"`
		CostCents     int64  `json:"costCents"`
		StockQtyMilli int64  `json:"stockQtyMilli"`
		StockSet      bool   `json:"stockSet"`
		TrackStock    bool   `json:"trackStock"`
		Active        bool   `json:"active"`
		IsGiftCard    bool   `json:"isGiftCard"`
		Wholesale     int64  `json:"wholesalePriceCents"`
		LowStock      int    `json:"lowStockUnits"`
		UpdatedAt     string `json:"updatedAt"`
		// v1.11 (pointers: an older till's event without them keeps ours)
		EtimsTaxType *string `json:"etimsTaxType"`
		EtimsClsCd   *string `json:"etimsClsCd"`
		// v1.15 (nil from an older till: keep ours)
		Units *[]syncedUnit `json:"units"`
		// v1.19 sizes and colours (nil from an older till: keep ours)
		VariantGroup  *string `json:"variantGroup"`
		VariantName   string  `json:"variantName"`
		VariantSize   string  `json:"variantSize"`
		VariantColour string  `json:"variantColour"`
	}
	if err := json.Unmarshal(payload, &pr); err != nil {
		return err
	}
	if pr.SKU == "" && pr.Barcode == "" {
		return fmt.Errorf("product event has no sku/barcode")
	}
	// Resolve category by slug (create on demand — categories sync first).
	var catID int64
	if pr.CategorySlug != "" {
		err := s.db.QueryRow(s.db.Rebind(`SELECT id FROM categories WHERE slug = ?`), pr.CategorySlug).Scan(&catID)
		if err != nil {
			s.db.Exec(s.db.Rebind(`INSERT INTO categories (name, slug) VALUES (?, ?)`), pr.CategorySlug, pr.CategorySlug)
			s.db.QueryRow(s.db.Rebind(`SELECT id FROM categories WHERE slug = ?`), pr.CategorySlug).Scan(&catID)
		}
	}
	if catID == 0 {
		s.db.QueryRow(`SELECT id FROM categories ORDER BY sort_order, id LIMIT 1`).Scan(&catID)
	}
	if pr.UpdatedAt != "" {
		pr.UpdatedAt = s.observeStamp(pr.UpdatedAt) // M3: HLC + future clamp
	}
	localID, localUID, err := s.lookupProductTx(s.db, pr.UID, pr.SKU, pr.Barcode)
	if err == nil {
		var localUpdated, localSKU string
		s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(updated_at,''), COALESCE(sku,'') FROM products WHERE id = ?`), localID).Scan(&localUpdated, &localSKU)
		// Two uids for one SKU (minted before either till synced it):
		// both tills keep the smaller one and converge.
		if localUID == "" && pr.UID != "" {
			s.db.Exec(s.db.Rebind(`UPDATE products SET uid = ? WHERE id = ?`), pr.UID, localID) // first link
		}
		// LWW on catalog fields; stock only when explicitly set (admin edit).
		if pr.UpdatedAt != "" && localUpdated != "" && pr.UpdatedAt < localUpdated {
			// v1.19: our row is newer, but if it isn't filed under its
			// product yet (this till was on an older version), file it.
			if pr.VariantGroup != nil && *pr.VariantGroup != "" {
				if v, _, err := s.variantOf(localID); err == nil && v.group == "" {
					s.applySyncedVariant(localID, *pr.VariantGroup, pr.VariantName, pr.VariantSize, pr.VariantColour)
				}
			}
			return nil // stale
		}
		// M2: matched by uid, a different SKU is a rename on the origin.
		sku := localSKU
		if pr.SKU != "" && pr.SKU != localSKU {
			sku = pr.SKU
		}
		if _, err := s.db.Exec(s.db.Rebind(`
                        UPDATE products SET sku = ?, barcode = ?, name = ?, category_id = ?, price_cents = ?, cost_cents = ?,
                                track_stock = ?, is_active = ?, is_gift_card = ?, wholesale_price_cents = ?, low_stock_units = ?, updated_at = ?
                        WHERE id = ?`),
			sku, pr.Barcode, pr.Name, catID, pr.PriceCents, pr.CostCents, btoi(pr.TrackStock), btoi(pr.Active), btoi(pr.IsGiftCard), pr.Wholesale, pr.LowStock, pr.UpdatedAt, localID); err != nil {
			return err
		}
		s.applyEtimsFields(localID, pr.EtimsTaxType, pr.EtimsClsCd)
		if pr.Units != nil {
			s.applySyncedUnits(localID, *pr.Units)
		}
		if pr.VariantGroup != nil {
			if !s.applySyncedVariant(localID, *pr.VariantGroup, pr.VariantName, pr.VariantSize, pr.VariantColour) && pr.UpdatedAt != "" {
				// The sender doesn't know this is one size of a product (it
				// got it while on an older version): tell it.
				s.emitProduct(localID, false, pr.UpdatedAt)
			}
		}
		if pr.StockSet {
			_, err = s.db.Exec(s.db.Rebind(`UPDATE products SET stock_qty_milli = ?, stock_qty = ? / 1000 WHERE id = ?`), pr.StockQtyMilli, pr.StockQtyMilli, localID)
		}
		return err
	}
	if err != sql.ErrNoRows {
		return err
	}
	sku := pr.SKU
	if sku == "" {
		sku = "SKU-SYNC-" + randToken(6) // 48-bit token: a collision here would dead-letter the event
	}
	_, err = s.db.Exec(s.db.Rebind(`
                INSERT INTO products (sku, barcode, name, category_id, price_cents, cost_cents, stock_qty_milli, track_stock, is_active, is_gift_card, wholesale_price_cents, low_stock_units, updated_at, uid)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
		sku, pr.Barcode, pr.Name, catID, pr.PriceCents, pr.CostCents, pr.StockQtyMilli, btoi(pr.TrackStock), btoi(pr.Active), btoi(pr.IsGiftCard), pr.Wholesale, pr.LowStock, pr.UpdatedAt, orRandomUID(pr.UID, "p:"))
	if err == nil {
		var id int64
		if s.db.QueryRow(s.db.Rebind(`SELECT id FROM products WHERE sku = ?`), sku).Scan(&id) == nil {
			s.applyEtimsFields(id, pr.EtimsTaxType, pr.EtimsClsCd)
			if pr.Units != nil {
				s.applySyncedUnits(id, *pr.Units)
			}
			if pr.VariantGroup != nil {
				s.applySyncedVariant(id, *pr.VariantGroup, pr.VariantName, pr.VariantSize, pr.VariantColour)
			}
		}
	}
	return err
}

// applyEtimsFields stores synced KRA fields, validated like a local edit.
func (s *Service) applyEtimsFields(id int64, taxType, clsCd *string) {
	if taxType != nil {
		t := strings.ToUpper(strings.TrimSpace(*taxType))
		if t == "" || validTaxType(t) {
			_, _ = s.db.Exec(s.db.Rebind(`UPDATE products SET etims_tax_type = ? WHERE id = ?`), t, id)
		}
	}
	if clsCd != nil {
		c := strings.TrimSpace(*clsCd)
		ok := len(c) <= 10
		for _, r := range c {
			if r < '0' || r > '9' {
				ok = false
			}
		}
		if ok {
			_, _ = s.db.Exec(s.db.Rebind(`UPDATE products SET etims_cls_cd = ? WHERE id = ?`), c, id)
		}
	}
}

func (s *Service) applyStockDelta(eventID int64, payload json.RawMessage) error {
	var d struct {
		UID        string `json:"uid"` // v34: survives a SKU rename
		SKU        string `json:"sku"`
		DeltaMilli int64  `json:"deltaMilli"`
	}
	if err := json.Unmarshal(payload, &d); err != nil {
		return err
	}
	if (d.SKU == "" && d.UID == "") || d.DeltaMilli == 0 {
		return nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Zero rows MUST be an error, not a silent success: a delta that
	// matches nothing (the SKU was renamed on another till while this one
	// was offline) has to land in dead-letter and retry until the rename
	// arrives — consuming it here would silently lose the movement.
	id, have, err := s.lookupProductTx(tx, d.UID, d.SKU, "")
	if err == sql.ErrNoRows {
		return fmt.Errorf("stock delta for unknown product %q (catalog not synced yet?)", d.SKU)
	} else if err != nil {
		return err
	}
	if have == "" && d.UID != "" {
		tx.Exec(s.db.Rebind(`UPDATE products SET uid = ? WHERE id = ?`), d.UID, id) // first link
	}
	if ok, err := s.claimSyncEventTx(tx, eventID); err != nil || !ok {
		return err // already applied (H1): nothing to do
	}
	// No clamp at zero (M1): deltas must commute, or tills that receive
	// the same movements in a different order never converge. A count
	// below zero is a real discrepancy for staff to see, not to hide.
	// updated_at is deliberately NOT stamped: the LWW clock belongs to
	// catalog edits only (an apply-time stamp made every remote sale
	// beat later local price edits on this device).
	if _, err := tx.Exec(s.db.Rebind(`
                UPDATE products SET stock_qty_milli = stock_qty_milli + ?, stock_qty = (stock_qty_milli + ?) / 1000 WHERE id = ?`),
		d.DeltaMilli, d.DeltaMilli, id); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Service) applyCustomer(payload json.RawMessage) error {
	var cu struct {
		UID         string `json:"uid"` // v34 stable identity ("" from older tills)
		Phone       string `json:"phone"`
		Name        string `json:"name"`
		Email       string `json:"email"`
		Notes       string `json:"notes"`
		CreditLimit int64  `json:"creditLimitCents"`
		Active      bool   `json:"active"`
		PriceTier   string `json:"priceTier"`
		UpdatedAt   string `json:"updatedAt"`
	}
	if err := json.Unmarshal(payload, &cu); err != nil {
		return err
	}
	if cu.Name == "" {
		return fmt.Errorf("customer event has no name")
	}
	if cu.UpdatedAt != "" {
		cu.UpdatedAt = s.observeStamp(cu.UpdatedAt) // M3: HLC + future clamp
	}
	id, localUID, err := s.lookupCustomerTx(s.db, cu.UID, cu.Phone, cu.Name)
	if err == nil {
		var updated, phone string
		s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(updated_at,''), COALESCE(phone,'') FROM customers WHERE id = ?`), id).Scan(&updated, &phone)
		if localUID == "" && cu.UID != "" {
			s.db.Exec(s.db.Rebind(`UPDATE customers SET uid = ? WHERE id = ?`), cu.UID, id) // first link
		}
		if cu.UpdatedAt != "" && updated != "" && cu.UpdatedAt < updated {
			return nil // stale
		}
		// M2: matched by uid, a different phone is a change on the origin
		// (an event never blanks a known phone).
		if cu.Phone != "" {
			phone = cu.Phone
		}
		_, err = s.db.Exec(s.db.Rebind(`
                        UPDATE customers SET name = ?, phone = ?, email = ?, notes = ?, credit_limit_cents = ?, is_active = ?, price_tier = ?, updated_at = ? WHERE id = ?`),
			cu.Name, phone, cu.Email, cu.Notes, cu.CreditLimit, btoi(cu.Active), tierOrRetail(cu.PriceTier), cu.UpdatedAt, id)
		return err
	}
	if err != sql.ErrNoRows {
		return err
	}
	_, err = s.db.Exec(s.db.Rebind(`
                INSERT INTO customers (name, phone, email, notes, credit_limit_cents, is_active, price_tier, updated_at, uid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
		cu.Name, cu.Phone, cu.Email, cu.Notes, cu.CreditLimit, btoi(cu.Active), tierOrRetail(cu.PriceTier), cu.UpdatedAt, orRandomUID(cu.UID, "c:"))
	return err
}

func (s *Service) applyLedger(eventID int64, payload json.RawMessage) error {
	var le struct {
		Phone     string `json:"phone"`
		Name      string `json:"name"`
		Kind      string `json:"kind"`
		Amount    int64  `json:"amountCents"`
		Points    int64  `json:"pointsDelta"`
		Note      string `json:"note"`
		CreatedAt string `json:"createdAt"`
		// v34 (absent from older tills)
		CustomerUID string `json:"customerUid"`
		LedgerUUID  string `json:"ledgerUuid"`
		OrderUUID   string `json:"orderClientUuid"`
	}
	if err := json.Unmarshal(payload, &le); err != nil {
		return err
	}
	if le.Phone == "" && le.Name == "" && le.CustomerUID == "" {
		return fmt.Errorf("ledger event has no customer key")
	}
	if voidReversalNotes[le.Note] {
		// An older till's backfill re-emitting its void reversals: this
		// till already recomputed them from the void event (C2).
		return nil
	}
	// One transaction for the whole move (H1): customer resolution, the
	// balance update, the ledger row and the exactly-once claim commit
	// together — a failure anywhere leaves no half-applied balance for a
	// dead-letter retry to move a second time.
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if ok, err := s.claimSyncEventTx(tx, eventID); err != nil || !ok {
		return err
	}
	if le.LedgerUUID != "" {
		var n int
		if err := tx.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM customer_ledger WHERE client_uuid = ?`), le.LedgerUUID).Scan(&n); err != nil {
			return err
		}
		if n > 0 {
			return tx.Commit() // this movement is already on the books (C1)
		}
	}
	if le.LedgerUUID == "" {
		le.LedgerUUID = legacyLedgerKey(le.Kind, le.Phone, le.Name, le.Amount, le.Points, le.Note)
		if le.LedgerUUID != "" {
			var n int
			tx.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM customer_ledger WHERE client_uuid = ?`), le.LedgerUUID).Scan(&n)
			if n > 0 {
				return tx.Commit() // an older till emitted this settle/refund twice (C1)
			}
		}
	}
	custID, haveUID, err := s.lookupCustomerTx(tx, le.CustomerUID, le.Phone, le.Name)
	if err == sql.ErrNoRows {
		// Customer row hasn't landed yet (or was captured on a device whose
		// customer event is still behind this one). Create the identity now —
		// an unknown customer must NOT dead-letter the money movement; the
		// customer upsert event arrives behind it and fills in the rest.
		name := le.Name
		if name == "" {
			name = "Customer " + le.Phone
		}
		ins, ierr := tx.Exec(s.db.Rebind(`INSERT INTO customers (name, phone, balance_cents, loyalty_points, updated_at, uid) VALUES (?, ?, 0, 0, ?, ?)`),
			name, le.Phone, nowStamp(), orRandomUID(le.CustomerUID, "c:"))
		if ierr != nil {
			return ierr
		}
		custID, _ = ins.LastInsertId()
	} else if err != nil {
		return err
	} else if haveUID == "" && le.CustomerUID != "" {
		tx.Exec(s.db.Rebind(`UPDATE customers SET uid = ? WHERE id = ?`), le.CustomerUID, custID) // first link
	}
	// L4: link the row to the local copy of its order (when it is here),
	// so a later synced void finds the points this sale earned.
	var orderID int64
	if le.OrderUUID != "" {
		tx.QueryRow(s.db.Rebind(`SELECT id FROM orders WHERE client_uuid = ?`), le.OrderUUID).Scan(&orderID)
	}
	balAfter, err := applyLedgerBalanceTx(tx, s.db.Rebind, custID, le.Kind, le.Amount, le.Points)
	if err != nil {
		return err
	}
	// synced_at = 'remote': a received movement is never re-emitted.
	if err := insertLedgerRowTx(tx, s.db.Rebind, custID, orderID, le.Kind, le.Amount, le.Points, le.Note, 0, balAfter,
		ledgerMeta{uuid: le.LedgerUUID, createdAt: le.CreatedAt, syncedAt: "remote"}); err != nil {
		return err
	}
	return tx.Commit()
}

// orderEvent is the wire form of a synced order.

// orderEventItem is one sold line in an order event.
type orderEventItem struct {
	SKU       string `json:"sku"`
	Name      string `json:"name"`
	QtyMilli  int64  `json:"qtyMilli"`
	UnitPrice int64  `json:"unitPriceCents"`
	LineTotal int64  `json:"lineTotalCents"`
	CostCents int64  `json:"costCents"` // v1.7.0: unit cost snapshot at sale time
	// v1.14: per-line VAT and what was actually paid for the line (after
	// discount and points), so a return or credit note on ANY till uses
	// the same figures as the till that sold it. Absent from older tills.
	TaxType   string  `json:"taxType,omitempty"`
	TaxRate   float64 `json:"taxRate,omitempty"`
	TaxCents  int64   `json:"taxCents,omitempty"`
	PaidCents int64   `json:"paidCents,omitempty"`
	// v1.15: the pack the line was sold as (empty for a plain line).
	UnitName        string `json:"unitName,omitempty"`
	UnitFactorMilli int64  `json:"unitFactorMilli,omitempty"`
	UnitQtyMilli    int64  `json:"unitQtyMilli,omitempty"`
}

type orderEvent struct {
	ClientUUID     string  `json:"clientUuid"`
	DeviceID       string  `json:"deviceId"`
	Number         string  `json:"number"`
	Status         string  `json:"status"`
	SubtotalCents  int64   `json:"subtotalCents"`
	DiscountCents  int64   `json:"discountCents"`
	DiscountLabel  string  `json:"discountLabel"`
	PointsRedeemed int64   `json:"pointsRedeemed"`
	TaxCents       int64   `json:"taxCents"`
	TotalCents     int64   `json:"totalCents"`
	TaxPercent     float64 `json:"taxPercent"`
	TaxIncluded    bool    `json:"taxIncluded"`
	CashierName    string  `json:"cashierName"`
	// v33: the seller's username on the origin till ("" from older tills).
	CashierUsername string `json:"cashierUsername,omitempty"`
	CustomerName    string `json:"customerName"`
	CustomerPhone   string `json:"customerPhone"`
	Note            string `json:"note"`
	BuyerPin        string `json:"buyerPin"`
	InvoiceNumber   string `json:"invoiceNumber"`
	CreatedAt       string `json:"createdAt"`
	PaidAt          string `json:"paidAt"`
	// v34: set on an order re-emitted after its void (backfill), so a
	// receiver that never got the void event still voids it.
	VoidedAt   string           `json:"voidedAt,omitempty"`
	VoidReason string           `json:"voidReason,omitempty"`
	Items      []orderEventItem `json:"items"`
	Payments   []struct {
		Method      string `json:"method"`
		Amount      int64  `json:"amountCents"`
		Status      string `json:"status"`
		Receipt     string `json:"mpesaReceipt"`
		Phone       string `json:"phone"`
		CreatedAt   string `json:"createdAt"`
		CompletedAt string `json:"completedAt"`
	} `json:"payments"`
}

func (s *Service) applyOrder(payload json.RawMessage) error {
	var oe orderEvent
	if err := json.Unmarshal(payload, &oe); err != nil {
		return err
	}
	if oe.ClientUUID == "" {
		return fmt.Errorf("order event missing clientUuid")
	}
	var existing int64
	err := s.db.QueryRow(s.db.Rebind(`SELECT id FROM orders WHERE client_uuid = ?`), oe.ClientUUID).Scan(&existing)
	if err == nil {
		// Known order: the only meaningful transition to replay is a
		// remote completion (PENDING → PAID, e.g. a tab settled or an
		// M-Pesa push finished on another till).
		var status string
		if err := s.db.QueryRow(`SELECT status FROM orders WHERE id = ?`, existing).Scan(&status); err != nil {
			return err
		}
		if status == models.OrderPending && oe.Status == models.OrderPaid {
			return s.remoteComplete(existing, oe)
		}
		return nil
	}
	if err != sql.ErrNoRows {
		return err
	}

	// Resolve the customer by phone (ids differ across devices).
	var custID int64
	if oe.CustomerPhone != "" {
		s.db.QueryRow(s.db.Rebind(`SELECT id FROM customers WHERE phone = ?`), oe.CustomerPhone).Scan(&custID)
	}

	// Order number collision (two tills allocated the same sequence):
	// suffix with a short device tag and retry until unique — a single
	// failed insert must never eat the order on this device.
	number := oe.Number
	for attempt := 0; ; attempt++ {
		var n int
		s.db.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM orders WHERE number = ?`), number).Scan(&n)
		if n == 0 {
			break
		}
		if attempt >= 8 {
			return fmt.Errorf("order number %s: cannot allocate a free suffix", oe.Number)
		}
		number = fmt.Sprintf("%s-%s", oe.Number, strings.ToUpper(randToken(2+attempt/3)))
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	taxInc := 0
	if oe.TaxIncluded {
		taxInc = 1
	}
	paidAt := oe.PaidAt
	status := oe.Status
	voidedOnArrival := status == models.OrderVoided
	if voidedOnArrival {
		// M4: the order arrives already voided (its void event was lost, or
		// is parked waiting for it). Insert it as it was before the void,
		// then run the void below exactly like a void event would — this
		// till applied the sale's stock deltas, and they must come back.
		status = models.OrderPending
		if paidAt != "" {
			status = models.OrderPaid
		}
	}
	// cashier_id is NOT NULL + FK to users(id) — the old hardwired 0 made
	// EVERY cross-device order insert fail (and the cursor still advanced,
	// silently dropping synced orders). Resolve a local user: the same
	// username when it exists here, else any local staff account.
	// v33: resolve by the origin's USERNAME first (CashierName is the
	// display name, which rarely equals a username — that miss is what
	// stamped every remote sale onto this machine's first account), and
	// keep the origin's display name on the row whatever we resolve.
	cashierID := s.resolveRemoteUserTx(tx, oe.CashierUsername, oe.CashierName, oe.DeviceID)
	res, err := tx.Exec(s.db.Rebind(`
                INSERT INTO orders (number, status, subtotal_cents, tax_cents, total_cents, tax_percent, tax_included,
                        discount_cents, discount_label, points_redeemed, cashier_id, cashier_name, customer_name, note, client_uuid, created_at, paid_at, customer_id, buyer_pin, invoice_number, device_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
		number, status, oe.SubtotalCents, oe.TaxCents, oe.TotalCents, oe.TaxPercent, taxInc,
		oe.DiscountCents, oe.DiscountLabel, oe.PointsRedeemed, cashierID, oe.CashierName, oe.CustomerName, oe.Note, oe.ClientUUID, oe.CreatedAt, paidAt, custID, oe.BuyerPin, oe.InvoiceNumber, oe.DeviceID)
	if err != nil {
		return err
	}
	orderID, _ := res.LastInsertId()
	// Stock does NOT move here: the checkout already emitted per-line
	// stock-delta events (the canonical movers — they are applied exactly
	// once via sync_applied). Deducting inline as well would move stock
	// twice on every receiving device.
	for _, it := range oe.Items {
		var pid int64
		if it.SKU != "" {
			s.db.QueryRow(s.db.Rebind(`SELECT id FROM products WHERE sku = ?`), it.SKU).Scan(&pid)
		}
		if _, err := tx.Exec(s.db.Rebind(`
                        INSERT INTO order_items (order_id, product_id, name, sku, qty_milli, qty, unit_price_cents, line_total_cents, cost_cents, tax_type, tax_rate, tax_cents, paid_cents,
                                unit_name, unit_factor_milli, unit_qty_milli)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
			orderID, pid, it.Name, it.SKU, it.QtyMilli, it.QtyMilli/1000, it.UnitPrice, it.LineTotal, it.CostCents, it.TaxType, it.TaxRate, it.TaxCents, it.PaidCents,
			it.UnitName, it.UnitFactorMilli, it.UnitQtyMilli); err != nil {
			return err
		}
	}
	for _, pm := range oe.Payments {
		if _, err := tx.Exec(s.db.Rebind(`
                        INSERT INTO payments (order_id, method, mode, amount_cents, status, phone, mpesa_receipt, created_at, completed_at)
                        VALUES (?, ?, '', ?, ?, ?, ?, ?, ?)`),
			orderID, pm.Method, pm.Amount, pm.Status, pm.Phone, pm.Receipt, pm.CreatedAt, pm.CompletedAt); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.broadcast(EventOrderCreated, map[string]any{"number": number, "synced": true})
	if voidedOnArrival {
		reason := oe.VoidReason
		if reason == "" {
			reason = "voided on the till that made the sale"
		}
		raw, _ := json.Marshal(map[string]any{"orderClientUuid": oe.ClientUUID, "voidedAt": oe.VoidedAt, "reason": reason})
		return s.applyVoid(raw)
	}
	return nil
}

// remoteComplete replays a remote PENDING→PAID transition: adopt the
// completed payments exactly once. A receiver does not touch stock (the
// checkout's per-line deltas already moved it); the ORIGIN deducts here,
// because it moves its own async orders' stock only at completion (C3).

func (s *Service) remoteComplete(orderID int64, oe orderEvent) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.Exec(`UPDATE orders SET status = 'PAID', paid_at = ? WHERE id = ? AND status = 'PENDING'`,
		oe.PaidAt, orderID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil // someone else completed it first
	}
	// C3: our own async order was completed on another till (a tab settled
	// there). We are the origin, so no stock delta ever moved this sale's
	// stock here — deduct it now, the way a local completion would.
	var device, number string
	tx.QueryRow(`SELECT COALESCE(device_id,''), COALESCE(number,'') FROM orders WHERE id = ?`, orderID).Scan(&device, &number)
	if s.isLocalOrigin(device) && s.teamOnV34() && !s.isRecoveredOrderTx(tx, orderID) {
		items, err := s.loadItemsTx(tx, orderID)
		if err != nil {
			return err
		}
		for _, it := range items {
			var track int
			tx.QueryRow(`SELECT COALESCE(track_stock,1) FROM products WHERE id = ?`, it.ProductID).Scan(&track)
			if track != 1 {
				continue
			}
			if _, err := tx.Exec(s.db.Rebind(`UPDATE products SET stock_qty_milli = stock_qty_milli - ?, stock_qty = (stock_qty_milli - ?) / 1000 WHERE id = ?`),
				it.QtyMilli, it.QtyMilli, it.ProductID); err != nil {
				return err
			}
			if err := recordStockMoveTx(s, tx, it.ProductID, -it.QtyMilli, models.MoveSale, number, "completed on another till", 0, "sync"); err != nil {
				return err
			}
		}
	}
	for _, pm := range oe.Payments {
		tx.Exec(s.db.Rebind(`UPDATE payments SET status = ?, completed_at = COALESCE(NULLIF(?,''), completed_at) WHERE order_id = ? AND method = ? AND status = 'PENDING'`),
			pm.Status, pm.CompletedAt, orderID, pm.Method)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if order, err := s.GetOrder(orderID); err == nil {
		s.broadcast(EventOrderPaid, orderBroadcastPayload(order))
	}
	return nil
}

func (s *Service) applyVoid(payload json.RawMessage) error {
	var v struct {
		OrderUUID   string `json:"orderClientUuid"`
		OrderNumber string `json:"orderNumber"`
		VoidedAt    string `json:"voidedAt"`
		Reason      string `json:"reason"`
	}
	if err := json.Unmarshal(payload, &v); err != nil {
		return err
	}
	var orderID int64
	var err error
	if v.OrderUUID != "" {
		err = s.db.QueryRow(s.db.Rebind(`SELECT id FROM orders WHERE client_uuid = ?`), v.OrderUUID).Scan(&orderID)
	} else if v.OrderNumber != "" {
		err = s.db.QueryRow(s.db.Rebind(`SELECT id FROM orders WHERE number = ?`), v.OrderNumber).Scan(&orderID)
	} else {
		return fmt.Errorf("void event has no order reference")
	}
	if err == sql.ErrNoRows {
		// M4: the order has not landed here yet (dead-lettered, or still
		// behind this event). Park the void for retry — consuming it would
		// leave a zombie PAID sale (revenue counted, stock never restored)
		// once the order arrives.
		return fmt.Errorf("void for order %s: order not synced yet", firstNonEmpty(v.OrderUUID, v.OrderNumber))
	} else if err != nil {
		return err
	}
	var status string
	if err := s.db.QueryRow(`SELECT status FROM orders WHERE id = ?`, orderID).Scan(&status); err != nil {
		return err
	}
	if status == models.OrderVoided {
		return nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.Exec(`UPDATE orders SET status = 'VOIDED', voided_at = ?, void_reason = ? WHERE id = ? AND status != 'VOIDED'`,
		v.VoidedAt, v.Reason, orderID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil
	}
	items, err := s.loadItemsTx(tx, orderID)
	if err != nil {
		return err
	}
	var device string
	tx.QueryRow(`SELECT COALESCE(device_id,'') FROM orders WHERE id = ?`, orderID).Scan(&device)
	// Restore stock for EVERY non-voided status, PENDING included: this
	// device (a receiver) applied the checkout's per-line stock deltas
	// regardless of when the money landed. Our OWN order voided on another
	// till restores only if it was PAID: the origin deducts async orders
	// at completion, so a pending one never left our stock (C3).
	// M7: an own order re-imported by restore recovery had its checkout
	// deltas re-applied as events, so it restores like a receiver.
	if s.isLocalOrigin(device) && status != models.OrderPaid && s.teamOnV34() && !s.isRecoveredOrderTx(tx, orderID) {
		items = nil
	}
	// Ledger rows written below are void reversals, recomputed by every
	// till from the void event: stamp them never-emit (C2).
	var ledgerMark int64
	tx.QueryRow(`SELECT COALESCE(MAX(id),0) FROM customer_ledger`).Scan(&ledgerMark)
	// Points EARNED on this sale, read before this void writes any rows
	// (the points refund below is also a positive loyalty row).
	var ptsEarned int64
	if status == models.OrderPaid {
		tx.QueryRow(s.db.Rebind(`SELECT COALESCE(SUM(points_delta),0) FROM customer_ledger
                        WHERE order_id = ? AND kind = ? AND points_delta > 0`), orderID, models.LedgerLoyalty).Scan(&ptsEarned)
	}
	for _, it := range items {
		var track int
		tx.QueryRow(`SELECT COALESCE(track_stock,1) FROM products WHERE id = ?`, it.ProductID).Scan(&track)
		if track != 1 {
			continue
		}
		if _, err := tx.Exec(s.db.Rebind(`UPDATE products SET stock_qty_milli = stock_qty_milli + ?, stock_qty = (stock_qty_milli + ?) / 1000 WHERE id = ?`), it.QtyMilli, it.QtyMilli, it.ProductID); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(`UPDATE payments SET status = 'VOIDED', result_desc = ? WHERE order_id = ? AND status IN ('PENDING','COMPLETED')`,
		"synced void: "+truncStr(v.Reason, 160), orderID); err != nil {
		return err
	}
	// Gift cards minted by this sale die with it (same rule as the local
	// Void — an ACTIVE code behind a vanished sale is free money).
	if status == models.OrderPaid {
		if _, err := tx.Exec(`UPDATE gift_cards SET status = 'VOID', remaining_cents = 0, redeemed_at = ? WHERE order_id = ? AND status = 'ACTIVE'`,
			nowStamp(), orderID); err != nil {
			return err
		}
	}
	// Reverse tab charges + refund points/credit (mirrors local Void).
	var custID, tabTotal int64
	var tabCount int
	if err := tx.QueryRow(`SELECT COALESCE(customer_id,0), total_cents FROM orders WHERE id = ?`, orderID).
		Scan(&custID, &tabTotal); err != nil {
		return err
	}
	if custID != 0 {
		tx.QueryRow(`SELECT COUNT(*) FROM payments WHERE order_id = ? AND method = 'account'`, orderID).Scan(&tabCount)
		if tabCount > 0 {
			if err := recordLedgerTx(tx, s.db.Rebind, custID, orderID, models.LedgerAdjust, -tabTotal, 0, "void reversal (synced)", 0); err != nil {
				return err
			}
		}
		var pts int64
		tx.QueryRow(`SELECT COALESCE(points_redeemed,0) FROM orders WHERE id = ?`, orderID).Scan(&pts)
		if pts > 0 {
			if err := recordLedgerTx(tx, s.db.Rebind, custID, orderID, models.LedgerLoyalty, 0, pts, "points refund (synced void)", 0); err != nil {
				return err
			}
		}
		// Refund the store credit this sale spent. The flip above set
		// every PENDING/COMPLETED leg to VOIDED but left amount_cents
		// intact — sum the VOIDED credit legs (the old PENDING/COMPLETED
		// filter always read 0 after the flip, silently confiscating
		// the customer's prepaid credit on every synced void).
		var creditUsed int64
		tx.QueryRow(`SELECT COALESCE(SUM(amount_cents),0) FROM payments WHERE order_id = ? AND method = 'credit' AND status = 'VOIDED'`, orderID).Scan(&creditUsed)
		if creditUsed > 0 {
			if err := recordLedgerTx(tx, s.db.Rebind, custID, orderID, models.LedgerCreditTopup, creditUsed, 0, "store credit refund (synced void)", 0); err != nil {
				return err
			}
		}
		// Reverse the loyalty points EARNED on this PAID order — the
		// local Void() does this (orders.go) but applyVoid never did,
		// so every synced void of a paid sale minted phantom points
		// fleet-wide (the earn row arrives via emitLedgerForOrder,
		// the reversal was simply missing here). Only positive earn
		// entries are reversed; redemptions are refunded above.
		if status == models.OrderPaid {
			if ptsEarned > 0 {
				if err := recordLedgerTx(tx, s.db.Rebind, custID, orderID, models.LedgerLoyalty,
					0, -ptsEarned, "loyalty reversal (synced void)", 0); err != nil {
					return err
				}
			}
		}
	}
	if _, err := tx.Exec(s.db.Rebind(`UPDATE customer_ledger SET synced_at = 'void' WHERE order_id = ? AND id > ? AND COALESCE(synced_at,'') = ''`),
		orderID, ledgerMark); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if order, err := s.GetOrder(orderID); err == nil {
		s.broadcast(EventOrderVoided, orderBroadcastPayload(order))
	}
	return nil
}

func (s *Service) applyDesign(payload json.RawMessage) error {
	var dj struct {
		Title        string `json:"title"`
		ProductName  string `json:"productName"`
		CustomerName string `json:"customerName"`
		Notes        string `json:"notes"`
		Status       string `json:"status"`
		UpdatedAt    string `json:"updatedAt"`
	}
	if err := json.Unmarshal(payload, &dj); err != nil {
		return err
	}
	// Design jobs sync best-effort by (title, customer) — enough for the
	// production board to stay aligned without a global id.
	var id int64
	err := s.db.QueryRow(s.db.Rebind(`SELECT id FROM design_jobs WHERE title = ? AND customer_name = ?`),
		dj.Title, dj.CustomerName).Scan(&id)
	if err == nil {
		_, err = s.db.Exec(s.db.Rebind(`UPDATE design_jobs SET status = ?, notes = ?, updated_at = ? WHERE id = ?`),
			dj.Status, dj.Notes, dj.UpdatedAt, id)
		return err
	}
	if err != sql.ErrNoRows {
		return err
	}
	_, err = s.db.Exec(s.db.Rebind(`
                INSERT INTO design_jobs (title, product_name, customer_name, notes, status, created_by, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 'synced', ?, ?)`),
		dj.Title, dj.ProductName, dj.CustomerName, dj.Notes, dj.Status, dj.UpdatedAt, dj.UpdatedAt)
	return err
}

// applyShift replays a remote cash-drawer session: the shift appears in
// this device's history (admin visibility across tills), closes here when
// the owner device closes it, and never double-applies (client_uuid is
// the replay key, exactly like orders). The username resolves to a local
// user with the SAME fallback applyOrder uses for cashiers, so the X/Z
// report window lands on the same user the synced orders are attributed
// to. Replay of a close on an already-closed local copy is a no-op.

func (s *Service) applyShift(payload json.RawMessage) error {
	var ev struct {
		ClientUUID   string `json:"clientUuid"`
		UserName     string `json:"userName"`
		FullName     string `json:"fullName"` // v34 ("" from older tills)
		DeviceID     string `json:"deviceId"`
		OpeningFloat int64  `json:"openingFloatCents"`
		Expected     int64  `json:"expectedCents"`
		Counted      int64  `json:"countedCents"`
		Variance     int64  `json:"varianceCents"`
		OpenedAt     string `json:"openedAt"`
		ClosedAt     string `json:"closedAt"`
		CountDetail  string `json:"countDetail"` // v1.15 ("" from older tills)
		SignoffBy    string `json:"signoffBy"`
		CloseNote    string `json:"closeNote"`
	}
	if err := json.Unmarshal(payload, &ev); err != nil {
		return err
	}
	if ev.ClientUUID == "" {
		return fmt.Errorf("shift event missing clientUuid")
	}
	var existing int64
	var localClosed string
	err := s.db.QueryRow(s.db.Rebind(`SELECT id, COALESCE(closed_at,'') FROM shifts WHERE client_uuid = ?`),
		ev.ClientUUID).Scan(&existing, &localClosed)
	if err == nil {
		// Known shift: the only meaningful replay is the remote close.
		if localClosed == "" && ev.ClosedAt != "" {
			_, err = s.db.Exec(s.db.Rebind(`UPDATE shifts SET expected_cents = ?, counted_cents = ?, variance_cents = ?, closed_at = ?,
                                count_detail = ?, signoff_by = ?, close_note = ?
                                WHERE id = ? AND closed_at = ''`),
				ev.Expected, ev.Counted, ev.Variance, ev.ClosedAt, ev.CountDetail, ev.SignoffBy, ev.CloseNote, existing)
			if err != nil {
				return err
			}
			if sh, err := s.GetShift(existing); err == nil {
				s.broadcast(EventShiftUpdate, sh)
			}
		}
		return nil
	}
	if err != sql.ErrNoRows {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	uid := s.resolveRemoteUserTx(tx, ev.UserName, ev.FullName, ev.DeviceID)
	if uid == 0 {
		// A shift with no user to attribute to is still worth keeping
		// (the drawer math is real money) — but users.id is NOT NULL,
		// so mirror applyOrder's fallback contract: at least one user
		// always exists on a booted box.
		return fmt.Errorf("shift %s: no local user to attribute to", ev.ClientUUID)
	}
	if _, err := tx.Exec(s.db.Rebind(`
                INSERT INTO shifts (user_id, opening_float_cents, expected_cents, counted_cents, variance_cents, opened_at, closed_at, client_uuid,
                        count_detail, signoff_by, close_note)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
		uid, ev.OpeningFloat, ev.Expected, ev.Counted, ev.Variance, ev.OpenedAt, ev.ClosedAt, ev.ClientUUID,
		ev.CountDetail, ev.SignoffBy, ev.CloseNote); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.broadcast(EventShiftUpdate, map[string]any{"synced": true, "userName": ev.UserName})
	return nil
}

// applyReturn records a remote return. Deliberately money- and stock-silent:
// the emitting till already restocked and (maybe) refunded — here we only
// mirror the document so the Orders page shows the RET- against the sale.
// Stock arrives via product events; store-credit via the ledger event.
func (s *Service) applyReturn(payload json.RawMessage) error {
	var ev struct {
		ClientUUID      string           `json:"clientUuid"`
		Number          string           `json:"number"`
		OrderNumber     string           `json:"orderNumber"`
		OrderClientUUID string           `json:"orderClientUuid"`
		TotalCents      int64            `json:"totalCents"`
		Method          string           `json:"method"`
		Reason          string           `json:"reason"`
		CreatedByName   string           `json:"createdByName"`
		CreatedAt       string           `json:"createdAt"`
		Items           []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(payload, &ev); err != nil {
		return err
	}
	if ev.ClientUUID == "" {
		return fmt.Errorf("return event missing clientUuid")
	}
	var existing int64
	err := s.db.QueryRow(s.db.Rebind(`SELECT id FROM returns WHERE client_uuid = ?`), ev.ClientUUID).Scan(&existing)
	if err == nil {
		return nil // replay
	}
	if err != sql.ErrNoRows {
		return err
	}
	// Resolve the source order: client_uuid first (stable cross-till),
	// number as fallback (single-till shops mint globally unique numbers).
	var orderID int64
	if ev.OrderClientUUID != "" {
		s.db.QueryRow(s.db.Rebind(`SELECT id FROM orders WHERE client_uuid = ?`), ev.OrderClientUUID).Scan(&orderID)
	}
	if orderID == 0 && ev.OrderNumber != "" {
		s.db.QueryRow(s.db.Rebind(`SELECT id FROM orders WHERE number = ?`), ev.OrderNumber).Scan(&orderID)
	}
	if orderID == 0 {
		// The sale event hasn't landed yet — retry until it does.
		return fmt.Errorf("return %s: source order %s not synced yet", ev.Number, ev.OrderNumber)
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.Exec(s.db.Rebind(`INSERT INTO returns
		(number, order_id, order_number, total_cents, method, reason, status, client_uuid, created_by, created_by_name, created_at)
		VALUES (?, ?, ?, ?, ?, ?, 'COMPLETED', ?, 0, ?, ?)`),
		ev.Number, orderID, ev.OrderNumber, ev.TotalCents, ev.Method, truncStr(ev.Reason, 300),
		ev.ClientUUID, ev.CreatedByName, ev.CreatedAt)
	if err != nil {
		return err
	}
	returnID, err := res.LastInsertId()
	if err != nil {
		return err
	}
	// Map each returned line onto THIS till's copy of the sale line: the
	// sender's order_item id means nothing here. Position first (same on
	// every till), then the first line with the same SKU (or name) that
	// still has quantity left. Reads go through tx: a second connection
	// while the tx is open deadlocks a single-connection pool.
	type localLine struct {
		id, productID, qty, left int64
		sku, name                string
	}
	var local []localLine
	lrows, err := tx.Query(s.db.Rebind(`SELECT oi.id, oi.product_id, oi.qty_milli, COALESCE(oi.sku,''), COALESCE(oi.name,''),
		oi.qty_milli - COALESCE((SELECT SUM(ri.qty_milli) FROM return_items ri WHERE ri.order_item_id = oi.id), 0)
		FROM order_items oi WHERE oi.order_id = ? ORDER BY oi.id`), orderID)
	if err != nil {
		return err
	}
	for lrows.Next() {
		var l localLine
		if err := lrows.Scan(&l.id, &l.productID, &l.qty, &l.sku, &l.name, &l.left); err != nil {
			lrows.Close()
			return err
		}
		local = append(local, l)
	}
	lrows.Close()
	if err := lrows.Err(); err != nil {
		return err
	}
	match := func(idx int64, hasIdx bool, sku, name string, qty int64) int {
		same := func(l localLine) bool {
			if sku != "" || l.sku != "" {
				return l.sku == sku
			}
			return l.name == name
		}
		if hasIdx && idx >= 0 && int(idx) < len(local) && same(local[idx]) && local[idx].left >= qty {
			return int(idx)
		}
		for i, l := range local {
			if same(l) && l.left >= qty {
				return i
			}
		}
		return -1
	}
	for _, it := range ev.Items {
		qty := asInt64(it["qtyMilli"])
		if qty <= 0 {
			continue
		}
		sku, _ := it["sku"].(string)
		name, _ := it["name"].(string)
		unit := asInt64(it["unitPriceCents"])
		lineTotal := asInt64(it["lineTotalCents"])
		rawIdx, hasIdx := it["lineIndex"]
		orderItemID, productID := int64(0), int64(0)
		if i := match(asInt64(rawIdx), hasIdx, sku, name, qty); i >= 0 {
			orderItemID, productID = local[i].id, local[i].productID
			local[i].left -= qty
		} else if sku != "" {
			tx.QueryRow(s.db.Rebind(`SELECT id FROM products WHERE sku = ?`), sku).Scan(&productID)
		}
		if _, err := tx.Exec(s.db.Rebind(`INSERT INTO return_items
			(return_id, order_item_id, product_id, name, sku, qty_milli, qty, unit_price_cents, line_total_cents)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
			returnID, orderItemID, productID, name, sku, qty, qty/1000, unit, lineTotal); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// applyExpense mirrors a remote expense. The type resolves by name
// (find-or-create) because type ids are per-till.
func (s *Service) applyExpense(payload json.RawMessage) error {
	var ev struct {
		ClientUUID    string `json:"clientUuid"`
		Number        string `json:"number"`
		TypeName      string `json:"typeName"`
		AmountCents   int64  `json:"amountCents"`
		Method        string `json:"method"`
		Reference     string `json:"reference"`
		Note          string `json:"note"`
		SpentOn       string `json:"spentOn"`
		CreatedByName string `json:"createdByName"`
		CreatedAt     string `json:"createdAt"`
	}
	if err := json.Unmarshal(payload, &ev); err != nil {
		return err
	}
	if ev.ClientUUID == "" {
		return fmt.Errorf("expense event missing clientUuid")
	}
	var existing int64
	err := s.db.QueryRow(s.db.Rebind(`SELECT id FROM expenses WHERE client_uuid = ?`), ev.ClientUUID).Scan(&existing)
	if err == nil {
		return nil // replay
	}
	if err != sql.ErrNoRows {
		return err
	}
	typeName := ev.TypeName
	if typeName == "" {
		typeName = "Other"
	}
	var typeID int64
	err = s.db.QueryRow(s.db.Rebind(`SELECT id FROM expense_types WHERE name = ?`), typeName).Scan(&typeID)
	if err == sql.ErrNoRows {
		ins, ierr := s.db.Exec(s.db.Rebind(`INSERT INTO expense_types (name) VALUES (?)`), typeName)
		if ierr != nil {
			return ierr
		}
		typeID, _ = ins.LastInsertId()
	} else if err != nil {
		return err
	}
	_, err = s.db.Exec(s.db.Rebind(`INSERT INTO expenses
		(number, expense_type_id, amount_cents, method, reference, note, spent_on, client_uuid, created_by, created_by_name, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`),
		ev.Number, typeID, ev.AmountCents, ev.Method, ev.Reference, ev.Note, ev.SpentOn,
		ev.ClientUUID, ev.CreatedByName, ev.CreatedAt)
	return err
}

// tierOrRetail normalises a synced price tier (empty/unknown = retail).
func tierOrRetail(t string) string {
	if t == "wholesale" {
		return "wholesale"
	}
	return "retail"
}
