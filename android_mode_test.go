package main

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func envOf(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func TestAndroidConfigDefaults(t *testing.T) {
	c, err := androidConfigFromEnv(envOf(map[string]string{"LEDGERPOS_DATA_DIR": "/data/user/0/app/files/till/"}))
	if err != nil {
		t.Fatal(err)
	}
	if c.Listen != "127.0.0.1:8765" || c.Port != "8765" || c.LAN {
		t.Fatalf("bad defaults: %+v", c)
	}
	if c.DataDir != "/data/user/0/app/files/till" {
		t.Fatalf("not cleaned: %q", c.DataDir)
	}
}

func TestAndroidConfigRejects(t *testing.T) {
	for _, env := range []map[string]string{
		{},
		{"LEDGERPOS_DATA_DIR": "relative/dir"},
		{"LEDGERPOS_DATA_DIR": "/d", "LEDGERPOS_LISTEN": "0.0.0.0:8765"},
		{"LEDGERPOS_DATA_DIR": "/d", "LEDGERPOS_LISTEN": "127.0.0.1:0"},
		{"LEDGERPOS_DATA_DIR": "/d", "LEDGERPOS_LISTEN": "nope"},
	} {
		if _, err := androidConfigFromEnv(envOf(env)); err == nil {
			t.Errorf("expected error for %v", env)
		}
	}
}

func TestAndroidConfigLAN(t *testing.T) {
	c, err := androidConfigFromEnv(envOf(map[string]string{"LEDGERPOS_DATA_DIR": "/d", "LEDGERPOS_LAN": "1", "LEDGERPOS_LISTEN": "127.0.0.1:9000"}))
	if err != nil || c.Listen != "0.0.0.0:9000" || !c.LAN {
		t.Fatalf("%+v %v", c, err)
	}
}

func TestAndroidEnv(t *testing.T) {
	c := androidConfig{DataDir: "/d", Listen: "127.0.0.1:8765", Port: "8765"}
	m := androidEnv(c, envOf(map[string]string{"CORS_EXTRA_ORIGINS": "https://x.example"}))
	if m["DB_PATH"] != filepath.Join("/d", "pos.db") || m["TMPDIR"] != filepath.Join("/d", "tmp") {
		t.Fatalf("paths: %v", m)
	}
	if m["MDNS_ENABLED"] != "false" || m["LEDGERPOS_OTA_DISABLED"] != "1" || m["HOME"] != "/d" {
		t.Fatalf("flags: %v", m)
	}
	if !strings.Contains(m["CORS_EXTRA_ORIGINS"], apkOrigin) || !strings.Contains(m["CORS_EXTRA_ORIGINS"], "x.example") {
		t.Fatalf("cors: %q", m["CORS_EXTRA_ORIGINS"])
	}
	if _, ok := androidEnv(c, envOf(map[string]string{"HOME": "/home/u"}))["HOME"]; ok {
		t.Fatal("HOME must not be overridden when set")
	}
}

func TestDNSServers(t *testing.T) {
	got := dnsServers(" 192.168.1.1, junk,[fe80::1],1.1.1.1")
	want := []string{"192.168.1.1:53", "[fe80::1]:53", "1.1.1.1:53", "8.8.8.8:53", "9.9.9.9:53"}
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Fatalf("got %v", got)
	}
}

func TestCertDirEnv(t *testing.T) {
	if certDirEnv("/mine", func(string) bool { return true }) != "/mine" {
		t.Fatal("existing must win")
	}
	got := certDirEnv("", func(p string) bool { return strings.HasPrefix(p, "/system") })
	if got != "/system/etc/security/cacerts" {
		t.Fatalf("got %q", got)
	}
}

func TestLocalZone(t *testing.T) {
	if localZone("Africa/Nairobi").String() != "Africa/Nairobi" {
		t.Fatal("nairobi")
	}
	if localZone("Not/AZone").String() != "Africa/Nairobi" || localZone("").String() != "Africa/Nairobi" {
		t.Fatal("fallback")
	}
	_, off := time.Now().In(localZone("Africa/Nairobi")).Zone()
	if off != 3*3600 {
		t.Fatalf("offset %d", off)
	}
}
