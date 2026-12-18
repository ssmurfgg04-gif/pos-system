package services

// v1141_branches_test.go — v1.14.1, clients with several branches.

import (
	"testing"
)

// Other tills used to accept payment, tax and eTIMS settings only from a
// role named exactly Owner or Admin, so a branch manager's custom role
// could never set them for the branch. Now the permission decides.
func TestV1141BranchManagerCanShareMoneySettings(t *testing.T) {
	a, b, _, cb, _, _, _ := v34Tills(t)
	a.db.Exec(`INSERT INTO roles (name, permissions) VALUES ('Branch Manager', '["settings.manage","settings.money"]')`)
	a.db.Exec(`INSERT INTO roles (name, permissions) VALUES ('Shift Lead', '["settings.manage"]')`)

	a.settings.Set("paybill_number", "400200")
	a.EmitConfigAs([]string{"paybill_number"}, "Branch Manager", "mgr")
	a.TeamSyncNow("t")
	cb.pull(b)
	if got := b.settings.Get("paybill_number"); got != "400200" {
		t.Fatalf("a branch manager with the permission could not set the paybill for the branch: %q", got)
	}

	a.settings.Set("paybill_number", "999999")
	a.EmitConfigAs([]string{"paybill_number"}, "Shift Lead", "lead")
	a.TeamSyncNow("t")
	cb.pull(b)
	if got := b.settings.Get("paybill_number"); got != "400200" {
		t.Fatalf("a role without the permission changed the paybill on another till: %q", got)
	}

	// Events from v1.14.0 tills carry no flag: Owner/Admin by name, as before.
	if err := b.applyConfig([]byte(`{"values":{"till_number":"5555"},"actorRole":"Owner"}`)); err != nil {
		t.Fatal(err)
	}
	if b.settings.Get("till_number") != "5555" {
		t.Fatal("an older till's Owner event was refused")
	}
	// A newer till that says its Owner role lacks the permission is refused.
	if err := b.applyConfig([]byte(`{"values":{"till_number":"6666"},"actorRole":"Owner","actorCanMoney":false}`)); err != nil {
		t.Fatal(err)
	}
	if b.settings.Get("till_number") != "5555" {
		t.Fatal("an event whose author lacks the permission was applied")
	}
}

// One team is one branch: every till of a team reports to KRA under the
// same branch ID. A till warns when another till of its team calls the
// store by another name or address than the one typed on it.
func TestV1141TeamThatLooksLikeTwoBranchesWarns(t *testing.T) {
	_, b, _, _, _, _, _ := v34Tills(t)
	b.settings.Set("store_name", "Mama Shop Thika")
	b.NoteLocalStoreIdentity([]string{"store_name"})

	// Same name from another till: nothing to say.
	b.applyConfig([]byte(`{"values":{"store_name":"Mama Shop Thika"},"actorRole":"Owner","actorUsername":"boss"}`))
	if w := b.EtimsStatusNow().BranchWarning; w != "" {
		t.Fatalf("warned on the same name: %s", w)
	}
	b.applyConfig([]byte(`{"values":{"store_name":"Mama Shop Nairobi CBD"},"actorRole":"Owner","actorUsername":"boss"}`))
	w := b.EtimsStatusNow().BranchWarning
	if w == "" {
		t.Fatal("no warning when another till of the team calls itself another shop")
	}
	b.DismissBranchWarning()
	if w := b.EtimsStatusNow().BranchWarning; w != "" {
		t.Fatalf("warning stayed after dismiss: %s", w)
	}
	// After the dismiss the team's name is this till's own: no new warning.
	b.applyConfig([]byte(`{"values":{"store_name":"Mama Shop Nairobi CBD"},"actorRole":"Owner"}`))
	if w := b.EtimsStatusNow().BranchWarning; w != "" {
		t.Fatalf("warned again after the user said they are one branch: %s", w)
	}
}
