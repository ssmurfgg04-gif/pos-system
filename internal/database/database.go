// Package database opens the datastore (SQLite WAL by default, PostgreSQL
// optional) and runs versioned, dialect-aware migrations.
package database

import (
	"database/sql"
	"fmt"

	_ "github.com/lib/pq"
	_ "modernc.org/sqlite"
)

type DB struct {
	*sql.DB
	driver string // "sqlite" | "postgres"
	path   string // sqlite file path ("" for postgres)
}

// Open initializes the datastore. SQLite runs in WAL mode with a single
// pooled connection (serialized access — see docs/DEADLOCK.md discipline:
// never issue queries while rows from another query are still open).
func Open(driver, sqlitePath, pgDSN string) (*DB, error) {
	switch driver {
	case "postgres":
		db, err := sql.Open(pgDriverName, pgDSN)
		if err != nil {
			return nil, fmt.Errorf("open postgres: %w", err)
		}
		db.SetMaxOpenConns(10)
		if err := db.Ping(); err != nil {
			return nil, fmt.Errorf("ping postgres: %w", err)
		}
		return &DB{db, "postgres", ""}, nil
	default: // sqlite
		dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)&_txlock=immediate", sqlitePath)
		db, err := sql.Open("sqlite", dsn)
		if err != nil {
			return nil, fmt.Errorf("open sqlite: %w", err)
		}
		// synchronous(FULL): every committed sale is on disk before the
		// commit returns. NORMAL (until v1.14) could drop the last few
		// minutes of sales on a hard power cut (review #16); on a till
		// the extra fsync per sale costs a few milliseconds.
		//
		// WAL + a small pool: reads run in parallel, writes serialize on
		// SQLite's write lock with busy_timeout backoff. _txlock=immediate
		// starts every transaction in WRITE mode so read-then-write txs
		// can never fail with SQLITE_BUSY_SNAPSHOT (which busy_timeout
		// does not retry). Code must still never nest queries inside an
		// open rows loop (enforced by review + regression test).
		db.SetMaxOpenConns(4)
		db.SetMaxIdleConns(4)
		if err := db.Ping(); err != nil {
			return nil, fmt.Errorf("ping sqlite: %w", err)
		}
		return &DB{db, "sqlite", sqlitePath}, nil
	}
}

func (d *DB) Driver() string { return d.driver }

func (d *DB) IsSQLite() bool { return d.driver == "sqlite" }

// Path returns the SQLite file path (empty for PostgreSQL).
func (d *DB) Path() string { return d.path }

// Rebind converts `?` placeholders to `$N` for PostgreSQL. The postgres
// driver (pgdriver.go) already rebinds every statement, so calling this is
// optional and calling it twice is harmless.
func (d *DB) Rebind(query string) string {
	if d.driver != "postgres" {
		return query
	}
	return rebindPG(query)
}

// ForUpdate returns " FOR UPDATE" on PostgreSQL and "" on SQLite. Postgres
// runs at READ COMMITTED, so a read-check-write on a balance (store credit,
// loyalty points) must lock the row; SQLite's _txlock=immediate already
// serializes writers and has no FOR UPDATE syntax.
func (d *DB) ForUpdate() string {
	if d.IsSQLite() {
		return ""
	}
	return " FOR UPDATE"
}

func (d *DB) nowExpr() string {
	if d.IsSQLite() {
		return "CURRENT_TIMESTAMP"
	}
	return "NOW()"
}
