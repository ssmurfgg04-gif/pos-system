package handlers

// v114_autorollback_test.go — review #17: a failed update used to leave
// the till unable to start. The new build now puts the previous program
// and data back by itself, but only when that loses nothing.

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// fakeUpdate lays out a till right after an update: the live data and
// program of the NEW build, plus the pre-update archive of the old one.
func fakeUpdate(t *testing.T, archiveAge time.Duration) (dataDir, exe string) {
	t.Helper()
	dataDir = t.TempDir()
	stamp := time.Now().Add(-archiveAge).UTC().Format("20060102-150405")
	archive := filepath.Join(dataDir, "backups", "pre-update-1.13.1-"+stamp)
	os.MkdirAll(archive, 0o700)
	os.WriteFile(filepath.Join(archive, "pos.db.snap"), []byte("old data"), 0o600)
	os.WriteFile(filepath.Join(archive, "snapshots.json"), []byte(`[{"snap":"pos.db.snap","rel":"pos.db"}]`), 0o600)
	os.WriteFile(filepath.Join(archive, "ledgerpos-1.13.1.exe"), []byte("old program"), 0o755)
	os.WriteFile(filepath.Join(archive, "README.txt"), []byte("Pre-update archive\nVersion at capture: 1.13.1\n"), 0o644)
	os.WriteFile(filepath.Join(dataDir, "pos.db"), []byte("half-upgraded data"), 0o600)
	os.WriteFile(filepath.Join(dataDir, "pos.db-wal"), []byte("wal"), 0o600)
	exe = filepath.Join(t.TempDir(), "LedgerPOS.exe")
	os.WriteFile(exe, []byte("new program"), 0o755)
	return dataDir, exe
}

func read(t *testing.T, p string) string {
	t.Helper()
	raw, _ := os.ReadFile(p)
	return string(raw)
}

func TestV114FailedUpgradeRollsBackByItself(t *testing.T) {
	dataDir, exe := fakeUpdate(t, time.Minute)
	released := false
	why, ok := AutoRollbackFailedUpgrade(dataDir, "1.14.0", exe, errors.New("migration 42: boom"),
		func(time.Time) int { return 0 }, func() { released = true })
	if !ok {
		t.Fatalf("no rollback: %s", why)
	}
	if !released {
		t.Fatal("database handles were not released before files moved")
	}
	if got := read(t, exe); got != "old program" {
		t.Fatalf("program = %q, want the previous build back", got)
	}
	if got := read(t, exe+".failed-update"); got != "new program" {
		t.Fatalf("failed program kept as %q", got)
	}
	if got := read(t, filepath.Join(dataDir, "pos.db")); got != "old data" {
		t.Fatalf("data = %q, want the pre-update data", got)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "pos.db-wal")); err == nil {
		t.Fatal("a stale -wal file was left beside the restored database")
	}
	if skippedUpdate(dataDir) != "1.14.0" {
		t.Fatal("the failed version is not marked to skip in auto-updates")
	}
}

func TestV114RollbackNeverLosesSalesOrOldWork(t *testing.T) {
	cases := map[string]struct {
		age     time.Duration
		version string
		sales   int
	}{
		"sales since the update": {time.Minute, "1.14.0", 3},
		"sales unknown":          {time.Minute, "1.14.0", -1},
		"archive days old":       {72 * time.Hour, "1.14.0", 0},
		"not after an update":    {time.Minute, "1.13.1", 0},
	}
	for name, c := range cases {
		dataDir, exe := fakeUpdate(t, c.age)
		if _, ok := AutoRollbackFailedUpgrade(dataDir, c.version, exe, errors.New("boom"),
			func(time.Time) int { return c.sales }, nil); ok {
			t.Fatalf("%s: rolled back", name)
		}
		if read(t, exe) != "new program" || read(t, filepath.Join(dataDir, "pos.db")) != "half-upgraded data" {
			t.Fatalf("%s: files changed although no rollback ran", name)
		}
	}
}
