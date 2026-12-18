// tuma-callback — Edge Function (Deno). PUBLIC endpoint (v1.15).
// Tuma posts the STK result here (callback_url sent on every Tuma push).
// Tuma sends NO signature, so, exactly like buni-callback:
//   1. a secret token in the callback URL (TUMA_CALLBACK_TOKEN, constant-time
//      compared; the URL lives only in Edge Function secrets);
//   2. the checkout id must belong to a Tuma push this project made
//      (buni_pushes.provider = 'tuma'); anything else is stored unclaimable;
//   3. the payload can NEVER complete a sale by itself: it is stored as a
//      Daraja-shaped event, the till claims it through the device-gated
//      buni_claim_events RPC and runs it through the stored-amount guard.
// Answers 200 once stored (so Tuma stops retrying), 401 on a bad token,
// 503 when storage is down (Tuma retries).
import { tumaToDaraja } from "../_shared/tuma.ts";

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
  const want = (Deno.env.get("TUMA_CALLBACK_TOKEN") ?? "").trim();
  if (!want || !SB_URL || !SB_KEY) return json({ ok: false, error: "not configured" }, 503);
  const got = (new URL(req.url).searchParams.get("token") ?? "").trim();
  if (!got || !safeEqual(got, want)) return json({ ok: false, error: "invalid token" }, 401);

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }
  const ev = tumaToDaraja(raw);
  if (!ev) return json({ ok: false, error: "missing checkout_request_id" }, 400);

  let reference = "";
  let teamCode = "";
  const q = `${SB_URL}/rest/v1/buni_pushes?checkout_request_id=eq.${encodeURIComponent(ev.checkoutRequestId)}` +
    `&provider=eq.tuma&select=reference,team_code&limit=1`;
  const pr = await fetch(q, { headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` } });
  if (pr.ok) {
    const rows = await pr.json();
    if (Array.isArray(rows) && rows[0]) {
      reference = String(rows[0].reference ?? "");
      teamCode = String(rows[0].team_code ?? "");
    }
  }

  const ins = await fetch(`${SB_URL}/rest/v1/buni_callback_events`, {
    method: "POST",
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify({
      event_type: "tuma.stk.result",
      checkout_request_id: ev.checkoutRequestId,
      reference,
      team_code: teamCode,
      result_code: ev.resultCode,
      payload: ev.envelope,
    }),
  });
  if (!ins.ok) return json({ ok: false, error: "storage unavailable" }, 503);
  return json({ success: true, message: "Callback processed" });
});
