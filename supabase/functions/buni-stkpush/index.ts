// buni-stkpush — Edge Function (Deno).
// KCB Buni M-Pesa Express STK push WITHOUT the consumer key/secret ever
// touching a till. The Go backend calls this with its device identity;
// this function performs the KCB OAuth (client_credentials) and the push,
// and stores the push mapping (checkout id -> team) so buni-callback can
// route the result back to the right team of tills.
//
// Buni wire contract (production-verified Oct 2026):
//   token: POST {BUNI_TOKEN_URL:-https://api.buni.kcbgroup.com/token}
//          form grant_type=client_credentials, Basic key:secret (3600s)
//   push:  POST {BUNI_STK_URL:-https://api.buni.kcbgroup.com/mm/api/request/1.0.0/stkpush}
//          headers: operation=STKPush, routeCode={BUNI_ROUTE_CODE:-207},
//          messageId (unique), Authorization Bearer
//          body: phoneNumber, amount (INTEGER STRING), invoiceNumber
//          ("TILL-REF", <=12 chars), sharedShortCode=true,
//          orgShortCode/orgPassKey "" (shared till), callbackUrl,
//          transactionDescription (<=13 chars)
//   response: {"response":{MerchantRequestID, ResponseCode, CustomerMessage,
//          CheckoutRequestID,...},"header":{statusCode,statusDescription}}
//
// POST /functions/v1/buni-stkpush
//   { p_device_id, p_secret_hash, phone, amount (cents), invoice_ref,
//     order_number, client_uuid? }
//   -> { ok, merchant_request_id, checkout_request_id, customer_message }
//      | { ok:false, error }  (401 device, 503 no keys, 400 bad input, 502 kcb,
//                              409 stk_not_available)
//
// Per-store routing (v1.9, db/deploy-v190-multitenant.sql): every push asks
// stk_route_for_team() where THIS store's money goes.
//   shared → the platform's KCB till (BUNI_TILL). Founding business only;
//            the request is byte-for-byte the pre-v1.9 one.
//   own    → the shop's own short code (sharedShortCode=false), only once
//            the platform has verified it live (own_verified). The prompt
//            carries the shop's name.
//   manual / anything else → 409 stk_not_available: the till falls back to
//            "pay to our till number + enter the code", so another business's
//            money can never land on the platform's till.
//   tuma   → v1.15: the shop's own Tuma account (tuma.co.ke), once the
//            platform has verified it live (own_verified). Tuma also takes
//            Airtel Money and bank paybills on its side. The result comes
//            back through tuma-callback into the same event table, so the
//            till claims it exactly like a Buni result.
// A failed lookup fails CLOSED (503): no route, no push.
import { tumaStkPush } from "../_shared/tuma.ts";

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const TOKEN_URL = (Deno.env.get("BUNI_TOKEN_URL") ?? "https://api.buni.kcbgroup.com/token").trim();
const STK_URL = (Deno.env.get("BUNI_STK_URL") ?? "https://api.buni.kcbgroup.com/mm/api/request/1.0.0/stkpush").trim();
const ROUTE_CODE = (Deno.env.get("BUNI_ROUTE_CODE") ?? "207").trim();
const CALLBACK_URL = (Deno.env.get("BUNI_CALLBACK_URL") ?? "").trim();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function deviceOK(deviceId: string, secretHash: string): Promise<string> {
  // returns the device's team_code on success, "" on failure
  if (!deviceId || !secretHash || !SB_URL || !SB_KEY) return "";
  const url =
    `${SB_URL}/rest/v1/sync_devices?device_id=eq.${encodeURIComponent(deviceId)}` +
    `&secret_hash=eq.${encodeURIComponent(secretHash)}&approved=eq.true&revoked=eq.false` +
    `&select=team_code`;
  const r = await fetch(url, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` },
  });
  if (!r.ok) return "";
  const rows = await r.json();
  if (!Array.isArray(rows) || rows.length !== 1) return "";
  return String(rows[0].team_code ?? "");
}

type StkRoute = {
  stk_mode: string;
  own_verified: boolean;
  org_shortcode: string;
  org_passkey: string;
  display_name: string;
  is_platform: boolean;
  tuma_email?: string;
  tuma_api_key?: string;
};

// Saves the push record (checkout id -> shop) that routes the payment
// result back. Retried: once the customer has the prompt on their phone, a
// failed save must not make the till ask them to pay a second time.
async function saveMapping(row: Record<string, unknown>): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const ins = await fetch(`${SB_URL}/rest/v1/buni_pushes`, {
        method: "POST",
        headers: {
          apikey: SB_KEY,
          Authorization: `Bearer ${SB_KEY}`,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal",
        },
        body: JSON.stringify(row),
      });
      if (ins.ok) return true;
    } catch {
      // network hiccup inside the platform: try again
    }
    await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
  }
  return false;
}

async function routeFor(team: string): Promise<StkRoute | null> {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/stk_route_for_team`, {
    method: "POST",
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ p_team: team }),
  });
  if (!r.ok) return null;
  const j = await r.json().catch(() => null);
  if (!j || typeof j !== "object" || !("stk_mode" in j)) return null;
  return j as StkRoute;
}

// <=13 chars, letters/digits/spaces: what the customer's prompt shows.
function promptName(name: string): string {
  return name.replace(/[^A-Za-z0-9 ]/g, "").replace(/\s+/g, " ").trim().slice(0, 13) || "LedgerPOS";
}

// Buni OAuth (client_credentials), cached until ~120s before expiry.
let tok = "";
let tokExp = 0;
async function buniToken(): Promise<string> {
  if (tok && Date.now() < tokExp) return tok;
  const key = (Deno.env.get("BUNI_CONSUMER_KEY") ?? "").trim();
  const secret = (Deno.env.get("BUNI_CONSUMER_SECRET") ?? "").trim();
  if (!key || !secret) return "";
  const r = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + btoa(`${key}:${secret}`),
    },
    body: "grant_type=client_credentials",
  });
  const j = await r.json().catch(() => null);
  const t = String(j?.access_token ?? "");
  if (!r.ok || !t) return "";
  const secs = Number(j?.expires_in ?? 3600);
  tok = t;
  tokExp = Date.now() + Math.max(300, secs - 120) * 1000;
  return tok;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }
  const team = await deviceOK(String(b.p_device_id ?? ""), String(b.p_secret_hash ?? ""));
  if (!team) return json({ ok: false, error: "device not recognized" }, 401);

  const route = await routeFor(team);
  if (!route) return json({ ok: false, error: "payment route unavailable, try again" }, 503);
  if (route.stk_mode === "tuma") {
    // The shop's own Tuma account; only after the platform verified it.
    if (route.own_verified !== true || !route.tuma_email || !route.tuma_api_key) {
      return json({
        ok: false,
        error: "stk_not_available",
        message: "Tuma prompts are waiting for verification. Ask the customer to pay your till number and enter the M-Pesa code.",
      }, 409);
    }
    const callbackUrl = (Deno.env.get("TUMA_CALLBACK_URL") ?? "").trim();
    const cents = Number(b.amount ?? 0);
    const res = await tumaStkPush(fetch as any, {
      base: (Deno.env.get("TUMA_API_BASE") ?? "").trim(),
      email: route.tuma_email,
      apiKey: route.tuma_api_key,
      phone: String(b.phone ?? ""),
      cents,
      callbackUrl,
      description: route.display_name ?? "",
    });
    if (!res.ok) {
      const bad = res.error.startsWith("invalid phone") || res.error.startsWith("amount must");
      return json({ ok: false, error: res.error }, bad ? 400 : callbackUrl ? 502 : 503);
    }
    const saved = await saveMapping({
      checkout_request_id: res.checkoutRequestId,
      reference: String(b.client_uuid ?? "").slice(0, 64),
      order_number: String(b.order_number ?? "").slice(0, 40),
      team_code: team,
      device_id: String(b.p_device_id ?? ""),
      amount_cents: Math.round(cents),
      provider: "tuma",
    });
    // The prompt is already on the customer's phone: report it as sent even
    // if the record could not be saved, so the till waits instead of asking
    // the customer to pay again. The result is matched by its checkout id.
    if (!saved) console.error(`tuma push ${res.checkoutRequestId}: mapping not saved`);
    return json({
      ok: true,
      mapping_saved: saved,
      merchant_request_id: res.merchantRequestId,
      checkout_request_id: res.checkoutRequestId,
      customer_message: res.customerMessage,
      invoice_number: "",
    });
  }

  const shared = route.stk_mode === "shared" && route.is_platform === true;
  const own = route.stk_mode === "own" && route.own_verified === true &&
    /^[0-9]{5,10}$/.test(route.org_shortcode ?? "");
  if (!shared && !own) {
    return json({
      ok: false,
      error: "stk_not_available",
      message: "M-Pesa prompts are not set up for this shop yet. Ask the customer to pay your till number and enter the M-Pesa code.",
    }, 409);
  }

  const key = (Deno.env.get("BUNI_CONSUMER_KEY") ?? "").trim();
  const secret = (Deno.env.get("BUNI_CONSUMER_SECRET") ?? "").trim();
  // the short code that receives the money: the platform till (shared) or
  // the shop's own (own)
  const till = shared ? (Deno.env.get("BUNI_TILL") ?? "").trim() : route.org_shortcode.trim();
  if (!key || !secret || !till || !CALLBACK_URL) {
    return json({ ok: false, error: "buni keys not configured" }, 503);
  }

  const phone = String(b.phone ?? "").trim();
  if (!/^254[17]\d{8}$/.test(phone)) {
    return json({ ok: false, error: "invalid phone (expected 2547XXXXXXXX/2541XXXXXXXX)" }, 400);
  }
  const cents = Number(b.amount ?? 0);
  if (!Number.isFinite(cents) || cents <= 0 || cents % 100 !== 0) {
    return json({ ok: false, error: "amount must be a positive whole-shilling value in cents" }, 400);
  }
  const amount = String(Math.round(cents / 100));
  // invoiceNumber: "TILL-REF", hard 12-char production limit; the ref is
  // display-only (the checkout id is the matching key), so truncate freely.
  let ref = String(b.invoice_ref ?? "POS").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4) || "POS";
  if (till.length + 1 + ref.length > 12) ref = ref.slice(0, Math.max(1, 12 - till.length - 1));
  const invoiceNumber = `${till}-${ref}`;
  const orderNumber = String(b.order_number ?? "").slice(0, 40);
  const clientUUID = String(b.client_uuid ?? "").slice(0, 64);

  const token = await buniToken();
  if (!token) return json({ ok: false, error: "buni token unavailable (check consumer keys)" }, 503);

  const pushRes = await fetch(STK_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      operation: "STKPush",
      routeCode: ROUTE_CODE,
      messageId: `${till}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
    },
    body: JSON.stringify({
      phoneNumber: phone,
      amount,
      invoiceNumber,
      sharedShortCode: shared,
      orgShortCode: shared ? "" : till,
      orgPassKey: shared ? "" : (route.org_passkey ?? ""),
      callbackUrl: CALLBACK_URL,
      transactionDescription: shared ? "LedgerPOS" : promptName(route.display_name ?? ""),
    }),
  });
  const pj = await pushRes.json().catch(() => null);
  if (!pushRes.ok || !pj?.response || String(pj.response?.ResponseCode ?? "") !== "0") {
    const desc = String(pj?.header?.statusDescription ?? pj?.fault?.description ?? `kcb ${pushRes.status}`);
    return json({ ok: false, error: desc }, 502);
  }
  const checkoutID = String(pj.response.CheckoutRequestID ?? "");
  if (!checkoutID) {
    return json({ ok: false, error: "kcb returned no checkout id" }, 502);
  }
  // Push mapping: the callback route back to the pushing team.
  const saved = await saveMapping({
    checkout_request_id: checkoutID,
    reference: clientUUID,
    order_number: orderNumber,
    team_code: team,
    device_id: String(b.p_device_id ?? ""),
    amount_cents: Math.round(cents),
    // provider defaults to 'buni' in the table, so this push still works
    // on a project that has not run the v1.15 Tuma SQL yet
  });
  if (!saved) {
    // v1.18: the prompt is already on the customer's phone. Answering
    // "failed" here made the cashier push again and the customer could pay
    // twice. Report it as sent; the result is stored by checkout id and can
    // be matched when the record is saved on a later push or by hand.
    console.error(`buni push ${checkoutID}: mapping not saved after retries`);
  }
  return json({
    ok: true,
    mapping_saved: saved,
    merchant_request_id: String(pj.response.MerchantRequestID ?? ""),
    checkout_request_id: checkoutID,
    customer_message: String(pj.response.CustomerMessage ?? "").slice(0, 120),
    invoice_number: invoiceNumber,
  });
});
