#!/usr/bin/env python3
"""Package LedgerPOS for desktop distribution + build the Netlify site.

Repo-relative and CI-friendly. Run from anywhere:

    python3 scripts/package_desktop.py [version]

Produces, under build/netlify-site/:
  index.html + icons   — the download landing page (drag-drop to Netlify)
  demo/                — in-browser demo build of the full app (/demo/)
  downloads/           — the installer packages, all <10 MB each so the
                         whole folder deploys via Netlify drag-and-drop:
      ledgerpos-setup-windows-x64.exe      — one-click NSIS installer (needs makensis)
      ledgerpos-macos-apple-silicon.zip    — .app bundle (M-series, zopfli zip)
      ledgerpos-macos-intel.zip            — .app bundle (Intel, zopfli zip)
      ledgerpos-linux-x64.tar.xz           — static binary + first-run notes
      checksums.txt                        — SHA-256 of every package

The site zip (download/ledgerpos-netlify-site.zip) INCLUDES downloads/
by default — visitors download straight from Netlify. Set
LEDGERPOS_LIGHT_SITE=1 to exclude installers (binaries then go to
GitHub Releases; the landing page footer links there either way).

Env overrides: LEDGERPOS_DOWNLOAD_DIR (extra copy of site zip +
installers).
"""
import os
import shutil
import subprocess
import sys
import zipfile
from datetime import date

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pkgutil

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.join(ROOT, "scripts")
SITE = os.path.join(ROOT, "build", "netlify-site")
DOWNLOAD = (os.environ.get("LEDGERPOS_DOWNLOAD_DIR")
            or ("/home/z/my-project/download" if os.path.isdir("/home/z/my-project/download")
                else os.path.join(ROOT, "build")))
RELEASES_PAGE = "https://github.com/ssmurfgg04-gif/pos-system/releases"

VERSION = sys.argv[1] if len(sys.argv) > 1 else "1.0.0"

GOENV = dict(os.environ, PATH="/home/z/.local/go-sdk/bin:" + os.environ["PATH"])
if not os.path.isdir("/home/z/.local/go-sdk/bin"):
    GOENV = dict(os.environ)


def run(cmd, cwd=ROOT, env=None, check=True):
    print(f"  $ {' '.join(cmd) if isinstance(cmd, list) else cmd}")
    return subprocess.run(
        cmd if isinstance(cmd, list) else cmd,
        cwd=cwd, shell=isinstance(cmd, str),
        check=check, env=env or os.environ,
        capture_output=True, text=True,
    )


def find_go_winres():
    """Locate go-winres (Windows icon/manifest/version compiler) or install it."""
    cands = [os.path.expanduser("~/go/bin/go-winres"),
             os.path.expanduser("~/go/bin/go-winres.exe"),
             "/tmp/gobin/go-winres"]
    _gp = subprocess.run(["go", "env", "GOPATH"], capture_output=True,
                         text=True, env=GOENV).stdout.strip()
    if _gp:
        cands.append(os.path.join(_gp, "bin", "go-winres.exe" if os.name == "nt" else "go-winres"))
    for cand in cands:
        if os.path.isfile(cand):
            return cand
    found = shutil.which("go-winres")
    if found:
        return found
    gobin = os.path.join(ROOT, "build", "gobin")
    os.makedirs(gobin, exist_ok=True)
    print("  go-winres not found — installing github.com/tc-hib/go-winres@v0.3.3")
    run(["go", "install", "github.com/tc-hib/go-winres@v0.3.3"],
        env=dict(GOENV, GOBIN=gobin))
    _name = "go-winres.exe" if os.name == "nt" else "go-winres"
    return os.path.join(gobin, _name)


def cloud_ldflags():
    """v1.18: official builds get the LedgerPOS online service stamped in.
    The source holds no address or key; without these two variables the
    build works offline only, which is right for anyone building it
    themselves (they point it at their own Supabase, see README)."""
    url = os.environ.get("LEDGERPOS_RELEASE_CLOUD_URL", "").strip()
    key = os.environ.get("LEDGERPOS_RELEASE_CLOUD_ANON_KEY", "").strip()
    if not url or not key:
        if os.environ.get("LEDGERPOS_REQUIRE_RELEASE_CLOUD") == "1":
            raise SystemExit("release build without LEDGERPOS_RELEASE_CLOUD_URL / _ANON_KEY")
        print("note: no release cloud set, this build has no online service (offline only)")
        return ""
    if any(c.isspace() or c in "'\"" for c in url + key):
        raise SystemExit("release cloud settings contain spaces or quotes")
    return (f"-X posapp/internal/cloudmeta.stampedURL={url} "
            f"-X posapp/internal/cloudmeta.stampedKey={key}")


def go_build(goos, goarch, out, extra_ldflags=""):
    ld = f"-s -w -X main.version={VERSION}"
    cl = cloud_ldflags()
    if cl:
        ld += " " + cl
    if extra_ldflags:
        ld += " " + extra_ldflags
    env = dict(GOENV, GOOS=goos, GOARCH=goarch, CGO_ENABLED="0")
    run(["go", "build", "-trimpath", "-ldflags", ld, "-o", out, "."], env=env)
    if cl:
        # v1.18: prove the online service really went into this build.
        url = os.environ["LEDGERPOS_RELEASE_CLOUD_URL"].strip().encode()
        with open(out, "rb") as f:
            if url not in f.read():
                raise SystemExit(f"{out}: the release cloud address is missing from the build")


def zip_dir(src_dir, arc_root, dest):
    """zopfli-deflated zip preserving unix permissions (mac .app exec bit)."""
    if os.path.exists(dest):
        os.remove(dest)
    entries = []
    for base, _dirs, files in os.walk(arc_root):
        for f in files:
            full = os.path.join(base, f)
            rel = os.path.relpath(full, arc_root)
            mode = os.stat(full).st_mode & 0o7777
            if rel.endswith("MacOS/ledgerpos"):
                mode = 0o755
            entries.append((os.path.join(os.path.basename(arc_root), rel), full,
                            0o100000 | (mode & 0o777)))
    size = pkgutil.write_zip_zopfli(dest, entries)
    print(f"    → {os.path.basename(dest)}  {size/1e6:.1f} MB")


def human_mb(p):
    return f"{os.path.getsize(p)/1e6:.0f}"


ASSETS = ("ledgerpos-setup-windows-x64.exe",
          "ledgerpos-macos-apple-silicon.zip",
          "ledgerpos-macos-intel.zip",
          "ledgerpos-linux-x64.tar.xz")


def main():
    print(f"[1/7] icons + windows resources")
    run([sys.executable, os.path.join(SCRIPTS, "make_icon.py")], cwd=ROOT)
    winres = find_go_winres()
    run([winres, "simply", "--icon", "build/app.ico",
         "--manifest", "gui", "--out", "rsrc", "--arch", "amd64",
         "--product-name", "LedgerPOS", "--file-description", "LedgerPOS - Point of Sale",
         "--original-filename", "LedgerPOS.exe",
         "--product-version", VERSION, "--file-version", VERSION,
         "--copyright", "Copyright 2026 LedgerPOS. PolyForm Shield License 1.0.0"])

    print(f"[2/7] frontend build (probe mode, embedded into all binaries)")
    run(["npm", "run", "build"], cwd=f"{ROOT}/frontend", env=dict(GOENV))

    print(f"[3/7] cross-compile 4 targets (CGO_ENABLED=0)")
    go_build("windows", "amd64", "build/out/LedgerPOS.exe", "-H=windowsgui")
    go_build("darwin", "arm64", "build/out/ledgerpos-arm")
    go_build("darwin", "amd64", "build/out/ledgerpos-intel")
    go_build("linux", "amd64", "build/out/ledgerpos-linux")

    dl = os.path.join(SITE, "downloads")
    os.makedirs(dl, exist_ok=True)

    print(f"[4/7] assemble installers")
    # ---- Windows: one-click NSIS installer (no zip to extract) ----
    win_exe = os.path.join(ROOT, "build", "out", "LedgerPOS.exe")
    installer = os.path.join(dl, "ledgerpos-setup-windows-x64.exe")
    rc = run([sys.executable, os.path.join(SCRIPTS, "build_installer.py"),
              VERSION, win_exe, dl], check=False).returncode
    if rc != 0:
        # No NSIS on this box? The Windows exe is a self-installing portable:
        # on first run from anywhere it copies itself into
        # %LOCALAPPDATA%\Programs\LedgerPOS, creates Desktop + Start Menu
        # shortcuts, registers the uninstall entry, and relaunches — the
        # same "double-click and sell" experience as the NSIS package.
        print("  NSIS unavailable — shipping the portable self-installing exe")
        shutil.copy2(win_exe, os.path.join(dl, "ledgerpos-setup-windows-x64.exe"))
    _ = installer  # produced by build_installer.py as ledgerpos-setup-windows-x64-<ver>.exe
    # Normalize to the stable download name the landing page links.
    for f in os.listdir(dl):
        if f.startswith("ledgerpos-setup-windows-x64-") and f.endswith(".exe"):
            os.replace(os.path.join(dl, f), os.path.join(dl, "ledgerpos-setup-windows-x64.exe"))

    # ---- macOS: .app bundles ----
    def mac_app(binary, stage_name):
        stage = os.path.join(ROOT, "build", stage_name)
        shutil.rmtree(stage, ignore_errors=True)
        app = os.path.join(stage, "LedgerPOS.app", "Contents")
        os.makedirs(os.path.join(app, "MacOS"))
        os.makedirs(os.path.join(app, "Resources"))
        exe = os.path.join(app, "MacOS", "ledgerpos")
        shutil.copy2(binary, exe)
        os.chmod(exe, 0o755)
        shutil.copy2("build/app.icns", os.path.join(app, "Resources", "app.icns"))
        with open(os.path.join(app, "PkgInfo"), "w") as f:
            f.write("APPL????")
        with open(os.path.join(app, "Info.plist"), "w") as f:
            f.write(f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key><string>LedgerPOS</string>
    <key>CFBundleDisplayName</key><string>LedgerPOS</string>
    <key>CFBundleIdentifier</key><string>app.ledgerpos.desktop</string>
    <key>CFBundleVersion</key><string>{VERSION}</string>
    <key>CFBundleShortVersionString</key><string>{VERSION}</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleExecutable</key><string>ledgerpos</string>
    <key>CFBundleIconFile</key><string>app.icns</string>
    <key>LSUIElement</key><true/>
    <key>LSMinimumSystemVersion</key><string>12.0</string>
    <key>NSHighResolutionCapable</key><true/>
    <key>CFBundleDevelopmentRegion</key><string>en</string>
</dict>
</plist>
""")
        return stage

    arm_stage = mac_app("build/out/ledgerpos-arm", "stage-mac-arm")
    zip_dir(arm_stage, arm_stage, os.path.join(dl, "ledgerpos-macos-apple-silicon.zip"))
    intel_stage = mac_app("build/out/ledgerpos-intel", "stage-mac-intel")
    zip_dir(intel_stage, intel_stage, os.path.join(dl, "ledgerpos-macos-intel.zip"))

    # ---- Linux: tar.xz (smallest, and every distro handles it) ----
    lin_stage = os.path.join(ROOT, "build", "stage-linux")
    shutil.rmtree(lin_stage, ignore_errors=True)
    os.makedirs(lin_stage)
    shutil.copy2("build/out/ledgerpos-linux", os.path.join(lin_stage, "ledgerpos"))
    os.chmod(os.path.join(lin_stage, "ledgerpos"), 0o755)
    with open(os.path.join(lin_stage, "README.txt"), "w") as f:
        f.write(
            "LedgerPOS " + VERSION + "\n\n"
            "  tar xf ledgerpos-linux-x64.tar.xz\n"
            "  ./ledgerpos\n\n"
            "The app opens in its own window. First login: admin / admin123.\n"
            "Data lives in ~/.local/share/LedgerPOS.\n"
        )
    tar_dest = os.path.join(dl, "ledgerpos-linux-x64.tar.xz")
    if os.path.exists(tar_dest):
        os.remove(tar_dest)
    with open(tar_dest, "wb") as fh:
        tar = subprocess.Popen(["tar", "-cf", "-", "-C", lin_stage,
                                "ledgerpos", "README.txt"],
                               stdout=subprocess.PIPE)
        xz = subprocess.Popen(["xz", "-9e", "-T2"], stdin=tar.stdout, stdout=fh)
        tar.stdout.close()
        rc = xz.wait()
        if rc != 0 or tar.wait() != 0:
            raise SystemExit(f"tar/xz failed rc={rc}")
    print(f"    → ledgerpos-linux-x64.tar.xz  {os.path.getsize(tar_dest)/1e6:.1f} MB")

    # size guard: every installer must stay under Netlify drag-and-drop guidance
    for a in ASSETS:
        pkgutil.assert_netlify_safe(os.path.join(dl, a))
    with open(os.path.join(dl, "checksums.txt"), "w") as f:
        f.write(f"LedgerPOS {VERSION} — SHA-256 of the download packages\n\n")
        for name in ASSETS:
            f.write(f"{pkgutil.sha256_of(os.path.join(dl, name))}  {name}\n")

    print(f"[5/7] demo build for /demo/ (in-browser backend, base=/demo/)")
    demo_out = os.path.join(SITE, "demo")
    run(["npx", "vite", "build", "--base=/demo/", "--outDir", demo_out,
         "--emptyOutDir"], cwd=f"{ROOT}/frontend",
        env=dict(GOENV, VITE_DEMO_MODE="true"))
    # Netlify only honours _redirects at the publish root; drop the copy
    # the frontend template injected into the demo dist.
    for junk in (os.path.join(demo_out, "_redirects"),):
        if os.path.exists(junk):
            os.remove(junk)

    print(f"[6/7] landing page")
    for icon in ("icon-64.png", "icon-128.png", "icon-256.png", "icon-512.png"):
        shutil.copy2(f"build/{icon}", os.path.join(SITE, icon))
    tpl = open(os.path.join(SCRIPTS, "assets", "download-page.html")).read()
    tpl = (tpl
           .replace("{{VERSION}}", VERSION)
           .replace("{{RELEASE_BASE}}", f"{RELEASES_PAGE}/download/v{VERSION}")
           .replace("{{BUILD_DATE}}", date.today().strftime("%b %Y"))
           .replace("{{RELEASES_PAGE}}", RELEASES_PAGE)
            .replace("{{WIN_SIZE_MB}}", human_mb(os.path.join(dl, "ledgerpos-setup-windows-x64.exe")))
           .replace("{{MAC_ARM_SIZE_MB}}", human_mb(os.path.join(dl, "ledgerpos-macos-apple-silicon.zip")))
           .replace("{{MAC_INTEL_SIZE_MB}}", human_mb(os.path.join(dl, "ledgerpos-macos-intel.zip")))
           .replace("{{LINUX_SIZE_MB}}", human_mb(tar_dest)))
    if "{{" in tpl:
        raise SystemExit("unsubstituted template variable left")
    with open(os.path.join(SITE, "index.html"), "w") as f:
        f.write(tpl)
    with open(os.path.join(SITE, "_redirects"), "w") as f:
        f.write("# SPA fallback for the in-browser demo app only\n"
                "/demo/*  /demo/index.html  200\n")

    print(f"[7/7] site zip for drag-and-drop deploy")
    light = os.environ.get("LEDGERPOS_LIGHT_SITE") == "1"
    os.makedirs(DOWNLOAD, exist_ok=True)
    site_zip = os.path.join(DOWNLOAD, "ledgerpos-netlify-site.zip")
    if os.path.exists(site_zip):
        os.remove(site_zip)
    skipped = 0
    with zipfile.ZipFile(site_zip, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for base, dirs, files in os.walk(SITE):
            dirs.sort()
            for f in sorted(files):
                full = os.path.join(base, f)
                rel = os.path.relpath(full, SITE)
                if light and rel.startswith("downloads" + os.sep):
                    skipped += 1
                    continue
                # installers are already compressed — store, don't deflate twice
                if rel.startswith("downloads" + os.sep) and rel.endswith((".zip", ".xz", ".exe")):
                    zi = zipfile.ZipInfo(rel, date_time=(2026, 1, 1, 0, 0, 0))
                    with open(full, "rb") as fh:
                        z.writestr(zi, fh.read(), compress_type=zipfile.ZIP_STORED)
                else:
                    z.write(full, rel)
    print(f"    → {site_zip}  {os.path.getsize(site_zip)/1e6:.1f} MB"
          + (f"  ({skipped} installer files skipped — host them on GitHub Releases)"
             if skipped else ""))
    # Standalone copies of the installers for direct upload to a release.
    for a in ASSETS:
        shutil.copy2(os.path.join(dl, a), os.path.join(DOWNLOAD, a))
        print(f"    → {os.path.join(DOWNLOAD, a)}  {os.path.getsize(os.path.join(dl, a))/1e6:.1f} MB")

    print(f"\nDONE — upload {SITE}/downloads/* to a GitHub release, then drag-drop")
    print(f"the site zip onto Netlify. Installers also copied to {DOWNLOAD}.")


if __name__ == "__main__":
    main()
