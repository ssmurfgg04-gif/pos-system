package database

// v1141_money_permission_test.go — v43 gives "Manage eTIMS and payment
// settings for every till" to every role the old check trusted by name
// (Owner and Admin, any case, built-in or custom), and to nobody else.

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestV1141OwnerAndAdminKeepMoneySettingsOnUpgrade(t *testing.T) {
	db, err := Open("sqlite", filepath.Join(t.TempDir(), "v43.db"), "")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer db.Close()
	if err := db.Migrate(); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	// Roll back to a v1.14.0 database: drop v43 and the permission.
	db.Exec(`DELETE FROM schema_migrations WHERE version >= 43`)
	db.Exec(`UPDATE roles SET permissions = REPLACE(REPLACE(permissions, ',"settings.money"', ''), '"settings.money",', '')`)
	db.Exec(`INSERT INTO roles (name, permissions) VALUES ('Admin', '["settings.manage"]')`)
	db.Exec(`INSERT INTO roles (name, permissions) VALUES (' owner ', '["sales.create"]')`)
	db.Exec(`INSERT INTO roles (name, permissions) VALUES ('Branch Manager', '["settings.manage"]')`)
	if err := db.Migrate(); err != nil {
		t.Fatalf("re-migrate: %v", err)
	}
	rows, err := db.Query(`SELECT name, permissions FROM roles`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	seen := 0
	for rows.Next() {
		var name, perms string
		rows.Scan(&name, &perms)
		n := strings.ToLower(strings.TrimSpace(name))
		has := strings.Contains(perms, `"settings.money"`)
		want := n == "owner" || n == "admin"
		if has != want {
			t.Errorf("role %q: has settings.money = %v, want %v (%s)", name, has, want, perms)
		}
		if want {
			seen++
		}
	}
	if seen < 2 {
		t.Fatalf("expected Admin and the custom owner role, saw %d", seen)
	}
}
