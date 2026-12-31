#!/usr/bin/env python3
"""The LedgerPOS website: home, get started, guides and share pages.

Used by scripts/netlify_build.py, scripts/build_site.py and
scripts/package_desktop.py, so all three produce the same site. Pages live
in scripts/assets/site/pages/*.html: a JSON header in the first comment,
then the page body. layout.html wraps every page.

The site's own address goes into canonical links, the sitemap and the share
message. It comes from, in order:

    LEDGERPOS_SITE_URL   set by hand
    URL                  set by Netlify to the site's main address, so a
                         custom domain is picked up on the next deploy
    DEFAULT_URL          the address the app's join links use

LEDGERPOS_CONTACT_EMAIL, when set, shows a contact line in the footer.

House rules for the text, checked on every build: no prices for LedgerPOS,
no "free", no referral rewards, no em dashes, no scripts inside a page
(netlify.toml's security header refuses them).
"""
import html
import json
import os
import re
import shutil

import host_installers

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "scripts", "assets", "site")
DEFAULT_URL = "https://creativeconceptspos.netlify.app"

INSTALLER_SIZES = {
    "WIN_SIZE_MB": "ledgerpos-setup-windows-x64.exe",
    "MAC_ARM_SIZE_MB": "ledgerpos-macos-apple-silicon.zip",
    "MAC_INTEL_SIZE_MB": "ledgerpos-macos-intel.zip",
    "LINUX_SIZE_MB": "ledgerpos-linux-x64.tar.xz",
}

NEXT = ('<div class="next"><h2>See LedgerPOS for yourself</h2>'
        '<p>It is a till for shops in Kenya: sales, M-Pesa, stock and debts in one place, with or without internet.</p>'
        '<div class="acts"><a class="btn blue" href="{{ROOT}}demo/{{I}}">Try the demo</a>'
        '<a class="btn line" href="{{HOME}}#download">Download</a></div></div>')

# Words that must not reach a visitor while pricing is undecided.
BANNED = re.compile(r"\bfree\b|\bfreemium\b|subscription|per month|discount code|\breward|referral|commission|—", re.I)


class SiteError(SystemExit):
    def __init__(self, msg):
        super().__init__(f"BUILD FAILED: {msg}")


def installers_url(version: str) -> str:
    """Folder the download buttons point at. LedgerPOS's own storage, because
    the code is private and its GitHub releases need a sign-in."""
    return host_installers.public_base(version)


def site_url() -> str:
    raw = os.environ.get("LEDGERPOS_SITE_URL") or os.environ.get("URL") or DEFAULT_URL
    raw = raw.strip().rstrip("/")
    if not re.fullmatch(r"https?://[A-Za-z0-9.-]+(:\d+)?", raw):
        raise SiteError(f"site address looks wrong: {raw!r}")
    return raw


def load_pages() -> list:
    pages = []
    folder = os.path.join(SRC, "pages")
    for name in sorted(os.listdir(folder)):
        with open(os.path.join(folder, name), encoding="utf-8") as f:
            text = f.read()
        m = re.match(r"<!--(\{.*?\})-->\n", text, re.S)
        if not m:
            raise SiteError(f"{name}: no JSON header")
        page = json.loads(m.group(1))
        page["body"] = text[m.end():]
        page["file"] = name
        pages.append(page)
    return pages


def check(page: dict) -> None:
    seen = " ".join([page["title"], page["description"], re.sub(r"<[^>]+>", " ", page["body"])])
    hit = BANNED.search(seen)
    if hit:
        raise SiteError(f"{page['file']}: the word {hit.group(0)!r} is not allowed on the site")
    if re.search(r"<script|\son\w+=", page["body"], re.I):
        raise SiteError(f"{page['file']}: scripts belong in static/site.js")
    if len(page["title"]) > 65:
        raise SiteError(f"{page['file']}: title is {len(page['title'])} letters, keep it to 65")
    if not page.get("noindex") and not 70 <= len(page["description"]) <= 160:
        raise SiteError(f"{page['file']}: description is {len(page['description'])} letters, keep it 70 to 160")
    if page["body"].count("<h1") != 1:
        raise SiteError(f"{page['file']}: needs exactly one h1")


def keep_mpesa_whole(body: str) -> str:
    """Stops "M-Pesa" breaking over two lines. Only
    touches words between tags, never attributes or the message box."""
    parts = re.split(r"(<textarea.*?</textarea>|<[^>]+>)", body, flags=re.S)
    return "".join(p if p.startswith("<") else re.sub(r"M-P(?:esa|ESA)", r'<span class="nb">\g<0></span>', p) for p in parts)


def json_ld(page: dict, base: str, canonical: str, version: str) -> str:
    org = {"@type": "Organization", "name": "LedgerPOS", "url": base + "/", "logo": base + "/icon-512.png"}
    graph = []
    if page["path"] == "":
        graph.append(org)
        graph.append({"@type": "WebSite", "name": "LedgerPOS", "url": base + "/", "inLanguage": "en-KE"})
        graph.append({
            "@type": "SoftwareApplication", "name": "LedgerPOS", "url": base + "/",
            "applicationCategory": "BusinessApplication", "operatingSystem": "Windows 10, Windows 11, macOS 12, Linux",
            "softwareVersion": version, "description": page["description"],
            "image": base + "/assets/img/share-card.png", "areaServed": {"@type": "Country", "name": "Kenya"},
        })
    else:
        if page.get("type") == "article":
            art = {"@type": "Article", "headline": page["title"].split(" | ")[0], "description": page["description"],
                   "mainEntityOfPage": canonical, "inLanguage": "en-KE", "author": org, "publisher": org,
                   "image": base + "/assets/img/share-card.png"}
            if page.get("checked"):
                art["datePublished"] = page.get("published", page["checked"])
                art["dateModified"] = page["checked"]
            graph.append(art)
        trail = [("Home", base + "/")]
        if page.get("guide"):
            trail.append(("Guides", base + "/guides/"))
        trail.append((page.get("crumb", page["title"]), canonical))
        graph.append({"@type": "BreadcrumbList", "itemListElement": [
            {"@type": "ListItem", "position": i + 1, "name": n, "item": u} for i, (n, u) in enumerate(trail)]})
    # "</" can't close the script tag early.
    return json.dumps({"@context": "https://schema.org", "@graph": graph}, ensure_ascii=False).replace("</", "<\\/")


def render_site(dist: str, version: str, sizes_mb: dict, pretty: bool = True) -> list:
    """Writes every page, assets/, sitemap.xml and robots.txt into dist.

    sizes_mb: installer file name -> size in MB. pretty=False writes links
    with index.html on the end, for hosts that don't serve a folder's index
    (the preview). Returns the paths of the pages written.
    """
    base = site_url()
    with open(os.path.join(SRC, "layout.html"), encoding="utf-8") as f:
        layout = f.read()
    contact = os.environ.get("LEDGERPOS_CONTACT_EMAIL", "").strip()
    if contact and not re.fullmatch(r"[^@\s<>\"']+@[^@\s<>\"']+\.[a-z]+", contact, re.I):
        raise SiteError("LEDGERPOS_CONTACT_EMAIL doesn't look like an email address")

    written, listed = [], []
    for page in load_pages():
        check(page)
        path = page["path"]
        is_file = path.endswith(".html")
        depth = 0 if is_file or not path else path.count("/") + 1
        root = "/" if is_file else "../" * depth  # a 404 is served at any address
        index = "" if pretty else "index.html"
        canonical = f"{base}/{path}/" if path and not is_file else f"{base}/{path}"
        crumb = ('<p class="crumb"><a href="{{ROOT}}guides/{{I}}">Guides</a></p>' if page.get("guide") else "")
        body = page["body"].replace("{{CRUMB}}", crumb).replace("{{NEXT}}", NEXT)
        out = layout.replace("{{BODY}}", keep_mpesa_whole(body))
        values = {
            "TITLE": html.escape(page["title"]),
            "DESCRIPTION": html.escape(page["description"]),
            "CANONICAL": canonical,
            "OG_TYPE": page["type"],
            "JSON_LD": json_ld(page, base, canonical, version),
            "SITE_URL": base,
            "HOME": (root + index) or "./",
            "ROOT": root,
            "I": index,
            "VERSION": version,
            "RELEASE_BASE": installers_url(version),
            "CONTACT": f'<p><a href="mailto:{contact}">{contact}</a></p>' if contact else "",
            **{k: f"{sizes_mb[f]:.1f}" for k, f in INSTALLER_SIZES.items()},
        }
        for key, val in values.items():
            out = out.replace("{{" + key + "}}", str(val))
        if page.get("noindex"):
            out = re.sub(r'<link rel="canonical"[^>]*>', '<meta name="robots" content="noindex">', out)
        left = re.search(r"\{\{[A-Z_]+\}\}", out)
        if left:
            raise SiteError(f"{page['file']}: {left.group(0)} was not filled in")
        target = os.path.join(dist, path) if is_file else os.path.join(dist, path, "index.html")
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "w", encoding="utf-8") as f:
            f.write(out)
        written.append(os.path.relpath(target, dist).replace(os.sep, "/"))
        if not page.get("noindex"):
            listed.append((canonical, page.get("checked")))

    shutil.copytree(os.path.join(SRC, "static"), os.path.join(dist, "assets"), dirs_exist_ok=True)

    # The licence and the notices for parts written by others come with the
    # site, since the repository can't be opened by visitors.
    for src, name in (("LICENSE", "licence.txt"), ("THIRD-PARTY-NOTICES.md", "third-party.txt")):
        shutil.copyfile(os.path.join(ROOT, src), os.path.join(dist, name))

    with open(os.path.join(dist, "sitemap.xml"), "w", encoding="utf-8") as f:
        f.write('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n')
        for url, day in sorted(listed):
            f.write(f"  <url><loc>{html.escape(url)}</loc>{f'<lastmod>{day}</lastmod>' if day else ''}</url>\n")
        f.write("</urlset>\n")
    with open(os.path.join(dist, "robots.txt"), "w", encoding="utf-8") as f:
        # /join/ and /portal/ carry noindex themselves; blocking them here
        # would hide that tag from search engines.
        f.write(f"User-agent: *\nAllow: /\n\nSitemap: {base}/sitemap.xml\n")
    print(f"site: {len(written)} pages for {base}")
    return written


def move_inline_script(page_html: str, folder: str, name: str) -> str:
    """Writes a standalone page's one inline script to folder/name and links
    it. netlify.toml's security header only runs scripts from files, so an
    inline one never ran on the live site."""
    parts = re.findall(r"<script>\n(.*?)</script>", page_html, re.S)
    if len(parts) != 1:
        raise SiteError(f"{name}: expected one inline script, found {len(parts)}")
    with open(os.path.join(folder, name), "w", encoding="utf-8") as f:
        f.write(parts[0])
    return page_html.replace(f"<script>\n{parts[0]}</script>", f'<script src="{name}"></script>')


def check_links(dist: str, pages: list, skip: tuple = ()) -> int:
    """Every relative link, image and #anchor on the site must lead somewhere."""
    count = 0
    for page in pages:
        with open(os.path.join(dist, page), encoding="utf-8") as f:
            text = f.read()
        refs = re.findall(r'(?:href|src)="([^"]+)"', text)
        for group in re.findall(r'srcset="([^"]+)"', text):
            refs += [part.split()[0] for part in group.split(",")]
        for ref in refs:
            if re.match(r"[a-z]+:|//", ref):
                continue
            path, _, anchor = ref.partition("#")
            if path.startswith("/"):
                target = os.path.join(dist, path.lstrip("/"))
            elif path:
                target = os.path.normpath(os.path.join(dist, os.path.dirname(page), path))
            else:
                target = os.path.join(dist, page)
            if os.path.isdir(target):
                target = os.path.join(target, "index.html")
            if os.path.relpath(target, dist).replace(os.sep, "/").startswith(skip or ("\0",)):
                continue
            if not os.path.isfile(target):
                raise SiteError(f"{page} links to a missing file: {ref}")
            if anchor and target.endswith(".html"):
                with open(target, encoding="utf-8") as f:
                    if f'id="{anchor}"' not in f.read():
                        raise SiteError(f"{page} links to a missing place: {ref}")
            count += 1
    return count


def main() -> None:
    """python3 scripts/site_pages.py [folder]: render the pages on their own,
    without the demo, and check them. CI runs this on every pull request."""
    import sys
    import tempfile
    with open(os.path.join(ROOT, "downloads", "manifest.json")) as f:
        manifest = json.load(f)
    sizes = {a["name"]: a["size"] / 1e6 for a in manifest["assets"]}
    with tempfile.TemporaryDirectory() as tmp:
        out = sys.argv[1] if len(sys.argv) > 1 else tmp
        pages = render_site(out, manifest["version"], sizes)
        n = check_links(out, pages, skip=("demo", "portal", "join", "downloads", "icon-"))
        print(f"{n} links checked")


if __name__ == "__main__":
    main()
