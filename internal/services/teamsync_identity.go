package services

// teamsync_identity.go — cross-till identity and ordering helpers (v34):
//
//   - stable uids for products and customers, so a SKU rename or a phone
//     change updates the same row on every till instead of duplicating it;
//   - a hybrid logical clock for last-writer-wins stamps, so one till with
//     a fast or slow wall clock cannot win (or lose) every edit;
//   - exactly-once claims of cloud event ids inside the apply transaction.

import (
	"database/sql"
	"encoding/json"
	"log"
	"os"
	"strings"
	"time"
)

// syncMaxFuture bounds how far ahead of this till's clock a remote LWW
// stamp is believed. A till whose clock runs days ahead (dead CMOS
// battery) has its stamps clamped here instead of winning every edit
// until real time catches up.
const syncMaxFuture = 24 * time.Hour

// voidReversalNotes are the ledger notes written by Void (origin) and
// applyVoid (receivers). Every till recomputes these from the void event,
// so they are never emitted; a ledger event carrying one of them comes
// from an older till's backfill and is skipped (applying it as well would
// reverse the void twice).
var voidReversalNotes = map[string]bool{
	"void reversal": true, "store credit refund (void)": true,
	"loyalty reversal (void)": true, "points refund (void)": true,
	"void reversal (synced)": true, "points refund (synced void)": true,
	"store credit refund (synced void)": true, "loyalty reversal (synced void)": true,
}

// ---- hybrid logical clock ----

// syncStamp returns a LWW stamp that is never behind the newest stamp this
// till has seen (local or remote), in nowStamp's layout. A local edit made
// after a remote one therefore always sorts after it, whatever the clocks.
func (s *Service) syncStamp() string {
	s.hlcMu.Lock()
	defer s.hlcMu.Unlock()
	s.hlcSeedLocked()
	now := time.Now().UTC().Truncate(time.Millisecond)
	if !now.After(s.hlcLast) {
		now = s.hlcLast.Add(time.Millisecond)
	}
	s.hlcLast = now
	return now.Format(nowStampLayout)
}

// observeStamp folds a remote LWW stamp into the clock and returns the
// value to compare and store: clamped to syncMaxFuture ahead of this
// till's clock. Unparseable stamps (older formats) pass through as-is.
func (s *Service) observeStamp(remote string) string {
	t, err := time.Parse(nowStampLayout, remote)
	if err != nil {
		return remote
	}
	if limit := time.Now().UTC().Add(syncMaxFuture).Truncate(time.Millisecond); t.After(limit) {
		t = limit
	}
	s.hlcMu.Lock()
	s.hlcSeedLocked()
	if t.After(s.hlcLast) {
		s.hlcLast = t
	}
	s.hlcMu.Unlock()
	return t.Format(nowStampLayout)
}

// hlcSeedLocked starts the clock from the newest catalog/customer stamp on
// disk (bounded like a remote stamp), so a restart never goes backwards.
func (s *Service) hlcSeedLocked() {
	if s.hlcSeeded {
		return
	}
	s.hlcSeeded = true
	limit := time.Now().UTC().Add(syncMaxFuture)
	for _, q := range []string{
		`SELECT COALESCE(MAX(updated_at),'') FROM products`,
		`SELECT COALESCE(MAX(updated_at),'') FROM customers`,
	} {
		var v string
		if s.db.QueryRow(q).Scan(&v) != nil {
			continue
		}
		if t, err := time.Parse(nowStampLayout, v); err == nil {
			if t.After(limit) {
				t = limit
			}
			if t.After(s.hlcLast) {
				s.hlcLast = t
			}
		}
	}
}

// ---- stable uids ----

// productLegacyUID / customerLegacyUID derive the uid of a row that has
// none yet from the key tills matched it by before v34 (SKU, phone, name).
// Deterministic on purpose: rows that older tills linked by SKU/phone get
// the SAME uid on every till without a round of convergence.
func productLegacyUID(sku string) string { return "sku:" + sku }

func customerLegacyUID(phone, name string) string {
	if phone != "" {
		return "tel:" + phone
	}
	return "name:" + name
}

// ensureProductUID returns the product's uid, assigning one on first use.
func (s *Service) ensureProductUID(id int64) string {
	var uid, sku string
	if s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(uid,''), COALESCE(sku,'') FROM products WHERE id = ?`), id).Scan(&uid, &sku) != nil {
		return ""
	}
	if uid != "" {
		return uid
	}
	if sku != "" {
		uid = productLegacyUID(sku)
	} else {
		uid = "p:" + randToken(12)
	}
	s.db.Exec(s.db.Rebind(`UPDATE products SET uid = ? WHERE id = ? AND COALESCE(uid,'') = ''`), uid, id)
	s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(uid,'') FROM products WHERE id = ?`), id).Scan(&uid)
	return uid
}

// ensureCustomerUID returns the customer's uid, assigning one on first use.
// A phone-less customer created after v34 gets a random uid: two different
// "John"s on two tills are no longer merged by name.
func (s *Service) ensureCustomerUID(id int64) string {
	var uid, phone string
	if s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(uid,''), COALESCE(phone,'') FROM customers WHERE id = ?`), id).Scan(&uid, &phone) != nil {
		return ""
	}
	if uid != "" {
		return uid
	}
	if phone != "" {
		uid = customerLegacyUID(phone, "")
	} else {
		uid = "c:" + randToken(12)
	}
	s.db.Exec(s.db.Rebind(`UPDATE customers SET uid = ? WHERE id = ? AND COALESCE(uid,'') = ''`), uid, id)
	s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(uid,'') FROM customers WHERE id = ?`), id).Scan(&uid)
	return uid
}

// minUID is the convergence rule when two tills minted different uids for
// what their legacy key says is the same row: both keep the smaller one.
func minUID(a, b string) string {
	if a == "" {
		return b
	}
	if b == "" || a < b {
		return a
	}
	return b
}

// lookupProductTx resolves a synced product: uid first, then SKU (then
// barcode when the event has no SKU). Returns the local id and its uid.
func (s *Service) lookupProductTx(q querier, uid, sku, barcode string) (int64, string, error) {
	var id int64
	var have string
	if uid != "" {
		err := q.QueryRow(s.db.Rebind(`SELECT id, COALESCE(uid,'') FROM products WHERE uid = ? ORDER BY id LIMIT 1`), uid).Scan(&id, &have)
		if err != sql.ErrNoRows {
			return id, have, err
		}
	}
	key, col := sku, "sku"
	if sku == "" {
		key, col = barcode, "barcode"
	}
	if key == "" {
		return 0, "", sql.ErrNoRows
	}
	err := q.QueryRow(s.db.Rebind(`SELECT id, COALESCE(uid,'') FROM products WHERE `+col+` = ? ORDER BY id LIMIT 1`), key).Scan(&id, &have)
	return id, have, err
}

// lookupCustomerTx resolves a synced customer: uid first, then phone, then
// (phone-less) name — but a name only matches a row that has no uid or a
// legacy name-derived one, never a different person's random uid.
func (s *Service) lookupCustomerTx(q querier, uid, phone, name string) (int64, string, error) {
	var id int64
	var have string
	if uid != "" {
		err := q.QueryRow(s.db.Rebind(`SELECT id, COALESCE(uid,'') FROM customers WHERE uid = ? ORDER BY id LIMIT 1`), uid).Scan(&id, &have)
		if err != sql.ErrNoRows {
			return id, have, err
		}
	}
	if phone != "" {
		err := q.QueryRow(s.db.Rebind(`SELECT id, COALESCE(uid,'') FROM customers WHERE phone = ? ORDER BY id LIMIT 1`), phone).Scan(&id, &have)
		return id, have, err
	}
	if name == "" {
		return 0, "", sql.ErrNoRows
	}
	err := q.QueryRow(s.db.Rebind(`SELECT id, COALESCE(uid,'') FROM customers
                WHERE name = ? AND COALESCE(phone,'') = '' AND (COALESCE(uid,'') = '' OR uid = ?) ORDER BY id LIMIT 1`),
		name, customerLegacyUID("", name)).Scan(&id, &have)
	return id, have, err
}

// querier is the read surface shared by *sql.DB wrappers and *sql.Tx.
type querier interface {
	QueryRow(query string, args ...any) *sql.Row
}

// ---- exactly-once apply ----

// claimSyncEventTx records a cloud event id as applied inside the caller's
// transaction. false means another apply already claimed it: the caller
// must do nothing. Because the claim commits (or rolls back) together with
// the apply, a crash can neither double-apply nor lose the event.
func (s *Service) claimSyncEventTx(tx *sql.Tx, eventID int64) (bool, error) {
	if eventID <= 0 {
		return true, nil // dead-letter rows from before v34 carry no id
	}
	res, err := tx.Exec(s.db.Rebind(`INSERT INTO sync_applied (event_id, applied_at) VALUES (?, ?) ON CONFLICT (event_id) DO NOTHING`),
		eventID, nowStamp())
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n == 1, nil
}

// emitTx writes one outbox row inside the caller's transaction (the
// transactional-outbox form of Emit: the row exists iff the business
// change committed).
func (s *Service) emitTx(tx *sql.Tx, entity, op string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	_, err = tx.Exec(s.db.Rebind(`INSERT INTO sync_outbox (entity, op, client_uuid, payload) VALUES (?, ?, ?, ?)`),
		entity, op, randToken(12), string(raw))
	return err
}

// isLocalOrigin reports whether an order was rung up on this till
// ("" = pre-v19 local row). Stock for an order follows one rule (C3):
// the ORIGIN moves its own stock when the sale is paid (at checkout for
// instant tenders, at completion for tabs/M-Pesa — wherever that
// completion happens); every OTHER till moved it at checkout through the
// sale's stock-delta events, whatever the status.
func (s *Service) isLocalOrigin(deviceID string) bool {
	d := strings.TrimSpace(deviceID)
	return d == "" || d == s.deviceID()
}

// ---- restore-from-backup detection (M7) ----

// syncGenFile sits next to the database file. Every sync cycle writes the
// same fresh token to it and to sync_state. A database copied back from a
// backup carries an OLDER token than the file: this till's sales made
// after the backup exist only in the cloud and on other tills (own events
// are never pulled back), and its order sequence restarts below numbers
// already issued.
func (s *Service) syncGenFile() string {
	p := s.db.Path()
	if p == "" || p == ":memory:" || strings.HasPrefix(p, "file::memory") {
		return ""
	}
	return p + ".syncgen"
}

const restoreWarningKey = "sync_restore_warning"

// checkRestoredDB compares the two tokens, raises a persistent warning on
// a mismatch, and rotates them. Returns true when a restore was detected.
func (s *Service) checkRestoredDB() bool {
	f := s.syncGenFile()
	if f == "" {
		return false
	}
	fileTok := ""
	if b, err := os.ReadFile(f); err == nil {
		fileTok = strings.TrimSpace(string(b))
	}
	dbTok := s.settings.Get("syncstate_generation")
	restored := fileTok != "" && dbTok != fileTok
	if restored {
		msg := "This till's database was restored from a backup: sales it made after that backup are in the cloud but not on this till, and receipt numbers may repeat. Check today's sales against another till before trading; contact support to re-import them."
		s.settings.Set(restoreWarningKey, msg)
		s.Audit(0, "sync", "DB_RESTORE_DETECTED", "sync", "", msg)
		log.Printf("[sync] %s", msg)
	}
	tok := randToken(12)
	if err := os.WriteFile(f, []byte(tok), 0o600); err == nil {
		s.settings.Set("syncstate_generation", tok)
	}
	return restored
}
