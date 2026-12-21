// Package cloudmeta says which online service (a Supabase project) this
// copy of LedgerPOS talks to.
//
// v1.18: the source code holds no online address or key. Official release
// builds get the LedgerPOS service stamped in by the release workflow
// (-ldflags -X, from the repository's Actions variables). A copy built from
// this source has none and works fully offline; to share between tills it
// must be pointed at the builder's OWN Supabase project:
//
//	LEDGERPOS_CLOUD_URL       https://<your-project>.supabase.co
//	LEDGERPOS_CLOUD_ANON_KEY  that project's public anon key
//
// See "Run your own cloud" in README.md and db/bootstrap/README.md.
package cloudmeta

import (
	"os"
	"path/filepath"
	"strings"
)

// Set only by the release workflow; empty in source.
var (
	stampedURL string
	stampedKey string
)

const (
	// URLEnv and KeyEnv point a copy at its own Supabase project.
	URLEnv = "LEDGERPOS_CLOUD_URL"
	KeyEnv = "LEDGERPOS_CLOUD_ANON_KEY"
)

// ProjectURL and AnonKey are this copy's online service, or empty when it
// has none. The anon key is public by design (it ships in every client and
// only allows the till-authenticated calls).
var ProjectURL, AnonKey = current()

// Test binaries get a harmless stand-in so the many fake-cloud tests run
// as before; they point BaseURL at their fakes and can never reach the
// live project (see Guard).
const (
	testURL = "https://cloud.test.invalid"
	testKey = "test-anon-key"
)

func current() (string, string) {
	u, k := resolve(os.Getenv(URLEnv), os.Getenv(KeyEnv), stampedURL, stampedKey)
	if u == "" && isTestBinary() {
		return testURL, testKey
	}
	return u, k
}

func isTestBinary() bool {
	b := strings.ToLower(filepath.Base(os.Args[0]))
	return strings.HasSuffix(b, ".test") || strings.HasSuffix(b, ".test.exe")
}

// BaseURL is where calls go (tests point it at fakes).
var BaseURL = ProjectURL

// Your own project wins over the stamped one, and only as a pair.
func resolve(envURL, envKey, stURL, stKey string) (string, string) {
	envURL = strings.TrimRight(strings.TrimSpace(envURL), "/")
	envKey = strings.TrimSpace(envKey)
	if envURL != "" && envKey != "" {
		return envURL, envKey
	}
	stURL = strings.TrimRight(strings.TrimSpace(stURL), "/")
	stKey = strings.TrimSpace(stKey)
	if stURL != "" && stKey != "" {
		return stURL, stKey
	}
	return "", ""
}

// Configured reports whether this copy has an online service at all.
func Configured() bool { return ProjectURL != "" && AnonKey != "" }

// NotSetUpMessage is what the app shows when there is no online service.
const NotSetUpMessage = "This copy of LedgerPOS has no online service set up, so tills can't share. " +
	"Everything else works offline. To share, set up your own Supabase project " +
	"(see \"Run your own cloud\" in the README)."

// Reload reads LEDGERPOS_CLOUD_URL / LEDGERPOS_CLOUD_ANON_KEY again, after a
// .env file next to the database has been loaded.
func Reload() {
	ProjectURL, AnonKey = current()
	BaseURL = ProjectURL
}
