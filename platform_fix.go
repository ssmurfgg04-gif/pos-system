package main

// Runtime fixes for hosts without the usual Unix plumbing (Android: no
// /etc/resolv.conf, no /etc/localtime, CA store under /system or the
// Conscrypt APEX). Pure helpers live here so they are tested on Linux;
// platform_fix_android.go wires them in.

import (
	"context"
	"net"
	"os"
	"strings"
	"time"
)

// fallbackDNS is used only when the OS gave us no resolver config.
var fallbackDNS = []string{"1.1.1.1", "8.8.8.8", "9.9.9.9"}

// dnsServers merges the servers the Android service reported (from the
// active network's LinkProperties) with public fallbacks, as host:53.
func dnsServers(reported string) []string {
	var out []string
	seen := map[string]bool{}
	add := func(s string) {
		s = strings.TrimSpace(s)
		s = strings.Trim(s, "[]")
		if s == "" || net.ParseIP(s) == nil {
			return
		}
		hp := net.JoinHostPort(s, "53")
		if !seen[hp] {
			seen[hp] = true
			out = append(out, hp)
		}
	}
	for _, s := range strings.Split(reported, ",") {
		add(s)
	}
	for _, s := range fallbackDNS {
		add(s)
	}
	return out
}

// fallbackResolver ignores the (bogus 127.0.0.1:53) address the pure-Go
// resolver picks without resolv.conf and tries each server in turn.
func fallbackResolver(servers []string) *net.Resolver {
	return &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			d := net.Dialer{Timeout: 3 * time.Second}
			var lastErr error
			for _, s := range servers {
				c, err := d.DialContext(ctx, network, s)
				if err == nil {
					return c, nil
				}
				lastErr = err
			}
			return nil, lastErr
		},
	}
}

// androidCertDirs: Android 14+ serves updatable roots from the Conscrypt
// APEX; older releases from /system. Go's x509 already probes
// /system/etc/security/cacerts, but not the APEX dir, so SSL_CERT_DIR
// lists both (colon-separated; Go reads every dir).
var androidCertDirs = []string{
	"/apex/com.android.conscrypt/cacerts",
	"/system/etc/security/cacerts",
}

func certDirEnv(existing string, exists func(string) bool) string {
	if existing != "" {
		return existing
	}
	var dirs []string
	for _, d := range androidCertDirs {
		if exists(d) {
			dirs = append(dirs, d)
		}
	}
	return strings.Join(dirs, ":")
}

// localZone resolves the zone the phone reported. Bad/missing → Nairobi
// (the product's home market) rather than UTC, which would shift every
// "today" report by three hours.
func localZone(tz string) *time.Location {
	for _, name := range []string{strings.TrimSpace(tz), "Africa/Nairobi"} {
		if name == "" {
			continue
		}
		if loc, err := time.LoadLocation(name); err == nil {
			return loc
		}
	}
	return time.UTC
}

func dirExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}
