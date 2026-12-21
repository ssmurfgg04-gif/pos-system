package cloudmeta

// guard.go — who may talk to the live fleet cloud (v1.17.2).
//
// A copy built from source (version "dev", not stamped by the release
// workflow's -ldflags "-X main.version=…") once registered itself in the
// live cloud from a stranger's server, and GitHub test machines did too.
// Only release builds may contact the production project. A home-built
// copy can be allowed on purpose with LEDGERPOS_ALLOW_PROD_CLOUD=1; a test
// binary never can. Fakes (tests, e2e) use other hosts and are unaffected.

import (
	"errors"
	"flag"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
)

// ProjectRef identifies the production project in any URL.
const ProjectRef = "ixxiqrobcwkvyjtxdkvh"

// AllowProdEnv lets a home-built copy use the live cloud on purpose.
const AllowProdEnv = "LEDGERPOS_ALLOW_PROD_CLOUD"

// ErrHomeBuilt is returned instead of contacting the live cloud.
var ErrHomeBuilt = errors.New("cloud sharing is off for home-built copies (set " + AllowProdEnv + "=1 to allow)")

var (
	verMu        sync.RWMutex
	buildVersion string
	loggedOnce   sync.Once
)

// SetBuildVersion records main.version (called once at start).
func SetBuildVersion(v string) {
	verMu.Lock()
	buildVersion = strings.TrimSpace(v)
	verMu.Unlock()
}

// HomeBuilt reports a build that the release workflow did not stamp.
func HomeBuilt() bool {
	verMu.RLock()
	v := buildVersion
	verMu.RUnlock()
	return v == "" || v == "dev"
}

func underGoTest() bool { return flag.Lookup("test.v") != nil }

// IsProduction reports whether a URL or host points at the live project.
func IsProduction(hostOrURL string) bool {
	return strings.Contains(strings.ToLower(hostOrURL), ProjectRef)
}

// ProductionAllowed reports whether this process may contact the live
// project at all.
func ProductionAllowed() bool {
	return productionAllowed(underGoTest(), HomeBuilt(), os.Getenv(AllowProdEnv))
}

func productionAllowed(inTest, homeBuilt bool, override string) bool {
	if inTest {
		return false
	}
	if homeBuilt {
		return strings.TrimSpace(override) == "1"
	}
	return true
}

// Guard refuses a call to the live project from a test binary or a
// home-built copy. Any other host passes.
func Guard(hostOrURL string) error {
	if !IsProduction(hostOrURL) || ProductionAllowed() {
		return nil
	}
	if underGoTest() {
		return errors.New("test refused to touch the production cloud, point the base URL at a fake server")
	}
	LogHomeBuiltOnce()
	return ErrHomeBuilt
}

// LogHomeBuiltOnce writes the one clear log line for a home-built copy.
func LogHomeBuiltOnce() {
	loggedOnce.Do(func() {
		log.Printf("[cloud] cloud sharing is off for home-built copies (version %q). Release builds share normally; set %s=1 to allow this copy.", currentVersion(), AllowProdEnv)
	})
}

func currentVersion() string {
	verMu.RLock()
	defer verMu.RUnlock()
	if buildVersion == "" {
		return "dev"
	}
	return buildVersion
}

// guardTransport refuses every HTTP request to the live project when the
// process may not contact it. Installed over http.DefaultTransport at start
// so calls that build their own client (edge functions, file uploads,
// off-till backups) are covered too.
type guardTransport struct{ next http.RoundTripper }

func (g guardTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r != nil && r.URL != nil {
		if err := Guard(r.URL.Host); err != nil {
			return nil, err
		}
	}
	return g.next.RoundTrip(r)
}

// GuardTransport wraps a transport with Guard.
func GuardTransport(next http.RoundTripper) http.RoundTripper {
	if next == nil {
		next = http.DefaultTransport
	}
	if _, ok := next.(guardTransport); ok {
		return next
	}
	return guardTransport{next: next}
}

// InstallDefaultGuard wraps http.DefaultTransport once. Clients without a
// Transport of their own (every cloud client in this app) go through it.
func InstallDefaultGuard() {
	http.DefaultTransport = GuardTransport(http.DefaultTransport)
}

// AnnounceIfOff logs the one line for a home-built copy at start (after
// the log file is open), so the owner of that copy knows why nothing
// reaches the cloud.
func AnnounceIfOff() {
	if IsProduction(BaseURL) && !ProductionAllowed() {
		LogHomeBuiltOnce()
	}
}
