package services

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"testing"
	"time"

	"posapp/internal/auth"
	"posapp/internal/database"
	"posapp/internal/printer"
	"posapp/internal/settings"
)

// TestPostgresInvoiceStock runs the invoice save on Postgres, where several
// shops share one server. Skipped unless POSTGRES_TEST_DSN is set.
func TestPostgresInvoiceStock(t *testing.T) {
	dsn := os.Getenv("POSTGRES_TEST_DSN")
	if dsn == "" {
		t.Skip("POSTGRES_TEST_DSN not set")
	}
	schema := fmt.Sprintf("inv_%d", time.Now().UnixNano())
	admin, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	if _, err := admin.Exec(`CREATE SCHEMA ` + schema); err != nil {
		t.Fatal(err)
	}
	defer admin.Exec(`DROP SCHEMA ` + schema + ` CASCADE`)
	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	db, err := database.Open("postgres", "", u.String())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := db.Migrate(); err != nil {
		t.Fatal(err)
	}
	if err := db.SeedShop("PG Shop", "owner", "secret123"); err != nil {
		t.Fatal(err)
	}
	st, err := settings.New(db)
	if err != nil {
		t.Fatal(err)
	}
	s := &Service{db: db, settings: st, appVersion: "pg-e2e", printer: printer.NewWorker(db, st)}
	var uid int64
	db.QueryRow(`SELECT id FROM users WHERE username = 'owner'`).Scan(&uid)
	p, err := auth.LoadPrincipal(db, uid)
	if err != nil {
		t.Fatal(err)
	}
	f := &moneyFixture{s: s, userID: uid}
	if err := db.QueryRow(`INSERT INTO products (sku, name, category_id, price_cents, stock_qty_milli, stock_qty)
		SELECT 'PG-1', 'Widget', id, 50000, 20000, 20 FROM categories LIMIT 1 RETURNING id`).Scan(&f.prodID); err != nil {
		t.Fatal(err)
	}

	po, err := s.AddInvoiceStock(invoiceInput(f, "pg-1"), p)
	if err != nil || po.Status != "RECEIVED" || len(po.Items) != 2 {
		t.Fatalf("add = %+v, %v", po, err)
	}
	if again, err := s.AddInvoiceStock(invoiceInput(f, "pg-1"), p); err != nil || again.ID != po.ID {
		t.Fatalf("retry = %+v, %v", again, err)
	}
	if n := count(f, `SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID); n != 60000 {
		t.Fatalf("stock = %d, want 60000", n)
	}
	var dup *DuplicateInvoiceError
	if _, err := s.AddInvoiceStock(invoiceInput(f, "pg-2"), p); !errors.As(err, &dup) || dup.Number != po.Number {
		t.Fatalf("same invoice again = %v", err)
	}
	// A second one from the same supplier updates the remembered wording.
	in := invoiceInput(f, "pg-3")
	in.AllowDuplicate, in.Lines = true, in.Lines[:1]
	in.Lines[0].PackSize = 24
	if _, err := s.AddInvoiceStock(in, p); err != nil {
		t.Fatal(err)
	}
	names, err := s.SupplierItemNames(po.SupplierID)
	if err != nil || len(names) != 2 {
		t.Fatalf("names = %+v, %v", names, err)
	}
	for _, n := range names {
		if n.ProductID == f.prodID && n.PackSize != 24 {
			t.Fatalf("pack size not updated: %+v", n)
		}
	}
}
