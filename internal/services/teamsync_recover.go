package services

// teamsync_recover.go — restore recovery (M7, v1.13.1).
//
// A till whose database was copied back from an older backup has lost the
// events it made after that backup: sales, stock moves, ledger rows. They
// are still in the cloud (sync_events, device_id = this till), but the
// normal pull skips own events. Recovery reads them back with the
// sync_pull_own RPC and re-applies them through the normal apply path.
//
// Which own events does the restored database already contain?
//   - Every event this database emitted is in its sync_outbox (until the
//     7-day prune), keyed by the same client_uuid the cloud row carries.
//     An own event whose client_uuid is in the outbox is never re-applied.
//   - The start cursor is the newest cloud id whose client_uuid matches an
//     outbox row the restored database had ALREADY PUSHED when the restore
//     was detected (everything up to it was on this database). When no row
//     matches (a quiet till whose outbox was pruned), the start is the
//     last own event created before the restored database's last push.
//
// Exactly-once: stock and ledger events claim their cloud id in
// sync_applied in the same transaction as the move; orders, shifts,
// returns and ledger rows are also keyed by their own uuids. Each
// re-applied event leaves a marker row in sync_outbox (pushed, never
// re-sent), so a re-run skips it and the reconciliation backfill does not
// re-emit the recovered sale to the other tills. The cursor is saved after
// every event, so an interrupted recovery resumes where it stopped.

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"posapp/internal/models"
)

const (
	recoverPendingKey  = "recover_pending"   // syncstate_: "1" while a recovery is due
	recoverBoundSeqKey = "recover_bound_seq" // syncstate_: max pushed outbox seq at detection
	recoverBoundTime   = "syncstate_recover_bound_time"
	recoverFromKey     = "recover_from"    // syncstate_: located start cursor (cloud id)
	recoverLocatedKey  = "recover_located" // syncstate_: 1 once recover_from is known
	recoverCursorKey   = "recover_cursor"  // syncstate_: last own event handled
	recoverCountsKey   = "syncstate_recover_counts"
	recoveredOrderKind = "sync_recovered" // order_events marker
	recoverMarkerNote  = "restore-recovery"
)

// ownEvent is one row from sync_pull_own.
type ownEvent struct {
	pulledEvent
	CreatedAt string `json:"created_at"`
}

// RestoreRecoveryResult reports one recovery run.
type RestoreRecoveryResult struct {
	Applied  map[string]int `json:"applied"` // per entity, re-applied now
	Skipped  int            `json:"skipped"` // already on this database
	Failed   int            `json:"failed"`  // quarantined for retry (dead letter)
	Complete bool           `json:"complete"`
	Orders   int            `json:"orders"`
}

// recoveringOrders holds order uuids that recovery is inserting right now,
// so the stock rules below see them as recovered before the order_events
// marker can be written (applyOrder voids an arrived-voided order inline).
var recoveringOrders sync.Map

// beginRestoreRecovery records the restored database's boundary and marks
// a recovery as due. Called on restore detection (before this cycle pushes
// anything) and by the manual button.
func (s *Service) beginRestoreRecovery() {
	var seq int64
	s.db.QueryRow(`SELECT COALESCE(MAX(seq),0) FROM sync_outbox WHERE pushed_at != ''`).Scan(&seq)
	s.syncSetInt(recoverBoundSeqKey, seq)
	s.settings.Set(recoverBoundTime, s.settings.Get("sync_last_push"))
	s.syncSetInt(recoverLocatedKey, 0)
	s.syncSetInt(recoverFromKey, 0)
	s.syncSetInt(recoverCursorKey, 0)
	s.settings.Set(recoverCountsKey, "")
	s.syncSetInt(recoverPendingKey, 1)
}

// RestoreRecoveryPending reports whether a recovery is due or unfinished.
func (s *Service) RestoreRecoveryPending() bool {
	return s.syncGetInt(recoverPendingKey) == 1
}

// RecoverRestoredSales is the Settings → Team button: start (or resume) a
// recovery and run it to the end.
func (s *Service) RecoverRestoredSales() (*RestoreRecoveryResult, error) {
	syncMu.Lock()
	defer syncMu.Unlock()
	c, ok := s.syncConfig()
	if !ok {
		return nil, fmt.Errorf("sharing with your other tills is not turned on")
	}
	if !s.RestoreRecoveryPending() {
		s.beginRestoreRecovery()
	}
	return c.runRestoreRecovery(s)
}

// fetchOwn reads one page of this till's own events with id > cursor.
func (c *syncClient) fetchOwn(cursor int64) ([]ownEvent, error) {
	if c.mode == "rpc" {
		var out struct {
			OK     bool       `json:"ok"`
			Error  string     `json:"error"`
			Events []ownEvent `json:"events"`
		}
		if err := rpcCall(c.base, "sync_pull_own", map[string]any{
			"p_device_id": c.device, "p_secret_hash": c.secretHash,
			"p_since_id": cursor, "p_limit": syncBatchSize,
		}, &out); err != nil {
			return nil, err
		}
		if !out.OK {
			return nil, fmt.Errorf("pull own: %s", out.Error)
		}
		return out.Events, nil
	}
	q := url.Values{}
	q.Set("team_code", "eq."+c.team)
	q.Set("device_id", "eq."+c.device)
	q.Set("id", fmt.Sprintf("gt.%d", cursor))
	q.Set("order", "id.asc")
	q.Set("limit", fmt.Sprint(syncBatchSize))
	req, err := http.NewRequest("GET", c.base+"/sync_events?"+q.Encode(), nil)
	if err != nil {
		return nil, err
	}
	req.Header = c.headers()
	resp, err := c.hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		io.Copy(io.Discard, resp.Body)
		return nil, fmt.Errorf("pull own: status %d", resp.StatusCode)
	}
	var events []ownEvent
	if err := json.NewDecoder(resp.Body).Decode(&events); err != nil {
		return nil, err
	}
	return events, nil
}

// inOutbox reports whether this database already holds the event.
func (s *Service) inOutbox(clientUUID string, maxSeq int64) bool {
	if clientUUID == "" {
		return false
	}
	var seq int64
	if s.db.QueryRow(s.db.Rebind(`SELECT seq FROM sync_outbox WHERE client_uuid = ?`), clientUUID).Scan(&seq) != nil {
		return false
	}
	return maxSeq <= 0 || seq <= maxSeq
}

// locateRecoveryStart finds the newest own cloud event the restored
// database already contained.
func (c *syncClient) locateRecoveryStart(s *Service) (int64, error) {
	bound := s.syncGetInt(recoverBoundSeqKey)
	var boundTime time.Time
	if v := s.settings.Get(recoverBoundTime); v != "" {
		boundTime, _ = time.Parse(nowStampLayout, v)
	}
	var matched, byTime, cursor int64
	for {
		page, err := c.fetchOwn(cursor)
		if err != nil {
			return 0, err
		}
		for _, ev := range page {
			if bound > 0 && s.inOutbox(ev.ClientUUID, bound) {
				matched = ev.ID
			}
			if !boundTime.IsZero() {
				if t, err := time.Parse(time.RFC3339Nano, ev.CreatedAt); err == nil && !t.After(boundTime) {
					byTime = ev.ID
				}
			}
			cursor = ev.ID
		}
		if len(page) < syncBatchSize {
			break
		}
	}
	if matched > 0 {
		return matched, nil
	}
	return byTime, nil
}

// runRestoreRecovery locates (once) and applies own events past the start
// cursor. An error leaves the saved cursor in place; the next call (next
// sync cycle or the button) resumes from it.
func (c *syncClient) runRestoreRecovery(s *Service) (*RestoreRecoveryResult, error) {
	res := &RestoreRecoveryResult{Applied: map[string]int{}}
	if raw := s.settings.Get(recoverCountsKey); raw != "" {
		json.Unmarshal([]byte(raw), res)
		if res.Applied == nil {
			res.Applied = map[string]int{}
		}
	}
	save := func() {
		b, _ := json.Marshal(res)
		s.settings.Set(recoverCountsKey, string(b))
	}
	if s.syncGetInt(recoverLocatedKey) != 1 {
		from, err := c.locateRecoveryStart(s)
		if err != nil {
			return res, fmt.Errorf("restore recovery: %w", err)
		}
		s.syncSetInt(recoverFromKey, from)
		s.syncSetInt(recoverCursorKey, from)
		s.syncSetInt(recoverLocatedKey, 1)
		log.Printf("[sync] restore recovery: re-applying own events after cloud id %d", from)
	}
	own := s.deviceID()
	cursor := s.syncGetInt(recoverCursorKey)
	for {
		page, err := c.fetchOwn(cursor)
		if err != nil {
			save()
			return res, fmt.Errorf("restore recovery: %w", err)
		}
		for _, ev := range page {
			s.recoverOne(ev, own, res)
			cursor = ev.ID
			s.syncSetInt(recoverCursorKey, cursor)
		}
		save()
		if len(page) < syncBatchSize {
			break
		}
	}
	if err := s.settleRecoveredPending(); err != nil {
		save()
		return res, fmt.Errorf("restore recovery: %w", err)
	}
	res.Complete = true
	s.finishRestoreRecovery(res)
	return res, nil
}

// recoverOne re-applies one own event unless this database already has it.
func (s *Service) recoverOne(ev ownEvent, own string, res *RestoreRecoveryResult) {
	if ev.DeviceID != "" && ev.DeviceID != own {
		return // defensive: the RPC only returns own events
	}
	if s.inOutbox(ev.ClientUUID, 0) || s.isSyncApplied(ev.ID) {
		res.Skipped++
		return
	}
	var orderUUID string
	newOrder := false
	if ev.Entity == "order" {
		var oe struct {
			ClientUUID string `json:"clientUuid"`
		}
		json.Unmarshal(ev.Payload, &oe)
		orderUUID = oe.ClientUUID
		var id int64
		if orderUUID != "" && s.db.QueryRow(s.db.Rebind(`SELECT id FROM orders WHERE client_uuid = ?`), orderUUID).Scan(&id) != nil {
			newOrder = true
			recoveringOrders.Store(orderUUID, true)
		}
	}
	err := s.applyEventID(ev.ID, ev.Entity, ev.Op, ev.Payload)
	if newOrder {
		var id int64
		if s.db.QueryRow(s.db.Rebind(`SELECT id FROM orders WHERE client_uuid = ?`), orderUUID).Scan(&id) == nil {
			s.AddOrderEvent(id, recoveredOrderKind, "re-imported from the cloud after a database restore", nil)
			res.Orders++
		}
		recoveringOrders.Delete(orderUUID)
	}
	if err != nil {
		log.Printf("[sync] restore recovery %s/%s: %v", ev.Entity, ev.Op, err)
		s.deadLetterApply(ev.pulledEvent, err)
		res.Failed++
	} else {
		s.markSyncApplied(ev.ID)
		res.Applied[ev.Entity]++
	}
	// Marker: this database now owns the event. Pushed (never re-sent),
	// pruned with the rest of the outbox, and seen by the backfill.
	s.db.Exec(s.db.Rebind(`INSERT INTO sync_outbox (entity, op, client_uuid, payload, pushed_at, last_error)
                VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (client_uuid) DO NOTHING`),
		ev.Entity, ev.Op, ev.ClientUUID, string(ev.Payload), nowStamp(), recoverMarkerNote)
}

// settleRecoveredPending puts recovered orders that are still PENDING (an
// open tab, an M-Pesa push never completed) back under the origin's rule:
// the origin moves an async order's stock only at completion (C3), but
// recovery re-applied its checkout deltas. Give that stock back and drop
// the recovered marker, so completion deducts once and a void of the
// pending order restores nothing, exactly as before the restore. Marker
// removal and stock commit together, so a re-run cannot do it twice.
func (s *Service) settleRecoveredPending() error {
	rows, err := s.db.Query(s.db.Rebind(`SELECT DISTINCT o.id FROM orders o
                JOIN order_events e ON e.order_id = o.id AND e.kind = ?
                WHERE o.status = ?`), recoveredOrderKind, models.OrderPending)
	if err != nil {
		return err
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
		tx, err := s.db.Begin()
		if err != nil {
			return err
		}
		res, err := tx.Exec(s.db.Rebind(`DELETE FROM order_events WHERE order_id = ? AND kind = ?`), id, recoveredOrderKind)
		if err != nil {
			tx.Rollback()
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			tx.Rollback()
			continue
		}
		items, err := s.loadItemsTx(tx, id)
		if err != nil {
			tx.Rollback()
			return err
		}
		for _, it := range items {
			var track int
			tx.QueryRow(s.db.Rebind(`SELECT COALESCE(track_stock,1) FROM products WHERE id = ?`), it.ProductID).Scan(&track)
			if track != 1 || it.ProductID == 0 {
				continue
			}
			if _, err := tx.Exec(s.db.Rebind(`UPDATE products SET stock_qty_milli = stock_qty_milli + ?, stock_qty = (stock_qty_milli + ?) / 1000 WHERE id = ?`),
				it.QtyMilli, it.QtyMilli, it.ProductID); err != nil {
				tx.Rollback()
				return err
			}
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

// finishRestoreRecovery clears the warning and records what came back.
func (s *Service) finishRestoreRecovery(res *RestoreRecoveryResult) {
	s.syncSetInt(recoverPendingKey, 0)
	s.settings.Set(restoreWarningKey, "")
	ents := make([]string, 0, len(res.Applied))
	total := 0
	for k, n := range res.Applied {
		ents = append(ents, fmt.Sprintf("%s=%d", k, n))
		total += n
	}
	sort.Strings(ents)
	msg := fmt.Sprintf("restore recovery complete: %d event(s) re-applied (%s), %d sale(s) restored, %d already present, %d quarantined",
		total, strings.Join(ents, " "), res.Orders, res.Skipped, res.Failed)
	if res.Failed > 0 {
		s.settings.Set(syncNoticeKey, "Restore recovery: "+fmt.Sprint(res.Failed)+" event(s) could not be applied yet and are retried automatically (see failed events below).")
	}
	s.Audit(0, "sync", "DB_RESTORE_RECOVERED", "sync", "", msg)
	log.Printf("[sync] %s", msg)
}

// isRecoveredOrderTx reports whether restore recovery re-imported this
// order. Its checkout stock deltas were then re-applied as events, so for
// stock purposes this till behaves like a receiver: it must not deduct
// again at completion, and must restore on a void even if it was pending.
func (s *Service) isRecoveredOrderTx(tx *sql.Tx, orderID int64) bool {
	var uuid string
	tx.QueryRow(s.db.Rebind(`SELECT COALESCE(client_uuid,'') FROM orders WHERE id = ?`), orderID).Scan(&uuid)
	if uuid != "" {
		if _, ok := recoveringOrders.Load(uuid); ok {
			return true
		}
	}
	var n int
	tx.QueryRow(s.db.Rebind(`SELECT COUNT(*) FROM order_events WHERE order_id = ? AND kind = ?`), orderID, recoveredOrderKind).Scan(&n)
	return n > 0
}
