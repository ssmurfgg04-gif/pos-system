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
	"fmt"
	"log"
	"os"
	"strconv"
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

// customerLegacyUID is the uid the v34 migration gave a phone-less
// customer (pre-v34 tills linked those by name). Only used to keep that
// legacy link working; new rows always get random uids (F1: a uid derived
// from a SKU or phone is poisoned once that SKU/phone is renamed and
// reused, and would merge two different records).
func customerLegacyUID(name string) string { return "name:" + name }

// ensureProductUID returns the product's uid, minting a random one on first
// use (rows that existed at upgrade time got theirs from the migration).
func (s *Service) ensureProductUID(id int64) string {
	return s.ensureUID("products", "p:", id)
}

// ensureCustomerUID is ensureProductUID for customers.
func (s *Service) ensureCustomerUID(id int64) string {
	return s.ensureUID("customers", "c:", id)
}

func (s *Service) ensureUID(table, prefix string, id int64) string {
	var uid string
	if s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(uid,'') FROM `+table+` WHERE id = ?`), id).Scan(&uid) != nil {
		return ""
	}
	if uid != "" {
		return uid
	}
	s.db.Exec(s.db.Rebind(`UPDATE `+table+` SET uid = ? WHERE id = ? AND COALESCE(uid,'') = ''`), prefix+randToken(12), id)
	s.db.QueryRow(s.db.Rebind(`SELECT COALESCE(uid,'') FROM `+table+` WHERE id = ?`), id).Scan(&uid)
	return uid
}

// lookupProductTx resolves a synced product. An event with a uid matches
// by uid; on a miss it may claim a same-SKU row only if that row has no
// uid yet (never linked to another identity). A same-SKU row that already
// carries a different uid is a DIFFERENT product (e.g. the SKU was renamed
// and reused): no match, so the caller's insert conflicts on the SKU and
// the event retries until the rename lands. Events from older tills carry
// no uid and match by SKU (then barcode), as before v34.
// Returns the local id and its current uid ("" = caller should adopt).
func (s *Service) lookupProductTx(q querier, uid, sku, barcode string) (int64, string, error) {
	var id int64
	var have string
	if uid != "" {
		err := q.QueryRow(s.db.Rebind(`SELECT id, uid FROM products WHERE uid = ?`), uid).Scan(&id, &have)
		if err != sql.ErrNoRows || sku == "" {
			return id, have, err
		}
		err = q.QueryRow(s.db.Rebind(`SELECT id FROM products WHERE sku = ? AND COALESCE(uid,'') = ''`), sku).Scan(&id)
		return id, "", err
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

// lookupCustomerTx is lookupProductTx for customers (phone, then — for a
// phone-less event from an older till — name, but never a row whose uid
// marks it as a different person).
func (s *Service) lookupCustomerTx(q querier, uid, phone, name string) (int64, string, error) {
	var id int64
	var have string
	if uid != "" {
		err := q.QueryRow(s.db.Rebind(`SELECT id, uid FROM customers WHERE uid = ?`), uid).Scan(&id, &have)
		if err != sql.ErrNoRows || phone == "" {
			return id, have, err
		}
		err = q.QueryRow(s.db.Rebind(`SELECT id FROM customers WHERE phone = ? AND COALESCE(uid,'') = '' ORDER BY id LIMIT 1`), phone).Scan(&id)
		return id, "", err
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
		name, customerLegacyUID(name)).Scan(&id, &have)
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
		msg := "This till's database was restored from a backup: sales it made after that backup are in the cloud but not on this till yet. Receipt numbers carry on from the last one issued. Those sales are being re-imported from the cloud automatically (Settings → Team → Recover sales made after the backup)."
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

// orRandomUID keeps a synced uid, or mints a random one for a row created
// from an older till's event (never one derived from its SKU/phone, F1).
func orRandomUID(uid, prefix string) string {
	if uid != "" {
		return uid
	}
	return prefix + randToken(12)
}

// syncNoticeKey holds a sync notice for the owner (Settings → Team).
const syncNoticeKey = "sync_notice"

// ---- rollout gate (F3) ----

// syncProtoMinVersion is the first release whose tills follow the v34
// stock rule (C3). Until every approved till of the team reports at least
// this version, tills keep the pre-v34 behaviour, because an older till
// does the opposite on its side and the two would diverge.
const syncProtoMinVersion = "1.13.0"

const teamV34Key = "syncstate_team_v34"

// teamOnV34 reports whether every till in the team runs v34+ (as last seen
// in the cloud roster). Unknown = no: the old behaviour is the safe one.
func (s *Service) teamOnV34() bool { return s.settings.Get(teamV34Key) == "1" }

// refreshTeamProtocol re-reads the roster at most every 5 minutes.
func (s *Service) refreshTeamProtocol(c *syncClient, now time.Time) {
	if now.Sub(s.rosterCheckedAt) < 5*time.Minute {
		return
	}
	devs, err := c.fetchDevices(s)
	if err != nil {
		return // keep the last answer
	}
	s.rosterCheckedAt = now
	all, img := "1", "1"
	for _, d := range devs {
		if d.Approved && !d.Revoked && versionBefore(d.AppVersion, syncProtoMinVersion) {
			all = "0"
		}
		// v1.18: photo-address events only once every till reads them.
		if d.Approved && !d.Revoked && versionBefore(d.AppVersion, imageURLMinVersion) {
			img = "0"
		}
	}
	s.settings.Set(teamV34Key, all)
	s.settings.Set(teamImageURLKey, img)
	s.catchUpVariants(devs)
}

// versionBefore compares dotted release versions ("v1.12.2" < "1.13.0").
// Unparseable versions (dev builds) count as current.
func versionBefore(v, min string) bool {
	parse := func(x string) ([3]int, bool) {
		var a [3]int
		x = strings.TrimPrefix(strings.TrimSpace(x), "v")
		if i := strings.IndexAny(x, "-+ "); i >= 0 {
			x = x[:i]
		}
		parts := strings.Split(x, ".")
		if len(parts) != 3 {
			return a, false
		}
		for i, p := range parts {
			n, err := strconv.Atoi(p)
			if err != nil {
				return a, false
			}
			a[i] = n
		}
		return a, true
	}
	a, ok1 := parse(v)
	b, ok2 := parse(min)
	if !ok1 || !ok2 {
		return false
	}
	for i := 0; i < 3; i++ {
		if a[i] != b[i] {
			return a[i] < b[i]
		}
	}
	return false
}

// legacyLedgerKey is a content key for ledger events from tills older than
// v34 (no ledgerUuid). Those tills emitted tab settles and store-credit
// return refunds twice (C1), with different createdAt stamps; the note
// names the order, so kind+customer+amount+note identifies the movement.
// Other notes ("adjust", free text) can legitimately repeat: no key.
func legacyLedgerKey(kind, phone, name string, amount, points int64, note string) string {
	if !strings.HasPrefix(note, "tab settled ") && !strings.HasPrefix(note, "return ") {
		return ""
	}
	if strings.HasPrefix(note, "return ") {
		// the old direct emit said "return RET-1", the row "return RET-1 (ORD-9)"
		if i := strings.Index(note, " ("); i > 0 {
			note = note[:i]
		}
	}
	who := phone
	if who == "" {
		who = "name:" + name
	}
	return fmt.Sprintf("legacy|%s|%s|%d|%d|%s", kind, who, amount, points, note)
}
