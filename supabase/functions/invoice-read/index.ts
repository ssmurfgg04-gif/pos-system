// invoice-read — Edge Function (Deno), v1.19.
// A till sends photos of a supplier's invoice; this reads them with a vision
// model and answers the lines for the owner to check. The key for the reading
// service lives here, never on a till. Photos are not stored by LedgerPOS.
//
// POST /functions/v1/invoice-read
//   { p_device_id, p_secret_hash, pages: [{ media_type, data(base64) }] }
//     -> { ok: true, invoice: {...} }  (fields: _shared/invoice_read.ts SCHEMA)
//      | { ok: false, error }  error is a plain sentence for the owner
//        401 till not approved, 400 bad photo, 422 not readable,
//        429 limit reached, 503 not switched on or busy
//
// Secrets:
//   ANTHROPIC_API_KEY      required; without it every call answers 503
//   INVOICE_MODEL          optional, which model reads (docs/INVOICE-PHOTOS.md)
//   INVOICE_SHOP_DAY_PAGES     optional, photos one shop can read a day (40)
//   INVOICE_SERVICE_MONTH_PAGES optional, photos ALL shops can read a month (1500)
// Needs db/deploy-v1190-invoice-scans.sql (the counting that enforces both).
import Anthropic from "npm:@anthropic-ai/sdk@1.25.0";
import { checkPages, DEFAULT_MODEL, readInvoice } from "../_shared/invoice_read.ts";

const SB_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const sb = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
const MAX_BODY = 12 << 20; // 4 photos of 2 MB as base64, plus room

const limit = (name: string, dflt: number) => {
  const raw = (Deno.env.get(name) ?? "").trim();
  const n = Number(raw);
  return raw !== "" && Number.isInteger(n) && n >= 0 ? n : dflt;
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const fail = (error: string, status: number) => json({ ok: false, error }, status);
const BUSY = "Photos can't be read just now. Try again in a few minutes, or type the items in.";

async function rpc(fn: string, args: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  try {
    const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, { method: "POST", headers: sb, body: JSON.stringify(args) });
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}

Deno.serve(async (req) => {
  // Tills ask first: without a key they read the photo themselves, for free.
  if (req.method === "GET") return json({ on: !!(SB_URL && SB_KEY && (Deno.env.get("ANTHROPIC_API_KEY") ?? "").trim()) });
  if (req.method !== "POST") return fail("POST only", 405);
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return fail("Those photos are too big.", 413);
  const b = await req.json().catch(() => null);
  if (!b || typeof b !== "object") return fail("bad request", 400);
  const key = (Deno.env.get("ANTHROPIC_API_KEY") ?? "").trim();
  if (!SB_URL || !SB_KEY || !key) return fail("Reading photos isn't switched on yet. You can type the items in.", 503);
  const checked = checkPages(b.pages);
  if ("error" in checked) return fail(checked.error, 400);

  // One step checks the till, both limits, and books the pages. No booking,
  // no reading: a counting problem can never run up a bill.
  const booked = await rpc("invoice_scan_begin", {
    p_device_id: String(b.p_device_id ?? ""),
    p_secret_hash: String(b.p_secret_hash ?? ""),
    p_pages: checked.pages.length,
    p_shop_day: limit("INVOICE_SHOP_DAY_PAGES", 40),
    p_service_month: limit("INVOICE_SERVICE_MONTH_PAGES", 1500),
  });
  if (!booked) return fail(BUSY, 503);
  if (booked.ok !== true) {
    switch (booked.reason) {
      case "device":
        return fail("This till is not approved for LedgerPOS online. Check Settings → Team, or type the items in.", 401);
      case "shop_day":
        return fail("This shop has read as many photos as it can today. Try again tomorrow, or type the items in.", 429);
      default:
        return fail("Photo reading is resting until next month. You can still type the items in.", 429);
    }
  }

  const client = new Anthropic({ apiKey: key, maxRetries: 0 }); // readInvoice does its own one retry
  const model = (Deno.env.get("INVOICE_MODEL") ?? "").trim() || DEFAULT_MODEL;
  // deno-lint-ignore no-explicit-any
  const res = await readInvoice((p: any, ms) => client.beta.messages.create(p, { timeout: ms }), checked.pages, model);
  await rpc("invoice_scan_end", { p_id: booked.id, p_ok: res.ok, p_input: res.usage.input, p_output: res.usage.output });
  return res.ok ? json({ ok: true, invoice: res.invoice }) : fail(res.error, res.status);
});
