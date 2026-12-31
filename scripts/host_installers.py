#!/usr/bin/env python3
"""Puts a release's installers in LedgerPOS's public download folder, and
builds the update notice that points tills at them.

    host_installers.py manifest <version> <folder> <out.json>   write the notice's file list
    host_installers.py upload   <version> <folder>              upload, download again, compare
    host_installers.py tidy                                     drop old versions

upload and tidy run only inside this repository's release workflows: the
server function release-files checks GitHub's identity token for the run
(the job needs "permissions: id-token: write").
"""
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FILES = ("ledgerpos-setup-windows-x64.exe", "ledgerpos-macos-apple-silicon.zip",
         "ledgerpos-macos-intel.zip", "ledgerpos-linux-x64.tar.xz")
AUDIENCE = "ledgerpos-release-files"


def cloud_url() -> str:
    """The online service's address: the environment, else the release settings."""
    url = os.environ.get("LEDGERPOS_RELEASE_CLOUD_URL", "").strip()
    if not url:
        with open(os.path.join(ROOT, ".github", "release-cloud.env"), encoding="utf-8") as f:
            m = re.search(r"^LEDGERPOS_RELEASE_CLOUD_URL=(\S+)", f.read(), re.M)
        url = m.group(1) if m else ""
    if not re.fullmatch(r"https://[a-z0-9.-]+", url):
        raise SystemExit(f"online service address looks wrong: {url!r}")
    return url


def public_base(version: str) -> str:
    """Where anyone can download a version's installers, no sign-in needed."""
    return f"{cloud_url()}/storage/v1/object/public/downloads/v{version}"


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def call(url: str, data=None, method=None, headers=None, tries=4) -> bytes:
    for n in range(tries):
        try:
            req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
            with urllib.request.urlopen(req, timeout=300) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            body = e.read()[:300].decode("utf-8", "replace")
            if e.code < 500 or n == tries - 1:
                raise SystemExit(f"{method or 'GET'} {url.split('?')[0]}: {e.code} {body}")
        except (urllib.error.URLError, OSError) as e:
            if n == tries - 1:
                raise SystemExit(f"{method or 'GET'} {url.split('?')[0]}: {e}")
        time.sleep(3 * (n + 1))
    raise AssertionError


def ask(body: dict) -> dict:
    url, bearer = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL"), os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN")
    if not url or not bearer:
        raise SystemExit("no GitHub identity token: run this in a release workflow with id-token: write")
    token = json.loads(call(f"{url}&audience={AUDIENCE}", headers={"Authorization": f"Bearer {bearer}"}))["value"]
    answer = json.loads(call(f"{cloud_url()}/functions/v1/release-files", json.dumps(body).encode(), "POST",
                             {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}))
    if not answer.get("ok"):
        raise SystemExit(f"release-files: {answer}")
    return answer


def read(folder: str, name: str) -> bytes:
    with open(os.path.join(folder, name), "rb") as f:
        return f.read()


def manifest(version: str, folder: str, out: str) -> None:
    base = public_base(version)
    rows = [{"name": n, "url": f"{base}/{n}", "sha256": sha256(read(folder, n))} for n in FILES]
    with open(out, "w", encoding="utf-8") as f:
        f.write(json.dumps(rows) + "\n")
    print(json.dumps(rows, indent=1))


def upload(version: str, folder: str) -> None:
    for f in ask({"action": "prepare", "version": version, "files": list(FILES)})["files"]:
        data = read(folder, f["name"])
        if not f["exists"]:
            call(f["upload_url"], data, "PUT", {"Content-Type": "application/octet-stream",
                                                "Cache-Control": "max-age=31536000"})
        # A plain request with no sign-in of any kind, as a till makes it.
        got = call(f["public_url"])
        if sha256(got) != sha256(data):
            raise SystemExit(f"{f['name']}: the file online is not this one")
        print(f"{'already there' if f['exists'] else 'uploaded'}, downloads without a sign-in: {f['public_url']}")


if __name__ == "__main__":
    args = sys.argv[1:]
    if len(args) == 4 and args[0] == "manifest":
        manifest(*args[1:])
    elif len(args) == 3 and args[0] == "upload":
        upload(*args[1:])
    elif args == ["tidy"]:
        print(ask({"action": "tidy"}))
    else:
        raise SystemExit(__doc__)
