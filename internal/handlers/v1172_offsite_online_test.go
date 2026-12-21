package handlers_test

// v1.17.2 — off-till backups through LedgerPOS online: an approved cloud
// till with no service key saves its encrypted snapshot through the cloud's
// till-files function, prunes to offsite_keep, remembers the last good
// upload across restarts, and the copy can be listed and restored.

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"posapp/internal/database"
	"posapp/internal/offsite"
	"posapp/internal/settings"
	"posapp/internal/tillfiles"
)

type fakeBackupCloud struct {
	mu     sync.Mutex
	srv    *httptest.Server
	stored map[string][]byte // name -> encrypted bytes
	keeps  []float64
	ctype  string
}

func newFakeBackupCloud(t *testing.T) *fakeBackupCloud {
	f := &fakeBackupCloud{stored: map[string][]byte{}}
	f.srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		host := "https://" + r.Host
		if r.URL.Path == "/functions/v1/till-files" {
			var in map[string]any
			json.NewDecoder(r.Body).Decode(&in)
			switch in["action"] {
			case "backup_upload":
				name, _ := in["name"].(string)
				json.NewEncoder(w).Encode(map[string]any{"ok": true, "upload_url": host + "/up/" + name, "path": "dev-1/" + name})
			case "backup_prune":
				k, _ := in["keep"].(float64)
				f.keeps = append(f.keeps, k)
				w.Write([]byte(`{"ok":true,"deleted":0}`))
			case "backup_list":
				files := []map[string]any{}
				for name, b := range f.stored {
					files = append(files, map[string]any{"device": "dev-1", "name": name, "size": len(b), "created_at": "2026-12-21T02:00:00Z"})
				}
				json.NewEncoder(w).Encode(map[string]any{"ok": true, "files": files})
			case "backup_download":
				json.NewEncoder(w).Encode(map[string]any{"ok": true, "url": host + "/down/" + in["name"].(string)})
			default:
				w.WriteHeader(400)
			}
			return
		}
		switch {
		case r.Method == "PUT" && strings.HasPrefix(r.URL.Path, "/up/"):
			b, _ := io.ReadAll(r.Body)
			f.ctype = r.Header.Get("Content-Type")
			f.stored[strings.TrimPrefix(r.URL.Path, "/up/")] = b
			w.Write([]byte(`{}`))
		case r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/down/"):
			b, ok := f.stored[strings.TrimPrefix(r.URL.Path, "/down/")]
			if !ok {
				w.WriteHeader(404)
				return
			}
			w.Write(b)
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func offsiteTestStore(t *testing.T) (string, *settings.Store) {
	t.Helper()
	dir := t.TempDir()
	db, err := database.Open("sqlite", filepath.Join(dir, "on.db"), "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := db.Migrate(); err != nil {
		t.Fatal(err)
	}
	if err := db.Seed(true); err != nil {
		t.Fatal(err)
	}
	st, err := settings.New(db)
	if err != nil {
		t.Fatal(err)
	}
	return dir, st
}

func TestOffsiteOnlineMode(t *testing.T) {
	f := newFakeBackupCloud(t)
	dir, st := offsiteTestStore(t)
	client := &tillfiles.Client{Base: f.srv.URL, Key: "anon", DeviceID: "dev-1", SecretHash: "h", HTTP: f.srv.Client()}
	linked := true
	route := func() (*tillfiles.Client, bool) { return client, linked }

	var audits []string
	w := offsite.NewWorker(st, func(action, entity, entityID, details string) { audits = append(audits, action) })
	if w.Active() {
		t.Fatal("without the online route the worker must stay off (fresh seed)")
	}
	w.SetCloudRoute(route)
	if got := w.Mode(); got != "online" {
		t.Fatalf("mode = %q, want online for an approved cloud till with no key", got)
	}

	snap := filepath.Join(dir, "pos-snap.db")
	plain := bytes.Repeat([]byte("ledger "), 5000)
	os.WriteFile(snap, plain, 0o600)
	name, err := w.UploadNow(context.Background(), snap)
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	if !strings.HasPrefix(name, "pos-") || !strings.HasSuffix(name, ".db.enc") {
		t.Fatalf("name = %q", name)
	}
	f.mu.Lock()
	enc := f.stored[name]
	keeps := append([]float64(nil), f.keeps...)
	ctype := f.ctype
	f.mu.Unlock()
	if len(enc) == 0 || bytes.Contains(enc, plain[:200]) || !bytes.HasPrefix(enc, []byte("LPB1")) {
		t.Fatal("the online copy must be the encrypted snapshot")
	}
	if ctype != "application/octet-stream" {
		t.Fatalf("content type = %q", ctype)
	}
	if len(keeps) != 1 || keeps[0] != 14 {
		t.Fatalf("prune keep = %v, want [14] (offsite_keep)", keeps)
	}
	if st.Get(offsite.PassphraseKey) == "" {
		t.Fatal("a backup key must be made on first use")
	}
	if strings.Join(audits, ",") != "BACKUP_KEY_CREATED,BACKUP_UPLOADED" {
		t.Fatalf("audits = %v", audits)
	}

	// The last good upload survives a restart.
	w2 := offsite.NewWorker(st, func(string, string, string, string) {})
	w2.SetCloudRoute(route)
	enabled, _, lastOk, _, lastAt := w2.Status()
	if !enabled || lastOk != name || lastAt == "" {
		t.Fatalf("status after restart: enabled=%v ok=%q at=%q", enabled, lastOk, lastAt)
	}

	// Restore lists and decrypts the copy.
	out := filepath.Join(dir, "restored.db")
	got, err := offsite.CloudRestore(context.Background(), client, "", "", st.Get(offsite.PassphraseKey), out)
	if err != nil || got.Name != name {
		t.Fatalf("restore: %v (%+v)", err, got)
	}
	back, _ := os.ReadFile(out)
	if !bytes.Equal(back, plain) {
		t.Fatal("restored file differs from the snapshot")
	}
	if _, err := offsite.CloudRestore(context.Background(), client, "", "", "wrong key", filepath.Join(dir, "bad.db")); err == nil {
		t.Fatal("a wrong backup key must fail")
	}

	// The switch turns the online mode off; an unlinked till is off too.
	st.Set(offsite.CloudEnabledKey, "false")
	if w.Active() {
		t.Fatal("offsite_cloud_enabled=false must switch online backups off")
	}
	st.Set(offsite.CloudEnabledKey, "true")
	linked = false
	if w.Active() {
		t.Fatal("a till not approved on the cloud link must not use the online mode")
	}
}
