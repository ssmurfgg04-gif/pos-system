package tillfiles

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func fake(t *testing.T, h func(w http.ResponseWriter, r *http.Request, body map[string]any)) (*httptest.Server, *Client) {
	t.Helper()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if r.URL.Path == "/functions/v1/till-files" {
			if r.Header.Get("apikey") != "anon" || r.Header.Get("Authorization") != "Bearer anon" {
				w.WriteHeader(401)
				return
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["p_device_id"] != "dev-1" || body["p_secret_hash"] != "hash-1" {
				w.WriteHeader(401)
				w.Write([]byte(`{"ok":false,"error":"device not recognized"}`))
				return
			}
		}
		h(w, r, body)
	}))
	t.Cleanup(srv.Close)
	return srv, &Client{Base: srv.URL, Key: "anon", DeviceID: "dev-1", SecretHash: "hash-1", HTTP: srv.Client()}
}

func TestImageUploadPutAndGet(t *testing.T) {
	var put []byte
	var putHdr http.Header
	srv, c := fake(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		switch {
		case r.URL.Path == "/functions/v1/till-files":
			if body["action"] != "image_upload" || body["content_type"] != "image/jpeg" {
				w.Write([]byte(`{"ok":false,"error":"bad"}`))
				return
			}
			json.NewEncoder(w).Encode(map[string]any{"ok": true, "exists": false,
				"upload_url": "/storage/v1/object/upload/sign/p/x.jpg?token=t", "public_url": "https://" + r.Host + "/storage/v1/object/public/p/x.jpg"})
		case r.Method == "PUT":
			put, _ = io.ReadAll(r.Body)
			putHdr = r.Header.Clone()
			w.Write([]byte(`{}`))
		case r.Method == "GET":
			w.Write([]byte("PHOTO"))
		}
	})
	_ = srv
	exists, up, pub, err := c.ImageUpload(context.Background(), strings.Repeat("a", 64), "image/jpeg", 5)
	if err != nil || exists {
		t.Fatalf("image_upload: exists=%v err=%v", exists, err)
	}
	if !strings.HasPrefix(up, "https://") {
		t.Fatalf("relative upload address not resolved: %q", up)
	}
	if err := c.Put(context.Background(), up, "image/jpeg", bytes.NewReader([]byte("PHOTO")), 5); err != nil {
		t.Fatalf("put: %v", err)
	}
	if string(put) != "PHOTO" || putHdr.Get("x-upsert") != "true" || putHdr.Get("apikey") != "anon" || putHdr.Get("Content-Type") != "image/jpeg" {
		t.Fatalf("put body=%q headers=%v", put, putHdr)
	}
	rc, err := c.Get(context.Background(), pub, 10)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	b, _ := io.ReadAll(rc)
	rc.Close()
	if string(b) != "PHOTO" {
		t.Fatalf("got %q", b)
	}
	// Over the cap fails.
	rc, err = c.Get(context.Background(), pub, 3)
	if err == nil {
		_, err = io.ReadAll(rc)
		rc.Close()
	}
	if err == nil {
		t.Fatal("a file over the cap must fail")
	}
}

// Addresses outside the cloud host, or not HTTPS, are refused.
func TestRefusesForeignAddresses(t *testing.T) {
	_, c := fake(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {})
	for _, bad := range []string{"https://evil.example/x", "http://" + strings.TrimPrefix(c.Base, "https://") + "/x", "", "https://user@" + strings.TrimPrefix(c.Base, "https://") + "/x"} {
		if _, err := c.Get(context.Background(), bad, 10); err == nil {
			t.Errorf("address %q must be refused", bad)
		}
		if err := c.Put(context.Background(), bad, "image/png", bytes.NewReader(nil), 0); err == nil {
			t.Errorf("upload to %q must be refused", bad)
		}
	}
}

func TestErrorsComeBackPlain(t *testing.T) {
	_, c := fake(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		w.WriteHeader(413)
		w.Write([]byte(`{"ok":false,"error":"file too big"}`))
	})
	_, _, err := c.BackupUpload(context.Background(), "pos-20261221-010203.db.enc", 10)
	if err == nil || err.Error() != "file too big" {
		t.Fatalf("err = %v", err)
	}
	if _, _, err := c.BackupUpload(context.Background(), "x", MaxBackupBytes+1); err == nil {
		t.Fatal("a backup over 45 MB must be refused before any call")
	}
	if _, _, _, err := c.ImageUpload(context.Background(), "x", "image/png", MaxImageBytes+1); err == nil {
		t.Fatal("a photo over 2 MB must be refused before any call")
	}
}

func TestBackupListDownloadPrune(t *testing.T) {
	_, c := fake(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		switch body["action"] {
		case "backup_list":
			w.Write([]byte(`{"ok":true,"files":[{"device":"dev-1","name":"pos-20261221-010203.db.enc","size":12,"created_at":"2026-12-21T01:02:03Z"}]}`))
		case "backup_download":
			if body["device"] != "dev-1" || body["name"] != "pos-20261221-010203.db.enc" {
				w.Write([]byte(`{"ok":false,"error":"not found"}`))
				return
			}
			w.Write([]byte(`{"ok":true,"url":"/storage/v1/object/sign/b/x?token=1"}`))
		case "backup_prune":
			if body["keep"] != float64(30) {
				w.Write([]byte(`{"ok":false,"error":"keep"}`))
				return
			}
			w.Write([]byte(`{"ok":true,"deleted":2}`))
		}
	})
	files, err := c.BackupList(context.Background())
	if err != nil || len(files) != 1 || files[0].Size != 12 {
		t.Fatalf("list: %v %v", files, err)
	}
	u, err := c.BackupDownload(context.Background(), "dev-1", files[0].Name)
	if err != nil || !strings.HasPrefix(u, c.Base+"/storage/") {
		t.Fatalf("download url %q err %v", u, err)
	}
	if n, err := c.BackupPrune(context.Background(), 99); err != nil || n != 2 {
		t.Fatalf("prune: %d %v", n, err)
	}
}
