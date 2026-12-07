package services

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"testing"
	"time"

	"posapp/internal/auth"
	"posapp/internal/database"
	"posapp/internal/models"
	"posapp/internal/printer"
	"posapp/internal/settings"
)

// TestPostgresEndToEnd drives the real server-mode path against Postgres:
// migrate, sign in, LoadPrincipal, cash checkout, M-Pesa checkout completed
// by manual receipt, a store-credit checkout and a stock adjustment. These are the paths that
// broke when `?` placeholders reached lib/pq. Skipped unless
// POSTGRES_TEST_DSN is set (CI runs it against a postgres service). Each run
// gets its own schema, so it can share a database with other tests.
func TestPostgresEndToEnd(t *testing.T) {
	dsn := os.Getenv("POSTGRES_TEST_DSN")
	if dsn == "" {
		t.Skip("POSTGRES_TEST_DSN not set")
	}
	schema := fmt.Sprintf("e2e_%d", time.Now().UnixNano())
	admin, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	if _, err := admin.Exec(`CREATE SCHEMA ` + schema); err != nil {
		t.Fatalf("create schema: %v", err)
	}
	t.Cleanup(func() { admin.Exec(`DROP SCHEMA ` + schema + ` CASCADE`) })

	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	qv := u.Query()
	qv.Set("search_path", schema)
	u.RawQuery = qv.Encode()
	db, err := database.Open("postgres", "", u.String())
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer db.Close()
	if err := db.Migrate(); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	if err := db.SeedShop("PG Shop", "owner", "secret123"); err != nil {
		t.Fatalf("seed shop: %v", err)
	}
	st, err := settings.New(db)
	if err != nil {
		t.Fatalf("settings: %v", err)
	}
	s := &Service{db: db, settings: st, appVersion: "pg-e2e", printer: printer.NewWorker(db, st)}

	// Sign in the way the login handler does: hash check, then the
	// principal every authenticated request loads.
	var uid int64
	var hash string
	if err := db.QueryRow(`SELECT id, password_hash FROM users WHERE username = ?`, "owner").Scan(&uid, &hash); err != nil {
		t.Fatalf("lookup user: %v", err)
	}
	if !auth.VerifyPassword(hash, "secret123") {
		t.Fatal("password did not verify")
	}
	p, err := auth.LoadPrincipal(db, uid)
	if err != nil {
		t.Fatalf("load principal: %v", err)
	}

	// LastInsertId must work through the postgres driver.
	res, err := db.Exec(`INSERT INTO products (sku, name, category_id, price_cents, stock_qty_milli, stock_qty)
                SELECT 'PG-1', 'Widget', id, 50000, 20000, 20 FROM categories LIMIT 1`)
	if err != nil {
		t.Fatalf("insert product: %v", err)
	}
	prodID, err := res.LastInsertId()
	if err != nil || prodID == 0 {
		t.Fatalf("LastInsertId = %d, %v", prodID, err)
	}

	checkout := func(method string, custID int64, uuid string) *models.Order {
		t.Helper()
		o, err := s.Checkout(context.Background(), p, models.CheckoutRequest{
			Items:         []models.CheckoutItem{{ProductID: prodID, QtyMilli: 1000}},
			PaymentMethod: method,
			CustomerID:    custID,
			ClientUUID:    uuid,
			CustomerPhone: "0712345678",
		})
		if err != nil {
			t.Fatalf("checkout %s: %v", method, err)
		}
		return o
	}

	if o := checkout("cash", 0, "pg-e2e-cash"); o.Status != models.OrderPaid {
		t.Fatalf("cash order status %s", o.Status)
	}

	o := checkout("mpesa", 0, "pg-e2e-mpesa")
	if o.Status != models.OrderPending {
		t.Fatalf("mpesa order status %s, want PENDING", o.Status)
	}
	paid, err := s.ManualConfirm(o.ID, "SFK1AB2CD3", p)
	if err != nil {
		t.Fatalf("manual confirm: %v", err)
	}
	if paid.Status != models.OrderPaid {
		t.Fatalf("after confirm: %s", paid.Status)
	}

	cust, err := s.CreateCustomer("PG Customer", "0711000111", "", "", 0, "retail", p)
	if err != nil {
		t.Fatalf("create customer: %v", err)
	}
	if _, err := s.TopUpStoreCredit(cust.ID, 100000, "topup", p); err != nil {
		t.Fatalf("topup: %v", err)
	}
	if o := checkout("credit", cust.ID, "pg-e2e-credit"); o.Status != models.OrderPaid {
		t.Fatalf("credit order status %s", o.Status)
	}
	var credit, stock int64
	db.QueryRow(`SELECT store_credit_cents FROM customers WHERE id = ?`, cust.ID).Scan(&credit)
	if credit != 50000 {
		t.Fatalf("store credit %d, want 50000", credit)
	}
	db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, prodID).Scan(&stock)
	if stock != 17000 {
		t.Fatalf("stock %d milli, want 17000", stock)
	}

	// Stock adjustment clamps at zero with portable SQL (was scalar MAX).
	if _, err := s.AdjustProductStock(prodID, -20000, "shrink", p); err != nil {
		t.Fatalf("adjust stock: %v", err)
	}
	db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, prodID).Scan(&stock)
	if stock != 0 {
		t.Fatalf("stock after shrink %d, want 0", stock)
	}
	if _, err := s.ListExpenseTypes(); err != nil {
		t.Fatalf("expense types: %v", err)
	}
}
