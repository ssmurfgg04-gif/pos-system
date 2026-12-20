package settings

import (
	"testing"

	"posapp/internal/database"
)

// v1.16: modules_off defaults to empty (every module on), is in the public
// branding every signed-in role reads, and only takes known module names.
func TestModulesOffDefaultAndValidation(t *testing.T) {
	if v, ok := database.DefaultSettings["modules_off"]; !ok || v != "" {
		t.Fatalf("modules_off default = %q (present %v), want empty", v, ok)
	}
	if !AllowedKeys()["modules_off"] {
		t.Fatal("modules_off must be writable through the owner settings API")
	}
	st, _ := seededStore(t)
	if got := st.Get("modules_off"); got != "" {
		t.Fatalf("seeded modules_off = %q, want empty", got)
	}
	if b := st.Branding(); b["modules_off"] != "" {
		t.Fatalf("branding modules_off = %v, want empty", b["modules_off"])
	}
	if _, err := st.Update(map[string]string{"modules_off": "quotes,design"}); err != nil {
		t.Fatalf("valid modules_off rejected: %v", err)
	}
	if b := st.Branding(); b["modules_off"] != "quotes,design" {
		t.Fatalf("branding modules_off = %v, want quotes,design", b["modules_off"])
	}
	if _, err := st.Update(map[string]string{"modules_off": "quotes,sell"}); err == nil {
		t.Fatal("modules_off must reject a module that cannot be switched off")
	}
	if got := st.Get("modules_off"); got != "quotes,design" {
		t.Fatalf("rejected update changed modules_off to %q", got)
	}
	if _, err := st.Update(map[string]string{"modules_off": ""}); err != nil {
		t.Fatalf("clearing modules_off rejected: %v", err)
	}
}
