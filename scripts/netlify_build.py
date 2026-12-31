#!/usr/bin/env python3
"""Netlify build — assembles the deployable LedgerPOS download site.

This is the Netlify build command (netlify.toml):

    [build]
      base    = "frontend"
      command = "python3 ../scripts/netlify_build.py"
      publish = "dist"

and can be run locally for verification (from anywhere):

    python3 scripts/netlify_build.py [--skip-npm]

Everything Netlify serves comes out of THIS repository — the installer
packages live in LedgerPOS's own download folder (scripts/host_installers.py;
the repo is not a CDN); the landing page links straight at them and the small
manifest (downloads/manifest.json: version, sizes, sha256) feeds the
page's size/version labels. Icons live under scripts/assets/icons/. No
network fetches at build time, so a deploy can never fail on a registry
hiccup.

Output layout (frontend/dist — the publish directory):

    index.html        the home page, with get-started/, guides/ and share/
                      beside it (scripts/site_pages.py), sitemap.xml, robots.txt
    icon-*.png        favicon / og image
    downloads/        checksums.txt + manifest.json (small text only)
    demo/             in-browser demo build of the full POS (VITE_BASE=/demo/)
    _redirects        SPA fallback for /demo/*
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import site_pages

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FRONTEND = os.path.join(ROOT, "frontend")
DIST = os.path.join(FRONTEND, "dist")
DL_SRC = os.path.join(ROOT, "downloads")
ICONS_SRC = os.path.join(ROOT, "scripts", "assets", "icons")
PORTAL_TEMPLATE = os.path.join(ROOT, "scripts", "assets", "portal-page.html")
JOIN_TEMPLATE = os.path.join(ROOT, "scripts", "assets", "join-page.html")


def _resolve_version() -> str:
    """Site version = the release-train-synced downloads/manifest.json.

    This used to be a hardcoded constant, and it drifted EVERY release
    (v1.4.2 shipped a manifest the site build then refused — one more
    reason the landing page kept freezing on stale links). The manifest
    is the single source of truth; LEDGERPOS_SITE_VERSION overrides for
    rehearsals and the gate below still enforces the pair agrees.
    """
    override = os.environ.get("LEDGERPOS_SITE_VERSION", "").strip()
    if override:
        return override
    try:
        with open(os.path.join(ROOT, "downloads", "manifest.json")) as f:
            return str(json.load(f).get("version") or "")
    except Exception:
        return ""


VERSION = _resolve_version()

INSTALLERS = [
    "ledgerpos-setup-windows-x64.exe",
    "ledgerpos-macos-apple-silicon.zip",
    "ledgerpos-macos-intel.zip",
    "ledgerpos-linux-x64.tar.xz",
]
ICONS = ("icon-64.png", "icon-128.png", "icon-256.png", "icon-512.png")


def die(msg: str) -> None:
    print(f"BUILD FAILED: {msg}", file=sys.stderr)
    sys.exit(1)


def sha256_of(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def human_mb(path: str) -> str:
    return f"{os.path.getsize(path) / 1e6:.1f}"


def load_manifest() -> dict:
    """Fail the build if the installer manifest is missing or inconsistent.

    The binaries themselves live in LedgerPOS's download folder; the committed
    manifest (version + per-asset size + sha256) is what the landing page
    renders. Binary blobs must NEVER come back into the repo.
    """
    mp = os.path.join(DL_SRC, "manifest.json")
    if not os.path.isfile(mp):
        die("downloads/manifest.json is missing — installers are release-only, "
            "run scripts/create_release.py <tag> to refresh it after a release")
    manifest = json.load(open(mp))
    names = {a["name"] for a in manifest["assets"]}
    missing = [n for n in INSTALLERS if n not in names]
    if missing:
        die(f"downloads/manifest.json is missing assets: {', '.join(missing)}")
    if manifest.get("version") != VERSION:
        die(f"downloads/manifest.json version {manifest.get('version')} != "
            f"site VERSION {VERSION or '<unreadable>'} — the release train "
            f"must sync the manifest (LEDGERPOS_SITE_VERSION overrides for rehearsals)")
    total = sum(a["size"] for a in manifest["assets"])
    print(f"installer manifest ok — {len(INSTALLERS)} packages, "
          f"{total/1e6:.1f} MB total, served from {site_pages.installers_url(VERSION)}")
    return manifest


def build_demo(skip_npm: bool) -> None:
    """Vite demo build with VITE_DEMO_MODE + VITE_BASE=/demo/."""
    if skip_npm and os.path.isfile(os.path.join(DIST, "index.html")):
        print("skip-npm: reusing existing dist/ demo build")
    else:
        env = dict(os.environ)
        env["VITE_DEMO_MODE"] = "true"
        env["VITE_BASE"] = "/demo/"
        subprocess.run(["npm", "ci"], cwd=FRONTEND, check=True, env=env)
        subprocess.run(["npm", "run", "build"], cwd=FRONTEND, check=True, env=env)
    # sanity: assets must reference /demo/ (base applied)
    html = open(os.path.join(DIST, "index.html")).read()
    if "/demo/" not in html:
        die("demo index.html does not reference /demo/ — VITE_BASE was not applied")
    if "src=\"/assets/" in html or "href=\"/assets/" in html:
        die("demo index.html uses root-relative assets — refusing to serve broken demo")


def restructure() -> None:
    """dist/ (demo SPA at root) -> dist/demo/ (demo SPA one level down)."""
    tmp = os.path.join(FRONTEND, "dist-demo-tmp")
    if os.path.isdir(tmp):
        shutil.rmtree(tmp)
    os.rename(DIST, tmp)
    os.makedirs(DIST)
    demo = os.path.join(DIST, "demo")
    os.makedirs(demo)
    for entry in os.listdir(tmp):
        shutil.move(os.path.join(tmp, entry), demo)
    # the site root's redirect rules are ours now, not the SPA's
    red = os.path.join(demo, "_redirects")
    if os.path.isfile(red):
        os.remove(red)
    shutil.rmtree(tmp, ignore_errors=True)
    print("demo build -> dist/demo/")


def render_landing(manifest: dict) -> list:
    sizes = {a["name"]: a["size"] / 1e6 for a in manifest["assets"]}
    return site_pages.render_site(DIST, VERSION, sizes)


def official_netlify_build() -> bool:
    """True when Netlify itself is building the official repository, never a
    copy: copies built from source use their own online service (v1.18)."""
    repo = os.environ.get("REPOSITORY_URL", "").lower().removesuffix(".git").rstrip("/")
    return os.environ.get("NETLIFY") == "true" and bool(
        re.search(r"(^|[/:@])github\.com[/:]ssmurfgg04-gif/pos-system$", repo))


def render_portal() -> None:
    """The owner portal — a standalone page (no build step) that calls the
    cloud's portal_login RPC and renders shop performance."""
    src = PORTAL_TEMPLATE
    if not os.path.isfile(src):
        die("scripts/assets/portal-page.html missing")
    portal_dir = os.path.join(DIST, "portal")
    os.makedirs(portal_dir, exist_ok=True)
    # v1.18: the online service comes from the build's environment (repository
    # variables), never from the code.
    url = os.environ.get("LEDGERPOS_RELEASE_CLOUD_URL", "").strip()
    key = os.environ.get("LEDGERPOS_RELEASE_CLOUD_ANON_KEY", "").strip()
    if not (url and key) and official_netlify_build():
        # Netlify's own build doesn't run .github/load-release-cloud.sh.
        with open(os.path.join(ROOT, ".github", "release-cloud.env"), encoding="utf-8") as f:
            saved = dict(line.strip().split("=", 1) for line in f if re.match(r"[A-Z_]+=", line))
        url = saved.get("LEDGERPOS_RELEASE_CLOUD_URL", "")
        key = saved.get("LEDGERPOS_RELEASE_CLOUD_ANON_KEY", "")
    if not url or not key:
        print("note: no cloud settings, the owner page will say it is not set up")
    if any(c in "'\\\n<" for c in url + key):
        die("cloud settings contain characters that are not allowed")
    with open(src, encoding="utf-8") as f:
        page = f.read()
    page = page.replace("__LEDGERPOS_CLOUD_URL__", url).replace("__LEDGERPOS_CLOUD_ANON_KEY__", key)
    page = site_pages.move_inline_script(page, portal_dir, "portal.js")
    with open(os.path.join(portal_dir, "index.html"), "w", encoding="utf-8") as f:
        f.write(page)
    print("portal/index.html rendered")


def render_join() -> None:
    """The /join landing for team join links. The app's join links point here
    (fragment carries t/r/k); a worker opening the link in a BROWSER lands on
    real instructions instead of a 404, with a copy box for the till."""
    src = JOIN_TEMPLATE
    if not os.path.isfile(src):
        die("scripts/assets/join-page.html missing")
    join_dir = os.path.join(DIST, "join")
    os.makedirs(join_dir, exist_ok=True)
    with open(src, encoding="utf-8") as f:
        page = site_pages.move_inline_script(f.read(), join_dir, "join.js")
    with open(os.path.join(join_dir, "index.html"), "w", encoding="utf-8") as f:
        f.write(page)
    print("join/index.html rendered")


def copy_assets() -> None:
    dl = os.path.join(DIST, "downloads")
    os.makedirs(dl, exist_ok=True)
    # Which commit the live site was built from, so a deploy can be checked.
    commit = os.environ.get("COMMIT_REF") or subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True).stdout.strip()
    with open(os.path.join(dl, "build.txt"), "w", encoding="utf-8") as f:
        f.write(f"{VERSION} {commit[:12] or 'unknown'}\n")
    for name in ("checksums.txt", "manifest.json"):
        shutil.copy2(os.path.join(DL_SRC, name), os.path.join(dl, name))
    for icon in ICONS:
        src = os.path.join(ICONS_SRC, icon)
        if not os.path.isfile(src):
            die(f"scripts/assets/icons/{icon} missing")
        shutil.copy2(src, os.path.join(DIST, icon))
    with open(os.path.join(DIST, "_redirects"), "w") as f:
        f.write("# SPA fallback for the in-browser demo app only\n"
                "/demo/*  /demo/index.html  200\n")
    print("downloads/ (checksums + manifest), icons, _redirects -> dist/")


def link_check(pages: list) -> None:
    n = site_pages.check_links(DIST, pages)
    # Standalone pages (join/portal) reference ../icon-64.png and ../ —
    # resolve their relative refs too, so a bad icon path fails the build.
    for page in ("join", "portal"):
        page_html = open(os.path.join(DIST, page, "index.html")).read()
        for m in re.findall(r'(?:src|href)="\.\./([^"]+)"', page_html):
            target = os.path.join(DIST, m)
            if not (os.path.isfile(target) or os.path.isdir(target)):
                die(f"{page} page references missing asset: ../{m}")
    # demo assets referenced by its own index.html must exist under dist/demo
    demo_html = open(os.path.join(DIST, "demo", "index.html")).read()
    for m in re.findall(r'(?:src|href)="(/demo/[^"]+)"', demo_html):
        target = os.path.join(DIST, m.lstrip("/").replace("/", os.sep))
        if not os.path.isfile(target):
            die(f"demo references missing asset: {m}")
    print(f"link check: {n} site links + join/portal pages + demo assets resolve")


def main() -> None:
    skip_npm = "--skip-npm" in sys.argv
    manifest = load_manifest()
    build_demo(skip_npm)
    restructure()
    pages = render_landing(manifest)
    render_portal()
    render_join()
    copy_assets()
    link_check(pages)
    n_files = sum(len(fs) for _, _, fs in os.walk(DIST))
    total = sum(os.path.getsize(os.path.join(dp, f)) for dp, _, fs in os.walk(DIST) for f in fs)
    print(f"\nDONE — {n_files} files, {total/1e6:.1f} MB in frontend/dist "
          "(home at /, guides at /guides/, demo at /demo/, owner portal at /portal/, join page at /join/, "
          "checksums at /downloads/; installers link to the LedgerPOS download folder)")


if __name__ == "__main__":
    main()
