// mpesa-code-check — Edge Function (Deno), v1.15 (item 2).
// A till asks Safaricom about an M-Pesa code a cashier typed by hand, using
// the shop's OWN Daraja app (Transaction Status API). The keys live only in
// store_daraja_keys (service role); a till never sees them.
//
// POST /functions/v1/mpesa-code-check
//   { p_device_id, p_secret_hash, action: "ask", receipt }
//     -> { ok, id }  (the answer arrives later at daraja-result)
//   { p_device_id, p_secret_hash, action: "results", ids: [..] }
//     -> { ok, checks: [{ id, receipt, state, result_code, result_desc,
//          amount_cents, txn_status, finalised_at, debit_party, credit_party }] }
// Errors: 401 device, 409 not_enabled (no keys for this shop), 400 bad input,
// 429 too many checks today, 502 Safaricom refused.
import { askStatus, cleanReceipt, type DarajaKeys } from "../_shared/daraja_status.ts";

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
// https://<ref>.supabase.co/functions/v1/daraja-result?token=<DARAJA_RESULT_TOKEN>
const RESULT_URL = (Deno.env.get("DARAJA_RESULT_URL") ?? "").trim();
const DAILY_LIMIT = 500;

const sbHeaders = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function deviceTeam(deviceId: string, secretHash: string): Promise<string> {
  if (!deviceId || !secretHash || !SB_URL || !SB_KEY) return "";
  const r = await fetch(
    `${SB_URL}/rest/v1/sync_devices?device_id=eq.${encodeURIComponent(deviceId)}` +
      `&secret_hash=eq.${encodeURIComponent(secretHash)}&approved=eq.true&revoked=eq.false&select=team_code`,
    { headers: sbHeaders },
  );
  if (!r.ok) return "";
  const rows = await r.json().catch(() => null);
  return Array.isArray(rows) && rows.length === 1 ? String(rows[0].team_code ?? "") : "";
}

async function keysFor(team: string): Promise<DarajaKeys | null> {
  // v1.18: the shop's keys live in Supabase Vault; this service-only RPC
  // hands them over decrypted.
  const r = await fetch(`${SB_URL}/rest/v1/rpc/daraja_keys_for_team`, {
    method: "POST",
    headers: sbHeaders,
    body: JSON.stringify({ p_team: team }),
  });
  if (!r.ok) return null;
  const k = await r.json().catch(() => null);
  if (!k || typeof k !== "object" || !k.enabled) return null;
  if (!k.consumer_key || !k.consumer_secret || !k.initiator || !k.security_credential || !k.shortcode) return null;
  return k as DarajaKeys;
}

function withKind(url: string, kind: string): string {
  return url + (url.includes("?") ? "&" : "?") + "kind=" + kind;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }
  const team = await deviceTeam(String(b.p_device_id ?? ""), String(b.p_secret_hash ?? ""));
  if (!team) return json({ ok: false, error: "device not recognized" }, 401);

  if (b.action === "results") {
    const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50);
    if (ids.length === 0) return json({ ok: true, checks: [] });
    const r = await fetch(
      `${SB_URL}/rest/v1/daraja_status_checks?team_code=eq.${encodeURIComponent(team)}&id=in.(${ids.join(",")})` +
        `&select=id,receipt,state,result_code,result_desc,amount_cents,txn_status,finalised_at,debit_party,credit_party`,
      { headers: sbHeaders },
    );
    if (!r.ok) return json({ ok: false, error: "storage unavailable" }, 503);
    return json({ ok: true, checks: await r.json() });
  }

  if (b.action !== "ask") return json({ ok: false, error: "unknown action" }, 400);
  const receipt = cleanReceipt(b.receipt);
  if (!receipt) return json({ ok: false, error: "an M-Pesa code is 10 letters and digits" }, 400);
  if (!RESULT_URL) return json({ ok: false, error: "not configured" }, 503);
  const keys = await keysFor(team);
  if (!keys) return json({ ok: false, error: "not_enabled" }, 409);

  // the same code asked again within 10 minutes: hand back the first check
  const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const dup = await fetch(
    `${SB_URL}/rest/v1/daraja_status_checks?team_code=eq.${encodeURIComponent(team)}&receipt=eq.${receipt}` +
      `&created_at=gte.${encodeURIComponent(since)}&state=neq.failed&select=id&order=id.desc&limit=1`,
    { headers: sbHeaders },
  );
  const dupRows = dup.ok ? await dup.json().catch(() => []) : [];
  if (Array.isArray(dupRows) && dupRows[0]) return json({ ok: true, id: Number(dupRows[0].id) });

  const day = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const cnt = await fetch(
    `${SB_URL}/rest/v1/daraja_status_checks?team_code=eq.${encodeURIComponent(team)}&created_at=gte.${encodeURIComponent(day)}&select=id`,
    { method: "HEAD", headers: { ...sbHeaders, Prefer: "count=exact" } },
  );
  const total = Number((cnt.headers.get("content-range") ?? "").split("/")[1] ?? 0);
  if (total >= DAILY_LIMIT) return json({ ok: false, error: "too many code checks today" }, 429);

  const asked = await askStatus(keys, receipt, withKind(RESULT_URL, "result"), withKind(RESULT_URL, "timeout"));
  if (!asked.ok) return json({ ok: false, error: asked.error }, 502);

  const ins = await fetch(`${SB_URL}/rest/v1/daraja_status_checks?select=id`, {
    method: "POST",
    headers: { ...sbHeaders, Prefer: "return=representation" },
    body: JSON.stringify({
      team_code: team,
      receipt,
      originator_conversation_id: asked.originatorId,
      conversation_id: asked.conversationId,
      state: "pending",
    }),
  });
  const row = ins.ok ? await ins.json().catch(() => null) : null;
  const id = Array.isArray(row) && row[0] ? Number(row[0].id) : 0;
  if (!id) return json({ ok: false, error: "storage unavailable" }, 503);
  return json({ ok: true, id });
});
