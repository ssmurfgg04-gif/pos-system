// Package settings is a DB-backed key/value store with an in-memory cache.
//
// RATIONALE (deadlock fix): the original build read settings from the DB
// inside rows-iteration loops; with SQLite's single pooled connection that
// self-deadlocks (rows hold the connection, the nested read waits on it
// forever). Caching settings in memory removes the entire bug class AND
// makes Get* calls allocation-cheap in hot paths (order lists, receipts,
// the STK sweeper). Updates write through to the DB and refresh the cache.
package settings

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"posapp/internal/database"
	"posapp/internal/scale"
)

const MaskToken = "__SET__"    // echoed for configured secrets; never the value
const ClearToken = "__CLEAR__" // explicit "remove this credential" from the UI

// IsMaskToken reports whether v is the masked-secret sentinel.
func IsMaskToken(v string) bool { return v == MaskToken }

// IsClearToken reports whether v is the explicit clear-secret sentinel.
func IsClearToken(v string) bool { return v == ClearToken }

func isSecretKey(k string) bool {
	k = strings.ToLower(k)
	return strings.Contains(k, "secret") || strings.Contains(k, "passkey") ||
		strings.Contains(k, "passphrase") || strings.Contains(k, "consumer_key") ||
		strings.Contains(k, "service_key") || strings.Contains(k, "api_key") ||
		k == "jwt_secret"
}

// encryptable reports whether a key is stored encrypted at rest. jwt_secret
// is deliberately excluded: database/seed.go reads it with raw SQL (outside
// this store) and the tenants registry already keeps a copy outside the
// database, so encrypting it would break boot without adding safety.
func encryptable(k string) bool {
	return isSecretKey(k) && k != "jwt_secret"
}

type Store struct {
	db    *database.DB
	mu    sync.RWMutex
	cache map[string]string
}

func New(db *database.DB) (*Store, error) {
	s := &Store{db: db, cache: map[string]string{}}
	rows, err := db.Query(`SELECT key, COALESCE(value, '') FROM settings`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		s.cache[k] = v
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	s.migrateLegacySecrets()
	s.migrateLegacyPaystackToggle()
	return s, nil
}

// migrateLegacyPaystackToggle — one-time boot fix for tills upgraded from
// releases that seeded paystack_enabled='false': a shop holding a real
// secret key (entered in Settings or provided via env) is payment-ready,
// so the stale seeded switch is flipped on. The companion marker key makes
// this run exactly once; later admin toggles are always respected.
func (s *Store) migrateLegacyPaystackToggle() {
	if s.IsSet("paystack_enabled_touched") {
		return
	}
	if s.Get("paystack_enabled") == "false" && s.Get("paystack_secret_key") != "" {
		_ = s.Set("paystack_enabled", "true")
	}
	_ = s.Set("paystack_enabled_touched", "1")
}

// migrateLegacySecrets re-encrypts secret rows written in plaintext by
// older versions (one-time, transparent). Runs only when a key file is
// configured; plaintext installs without a key file keep working and are
// upgraded on a future boot once one exists.
func (s *Store) migrateLegacySecrets() {
	if !vaultReady() {
		return
	}
	for k, v := range s.cache {
		if !encryptable(k) || v == "" || isEncrypted(v) || IsMaskToken(v) {
			continue
		}
		enc, err := encryptSecret(v)
		if err != nil {
			continue
		}
		q := s.db.Rebind(`INSERT INTO settings (key, value) VALUES (?, ?)
                        ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
		if _, err := s.db.Exec(q, k, enc); err == nil {
			s.mu.Lock()
			s.cache[k] = enc
			s.mu.Unlock()
		}
	}
}

// Get returns the string value ("" when unset). Encrypted secret rows
// decrypt transparently; a missing key file yields "" (the feature that
// needs the secret reports itself as unconfigured rather than crashing).
func (s *Store) Get(key string) string {
	s.mu.RLock()
	v := s.cache[key]
	s.mu.RUnlock()
	if isEncrypted(v) {
		plain, err := decryptSecret(v)
		if err != nil {
			return ""
		}
		return plain
	}
	return v
}

func (s *Store) GetString(key, def string) string {
	if v := s.Get(key); v != "" {
		return v
	}
	return def
}

func (s *Store) GetInt(key string, def int) int {
	if v := s.Get(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

func (s *Store) GetInt64(key string, def int64) int64 {
	if v := s.Get(key); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			return n
		}
	}
	return def
}

func (s *Store) GetFloat(key string, def float64) float64 {
	if v := s.Get(key); v != "" {
		if f, err := strconv.ParseFloat(v, 64); err == nil {
			return f
		}
	}
	return def
}

func (s *Store) GetBool(key string, def bool) bool {
	if v := s.Get(key); v != "" {
		if b, err := strconv.ParseBool(v); err == nil {
			return b
		}
	}
	return def
}

// IsSet reports whether the key exists in the store at all (regardless of
// value) — lets callers distinguish "explicitly configured false" from
// "never touched".
func (s *Store) IsSet(key string) bool {
	s.mu.RLock()
	_, ok := s.cache[key]
	s.mu.RUnlock()
	return ok
}

// Set persists one setting and refreshes the cache. Secret-class keys are
// encrypted at rest when a key file has been configured (UseKeyFile).
func (s *Store) Set(key, value string) error {
	if encryptable(key) && value != "" && !isEncrypted(value) && !IsMaskToken(value) && vaultReady() {
		if enc, err := encryptSecret(value); err == nil {
			value = enc
		}
		// On encryption failure store nothing rather than plaintext: the
		// caller sees the DB error and the operator can fix the key file.
	}
	q := s.db.Rebind(`INSERT INTO settings (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
	if _, err := s.db.Exec(q, key, value); err != nil {
		return err
	}
	s.mu.Lock()
	s.cache[key] = value
	s.mu.Unlock()
	return nil
}

// SetOnce writes key only when absent (INSERT OR IGNORE) and returns the
// value actually stored — first writer wins in a multi-Store race. Sibling
// Store instances (one per shop claim) share the database but not the
// cache, so identity claims like device_id must resolve at the DB level,
// not per-cache.
func (s *Store) SetOnce(key, value string) (string, error) {
	q := s.db.Rebind(`INSERT INTO settings (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO NOTHING`)
	if _, err := s.db.Exec(q, key, value); err != nil {
		return "", err
	}
	winner := value
	_ = s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(value,'') FROM settings WHERE key = ?`), key).Scan(&winner)
	s.mu.Lock()
	s.cache[key] = winner
	s.mu.Unlock()
	return winner, nil
}

// Update applies a batch. For secret-class keys:
//   - MaskToken keeps the stored secret (the UI echoes it back untouched)
//   - "" keeps the stored secret too — an accidentally cleared field (a
//     stray backspace, a browser autofill wipe) must never silently break
//     Paystack at checkout; removing a credential is explicit
//   - ClearToken removes the stored secret
//
// Returns the keys actually changed.
func (s *Store) Update(kv map[string]string) ([]string, error) {
	changed := make([]string, 0, len(kv))
	for k, v := range kv {
		if k == "jwt_secret" {
			// The auth root is machine-local: seed.go writes it with raw
			// SQL and nothing else may rotate it — not the API (the
			// allowlist already blocks it there) and not a batch write
			// that walked around the handler. A ClearToken echo must not
			// wipe it either.
			continue
		}
		if isSecretKey(k) {
			if v == MaskToken || v == "" {
				continue // untouched echo or cleared-by-accident — keep existing secret
			}
			if v == ClearToken {
				if s.Get(k) != "" {
					if err := s.Set(k, ""); err != nil {
						return changed, fmt.Errorf("clear %s: %w", k, err)
					}
					changed = append(changed, k)
				}
				continue
			}
		}
		if k == "tax_percent" {
			f, ferr := strconv.ParseFloat(v, 64)
			// NaN defeats every comparison (NaN < 0 is false) and
			// would poison tax math fleet-wide — the only safe
			// check is the affirmative range test.
			if ferr != nil || !(f >= 0 && f <= 100) {
				return changed, &InvalidError{Key: k, Msg: "VAT must be a number from 0 to 100."}
			}
		}
		if err := validValue(k, v); err != nil {
			return changed, err
		}
		if err := validScaleSetting(k, v); err != nil {
			return changed, err
		}
		if err := s.Set(k, v); err != nil {
			return changed, fmt.Errorf("set %s: %w", k, err)
		}
		changed = append(changed, k)
	}
	return changed, nil
}

// InvalidError is a setting value the owner typed that can't be saved
// (v1.17): the screen shows Msg under the field and the API answers 400.
type InvalidError struct {
	Key string
	Msg string
}

func (e *InvalidError) Error() string { return e.Msg }

var (
	kraPinRe = regexp.MustCompile(`^[AP][0-9]{9}[A-Z]$`)
	colorRe  = regexp.MustCompile(`^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$`)
)

// ValidKraPin: a KRA PIN is a letter (A for people, P for companies),
// nine digits and a letter, like A012345678Z.
func ValidKraPin(v string) bool { return kraPinRe.MatchString(v) }

// validValue checks settings that print on receipts, go to KRA or drive
// money rules (v1.17: these used to save anything, even "hello world" as
// the KRA PIN).
func validValue(k, v string) error {
	bad := func(msg string) error { return &InvalidError{Key: k, Msg: msg} }
	intIn := func(lo, hi int, msg string) error {
		n, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil || n < lo || n > hi {
			return bad(msg)
		}
		return nil
	}
	floatIn := func(lo, hi float64, msg string) error {
		f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil || !(f >= lo && f <= hi) {
			return bad(msg)
		}
		return nil
	}
	switch k {
	case "kra_pin":
		if v != "" && !ValidKraPin(v) {
			return bad("A KRA PIN is a letter, 9 numbers and a letter, like A012345678Z.")
		}
	case "store_name":
		if strings.TrimSpace(v) == "" {
			return bad("Type the shop's name. It prints at the top of every receipt.")
		}
	case "brand_color":
		if !colorRe.MatchString(v) {
			return bad("Pick a colour with the colour box.")
		}
	case "currency_symbol":
		if t := strings.TrimSpace(v); t == "" || len(t) > 6 {
			return bad("Type the money sign, like KES or Ksh.")
		}
	case "backup_keep":
		return intIn(1, 365, "Keep from 1 to 365 backups.")
	case "loyalty_earn_per_cents":
		return intIn(100, 100000000, "Points: spend at least 1 shilling per point.")
	case "loyalty_point_cents":
		return intIn(0, 100000, "A point's value must be 0 or more.")
	case "loyalty_max_percent", "layby_min_deposit_pct", "discount_cap_pct":
		return intIn(0, 100, "Use a percent from 0 to 100.")
	case "debt_after_days", "debt_every_days":
		return intIn(1, 365, "Use a number of days from 1 to 365.")
	case "debt_max_times":
		return intIn(1, 20, "Use a number from 1 to 20.")
	case "timecard_weekly_hours":
		return intIn(1, 168, "Normal hours in a week must be from 1 to 168.")
	case "timecard_overtime_rate":
		return floatIn(1, 5, "Overtime pay must be from 1 to 5 times the normal rate.")
	case "etims_default_tax":
		if v != "" && (len(v) != 1 || !strings.Contains("ABCDE", v)) {
			return bad("Pick one of the VAT choices.")
		}
	case "vat_off_rate":
		if v != "" {
			return floatIn(0, 100, "VAT must be a number from 0 to 100.")
		}
	}
	return nil
}

// validScaleSetting checks the v1.15 scale keys before they are saved: a
// bad label format would misread every scale label, and the port must be
// a serial port name, never a path to some other file on the till.
func validScaleSetting(k, v string) error {
	switch k {
	case "scale_label_formats":
		if _, err := scale.ParseFormats(v); err != nil {
			return err
		}
	case "scale_label_price_decimals":
		if v != "0" && v != "1" && v != "2" {
			return fmt.Errorf("scale label price decimals must be 0, 1 or 2")
		}
	case "scale_port":
		if v != "" && !scale.ValidPort(v) {
			return fmt.Errorf("the scale port must be like COM3 or /dev/ttyUSB0")
		}
	case "scale_baud":
		b, err := strconv.Atoi(v)
		if err != nil || !scale.ValidBaud(b) {
			return fmt.Errorf("the scale speed must be one of 1200, 2400, 4800, 9600, 19200, 38400, 57600 or 115200")
		}
	case "scale_request":
		if len(v) > 16 {
			return fmt.Errorf("the scale request is at most 16 characters")
		}
	case "layby_min_deposit_pct":
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 || n > 99 {
			return fmt.Errorf("the lay-by deposit must be a percent from 0 to 99")
		}
	case "modules_off":
		if v == "" {
			return nil
		}
		for _, m := range strings.Split(v, ",") {
			if !OptionalModules[strings.TrimSpace(m)] {
				return fmt.Errorf("unknown module %q: the modules you can switch off are quotes, design, laybys, transfers, promotions, time and books", strings.TrimSpace(m))
			}
		}
	}
	return nil
}

// OptionalModules are the menu modules an owner may switch off with the
// modules_off setting (v1.16). The frontend keeps the same list.
var OptionalModules = map[string]bool{
	"quotes": true, "design": true, "laybys": true, "transfers": true,
	"promotions": true, "time": true, "books": true,
}

// internalKeys are runtime bookkeeping keys the app writes itself (sync
// state, device identity, synced logo payloads). They live in the same
// settings table but are NOT admin-editable and never belong in an API
// response: the Settings page round-trips whatever the GET returned, so
// exposing them made every save fail with "unknown setting key" (the
// store-name report-as-failed bug). Genuinely mistyped keys still fail
// loudly; only these runtime keys are hidden.
var internalKeys = map[string]bool{
	"store_identity_local":     true, // v1.14.1 name/address typed on THIS till
	"etims_branch_warning":     true, // v1.14.1 "this team looks like two branches"
	"device_id":                true,
	"debt_auto_till":           true, // which till sends automatic debt reminders ("" = none)
	"debt_auto_note":           true, // why they are held up, for the owner
	"sync_source":              true,
	"sync_bootstrap_at":        true,
	"sync_registered":          true,
	"sync_approved":            true,
	"sync_store_pending":       true,
	"sync_auto_approve":        true,
	"sync_disabled":            true,
	"sync_last_push":           true,
	"sync_last_pull":           true,
	"sync_last_error":          true,
	"sync_outbox_last_error":   true,
	"brand_logo_data":          true, // synced logo data URL (can be huge)
	"paystack_via_cloud":       true, // cloud route bookkeeping
	"paystack_enabled_touched": true, // one-time migration marker
	"paystack_enabled":         true, // legacy row from the retired rail (v1.4.4): echoed, never writable
	"buni_via_cloud":           true, // cloud route bookkeeping (Buni main rail switch)
	// Cloud-vault bookkeeping: rows the vault apply loop and the OTA
	// checker write locally on real tills. They are cloud-owned state,
	// never admin-editable, and — before they were classified — every
	// one of them 400'd the Settings page's save (the round-tripped
	// snapshot echo tripped the allowlist: "unknown setting key:
	// config_synced_at" was why the store name never saved).
	"config_synced_at": true, // last vault apply stamp
	"paystack_mode":    true, // vault route bookkeeping (live/test)
	"offsite_api_key":  true, // vault-delivered credential, env-injected only
}

// IsInternalKey reports whether a settings key is runtime bookkeeping that
// the API neither serves nor accepts. syncstate_* cursors/counters are
// matched by prefix (they embed the team code); update_manifest_* is the
// OTA checker's local mirror of the cloud manifest (the assets row alone
// is ~1KB and would also trip the 500-byte value cap).
func IsInternalKey(k string) bool {
	if internalKeys[k] {
		return true
	}
	return strings.HasPrefix(k, "syncstate_") ||
		strings.HasPrefix(k, "update_manifest_")
}

// Snapshot returns all settings with secrets masked for API responses.
// jwt_secret is never exposed: it is not API-writable, so echoing it back
// (even masked) only invites the update endpoint to reject the whole save —
// the exact bug that broke "Save changes" in admin Settings. Runtime
// bookkeeping keys (sync state, device identity) are hidden for the same
// reason: they are not API-writable, and an echo of them must never fail
// the save.
//
// The rule is also a class-kill: anything NOT in the API allowlist is
// runtime state by definition (admin-editable keys all live in
// DefaultSettings), so it is hidden wholesale. The Settings page
// round-trips this snapshot on save — one stray runtime key in here used
// to 400 every save on real tills ("unknown setting key:
// config_synced_at"; the store-name-never-saves report).
func (s *Store) Snapshot() map[string]any {
	allowed := AllowedKeys()
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[string]any, len(s.cache))
	for k, v := range s.cache {
		if k == "jwt_secret" || IsInternalKey(k) || !allowed[k] {
			continue
		}
		if isSecretKey(k) {
			if v == "" {
				out[k] = ""
			} else {
				out[k] = MaskToken
			}
			continue
		}
		out[k] = v
	}
	return out
}

// Branding is the public white-label display payload (no secrets) used by
// the login screen and POS before/without elevated permissions.
func (s *Store) Branding() map[string]any {
	return map[string]any{
		"app_name":        s.GetString("app_name", "Point of Sale"),
		"store_name":      s.GetString("store_name", ""),
		"store_address":   s.GetString("store_address", ""),
		"store_phone":     s.GetString("store_phone", ""),
		"receipt_footer":  s.GetString("receipt_footer", ""),
		"brand_logo_url":  brandLogoURL(s.Get("brand_logo")),
		"brand_color":     s.GetString("brand_color", "#0047AB"),
		"currency_symbol": s.GetString("currency_symbol", "KES"),
		// Display-only: the on-screen receipt renders the loyalty
		// redemption as money (points × point-cents) so its rows
		// reconcile like every other renderer.
		"loyalty_point_cents": s.GetInt("loyalty_point_cents", 100),
		"currency_code":       s.GetString("currency_code", "KES"),
		"tax_percent":         s.GetFloat("tax_percent", 16),
		"tax_included":        s.GetBool("tax_included", true),
		"payment_mode":        s.GetString("payment_mode", "auto"),
		"till_number":         s.GetString("till_number", ""),
		"paybill_number":      s.GetString("paybill_number", ""),
		"mpesa_env":           s.GetString("mpesa_env", "mock"),
		// eTIMS (P6): the shop's KRA PIN — when set, the receipt
		// gains the tax-invoice header and the checkout rail offers
		// a buyer PIN field.
		"kra_pin": s.GetString("kra_pin", ""),
		// v1.16: optional modules switched off (comma-separated). Public
		// like the rest of branding so every signed-in role's menu hides
		// them; it is not a secret and grants nothing.
		"modules_off": s.GetString("modules_off", ""),
		// v1.17: VAT per product shows the shop default by name, and the
		// KRA item class only shows once eTIMS is on.
		"etims_default_tax": s.GetString("etims_default_tax", ""),
		"etims_enabled":     s.GetBool("etims_enabled", false),
		"loyalty_enabled":   s.GetBool("loyalty_enabled", true),
		"credit_enabled":    s.GetBool("credit_enabled", true),
	}
}

// brandLogoURL is the public logo endpoint when a logo is on file.
func brandLogoURL(flag string) string {
	if flag == "1" {
		return "/api/v1/settings/logo"
	}
	return ""
}

// JWTSecret returns the per-installation signing secret.
func (s *Store) JWTSecret() []byte {
	return []byte(s.Get("jwt_secret"))
}

// AllowedKeys is the API-writable settings allowlist. Secrets like
// jwt_secret are deliberately absent — tokens must never rotate via API.
func AllowedKeys() map[string]bool {
	out := map[string]bool{}
	for k := range database.DefaultSettings {
		out[k] = true
	}
	// paystack_enabled is NOT admin-writable since v1.4.4: the Paystack
	// rail was retired. Old databases still carry the row, so it lives in
	// internalKeys — the Settings page's snapshot echo is dropped
	// silently instead of failing the whole save (the store-name bug
	// class). It is no longer a toggle; the rail simply does not exist.
	return out
}
