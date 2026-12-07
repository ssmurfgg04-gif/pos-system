package main

// Android standalone till ("ledgerpos android").
//
// The APK ships this binary as jniLibs/<abi>/libledgerpos.so and a
// foreground service execs it from nativeLibraryDir (the only place
// Android 10+ lets an app exec its own code). The service passes every
// knob through the environment:
//
//	LEDGERPOS_DATA_DIR   required: app filesDir/till (DB, backups, logs, tmp)
//	LEDGERPOS_LISTEN     default 127.0.0.1:8765 (loopback only)
//	LEDGERPOS_LAN        "1" → also serve the shop WiFi (0.0.0.0) + mDNS
//	LEDGERPOS_DNS        comma-separated DNS servers from the active network
//	TZ                   the phone's zone id (e.g. Africa/Nairobi)
//
// Everything Android-specific is kept in this file and platform_fix*.go
// so the desktop/server paths are untouched.

import (
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"posapp/internal/config"
)

// apkOrigin is the Capacitor WebView origin; the bundled SPA calls the
// local till cross-origin with a bearer token.
const apkOrigin = "https://appassets.androidplatform.net"

type androidConfig struct {
	DataDir string
	Listen  string // host:port
	Port    string
	LAN     bool
}

// androidConfigFromEnv is pure (getenv injected) so it is unit-tested on
// any host OS.
func androidConfigFromEnv(getenv func(string) string) (androidConfig, error) {
	c := androidConfig{DataDir: strings.TrimSpace(getenv("LEDGERPOS_DATA_DIR"))}
	if c.DataDir == "" {
		return c, errors.New("LEDGERPOS_DATA_DIR is required")
	}
	if !filepath.IsAbs(c.DataDir) {
		return c, fmt.Errorf("LEDGERPOS_DATA_DIR must be absolute, got %q", c.DataDir)
	}
	c.DataDir = filepath.Clean(c.DataDir)
	switch strings.ToLower(strings.TrimSpace(getenv("LEDGERPOS_LAN"))) {
	case "1", "true", "yes", "on":
		c.LAN = true
	}
	listen := strings.TrimSpace(getenv("LEDGERPOS_LISTEN"))
	if listen == "" {
		listen = fmt.Sprintf("127.0.0.1:%d", desktopDefaultPort)
	}
	host, port, err := net.SplitHostPort(listen)
	if err != nil || port == "" || atoi(port) <= 0 || atoi(port) > 65535 {
		return c, fmt.Errorf("bad LEDGERPOS_LISTEN %q", listen)
	}
	if c.LAN {
		host = "0.0.0.0"
	} else if ip := net.ParseIP(host); host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		// Never expose the API by accident: LAN serving is an explicit opt-in.
		return c, fmt.Errorf("LEDGERPOS_LISTEN %q is not loopback; set LEDGERPOS_LAN=1 to serve the network", listen)
	}
	c.Listen = net.JoinHostPort(host, port)
	c.Port = port
	return c, nil
}

// androidEnv returns the process environment the till stack reads
// (config.Load, sqlite temp files, CORS), derived from c.
func androidEnv(c androidConfig, getenv func(string) string) map[string]string {
	tmp := filepath.Join(c.DataDir, "tmp")
	cors := apkOrigin
	if extra := strings.TrimSpace(getenv("CORS_EXTRA_ORIGINS")); extra != "" {
		if strings.Contains(extra, apkOrigin) {
			cors = extra
		} else {
			cors = extra + "," + apkOrigin
		}
	}
	m := map[string]string{
		"DB_PATH":                filepath.Join(c.DataDir, "pos.db"),
		"PORT":                   c.Port,
		"DB_DRIVER":              "sqlite",
		"MDNS_ENABLED":           boolStr(c.LAN),
		"TMPDIR":                 tmp,
		"SQLITE_TMPDIR":          tmp,
		"CORS_EXTRA_ORIGINS":     cors,
		"LEDGERPOS_OTA_DISABLED": "1",
	}
	// os.UserHomeDir is empty for an app process; anything that falls
	// back to $HOME lands in our private dir instead of failing.
	if getenv("HOME") == "" || getenv("HOME") == "/" {
		m["HOME"] = c.DataDir
	}
	return m
}

func boolStr(b bool) string {
	if b {
		return "true"
	}
	return "false"
}

// otaDisabled: the APK is the update channel on Android (the binary lives
// in a read-only nativeLibraryDir and cannot replace itself).
func otaDisabled() bool {
	return runtime.GOOS == "android" || os.Getenv("LEDGERPOS_OTA_DISABLED") == "1"
}

func runAndroid() int {
	c, err := androidConfigFromEnv(os.Getenv)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s android: %v\n", appName, err)
		return 2
	}
	for _, d := range []string{c.DataDir, filepath.Join(c.DataDir, "tmp"), filepath.Join(c.DataDir, "logs")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			fmt.Fprintf(os.Stderr, "%s android: cannot create %s: %v\n", appName, d, err)
			return 1
		}
	}
	for k, v := range androidEnv(c, os.Getenv) {
		_ = os.Setenv(k, v)
	}
	_ = os.Chdir(c.DataDir) // relative paths (backups) land in the data dir
	// Logs go to stderr; the service tees them into filesDir/till/logs.
	log.SetOutput(os.Stderr)
	log.SetFlags(log.LstdFlags)
	applyPlatformFixes()

	firstRun := !fileExists(filepath.Join(c.DataDir, "pos.db"))
	log.Printf("%s %s android starting (%s/%s), data: %s, listen %s, lan=%v",
		appName, version, runtimeGOOS, runtimeGOARCH, c.DataDir, c.Listen, c.LAN)
	meta := &desktopMeta{Port: c.Port, FirstRun: firstRun, Platform: "android"}
	startApp(config.Load(), c.Listen, meta, nil)
	return 0
}
