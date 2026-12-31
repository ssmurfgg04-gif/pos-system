// release-files: gives a release workflow short-lived addresses to put the
// installers in the public "downloads" folder (db/deploy-v1190-downloads.sql).
//
// The caller proves itself with GitHub's own identity token for the run
// (_shared/github_oidc.ts); no key is stored anywhere. A file that is already
// there can't be replaced, so a published installer never changes.
// Deploy with verify_jwt off: the token above is the check.

import { refusal, verify } from "../_shared/github_oidc.ts";

const SB_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const sb = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` };

const BUCKET = "downloads";
const VERSION = /^\d+\.\d+\.\d+$/;
const NAMES = new Set([
  "ledgerpos-setup-windows-x64.exe",
  "ledgerpos-macos-apple-silicon.zip",
  "ledgerpos-macos-intel.zip",
  "ledgerpos-linux-x64.tar.xz",
]);
// About 60 MB a version; the free plan has 1 GB of file space in total.
const KEEP_VERSIONS = 3;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const fail = (error: string, status = 400) => json({ ok: false, error }, status);
const post = { ...sb, "Content-Type": "application/json" };

async function names(prefix: string): Promise<string[]> {
  const r = await fetch(`${SB_URL}/storage/v1/object/list/${BUCKET}`, {
    method: "POST",
    headers: post,
    body: JSON.stringify({ prefix, limit: 1000 }),
  });
  if (!r.ok) throw new Error(`list ${r.status}`);
  return (await r.json()).map((o: { name: string }) => o.name);
}

async function prepare(version: string, wanted: string[]): Promise<Response> {
  const have = new Set(await names(`v${version}/`));
  const files = [];
  for (const name of wanted) {
    const path = `v${version}/${name}`;
    const public_url = `${SB_URL}/storage/v1/object/public/${BUCKET}/${path}`;
    if (have.has(name)) {
      files.push({ name, exists: true, public_url });
      continue;
    }
    const r = await fetch(`${SB_URL}/storage/v1/object/upload/sign/${BUCKET}/${path}`, { method: "POST", headers: post, body: "{}" });
    const u = r.ok ? String((await r.json().catch(() => null))?.url ?? "") : "";
    if (!u) return fail(`no upload address for ${name}`, 503);
    files.push({ name, exists: false, public_url, upload_url: `${SB_URL}/storage/v1${u.startsWith("/") ? "" : "/"}${u}` });
  }
  return json({ ok: true, files });
}

const newestFirst = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.slice(1).split(".").map(Number));
  return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
};

// Removes old versions. The one tills are being offered always stays.
async function tidy(): Promise<Response> {
  const r = await fetch(`${SB_URL}/rest/v1/app_config?key=eq.update_manifest_tag&select=value`, { headers: sb });
  if (!r.ok) return fail("could not read which version tills are offered", 503);
  const offered = String((await r.json())[0]?.value ?? "");
  const versions = (await names("")).filter((n) => VERSION.test(n.slice(1))).sort(newestFirst);
  const old = versions.slice(KEEP_VERSIONS).filter((v) => v !== offered);
  for (const v of old) {
    const prefixes = (await names(`${v}/`)).map((n) => `${v}/${n}`);
    if (!prefixes.length) continue;
    const d = await fetch(`${SB_URL}/storage/v1/object/${BUCKET}`, { method: "DELETE", headers: post, body: JSON.stringify({ prefixes }) });
    if (!d.ok) return fail(`could not remove ${v}`, 503);
  }
  return json({ ok: true, removed: old, kept: versions.filter((v) => !old.includes(v)) });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return fail("POST only", 405);
  if (!SB_URL || !SB_KEY) return fail("not configured", 503);
  const claims = await verify((req.headers.get("Authorization") ?? "").replace(/^Bearer /, ""));
  if (!claims) return fail("not a GitHub release run", 401);
  const why = refusal(claims);
  if (why) return fail(`this run may not publish installers: ${why}`, 403);
  const b = await req.json().catch(() => null);
  try {
    if (b?.action === "tidy") return await tidy();
    if (b?.action !== "prepare") return fail("unknown action");
    const version = String(b.version ?? "");
    if (!VERSION.test(version)) return fail("bad version");
    if (!Array.isArray(b.files) || !b.files.length || !b.files.every((n: unknown) => typeof n === "string" && NAMES.has(n))) {
      return fail("bad file name");
    }
    return await prepare(version, [...new Set<string>(b.files)]);
  } catch (e) {
    console.error("release-files", e);
    return fail("the file store did not answer, try again", 503);
  }
});
