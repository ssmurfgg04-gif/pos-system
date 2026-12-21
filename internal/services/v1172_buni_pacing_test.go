package services

import (
	"testing"
	"time"

	"posapp/internal/printer"
)

// TestSweepBuniPacing (v1.17.2) — the result check stopped running forever:
//   - no legs → no cloud call;
//   - a FAILED leg older than 24 hours is never asked about again;
//   - only recent FAILED legs → at most one call a minute;
//   - a PENDING leg → a call every tick.
//
// On the old code every tick asked about every PENDING and FAILED leg, so
// the "old failed leg" and "once a minute" checks below fail there.
func TestSweepBuniPacing(t *testing.T) {
	s := seedSTKLegService(t)
	s.printer = printer.NewWorker(s.db, s.settings)
	oldURL := cloudBaseURL
	srv := buniCloudFake(t, func(in map[string]any) map[string]any {
		return map[string]any{"ok": false, "error": "unused"}
	}, &[][]byte{})
	cloudBaseURL = srv.URL
	t.Cleanup(func() { cloudBaseURL = oldURL })
	armBuni(s)

	calls := 0
	var lastIDs []string
	s.claimBuniEventsForTest = func(ids []string) []buniClaimedEvent {
		calls++
		lastIDs = append([]string(nil), ids...)
		return nil
	}
	now := time.Now()

	// 1. Nothing at all: no call.
	s.sweepBuniAt(now)
	if calls != 0 {
		t.Fatalf("no legs: calls = %d, want 0", calls)
	}

	// 2. A FAILED leg from two days ago: never asked about again.
	_, oldID := seedBuniLeg(t, s, "ws_CO_OLDFAIL", false)
	s.db.Exec(s.db.Rebind(`UPDATE payments SET status = 'FAILED', created_at = ? WHERE id = ?`),
		now.Add(-48*time.Hour).UTC().Format("2006-01-02 15:04:05"), oldID)
	for i := 0; i < 5; i++ {
		s.sweepBuniAt(now.Add(time.Duration(i) * 5 * time.Second))
	}
	if calls != 0 {
		t.Fatalf("old failed leg: calls = %d, want 0", calls)
	}

	// 3. A FAILED leg from an hour ago: asked about, at most once a minute.
	_, recentID := seedBuniLeg(t, s, "ws_CO_RECENTFAIL", false)
	s.db.Exec(s.db.Rebind(`UPDATE payments SET status = 'FAILED', created_at = ? WHERE id = ?`),
		now.Add(-time.Hour).UTC().Format(nowStampLayout), recentID)
	for i := 0; i < 12; i++ { // one minute of 5-second ticks
		s.sweepBuniAt(now.Add(time.Duration(i) * 5 * time.Second))
	}
	if calls != 1 {
		t.Fatalf("recent failed only, one minute of ticks: calls = %d, want 1", calls)
	}
	if len(lastIDs) != 1 || lastIDs[0] != "ws_CO_RECENTFAIL" {
		t.Fatalf("asked about %v, want only the recent failed leg", lastIDs)
	}
	s.sweepBuniAt(now.Add(61 * time.Second))
	if calls != 2 {
		t.Fatalf("after a minute: calls = %d, want 2", calls)
	}

	// 4. A PENDING leg: every tick, and the recent FAILED leg rides along.
	seedBuniLeg(t, s, "ws_CO_LIVE", false)
	base := calls
	for i := 0; i < 3; i++ {
		s.sweepBuniAt(time.Now().Add(time.Duration(i) * 5 * time.Second))
	}
	if calls-base != 3 {
		t.Fatalf("pending leg: calls = %d over 3 ticks, want 3", calls-base)
	}
	if len(lastIDs) != 2 {
		t.Fatalf("pending tick asked about %v, want the live and the recent failed leg", lastIDs)
	}
}
