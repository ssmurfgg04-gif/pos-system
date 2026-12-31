// cloud-backup — Edge Function (Deno), v1.19.
// Makes the nightly locked copy of the shop data, and brings one back.
// db/deploy-v1190-cloud-backup.sql starts it and explains the whole trip.
//
// POST /functions/v1/cloud-backup  { job }   (deploy with --no-verify-jwt)
//   The job number is the permission: random, written by the database just
//   before the call, good once and for 15 minutes. Any other call gets 403 and
//   learns nothing. The answer never holds shop data or a key.
//
// Needs no secrets of its own: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are
// given to every function by Supabase.
import { lock, unlock } from "../_shared/backup_lock.ts";

const SB_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const sb = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` };
const BUCKET = `${SB_URL}/storage/v1/object`;
const FOLDER = "cloud-backups";
const KEEP = 30; // nights

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function rpc(name: string, body: BodyInit): Promise<Response> {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { ...sb, "Content-Type": "application/json" },
    body,
  });
  if (!r.ok) throw new Error(`${name} answered ${r.status}: ${(await r.text()).slice(0, 150)}`);
  return r;
}

async function storage(what: string, path: string, init: RequestInit): Promise<Response> {
  const r = await fetch(`${BUCKET}/${path}`, { ...init, headers: { ...sb, ...(init.headers ?? {}) } });
  if (!r.ok) throw new Error(`${what} answered ${r.status}: ${(await r.text()).slice(0, 150)}`);
  return r;
}

async function dropOld(): Promise<void> {
  const r = await storage("listing the folder", `list/${FOLDER}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prefix: "", limit: 1000, sortBy: { column: "name", order: "desc" } }),
  });
  const names = ((await r.json()) as Array<{ name: string }>)
    .map((f) => f.name)
    .filter((n) => /^ledgerpos-\d{8}T\d{6}Z\.lpb$/.test(n))
    .sort()
    .reverse();
  const old = names.slice(KEEP);
  if (old.length === 0) return;
  await storage("removing old copies", FOLDER, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prefixes: old }),
  });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false }, 405);
  if (!SB_URL || !SB_KEY) return json({ ok: false }, 503);
  const job = String((await req.json().catch(() => null))?.job ?? "");
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(job)) return json({ ok: false }, 403);
  try {
    const claim = await (await rpc("cloud_backup_claim", JSON.stringify({ p_job: job }))).json();
    if (!claim?.ok) return json({ ok: false }, 403);
    const path = `${FOLDER}/${claim.file}`;

    if (claim.action === "save") {
      const data = new Uint8Array(
        await (await rpc("cloud_backup_data", JSON.stringify({ p_job: job }))).arrayBuffer(),
      );
      await storage("saving the copy", path, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: await lock(data, claim.key, SB_KEY),
      });
    }

    // Read the stored file back and open it, then let the database check it.
    const file = new Uint8Array(await (await storage("reading the copy", path, { method: "GET" })).arrayBuffer());
    const back = await unlock(file, { vaultHex: claim.key, service: SB_KEY });
    const done = await (await rpc(
      "cloud_backup_done",
      new Blob([`{"p_job":"${job}","p_file_bytes":${file.length},"p_doc":`, back, "}"]),
    )).json();
    if (done?.ok && claim.action === "save") {
      await dropOld().catch((e) => console.error("cloud-backup: old copies", String(e).slice(0, 200)));
    }
    return json({ ok: done?.ok === true, tables: done?.tables, rows: done?.rows, bytes: file.length });
  } catch (e) {
    const note = String(e instanceof Error ? e.message : e).slice(0, 300);
    console.error("cloud-backup", note);
    await rpc("cloud_backup_fail", JSON.stringify({ p_job: job, p_note: note })).catch(() => {});
    return json({ ok: false }, 500);
  }
});
