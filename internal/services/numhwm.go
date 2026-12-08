package services

// numhwm.go — receipt numbers survive a database restore.
//
// Order numbers are PREFIX{YYYYMMDD}{####} from a per-day counter that
// lives IN the database (order_sequences, healed against orders.number).
// Copy an older backup over the database and that counter rolls back with
// it: the till would re-issue numbers it already printed on receipts and
// pushed to the cloud, and restore recovery then had to suffix the
// recovered sales ("...0007-XY").
//
// The fix keeps a high-water mark NEXT TO the database file (like the
// .syncgen restore token). Restoring a backup replaces the database, not
// this file, so the next number always continues past the highest one
// this till ever issued — offline too. Only the last few days are kept;
// numbers restart per day anyway.
//
// Marks are written only AFTER the sale's transaction commits, so a
// rolled-back mint can still be reused (no gaps); the floor is read in
// nextDocNumber under Service.orderSeqMu.

import (
	"encoding/json"
	"os"
	"sort"
	"strconv"
	"strings"
)

const numHWMKeepDays = 14

// numHWMFile is "" for in-memory databases (tests, demo).
func (s *Service) numHWMFile() string {
	p := s.db.Path()
	if p == "" || p == ":memory:" || strings.HasPrefix(p, "file::memory") {
		return ""
	}
	return p + ".numhwm"
}

// loadNumHWM reads day → highest sequence issued. A missing or corrupt
// file is an empty mark: the in-database heal still applies.
func (s *Service) loadNumHWM() map[string]int {
	m := map[string]int{}
	f := s.numHWMFile()
	if f == "" {
		return m
	}
	if b, err := os.ReadFile(f); err == nil {
		_ = json.Unmarshal(b, &m)
	}
	return m
}

// numHWMFloor is the highest sequence already issued on day (0 if none).
func (s *Service) numHWMFloor(day string) int {
	return s.loadNumHWM()[day]
}

// noteNumHWM records seq as issued on day. Written atomically (temp file +
// rename) so a power cut leaves the old or the new mark, never a torn one.
// Best effort: a failed write only loses the protection, never a sale.
func (s *Service) noteNumHWM(day string, seq int) {
	f := s.numHWMFile()
	if f == "" {
		return
	}
	m := s.loadNumHWM()
	if m[day] >= seq {
		return
	}
	m[day] = seq
	if len(m) > numHWMKeepDays {
		days := make([]string, 0, len(m))
		for d := range m {
			days = append(days, d)
		}
		sort.Strings(days)
		for _, d := range days[:len(days)-numHWMKeepDays] {
			delete(m, d)
		}
	}
	b, err := json.Marshal(m)
	if err != nil {
		return
	}
	tmp := f + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, f)
}

// noteIssuedNumber records a committed document number (PREFIX+YYYYMMDD+seq,
// optionally with an ingest suffix) as issued.
func (s *Service) noteIssuedNumber(prefix, number string) {
	if !strings.HasPrefix(number, prefix) || len(number) < len(prefix)+9 {
		return
	}
	rest := number[len(prefix):]
	day, tail := rest[:8], rest[8:]
	if i := strings.IndexByte(tail, '-'); i >= 0 {
		tail = tail[:i]
	}
	seq, err := strconv.Atoi(tail)
	if err != nil {
		return
	}
	s.orderSeqMu.Lock()
	defer s.orderSeqMu.Unlock()
	s.noteNumHWM(day, seq)
}
