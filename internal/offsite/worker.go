package offsite

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"io"
	"log"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"posapp/internal/settings"
	"posapp/internal/tillfiles"
)

// keepDefault bounds remote retention sanity (GetInt fallback covers parse).
const keepDefault = 30

// Worker uploads encrypted snapshots in the background with retries. It never
// blocks sales: failures stay queued (visible in Settings) and retry with
// backoff. The zero value is inert until Run starts.
type Worker struct {
	settings *settings.Store
	audit    func(action, entity, entityID, details string)
	// cloud hands out the till-files client while this till is approved
	// on the LedgerPOS online link (v1.17.2 "online" mode). nil = never.
	cloud CloudRoute

	mu      sync.Mutex
	queue   []uploadJob
	lastOk  string
	lastErr string
	lastAt  string
}

type uploadJob struct {
	path     string
	attempts int
	next     time.Time
}

// NewWorker builds the uploader. audit records BACKUP_UPLOADED/FAILED rows
// (pass Service.Audit bound to user 0/"system" at the call site).
func NewWorker(st *settings.Store, audit func(action, entity, entityID, details string)) *Worker {
	return &Worker{settings: st, audit: audit}
}

// Enqueue schedules a snapshot for upload (deduplicates by path).
func (w *Worker) Enqueue(snapshotPath string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, j := range w.queue {
		if j.path == snapshotPath {
			return
		}
	}
	w.queue = append(w.queue, uploadJob{path: snapshotPath, next: time.Now()})
}

// Status reports worker state for Settings → System. enabled is true in
// either mode. The last good upload survives restarts (kept in settings).
func (w *Worker) Status() (enabled bool, pending int, lastOk, lastErr, lastAt string) {
	mode := w.Mode()
	w.mu.Lock()
	defer w.mu.Unlock()
	lastOk, lastAt = w.lastOk, w.lastAt
	if lastOk == "" {
		lastOk, lastAt = w.settings.Get(lastOkNameKey), w.settings.Get(lastOkAtKey)
	}
	return mode != "", len(w.queue), lastOk, w.lastErr, lastAt
}

// ---- v1.17.2: off-till backups through LedgerPOS online ----
//
// No shop ever set the service key the direct mode needs, so no off-till
// backup had ever been taken. A till approved on the cloud link now saves
// its encrypted snapshot through the cloud's till-files function with its
// own identity (no key on the till). Encryption is exactly as before
// (EncryptFile with the shop's offsite_passphrase; one is made on first use
// when the shop has none, and the owner can read it in Settings → System).
// A till with a service key keeps the old direct mode.

// CloudRoute returns the till-files client, ok=false when this till is not
// an approved member of the cloud link.
type CloudRoute func() (*tillfiles.Client, bool)

// SetCloudRoute wires the online mode (ShopPool does this per shop).
func (w *Worker) SetCloudRoute(fn CloudRoute) { w.cloud = fn }

// Settings keys for the online mode.
const (
	// CloudEnabledKey switches the online mode off ("false"); on by default.
	CloudEnabledKey = "offsite_cloud_enabled"
	// PassphraseKey encrypts every snapshot (both modes).
	PassphraseKey = "offsite_passphrase"
	lastOkNameKey = "syncstate_offsite_last_ok"
	lastOkAtKey   = "syncstate_offsite_last_at"
)

// Mode is "own" (direct upload with the shop's own service key), "online"
// (through LedgerPOS online) or "" (off).
func (w *Worker) Mode() string {
	if strings.TrimSpace(w.settings.Get("offsite_secret_key")) != "" {
		if _, _, ok := ConfigFromSettings(w.settings); ok {
			return "own"
		}
		return ""
	}
	if _, ok := w.cloudClient(); ok {
		return "online"
	}
	return ""
}

// Active reports whether snapshots should be queued at all.
func (w *Worker) Active() bool { return w != nil && w.Mode() != "" }

func (w *Worker) cloudClient() (*tillfiles.Client, bool) {
	if w.cloud == nil || !w.settings.GetBool(CloudEnabledKey, true) {
		return nil, false
	}
	return w.cloud()
}

// EnsurePassphrase returns the shop's backup passphrase, making a strong
// random one the first time (kept only on this till; the owner can read
// it in Settings → System to keep a copy).
func EnsurePassphrase(st *settings.Store) (string, bool, error) {
	if p := st.Get(PassphraseKey); p != "" {
		return p, false, nil
	}
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", false, err
	}
	p := base64.RawURLEncoding.EncodeToString(b[:])
	if err := st.Set(PassphraseKey, p); err != nil {
		return "", false, err
	}
	return p, true, nil
}

// CloudSnapshotName is the cloud's file name: pos-YYYYMMDD-HHMMSS.db.enc.
func CloudSnapshotName(t time.Time) string {
	return "pos-" + t.Format("20060102-150405") + ".db.enc"
}

func (w *Worker) uploadOnline(ctx context.Context, c *tillfiles.Client, snapshotPath string) (string, error) {
	if _, err := os.Stat(snapshotPath); err != nil {
		return "", fmt.Errorf("snapshot gone: %w", err)
	}
	pass, made, err := EnsurePassphrase(w.settings)
	if err != nil {
		return "", err
	}
	if made {
		w.audit("BACKUP_KEY_CREATED", "backup", "", "a backup key was made for online backups (Settings → System shows it)")
	}
	enc, err := EncryptFile(snapshotPath, pass)
	if err != nil {
		return "", err
	}
	defer os.Remove(enc)
	f, err := os.Open(enc)
	if err != nil {
		return "", err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return "", err
	}
	name := CloudSnapshotName(time.Now())
	up, _, err := c.BackupUpload(ctx, name, st.Size())
	if err != nil {
		return "", err
	}
	if err := c.Put(ctx, up, "application/octet-stream", f, st.Size()); err != nil {
		return "", err
	}
	keep := w.settings.GetInt("offsite_keep", keepDefault)
	if keep < 1 {
		keep = keepDefault
	}
	if _, err := c.BackupPrune(ctx, keep); err != nil {
		log.Printf("[offsite] online prune failed (upload kept): %v", err)
	}
	w.audit("BACKUP_UPLOADED", "backup", name, strconv.FormatInt(st.Size(), 10)+" bytes, saved online")
	return name, nil
}

// CloudList lists this shop's online backups, newest first.
func CloudList(ctx context.Context, c *tillfiles.Client) ([]tillfiles.File, error) {
	files, err := c.BackupList(ctx)
	if err != nil {
		return nil, err
	}
	sort.SliceStable(files, func(i, j int) bool {
		if files[i].CreatedAt != files[j].CreatedAt {
			return files[i].CreatedAt > files[j].CreatedAt
		}
		return files[i].Name > files[j].Name
	})
	return files, nil
}

// CloudRestore downloads one online backup (device+name; empty name = the
// newest, of device when given) and decrypts it into out. Returns the file
// it restored.
func CloudRestore(ctx context.Context, c *tillfiles.Client, device, name, passphrase, out string) (tillfiles.File, error) {
	files, err := CloudList(ctx, c)
	if err != nil {
		return tillfiles.File{}, err
	}
	var pick *tillfiles.File
	for i := range files {
		f := files[i]
		if device != "" && f.Device != device {
			continue
		}
		if name != "" && f.Name != name {
			continue
		}
		pick = &f
		break
	}
	if pick == nil {
		return tillfiles.File{}, fmt.Errorf("no online backup found")
	}
	if passphrase == "" {
		return *pick, fmt.Errorf("the backup key (passphrase) is required")
	}
	u, err := c.BackupDownload(ctx, pick.Device, pick.Name)
	if err != nil {
		return *pick, err
	}
	rc, err := c.Get(ctx, u, tillfiles.MaxBackupBytes)
	if err != nil {
		return *pick, err
	}
	tmp, err := os.CreateTemp("", "restore-*.enc")
	if err != nil {
		rc.Close()
		return *pick, err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	_, err = io.Copy(tmp, rc)
	rc.Close()
	tmp.Close()
	if err != nil {
		return *pick, fmt.Errorf("download: %w", err)
	}
	if err := DecryptFile(tmpName, passphrase, out); err != nil {
		return *pick, err
	}
	return *pick, nil
}

// backoff schedule: 15m, 1h, 4h, then daily (jobs never drop).
func backoff(attempts int) time.Duration {
	switch {
	case attempts <= 0:
		return 0
	case attempts == 1:
		return 15 * time.Minute
	case attempts == 2:
		return time.Hour
	case attempts == 3:
		return 4 * time.Hour
	default:
		return 24 * time.Hour
	}
}

// Run processes due jobs every 5 minutes until ctx ends.
func (w *Worker) Run(ctx context.Context) {
	t := time.NewTicker(5 * time.Minute)
	defer t.Stop()
	w.drain(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			w.drain(ctx)
		}
	}
}

func (w *Worker) drain(ctx context.Context) {
	for {
		w.mu.Lock()
		idx := -1
		now := time.Now()
		for i, j := range w.queue {
			if !j.next.After(now) {
				idx = i
				break
			}
		}
		if idx < 0 {
			w.mu.Unlock()
			return
		}
		job := w.queue[idx]
		w.queue = append(w.queue[:idx], w.queue[idx+1:]...)
		w.mu.Unlock()

		_, err := w.UploadNow(ctx, job.path)
		if err != nil {
			w.mu.Lock()
			job.attempts++
			job.next = time.Now().Add(backoff(job.attempts))
			w.queue = append(w.queue, job)
			w.mu.Unlock()
			log.Printf("[offsite] upload %s failed (attempt %d): %v", job.path, job.attempts, err)
		}
	}
}

// ConfigFromSettings reads live settings (admins fix credentials without restart).
func ConfigFromSettings(s *settings.Store) (Config, string, bool) {
	if !s.GetBool("offsite_enabled", false) {
		return Config{}, "", false
	}
	prefix := s.Get("offsite_prefix")
	if prefix == "" {
		if h, err := os.Hostname(); err == nil && h != "" {
			prefix = h
		} else {
			prefix = "shop"
		}
	}
	cfg := Config{
		ProjectURL: s.Get("offsite_endpoint"),
		Bucket:     s.Get("offsite_bucket"),
		Key:        s.Get("offsite_secret_key"),
		Prefix:     prefix,
	}
	pass := s.Get("offsite_passphrase")
	if cfg.ProjectURL == "" || cfg.Bucket == "" || cfg.Key == "" {
		return Config{}, "", false
	}
	if pass == "" {
		return Config{}, "", false
	}
	return cfg, pass, true
}

// UploadNow encrypts, PUTs, prunes remote to keep, audits, and records
// status. Exported for tests; the background loop calls it via drain.
func (w *Worker) UploadNow(ctx context.Context, snapshotPath string) (string, error) {
	key, err := w.upload(ctx, snapshotPath)
	w.mu.Lock()
	defer w.mu.Unlock()
	if err == nil {
		w.lastOk, w.lastErr, w.lastAt = key, "", time.Now().Format(time.RFC3339)
		_ = w.settings.Set(lastOkNameKey, w.lastOk)
		_ = w.settings.Set(lastOkAtKey, w.lastAt)
	} else {
		w.lastErr, w.lastAt = err.Error(), time.Now().Format(time.RFC3339)
	}
	return key, err
}

func (w *Worker) upload(ctx context.Context, snapshotPath string) (string, error) {
	if strings.TrimSpace(w.settings.Get("offsite_secret_key")) == "" {
		if c, ok := w.cloudClient(); ok {
			return w.uploadOnline(ctx, c, snapshotPath)
		}
	}
	cfg, pass, ok := ConfigFromSettings(w.settings)
	if !ok {
		return "", fmt.Errorf("off-site backup not configured (endpoint/bucket/keys/passphrase)")
	}
	if _, err := os.Stat(snapshotPath); err != nil {
		return "", fmt.Errorf("snapshot gone: %w", err)
	}
	enc, err := EncryptFile(snapshotPath, pass)
	if err != nil {
		return "", err
	}
	defer os.Remove(enc)
	f, err := os.Open(enc)
	if err != nil {
		return "", err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return "", err
	}
	key := SnapshotKey(cfg.Prefix, time.Now())
	if err := UploadObject(ctx, cfg, key, f, st.Size()); err != nil {
		return "", err
	}
	if err := w.pruneRemote(ctx, cfg); err != nil {
		log.Printf("[offsite] remote prune failed (upload kept): %v", err)
	}
	w.audit("BACKUP_UPLOADED", "backup", key, strconv.FormatInt(st.Size(), 10)+" bytes")
	return key, nil
}

// pruneRemote keeps the newest offsite_keep keys under the prefix.
func (w *Worker) pruneRemote(ctx context.Context, cfg Config) error {
	keep := w.settings.GetInt("offsite_keep", keepDefault)
	if keep < 1 {
		keep = keepDefault
	}
	keys, err := ListObjects(ctx, cfg, cfg.Prefix+"/")
	if err != nil {
		return err
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i].Name > keys[j].Name })
	if len(keys) <= keep {
		return nil
	}
	doomed := make([]string, 0, len(keys)-keep)
	for _, k := range keys[keep:] {
		doomed = append(doomed, k.Name)
	}
	return DeleteObjects(ctx, cfg, doomed)
}
