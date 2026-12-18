package services

import (
	"errors"
	"testing"

	"posapp/internal/auth"
	"posapp/internal/models"
)

func TestCountDrawer(t *testing.T) {
	got, err := CountDrawer(map[string]int64{"1000": 3, "50": 2, "1": 7})
	if err != nil || got != 310_700 {
		t.Fatalf("count = %d, %v", got, err)
	}
	if _, err := CountDrawer(map[string]int64{"7": 1}); err == nil {
		t.Fatal("a 7 shilling coin was accepted")
	}
	if _, err := CountDrawer(map[string]int64{"100": -1}); err == nil {
		t.Fatal("a negative count was accepted")
	}
}

// addSupervisor makes a second user whose role holds shifts.signoff and
// whose PIN is pin.
func addSupervisor(t *testing.T, f *moneyFixture, pin string) int64 {
	t.Helper()
	h, err := auth.HashPassword(pin)
	if err != nil {
		t.Fatal(err)
	}
	f.s.db.Exec(`INSERT INTO roles (name, permissions) VALUES ('Supervisor', '["shifts.signoff","shifts.manage"]')`)
	f.s.db.Exec(`INSERT INTO users (username, full_name, role_id, pin_hash, is_active) SELECT 'sup1', 'Sue Supervisor', id, ?, 1 FROM roles WHERE name = 'Supervisor'`, h)
	var id int64
	f.s.db.QueryRow(`SELECT id FROM users WHERE username = 'sup1'`).Scan(&id)
	return id
}

func TestCashUpByNotesNeedsSignoffOverLimit(t *testing.T) {
	f := newMoneyTill(t)
	p := f.principal()
	if _, err := f.s.OpenShift(p, 5000); err != nil {
		t.Fatal(err)
	}
	if _, err := f.checkout(models.MethodCash, 0, "v115-cash-1"); err != nil {
		t.Fatal(err)
	}
	// expected = 50.00 float + 600.00 sale = 650.00; counted 500 + 100 = 600.00 → short 50.00
	_ = f.s.settings.Set("cashup_variance_limit_cents", "2000")
	sup := addSupervisor(t, f, "4826")
	in := CloseShiftInput{Counts: map[string]int64{"500": 1, "100": 1}, Note: "float miscount"}

	_, err := f.s.CloseShiftCounted(p, in)
	var ae *ApprovalError
	if !errors.As(err, &ae) || ae.Perm != "shifts.signoff" || !errors.Is(err, ErrApprovalRequired) {
		t.Fatalf("want an approval error, got %v", err)
	}
	if sh, _ := f.s.CurrentShift(p.ID); sh == nil {
		t.Fatal("the shift closed without a sign-off")
	}
	in.Approval = Approval{ApproverID: sup, ApproverPIN: "1111"}
	if _, err := f.s.CloseShiftCounted(p, in); !errors.As(err, &ae) {
		t.Fatalf("a wrong PIN closed the shift: %v", err)
	}
	in.Approval.ApproverPIN = "4826"
	closed, err := f.s.CloseShiftCounted(p, in)
	if err != nil {
		t.Fatalf("close: %v", err)
	}
	if closed.CountedCents != 60_000 || closed.VarianceCents != -5000 || closed.SignoffBy != "Sue Supervisor" || closed.CloseNote != "float miscount" {
		t.Fatalf("closed = %+v", closed)
	}
	if closed.CountDetail["500"] != 1 || closed.CountDetail["100"] != 1 || len(closed.CountDetail) != 2 {
		t.Fatalf("count detail = %v", closed.CountDetail)
	}
}

func TestCashUpUnderLimitNeedsNoSignoff(t *testing.T) {
	f := newMoneyTill(t)
	p := f.principal()
	if _, err := f.s.OpenShift(p, 0); err != nil {
		t.Fatal(err)
	}
	_ = f.s.settings.Set("cashup_variance_limit_cents", "10000")
	closed, err := f.s.CloseShiftCounted(p, CloseShiftInput{Counts: map[string]int64{"20": 2}})
	if err != nil {
		t.Fatalf("close: %v", err)
	}
	if closed.VarianceCents != 4000 || closed.SignoffBy != "" {
		t.Fatalf("closed = %+v", closed)
	}
}

func TestApproverCannotBeTheCashier(t *testing.T) {
	f := newMoneyTill(t)
	p := f.principal()
	_, err := f.s.VerifyApprover(p, "shifts.signoff", Approval{ApproverID: p.ID, ApproverPIN: "4826"}, "")
	if !errors.Is(err, ErrApprovalRequired) {
		t.Fatalf("self approval: %v", err)
	}
	sup := addSupervisor(t, f, "4826")
	list := f.s.ListApprovers("shifts.signoff")
	if len(list) != 1 || list[0].ID != sup {
		t.Fatalf("approvers = %+v", list)
	}
}
