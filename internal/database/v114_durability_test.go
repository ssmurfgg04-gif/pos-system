package database

// v114_durability_test.go — review #16: a committed sale must survive a
// hard power cut. SQLite only promises that with synchronous=FULL; the
// old NORMAL setting could drop the last commits on power loss. Every
// pooled connection must carry the setting, not just the first.

import (
	"context"
	"path/filepath"
	"testing"
)

func TestV114EveryConnectionSavesFully(t *testing.T) {
	db, err := Open("sqlite", filepath.Join(t.TempDir(), "durable.db"), "")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	// Hold several connections at once so the pool has to open new ones.
	for i := 0; i < 4; i++ {
		conn, err := db.Conn(ctx)
		if err != nil {
			t.Fatalf("conn %d: %v", i, err)
		}
		defer conn.Close()
		var mode int
		if err := conn.QueryRowContext(ctx, `PRAGMA synchronous`).Scan(&mode); err != nil {
			t.Fatalf("pragma: %v", err)
		}
		if mode != 2 { // 0 OFF, 1 NORMAL, 2 FULL, 3 EXTRA
			t.Fatalf("connection %d: synchronous = %d, want 2 (FULL)", i, mode)
		}
	}
}

// v42 records every shelf-price change, whichever path makes it, so an
// offline sale's older price can be checked against what the shelf said.
func TestV114PriceChangesAreRecorded(t *testing.T) {
	db, err := Open("sqlite", filepath.Join(t.TempDir(), "prices.db"), "")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer db.Close()
	if err := db.Migrate(); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	db.Exec(`INSERT INTO categories (name, slug) VALUES ('C', 'c')`)
	db.Exec(`INSERT INTO products (sku, name, category_id, price_cents) SELECT 'P1', 'P1', id, 500 FROM categories LIMIT 1`)
	db.Exec(`UPDATE products SET name = 'renamed' WHERE sku = 'P1'`) // not a price change
	db.Exec(`UPDATE products SET price_cents = 700 WHERE sku = 'P1'`)
	var n int
	var oldP, newP int64
	var at string
	db.QueryRow(`SELECT COUNT(*) FROM product_price_history`).Scan(&n)
	db.QueryRow(`SELECT old_price_cents, new_price_cents, changed_at FROM product_price_history`).Scan(&oldP, &newP, &at)
	if n != 1 || oldP != 500 || newP != 700 || len(at) != len("2006-01-02T15:04:05.000Z") {
		t.Fatalf("history rows=%d old=%d new=%d at=%q, want 1 row 500→700 with a stamp", n, oldP, newP, at)
	}
}
