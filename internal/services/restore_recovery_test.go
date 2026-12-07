package services

// M7 restore recovery: a till restored from an older backup re-imports the
// sales, stock and ledger events it made after that backup, exactly once.

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"posapp/internal/auth"
	"posapp/internal/models"
)

type tillSnapshot struct {
	orders  map[string]string // client_uuid -> number|status
	count   int
	stock   int
	balance int64
}

func snapTill(t *testing.T, s *Service) tillSnapshot {
	t.Helper()
	sn := tillSnapshot{orders: map[string]string{}}
	rows, err := s.db.Query(`SELECT client_uuid, number, status FROM orders`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var u, n, st string
		rows.Scan(&u, &n, &st)
		if _, dup := sn.orders[u]; dup {
			t.Fatalf("order %s present twice", u)
		}
		sn.orders[u] = n + "|" + st
		sn.count++
	}
	rows.Close()
	sn.stock = vaultStock(s, "SKU-P0")
	sn.balance = v34Balance(s)
	return sn
}

func sameSnap(t *testing.T, label string, got, want tillSnapshot) {
	t.Helper()
	if got.count != want.count || got.stock != want.stock || got.balance != want.balance {
		t.Fatalf("%s: orders=%d stock=%d balance=%d, want orders=%d stock=%d balance=%d",
			label, got.count, got.stock, got.balance, want.count, want.stock, want.balance)
	}
	for u, v := range want.orders {
		if got.orders[u] != v {
			t.Fatalf("%s: order %s = %q, want %q", label, u, got.orders[u], v)
		}
	}
}

func cashSale(t *testing.T, s *Service, pr *auth.Principal, prodID int64, uuid string) *models.Order {
	t.Helper()
	o, err := s.Checkout(context.Background(), pr, models.CheckoutRequest{
		Items:         []models.CheckoutItem{{ProductID: prodID, QtyMilli: 1000}},
		PaymentMethod: models.MethodCash, ClientUUID: uuid})
	if err != nil {
		t.Fatal(err)
	}
	return o
}

// restoreTill replaces the till's database file with the backup and opens
// it again, the way an owner copies a backup back after a disk failure.
func restoreTill(t *testing.T, s *Service, backup string) *Service {
	t.Helper()
	path := s.db.Path()
	s.db.Close()
	for _, ext := range []string{"", "-wal", "-shm"} {
		os.Remove(path + ext)
	}
	b, err := os.ReadFile(backup)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	return p0OpenTill(t, path)
}

func countAudit(s *Service, action string) int {
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE action = ?`, action).Scan(&n)
	return n
}

func TestRestoreRecoveryReimportsOwnSalesExactlyOnce(t *testing.T) {
	a, b, _, cb, pr, prodID, custA := v34Tills(t)
	fake := currentVaultCloud(t, a)

	// Before the backup: a cash sale and a tab sale.
	pre := cashSale(t, a, pr, prodID, "pre-cash")
	v34Tab(t, a, pr, prodID, custA, "pre-tab")
	if _, _, err := a.TeamSyncNow("t"); err != nil {
		t.Fatal(err)
	}
	backup := filepath.Join(t.TempDir(), "backup.db")
	if _, err := a.db.Exec(`VACUUM INTO ?`, backup); err != nil {
		t.Fatal(err)
	}

	// After the backup: more sales, a second tab, an async (pending) order
	// later completed, and a void of a pre-backup sale. All pushed.
	cashSale(t, a, pr, prodID, "post-cash-1")
	cashSale(t, a, pr, prodID, "post-cash-2")
	tab := v34Tab(t, a, pr, prodID, custA, "post-tab")
	if _, err := a.SettleTab(tab.ID, models.MethodCash, "", pr); err != nil {
		t.Fatal(err)
	}
	v34Tab(t, a, pr, prodID, custA, "post-tab-open")
	if _, err := a.Void(pre.ID, "customer changed mind", pr); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if _, _, err := a.TeamSyncNow("t"); err != nil {
			t.Fatal(err)
		}
	}
	want := snapTill(t, a)
	cb.pull(b)
	wantB := snapTill(t, b)

	// Restore the old database. The first recovery attempt loses the
	// network halfway (after locating its start): nothing is lost, the
	// warning stays, and the next cycle resumes.
	a2 := restoreTill(t, a, backup)
	if got := snapTill(t, a2); got.count == want.count {
		t.Fatalf("precondition: the restored DB should miss sales (has %d)", got.count)
	}
	fake.mu.Lock()
	fake.failOwnCall = fake.ownCalls + 2
	fake.mu.Unlock()
	if _, _, err := a2.TeamSyncNow("t"); err != nil {
		t.Fatal(err)
	}
	if !a2.RestoreRecoveryPending() || a2.settings.Get(restoreWarningKey) == "" {
		t.Fatal("an interrupted recovery must stay pending with its warning")
	}
	if countAudit(a2, "DB_RESTORE_DETECTED") != 1 {
		t.Fatal("restore not detected")
	}
	if _, _, err := a2.TeamSyncNow("t"); err != nil {
		t.Fatal(err)
	}
	if a2.RestoreRecoveryPending() || a2.settings.Get(restoreWarningKey) != "" {
		t.Fatal("recovery should have finished and cleared the warning")
	}
	if countAudit(a2, "DB_RESTORE_RECOVERED") != 1 {
		t.Fatal("missing DB_RESTORE_RECOVERED audit entry")
	}
	sameSnap(t, "restored till", snapTill(t, a2), want)

	// Recovered sales are this till's own: same numbers, own device,
	// cashier snapshot and payments intact.
	var dev, cashier string
	var pays int
	a2.db.QueryRow(`SELECT COALESCE(device_id,''), cashier_name FROM orders WHERE client_uuid='post-cash-1'`).Scan(&dev, &cashier)
	a2.db.QueryRow(`SELECT COUNT(*) FROM payments p JOIN orders o ON o.id=p.order_id WHERE o.client_uuid='post-cash-1'`).Scan(&pays)
	if !a2.isLocalOrigin(dev) || pays != 1 {
		t.Fatalf("recovered sale: device=%q payments=%d", dev, pays)
	}

	// A few more cycles: the backfill must not re-emit recovered sales
	// (that would move stock twice on the other tills).
	for i := 0; i < 2; i++ {
		a2.TeamSyncNow("t")
		cb.pull(b)
	}
	sameSnap(t, "other till", snapTill(t, b), wantB)
	sameSnap(t, "restored till after more cycles", snapTill(t, a2), want)

	// The open tab recovered after the restore settles with exactly one
	// deduction, as it would have on the till before the restore.
	var openID int64
	a2.db.QueryRow(`SELECT id FROM orders WHERE client_uuid='post-tab-open'`).Scan(&openID)
	var a2uid int64
	a2.db.QueryRow(`SELECT id FROM users WHERE username='cash1'`).Scan(&a2uid)
	pr2 := *pr
	pr2.ID = a2uid
	if _, err := a2.SettleTab(openID, models.MethodCash, "", &pr2); err != nil {
		t.Fatal(err)
	}
	if got := vaultStock(a2, "SKU-P0"); got != want.stock-1 {
		t.Fatalf("settling a recovered open tab: stock %d, want %d", got, want.stock-1)
	}
	want = snapTill(t, a2)

	// Running recovery again (button) changes nothing.
	res, err := a2.RecoverRestoredSales()
	if err != nil {
		t.Fatal(err)
	}
	for ent, n := range res.Applied {
		if n != 0 {
			t.Fatalf("re-run applied %d %s event(s)", n, ent)
		}
	}
	// Even replaying the whole recovered range from its start cursor.
	a2.syncSetInt(recoverPendingKey, 1)
	a2.syncSetInt(recoverLocatedKey, 1)
	a2.syncSetInt(recoverCursorKey, 0)
	a2.settings.Set(recoverCountsKey, "")
	if _, err := a2.RecoverRestoredSales(); err != nil {
		t.Fatal(err)
	}
	sameSnap(t, "after full replay", snapTill(t, a2), want)
}

// The button on a till that was never restored is a harmless no-op.
func TestRestoreRecoveryWithoutRestoreIsNoop(t *testing.T) {
	a, _, _, _, pr, prodID, custA := v34Tills(t)
	cashSale(t, a, pr, prodID, "n-1")
	v34Tab(t, a, pr, prodID, custA, "n-2")
	a.TeamSyncNow("t")
	want := snapTill(t, a)
	res, err := a.RecoverRestoredSales()
	if err != nil {
		t.Fatal(err)
	}
	if res.Orders != 0 || len(res.Applied) != 0 {
		t.Fatalf("no-op recovery applied %+v", res)
	}
	sameSnap(t, "no-op", snapTill(t, a), want)
}

func currentVaultCloud(t *testing.T, _ *Service) *vaultCloud {
	t.Helper()
	if lastVaultCloud == nil {
		t.Fatal("no fake cloud")
	}
	return lastVaultCloud
}
