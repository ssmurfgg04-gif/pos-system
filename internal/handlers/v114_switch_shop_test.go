package handlers_test

// v114_switch_shop_test.go — review #1: on a server that hosts many shops
// with public signup, a stranger could sign up as "admin", tap switch
// shop and become the admin of another shop with no password. Switching
// needs the password of the account in the target shop (v1.14.0).
//
// v1.14.1: an owner of several branches proves each branch's password
// once, at sign-in (login checks every shop of the username), and then
// moves between them without typing it again. The switcher lists only
// those shops, so a stranger who shares a username no longer sees the
// other shop's name.

import (
	"encoding/json"
	"testing"

	"github.com/gin-gonic/gin"
)

func shopIDs(t *testing.T, engine *gin.Engine, tok string) []string {
	t.Helper()
	var out struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	w := do(t, engine, "GET", "/api/v1/shops", tok, nil)
	if w.Code != 200 {
		t.Fatalf("list shops: %d %s", w.Code, w.Body.String())
	}
	json.Unmarshal(w.Body.Bytes(), &out)
	ids := []string{}
	for _, s := range out.Data {
		ids = append(ids, s.ID)
	}
	return ids
}

func tokenOf(t *testing.T, w interface{ Bytes() []byte }) string {
	t.Helper()
	var out struct {
		Data struct {
			Token string `json:"token"`
		} `json:"data"`
	}
	json.Unmarshal(w.Bytes(), &out)
	if out.Data.Token == "" {
		t.Fatalf("no token in %s", string(w.Bytes()))
	}
	return out.Data.Token
}

func TestV114SwitchShopNeedsTheTargetPassword(t *testing.T) {
	t.Setenv("ALLOW_SIGNUP", "true")
	engine, admin, _, _ := newTestServer(t)
	target := shopIDs(t, engine, admin)[0]

	// The stranger takes the name of the default shop's admin.
	tokB, shopB := signup(t, engine, "admin", "stranger-pass-1", "Stranger Shop")
	if ids := shopIDs(t, engine, tokB); len(ids) != 1 || ids[0] != shopB {
		t.Fatalf("a shop that only shares the username must not be listed: %v", ids)
	}
	for _, body := range []map[string]any{
		{"shopId": target},
		{"shopId": target, "password": "stranger-pass-1"},
	} {
		if w := do(t, engine, "POST", "/api/v1/auth/switch", tokB, body); w.Code == 200 {
			t.Fatalf("stranger switched into the other shop's admin with %v: %s", body, w.Body.String())
		}
	}
	// Signing in again does not link it either (the password differs).
	w := do(t, engine, "POST", "/api/v1/auth/login", "", map[string]any{"username": "admin", "password": "stranger-pass-1"})
	if w.Code != 200 {
		t.Fatalf("stranger login: %d %s", w.Code, w.Body.String())
	}
	if ids := shopIDs(t, engine, tokenOf(t, w.Body)); len(ids) != 1 {
		t.Fatalf("stranger sees another shop after sign-in: %v", ids)
	}
}

func TestV1141OwnerMovesBetweenBranchesWithoutRetyping(t *testing.T) {
	t.Setenv("ALLOW_SIGNUP", "true")
	engine, _, _, _ := newTestServer(t)
	_, shop1 := signup(t, engine, "owner2", "owner2-pass-1", "Owner Branch One")
	_, shop2 := signup(t, engine, "owner2", "owner2-pass-1", "Owner Branch Two")

	w := do(t, engine, "POST", "/api/v1/auth/login", "", map[string]any{"username": "owner2", "password": "owner2-pass-1", "shopId": shop1})
	if w.Code != 200 {
		t.Fatalf("login to branch one: %d %s", w.Code, w.Body.String())
	}
	tok1 := tokenOf(t, w.Body)
	if ids := shopIDs(t, engine, tok1); len(ids) != 2 {
		t.Fatalf("owner should see both branches, got %v", ids)
	}
	w = do(t, engine, "POST", "/api/v1/auth/switch", tok1, map[string]any{"shopId": shop2})
	if w.Code != 200 {
		t.Fatalf("switch to branch two without retyping: %d %s", w.Code, w.Body.String())
	}
	tok2 := tokenOf(t, w.Body)
	w = do(t, engine, "POST", "/api/v1/auth/switch", tok2, map[string]any{"shopId": shop1})
	if w.Code != 200 {
		t.Fatalf("switch back without retyping: %d %s", w.Code, w.Body.String())
	}

	// A password change in branch two asks for it again.
	me := do(t, engine, "GET", "/api/v1/me", tok2, nil)
	id := itoa64(dataMap(t, me)["id"])
	if w := do(t, engine, "PUT", "/api/v1/users/"+id+"/password", tok2, map[string]any{"password": "owner2-pass-2"}); w.Code != 200 {
		t.Fatalf("change password: %d %s", w.Code, w.Body.String())
	}
	if w := do(t, engine, "POST", "/api/v1/auth/switch", tok1, map[string]any{"shopId": shop2}); w.Code != 401 {
		t.Fatalf("switch after the target's password changed must ask again, got %d", w.Code)
	}
	if w := do(t, engine, "POST", "/api/v1/auth/switch", tok1, map[string]any{"shopId": shop2, "password": "owner2-pass-2"}); w.Code != 200 {
		t.Fatalf("switch with the new password: %d %s", w.Code, w.Body.String())
	}
}

// The all-branches daily report adds up only the shops this session signed
// in to, and only where the person may see reports in that shop.
func TestV1141AllBranchesReportCountsOnlyYourBranches(t *testing.T) {
	t.Setenv("ALLOW_SIGNUP", "true")
	engine, _, _, _ := newTestServer(t)
	_, shop1 := signup(t, engine, "owner3", "owner3-pass-1", "Branch A")
	tok2, shop2 := signup(t, engine, "owner3", "owner3-pass-1", "Branch B")
	strangerTok, _ := signup(t, engine, "owner3", "someone-else-1", "Not Theirs")

	countShops := func(tok string) int {
		t.Helper()
		w := do(t, engine, "GET", "/api/v1/reports/daily?shop=all", tok, nil)
		if w.Code != 200 {
			t.Fatalf("report: %d %s", w.Code, w.Body.String())
		}
		shops, _ := dataMap(t, w)["shops"].([]any)
		return len(shops)
	}
	if n := countShops(strangerTok); n != 1 {
		t.Fatalf("a shop that only shares the username sees %d shops' takings, want 1", n)
	}
	w := do(t, engine, "POST", "/api/v1/auth/login", "", map[string]any{"username": "owner3", "password": "owner3-pass-1", "shopId": shop1})
	if w.Code != 200 {
		t.Fatalf("owner login: %d %s", w.Code, w.Body.String())
	}
	if n := countShops(tokenOf(t, w.Body)); n != 2 {
		t.Fatalf("owner of two branches sees %d, want 2", n)
	}

	// owner3 hands branch B to a manager and becomes a cashier there.
	rid := roleIDByName(t, engine, tok2, "Owner")
	u := do(t, engine, "POST", "/api/v1/users", tok2, map[string]any{
		"username": "bmgr3", "password": "bmgr3-pass-0001", "roleId": rid, "fullName": "Branch B manager",
	})
	if u.Code != 200 && u.Code != 201 {
		t.Fatalf("create manager: %d %s", u.Code, u.Body.String())
	}
	me := dataMap(t, do(t, engine, "GET", "/api/v1/me", tok2, nil))
	cash := roleIDByName(t, engine, tok2, "Cashier")
	mgr := login(t, engine, "bmgr3", "bmgr3-pass-0001")
	rotateFresh(t, engine, mgr)
	mgr = login(t, engine, "bmgr3", rotatedPassword)
	if r := do(t, engine, "PUT", "/api/v1/users/"+itoa64(me["id"]), mgr, map[string]any{"username": "owner3", "roleId": cash, "fullName": "owner3"}); r.Code != 200 {
		t.Fatalf("demote owner3 at branch B: %d %s", r.Code, r.Body.String())
	}
	w = do(t, engine, "POST", "/api/v1/auth/login", "", map[string]any{"username": "owner3", "password": "owner3-pass-1", "shopId": shop1})
	if w.Code != 200 {
		t.Fatalf("owner login again: %d %s", w.Code, w.Body.String())
	}
	tokA := tokenOf(t, w.Body)
	w = do(t, engine, "GET", "/api/v1/reports/daily?shop=all", tokA, nil)
	if w.Code == 200 {
		shops, _ := dataMap(t, w)["shops"].([]any)
		for _, s := range shops {
			if s.(map[string]any)["id"] == shop2 {
				t.Fatalf("a cashier at branch B sees branch B's takings in the all-branches report")
			}
		}
		if len(shops) != 1 {
			t.Fatalf("want only branch A, got %v", shops)
		}
	} else if w.Code != 403 {
		t.Fatalf("report: %d %s", w.Code, w.Body.String())
	}
}
