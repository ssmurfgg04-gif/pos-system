package update

// signing.go — ed25519 signatures for the cloud OTA manifest.
//
// THREAT MODEL (why sha256 alone is not enough): the manifest lives in the
// anon-readable app_config table. TLS protects the pipe, but whoever can
// write those rows (a leaked dashboard token, a compromised owner account)
// controls BOTH the asset URL and its sha256 — a malicious binary verifies
// perfectly. The signature closes that: the signing key lives with the
// release process, the PUBLIC key is baked into every till binary, and an
// auto-OTA install requires a valid signature over the exact manifest
// bytes. GitHub-fallback releases stay manual-install-only (unchanged).
//
// Payload format (deliberately trivial and version-tagged):
//     "update_manifest_v1\n" + tag + "\n" + assetsJSON
// signing the RAW stored strings (not a re-canonicalized structure) means
// the sig covers exactly what the owner signed — any edit to either row
// invalidates it.
//
// There is no unsigned "transition mode" any more: this fleet ships a key,
// manifests must carry update_manifest_sig, and a key that cannot be
// resolved (bad override, bad const) refuses the manifest — it never
// downgrades to accepting unsigned ones (H3).

import (
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"strings"
)

// signingPayloadVersion guards the payload format so an old binary can
// never mis-verify a newer envelope.
const signingPayloadVersion = "update_manifest_v1"

// embeddedSigningPubKey is the fleet's manifest-signing PUBLIC key
// (base64 std ed25519). Public data — safe in the binary. Rotate only by
// shipping a release (tills trust the key compiled into them).
const embeddedSigningPubKey = "XDXBwPx5mDrjJabYhDzOEyHI7ILepLqFeaS1aTqQ4Co="

// UpdateSigningPubKey resolves the verification key: the embedded const,
// unless LEDGERPOS_UPDATE_PUB_KEY overrides it (tests, key rotation
// rehearsals). A set-but-malformed override is a hard error — a typo or a
// hostile environment must never switch signature checks off.
func UpdateSigningPubKey() (ed25519.PublicKey, error) {
	src, b64 := "embedded key", embeddedSigningPubKey
	if env := strings.TrimSpace(os.Getenv("LEDGERPOS_UPDATE_PUB_KEY")); env != "" {
		src, b64 = "LEDGERPOS_UPDATE_PUB_KEY", env
	}
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("update signing key (%s) is not a base64 ed25519 public key — auto-OTA refused", src)
	}
	return ed25519.PublicKey(raw), nil
}

// ManifestSigningPayload builds the exact byte string the owner signs
// (and the till verifies): version, tag, assets — newline separated.
func ManifestSigningPayload(tag, assetsJSON string) []byte {
	return []byte(signingPayloadVersion + "\n" + tag + "\n" + assetsJSON)
}

// VerifyManifestSignature checks a base64 ed25519 signature over the
// manifest payload with the given key.
func VerifyManifestSignature(pub ed25519.PublicKey, tag, assetsJSON, sigB64 string) bool {
	if pub == nil || strings.TrimSpace(sigB64) == "" {
		return false
	}
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(sigB64))
	if err != nil || len(sig) != ed25519.SignatureSize {
		return false
	}
	if ed25519.Verify(pub, ManifestSigningPayload(tag, assetsJSON), sig) {
		return true
	}
	// The release ships ota-assets.json with a trailing newline but the
	// signer signs the trimmed bytes. A manifest pasted with the newline
	// would otherwise be refused by the whole fleet. Same signed content,
	// so accepting it is safe.
	if t := strings.TrimRight(assetsJSON, "\r\n"); t != assetsJSON {
		return ed25519.Verify(pub, ManifestSigningPayload(tag, t), sig)
	}
	return false
}

// ErrUnsignedManifest is returned when a manifest lacks a valid signature
// while signing is enforced.
var ErrUnsignedManifest = errors.New("update manifest is unsigned or has a bad signature — auto-OTA refused")
