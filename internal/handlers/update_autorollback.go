package handlers

// update_autorollback.go — review #17: an update whose database upgrade
// step fails used to leave the till unable to start until someone
// reinstalled the old version by hand. Now the new build puts the
// previous version back by itself: the pre-update archive (taken by
// ApplyStagedUpdate just before the installer ran) holds both the
// databases and the previous program, so the till restores them,
// relaunches the previous build, and remembers not to auto-install the
// failed version again.

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// updateSkipFile names a version the OTA engine must not install by
// itself again (its upgrade failed on this till).
const updateSkipFile = "update-skip.json"

type updateSkip struct {
	Version string `json:"version"`
	Reason  string `json:"reason"`
	When    string `json:"when"`
}

// archiveVersion reads the version a pre-update archive was taken from
// ("Version at capture:" in its README; the dir name otherwise).
func archiveVersion(archive string) string {
	if raw, err := os.ReadFile(filepath.Join(archive, "README.txt")); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			if v, ok := strings.CutPrefix(strings.TrimSpace(line), "Version at capture:"); ok {
				return strings.TrimSpace(v)
			}
		}
	}
	name := strings.TrimPrefix(filepath.Base(archive), "pre-update-")
	if len(name) > 16 {
		return name[:len(name)-16] // drop "-YYYYMMDD-HHMMSS"
	}
	return ""
}

func sameVersion(a, b string) bool {
	return strings.TrimPrefix(strings.TrimSpace(a), "v") == strings.TrimPrefix(strings.TrimSpace(b), "v")
}

// AutoRollbackFailedUpgrade restores the previous version after this
// build failed to upgrade the database at boot. release is called after
// the checks and before any file moves; it must close every database
// handle. It acts only when all of these hold, and
// otherwise changes nothing:
//   - the newest pre-update archive was taken from a DIFFERENT version
//     (so this failure is the first boot after an update);
//   - no sale was recorded since that archive (salesSince returns 0), so
//     restoring it loses nothing;
//   - the archive holds the previous program and exePath can be swapped.
//
// On success the databases are back as they were before the update, the
// previous program sits at exePath (the failed one is kept next to it as
// .failed-update), and the caller relaunches exePath. Returns ok=false
// with the reason it did nothing.
func AutoRollbackFailedUpgrade(dataDir, runningVersion, exePath string, cause error, salesSince func(time.Time) int, release func()) (string, bool) {
	archive, err := newestPreUpdateArchive(dataDir)
	if err != nil {
		return "no pre-update archive", false
	}
	prev := archiveVersion(archive)
	if prev == "" || sameVersion(prev, runningVersion) {
		return "the newest archive is not from an earlier version", false
	}
	since := archiveTime(archive)
	if since.IsZero() {
		return "archive time unreadable", false
	}
	// An update installs and relaunches within minutes of its archive.
	// An older archive belongs to an earlier update; restoring it could
	// undo days of catalogue and settings work, so a person decides.
	if time.Since(since) > 48*time.Hour {
		return "the newest archive is older than two days", false
	}
	if n := salesSince(since); n != 0 {
		return fmt.Sprintf("%d sale(s) recorded since the update, a person must decide", n), false
	}
	if exePath == "" {
		return "program path unknown", false
	}
	archiveExe := ""
	entries, _ := os.ReadDir(archive)
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(strings.ToLower(e.Name()), ".exe") {
			archiveExe = filepath.Join(archive, e.Name())
			break
		}
	}
	if archiveExe == "" {
		return "the archive holds no previous program", false
	}
	files := archiveRestoreFiles(dataDir, archive)
	if len(files) == 0 {
		return "the archive holds no data", false
	}

	// Every check passed: close the database handles before files move.
	if release != nil {
		release()
	}

	// Keep the half-upgraded files too, for support (no sale is in them,
	// but nothing is thrown away).
	keep := filepath.Join(dataDir, "backups", "failed-update-"+sanitizeLabel(runningVersion)+"-"+time.Now().UTC().Format("20060102-150405"))
	if err := os.MkdirAll(keep, 0o700); err == nil {
		for dst := range files {
			if _, err := os.Stat(dst); err == nil {
				_ = copyFileExclusive(dst, filepath.Join(keep, filepath.Base(dst)))
			}
		}
	}

	// Program first: if it can't be swapped, leave the data alone.
	failedExe := exePath + ".failed-update"
	_ = os.Remove(failedExe)
	if err := os.Rename(exePath, failedExe); err != nil {
		return "could not move the failed program aside: " + err.Error(), false
	}
	if err := copyFileExclusive(archiveExe, exePath); err != nil {
		_ = os.Rename(failedExe, exePath)
		return "could not put the previous program back: " + err.Error(), false
	}
	_ = os.Chmod(exePath, 0o755)

	manifest := pendingRestore{
		When:    time.Now().UTC().Format(time.RFC3339),
		Reason:  fmt.Sprintf("update to %s failed (%v), back on %s", runningVersion, cause, prev),
		Files:   files,
		PrevExe: exePath,
	}
	raw, _ := json.MarshalIndent(manifest, "", "  ")
	if err := os.WriteFile(restoreManifestPath(dataDir), raw, 0o600); err != nil {
		return "could not stage the data restore: " + err.Error(), false
	}
	// Apply now (no handle is open); a partial copy keeps the manifest,
	// and the previous build retries it on its own boot.
	reason := RestorePending(dataDir)
	skip, _ := json.MarshalIndent(updateSkip{Version: runningVersion, Reason: fmt.Sprint(cause),
		When: time.Now().UTC().Format(time.RFC3339)}, "", "  ")
	_ = os.WriteFile(filepath.Join(dataDir, updateSkipFile), skip, 0o644)
	log.Printf("AUTO-ROLLBACK: %s", reason)
	return reason, true
}

// skippedUpdate is the version this till must not auto-install again
// ("" when none).
func skippedUpdate(dataDir string) string {
	raw, err := os.ReadFile(filepath.Join(dataDir, updateSkipFile))
	if err != nil {
		return ""
	}
	var s updateSkip
	if json.Unmarshal(raw, &s) != nil {
		return ""
	}
	return s.Version
}
