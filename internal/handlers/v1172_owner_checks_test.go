package handlers_test

// v1172_owner_checks_test.go — the owner pass is back (v1.17.2): when the
// cloud refuses an owner-only action without a valid owner pass, the till
// answers 403 + code "owner_approval_required" (the frontend opens the
// Owner password dialog, gets the pass, retries once). Owner checks row:
// status read + turning it on with the owner's local password.

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"posapp/internal/services"
)

const ownerGateMsg = "owner approval required, ask the shop owner"
const ownerSetupMsg = "owner approval required: set the owner cloud password first (Settings → Team)"

type ownerGateCloud struct {
	mu          sync.Mutex
	srv         *httptest.Server
	portalReply map[string]any
	portalSync  []map[string]any
	checksOn    bool
	pinGate     string
}

func newOwnerGateCloud(t *testing.T) *ownerGateCloud {
	t.Helper()
	f := &ownerGateCloud{portalReply: map[string]any{"ok": true}, pinGate: ownerGateMsg}
	mux := http.NewServeMux()
	reply := func(w http.ResponseWriter, v any) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(v)
	}
	read := func(r *http.Request) map[string]any {
		var in map[string]any
		_ = json.NewDecoder(r.Body).Decode(&in)
		return in
	}
	mux.HandleFunc("/rest/v1/rpc/sync_create_invite", func(w http.ResponseWriter, r *http.Request) {
		in := read(r)
		if in["p_owner_capability"] != "cap.ok" {
			reply(w, map[string]any{"ok": false, "error": ownerGateMsg})
			return
		}
		reply(w, map[string]any{"ok": true, "token": "invitetoken12345", "team_code": "TEST-TEAM", "role_name": "Cashier", "expires_at": "2100-01-01T00:00:00Z"})
	})
	mux.HandleFunc("/rest/v1/rpc/sync_approve_pin_reset", func(w http.ResponseWriter, r *http.Request) {
		_ = read(r)
		f.mu.Lock()
		msg := f.pinGate
		f.mu.Unlock()
		reply(w, map[string]any{"ok": false, "error": msg})
	})
	mux.HandleFunc("/rest/v1/rpc/owner_mint_capability", func(w http.ResponseWriter, r *http.Request) {
		in := read(r)
		if in["p_password"] != "owner-pass" {
			reply(w, map[string]any{"ok": false, "error": "those owner credentials were not recognized for this store"})
			return
		}
		reply(w, map[string]any{"ok": true, "capability": "cap.ok", "teamCode": "TEST-TEAM", "owner": "admin", "expiresAt": "2100-01-01T00:00:00Z"})
	})
	mux.HandleFunc("/rest/v1/rpc/portal_set_credentials", func(w http.ResponseWriter, r *http.Request) {
		in := read(r)
		f.mu.Lock()
		defer f.mu.Unlock()
		f.portalSync = append(f.portalSync, in)
		reply(w, f.portalReply)
	})
	mux.HandleFunc("/rest/v1/rpc/owner_checks_status", func(w http.ResponseWriter, r *http.Request) {
		_ = read(r)
		f.mu.Lock()
		on := f.checksOn
		f.mu.Unlock()
		if on {
			reply(w, map[string]any{"ok": true, "on": true, "username": "admin", "set_at": "2026-12-21T06:00:00Z"})
			return
		}
		reply(w, map[string]any{"ok": true, "on": false, "username": "", "set_at": nil})
	})
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	return f
}

func errBody(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
		t.Fatalf("body: %v (%s)", err, w.Body.String())
	}
	return m
}

// The cloud's owner gate becomes a recognisable 403; with the owner pass
// minted, the same action goes through (the pass rides along). On the old
// code the gate came back as a plain 422 and invite create sent no pass.
func TestOwnerGateAnswers403AndPassRidesAlong(t *testing.T) {
	services.ClearOwnerCapability()
	t.Cleanup(services.ClearOwnerCapability)
	f := newOwnerGateCloud(t)
	engine, _, _ := wireCloudEngine(t, f.srv.URL)
	admin := rotatedLogin(t, engine, "admin", "admin123")

	w := do(t, engine, "POST", "/api/v1/team-sync/invites", admin, map[string]any{"roleName": "Cashier"})
	if w.Code != 403 {
		t.Fatalf("invite without owner pass: code=%d body=%s, want 403", w.Code, w.Body.String())
	}
	b := errBody(t, w)
	if b["code"] != "owner_approval_required" || b["ownerSetupNeeded"] != false {
		t.Fatalf("gate body = %v", b)
	}

	w = do(t, engine, "POST", "/api/v1/team-sync/owner-approval", admin, map[string]any{"username": "admin", "password": "owner-pass"})
	if w.Code != 200 {
		t.Fatalf("mint: code=%d body=%s", w.Code, w.Body.String())
	}
	w = do(t, engine, "POST", "/api/v1/team-sync/invites", admin, map[string]any{"roleName": "Cashier"})
	if w.Code != 200 {
		t.Fatalf("invite with owner pass: code=%d body=%s, want 200", w.Code, w.Body.String())
	}
}

// "No owner login yet" is told apart, so the app can point at Owner checks.
func TestOwnerGateSetupNeeded(t *testing.T) {
	services.ClearOwnerCapability()
	t.Cleanup(services.ClearOwnerCapability)
	f := newOwnerGateCloud(t)
	f.pinGate = ownerSetupMsg
	engine, _, _ := wireCloudEngine(t, f.srv.URL)
	admin := rotatedLogin(t, engine, "admin", "admin123")

	w := do(t, engine, "POST", "/api/v1/team-sync/pin-resets/approve", admin, map[string]any{"requestId": 7})
	if w.Code != 403 {
		t.Fatalf("pin reset approve: code=%d body=%s, want 403", w.Code, w.Body.String())
	}
	if b := errBody(t, w); b["code"] != "owner_approval_required" || b["ownerSetupNeeded"] != true {
		t.Fatalf("setup body = %v", b)
	}
}

// Owner checks: status, wrong local password (422, session kept), the
// right one saves the owner login online and waits for the answer, and a
// cloud refusal comes back as the cloud's words (or the owner gate).
func TestOwnerChecksRow(t *testing.T) {
	services.ClearOwnerCapability()
	t.Cleanup(services.ClearOwnerCapability)
	f := newOwnerGateCloud(t)
	engine, _, _ := wireCloudEngine(t, f.srv.URL)
	admin := rotatedLogin(t, engine, "admin", "admin123")
	w := do(t, engine, "GET", "/api/v1/team-sync/owner-checks", admin, nil)
	if w.Code != 200 {
		t.Fatalf("status: code=%d body=%s", w.Code, w.Body.String())
	}
	d := dataMap(t, w)
	if d["on"] != false || d["canSet"] != true || d["linked"] != true {
		t.Fatalf("status = %v", d)
	}

	w = do(t, engine, "POST", "/api/v1/team-sync/owner-checks", admin, map[string]any{"password": "nope"})
	if w.Code != 422 {
		t.Fatalf("wrong password: code=%d, want 422", w.Code)
	}
	if w = do(t, engine, "GET", "/api/v1/settings", admin, nil); w.Code != 200 {
		t.Fatalf("session lost after wrong password: %d", w.Code)
	}

	f.mu.Lock()
	f.portalReply = map[string]any{"ok": false, "error": "the cloud said no"}
	f.mu.Unlock()
	w = do(t, engine, "POST", "/api/v1/team-sync/owner-checks", admin, map[string]any{"password": rotatedPassword})
	if w.Code != 502 || errBody(t, w)["error"] != "the cloud said no" {
		t.Fatalf("cloud refusal: code=%d body=%s", w.Code, w.Body.String())
	}

	f.mu.Lock()
	f.portalReply = map[string]any{"ok": false, "error": ownerGateMsg}
	f.mu.Unlock()
	w = do(t, engine, "POST", "/api/v1/team-sync/owner-checks", admin, map[string]any{"password": rotatedPassword})
	if w.Code != 403 || errBody(t, w)["code"] != "owner_approval_required" {
		t.Fatalf("change needs owner pass: code=%d body=%s", w.Code, w.Body.String())
	}

	f.mu.Lock()
	f.portalReply = map[string]any{"ok": true}
	f.mu.Unlock()
	w = do(t, engine, "POST", "/api/v1/team-sync/owner-checks", admin, map[string]any{"password": rotatedPassword})
	if w.Code != 200 {
		t.Fatalf("turn on: code=%d body=%s", w.Code, w.Body.String())
	}
	if d := dataMap(t, w); d["on"] != true || d["username"] != "admin" {
		t.Fatalf("after turn on = %v", d)
	}
}
