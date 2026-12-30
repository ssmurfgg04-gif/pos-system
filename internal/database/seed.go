package database

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"posapp/internal/hash"
	"posapp/internal/models"
)

// DefaultSettings are the white-label defaults. Everything user-visible
// comes from here — zero hardcoded branding anywhere in the app.
// Secrets are masked by the settings API ("__SET__").
var DefaultSettings = map[string]string{
	"app_name":        "Point of Sale",
	"store_name":      "My Store",
	"store_address":   "",
	"store_phone":     "",
	"receipt_footer":  "Thank you for your business!",
	"currency_code":   "KES",
	"currency_symbol": "KES",
	"tax_percent":     "16",
	"tax_included":    "true",
	// v1.17: the rate to bring back when an owner switches "This shop
	// charges VAT" on again (switching it off sets tax_percent to 0).
	"vat_off_rate": "",
	// VAT for products that don't choose their own: "" = standard (B)
	// when the shop charges VAT. A, B, C, D or E (KRA's letters).
	"etims_default_tax": "",
	// Creative Divine blue — the design system's brand (frontend/src/index.css).
	// Green is reserved for success/payment confirmation, never brand accents.
	"brand_color":    "#0047ab",
	"brand_logo":     "",     // "1" when brand-logo.png is present
	"payment_mode":   "auto", // auto | stk | manual
	"till_number":    "",
	"paybill_number": "",
	// mpesa_env: manual (default — receipt-code entry, nothing completes
	// by itself) | mock. "mock" is tests/demos only: the desktop app
	// refuses mock unless ALLOW_MOCK_PAYMENTS=true (fake-money guard).
	// Real STK rides the KCB Buni cloud route; the direct Daraja
	// credential keys (consumer key/secret, shortcode, passkey,
	// callback URL) were removed in v1.4.4 — old DBs may still hold the
	// rows and are simply ignored.
	"mpesa_env":              "manual",
	"mpesa_mock_delay_ms":    "4000",
	"mpesa_mock_result_code": "0",
	// Buni (KCB M-Pesa Express) — the MAIN M-Pesa rail (v1.4.4: the only
	// one). Keys never live on the till: the cloud config row
	// buni_via_cloud switches the route on and the Edge Functions hold
	// the secrets. buni_enabled is the local kill-switch (default ON so
	// the vault row alone rolls it out; owners turn it off here to run
	// manual receipt entry only).
	"buni_enabled":        "true",
	"printer_target":      "", // chosen in Settings, Printer: tcp://IP:9100, winprint://NAME, serial://COM5?baud=9600 or file:///dev/usb/lp0
	"printer_width":       "80",
	"auto_print_receipts": "true",
	// v1.17: open the cash drawer when a sale takes cash (needs a printer
	// with the drawer plugged into it), and let a network printer that got
	// a new address from the router be found again by itself.
	"drawer_on_cash":    "true",
	"printer_auto_find": "true",
	// v1.11: how the KRA eTIMS QR prints: "image" (raster, works on every
	// printer that prints a logo) or "native" (the printer's QR command)
	"printer_qr_mode": "image",
	"receipt_logo":    "true", // print brand-logo.png atop receipts when present
	// eTIMS-ready invoice identity (P6): the business's own KRA PIN
	// prints on tax invoices; a per-order buyer PIN (customer's KRA PIN)
	// is captured at checkout when this is on file.
	"kra_pin":             "",
	"low_stock_threshold": "5",
	// v1.15.0: cash-up variance a cashier may close with on their own (0 = no limit).
	"cashup_variance_limit_cents": "0",
	// v1.15.0: most one customer may take on their tab while the till is offline (0 = off).
	"offline_tab_cap_cents": "200000",
	// v1.15.0: till-wide caps (0 = none); roles can set their own, the smaller wins.
	"discount_cap_pct":   "0",
	"writeoff_cap_cents": "0",
	// v1.15.0: shop-scale labels with the weight or price in the barcode.
	"scale_labels_enabled":       "false",
	"scale_label_formats":        "21IIIIIWWWWWC,22IIIIIPPPPPC",
	"scale_label_price_decimals": "0",
	// v1.15.0: a scale wired to THIS till (never synced): COM3, /dev/ttyUSB0.
	"scale_port":    "",
	"scale_baud":    "9600",
	"scale_request": "",
	// v1.15.0: lay-by — the smallest deposit, as a percent of the total.
	"layby_min_deposit_pct": "20",
	// v1.16: optional modules the owner switched off, comma-separated
	// (quotes, design, laybys, transfers, promotions, time, books). Empty
	// keeps every module on, so existing shops see no change. Only the
	// menu hides them; the server still enforces each permission.
	"modules_off":        "",
	"backup_auto":        "true",                   // daily 02:00 VACUUM INTO snapshot
	"backup_keep":        "7",                      // snapshots retained
	"onboarding_done":    "false",                  // guided first-run wizard completed
	"update_channel":     "stable",                 // stable | off (auto-update checks)
	"update_api_base":    "https://api.github.com", // overridable for tests
	"offsite_enabled":    "false",                  // encrypted push of each snapshot
	"offsite_endpoint":   "",                       // Supabase project URL, e.g. https://xyzcompany.supabase.co
	"offsite_bucket":     "",                       // private storage bucket (one project per shop)
	"offsite_secret_key": "",                       // SECRET — project service_role key, masked in API
	"offsite_prefix":     "",                       // defaults to OS hostname
	"offsite_keep":       "14",                     // remote copies retained (free tier is 500MB)
	"offsite_passphrase": "",                       // SECRET — encrypts snapshots; owner keeps a copy
	// v1.18: approved cloud tills save the encrypted copy through
	// LedgerPOS online (no key needed). "false" switches that off.
	"offsite_cloud_enabled": "true",
	// Loyalty program: earn 1 point per loyalty_earn_per_cents of paid
	// sales; a point is worth loyalty_point_cents when redeemed as
	// payment; redemption can cover at most loyalty_max_percent of an
	// order (the rest is cash/M-Pesa/tab/credit).
	"loyalty_enabled":        "true",
	"loyalty_earn_per_cents": "10000", // 1 pt / 100 KES
	"loyalty_point_cents":    "100",   // 1 pt = KES 1 off
	"loyalty_max_percent":    "50",    // points cover ≤50% of an order
	"credit_enabled":         "true",  // prepaid store credit feature toggle
	"crm_auto_capture":       "true",  // checkout links/creates CRM records from the sale phone
	"whatsapp_ready_note":    "",      // appended to ready-pickup WhatsApp drafts
	// WhatsApp receipts (v1.5.0): automatic-only. When a sale completes
	// as PAID, one job enqueues and a worker delivers the branded receipt
	// image (shop logo + sale details + thank-you caption) to the
	// customer's number through whapi.cloud — retries capped, failures
	// visible to the admin, never a cashier step. The key is a
	// SECRET (masked + encrypted at rest) and deliberately does NOT
	// team-sync — each till that completes sales needs its own.
	"whatsapp_auto_send": "true", // automatic receipts on paid sales (v1.5.0)
	"whatsapp_api_url":   "",     // hidden override; default = whapi.cloud
	"whatsapp_api_key":   "",     // SECRET — whapi.cloud token, masked in API
	// Team sync: links standalone tills through the shop's Supabase
	// project (same one offsite backups use). Secrets masked in API.
	"sync_enabled":     "false",
	"sync_endpoint":    "", // Supabase project URL
	"sync_service_key": "", // SECRET — service_role key
	"sync_team_code":   "", // short code shared by the team's devices
	// v1.12 timecards: normal week (Regulation of Wages (General) Order:
	// 52 hours) and the overtime multiplier (Employment Act: 1.5x).
	"timecard_weekly_hours":  "52",
	"timecard_overtime_rate": "1.5",
	// v1.12 accounting export (QuickBooks / Xero)
	"accounting_accounts":      "",           // JSON {key: {name, code}} over the built-in defaults
	"accounting_date_format":   "dd/mm/yyyy", // dd/mm/yyyy | mm/dd/yyyy | yyyy-mm-dd (match the books' region)
	"accounting_xero_tax_rate": "Tax Exempt", // Xero tax rate name on journal lines (VAT has its own line)
	// v1.12 promotions: SMS via the shop's own Africa's Talking account
	"sms_username":      "", // Africa's Talking app username ("sandbox" to test)
	"sms_api_key":       "", // secret
	"sms_sender_id":     "", // approved alphanumeric sender ID (blank = shared)
	"sms_env":           "production",
	"sms_api_url":       "", // override for tests / a reseller gateway
	"promo_quiet_start": "20:00",
	"promo_quiet_end":   "08:00",
	"promo_footer":      "To stop offers, tell us or call {phone}.",
	// Reminders to customers who owe. Automatic sending is off until the
	// owner turns it on (runtime key debt_auto_till names the till that sends).
	"debt_message":    "Hi {name}, this is {shop}. You still have {amount} to pay us. Please pay when you can. If you need more time, call {phone}. Thank you!",
	"debt_after_days": "30",
	"debt_every_days": "7",
	"debt_max_times":  "3",
}

type seedProduct struct {
	sku, barcode, name, category string
	price, cost, stock           int64 // stock is WHOLE UNITS (converted to milli on insert)
	track                        bool
	unit                         string // '' = 'pc'; weigh units default fraction on
	batches                      bool   // seed two demo lots with expiries
}

var seedCategories = []struct{ name, slug string }{
	{"T-Shirts", "tshirts"},
	{"Mugs & Bottles", "mugs-bottles"},
	{"Accessories", "accessories"},
	{"Services", "services"},
}

var seedProducts = []seedProduct{
	{"TS-001", "4001234500011", "Classic Cotton Tee, Black", "tshirts", 55000, 32000, 40, true, "", false},
	{"TS-002", "4001234500028", "Classic Cotton Tee, White", "tshirts", 55000, 32000, 35, true, "", false},
	{"TS-003", "4001234500035", "Premium Heavyweight Tee", "tshirts", 85000, 48000, 22, true, "", false},
	{"TS-004", "4001234500042", "Oversized Streetwear Tee", "tshirts", 90000, 52000, 18, true, "", false},
	{"MG-001", "4001234500059", "Ceramic Mug, 11oz", "mugs-bottles", 45000, 22000, 50, true, "", false},
	{"MG-002", "4001234500066", "Enamel Camping Mug", "mugs-bottles", 60000, 34000, 25, true, "", false},
	{"MG-003", "4001234500073", "Insulated Travel Tumbler", "mugs-bottles", 120000, 70000, 15, true, "", false},
	{"AC-001", "4001234500080", "Silicone Wristband", "accessories", 15000, 5000, 200, true, "", false},
	{"AC-002", "4001234500097", "Fabric Wristband", "accessories", 20000, 8000, 150, true, "", false},
	{"AC-003", "4001234500103", "Canvas Tote Bag", "accessories", 55000, 28000, 30, true, "", false},
	{"AC-004", "4001234500110", "Embroidered Cap", "accessories", 70000, 40000, 20, true, "", false},
	{"GD-001", "4001234500127", "Maize Flour, 1kg (scoop)", "accessories", 21000, 15000, 50, true, "kg", true},
	{"GD-002", "4001234500134", "Cooking Oil, per litre", "accessories", 35000, 26000, 20, true, "l", true},
	{"SV-001", "", "Custom Print Run, per design", "services", 25000, 0, 0, false, "", false},
	{"SV-002", "", "Artwork & Branding Setup", "services", 100000, 0, 0, false, "", false},
}

var seedUsers = []struct {
	username, fullName, password, pin, role string
}{
	{"admin", "System Admin", "admin123", "1234", "Admin"},
	{"cashier", "Cashier Demo", "cashier123", "2222", "Cashier"},
	{"designer", "Designer Demo", "designer123", "3333", "Designer"},
}

// Seed idempotently inserts defaults (roles, demo users, catalog, settings).
// It never overwrites existing rows — safe on every boot.
//
// Demo accounts (admin/cashier/designer with public passwords) are seeded
// ONLY when demoData is true (SEED_DEMO=true). Production boots start with
// ZERO users; the login screen offers first-run owner setup in that case.
// Existing databases were purged of unrotated demo accounts by migration
// v13 (safeguarded, journalled, rollback documented).
func (d *DB) Seed(demoData bool) error {
	if err := d.seedSettings(); err != nil {
		return fmt.Errorf("seed settings: %w", err)
	}
	if err := d.seedRoles(); err != nil {
		return fmt.Errorf("seed roles: %w", err)
	}
	if demoData {
		if err := d.seedUsers(); err != nil {
			return fmt.Errorf("seed users: %w", err)
		}
		if err := d.seedCatalog(); err != nil {
			return fmt.Errorf("seed catalog: %w", err)
		}
	}
	return nil
}

func (d *DB) seedSettings() error {
	ins := d.Rebind("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING")
	for k, v := range DefaultSettings {
		if _, err := d.Exec(ins, k, v); err != nil {
			return fmt.Errorf("setting %s: %w", k, err)
		}
	}
	// Random JWT secret on first boot (never hardcoded — fixes the
	// poinf-of-sales flaw). Persisted so restarts keep sessions valid.
	var secret string
	err := d.QueryRow(`SELECT value FROM settings WHERE key = 'jwt_secret'`).Scan(&secret)
	if err == sql.ErrNoRows || (err == nil && secret == "") {
		buf := make([]byte, 32)
		if _, err := rand.Read(buf); err != nil {
			return err
		}
		if _, err := d.Exec(ins, "jwt_secret", hex.EncodeToString(buf)); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	return nil
}

// backfillRolePerms unions the seeded permission set into same-named
// system roles (v3 migration — runs once, so later admin edits are safe).
func backfillRolePerms(d *DB, tx *sql.Tx) error {
	extra := map[string][]string{}
	for name, perms := range models.SeededRolePermissions {
		extra[name] = perms
	}
	return unionRolePerms(d, tx, extra)
}

// unionRolePerms merges extra permission sets into the saved permissions of
// system roles (matched by name). Never removes anything an admin added —
// union only, applied once per migration that calls it.
func unionRolePerms(d *DB, tx *sql.Tx, extra map[string][]string) error {
	rows, err := tx.Query(`SELECT id, name, permissions FROM roles WHERE is_system = 1`)
	if err != nil {
		return err
	}
	type roleRow struct {
		id    int
		name  string
		perms string
	}
	var list []roleRow
	for rows.Next() {
		var r roleRow
		if err := rows.Scan(&r.id, &r.name, &r.perms); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	rows.Close()
	for _, r := range list {
		want, ok := extra[r.name]
		if !ok {
			continue
		}
		var have []string
		if err := json.Unmarshal([]byte(r.perms), &have); err != nil {
			have = nil
		}
		set := map[string]bool{}
		for _, p := range have {
			set[p] = true
		}
		changed := false
		for _, p := range want {
			if !set[p] {
				set[p] = true
				have = append(have, p)
				changed = true
			}
		}
		if !changed {
			continue
		}
		merged, _ := json.Marshal(have)
		if _, err := tx.Exec(d.Rebind(`UPDATE roles SET permissions = ? WHERE id = ?`), string(merged), r.id); err != nil {
			return err
		}
	}
	return nil
}

func (d *DB) seedRoles() error {
	for name, perms := range models.SeededRolePermissions {
		jsonPerms, _ := json.Marshal(perms)
		desc := map[string]string{
			"Admin":      "Technical owner, full access to every module",
			"Owner":      "Business owner, full control of accounts, reports, settings and staff",
			"Cashier":    "Point of sale: checkout, manual M-Pesa entry, shifts",
			"Front Desk": "Run the floor: serve customers, take payment, delegate and track jobs",
			"Branding":   "Sell and produce branding jobs; hand work to designers",
			"Cyber":      "Sell and produce cyber-café jobs; hand work to designers",
			"Designer":   "Work the design board, only jobs assigned to you",
		}[name]
		if desc == "" {
			desc = "Staff role"
		}
		q := d.Rebind(`INSERT INTO roles (name, description, is_system, permissions)
                        SELECT ?, ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM roles WHERE name = ?)`)
		if _, err := d.Exec(q, name, desc, string(jsonPerms), name); err != nil {
			return err
		}
	}
	return nil
}

func (d *DB) seedUsers() error {
	for _, u := range seedUsers {
		pwHash, err := hash.Password(u.password)
		if err != nil {
			return err
		}
		pinHash, err := hash.Password(u.pin)
		if err != nil {
			return err
		}
		q := d.Rebind(`INSERT INTO users (username, full_name, password_hash, pin_hash, role_id, must_rotate)
                        SELECT ?, ?, ?, ?, (SELECT id FROM roles WHERE name = ?), 1
                        WHERE NOT EXISTS (SELECT 1 FROM users WHERE username = ?)`)
		if _, err := d.Exec(q, u.username, u.fullName, pwHash, pinHash, u.role, u.username); err != nil {
			return err
		}
	}
	return nil
}

// isValidUsername mirrors auth.ValidUsername (database cannot import auth —
// cycle — so the 10-line rule lives here too; keep them in sync).
func isValidUsername(u string) bool {
	if len(u) < 3 || len(u) > 32 {
		return false
	}
	for i := 0; i < len(u); i++ {
		c := u[i]
		ok := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' ||
			c == '.' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

// SeedShop provisions a fresh tenant: settings (with the shop's own name),
// roles, catalog, and exactly ONE admin holding chosen credentials
// (must_rotate = 0 — they just set them; no default passwords exist here).
func (d *DB) SeedShop(storeName, adminUser, adminPass string) error {
	if strings.TrimSpace(storeName) == "" || len(storeName) > 80 {
		return fmt.Errorf("shop name required (max 80)")
	}
	if !isValidUsername(adminUser) {
		return fmt.Errorf("admin username must be 3-32 letters, digits, dot, underscore, or hyphen")
	}
	if len(adminPass) < 6 || len(adminPass) > 128 {
		return fmt.Errorf("admin password must be 6-128 characters")
	}
	if err := d.seedSettings(); err != nil {
		return fmt.Errorf("seed settings: %w", err)
	}
	if _, err := d.Exec(d.Rebind(`UPDATE settings SET value = ? WHERE key = 'store_name'`),
		strings.TrimSpace(storeName)); err != nil {
		return fmt.Errorf("store name: %w", err)
	}
	if err := d.seedRoles(); err != nil {
		return fmt.Errorf("seed roles: %w", err)
	}
	// v1.9: a real new shop starts EMPTY. Seeding the demo print-shop
	// catalog here put another shop's T-shirts, hoodies, stock counts and
	// expiry batches into every signup — it looked like shop 1's data had
	// leaked in. The demo catalog stays opt-in (Seed with SEED_DEMO=true).
	// One neutral category so the owner can add a product immediately.
	if _, err := d.Exec(d.Rebind(`INSERT INTO categories (name, slug, sort_order)
                SELECT 'General', 'general', 0 WHERE NOT EXISTS (SELECT 1 FROM categories)`)); err != nil {
		return fmt.Errorf("seed category: %w", err)
	}
	pwHash, err := hash.Password(adminPass)
	if err != nil {
		return err
	}
	q := d.Rebind(`INSERT INTO users (username, full_name, password_hash, pin_hash, role_id, must_rotate)
                SELECT ?, ?, ?, '', (SELECT id FROM roles WHERE name = 'Admin'), 0
                WHERE NOT EXISTS (SELECT 1 FROM users WHERE username = ?)`)
	if _, err := d.Exec(q, strings.TrimSpace(adminUser), strings.TrimSpace(adminUser),
		pwHash, strings.TrimSpace(adminUser)); err != nil {
		return err
	}
	return nil
}

func (d *DB) seedCatalog() error {
	insCat := d.Rebind(`INSERT INTO categories (name, slug, sort_order)
                SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM categories WHERE slug = ?)`)
	for i, c := range seedCategories {
		if _, err := d.Exec(insCat, c.name, c.slug, i, c.slug); err != nil {
			return err
		}
	}
	// category_id resolved via subquery on slug (the v1 bug fix — never
	// assume a specific autoincrement value).
	insProd := d.Rebind(d.seedProductsInsert())
	for _, p := range seedProducts {
		track := 0
		if p.track {
			track = 1
		}
		unit := p.unit
		if unit == "" {
			unit = "pc"
		}
		fraction := 0
		if models.UnitFractionDefault(unit) {
			fraction = 1
		}
		batches := 0
		if p.batches {
			batches = 1
		}
		if d.hasColumn("products", "stock_qty_milli") {
			if _, err := d.Exec(insProd, p.sku, p.barcode, p.name, p.category, p.price, p.cost, p.stock*1000, p.stock, track, unit, fraction, batches, p.sku); err != nil {
				return err
			}
		} else {
			if _, err := d.Exec(insProd, p.sku, p.barcode, p.name, p.category, p.price, p.cost, p.stock, track, p.sku); err != nil {
				return err
			}
		}
	}
	if err := d.backfillStockOpenings(); err != nil {
		return err
	}
	// v1.8.0 demo lots: the two weighable goods-in products start with two
	// dated batches each so the FEFO allocator and the expiry report have
	// something honest to show on a fresh demo box.
	if err := d.seedDemoBatches(); err != nil {
		return err
	}
	return nil
}

// backfillStockOpenings anchors the v1.6.3 stock ledger at the current
// quantity for every tracked product that has no ledger row yet. Idempotent:
// runs after migration v22 AND after catalog seeding (a fresh demo database
// seeds products AFTER migrations, so the migration backfill saw zero rows).
func (d *DB) backfillStockOpenings() error {
	// Column names depend on which side of the v27 milli migration the
	// database sits on: pre-update snapshot tests seed an OLD schema
	// (whole-unit columns) and migrate afterwards, so probe first.
	useMilli := true
	rows, err := d.Query("PRAGMA table_info(stock_movements)")
	if err == nil {
		useMilli = false
		for rows.Next() {
			var cid int
			var name, ctype string
			var notNull, pk int
			var dflt any
			if rows.Scan(&cid, &name, &ctype, &notNull, &dflt, &pk) == nil && name == "delta_milli" {
				useMilli = true
			}
		}
		rows.Close()
	}
	q := `INSERT INTO stock_movements
                (product_id, %s, %s, kind, reference, note, user_id, username, device_id, client_uuid, created_at)
                SELECT id, %s, %s, 'OPENING', '', 'ledger start', 0, '', '', '', ` + d.nowExpr() + `
                FROM products
                WHERE COALESCE(track_stock,1) = 1
                  AND NOT EXISTS (SELECT 1 FROM stock_movements WHERE stock_movements.product_id = products.id)`
	if useMilli {
		// Post-v27: milli columns are authoritative, the frozen whole-unit
		// columns mirror them (NOT NULL — every insert must satisfy both).
		q = `INSERT INTO stock_movements
                (product_id, delta_milli, balance_after_milli, delta, balance_after, kind, reference, note, user_id, username, device_id, client_uuid, created_at)
                SELECT id, stock_qty_milli, stock_qty_milli, stock_qty_milli/1000, stock_qty_milli/1000, 'OPENING', '', 'ledger start', 0, '', '', '', ` + d.nowExpr() + `
                FROM products
                WHERE COALESCE(track_stock,1) = 1
                  AND NOT EXISTS (SELECT 1 FROM stock_movements WHERE stock_movements.product_id = products.id)`
	} else {
		q = fmt.Sprintf(q, "delta", "balance_after", "stock_qty", "stock_qty")
	}
	_, err = d.Exec(d.Rebind(q))
	return err
}

// seedDemoBatches gives the demo batch-tracked products two dated lots
// each (near expiry first) so the FEFO flow and expiry report demo well.
// Idempotent: only runs when the product has no batches yet.
func (d *DB) seedDemoBatches() error {
	type lot struct {
		sku     string
		batchNo string
		days    int // expiry offset from today
		qtyMill int64
	}
	lots := []lot{
		{"GD-001", "FLR-0771", 21, 20 * 1000},
		{"GD-001", "FLR-0612", 7, 30 * 1000},
		{"GD-002", "OIL-4482", 60, 12 * 1000},
		{"GD-002", "OIL-3907", 10, 8 * 1000},
	}
	for _, l := range lots {
		expiry := time.Now().UTC().AddDate(0, 0, l.days).Format("2006-01-02")
		_, err := d.Exec(d.Rebind(`INSERT INTO product_batches
                (product_id, batch_no, expiry_date, qty_received_milli, qty_remaining_milli, cost_cents, reference, status, updated_at)
                SELECT id, ?, ?, ?, ?, COALESCE(cost_cents,0), 'demo goods-in', 'ACTIVE', `+d.nowExpr()+`
                FROM products WHERE sku = ?
                  AND COALESCE(track_batches,0) = 1
                  AND NOT EXISTS (SELECT 1 FROM product_batches b2 WHERE b2.product_id = products.id AND b2.batch_no = ?)`),
			l.batchNo, expiry, l.qtyMill, l.qtyMill, l.sku, l.batchNo)
		if err != nil {
			return err
		}
	}
	return nil
}

// seedProductsInsert builds the catalog INSERT for whichever side of the
// v27 milli migration the database sits on (pre-update snapshot tests seed
// an OLD schema and migrate afterwards). Post-v27 schemas keep the frozen
// whole-unit column in sync with the milli column.
func (d *DB) seedProductsInsert() string {
	if d.hasColumn("products", "stock_qty_milli") {
		return `INSERT INTO products (sku, barcode, name, category_id, price_cents, cost_cents, stock_qty_milli, stock_qty, track_stock, unit, allow_fraction, track_batches)
                SELECT ?, ?, ?, (SELECT id FROM categories WHERE slug = ?), ?, ?, ?, ?, ?, ?, ?, ?
                WHERE NOT EXISTS (SELECT 1 FROM products WHERE sku = ?)`
	}
	return `INSERT INTO products (sku, barcode, name, category_id, price_cents, cost_cents, stock_qty, track_stock)
                SELECT ?, ?, ?, (SELECT id FROM categories WHERE slug = ?), ?, ?, ?, ?
                WHERE NOT EXISTS (SELECT 1 FROM products WHERE sku = ?)`
}

// hasColumn probes pragma table_info (information_schema on Postgres).
func (d *DB) hasColumn(table, column string) bool {
	if !d.IsSQLite() {
		var n int
		d.QueryRow(`SELECT COUNT(*) FROM information_schema.columns
                        WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?`, table, column).Scan(&n)
		return n > 0
	}
	rows, err := d.Query("PRAGMA table_info(" + table + ")")
	if err != nil {
		return false
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, ctype string
		var notNull, pk int
		var dflt any
		if rows.Scan(&cid, &name, &ctype, &notNull, &dflt, &pk) == nil && name == column {
			return true
		}
	}
	return false
}
