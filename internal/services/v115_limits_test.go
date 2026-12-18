package services

import (
	"context"
	"errors"
	"testing"

	"posapp/internal/auth"
	"posapp/internal/models"
)

// addApprover makes a user whose role holds perms and whose PIN is pin.
func addApprover(t *testing.T, f *moneyFixture, username, role, permsJSON, pin string) int64 {
	t.Helper()
	h, err := auth.HashPassword(pin)
	if err != nil {
		t.Fatal(err)
	}
	f.s.db.Exec(`INSERT INTO roles (name, permissions) VALUES (?, ?)`, role, permsJSON)
	f.s.db.Exec(`INSERT INTO users (username, full_name, role_id, pin_hash, is_active) SELECT ?, 'Approver', id, ?, 1 FROM roles WHERE name = ?`, username, h, role)
	var id int64
	f.s.db.QueryRow(`SELECT id FROM users WHERE username = ?`, username).Scan(&id)
	return id
}

func discountSale(f *moneyFixture, discount int64, uuid string, a Approval) (*models.Order, error) {
	p := f.principal()
	p.Permissions = map[string]bool{"payments.apply_discount": true}
	req := models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}},
		PaymentMethod: models.MethodCash,
		DiscountCents: discount,
		ClientUUID:    uuid,
		ApproverID:    a.ApproverID,
		ApproverPIN:   a.ApproverPIN,
	}
	return f.s.Checkout(context.Background(), p, req)
}

func TestSmallestCap(t *testing.T) {
	if smallestCap(0, 0) != 0 || smallestCap(0, 15) != 15 || smallestCap(20, 15) != 15 || smallestCap(5, 0) != 5 {
		t.Fatal("smallestCap picks the wrong cap")
	}
}

func TestDiscountOverCapNeedsApproval(t *testing.T) {
	f := newMoneyTill(t)
	// No cap: a 20% discount goes through as before.
	if _, err := discountSale(f, 12_000, "v115-disc-0", Approval{}); err != nil {
		t.Fatalf("uncapped discount: %v", err)
	}
	_ = f.s.settings.Set("discount_cap_pct", "10")
	if _, err := discountSale(f, 6_000, "v115-disc-1", Approval{}); err != nil {
		t.Fatalf("a 10%% discount at a 10%% cap was refused: %v", err)
	}
	_, err := discountSale(f, 12_000, "v115-disc-2", Approval{})
	var ae *ApprovalError
	if !errors.As(err, &ae) || ae.Perm != "limits.override" {
		t.Fatalf("want an approval error, got %v", err)
	}
	sup := addApprover(t, f, "sup2", "Supervisor2", `["limits.override"]`, "5937")
	if _, err := discountSale(f, 12_000, "v115-disc-3", Approval{ApproverID: sup, ApproverPIN: "0000"}); !errors.As(err, &ae) {
		t.Fatalf("a wrong PIN approved the discount: %v", err)
	}
	o, err := discountSale(f, 12_000, "v115-disc-4", Approval{ApproverID: sup, ApproverPIN: "5937"})
	if err != nil || o.DiscountCents != 12_000 {
		t.Fatalf("approved discount: %+v %v", o, err)
	}
}

func TestRoleDiscountCapIsTheSmaller(t *testing.T) {
	f := newMoneyTill(t)
	_ = f.s.settings.Set("discount_cap_pct", "30")
	f.s.db.Exec(`UPDATE roles SET max_discount_pct = 5 WHERE id = ?`, f.roleID)
	if got := f.s.DiscountCapPct(f.principal()); got != 5 {
		t.Fatalf("cap = %d, want the role's 5", got)
	}
	if _, err := discountSale(f, 6_000, "v115-role-1", Approval{}); !errors.Is(err, ErrApprovalRequired) {
		t.Fatalf("a 10%% discount passed a 5%% role cap: %v", err)
	}
	// A cashier whose own role may override needs no PIN.
	p := f.principal()
	p.Permissions = map[string]bool{"payments.apply_discount": true, "limits.override": true}
	_, err := f.s.Checkout(context.Background(), p, models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: f.prodID, QtyMilli: 1000}},
		PaymentMethod: models.MethodCash, DiscountCents: 6_000, ClientUUID: "v115-role-2",
	})
	if err != nil {
		t.Fatalf("override role still asked: %v", err)
	}
}

func TestWriteoffOverCapNeedsApproval(t *testing.T) {
	f := newMoneyTill(t)
	f.s.db.Exec(`UPDATE products SET cost_cents = 10000 WHERE id = ?`, f.prodID)
	_ = f.s.settings.Set("writeoff_cap_cents", "20000")
	p := f.principal()
	if _, err := f.s.DisposeProduct(f.prodID, 2000, "damaged", "", 0, p); err != nil {
		t.Fatalf("a write-off at the cap was refused: %v", err)
	}
	var before int64
	f.s.db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID).Scan(&before)
	if _, err := f.s.DisposeProduct(f.prodID, 3000, "damaged", "", 0, p); !errors.Is(err, ErrApprovalRequired) {
		t.Fatalf("want an approval error, got %v", err)
	}
	var after int64
	f.s.db.QueryRow(`SELECT stock_qty_milli FROM products WHERE id = ?`, f.prodID).Scan(&after)
	if after != before {
		t.Fatalf("stock moved without approval: %d → %d", before, after)
	}
	sup := addApprover(t, f, "sup3", "Supervisor3", `["limits.override"]`, "7391")
	if _, err := f.s.DisposeProductApproved(f.prodID, 3000, "damaged", "", 0, p, Approval{ApproverID: sup, ApproverPIN: "7391"}); err != nil {
		t.Fatalf("approved write-off: %v", err)
	}
}
