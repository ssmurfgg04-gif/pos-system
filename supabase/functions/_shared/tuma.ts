// Tuma (tuma.co.ke) payments aggregator: the wire shapes LedgerPOS uses.
//
// Call shapes follow Tuma-Solutions/mpesa-pos (MIT, app/Libraries/Tuma_lib.php,
// see THIRD-PARTY-NOTICES.md). Nothing here trusts the callback on its own:
// tuma-callback is token-gated, stores the result as a Daraja-shaped event,
// and the till completes a sale only through its stored-amount guard.
//
//   token: POST {TUMA_API_BASE:-https://api.tuma.co.ke}/auth/token
//          { email, api_key } -> { success: true, data: { token } }
//   push:  POST /payment/stk-push  Authorization: Bearer <token>
//          { amount, phone (2547XXXXXXXX), callback_url, description }
//          -> { success: true, message, data: { merchant_request_id,
//               checkout_request_id, customer_message } }
//   callback (flat JSON): { result_code, status: "completed" | ...,
//          merchant_request_id, checkout_request_id, mpesa_receipt_number,
//          amount, timestamp, result_desc, failure_reason }
//
// Pure functions only (no Deno globals) so the till's test suite can run them.

export const TUMA_DEFAULT_BASE = "https://api.tuma.co.ke";

/** 07XXXXXXXX / 7XXXXXXXX / +2547XXXXXXXX / 2547XXXXXXXX -> 2547XXXXXXXX, or "". */
export function tumaPhone(raw: string): string {
  const d = String(raw ?? "").replace(/[^0-9]/g, "");
  let out = "";
  if (d.length === 9 && /^[17]/.test(d)) out = "254" + d;
  else if (d.length === 10 && /^0[17]/.test(d)) out = "254" + d.slice(1);
  else if (d.length === 12 && d.startsWith("254")) out = d;
  return /^254[17]\d{8}$/.test(out) ? out : "";
}

/** Cents -> whole shillings for Tuma, or 0 when the amount is not whole. */
export function tumaAmount(cents: number): number {
  if (!Number.isFinite(cents) || cents <= 0 || cents % 100 !== 0) return 0;
  return Math.round(cents / 100);
}

/** The prompt description: letters, digits and spaces, short. */
export function tumaDescription(name: string): string {
  return String(name ?? "").replace(/[^A-Za-z0-9 ]/g, "").replace(/\s+/g, " ").trim().slice(0, 40) || "LedgerPOS";
}

export type TumaPushResult =
  | { ok: true; merchantRequestId: string; checkoutRequestId: string; customerMessage: string }
  | { ok: false; error: string };

/** Reads the stk-push answer. Only an initiation with a checkout id counts. */
export function parseTumaPush(status: number, body: unknown): TumaPushResult {
  const b = (body ?? {}) as Record<string, any>;
  if ((status === 200 || status === 201) && b.success === true && b.data && typeof b.data === "object") {
    const checkout = String(b.data.checkout_request_id ?? "");
    if (!checkout) return { ok: false, error: "tuma returned no checkout id" };
    return {
      ok: true,
      merchantRequestId: String(b.data.merchant_request_id ?? ""),
      checkoutRequestId: checkout,
      customerMessage: String(b.data.customer_message ?? b.message ?? "").slice(0, 120),
    };
  }
  const why = String(b.failure_reason ?? b.result_desc ?? b.message ?? `tuma ${status}`);
  return { ok: false, error: why.slice(0, 200) };
}

export type TumaEvent = {
  checkoutRequestId: string;
  resultCode: number;
  /** The Daraja stkCallback envelope the till already parses. */
  envelope: { Body: { stkCallback: Record<string, unknown> } };
};

/**
 * Turns Tuma's flat callback into the Daraja envelope the till parses
 * (mpesa.ParseCallback). Success needs result_code 0 AND status
 * "completed"; anything else is a failure (never a success by default).
 */
export function tumaToDaraja(payload: unknown): TumaEvent | null {
  const p = (payload ?? {}) as Record<string, any>;
  const checkout = String(p.checkout_request_id ?? "").trim();
  if (!checkout || checkout.length > 100) return null;
  const rc = Number(p.result_code);
  const success = rc === 0 && p.status === "completed";
  const resultCode = success ? 0 : (Number.isInteger(rc) && rc !== 0 ? rc : 1);
  const desc = String(
    success ? (p.result_desc ?? "The service request is processed successfully.") : (p.failure_reason ?? p.result_desc ?? "Payment failed"),
  ).slice(0, 200);
  const cb: Record<string, unknown> = {
    MerchantRequestID: String(p.merchant_request_id ?? ""),
    CheckoutRequestID: checkout,
    ResultCode: resultCode,
    ResultDesc: desc,
  };
  if (success) {
    const items: { Name: string; Value: unknown }[] = [];
    const amount = Number(p.amount);
    if (Number.isFinite(amount)) items.push({ Name: "Amount", Value: amount });
    const receipt = String(p.mpesa_receipt_number ?? "").trim().toUpperCase();
    if (receipt) items.push({ Name: "MpesaReceiptNumber", Value: receipt });
    const phone = tumaPhone(String(p.phone ?? ""));
    if (phone) items.push({ Name: "PhoneNumber", Value: Number(phone) });
    cb.CallbackMetadata = { Item: items };
  }
  return { checkoutRequestId: checkout, resultCode, envelope: { Body: { stkCallback: cb } } };
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

// Per-account bearer tokens, reused for 10 minutes (Tuma does not publish
// an expiry; a refused token is dropped and fetched again once).
const tokens = new Map<string, { token: string; until: number }>();

export function clearTumaTokens() {
  tokens.clear();
}

async function tumaToken(f: FetchLike, base: string, email: string, apiKey: string, fresh: boolean): Promise<string> {
  const k = email + "\u0000" + apiKey;
  const hit = tokens.get(k);
  if (!fresh && hit && Date.now() < hit.until) return hit.token;
  const r = await f(`${base}/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ email, api_key: apiKey }),
  });
  const j = (await r.json().catch(() => null)) as Record<string, any> | null;
  const t = String(j?.data?.token ?? "");
  if (r.status !== 200 || j?.success !== true || !t) {
    tokens.delete(k);
    return "";
  }
  tokens.set(k, { token: t, until: Date.now() + 10 * 60 * 1000 });
  return t;
}

/** Sends one STK prompt through Tuma for this shop's own Tuma account. */
export async function tumaStkPush(
  f: FetchLike,
  opts: { base?: string; email: string; apiKey: string; phone: string; cents: number; callbackUrl: string; description: string },
): Promise<TumaPushResult> {
  const base = (opts.base || TUMA_DEFAULT_BASE).replace(/\/+$/, "");
  const phone = tumaPhone(opts.phone);
  if (!phone) return { ok: false, error: "invalid phone (expected 2547XXXXXXXX/2541XXXXXXXX)" };
  const amount = tumaAmount(opts.cents);
  if (!amount) return { ok: false, error: "amount must be a positive whole-shilling value in cents" };
  if (!opts.email || !opts.apiKey) return { ok: false, error: "tuma account not configured for this shop" };
  if (!opts.callbackUrl) return { ok: false, error: "tuma callback not configured" };
  for (const fresh of [false, true]) {
    const token = await tumaToken(f, base, opts.email, opts.apiKey, fresh);
    if (!token) return { ok: false, error: "tuma sign-in failed (check the shop's Tuma email and API key)" };
    const r = await f(`${base}/payment/stk-push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ amount, phone, callback_url: opts.callbackUrl, description: tumaDescription(opts.description) }),
    });
    if (r.status === 401 && !fresh) continue; // token expired: sign in again once
    return parseTumaPush(r.status, await r.json().catch(() => null));
  }
  return { ok: false, error: "tuma sign-in failed" };
}
