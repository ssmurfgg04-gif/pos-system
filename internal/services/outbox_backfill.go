package services

// outbox_backfill.go — reconciliation for the transactional-outbox gap.
//
// Emit is deliberately best-effort (sync must never break a sale), so a
// committed business mutation CAN outlive its outbox row when the insert
// fails (disk full, crash between COMMIT and emit, lock contention). The
// review called this out (8.11): the event was lost forever with no error
// surfaced anywhere.
//
// Fix, in two halves:
//  1. noteOutboxFailure (teamsync.go) makes every failed emit visible in
//     the Team panel (counter + last error).
//  2. BackfillMissingEvents compares committed business rows against the
//     outbox by STABLE UUID and re-emits the missing ones. Emit helpers
//     read the row's CURRENT state, so a re-emit carries the truth even
//     when the original event was stale. Idempotent on the receiving side
//     (apply is client_uuid-keyed upsert / LWW).
//
// Money paths get full coverage: orders (clientUuid), voids
// (orderClientUuid), and unsynced ledger movements (synced_at cursor).

import (
	"log"
	"time"
)

const backfillWindowDays = 7
const backfillBatch = 200

// BackfillMissingEvents re-emits committed rows missing their outbox event.
// Returns how many events were (re)enqueued. Safe to run concurrently with
// the sync loop: every insert is an ordinary Emit and the sync cycle
// serializes pushes itself.
//
// The probes below are written in SQLite dialect (datetime('now'),
// json_extract) — on server-mode Postgres they would silently error to 0
// every cycle, i.e. the reconciliation this file exists for would be dead
// code exactly where it claims coverage. Guard loudly until someone ports
// the queries (Postgres: now() - interval, payload->>').
func (s *Service) BackfillMissingEvents() int {
	s.shareEtimsOnce() // v1.14: dialect-neutral, runs on every backend
	if !s.db.IsSQLite() {
		log.Printf("[backfill] skipped: probes are SQLite-dialect, server-mode Postgres not supported yet")
		return 0
	}
	total := s.backfillOrders() + s.backfillVoids() + s.backfillLedger() + s.backfillSaleStock() + s.backfillReturns()
	return total
}

func (s *Service) backfillOrders() int {
	// Only orders rung up HERE (M6): an order received from another till
	// has no row in this outbox by design, and re-emitting it under this
	// device's id echoed every sale around the team N times.
	rows, err := s.db.Query(s.db.Rebind(`SELECT o.id FROM orders o
                WHERE COALESCE(o.client_uuid,'') != ''
                  AND COALESCE(o.device_id,'') IN ('', ?)
                  AND o.created_at > datetime('now', '-' || ? || ' days')
                  AND NOT EXISTS (
                        SELECT 1 FROM sync_outbox ob
                        WHERE ob.entity = 'order'
                          AND json_extract(ob.payload, '$.clientUuid') = o.client_uuid)
                ORDER BY o.id DESC LIMIT ?`), s.deviceID(), backfillWindowDays, backfillBatch)
	if err != nil {
		return 0
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	for _, id := range ids {
		s.EmitOrder(id)
	}
	if len(ids) > 0 {
		log.Printf("[sync] backfill: re-emitted %d order event(s)", len(ids))
	}
	return len(ids)
}

func (s *Service) backfillVoids() int {
	// Statuses are uppercase (M4: the old 'voided' never matched, so a
	// lost void event was never re-emitted). A void this till APPLIED
	// from sync (payments stamped 'synced void:') is not ours to re-emit.
	rows, err := s.db.Query(s.db.Rebind(`SELECT o.id FROM orders o
                WHERE o.status = 'VOIDED'
                  AND COALESCE(o.client_uuid,'') != ''
                  AND o.created_at > datetime('now', '-' || ? || ' days')
                  AND NOT EXISTS (
                        SELECT 1 FROM payments p
                        WHERE p.order_id = o.id AND p.result_desc LIKE 'synced void:%')
                  AND NOT EXISTS (
                        SELECT 1 FROM sync_outbox ob
                        WHERE ob.entity = 'void'
                          AND json_extract(ob.payload, '$.orderClientUuid') = o.client_uuid)
                ORDER BY o.id DESC LIMIT ?`), backfillWindowDays, backfillBatch)
	if err != nil {
		return 0
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	for _, id := range ids {
		s.EmitVoid(id, "backfill: void event was missing from the outbox")
	}
	if len(ids) > 0 {
		log.Printf("[sync] backfill: re-emitted %d void event(s)", len(ids))
	}
	return len(ids)
}

func (s *Service) backfillLedger() int {
	// Ledger rows carry their own emit-once cursor (synced_at). Any row that
	// moved money but still shows unsynced gets re-emitted; emitLedgerForOrder
	// stamps synced_at in the same transaction as the outbox insert, and
	// receivers dedupe by ledgerUuid, so this is idempotent by construction.
	// Received rows ('remote') and void reversals ('void') are never here.
	rows, err := s.db.Query(s.db.Rebind(`SELECT DISTINCT l.order_id FROM customer_ledger l
                WHERE l.order_id > 0
                  AND COALESCE(l.synced_at,'') = ''
                ORDER BY l.order_id DESC LIMIT ?`), backfillBatch)
	if err != nil {
		return 0
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	for _, id := range ids {
		s.emitLedgerForOrder(id)
	}
	if len(ids) > 0 {
		log.Printf("[sync] backfill: re-emitted ledger for %d order(s)", len(ids))
	}
	return len(ids)
}

// saleStockTagKey records when this till started tagging sale stock deltas
// with their order's clientUuid. Orders before it cannot be checked (their
// deltas carry no tag) and are never backfilled: re-emitting deltas that
// did go out would move stock twice on every other till.
const saleStockTagKey = "sale_stock_tag_since"

// backfillSaleStock re-emits the per-line stock deltas of a sale whose
// deltas never reached the outbox (M5: a crash or outbox failure between
// the checkout commit and its emits left other tills' stock permanently
// wrong; the order event was backfilled, its stock never was).
func (s *Service) backfillSaleStock() int {
	since := s.settings.Get("syncstate_" + saleStockTagKey)
	if since == "" {
		s.settings.Set("syncstate_"+saleStockTagKey, nowStamp())
		return 0
	}
	rows, err := s.db.Query(s.db.Rebind(`SELECT o.id, o.client_uuid FROM orders o
                WHERE COALESCE(o.client_uuid,'') != ''
                  AND COALESCE(o.device_id,'') IN ('', ?)
                  AND o.created_at > ?
                  AND o.created_at > ?
                  AND o.created_at < ?
                  AND EXISTS (
                        SELECT 1 FROM order_items oi JOIN products p ON p.id = oi.product_id
                        WHERE oi.order_id = o.id AND COALESCE(p.track_stock,1) = 1 AND COALESCE(oi.sku,'') != '')
                  AND NOT EXISTS (
                        SELECT 1 FROM sync_outbox ob
                        WHERE ob.entity = 'stock'
                          AND json_extract(ob.payload, '$.orderClientUuid') = o.client_uuid)
                ORDER BY o.id DESC LIMIT ?`), s.deviceID(), since,
		// A day inside the outbox's 7-day retention, so a pushed delta is
		// still there to be found; and never a sale still mid-checkout.
		time.Now().UTC().AddDate(0, 0, -(backfillWindowDays-1)).Format(nowStampLayout),
		time.Now().UTC().Add(-2*time.Minute).Format(nowStampLayout), backfillBatch)
	if err != nil {
		return 0
	}
	type ord struct {
		id   int64
		uuid string
	}
	var ids []ord
	for rows.Next() {
		var o ord
		if rows.Scan(&o.id, &o.uuid) == nil {
			ids = append(ids, o)
		}
	}
	rows.Close()
	n := 0
	for _, o := range ids {
		lines, err := s.db.Query(s.db.Rebind(`SELECT oi.sku, oi.qty_milli FROM order_items oi JOIN products p ON p.id = oi.product_id
                        WHERE oi.order_id = ? AND COALESCE(p.track_stock,1) = 1 AND COALESCE(oi.sku,'') != ''`), o.id)
		if err != nil {
			continue
		}
		type line struct {
			sku string
			qty int64
		}
		var ls []line
		for lines.Next() {
			var l line
			if lines.Scan(&l.sku, &l.qty) == nil {
				ls = append(ls, l)
			}
		}
		lines.Close()
		for _, l := range ls {
			s.emitStockDelta(l.sku, -l.qty, o.uuid)
		}
		n++
	}
	if n > 0 {
		log.Printf("[sync] backfill: re-emitted stock deltas for %d sale(s)", n)
	}
	return n
}

// backfillReturns re-emits returns made HERE that have no outbox event.
// Before v1.14 no return was ever sent to the other tills (the emit read
// a document without its sync keys and quietly did nothing), so the first
// run after the update sends every return made on this till once; after
// that the usual 7-day window applies. Mirrored returns (created_by 0)
// belong to the till that made them and are never re-emitted from here.
func (s *Service) backfillReturns() int {
	q := `SELECT rt.id FROM returns rt
                WHERE COALESCE(rt.client_uuid,'') != '' AND rt.created_by != 0
                  AND NOT EXISTS (
                        SELECT 1 FROM sync_outbox ob
                        WHERE ob.entity = 'return'
                          AND json_extract(ob.payload, '$.clientUuid') = rt.client_uuid)`
	var done string
	_ = s.db.QueryRow(`SELECT value FROM sync_state WHERE key = 'returns_backfill_v41'`).Scan(&done)
	args := []any{}
	if done == "1" {
		q += ` AND rt.created_at > datetime('now', '-' || ? || ' days')`
		args = append(args, backfillWindowDays)
	}
	rows, err := s.db.Query(s.db.Rebind(q+` ORDER BY rt.id`), args...)
	if err != nil {
		return 0
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	for _, id := range ids {
		if doc, err := s.GetReturn(id); err == nil {
			s.EmitReturn(doc)
		}
	}
	if done != "1" {
		_, _ = s.db.Exec(`INSERT INTO sync_state (key, value) VALUES ('returns_backfill_v41', '1')
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
	}
	if len(ids) > 0 {
		log.Printf("[sync] backfill: emitted %d return event(s)", len(ids))
	}
	return len(ids)
}
