// Package tillfiles is the till's client for the cloud "till-files" edge
// function (v1.17.2): product photos go to file storage instead of the sync
// history, and off-till backups are saved through the cloud with the till's
// own identity (no service key on the till).
//
// Every call is POST {base}/functions/v1/till-files with the JSON body
// {p_device_id, p_secret_hash, action, ...} and the public anon key in the
// apikey + Authorization headers, exactly like buni-stkpush. File bytes go
// in a second request: PUT to the upload_url the function hands out.
//
// Safety: upload, download and photo addresses must be HTTPS on the same
// host as the cloud base (the bytes never go anywhere else), and the live
// project is refused for test binaries and home-built copies
// (cloudmeta.Guard).
package tillfiles

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"posapp/internal/cloudmeta"
)

// Limits the cloud function enforces (checked here first so a too-big file
// gets a plain answer without a round trip).
const (
	MaxImageBytes  = 2 << 20  // 2 MB
	MaxBackupBytes = 45 << 20 // 45 MB
)

// DefaultHTTP is used when a Client has no HTTP client of its own. Backups
// can be tens of MB on a slow shop line, hence the long timeout; callers
// pass shorter contexts where they need them.
var DefaultHTTP = &http.Client{Timeout: 10 * time.Minute}

// Client addresses the function for one till identity.
type Client struct {
	Base       string // cloud project URL (no trailing slash)
	Key        string // public anon key
	DeviceID   string
	SecretHash string
	HTTP       *http.Client
}

// Error is an answer the function gave ({ok:false,error}) or an HTTP status.
type Error struct {
	Status int
	Msg    string
}

func (e *Error) Error() string { return e.Msg }

// File is one saved off-till backup.
type File struct {
	Device    string `json:"device"`
	Name      string `json:"name"`
	Size      int64  `json:"size"`
	CreatedAt string `json:"created_at"`
}

func (c *Client) http() *http.Client {
	if c.HTTP != nil {
		return c.HTTP
	}
	return DefaultHTTP
}

func (c *Client) base() string { return strings.TrimRight(c.Base, "/") }

// Ready reports whether the client has a full identity.
func (c *Client) Ready() bool {
	return c != nil && c.Base != "" && c.Key != "" && c.DeviceID != "" && c.SecretHash != ""
}

// call posts one action and decodes the answer into out.
func (c *Client) call(ctx context.Context, action string, extra map[string]any, out any) error {
	if !c.Ready() {
		return errors.New("this till is not connected to LedgerPOS online")
	}
	if err := cloudmeta.Guard(c.base()); err != nil {
		return err
	}
	body := map[string]any{"p_device_id": c.DeviceID, "p_secret_hash": c.SecretHash, "action": action}
	for k, v := range extra {
		body[k] = v
	}
	raw, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, "POST", c.base()+"/functions/v1/till-files", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("apikey", c.Key)
	req.Header.Set("Authorization", "Bearer "+c.Key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.http().Do(req)
	if err != nil {
		return fmt.Errorf("could not reach LedgerPOS online: %w", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var head struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	_ = json.Unmarshal(b, &head)
	if resp.StatusCode != 200 || !head.OK {
		msg := strings.TrimSpace(head.Error)
		if msg == "" {
			msg = fmt.Sprintf("LedgerPOS online could not save files just now (error %d)", resp.StatusCode)
		}
		return &Error{Status: resp.StatusCode, Msg: msg}
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(b, out)
}

// sameHost resolves an address the function handed out and refuses any
// that is not HTTPS on the cloud's own host. A relative path ("/storage/…")
// is taken against the cloud base.
func (c *Client) sameHost(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("LedgerPOS online gave no file address")
	}
	base, err := url.Parse(c.base())
	if err != nil {
		return "", err
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", errors.New("LedgerPOS online gave a bad file address")
	}
	if !u.IsAbs() {
		u = base.ResolveReference(u)
	}
	if u.Scheme != "https" || !strings.EqualFold(u.Host, base.Host) || u.User != nil {
		return "", errors.New("refused a file address outside LedgerPOS online")
	}
	return u.String(), nil
}

// ImageUpload asks where to put a product photo. exists=true means the
// cloud already holds these exact bytes (no upload needed).
func (c *Client) ImageUpload(ctx context.Context, sha256hex, contentType string, size int) (exists bool, uploadURL, publicURL string, err error) {
	if size <= 0 || size > MaxImageBytes {
		return false, "", "", errors.New("photo is too big to save online (over 2 MB)")
	}
	var out struct {
		Exists    bool   `json:"exists"`
		UploadURL string `json:"upload_url"`
		PublicURL string `json:"public_url"`
	}
	if err := c.call(ctx, "image_upload", map[string]any{"sha256": sha256hex, "content_type": contentType, "size": size}, &out); err != nil {
		return false, "", "", err
	}
	pub, err := c.sameHost(out.PublicURL)
	if err != nil {
		return false, "", "", err
	}
	if out.Exists {
		return true, "", pub, nil
	}
	up, err := c.sameHost(out.UploadURL)
	if err != nil {
		return false, "", "", err
	}
	return false, up, pub, nil
}

// Put sends file bytes to an upload address the function handed out.
func (c *Client) Put(ctx context.Context, uploadURL, contentType string, body io.Reader, size int64) error {
	u, err := c.sameHost(uploadURL)
	if err != nil {
		return err
	}
	if err := cloudmeta.Guard(u); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "PUT", u, body)
	if err != nil {
		return err
	}
	if size >= 0 {
		req.ContentLength = size
	}
	req.Header.Set("apikey", c.Key)
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("x-upsert", "true")
	resp, err := c.http().Do(req)
	if err != nil {
		return fmt.Errorf("could not reach LedgerPOS online: %w", err)
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != 200 && resp.StatusCode != 201 {
		return &Error{Status: resp.StatusCode, Msg: fmt.Sprintf("LedgerPOS online did not take the file (error %d)", resp.StatusCode)}
	}
	return nil
}

// Get downloads a file address (a photo's public address or a signed
// backup address) with a size cap. The caller closes the body.
func (c *Client) Get(ctx context.Context, fileURL string, max int64) (io.ReadCloser, error) {
	u, err := c.sameHost(fileURL)
	if err != nil {
		return nil, err
	}
	if err := cloudmeta.Guard(u); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, "GET", u, nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.http().Do(req)
	if err != nil {
		return nil, fmt.Errorf("could not reach LedgerPOS online: %w", err)
	}
	if resp.StatusCode != 200 {
		io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		return nil, &Error{Status: resp.StatusCode, Msg: fmt.Sprintf("could not download the file (error %d)", resp.StatusCode)}
	}
	if resp.ContentLength > max {
		resp.Body.Close()
		return nil, errors.New("the file is bigger than allowed")
	}
	return &capped{r: io.LimitReader(resp.Body, max+1), c: resp.Body, max: max}, nil
}

// capped fails a read that runs past max (a server lying about its size).
type capped struct {
	r   io.Reader
	c   io.Closer
	max int64
	n   int64
}

func (r *capped) Read(p []byte) (int, error) {
	n, err := r.r.Read(p)
	r.n += int64(n)
	if r.n > r.max {
		return n, errors.New("the file is bigger than allowed")
	}
	return n, err
}

func (r *capped) Close() error { return r.c.Close() }

// BackupUpload asks where to put an encrypted backup.
func (c *Client) BackupUpload(ctx context.Context, name string, size int64) (uploadURL, path string, err error) {
	if size <= 0 || size > MaxBackupBytes {
		return "", "", errors.New("the backup is too big to save online (over 45 MB)")
	}
	var out struct {
		UploadURL string `json:"upload_url"`
		Path      string `json:"path"`
	}
	if err := c.call(ctx, "backup_upload", map[string]any{"name": name, "size": size}, &out); err != nil {
		return "", "", err
	}
	up, err := c.sameHost(out.UploadURL)
	if err != nil {
		return "", "", err
	}
	return up, out.Path, nil
}

// BackupList lists this shop's saved backups, newest first.
func (c *Client) BackupList(ctx context.Context) ([]File, error) {
	var out struct {
		Files []File `json:"files"`
	}
	if err := c.call(ctx, "backup_list", nil, &out); err != nil {
		return nil, err
	}
	return out.Files, nil
}

// BackupDownload returns a short-lived (10 minute) address for one backup.
func (c *Client) BackupDownload(ctx context.Context, device, name string) (string, error) {
	var out struct {
		URL string `json:"url"`
	}
	if err := c.call(ctx, "backup_download", map[string]any{"device": device, "name": name}, &out); err != nil {
		return "", err
	}
	return c.sameHost(out.URL)
}

// BackupPrune keeps this till's newest keep backups (1..30).
func (c *Client) BackupPrune(ctx context.Context, keep int) (int, error) {
	if keep < 1 {
		keep = 1
	}
	if keep > 30 {
		keep = 30
	}
	var out struct {
		Deleted int `json:"deleted"`
	}
	if err := c.call(ctx, "backup_prune", map[string]any{"keep": keep}, &out); err != nil {
		return 0, err
	}
	return out.Deleted, nil
}
