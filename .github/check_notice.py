"""check_notice.py <tag> <assets.json> <sig> <folder>: the update notice must
be signed by the key tills carry, and every file in folder must match it."""
import base64
import hashlib
import json
import os
import re
import sys

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

tag, assets_path, sig_path, folder = sys.argv[1:]
pub = re.search(r'embeddedSigningPubKey = "([^"]+)"', open("internal/update/signing.go").read()).group(1)
assets = open(assets_path, "rb").read().rstrip(b"\r\n")
sig = base64.b64decode(open(sig_path, "rb").read().strip())
Ed25519PublicKey.from_public_bytes(base64.b64decode(pub)).verify(
    sig, b"update_manifest_v1\n" + tag.encode() + b"\n" + assets)
rows = json.loads(assets)
assert len(rows) == 4, "expected four installers"
for a in rows:
    with open(os.path.join(folder, a["name"]), "rb") as f:
        assert hashlib.sha256(f.read()).hexdigest() == a["sha256"], f"{a['name']} does not match the notice"
print(f"{tag}: signature valid, {len(rows)} files match")
