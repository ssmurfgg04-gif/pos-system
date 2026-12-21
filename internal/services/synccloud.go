package services

// synccloud.go — zero-config team identity. A fresh till needs NO setup:
// it already knows the project URL (a public constant) and the public anon
// key; it reads the sync_bootstrap row from the database to learn WHICH
// team it belongs to, then registers itself with a device-generated secret
// (only the SHA-256 hash ever leaves the machine). The database decides
// who is who: sync_devices.approved / .revoked gate every push and pull.
//
// No join codes. No keys to ship or type. Revocation is a SQL UPDATE.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"posapp/internal/cloudmeta"
)

// Public, non-secret constants. The anon key is designed to ship in
// clients; it grants nothing beyond what RLS policies allow (which is:
// read the bootstrap row, call the device-authenticated RPCs).
// v1.18: both are empty in copies built from source (see cloudmeta).
var (
	cloudProjectURL = cloudmeta.ProjectURL
	cloudAnonKey    = cloudmeta.AnonKey
)

const bootstrapRefresh = 6 * time.Hour

type cloudBootstrap struct {
	ProjectURL  string `json:"project_url"`
	TeamCode    string `json:"team_code"`
	AutoApprove bool   `json:"auto_approve"`
}

// ensureCloudBootstrap resolves the cloud link (project URL, team code,
// auto-approve) from the cloud store registry, cached in local settings for
// bootstrapRefresh so a temporarily unreachable cloud never blocks a till.
// Returns nil when the cloud is not usable yet (never fetched + unreachable).
func (s *Service) ensureCloudBootstrap() *cloudBootstrap {
	if s.settings.Get("sync_source") == "manual" {
		return nil // owner configured this till by hand; manual wins
	}
	// A cache is only valid if it came from a real fetch (sync_source was
	// set to "cloud" then) — never reuse a manual endpoint as team state.
	if s.settings.Get("sync_source") == "cloud" && time.Since(s.bootstrapAt()) < bootstrapRefresh {
		if bs := s.cachedBootstrap(); bs != nil {
			return bs
		}
	}
	bs := s.resolveCloudStore()
	if bs == nil {
		if cached := s.cachedBootstrap(); cached != nil {
			return cached // offline tolerance: keep last known team
		}
		return nil
	}
	_ = s.settings.Set("sync_endpoint", strings.TrimRight(bs.ProjectURL, "/"))
	_ = s.settings.Set("sync_bootstrap_at", nowStamp())
	_ = s.settings.Set("sync_source", "cloud")
	if bs.TeamCode != "" {
		_ = s.settings.Set("sync_team_code", bs.TeamCode)
		_ = s.settings.Set("sync_auto_approve", boolStr(bs.AutoApprove))
		_ = s.settings.Set("sync_store_pending", "false")
		if !s.settings.GetBool("sync_enabled", false) && s.settings.Get("sync_disabled") != "1" {
			_ = s.settings.Set("sync_enabled", "true")
		}
	} else {
		// Multi-store cloud and this till has no store yet: it registers
		// as pending and the owner assigns it from an approved till.
		_ = s.settings.Set("sync_store_pending", "true")
		if s.settings.Get("sync_disabled") != "1" {
			_ = s.settings.Set("sync_enabled", "true")
		}
	}
	return bs
}

// resolveCloudStore decides which team this till belongs to. Membership is
// the cloud's decision (sync_devices, returned by sync_register), never the
// client's:
//   - a till the cloud approved into a team keeps that team;
//   - any other till starts from the sync_bootstrap row (the founding
//     store); its sync_register answer then says pending/approved and which
//     store it really belongs to.
//
// v1.18: the store registry (/rest/v1/sync_stores) is no longer read. The
// cloud locked that table in v1.9, so the read failed on every start (35
// "permission denied" errors a day) and the till fell back to the bootstrap
// row anyway.
//
// The project URL comes from the bootstrap row's own answer, so tests can
// point the client at a fake cloud.
func (s *Service) resolveCloudStore() *cloudBootstrap {
	team := s.settings.Get("sync_team_code")
	if team != "" && s.settings.GetBool("sync_approved", false) {
		projectURL := strings.TrimRight(cloudBaseURL, "/")
		if bs, err := fetchBootstrap(); err == nil && bs.ProjectURL != "" {
			projectURL = strings.TrimRight(bs.ProjectURL, "/")
		}
		return &cloudBootstrap{ProjectURL: projectURL, TeamCode: team,
			AutoApprove: s.settings.GetBool("sync_auto_approve", false)}
	}
	bs, err := fetchBootstrap()
	if err != nil || bs == nil {
		return nil
	}
	projectURL := strings.TrimRight(bs.ProjectURL, "/")
	if projectURL == "" {
		projectURL = strings.TrimRight(cloudBaseURL, "/")
	}
	return &cloudBootstrap{ProjectURL: projectURL, TeamCode: bs.TeamCode, AutoApprove: bs.AutoApprove}
}

func (s *Service) cachedBootstrap() *cloudBootstrap {
	endpoint := strings.TrimRight(s.settings.Get("sync_endpoint"), "/")
	team := s.settings.Get("sync_team_code")
	if endpoint == "" || team == "" {
		return nil
	}
	auto := s.settings.GetBool("sync_auto_approve", true)
	return &cloudBootstrap{ProjectURL: endpoint, TeamCode: team, AutoApprove: auto}
}

func (s *Service) bootstrapAt() time.Time {
	t, err := time.Parse(time.RFC3339, s.settings.Get("sync_bootstrap_at"))
	if err != nil {
		return time.Time{}
	}
	return t
}

// cloudBaseURL is a var so tests can point it at a fake Supabase.
var cloudBaseURL = cloudmeta.BaseURL

// cloudProjectRef identifies the production project; any network call to it
// from a test binary is refused. This exists because a test that boots a
// ShopPool starts a REAL sync loop — 28 test devices once registered
// themselves against production before this guard existed. Tests that
// exercise sync must point cloudBaseURL at a fake server.
//
// v1.18: the same refusal covers home-built copies (version "dev" or
// empty, not stamped by the release workflow) unless
// LEDGERPOS_ALLOW_PROD_CLOUD=1, see cloudmeta.Guard.
func guardProduction(host string) error {
	return cloudmeta.Guard(host)
}

func fetchBootstrap() (*cloudBootstrap, error) {
	if err := guardProduction(cloudBaseURL); err != nil {
		return nil, err
	}
	q := url.Values{}
	q.Set("id", "eq.1")
	q.Set("select", "project_url,team_code,auto_approve")
	base := strings.TrimRight(cloudBaseURL, "/")
	req, err := http.NewRequest("GET", base+"/rest/v1/sync_bootstrap?"+q.Encode(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("apikey", cloudAnonKey)
	req.Header.Set("Authorization", "Bearer "+cloudAnonKey)
	hc := &http.Client{Timeout: syncHTTPTimeout}
	resp, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		io.Copy(io.Discard, resp.Body)
		return nil, fmt.Errorf("bootstrap: status %d", resp.StatusCode)
	}
	var rows []cloudBootstrap
	if err := json.NewDecoder(resp.Body).Decode(&rows); err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, fmt.Errorf("bootstrap: no row")
	}
	return &rows[0], nil
}

// deviceSecret returns this till's stable random secret (generated once,
// stored locally, never synced). Only its SHA-256 hash is ever transmitted.
func (s *Service) deviceSecret() string {
	if sec := s.settings.Get("sync_device_secret"); sec != "" {
		return sec
	}
	sec := randToken(32)
	_ = s.settings.Set("sync_device_secret", sec)
	return sec
}

func secretHash(sec string) string {
	sum := sha256.Sum256([]byte(sec))
	return hex.EncodeToString(sum[:])
}

// rpcCall invokes a sync_* Postgres RPC with the public anon key. Identity
// comes from the arguments (device id + secret hash), validated by the
// database on every call.
func rpcCall(base, fn string, args map[string]any, out any) error {
	if err := guardProduction(base); err != nil {
		return err
	}
	body, _ := json.Marshal(args)
	req, err := http.NewRequest("POST", strings.TrimRight(base, "/")+"/rest/v1/rpc/"+fn, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("apikey", cloudAnonKey)
	req.Header.Set("Authorization", "Bearer "+cloudAnonKey)
	req.Header.Set("Content-Type", "application/json")
	hc := &http.Client{Timeout: syncHTTPTimeout}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode != 200 {
		return fmt.Errorf("rpc %s: status %d", fn, resp.StatusCode)
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(raw, out)
}

// ReloadCloud picks up the online service after cloudmeta.Reload (a .env
// next to the database can point a self-built copy at its own Supabase).
func ReloadCloud() {
	cloudProjectURL = cloudmeta.ProjectURL
	cloudAnonKey = cloudmeta.AnonKey
	cloudBaseURL = cloudmeta.BaseURL
}
