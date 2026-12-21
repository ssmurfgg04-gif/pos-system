package cloudmeta

// guard.go — who may talk to the live fleet cloud (v1.18).
//
// A copy built from source (version "dev", not stamped by the release
// workflow's -ldflags "-X main.version=…") once registered itself in the
// live cloud from a stranger's server, and GitHub test machines did too.
// Only release builds may contact the production project. A home-built
// copy can be allowed on purpose with LEDGERPOS_ALLOW_PROD_CLOUD=1; a test
// binary never can. Fakes (tests, e2e) use other hosts and are unaffected.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
)

// prodRefHashes holds the SHA-256 of the live LedgerPOS project's id, so the
// source can recognise it without naming its address (v1.18).
var prodRefHashes = []string{"c45c475f67fc4174e415fe8939b50d3896d84970429d20e215566e22da5565ee"}

// ErrNotSetUp is returned when this copy has no online service.
var ErrNotSetUp = errors.New(NotSetUpMessage)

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

// IsProduction reports whether a URL or host points at the live project:
// the stamped release address, or any host whose first label hashes to the
// live project's id.
func IsProduction(hostOrURL string) bool {
	h := strings.ToLower(strings.TrimSpace(hostOrURL))
	if h == "" {
		return false
	}
	if stampedURL != "" && strings.Contains(h, strings.ToLower(hostOf(stampedURL))) {
		return true
	}
	host := hostOf(h)
	label := host
	if i := strings.IndexByte(host, '.'); i >= 0 {
		label = host[:i]
	}
	sum := sha256.Sum256([]byte(label))
	got := hex.EncodeToString(sum[:])
	for _, want := range prodRefHashes {
		if got == want {
			return true
		}
	}
	return false
}

func hostOf(hostOrURL string) string {
	h := hostOrURL
	if i := strings.Index(h, "://"); i >= 0 {
		h = h[i+3:]
	}
	if i := strings.IndexAny(h, "/?#"); i >= 0 {
		h = h[:i]
	}
	if i := strings.LastIndexByte(h, '@'); i >= 0 {
		h = h[i+1:]
	}
	if i := strings.IndexByte(h, ':'); i >= 0 {
		h = h[:i]
	}
	return h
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
	if strings.TrimSpace(hostOrURL) == "" {
		return ErrNotSetUp
	}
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
	if !Configured() {
		log.Printf("[cloud] %s", NotSetUpMessage)
		return
	}
	if IsProduction(BaseURL) && !ProductionAllowed() {
		LogHomeBuiltOnce()
	}
}

// MarkProductionForTest makes a stand-in project id count as the live one,
// so tests in other packages can check the guard without the source naming
// the real project. It does nothing outside a test binary. Call the
// returned function to undo it.
func MarkProductionForTest(id string) (undo func()) {
	if !isTestBinary() {
		return func() {}
	}
	sum := sha256.Sum256([]byte(strings.ToLower(id)))
	old := prodRefHashes
	prodRefHashes = append(append([]string{}, old...), hex.EncodeToString(sum[:]))
	return func() { prodRefHashes = old }
}
