package handlers_test

// v114_switch_shop_test.go — review #1: on a server that hosts many shops
// with public signup, a stranger could sign up as "admin", tap switch
// shop and become the admin of another shop with no password. Switching
// now needs the password of the account in the target shop.

import (
	"encoding/json"
	"testing"
)

func TestV114SwitchShopNeedsTheTargetPassword(t *testing.T) {
	t.Setenv("ALLOW_SIGNUP", "true")
	engine, _, _, _ := newTestServer(t)

	// The stranger takes the name of the default shop's admin.
	tokB, shopB := signup(t, engine, "admin", "stranger-pass-1", "Stranger Shop")
	var target string
	var shops struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	json.Unmarshal(do(t, engine, "GET", "/api/v1/shops", tokB, nil).Body.Bytes(), &shops)
	for _, s := range shops.Data {
		if s.ID != shopB {
			target = s.ID
		}
	}
	if target == "" {
		t.Fatal("the shared name should list the other shop (setup)")
	}
	for _, body := range []map[string]any{
		{"shopId": target},
		{"shopId": target, "password": "stranger-pass-1"},
	} {
		if w := do(t, engine, "POST", "/api/v1/auth/switch", tokB, body); w.Code == 200 {
			t.Fatalf("stranger switched into the other shop's admin with %v: %s", body, w.Body.String())
		}
	}

	// A real owner of two shops still switches with their own password.
	tok1, _ := signup(t, engine, "owner2", "owner2-pass-1", "Owner Shop One")
	_, shop2 := signup(t, engine, "owner2", "owner2-pass-1", "Owner Shop Two")
	w := do(t, engine, "POST", "/api/v1/auth/switch", tok1, map[string]any{"shopId": shop2, "password": "owner2-pass-1"})
	if w.Code != 200 {
		t.Fatalf("owner switch with the right password: %d %s", w.Code, w.Body.String())
	}
}
