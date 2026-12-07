package main

// Wired only from runAndroid. No build tag on purpose: arm64 ships as a
// GOOS=android binary, but android/arm and android/amd64 need cgo for
// external linking, so armeabi-v7a and x86_64 ship as static GOOS=linux
// binaries — the same fixes must apply to both.

import (
	"log"
	"net"
	"os"
	"time"

	// Android has no zoneinfo Go can read reliably (tzdata lives in an
	// APEX). Embedded copy (~450 KB) is only consulted when the system
	// one is missing, so desktop builds keep using the OS database.
	_ "time/tzdata"
)

func applyPlatformFixes() {
	// GOOS=android hard-codes time.Local = UTC; the service passes TZ.
	time.Local = localZone(os.Getenv("TZ"))

	if _, err := os.Stat("/etc/resolv.conf"); err != nil {
		servers := dnsServers(os.Getenv("LEDGERPOS_DNS"))
		net.DefaultResolver = fallbackResolver(servers)
		log.Printf("[android] DNS via %v", servers)
	}
	if v := certDirEnv(os.Getenv("SSL_CERT_DIR"), dirExists); v != "" {
		_ = os.Setenv("SSL_CERT_DIR", v)
	}
	log.Printf("[android] tz=%s certs=%s", time.Local, os.Getenv("SSL_CERT_DIR"))
}
