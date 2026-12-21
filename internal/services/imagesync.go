package services

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image"
	"image/draw"
	_ "image/gif" // register decoders for image.Decode
	"image/jpeg"
	_ "image/png" // register decoders for image.Decode
	"io"
	"log"
	"os"
	"strings"
	"time"

	xdraw "golang.org/x/image/draw"

	"posapp/internal/tillfiles"
)

// imagesync.go — product photos and the brand logo follow the team like
// every other catalog change. Both used to live only on the machine that
// uploaded them (photo = a data URL on the local products row, logo = a
// file in the local data dir), so a second till showed monograms and the
// stock login screen lost the logo. The fix:
//
//   - product photos ride a dedicated `product / image` event keyed by
//     SKU (the same identity applyProduct matches on), applied with the
//     usual LWW stamp so a stale queued photo can't clobber a newer one;
//   - the brand logo rides the existing config whitelist as a
//     `brand_logo_data` setting (a data URL); applyConfig materialises it
//     into the local logo file + flag so the existing /settings/logo
//     route, login screen and topbar keep working unchanged;
//   - payloads are DOWNSCALED before emission (photos ≤ 640px, logo
//     ≤ 512px, JPEG/PNG re-encode) — a 2 MB upload becomes a tens-of-KB
//     event that survives the cloud RPC body budget; the full-resolution
//     original stays on the machine that uploaded it;
//   - a one-time-per-device backfill (rate-limited per sync tick) pushes
//     photos that pre-date this feature; image_synced_at marks rows whose
//     current image has been emitted so received photos are never echoed
//     back (A → B → A → … ping-pong).

const (
	// syncImageMaxDim caps the longest edge of a synced photo.
	syncImageMaxDim = 640
	// syncLogoMaxDim caps the longest edge of a synced logo.
	syncLogoMaxDim = 512
	// syncImageTargetBytes is the soft budget for one synced image payload.
	// Budget-sized events keep a 200-event push batch well inside the
	// cloud's request body limits; the bisection only ever sees one.
	syncImageTargetBytes = 140 << 10 // 140 KB
	// backfillImagesPerTick rate-limits the pre-existing-photo backfill so
	// a large catalog doesn't shove megabytes into one push batch.
	backfillImagesPerTick = 24
	// brandLogoDataKey is the config-whitelisted setting that carries the
	// synced logo (a data URL). Empty means "logo cleared".
	brandLogoDataKey = "brand_logo_data"
	// brandLogoFile mirrors handlers.logoFileName — the logo lives next to
	// the shop database (the desktop process chdir's into the data dir).
	brandLogoFile = "brand-logo.png"
)

// decodeDataURL parses `data:<mime>;base64,<payload>` into raw bytes +
// mime. Anything else (http URL, bare base64, empty) is not an image we
// sync — the caller just skips it.
func decodeDataURL(dataURL string) (mime string, raw []byte, ok bool) {
	idx := strings.Index(dataURL, ";base64,")
	if idx < 0 || !strings.HasPrefix(dataURL, "data:") {
		return "", nil, false
	}
	mime = strings.TrimPrefix(dataURL[:idx], "data:")
	raw, err := base64.StdEncoding.DecodeString(dataURL[idx+len(";base64,"):])
	if err != nil || len(raw) == 0 {
		return "", nil, false
	}
	return mime, raw, true
}

// encodeDataURL is the inverse of decodeDataURL.
func encodeDataURL(mime string, raw []byte) string {
	return fmt.Sprintf("data:%s;base64,%s", mime, base64.StdEncoding.EncodeToString(raw))
}

// sniffImageMime returns the real image format from magic bytes
// (Content-Type headers lie; this matches handlers.sniffedImage).
func sniffImageMime(b []byte) string {
	switch {
	case len(b) >= 8 && b[0] == 0x89 && b[1] == 'P' && b[2] == 'N' && b[3] == 0x47:
		return "image/png"
	case len(b) >= 3 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF:
		return "image/jpeg"
	case len(b) >= 6 && (string(b[:6]) == "GIF87a" || string(b[:6]) == "GIF89a"):
		return "image/gif"
	case len(b) >= 12 && string(b[8:12]) == "WEBP":
		return "image/webp"
	}
	return ""
}

// downscaleImage re-encodes raw image bytes to fit maxDim on the longest
// edge and stay under targetBytes. Photos smaller than the budget pass
// through untouched (byte-identical). Oversized ones are decoded, fitted
// onto a white canvas (flattening transparency the way a receipt/catalog
// card would) and re-encoded as JPEG with progressive quality steps. A
// source the stdlib can't decode (corrupt upload, exotic GIF) returns
// ok=false — callers skip the emission rather than break a sale path.
func downscaleImage(raw []byte, maxDim int, targetBytes int) (out []byte, mime string, ok bool) {
	srcMime := sniffImageMime(raw)
	if srcMime == "" {
		return nil, "", false
	}
	// Within budget → ship as-is (keeps GIF/PNG quirks the till already renders).
	if len(raw) <= targetBytes {
		return raw, srcMime, true
	}
	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, "", false
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return nil, "", false
	}
	// Scale only when the longest edge actually exceeds maxDim.
	nw, nh := w, h
	if w > maxDim || h > maxDim {
		if w >= h {
			nw, nh = maxDim, h*maxDim/w
		} else {
			nw, nh = w*maxDim/h, maxDim
		}
		if nw < 1 {
			nw = 1
		}
		if nh < 1 {
			nh = 1
		}
	}
	// White canvas: JPEG has no alpha; transparent product shots flatten
	// exactly like they render on the light catalog surface.
	dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
	draw.Draw(dst, dst.Bounds(), image.White, image.Point{}, draw.Src)
	xdraw.ApproxBiLinear.Scale(dst, dst.Bounds(), src, b, xdraw.Over, nil)

	for _, q := range []int{80, 65, 50, 38} {
		var buf bytes.Buffer
		if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: q}); err != nil {
			return nil, "", false
		}
		if buf.Len() <= targetBytes || q == 38 {
			return buf.Bytes(), "image/jpeg", true
		}
	}
	return nil, "", false // unreachable
}

// downscaleForSync downscales + returns the ready-to-send data URL, or ""
// when nothing should be emitted (undecodable, empty source).
func downscaleForSync(dataURL string, maxDim, targetBytes int) string {
	if dataURL == "" {
		return ""
	}
	_, raw, ok := decodeDataURL(dataURL)
	if !ok {
		return ""
	}
	out, mime, ok := downscaleImage(raw, maxDim, targetBytes)
	if !ok {
		// Undecodable at full size — still try shipping the original when it
		// is small enough to be within budget (downscaleImage handles that;
		// reaching here means decode failed on a large file). Give up.
		return ""
	}
	return encodeDataURL(mime, out)
}

// EmitProductImage queues the product's CURRENT photo (or its clearing) as
// a compact `product / image` event and stamps image_synced_at so the
// backfill never re-emits the same bytes. Best-effort like every Emit.
//
// v1.17.2: when every till of the team reads photo addresses, the photo
// goes to the cloud's file storage and the event carries only its address
// ({url, sha256, contentType}) instead of the base64 bytes (91 photos were
// 7.1 MB of an 8.5 MB sync history). If the upload fails or the cloud is
// out of reach, the event carries the bytes as before, so nothing is lost.
func (s *Service) EmitProductImage(productID int64) {
	var sku, barcode, img string
	err := s.db.QueryRow(s.db.Rebind(
		`SELECT COALESCE(sku,''), COALESCE(barcode,''), COALESCE(image_url,'') FROM products WHERE id = ?`), productID).
		Scan(&sku, &barcode, &img)
	if err != nil {
		return
	}
	if sku == "" && barcode == "" {
		return // applyProductImage keys on sku/barcode — nothing to match on
	}
	payload := map[string]any{
		"sku": sku, "barcode": barcode, "image": "", "updatedAt": nowStamp(),
	}
	if img != "" {
		small := downscaleForSync(img, syncImageMaxDim, syncImageTargetBytes)
		if small == "" {
			// Never emit garbage; also mark it synced so the backfill does
			// not retry the same undecodable blob every tick.
			s.markImageSynced(productID)
			return
		}
		payload["image"] = small
		if mime, raw, ok := decodeDataURL(small); ok {
			if url, sum, ok := s.uploadProductImage(raw, mime); ok {
				// "image" holds the address too (not a data URL): a till
				// too old to read "url" refuses the event instead of
				// taking it as "photo removed".
				payload["image"] = url
				payload["url"] = url
				payload["sha256"] = sum
				payload["contentType"] = mime
			}
		}
	}
	s.Emit("product", "image", payload)
	s.markImageSynced(productID)
}

// imageURLMinVersion is the first release whose tills read photo-address
// events (v1.17.2). Until every approved till of the team reports at least
// this version, photos keep travelling as bytes.
const imageURLMinVersion = "1.17.2"

// teamImageURLKey caches the roster answer (refreshTeamProtocol).
const teamImageURLKey = "syncstate_team_img_url"

// imageURLCachePrefix remembers photos already in file storage, by the
// sha256 of their bytes (content-addressed: the same photo on any product
// or till is uploaded once).
const imageURLCachePrefix = "syncstate_imgurl_"

// teamReadsImageURLs reports whether photo-address events are safe to send.
func (s *Service) teamReadsImageURLs() bool { return s.settings.Get(teamImageURLKey) == "1" }

// imageUploadTimeout bounds the upload on the product-save path.
var imageUploadTimeout = 20 * time.Second

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// uploadProductImage puts the photo bytes in the cloud's file storage and
// returns their public address. ok=false (send the bytes instead) when the
// team is not ready, the format is not one the storage takes, the till is
// not on the cloud link, or anything fails.
func (s *Service) uploadProductImage(raw []byte, mime string) (url, sum string, ok bool) {
	if !s.teamReadsImageURLs() {
		return "", "", false
	}
	if mime != "image/jpeg" && mime != "image/png" && mime != "image/webp" {
		return "", "", false
	}
	if len(raw) == 0 || len(raw) > tillfiles.MaxImageBytes {
		return "", "", false
	}
	sum = sha256Hex(raw)
	if cached := s.settings.Get(imageURLCachePrefix + sum); cached != "" {
		return cached, sum, true
	}
	tf, linked := s.TillFiles()
	if !linked {
		return "", "", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), imageUploadTimeout)
	defer cancel()
	exists, up, pub, err := tf.ImageUpload(ctx, sum, mime, len(raw))
	if err != nil {
		log.Printf("[sync] photo upload: %v (sending the photo in the change instead)", err)
		return "", "", false
	}
	if !exists {
		if err := tf.Put(ctx, up, mime, bytes.NewReader(raw), int64(len(raw))); err != nil {
			log.Printf("[sync] photo upload: %v (sending the photo in the change instead)", err)
			return "", "", false
		}
	}
	_ = s.settings.Set(imageURLCachePrefix+sum, pub)
	return pub, sum, true
}

// downloadProductImage fetches a photo-address event's bytes (HTTPS on the
// cloud's own host only, at most 2 MB) and checks they are exactly the
// bytes the sender uploaded.
func (s *Service) downloadProductImage(url, wantSum string) ([]byte, error) {
	wantSum = strings.ToLower(strings.TrimSpace(wantSum))
	if len(wantSum) != 64 {
		return nil, fmt.Errorf("product image event has no valid sha256")
	}
	tf, linked := s.TillFiles()
	if !linked {
		return nil, fmt.Errorf("product photo cannot be downloaded yet (this till is not connected to LedgerPOS online)")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	rc, err := tf.Get(ctx, url, tillfiles.MaxImageBytes)
	if err != nil {
		return nil, fmt.Errorf("product photo download: %w", err)
	}
	defer rc.Close()
	raw, err := io.ReadAll(rc)
	if err != nil {
		return nil, fmt.Errorf("product photo download: %w", err)
	}
	if sha256Hex(raw) != wantSum {
		return nil, fmt.Errorf("product photo download: the file does not match its fingerprint")
	}
	_ = s.settings.Set(imageURLCachePrefix+wantSum, url)
	return raw, nil
}

// markImageSynced records that this row's current image bytes are in the
// outbox (prevents echo + pointless re-emission).
func (s *Service) markImageSynced(productID int64) {
	s.db.Exec(s.db.Rebind(`UPDATE products SET image_synced_at = ? WHERE id = ?`), nowStamp(), productID)
}

// backfillProductImages emits image events for photos uploaded BEFORE this
// feature shipped (image_synced_at still ”), rate-limited per call so a
// big catalog drains over several sync ticks instead of one huge batch.
// Called from the sync loop; cheap no-op when there is nothing to do.
func (s *Service) backfillProductImages() {
	rows, err := s.db.Query(`SELECT id FROM products WHERE COALESCE(image_url,'') != '' AND COALESCE(image_synced_at,'') = '' LIMIT ?`, backfillImagesPerTick)
	if err != nil {
		return
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()
	for _, id := range ids {
		s.EmitProductImage(id)
	}
	if len(ids) > 0 {
		log.Printf("[sync] image backfill: queued %d product photo(s)", len(ids))
	}
}

// applyProductImage applies a remote product photo/clearing. Matches the
// same identity applyProduct matches (sku, else barcode) and guards with
// the event stamp so a photo queued BEFORE a newer local upload never
// clobbers it. The received image is marked synced on arrival so this
// device's backfill won't echo it back to the team.
func (s *Service) applyProductImage(payload json.RawMessage) error {
	var pr struct {
		SKU         string `json:"sku"`
		Barcode     string `json:"barcode"`
		Image       string `json:"image"`
		UpdatedAt   string `json:"updatedAt"`
		URL         string `json:"url"`         // v1.17.2: photo in file storage
		SHA256      string `json:"sha256"`      // of the stored bytes
		ContentType string `json:"contentType"` // image/jpeg|png|webp
	}
	if err := json.Unmarshal(payload, &pr); err != nil {
		return err
	}
	if pr.SKU == "" && pr.Barcode == "" {
		return fmt.Errorf("product image event has no sku/barcode")
	}
	if pr.URL != "" {
		pr.Image = "" // the address event: bytes come from file storage below
	} else if pr.Image != "" {
		// Defence in depth: a poisoned/malformed payload must not smuggle
		// non-image bytes into a row that an <img> tag will render.
		// SVG is blocked by PREFIX only — a plain strings.Contains("svg")
		// false-positived on ~half of real base64 photo bodies (three
		// random chars in a megabyte-scale payload) and permanently
		// dead-lettered legitimate photos.
		if !strings.HasPrefix(pr.Image, "data:image/") ||
			strings.HasPrefix(pr.Image, "data:image/svg") ||
			sniffImageMime(dataURLRawBytes(pr.Image)) == "" {
			return fmt.Errorf("product image event payload is not a recognised image")
		}
		if len(pr.Image) > 4<<20 { // 4 MB data-URL ceiling (~3 MB raw)
			return fmt.Errorf("product image event too large")
		}
	}
	var localID int64
	var localUpdated string
	q := `SELECT id, COALESCE(updated_at,'') FROM products WHERE sku = ?`
	args := []any{pr.SKU}
	if pr.SKU == "" {
		q = `SELECT id, COALESCE(updated_at,'') FROM products WHERE barcode = ?`
		args = []any{pr.Barcode}
	}
	err := s.db.QueryRow(s.db.Rebind(q), args...).Scan(&localID, &localUpdated)
	if err == sql.ErrNoRows {
		// The catalog row hasn't landed yet (a device that created the
		// product is still pushing behind this one — cloud order is push
		// order, not event-time order). Quarantine via a retryable error:
		// retryFailedApplies re-runs it next cycle, by which time the
		// product upsert that precedes it in every sender's outbox has
		// arrived and the photo applies.
		return fmt.Errorf("product %s%s not found yet (image event arrived early)", pr.SKU, pr.Barcode)
	}
	if err != nil {
		return err
	}
	if pr.UpdatedAt != "" && localUpdated != "" && pr.UpdatedAt < localUpdated {
		return nil // stale — a newer local image/edition wins
	}
	if pr.URL != "" {
		// Download only once we know the photo is wanted. A failure is
		// retryable (quarantined, tried again next cycle).
		raw, err := s.downloadProductImage(pr.URL, pr.SHA256)
		if err != nil {
			return err
		}
		mime := sniffImageMime(raw)
		if mime == "" {
			return fmt.Errorf("product image event payload is not a recognised image")
		}
		pr.Image = encodeDataURL(mime, raw)
	}
	if _, err := s.db.Exec(s.db.Rebind(
		`UPDATE products SET image_url = ?, updated_at = COALESCE(NULLIF(?,''), updated_at), image_synced_at = ? WHERE id = ?`),
		pr.Image, pr.UpdatedAt, nowStamp(), localID); err != nil {
		return err
	}
	return nil
}

// isLogoMime matches the logo file contract (PNG or JPEG only — same
// formats handlers.logoContentType accepts).
func isLogoMime(mime string) bool {
	return mime == "image/png" || mime == "image/jpeg"
}

// dataURLRawBytes extracts the raw bytes of a data URL for sniffing
// (empty on any parse failure — sniffImageMime then rejects).
func dataURLRawBytes(dataURL string) []byte {
	_, raw, ok := decodeDataURL(dataURL)
	if !ok {
		return nil
	}
	return raw
}

// applyBrandLogoData materialises a synced logo into this machine's local
// state: the file the /settings/logo route serves, plus the brand_logo
// flag the route (and login screen) check. Empty data clears both.
func (s *Service) applyBrandLogoData(v string) {
	if v == "" {
		_ = os.Remove(brandLogoFile)
		_ = s.settings.Set("brand_logo", "")
		_ = s.settings.Set(brandLogoDataKey, "")
		return
	}
	_, raw, ok := decodeDataURL(v)
	if !ok || !isLogoMime(sniffImageMime(raw)) {
		return // never write a non-image payload into the logo file
	}
	if err := os.WriteFile(brandLogoFile, raw, 0o644); err != nil {
		log.Printf("[sync] brand logo write: %v", err)
		return
	}
	_ = s.settings.Set("brand_logo", "1")
	_ = s.settings.Set(brandLogoDataKey, v)
}

// EmitBrandLogo queues the CURRENT logo (or its clearing) on the config
// channel. Called by the logo upload/delete handlers.
func (s *Service) EmitBrandLogo(dataURL string) {
	if dataURL != "" {
		if small := downscaleForSync(dataURL, syncLogoMaxDim, syncImageTargetBytes); small != "" {
			dataURL = small
		} else {
			dataURL = "" // undecodable logo — clear rather than ship garbage
		}
	}
	// Persist locally as well: the origin machine's flag/data stay in lockstep
	// with what the rest of the team received.
	if dataURL == "" {
		_ = s.settings.Set(brandLogoDataKey, "")
	} else {
		_ = s.settings.Set(brandLogoDataKey, dataURL)
	}
	s.EmitConfig([]string{brandLogoDataKey})
}
