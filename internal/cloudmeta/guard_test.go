package cloudmeta

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHomeBuiltDecision(t *testing.T) {
	t.Cleanup(func() { SetBuildVersion("") })
	for _, v := range []string{"", "dev", " dev "} {
		SetBuildVersion(v)
		if !HomeBuilt() {
			t.Fatalf("version %q must count as home-built", v)
		}
	}
	SetBuildVersion("1.17.2")
	if HomeBuilt() {
		t.Fatal("a stamped release version must not count as home-built")
	}
}

// A test binary is never allowed onto the live project, even with the
// override set; other hosts always pass.
func TestGuardRefusesProductionUnderTest(t *testing.T) {
	t.Setenv(AllowProdEnv, "1")
	SetBuildVersion("1.17.2")
	t.Cleanup(func() { SetBuildVersion("") })
	if err := Guard(ProjectURL); err == nil {
		t.Fatal("a test binary must never reach the live project")
	}
	if err := Guard("http://127.0.0.1:9"); err != nil {
		t.Fatalf("a fake host was refused: %v", err)
	}
}

// The transport guard refuses the live host and lets fakes through.
func TestGuardTransport(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer srv.Close()
	hc := &http.Client{Transport: GuardTransport(http.DefaultTransport)}
	resp, err := hc.Get(srv.URL)
	if err != nil {
		t.Fatalf("fake server refused: %v", err)
	}
	resp.Body.Close()
	if _, err := hc.Get(ProjectURL + "/rest/v1/app_config"); err == nil {
		t.Fatal("the live project must be refused under test")
	}
}

// Home-built copies stay off the live cloud unless the owner of that copy
// sets the override; release builds are unaffected.
func TestProductionAllowedRules(t *testing.T) {
	cases := []struct {
		inTest, home bool
		env          string
		want         bool
	}{
		{false, false, "", true},  // release build
		{false, true, "", false},  // home-built copy
		{false, true, "0", false}, // explicit no
		{false, true, "1", true},  // allowed on purpose
		{true, false, "1", false}, // test binary, never
		{true, true, "1", false},
	}
	for _, c := range cases {
		if got := productionAllowed(c.inTest, c.home, c.env); got != c.want {
			t.Errorf("productionAllowed(test=%v, home=%v, env=%q) = %v, want %v", c.inTest, c.home, c.env, got, c.want)
		}
	}
}
