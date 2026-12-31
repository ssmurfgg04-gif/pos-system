// Package dbtest makes tests that need a till database quick. Only tests may
// import it (hash_test.go checks that).
//
// Building the database runs every migration, and hashing a password is slow
// on purpose. Nearly every test did both, which was most of the time the
// checks took. Here the database is built once for each test program and
// copied, and passwords get the cheapest hash bcrypt allows.
package dbtest

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"

	"posapp/internal/database"
	"posapp/internal/hash"
)

func init() { hash.CheapForTests() }

var blank = sync.OnceValues(func() ([]byte, error) {
	dir, err := os.MkdirTemp("", "dbtest")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	db, err := database.Open("sqlite", filepath.Join(dir, "built.db"), "")
	if err != nil {
		return nil, err
	}
	defer db.Close()
	if err := db.Migrate(); err != nil {
		return nil, fmt.Errorf("migrate: %w", err)
	}
	out := filepath.Join(dir, "blank.db")
	if _, err := db.Exec(`VACUUM INTO ?`, out); err != nil {
		return nil, err
	}
	return os.ReadFile(out)
})

// Open opens the SQLite database at path. A new one starts with every
// migration already in place; one that exists is opened as it is.
func Open(path string) (*database.DB, error) {
	if _, err := os.Stat(path); os.IsNotExist(err) {
		b, err := blank()
		if err != nil {
			return nil, err
		}
		if err := os.WriteFile(path, b, 0o600); err != nil {
			return nil, err
		}
	}
	return database.Open("sqlite", path, "")
}
