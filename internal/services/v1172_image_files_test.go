package services

// v1.17.2 — product photos go to file storage instead of the sync history.

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

type fakeTillFiles struct {
	mu      sync.Mutex
	srv     *httptest.Server
	files   map[string][]byte // path -> bytes
	calls   map[string]int    // action -> count
	puts    int
	failAll bool
	backups []map[string]any // backup_list rows
	pruned  []float64
	lastSz  float64
}

func newFakeTillFiles(t *testing.T) *fakeTillFiles {
	t.Helper()
	f := &fakeTillFiles{files: map[string][]byte{}, calls: map[string]int{}}
	f.srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		host := "https://" + r.Host
		switch {
		case r.URL.Path == "/functions/v1/till-files":
			var in map[string]any
			json.NewDecoder(r.Body).Decode(&in)
			action, _ := in["action"].(string)
			f.calls[action]++
			if f.failAll {
				w.WriteHeader(503)
				w.Write([]byte(`{"ok":false,"error":"storage is resting"}`))
				return
			}
			switch action {
			case "image_upload":
				sum, _ := in["sha256"].(string)
				p := "/storage/v1/object/public/product-images/" + sum
				if _, ok := f.files[p]; ok {
					json.NewEncoder(w).Encode(map[string]any{"ok": true, "exists": true, "public_url": host + p})
					return
				}
				json.NewEncoder(w).Encode(map[string]any{"ok": true, "exists": false,
					"upload_url": host + "/storage/v1/object/upload/sign/product-images/" + sum + "?token=x", "public_url": host + p})
			case "backup_upload":
				name, _ := in["name"].(string)
				f.lastSz, _ = in["size"].(float64)
				json.NewEncoder(w).Encode(map[string]any{"ok": true,
					"upload_url": host + "/storage/v1/object/upload/sign/backups/dev/" + name + "?token=y", "path": "dev/" + name})
			case "backup_list":
				json.NewEncoder(w).Encode(map[string]any{"ok": true, "files": f.backups})
			case "backup_download":
				name, _ := in["name"].(string)
				json.NewEncoder(w).Encode(map[string]any{"ok": true, "url": host + "/storage/v1/object/sign/backups/dev/" + name + "?token=z"})
			case "backup_prune":
				k, _ := in["keep"].(float64)
				f.pruned = append(f.pruned, k)
				json.NewEncoder(w).Encode(map[string]any{"ok": true, "deleted": 0})
			default:
				w.WriteHeader(400)
				w.Write([]byte(`{"ok":false,"error":"unknown action"}`))
			}
		case r.Method == "PUT" && strings.HasPrefix(r.URL.Path, "/storage/v1/object/upload/sign/"):
			if r.Header.Get("x-upsert") != "true" || r.Header.Get("apikey") == "" {
				w.WriteHeader(400)
				return
			}
			b, _ := io.ReadAll(r.Body)
			f.puts++
			rest := strings.TrimPrefix(r.URL.Path, "/storage/v1/object/upload/sign/")
			if strings.HasPrefix(rest, "product-images/") {
				f.files["/storage/v1/object/public/"+rest] = b
			} else {
				f.files["/storage/v1/object/sign/"+rest] = b
			}
			w.Write([]byte(`{"Key":"x"}`))
		case r.Method == "GET":
			b, ok := f.files[r.URL.Path]
			if !ok {
				w.WriteHeader(404)
				return
			}
			w.Write(b)
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(f.srv.Close)
	old := tillFilesHTTPForTest
	tillFilesHTTPForTest = f.srv.Client()
	t.Cleanup(func() { tillFilesHTTPForTest = old })
	return f
}

func (f *fakeTillFiles) count(action string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls[action]
}

func seedPhotoProduct(t *testing.T, s *Service, sku string, img string) int64 {
	t.Helper()
	res, err := s.db.Exec(s.db.Rebind(`INSERT INTO products (sku, name, category_id, price_cents, stock_qty_milli, image_url, updated_at)
                VALUES (?, ?, (SELECT id FROM categories LIMIT 1), 1000, 0, ?, '2026-10-01T00:00:00.000Z')`), sku, "Photo "+sku, img)
	if err != nil {
		t.Fatalf("seed product: %v", err)
	}
	id, _ := res.LastInsertId()
	return id
}

func lastImageEvent(t *testing.T, s *Service) map[string]any {
	t.Helper()
	evs := imgSyncOutboxPayloads(t, s, "product", "image")
	if len(evs) == 0 {
		t.Fatal("no product/image event queued")
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(evs[len(evs)-1]), &m); err != nil {
		t.Fatal(err)
	}
	return m
}

// A photo goes to file storage and the change carries only its address;
// another till downloads it, checks the fingerprint and stores it like
// before. On the old code the change carried the base64 bytes.
func TestPhotoTravelsAsAddress(t *testing.T) {
	f := newFakeTillFiles(t)
	photo := bigNoisyPNG(t, 40, 30) // small PNG: sent as-is
	tillA := linkedTestService(t, f.srv.URL)
	tillA.settings.Set(teamImageURLKey, "1")
	id := seedPhotoProduct(t, tillA, "SKU-PH1", encodeDataURL("image/png", photo))

	tillA.EmitProductImage(id)
	ev := lastImageEvent(t, tillA)
	url, _ := ev["url"].(string)
	if !strings.HasPrefix(url, f.srv.URL+"/storage/") {
		t.Fatalf("event url = %q, want the stored photo's address", url)
	}
	if strings.HasPrefix(ev["image"].(string), "data:") {
		t.Fatal("the change still carries the photo bytes")
	}
	if ev["sha256"] != sha256Hex(photo) || ev["contentType"] != "image/png" || ev["sku"] != "SKU-PH1" || ev["updatedAt"] == "" {
		t.Fatalf("event fields = %v", ev)
	}
	if f.puts != 1 {
		t.Fatalf("uploads = %d, want 1", f.puts)
	}

	// Same photo again: remembered, no second call or upload.
	tillA.EmitProductImage(id)
	if n := f.count("image_upload"); n != 1 {
		t.Fatalf("image_upload calls = %d after a repeat, want 1", n)
	}

	// Till B applies the address event.
	tillB := linkedTestService(t, f.srv.URL)
	seedPhotoProduct(t, tillB, "SKU-PH1", "")
	raw, _ := json.Marshal(ev)
	if err := tillB.applyProductImage(raw); err != nil {
		t.Fatalf("apply address event: %v", err)
	}
	mime, got := imgSyncMustDataURL(t, imgSyncProductImage(t, tillB, "SKU-PH1"))
	if mime != "image/png" || string(got) != string(photo) {
		t.Fatalf("till B photo: mime %s, %d bytes (want %d)", mime, len(got), len(photo))
	}

	// A wrong fingerprint is refused (and retried later, not stored).
	ev2 := map[string]any{}
	for k, v := range ev {
		ev2[k] = v
	}
	ev2["sha256"] = strings.Repeat("0", 64)
	ev2["updatedAt"] = "2099-01-01T00:00:00.000Z"
	raw2, _ := json.Marshal(ev2)
	if err := tillB.applyProductImage(raw2); err == nil {
		t.Fatal("a photo that does not match its fingerprint must be refused")
	}
	// An address off the cloud's host is refused.
	ev2["sha256"] = ev["sha256"]
	ev2["url"] = "https://example.com/x.png"
	raw3, _ := json.Marshal(ev2)
	if err := tillB.applyProductImage(raw3); err == nil {
		t.Fatal("a photo address outside LedgerPOS online must be refused")
	}
}

// Old base64 events still apply on a new till.
func TestOldBase64PhotoEventStillApplies(t *testing.T) {
	f := newFakeTillFiles(t)
	tillB := linkedTestService(t, f.srv.URL)
	seedPhotoProduct(t, tillB, "SKU-OLD", "")
	photo := bigNoisyPNG(t, 20, 20)
	raw, _ := json.Marshal(map[string]any{"sku": "SKU-OLD", "barcode": "", "image": encodeDataURL("image/png", photo), "updatedAt": "2026-12-01T00:00:00.000Z"})
	if err := tillB.applyProductImage(raw); err != nil {
		t.Fatalf("apply: %v", err)
	}
	if _, got := imgSyncMustDataURL(t, imgSyncProductImage(t, tillB, "SKU-OLD")); string(got) != string(photo) {
		t.Fatal("old photo event not stored")
	}
}

// Upload trouble, or a team with an older till, keeps the bytes in the
// change so nothing is lost.
func TestPhotoFallsBackToBytes(t *testing.T) {
	f := newFakeTillFiles(t)
	photo := bigNoisyPNG(t, 30, 30)
	s := linkedTestService(t, f.srv.URL)
	id := seedPhotoProduct(t, s, "SKU-FB", encodeDataURL("image/png", photo))

	// Team not ready: no call at all.
	s.EmitProductImage(id)
	if n := f.count("image_upload"); n != 0 {
		t.Fatalf("image_upload called %d times with an older till in the team", n)
	}
	if ev := lastImageEvent(t, s); !strings.HasPrefix(ev["image"].(string), "data:image/png;base64,") || ev["url"] != nil {
		t.Fatalf("event = %v, want the bytes", ev)
	}

	// Team ready but storage down: bytes again.
	s.settings.Set(teamImageURLKey, "1")
	f.mu.Lock()
	f.failAll = true
	f.mu.Unlock()
	s.EmitProductImage(id)
	if ev := lastImageEvent(t, s); !strings.HasPrefix(ev["image"].(string), "data:image/png;base64,") || ev["url"] != nil {
		t.Fatalf("event = %v, want the bytes after an upload failure", ev)
	}
}
