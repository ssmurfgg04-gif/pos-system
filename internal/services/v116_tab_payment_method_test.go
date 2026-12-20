package services

import (
	"errors"
	"testing"

	"posapp/internal/models"
)

// v1.16: a tab payment says how the money came in. Cash lands in the
// drawer (the shift close expects it); an M-Pesa code is recorded on the
// ledger line, may pay only once, and leaves the drawer count alone.
func TestRecordCustomerPaymentVia(t *testing.T) {
	f := newMoneyTill(t)
	if _, err := f.checkout(models.MethodAccount, f.cust.ID, "v116-tab-1"); err != nil {
		t.Fatal(err)
	}
	owed := f.balance(f.cust.ID)
	if owed <= 20_000 {
		t.Fatalf("tab balance = %d", owed)
	}
	drawer := func() int64 {
		var n int64
		f.s.db.QueryRow(`SELECT COALESCE(SUM(amount_cents),0) FROM drawer_moves WHERE kind = ?`, DrawerTabPayment).Scan(&n)
		return n
	}

	// M-Pesa: balance drops, drawer untouched, code on the ledger line.
	if _, err := f.s.RecordCustomerPaymentVia(f.cust.ID, 10_000, "mpesa", "slk4ab12cd", "", f.principal()); err != nil {
		t.Fatal(err)
	}
	if got := f.balance(f.cust.ID); got != owed-10_000 {
		t.Fatalf("balance after M-Pesa = %d, want %d", got, owed-10_000)
	}
	if d := drawer(); d != 0 {
		t.Fatalf("M-Pesa tab payment moved the drawer by %d", d)
	}
	var note string
	f.s.db.QueryRow(`SELECT note FROM customer_ledger WHERE customer_id = ? AND kind = ? ORDER BY id DESC LIMIT 1`, f.cust.ID, models.LedgerPayment).Scan(&note)
	if note != "M-Pesa SLK4AB12CD" {
		t.Fatalf("ledger note = %q", note)
	}

	// The same code can't pay twice.
	if _, err := f.s.RecordCustomerPaymentVia(f.cust.ID, 5_000, "mpesa", "SLK4AB12CD", "again", f.principal()); !errors.Is(err, ErrDuplicateReceipt) {
		t.Fatalf("reused code: err = %v", err)
	}
	// A malformed code or an unknown method is refused before anything moves.
	if _, err := f.s.RecordCustomerPaymentVia(f.cust.ID, 5_000, "mpesa", "SHORT", "", f.principal()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad code: err = %v", err)
	}
	if _, err := f.s.RecordCustomerPaymentVia(f.cust.ID, 5_000, "cheque", "", "", f.principal()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad method: err = %v", err)
	}
	if got := f.balance(f.cust.ID); got != owed-10_000 {
		t.Fatalf("refused payments moved the balance to %d", got)
	}

	// Cash (and the old call, which means cash) lands in the drawer.
	if _, err := f.s.RecordCustomerPaymentVia(f.cust.ID, 4_000, "cash", "IGNORED123", "", f.principal()); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.RecordCustomerPayment(f.cust.ID, 1_000, "", f.principal()); err != nil {
		t.Fatal(err)
	}
	if d := drawer(); d != 5_000 {
		t.Fatalf("drawer after cash = %d, want 5000", d)
	}
	if got := f.balance(f.cust.ID); got != owed-15_000 {
		t.Fatalf("balance after cash = %d, want %d", got, owed-15_000)
	}
}
