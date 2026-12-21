package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"posapp/internal/cloudmeta"
	"posapp/internal/settings"
)

// Repo is the releases home (matches scripts/create_release.py).
const Repo = "ssmurfgg04-gif/pos-system"

// Checker caches the latest known release (boot + daily refresh + manual).
type Checker struct {
	current string
	repo    string
	store   *settings.Store

	mu        sync.Mutex
	available bool
	latest    string
	notes     string
	assetURL  string
	assetName string
	assetSHA  string
	checkedAt string
	lastErr   string
	// signed: the current release info came from a cloud manifest whose
	// ed25519 signature verified on the LAST refresh. Cleared by any
	// refresh that did not verify (GitHub fallback, offline, pulled).
	signed bool
	// The staged download and the release it belongs to (M1): auto-OTA
	// installs it only while it is still that signed, published release.
	staged    string
	stagedDir string
	stagedTag string
	stagedSHA string
}

// NewChecker builds the checker; current is main.version ("dev" disables).
func NewChecker(current, repo string, st *settings.Store) *Checker {
	return &Checker{current: current, repo: repo, store: st}
}

// Status is the JSON shape for GET /system/update.
func (c *Checker) Status() map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return map[string]any{
		"current":         c.current,
		"latest":          c.latest,
		"notes":           c.notes,
		"url":             c.assetURL,
		"updateAvailable": c.available,
		"checkedAt":       c.checkedAt,
		"lastError":       c.lastErr,
		"staged":          c.staged != "",
	}
}

// Available reports whether the last check found a newer release.
func (c *Checker) Available() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.available
}

// HasVerifiedAsset reports whether the picked asset comes from a cloud
// manifest that verified on the last refresh and carries a SHA-256.
// Unattended (auto-OTA) installs require it; GitHub fallback assets are
// manual-install only.
func (c *Checker) HasVerifiedAsset() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.signed && c.assetSHA != ""
}

// StagedIsCurrent reports whether the staged download is exactly the
// current, signed, still-published release for this platform (same tag,
// same SHA-256). A release pulled or replaced after staging fails this.
func (c *Checker) StagedIsCurrent() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.staged != "" && c.signed && c.available && c.assetSHA != "" &&
		c.stagedTag == c.latest && strings.EqualFold(c.stagedSHA, c.assetSHA)
}

// Refresh checks once. The cloud manifest (app_config in the fleet
// project) is the primary channel — the owner publishes/pulls updates
// with a SQL UPDATE; GitHub Releases is the fallback when the cloud has
// no manifest or is unreachable.
func (c *Checker) Refresh(ctx context.Context) {
	if c.store.Get("update_channel") == "off" {
		return
	}
	// v1.18: a copy built from source updates by being rebuilt. Offering the
	// official installer would swap it for a build tied to the LedgerPOS
	// service instead of the builder's own.
	if cloudmeta.HomeBuilt() && !underGoTest() {
		c.mu.Lock()
		c.checkedAt = time.Now().Format(time.RFC3339)
		c.lastErr = "copies built from source don't check for updates; rebuild from the latest source instead"
		c.available = false
		c.mu.Unlock()
		return
	}
	rel, err := c.checkSignedCloudManifest(ctx)
	signed := err == nil
	if err != nil {
		log.Printf("[update] cloud manifest: %v, falling back to GitHub", err)
		apiBase := c.store.Get("update_api_base")
		if apiBase == "" {
			apiBase = "https://api.github.com"
		}
		rel, err = Check(ctx, apiBase, c.repo)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.checkedAt = time.Now().Format(time.RFC3339)
	c.signed = signed
	if err != nil {
		c.lastErr = err.Error()
		log.Printf("[update] check failed: %v", err)
		return
	}
	c.lastErr = ""
	c.latest = rel.Tag
	c.notes = rel.Notes
	c.available = IsNewer(c.current, rel.Tag)
	// Always replace the asset fields: a release without an asset for this
	// platform must not leave the previous release's URL/SHA behind.
	asset := CurrentPlatformAsset(rel)
	c.assetURL, c.assetName, c.assetSHA = asset.URL, asset.Name, asset.SHA256
	// A staged file for another release (pulled, superseded) is dropped.
	if c.staged != "" && (c.stagedTag != c.latest || !strings.EqualFold(c.stagedSHA, c.assetSHA)) {
		log.Printf("[update] dropping staged %s: no longer the published release", c.stagedTag)
		c.clearStagedLocked()
	}
}

// clearStagedLocked removes the staged download. Caller holds c.mu.
func (c *Checker) clearStagedLocked() {
	if c.stagedDir != "" {
		os.RemoveAll(c.stagedDir)
	}
	c.staged, c.stagedDir, c.stagedTag, c.stagedSHA = "", "", "", ""
}

// checkSignedCloudManifest fetches the cloud manifest and enforces the
// ed25519 signature when a public key is compiled in. A bad/missing
// signature is a hard error (→ GitHub fallback, which is manual-install
// only): an attacker who can write app_config rows can otherwise steer
// every till at an arbitrary binary whose sha256 they also chose.
// An unusable signing key is equally a hard error (H3): there is no
// unsigned fallback.
func (c *Checker) checkSignedCloudManifest(ctx context.Context) (Release, error) {
	m, err := FetchCloudManifest(ctx, "")
	if err != nil {
		return Release{}, err
	}
	pub, err := UpdateSigningPubKey()
	if err != nil {
		return Release{}, err
	}
	if !VerifyManifestSignature(pub, m.Tag, m.AssetsJSON, m.Sig) {
		return Release{}, fmt.Errorf("%w (tag %s)", ErrUnsignedManifest, m.Tag)
	}
	return m.Rel, nil
}

// StartLoop refreshes at boot and every 6h until ctx ends. The short
// cadence is deliberate: an OTA release must reach idle tills the same
// day (the fleet has tills that sit untouched for days, and they were
// falling versions behind).
func (c *Checker) StartLoop(ctx context.Context) {
	go c.Refresh(ctx)
	t := time.NewTicker(6 * time.Hour)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			c.Refresh(ctx)
		}
	}
}

// Download fetches the picked asset into a fresh private temp dir (0700,
// unpredictable name — another local user can neither pre-create nor
// swap the file) and remembers the path together with the release tag and
// SHA-256 it was verified against. Cloud-manifest assets are SHA-256
// verified — a corrupted or tampered download is deleted and refused,
// never staged for install.
func (c *Checker) Download(ctx context.Context) (string, error) {
	c.mu.Lock()
	url, name, wantSHA, tag := c.assetURL, c.assetName, c.assetSHA, c.latest
	c.mu.Unlock()
	if url == "" {
		return "", fmt.Errorf("no staged update available (check first)")
	}
	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return "", err
	}
	dl := &http.Client{Timeout: 10 * time.Minute}
	resp, err := dl.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return "", fmt.Errorf("download: status %d", resp.StatusCode)
	}
	dir, err := os.MkdirTemp("", "ledgerpos-update-*") // created 0700
	if err != nil {
		return "", err
	}
	dst := filepath.Join(dir, filepath.Base(name))
	f, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o700)
	if err != nil {
		os.RemoveAll(dir)
		return "", err
	}
	hasher := sha256.New()
	if _, err := io.Copy(io.MultiWriter(f, hasher), resp.Body); err != nil {
		f.Close()
		os.RemoveAll(dir)
		return "", err
	}
	if err := f.Close(); err != nil {
		os.RemoveAll(dir)
		return "", err
	}
	if wantSHA != "" {
		if got := hex.EncodeToString(hasher.Sum(nil)); !strings.EqualFold(got, wantSHA) {
			os.RemoveAll(dir)
			return "", fmt.Errorf("download failed integrity check (sha256 mismatch), update refused")
		}
	}
	c.mu.Lock()
	c.clearStagedLocked()
	c.staged, c.stagedDir, c.stagedTag, c.stagedSHA = dst, dir, tag, wantSHA
	c.mu.Unlock()
	return dst, nil
}

// VerifiedStaged returns the staged path after re-hashing it against the
// SHA-256 it was downloaded for, right before it is executed. A file that
// changed on disk since the download is deleted and refused. (GitHub
// fallback assets carry no digest; those are manual installs only.)
func (c *Checker) VerifiedStaged() (string, error) {
	c.mu.Lock()
	path, want := c.staged, c.stagedSHA
	c.mu.Unlock()
	if path == "" {
		return "", fmt.Errorf("nothing staged, download first")
	}
	if want == "" {
		return path, nil
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	_, err = io.Copy(h, f)
	f.Close()
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(hex.EncodeToString(h.Sum(nil)), want) {
		c.mu.Lock()
		if c.staged == path {
			c.clearStagedLocked()
		}
		c.mu.Unlock()
		return "", fmt.Errorf("staged update changed on disk (sha256 mismatch), install refused")
	}
	return path, nil
}

// Staged returns the downloaded asset path ("", if none).
func (c *Checker) Staged() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.staged
}

func underGoTest() bool { return flag.Lookup("test.v") != nil }
