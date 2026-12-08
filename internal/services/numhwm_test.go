package services

import (
	"context"

	"os"
	"path/filepath"
	"posapp/internal/models"
	"strings"
	"testing"
)

func mintOrderNumber(t *testing.T, s *Service) string {
	t.Helper()
	tx, err := s.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	n, err := s.nextOrderNumber(tx, 0)
	if err != nil {
		t.Fatal(err)
	}
	// Persist like a real sale so the in-database heal sees it too.
	if _, err := tx.Exec(s.db.Rebind(`INSERT INTO orders (number, status, cashier_id) VALUES (?, 'PAID', 1)`), n); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	s.noteIssuedNumber("ORD", n) // what Checkout does after its commit
	return n
}

// A database copied back from an older backup must not re-issue receipt
// numbers the till already printed after that backup.
func TestOrderNumbersSurviveDatabaseRestore(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "till.db")
	backup := filepath.Join(dir, "backup.db")

	s := p0OpenTill(t, dbPath)
	mintOrderNumber(t, s)
	mintOrderNumber(t, s)
	if _, err := s.db.Exec(`VACUUM INTO '` + backup + `'`); err != nil {
		t.Fatal(err)
	}
	mintOrderNumber(t, s)
	last := mintOrderNumber(t, s) // ...0004, printed after the backup
	s.db.Close()

	// Restore: the backup replaces the database; the sidecar stays.
	for _, ext := range []string{"", "-wal", "-shm"} {
		os.Remove(dbPath + ext)
	}
	b, err := os.ReadFile(backup)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dbPath, b, 0o600); err != nil {
		t.Fatal(err)
	}

	s2 := p0OpenTill(t, dbPath)
	next := mintOrderNumber(t, s2)
	if next <= last || strings.Contains(next, "-") {
		t.Fatalf("after restore minted %s, want a plain number above %s", next, last)
	}
}

// No sidecar (fresh till, in-memory demo): numbering is unchanged.
func TestOrderNumbersWithoutSidecar(t *testing.T) {
	s := p0OpenTill(t, filepath.Join(t.TempDir(), "fresh.db"))
	a, b := mintOrderNumber(t, s), mintOrderNumber(t, s)
	if !strings.HasSuffix(a, "0001") || !strings.HasSuffix(b, "0002") {
		t.Fatalf("got %s, %s; want ...0001, ...0002", a, b)
	}
}

// A real checkout records its number beside the database after commit.
func TestCheckoutRecordsNumberHighWaterMark(t *testing.T) {
	s, p, prod := replayFixture(t)
	o, err := s.Checkout(context.Background(), p, models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: prod, QtyMilli: 1000}},
		PaymentMethod: models.MethodCash,
	})
	if err != nil {
		t.Fatal(err)
	}
	day := o.Number[3:11]
	if got, want := s.numHWMFloor(day), 1; got != want {
		t.Fatalf("high-water mark for %s = %d after %s, want %d", day, got, o.Number, want)
	}
}
