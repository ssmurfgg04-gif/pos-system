// payload.ts — builds the KRA eTIMS OSCU /saveTrnsSalesOsdc request from a
// LedgerPOS sale. Pure (no Deno / network): unit-tested from the frontend
// suite (frontend/__tests__/etimsPayload.test.ts).
//
// Money is handled in integer CENTS end to end and only turned into
// 2-decimal numbers at the very end, so every header total is the exact
// sum of the rounded lines (KRA rejects cent-level mismatches).
//
// Amounts are VAT-INCLUSIVE, as eTIMS expects: per line
//   splyAmt  = qty x prc
//   taxblAmt = splyAmt - dcAmt            (still includes the VAT)
//   taxAmt   = taxblAmt x rate / (100 + rate), half-up to the cent
//   totAmt   = taxblAmt

export type TaxType = 'A' | 'B' | 'C' | 'D' | 'E'
export const TAX_RATES: Record<TaxType, number> = { A: 0, B: 16, C: 0, D: 0, E: 8 }

export interface SaleLine {
  itemCd: string
  itemClsCd: string
  name: string
  barcode?: string
  qtyUnitCd: string
  pkgUnitCd?: string
  /** quantity in thousandths of a unit (LedgerPOS milli-units) */
  qtyMilli: number
  /** what the customer pays for this line, VAT included, before any
   *  order-level discount */
  lineTotalCents: number
  taxTy: TaxType
  /** v1.11: this line's share of the discount (when the till already
   *  spread it); when ANY line sets it, no order-level spreading happens */
  discountCents?: number
  /** v1.11: the line's VAT as the till computed and printed it; used when
   *  it is within a cent of the exact formula, so KRA and the receipt agree */
  taxCents?: number
}

export interface SaleInput {
  kind: 'S' | 'R'
  invcNo: number
  orgInvcNo?: number
  tin: string
  bhfId: string
  traderInvoiceNo: string
  /** yyyyMMddHHmmss in Kenya time */
  confirmedAt: string
  customerPin?: string
  customerName?: string
  customerPhone?: string
  /** LedgerPOS payment method: cash | mpesa | account | credit | ... */
  payment: string
  /** order-level discount (VAT included), spread over the lines */
  discountCents?: number
  cashierId: string
  cashierName: string
  tradeName?: string
  /** credit-note reason code (01-06), R only */
  refundReason?: string
  lines: SaleLine[]
}

const PAYMENT: Record<string, string> = {
  cash: '01', account: '02', tab: '02', credit: '07', mpesa: '06', card: '05', paystack: '05',
}

/** cents → number with 2 decimals (JSON) */
const m = (c: number) => Math.round(c) / 100

/** half-up integer division for non-negative a, positive b */
function divHalfUp(a: number, b: number): number {
  return Math.floor((2 * a + b) / (2 * b))
}

/** VAT inside an inclusive amount, half-up to the cent. */
export function inclusiveTax(amountCents: number, rate: number): number {
  if (rate <= 0 || amountCents <= 0) return 0
  return divHalfUp(amountCents * rate, 100 + rate)
}

/** Spread an order discount over lines by value: integer largest
 *  remainder, ties to the earlier line, so the pieces add up to exactly
 *  the discount. Same rule as the till (internal/money.Spread). */
export function spreadDiscount(lineTotals: number[], discount: number): number[] {
  const out = lineTotals.map(() => 0)
  const total = lineTotals.reduce((a, w) => a + (w > 0 ? w : 0), 0)
  if (discount <= 0 || total <= 0) return out
  const amt = BigInt(Math.min(discount, total))
  const bt = BigInt(total)
  const rems: { r: bigint; i: number }[] = []
  let given = 0n
  lineTotals.forEach((w, i) => {
    if (w <= 0) { rems.push({ r: -1n, i }); return }
    const p = BigInt(w) * amt
    out[i] = Number(p / bt)
    given += p / bt
    rems.push({ r: p % bt, i })
  })
  rems.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1))
  for (let k = 0; given < amt && k < rems.length; k++) {
    if (rems[k].r < 0n) continue
    out[rems[k].i]++
    given++
  }
  return out
}

/** eTIMS quantities carry 2 decimals; LedgerPOS carries 3. A quantity that
 *  doesn't fit (0.125 kg) is sent as ONE line at the line amount, with the
 *  real quantity in the item name, so the money is exact. */
function qtyAndPrice(l: SaleLine): { qty: number; prcCents: number; name: string } {
  if (l.qtyMilli % 10 === 0) {
    const qty = l.qtyMilli / 1000
    // unit price = line / qty; exact when the till priced per unit
    const prc = Math.round((l.lineTotalCents * 1000) / l.qtyMilli)
    if (Math.round((prc * l.qtyMilli) / 1000) === l.lineTotalCents) return { qty, prcCents: prc, name: l.name }
  }
  const shown = (l.qtyMilli / 1000).toString()
  return { qty: 1, prcCents: l.lineTotalCents, name: `${l.name} (${shown} ${l.qtyUnitCd})`.slice(0, 200) }
}

export function buildSale(input: SaleInput) {
  if (input.lines.length === 0) throw new Error('a sale needs at least one line')
  const perLine = input.lines.some((l) => l.discountCents !== undefined)
  const disc = perLine
    ? input.lines.map((l) => Math.max(0, Math.min(l.lineTotalCents, Math.round(l.discountCents ?? 0))))
    : spreadDiscount(input.lines.map((l) => l.lineTotalCents), input.discountCents ?? 0)
  const taxbl: Record<TaxType, number> = { A: 0, B: 0, C: 0, D: 0, E: 0 }
  const tax: Record<TaxType, number> = { A: 0, B: 0, C: 0, D: 0, E: 0 }
  const itemList = input.lines.map((l, i) => {
    const { qty, prcCents, name } = qtyAndPrice(l)
    const sply = l.lineTotalCents
    const dc = disc[i]
    const taxable = sply - dc
    const exact = inclusiveTax(taxable, TAX_RATES[l.taxTy])
    const given = l.taxCents
    const t = given !== undefined && Number.isFinite(given) && Math.abs(given - exact) <= 1 && (TAX_RATES[l.taxTy] > 0 || given === 0)
      ? Math.round(given)
      : exact
    taxbl[l.taxTy] += taxable
    tax[l.taxTy] += t
    return {
      itemSeq: i + 1,
      itemCd: l.itemCd,
      itemClsCd: l.itemClsCd,
      itemNm: name,
      bcd: l.barcode || null,
      pkgUnitCd: l.pkgUnitCd || 'NT',
      pkg: qty,
      qtyUnitCd: l.qtyUnitCd,
      qty,
      prc: m(prcCents),
      splyAmt: m(sply),
      dcRt: sply > 0 ? Math.round((dc / sply) * 10000) / 100 : 0,
      dcAmt: m(dc),
      isrccCd: null, isrccNm: null, isrcRt: null, isrcAmt: null,
      taxTyCd: l.taxTy,
      taxblAmt: m(taxable),
      taxAmt: m(t),
      totAmt: m(taxable),
    }
  })
  const totTaxbl = Object.values(taxbl).reduce((a, b) => a + b, 0)
  const totTax = Object.values(tax).reduce((a, b) => a + b, 0)
  const d8 = input.confirmedAt.slice(0, 8)
  const pin = (input.customerPin || '').trim().toUpperCase()
  return {
    tin: input.tin,
    bhfId: input.bhfId,
    trdInvcNo: input.traderInvoiceNo.slice(0, 50),
    invcNo: input.invcNo,
    orgInvcNo: input.kind === 'R' ? input.orgInvcNo ?? 0 : 0,
    custTin: pin || null,
    custNm: (input.customerName || '').slice(0, 60) || null,
    salesTyCd: 'N',
    rcptTyCd: input.kind,
    pmtTyCd: PAYMENT[input.payment] ?? '07',
    salesSttsCd: '02',
    cfmDt: input.confirmedAt,
    salesDt: d8,
    stockRlsDt: input.confirmedAt,
    cnclReqDt: null,
    cnclDt: null,
    rfdDt: input.kind === 'R' ? input.confirmedAt : null,
    rfdRsnCd: input.kind === 'R' ? input.refundReason || '06' : null,
    totItemCnt: itemList.length,
    taxblAmtA: m(taxbl.A), taxblAmtB: m(taxbl.B), taxblAmtC: m(taxbl.C), taxblAmtD: m(taxbl.D), taxblAmtE: m(taxbl.E),
    taxRtA: TAX_RATES.A, taxRtB: TAX_RATES.B, taxRtC: TAX_RATES.C, taxRtD: TAX_RATES.D, taxRtE: TAX_RATES.E,
    taxAmtA: m(tax.A), taxAmtB: m(tax.B), taxAmtC: m(tax.C), taxAmtD: m(tax.D), taxAmtE: m(tax.E),
    totTaxblAmt: m(totTaxbl),
    totTaxAmt: m(totTax),
    totAmt: m(totTaxbl),
    prchrAcptcYn: 'N',
    remark: null,
    regrId: input.cashierId.slice(0, 20) || 'pos',
    regrNm: input.cashierName.slice(0, 60) || 'POS',
    modrId: input.cashierId.slice(0, 20) || 'pos',
    modrNm: input.cashierName.slice(0, 60) || 'POS',
    receipt: {
      custTin: pin || null,
      custMblNo: input.customerPhone || null,
      rptNo: null,
      rcptPbctDt: input.confirmedAt,
      trdeNm: (input.tradeName || '').slice(0, 20) || null,
      adrs: null,
      topMsg: null,
      btmMsg: null,
      prchrAcptcYn: 'N',
    },
    itemList,
  }
}

/** KRA item code: country + product type + packaging + quantity unit +
 *  7-digit sequence (OSCU spec 4.19), e.g. KE2NTU0000001. */
export function itemCode(seq: number, opts: { service?: boolean; qtyUnitCd: string; pkgUnitCd?: string }): string {
  const ty = opts.service ? '3' : '2'
  return `KE${ty}${opts.pkgUnitCd || 'NT'}${opts.qtyUnitCd}${String(seq).padStart(7, '0')}`.slice(0, 20)
}

/** LedgerPOS unit → KRA quantity unit code (spec 4.7). */
export function qtyUnitFor(unit: string | undefined): string {
  switch ((unit || '').toLowerCase()) {
    case 'kg': return 'KG'
    case 'g': return 'GRM'
    case 'l': return 'L'
    case 'ml': return 'ML'
    case 'm': return 'M'
    case 'box': return 'BX'
    case 'pack': return 'PA'
    case 'dozen': return 'DZ'
    default: return 'U'
  }
}

/** Receipt QR text (what KRA's verifier page takes). */
export function receiptQrUrl(env: 'sandbox' | 'production', tin: string, bhfId: string, rcptSign: string): string {
  const host = env === 'production' ? 'etims.kra.go.ke' : 'etims-sbx.kra.go.ke'
  return `https://${host}/common/link/etims/receipt/indexEtimsReceiptData?Data=${encodeURIComponent(tin + bhfId + rcptSign)}`
}

/** Kenya time (UTC+3, no DST) as yyyyMMddHHmmss. */
export function kenyaStamp(d: Date): string {
  const k = new Date(d.getTime() + 3 * 3600_000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${k.getUTCFullYear()}${p(k.getUTCMonth() + 1)}${p(k.getUTCDate())}${p(k.getUTCHours())}${p(k.getUTCMinutes())}${p(k.getUTCSeconds())}`
}

// ---- KRA answer codes --------------------------------------------------------
// One place decides what a KRA resultCd means, so the edge function and the
// tests agree. Success has been seen as "000", "00" and "0000" depending on
// the VSCU/OSCU build; "001" is "no search result", a success for lookups.
// "994" means KRA already holds an invoice with this number: the sale is not
// refused, it was signed on an earlier send whose answer we never saw.
export const KRA_OK_CODES = new Set(["000", "001", "00", "0000"]);
export const KRA_DUPLICATE_CODE = "994";

export interface KraOutcome {
  ok: boolean;        // accepted (or a duplicate that came back with its signature)
  duplicate: boolean; // KRA already has this invoice
  retry: boolean;     // worth sending again later
}

export function classifyKra(httpStatus: number, resultCd: unknown, data?: any): KraOutcome {
  const code = String(resultCd ?? "").trim();
  if (KRA_OK_CODES.has(code)) return { ok: true, duplicate: false, retry: false };
  if (code === KRA_DUPLICATE_CODE) {
    // Some builds return the original signature with the duplicate answer:
    // then the invoice is simply signed. Without it the number is parked for
    // reconciling (never released, never retried as a new sale).
    const signed = !!(data && typeof data === "object" && String(data.rcptSign ?? "").trim());
    return { ok: signed, duplicate: true, retry: false };
  }
  // 89x client/transport, 999 unknown, 5xx, no code at all: worth retrying.
  // Other 9xx are validation refusals: not.
  const retry = httpStatus >= 500 || /^89\d$/.test(code) || code === "999" || code === "";
  return { ok: false, duplicate: false, retry };
}

// ---- supplier purchases and imports (v1.15) ---------------------------------
// Request shapes follow KRA's OSCU spec v2.0; field lists were checked
// against kra-etims-js-sdk (MIT, see THIRD-PARTY-NOTICES.md). The code is
// our own.

/** KRA purchase status: 02 approved (we accept the supplier invoice), 04 cancelled (we reject it). */
export const PURCHASE_STATUS = { accept: "02", reject: "04" } as const;
/** KRA import item status: 3 approved, 4 cancelled. */
export const IMPORT_STATUS = { accept: "3", reject: "4" } as const;

export interface PurchaseLine {
  itemCd: string;          // OUR item code (registered with /saveItem)
  itemClsCd: string;
  name: string;
  barcode?: string | null;
  qtyUnitCd: string;
  supplierItemCd?: string | null;
  supplierItemClsCd?: string | null;
  supplierItemNm?: string | null;
  pkgUnitCd?: string | null;
  pkg?: number;
  qty: number;             // as KRA listed it
  prc: number;             // KES, as listed
  splyAmt: number;
  dcRt?: number;
  dcAmt?: number;
  taxTy: TaxType;
  taxblAmt: number;
  taxAmt: number;
  totAmt: number;
  expiry?: string | null;  // yyyyMMdd
}

export interface PurchaseInput {
  pchsNo: number;
  tin: string;
  bhfId: string;
  decision: "accept" | "reject";
  supplierTin?: string | null;
  supplierBhfId?: string | null;
  supplierName?: string | null;
  supplierInvcNo?: number | null;
  pmtTyCd?: string | null;
  confirmedAt: string;     // yyyyMMddHHmmss (Kenya)
  purchaseDate: string;    // yyyyMMdd
  remark?: string | null;
  userId: string;
  userName: string;
  lines: PurchaseLine[];
}

const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
const kes = (c: number) => Math.round(c) / 100;

/** /insertTrnsPurchase body. Band totals are summed in cents from the lines. */
export function buildPurchase(p: PurchaseInput) {
  if (!Number.isInteger(p.pchsNo) || p.pchsNo < 1) throw new Error("purchase number missing");
  if (!/^\d{14}$/.test(p.confirmedAt) || !/^\d{8}$/.test(p.purchaseDate)) throw new Error("purchase dates malformed");
  if (!p.lines.length) throw new Error("the supplier invoice has no lines");
  const taxbl: Record<TaxType, number> = { A: 0, B: 0, C: 0, D: 0, E: 0 };
  const tax: Record<TaxType, number> = { A: 0, B: 0, C: 0, D: 0, E: 0 };
  let total = 0;
  const itemList = p.lines.map((l, i) => {
    if (!l.itemCd || !l.itemClsCd) throw new Error(`line ${i + 1} is not matched to one of your products`);
    if (!(l.taxTy in TAX_RATES)) throw new Error(`line ${i + 1} has an unknown tax type`);
    const tb = cents(l.taxblAmt), tx = cents(l.taxAmt), tt = cents(l.totAmt);
    taxbl[l.taxTy] += tb;
    tax[l.taxTy] += tx;
    total += tt;
    return {
      itemSeq: i + 1, itemCd: l.itemCd, itemClsCd: l.itemClsCd, itemNm: String(l.name).slice(0, 200),
      bcd: l.barcode ? String(l.barcode).slice(0, 20) : null,
      spplrItemClsCd: l.supplierItemClsCd ?? null, spplrItemCd: l.supplierItemCd ?? null,
      spplrItemNm: l.supplierItemNm ? String(l.supplierItemNm).slice(0, 200) : null,
      pkgUnitCd: l.pkgUnitCd || "NT", pkg: Number(l.pkg ?? l.qty), qtyUnitCd: l.qtyUnitCd, qty: Number(l.qty),
      prc: kes(cents(l.prc)), splyAmt: kes(cents(l.splyAmt)), dcRt: Number(l.dcRt ?? 0), dcAmt: kes(cents(l.dcAmt)),
      taxblAmt: kes(tb), taxTyCd: l.taxTy, taxAmt: kes(tx), totAmt: kes(tt),
      itemExprDt: l.expiry && /^\d{8}$/.test(l.expiry) ? l.expiry : null,
    };
  });
  const sumTaxbl = (Object.values(taxbl) as number[]).reduce((a, b) => a + b, 0);
  const sumTax = (Object.values(tax) as number[]).reduce((a, b) => a + b, 0);
  return {
    tin: p.tin, bhfId: p.bhfId, invcNo: p.pchsNo, orgInvcNo: 0,
    spplrTin: p.supplierTin || null, spplrBhfId: p.supplierBhfId || null,
    spplrNm: p.supplierName ? String(p.supplierName).slice(0, 60) : null,
    spplrInvcNo: p.supplierInvcNo ?? null,
    regTyCd: "M", pchsTyCd: "N", rcptTyCd: "P", pmtTyCd: p.pmtTyCd || "01",
    pchsSttsCd: PURCHASE_STATUS[p.decision],
    cfmDt: p.confirmedAt, pchsDt: p.purchaseDate, wrhsDt: null, cnclReqDt: null, cnclDt: null, rfdDt: null,
    totItemCnt: itemList.length,
    taxblAmtA: kes(taxbl.A), taxblAmtB: kes(taxbl.B), taxblAmtC: kes(taxbl.C), taxblAmtD: kes(taxbl.D), taxblAmtE: kes(taxbl.E),
    taxRtA: TAX_RATES.A, taxRtB: TAX_RATES.B, taxRtC: TAX_RATES.C, taxRtD: TAX_RATES.D, taxRtE: TAX_RATES.E,
    taxAmtA: kes(tax.A), taxAmtB: kes(tax.B), taxAmtC: kes(tax.C), taxAmtD: kes(tax.D), taxAmtE: kes(tax.E),
    totTaxblAmt: kes(sumTaxbl), totTaxAmt: kes(sumTax), totAmt: kes(total),
    remark: p.remark ? String(p.remark).slice(0, 400) : null,
    regrId: p.userId, regrNm: p.userName, modrId: p.userId, modrNm: p.userName,
    itemList,
  };
}

/** /updateImportItem body. */
export function buildImportUpdate(p: {
  tin: string; bhfId: string; taskCd: string; dclDe: string; itemSeq: number; hsCd: string;
  itemClsCd: string; itemCd: string; decision: "accept" | "reject"; userId: string; userName: string; remark?: string | null;
}) {
  if (!p.taskCd || !/^\d{8,14}$/.test(p.dclDe) || !(p.itemSeq >= 1)) throw new Error("import item reference malformed");
  if (p.decision === "accept" && (!p.itemCd || !p.itemClsCd)) throw new Error("match the import to one of your products first");
  return {
    tin: p.tin, bhfId: p.bhfId, taskCd: p.taskCd, dclDe: p.dclDe, itemSeq: p.itemSeq,
    hsCd: String(p.hsCd ?? "").slice(0, 17), itemClsCd: p.itemClsCd || "", itemCd: p.itemCd || "",
    imptItemSttsCd: IMPORT_STATUS[p.decision], remark: p.remark ? String(p.remark).slice(0, 400) : null,
    modrId: p.userId, modrNm: p.userName,
  };
}

/** A safe lastReqDt (yyyyMMddHHmmss), defaulting to the start of eTIMS. */
export function lastReqDtOf(v: unknown): string {
  const s = String(v ?? "").trim();
  return /^\d{14}$/.test(s) ? s : "20180101000000";
}
