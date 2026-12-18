// daraja-result — Edge Function (Deno). PUBLIC endpoint (v1.15, item 2).
// Safaricom posts Transaction Status answers here (ResultURL and
// QueueTimeOutURL sent by mpesa-code-check). Safaricom sends no signature, so:
//   1. a secret token in the URL (DARAJA_RESULT_TOKEN, constant-time compared;
//      the URL lives only in Edge Function secrets);
//   2. the answer must match a pending check this project asked
//      (originator_conversation_id), and is applied once;
//   3. the answer never completes a sale: the till only compares it with
//      the code the cashier typed, the same way it reads a statement line.
// Answers 200 once handled (so Safaricom stops retrying), 401 on a bad token.
import { parseStatusResult } from "../_shared/daraja_status.ts";

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
  const want = (Deno.env.get("DARAJA_RESULT_TOKEN") ?? "").trim();
  if (!want || !SB_URL || !SB_KEY) return json({ ok: false, error: "not configured" }, 503);
  const url = new URL(req.url);
  const got = (url.searchParams.get("token") ?? "").trim();
  if (!got || !safeEqual(got, want)) return json({ ok: false, error: "invalid token" }, 401);

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }
  const v = parseStatusResult(raw, url.searchParams.get("kind") === "timeout");
  if (!v) return json({ ResultCode: 0, ResultDesc: "Ignored" });

  const upd = await fetch(
    `${SB_URL}/rest/v1/daraja_status_checks?originator_conversation_id=eq.${encodeURIComponent(v.originatorId)}&state=eq.pending`,
    {
      method: "PATCH",
      headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({
        state: v.state,
        result_code: v.resultCode,
        result_desc: v.resultDesc,
        amount_cents: v.amountCents,
        txn_status: v.txnStatus,
        finalised_at: v.finalisedAt,
        debit_party: v.debitParty,
        credit_party: v.creditParty,
        answered_at: new Date().toISOString(),
      }),
    },
  );
  if (!upd.ok) return json({ ResultCode: 1, ResultDesc: "storage unavailable" }, 503);
  return json({ ResultCode: 0, ResultDesc: "Accepted" });
});
