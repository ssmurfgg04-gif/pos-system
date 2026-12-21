package services

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// linkedTestService is a cloud-linked, approved till pointing at base.
func linkedTestService(t *testing.T, base string) *Service {
	t.Helper()
	s := newSyncTestService(t)
	s.settings.Set("sync_source", "cloud")
	s.settings.Set("sync_endpoint", base)
	s.settings.Set("sync_team_code", "TEST-TEAM")
	s.settings.Set("sync_bootstrap_at", time.Now().UTC().Format(time.RFC3339))
	s.settings.Set("sync_registered", "true")
	s.settings.Set("sync_approved", "true")
	s.settings.Set("sync_enabled", "true")
	return s
}

// TestOwnerPassRidesOnEveryOwnerCall (v1.17.2) — invite create, PIN-reset
// approval and the owner login save carry the cached owner pass. On the
// old code these three were sent without it, so the cloud refused them
// even after the owner typed the password.
func TestOwnerPassRidesOnEveryOwnerCall(t *testing.T) {
	var mu sync.Mutex
	got := map[string]map[string]any{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in map[string]any
		json.NewDecoder(r.Body).Decode(&in)
		fn := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
		mu.Lock()
		got[fn] = in
		mu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"ok": true, "token": "tok12345678901", "code": "12345678"})
	}))
	defer srv.Close()
	orig := ownerCapabilityTokenFor
	t.Cleanup(func() { ownerCapabilityTokenFor = orig })
	ownerCapabilityTokenFor = func(c *syncClient) string { return "pass.1" }

	s := linkedTestService(t, srv.URL)
	if _, err := s.TeamCreateInvite("Cashier", nil, ""); err != nil {
		t.Fatalf("invite: %v", err)
	}
	if _, err := s.ApprovePinReset(3, "4321"); err != nil {
		t.Fatalf("pin reset: %v", err)
	}
	if err := s.PortalPublishCredentialsSync("owner", "pw-1"); err != nil {
		t.Fatalf("owner login: %v", err)
	}
	if err := s.TeamRevokeInvite(5); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	for _, fn := range []string{"sync_create_invite", "sync_approve_pin_reset", "portal_set_credentials", "sync_revoke_invite"} {
		if got[fn] == nil {
			t.Fatalf("%s was not called", fn)
		}
		if got[fn]["p_owner_capability"] != "pass.1" {
			t.Errorf("%s sent p_owner_capability=%v, want pass.1", fn, got[fn]["p_owner_capability"])
		}
	}
}

// The waiting owner-login save returns the cloud's own words; the owner
// gate stays recognisable.
func TestPortalPublishSyncReturnsCloudError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "owner approval required, ask the shop owner"})
	}))
	defer srv.Close()
	s := linkedTestService(t, srv.URL)
	err := s.PortalPublishCredentialsSync("owner", "pw-1")
	if err == nil || !OwnerApprovalRequired(err) {
		t.Fatalf("err = %v, want the owner gate", err)
	}
	// Not linked: a plain message, no call.
	s2 := newSyncTestService(t)
	s2.settings.Set("sync_disabled", "1")
	if err := s2.PortalPublishCredentialsSync("owner", "pw-1"); err == nil {
		t.Fatal("an unlinked till must say it is not connected")
	}
}
