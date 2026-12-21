// till-files (v1.18): hands an approved till short-lived addresses for the
// two file stores, so tills never hold the Supabase service key.
//
//   product-images (public)  <team>/<sha256>.<ext>   photos, 2 MB max
//   till-backups   (private) <team>/<device>/<name>   encrypted backups, 45 MB max
//
// Every call carries the till's own device id and secret hash (the same pair
// sync_* uses). A till only ever reaches its own shop's folder; backups of
// other tills in the same shop can be listed and downloaded (to restore a
// shop onto a new computer) but only pruned by the till that made them.
// Backups are encrypted on the till before upload; the key never leaves it.

const SB_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const IMAGES = "product-images";
const BACKUPS = "till-backups";
const MAX_IMAGE = 2 << 20;
const MAX_BACKUP = 45 << 20;
const MAX_SHOP_BACKUP_BYTES = 400 << 20; // free plan has 1 GB of file space in total
const MAX_FILES_PER_TILL = 40;
const IMAGE_TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

const sb = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const fail = (error: string, status = 400) => json({ ok: false, error }, status);

const segOK = (s: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(s) && !s.includes("..");

async function deviceTeam(deviceId: string, secretHash: string): Promise<string> {
  if (!deviceId || !secretHash) return "";
  const r = await fetch(
    `${SB_URL}/rest/v1/sync_devices?device_id=eq.${encodeURIComponent(deviceId)}` +
      `&secret_hash=eq.${encodeURIComponent(secretHash)}&approved=eq.true&revoked=eq.false&select=team_code`,
    { headers: sb },
  );
  if (!r.ok) return "";
  const rows = await r.json().catch(() => []);
  return Array.isArray(rows) && rows.length === 1 ? String(rows[0].team_code ?? "") : "";
}

function objPath(...parts: string[]): string {
  return parts.map(encodeURIComponent).join("/");
}

// Signed upload address (valid 2 hours, Supabase's fixed lifetime).
async function signUpload(bucket: string, path: string): Promise<string> {
  const r = await fetch(`${SB_URL}/storage/v1/object/upload/sign/${bucket}/${path}`, {
    method: "POST",
    headers: { ...sb, "x-upsert": "true", "Content-Type": "application/json" },
    body: "{}",
  });
  if (!r.ok) return "";
  const j = await r.json().catch(() => null);
  const u = String(j?.url ?? "");
  return u ? `${SB_URL}/storage/v1${u.startsWith("/") ? "" : "/"}${u}` : "";
}

type Obj = { name: string; created_at: string; metadata?: { size?: number } | null; id?: string | null };

async function list(bucket: string, prefix: string): Promise<Obj[]> {
  const out: Obj[] = [];
  for (let offset = 0; offset < 5000; offset += 1000) {
    const r = await fetch(`${SB_URL}/storage/v1/object/list/${bucket}`, {
      method: "POST",
      headers: { ...sb, "Content-Type": "application/json" },
      body: JSON.stringify({ prefix, limit: 1000, offset, sortBy: { column: "created_at", order: "desc" } }),
    });
    if (!r.ok) throw new Error(`list ${r.status}`);
    const page = await r.json().catch(() => []);
    if (!Array.isArray(page)) break;
    out.push(...page);
    if (page.length < 1000) break;
  }
  return out;
}

const isFile = (o: Obj) => !!o.id; // folders come back with id null

async function imageUpload(team: string, b: any): Promise<Response> {
  const sha = String(b.sha256 ?? "").toLowerCase();
  const type = String(b.content_type ?? "").toLowerCase();
  const size = Number(b.size ?? 0);
  if (!/^[0-9a-f]{64}$/.test(sha)) return fail("bad photo fingerprint");
  const ext = IMAGE_TYPES[type];
  if (!ext) return fail("photos must be JPEG, PNG or WebP");
  if (!(size > 0 && size <= MAX_IMAGE)) return fail("photo is too big to save online (over 2 MB)");
  const path = objPath(team, `${sha}.${ext}`);
  const publicURL = `${SB_URL}/storage/v1/object/public/${IMAGES}/${path}`;
  const head = await fetch(publicURL, { method: "HEAD" });
  if (head.ok) return json({ ok: true, exists: true, public_url: publicURL });
  const up = await signUpload(IMAGES, path);
  if (!up) return fail("LedgerPOS online could not get ready for the photo, try again", 503);
  return json({ ok: true, exists: false, upload_url: up, public_url: publicURL });
}

async function backupUpload(team: string, device: string, b: any): Promise<Response> {
  const name = String(b.name ?? "");
  const size = Number(b.size ?? 0);
  if (!segOK(name)) return fail("bad backup name");
  if (!(size > 0 && size <= MAX_BACKUP)) return fail("the backup is too big to save online (over 45 MB)");
  const shop = await list(BACKUPS, `${team}/`).catch(() => null);
  if (shop === null) return fail("LedgerPOS online could not check the backup space, try again", 503);
  let used = 0;
  let mine: Obj[] = [];
  for (const folder of shop.filter((o) => !isFile(o))) {
    const files = (await list(BACKUPS, `${team}/${folder.name}/`).catch(() => [])).filter(isFile);
    for (const f of files) used += Number(f.metadata?.size ?? 0);
    if (folder.name === device) mine = files;
  }
  // Make room by removing this till's own oldest backups, always keeping
  // its 3 newest. Other tills' backups are never touched here.
  mine.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  const drop: string[] = [];
  while (mine.length > 3 && (used + size > MAX_SHOP_BACKUP_BYTES || mine.length >= MAX_FILES_PER_TILL)) {
    const f = mine.pop()!;
    used -= Number(f.metadata?.size ?? 0);
    drop.push(`${team}/${device}/${f.name}`);
  }
  if (drop.length > 0) {
    const r = await fetch(`${SB_URL}/storage/v1/object/${BACKUPS}`, {
      method: "DELETE",
      headers: { ...sb, "Content-Type": "application/json" },
      body: JSON.stringify({ prefixes: drop }),
    });
    if (!r.ok) return fail("could not make room for the backup, try again", 503);
  }
  if (used + size > MAX_SHOP_BACKUP_BYTES) {
    return fail("this shop's online backup space is full", 409);
  }
  const path = objPath(team, device, name);
  const up = await signUpload(BACKUPS, path);
  if (!up) return fail("LedgerPOS online could not get ready for the backup, try again", 503);
  return json({ ok: true, upload_url: up, path: `${team}/${device}/${name}` });
}

async function backupList(team: string): Promise<Response> {
  const shop = await list(BACKUPS, `${team}/`).catch(() => null);
  if (shop === null) return fail("could not list online backups, try again", 503);
  const files: Array<{ device: string; name: string; size: number; created_at: string }> = [];
  for (const folder of shop.filter((o) => !isFile(o))) {
    for (const f of (await list(BACKUPS, `${team}/${folder.name}/`).catch(() => [])).filter(isFile)) {
      files.push({ device: folder.name, name: f.name, size: Number(f.metadata?.size ?? 0), created_at: f.created_at });
    }
  }
  files.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  return json({ ok: true, files: files.slice(0, 200) });
}

async function backupDownload(team: string, b: any): Promise<Response> {
  const dev = String(b.device ?? "");
  const name = String(b.name ?? "");
  if (!segOK(dev) || !segOK(name)) return fail("bad backup name");
  const r = await fetch(`${SB_URL}/storage/v1/object/sign/${BACKUPS}/${objPath(team, dev, name)}`, {
    method: "POST",
    headers: { ...sb, "Content-Type": "application/json" },
    body: JSON.stringify({ expiresIn: 600 }),
  });
  if (r.status === 400 || r.status === 404) return fail("that backup is not online any more", 404);
  if (!r.ok) return fail("could not get the backup ready to download, try again", 503);
  const j = await r.json().catch(() => null);
  const u = String(j?.signedURL ?? j?.signedUrl ?? "");
  if (!u) return fail("could not get the backup ready to download, try again", 503);
  return json({ ok: true, url: `${SB_URL}/storage/v1${u.startsWith("/") ? "" : "/"}${u}` });
}

async function backupPrune(team: string, device: string, b: any): Promise<Response> {
  const keep = Math.min(30, Math.max(1, Math.floor(Number(b.keep ?? 7))));
  const files = (await list(BACKUPS, `${team}/${device}/`).catch(() => null));
  if (files === null) return fail("could not tidy online backups, try again", 503);
  const old = files.filter(isFile).sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).slice(keep);
  if (old.length === 0) return json({ ok: true, deleted: 0 });
  const r = await fetch(`${SB_URL}/storage/v1/object/${BACKUPS}`, {
    method: "DELETE",
    headers: { ...sb, "Content-Type": "application/json" },
    body: JSON.stringify({ prefixes: old.map((f) => `${team}/${device}/${f.name}`) }),
  });
  if (!r.ok) return fail("could not tidy online backups, try again", 503);
  return json({ ok: true, deleted: old.length });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return fail("POST only", 405);
  if (!SB_URL || !SB_KEY) return fail("not configured", 503);
  const b = await req.json().catch(() => null);
  if (!b || typeof b !== "object") return fail("bad request");
  const device = String(b.p_device_id ?? "");
  const team = await deviceTeam(device, String(b.p_secret_hash ?? ""));
  if (!team) return fail("this till is not approved for LedgerPOS online", 403);
  if (!segOK(team) || !segOK(device)) return fail("this till's name can't be used for files", 400);
  try {
    switch (String(b.action ?? "")) {
      case "image_upload":
        return await imageUpload(team, b);
      case "backup_upload":
        return await backupUpload(team, device, b);
      case "backup_list":
        return await backupList(team);
      case "backup_download":
        return await backupDownload(team, b);
      case "backup_prune":
        return await backupPrune(team, device, b);
      default:
        return fail("unknown action");
    }
  } catch (e) {
    console.error("till-files", String(e).slice(0, 200));
    return fail("LedgerPOS online had a problem with files, try again", 503);
  }
});
