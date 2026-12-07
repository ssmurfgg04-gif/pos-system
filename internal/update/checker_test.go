package update

// checker_test.go — the auto-OTA trust decisions (H3, M1): a malformed key
// override never downgrades to unsigned, only the current signed release
// counts as verified, stale asset data and staged files are dropped on
// refresh, and the staged file is private and re-hashed before running.

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"

	"posapp/internal/cloudmeta"
	"posapp/internal/database"
	"posapp/internal/settings"
)

// otaFake is a cloud app_config manifest + asset host + GitHub fallback
// whose published release can be changed (or pulled) mid-test.
type otaFake struct {
	mu     sync.Mutex
	priv   ed25519.PrivateKey
	tag    string // "" = manifest pulled
	asset  []byte
	noSig  bool
	srv    *httptest.Server
	assetN string
}

func newOTAFake(t *testing.T) *otaFake {
	t.Helper()
	pub, priv := testKeypair(t)
	t.Setenv("LEDGERPOS_UPDATE_PUB_KEY", base64.StdEncoding.EncodeToString(pub))
	f := &otaFake{priv: priv, tag: "v2.0.0", asset: []byte("installer-v2"), assetN: PickAsset(
		Release{Assets: []Asset{{Name: "ledgerpos-setup-windows-x64.exe"}, {Name: "ledgerpos-linux-x64.tar.xz"},
			{Name: "ledgerpos-macos-apple-silicon.zip"}, {Name: "ledgerpos-macos-intel.zip"}}}, runtime.GOOS).Name}
	if f.assetN == "" {
		t.Skip("no OTA asset for this platform")
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/rest/v1/app_config", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		rows := []map[string]string{}
		if f.tag != "" {
			sum := sha256.Sum256(f.asset)
			assets, _ := json.Marshal([]map[string]string{{"name": f.assetN,
				"url": f.srv.URL + "/dl/" + f.tag, "sha256": hex.EncodeToString(sum[:])}})
			rows = append(rows, map[string]string{"key": "update_manifest_tag", "value": f.tag},
				map[string]string{"key": "update_manifest_assets", "value": string(assets)})
			if !f.noSig {
				sig := ed25519.Sign(f.priv, ManifestSigningPayload(f.tag, string(assets)))
				rows = append(rows, map[string]string{"key": "update_manifest_sig", "value": base64.StdEncoding.EncodeToString(sig)})
			}
		}
		json.NewEncoder(w).Encode(rows)
	})
	mux.HandleFunc("/dl/", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		w.Write(f.asset)
	})
	// GitHub fallback: always reachable, no digests.
	mux.HandleFunc("/repos/x/y/releases/latest", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"tag_name":"v1.9.0","assets":[]}`))
	})
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	old := cloudmeta.BaseURL
	cloudmeta.BaseURL = f.srv.URL
	t.Cleanup(func() { cloudmeta.BaseURL = old })
	return f
}

func (f *otaFake) set(fn func(f *otaFake)) { f.mu.Lock(); fn(f); f.mu.Unlock() }

func otaChecker(t *testing.T, f *otaFake) *Checker {
	t.Helper()
	db, err := database.Open("sqlite", filepath.Join(t.TempDir(), "s.db"), "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := db.Migrate(); err != nil {
		t.Fatal(err)
	}
	st, err := settings.New(db)
	if err != nil {
		t.Fatal(err)
	}
	st.Set("update_api_base", f.srv.URL)
	c := NewChecker("1.0.0", "x/y", st)
	t.Cleanup(func() { c.mu.Lock(); c.clearStagedLocked(); c.mu.Unlock() })
	return c
}

// H3: a set-but-malformed override is an error, never "no key".
func TestMalformedPubKeyOverrideIsHardError(t *testing.T) {
	for _, bad := range []string{"not base64!!", base64.StdEncoding.EncodeToString([]byte("short"))} {
		t.Setenv("LEDGERPOS_UPDATE_PUB_KEY", bad)
		if pub, err := UpdateSigningPubKey(); err == nil || pub != nil {
			t.Fatalf("override %q: want error, got key %v", bad, pub)
		}
	}
}

// H3: with a malformed key, a perfectly signed manifest is still refused
// for unattended install (no silent drop to unsigned acceptance).
func TestMalformedPubKeyRefusesAutoOTA(t *testing.T) {
	f := newOTAFake(t)
	c := otaChecker(t, f)
	t.Setenv("LEDGERPOS_UPDATE_PUB_KEY", "garbage")
	c.Refresh(context.Background())
	if c.HasVerifiedAsset() {
		t.Fatal("malformed key: asset must not count as verified")
	}
}

func TestUnsignedManifestNotVerified(t *testing.T) {
	f := newOTAFake(t)
	f.set(func(f *otaFake) { f.noSig = true })
	c := otaChecker(t, f)
	c.Refresh(context.Background())
	if c.HasVerifiedAsset() {
		t.Fatal("unsigned manifest must not be auto-installable")
	}
}

// M1: staged file is private, current, and dropped once the release is
// pulled or replaced; stale asset fields never survive a refresh.
func TestStagedReleaseLifecycle(t *testing.T) {
	f := newOTAFake(t)
	c := otaChecker(t, f)
	ctx := context.Background()
	c.Refresh(ctx)
	if !c.Available() || !c.HasVerifiedAsset() {
		t.Fatalf("signed v2 should be available+verified: %v", c.Status())
	}
	path, err := c.Download(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		fi, err := os.Stat(filepath.Dir(path))
		if err != nil || fi.Mode().Perm() != 0o700 {
			t.Fatalf("staging dir must be 0700, got %v (%v)", fi.Mode().Perm(), err)
		}
	}
	if filepath.Dir(path) == os.TempDir() {
		t.Fatal("staged file must not sit directly in the shared temp dir")
	}
	if !c.StagedIsCurrent() {
		t.Fatal("fresh download of the signed release must be current")
	}

	// Tamper after download: re-hash before exec catches it.
	if err := os.WriteFile(path, []byte("evil"), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := c.VerifiedStaged(); err == nil {
		t.Fatal("tampered staged file must be refused")
	}
	if c.Staged() != "" {
		t.Fatal("tampered staged file must be dropped")
	}

	// Re-stage, then the owner replaces the release: staged v2 is dropped.
	if path, err = c.Download(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := c.VerifiedStaged(); err != nil {
		t.Fatalf("untouched staged file must verify: %v", err)
	}
	f.set(func(f *otaFake) { f.tag, f.asset = "v2.0.1", []byte("installer-v201") })
	c.Refresh(ctx)
	if c.Staged() != "" || c.StagedIsCurrent() {
		t.Fatal("superseded staged release must be dropped")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("dropped staged file must be deleted")
	}

	// Stage v2.0.1, then the owner PULLS it: GitHub fallback (no digest,
	// no asset for us) — stale URL/SHA cleared, nothing auto-installable.
	if _, err = c.Download(ctx); err != nil {
		t.Fatal(err)
	}
	f.set(func(f *otaFake) { f.tag = "" })
	c.Refresh(ctx)
	if c.HasVerifiedAsset() || c.StagedIsCurrent() || c.Staged() != "" {
		t.Fatalf("pulled release must not stay installable: %v", c.Status())
	}
	if c.Status()["url"] != "" {
		t.Fatalf("stale asset URL survived refresh: %v", c.Status()["url"])
	}
}
