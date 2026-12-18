// Safaricom Daraja "Transaction Status" for typed M-Pesa codes (v1.15, item 2).
//
// A cashier who types an M-Pesa code by hand could type an old or invented
// one and keep the cash. Shops on their own Daraja app can now ask
// Safaricom about the code straight away instead of waiting for the next
// statement import. This module is plain TypeScript (no Deno APIs) so the
// same rules are tested with vitest; mpesa-code-check and daraja-result use it.
//
// Written for LedgerPOS from Safaricom's public Daraja documentation. The
// study pointed at etims-pos (verifyManualTransaction), which has no
// licence, so no code was taken from it.
//
// Wire (Daraja v1):
//   token: GET {base}/oauth/v1/generate?grant_type=client_credentials, Basic key:secret
//   query: POST {base}/mpesa/transactionstatus/v1/query, Bearer token
//          { Initiator, SecurityCredential, CommandID: "TransactionStatusQuery",
//            TransactionID, PartyA, IdentifierType, ResultURL, QueueTimeOutURL,
//            Remarks, Occasion }
//   reply: { OriginatorConversationID, ConversationID, ResponseCode: "0", ResponseDescription }
//   result (POST to ResultURL, later):
//          { Result: { ResultType, ResultCode, ResultDesc, OriginatorConversationID,
//            ConversationID, TransactionID, ResultParameters: { ResultParameter:
//            [{ Key: "ReceiptNo", Value }, { Key: "Amount", Value },
//             { Key: "FinalisedTime", Value: 20261218142233 }, { Key: "TransactionStatus", Value: "Completed" },
//             { Key: "DebitPartyName", Value: "254722000000 - JANE DOE" },
//             { Key: "CreditPartyName", Value: "600000 - SHOP" }, ...] } } }

export type DarajaKeys = {
  consumer_key: string;
  consumer_secret: string;
  shortcode: string;
  identifier_type: number; // 4 short code / paybill, 2 till number
  initiator: string;
  security_credential: string;
  environment: string; // production | sandbox
};

export function darajaBase(environment: string): string {
  return environment === "sandbox" ? "https://sandbox.safaricom.co.ke" : "https://api.safaricom.co.ke";
}

const RECEIPT = /^[A-Z0-9]{10}$/;

export function cleanReceipt(v: unknown): string {
  const s = String(v ?? "").trim().toUpperCase();
  return RECEIPT.test(s) ? s : "";
}

export function statusQueryBody(keys: DarajaKeys, receipt: string, resultURL: string, timeoutURL: string) {
  return {
    Initiator: keys.initiator,
    SecurityCredential: keys.security_credential,
    CommandID: "TransactionStatusQuery",
    TransactionID: receipt,
    PartyA: keys.shortcode,
    IdentifierType: String(keys.identifier_type === 2 ? 2 : 4),
    ResultURL: resultURL,
    QueueTimeOutURL: timeoutURL,
    Remarks: "LedgerPOS code check",
    Occasion: "LedgerPOS",
  };
}

/** What the till gets back for one check. */
export type StatusVerdict = {
  originatorId: string;
  conversationId: string;
  // done: Safaricom found the payment (amount and time follow);
  // not_found: Safaricom says the code is not one of this shop's payments;
  // failed: anything else (bad keys, Safaricom busy) — never flags a sale.
  state: "done" | "not_found" | "failed";
  resultCode: number;
  resultDesc: string;
  receipt: string;
  amountCents: number;
  txnStatus: string;
  finalisedAt: string; // UTC ISO, "" if unknown
  debitParty: string; // phone masked
  creditParty: string;
};

// Result descriptions that mean "no such payment for this shop". Safaricom
// does not document one code for it, so the wording decides; anything that
// does not clearly say so is treated as a failure and flags nothing.
const NOT_FOUND = /(does not exist|not found|no such transaction|invalid transaction ?id|transaction ?id is invalid|unable to locate)/i;

/** "20261218142233" (Kenya time) -> "2026-12-18T11:22:33.000Z". */
export function darajaTime(v: unknown): string {
  const s = String(v ?? "").replace(/\D/g, "");
  if (s.length !== 14) return "";
  const [y, mo, d, h, mi, se] = [s.slice(0, 4), s.slice(4, 6), s.slice(6, 8), s.slice(8, 10), s.slice(10, 12), s.slice(12, 14)].map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return "";
  const t = Date.UTC(y, mo - 1, d, h - 3, mi, se);
  return Number.isFinite(t) ? new Date(t).toISOString() : "";
}

/** Shillings (100, "100", "100.50") -> cents; bad input -> 0. */
export function darajaCents(v: unknown): number {
  const s = String(v ?? "").replace(/,/g, "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return 0;
  return Math.round(Number(s) * 100);
}

/** "254722000123 - JANE DOE" -> "2547*****123 - JANE DOE". */
export function maskParty(v: unknown): string {
  return String(v ?? "")
    .replace(/\d{9,13}/g, (m) => m.slice(0, 4) + "*".repeat(m.length - 7) + m.slice(-3))
    .slice(0, 120);
}

export function parseStatusResult(raw: unknown, timedOut = false): StatusVerdict | null {
  const r = (raw as { Result?: Record<string, unknown> })?.Result;
  if (!r || typeof r !== "object") return null;
  const originatorId = String(r.OriginatorConversationID ?? "").trim();
  if (!originatorId) return null;
  const params: Record<string, unknown> = {};
  const list = (r.ResultParameters as { ResultParameter?: unknown })?.ResultParameter;
  for (const p of Array.isArray(list) ? list : list ? [list] : []) {
    const k = String((p as { Key?: unknown })?.Key ?? "").replace(/\s+/g, "");
    if (k) params[k] = (p as { Value?: unknown }).Value;
  }
  const resultCode = Number(r.ResultCode ?? -1);
  const resultDesc = String(r.ResultDesc ?? "").slice(0, 200);
  const base: StatusVerdict = {
    originatorId,
    conversationId: String(r.ConversationID ?? ""),
    state: "failed",
    resultCode: Number.isFinite(resultCode) ? resultCode : -1,
    resultDesc,
    receipt: cleanReceipt(params.ReceiptNo ?? r.TransactionID),
    amountCents: 0,
    txnStatus: "",
    finalisedAt: "",
    debitParty: "",
    creditParty: "",
  };
  if (timedOut) return { ...base, resultDesc: resultDesc || "Safaricom did not answer in time" };
  if (base.resultCode !== 0) {
    return { ...base, state: NOT_FOUND.test(resultDesc) ? "not_found" : "failed" };
  }
  return {
    ...base,
    state: "done",
    amountCents: darajaCents(params.Amount),
    txnStatus: String(params.TransactionStatus ?? "").slice(0, 40),
    finalisedAt: darajaTime(params.FinalisedTime ?? params.InitiatedTime),
    debitParty: maskParty(params.DebitPartyName),
    creditParty: String(params.CreditPartyName ?? "").slice(0, 120),
  };
}

// Per-shop OAuth tokens, cached for 50 minutes (Daraja issues 60).
const tokens = new Map<string, { token: string; exp: number }>();
export function clearDarajaTokens() {
  tokens.clear();
}

export async function darajaToken(keys: DarajaKeys, fetcher: typeof fetch = fetch): Promise<string> {
  const k = keys.environment + "|" + keys.consumer_key;
  const hit = tokens.get(k);
  if (hit && Date.now() < hit.exp) return hit.token;
  const r = await fetcher(`${darajaBase(keys.environment)}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: "Basic " + btoa(`${keys.consumer_key}:${keys.consumer_secret}`) },
  });
  const j = await r.json().catch(() => null) as { access_token?: unknown } | null;
  const token = String(j?.access_token ?? "");
  if (!r.ok || !token) return "";
  tokens.set(k, { token, exp: Date.now() + 50 * 60 * 1000 });
  return token;
}

/** Ask Safaricom about one code. Returns the ids Safaricom will answer with. */
export async function askStatus(
  keys: DarajaKeys, receipt: string, resultURL: string, timeoutURL: string, fetcher: typeof fetch = fetch,
): Promise<{ ok: true; originatorId: string; conversationId: string } | { ok: false; error: string }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await darajaToken(keys, fetcher);
    if (!token) return { ok: false, error: "Safaricom did not accept the consumer key and secret" };
    const r = await fetcher(`${darajaBase(keys.environment)}/mpesa/transactionstatus/v1/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(statusQueryBody(keys, receipt, resultURL, timeoutURL)),
    });
    if (r.status === 401 && attempt === 0) {
      tokens.delete(keys.environment + "|" + keys.consumer_key);
      continue;
    }
    const j = await r.json().catch(() => null) as Record<string, unknown> | null;
    const originatorId = String(j?.OriginatorConversationID ?? "");
    if (r.ok && String(j?.ResponseCode ?? "") === "0" && originatorId) {
      return { ok: true, originatorId, conversationId: String(j?.ConversationID ?? "") };
    }
    const why = String(j?.errorMessage ?? j?.ResponseDescription ?? `status ${r.status}`).slice(0, 160);
    return { ok: false, error: `Safaricom refused the check: ${why}` };
  }
  return { ok: false, error: "Safaricom refused the check" };
}
