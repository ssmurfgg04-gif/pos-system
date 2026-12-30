// invoice.ts — v1.19 stock from a photo of a supplier's invoice: matching
// the supplier's wording to the shop's products, the cost arithmetic, and
// what still needs the owner's eye. Pure functions (tests:
// __tests__/invoice.test.ts); the screen is components/InvoicePhoto.tsx.

import type { InvoiceReading, InvoiceReadLine, Product, ProductUnit, SupplierItemName } from './api'
import { isFractionUnit, MAX_QTY_MILLI, MILLI, parseQtyInput } from './qty'
import { centsToAmount, formatMoneyCompact, parseToCents } from './money'

// ---- matching ----

/** How a supplier's wording is remembered: the server's ItemNameKey. */
export function itemNameKey(v: string): string {
  return v.replace(/\s+/g, ' ').trim().toLowerCase()
}

const NOISE = new Set([
  'pc', 'pcs', 'piece', 'pieces', 'ctn', 'ctns', 'carton', 'cartons', 'pkt', 'pkts', 'packet', 'packets', 'pack', 'packs',
  'bale', 'bales', 'box', 'boxes', 'crate', 'crates', 'doz', 'dozen', 'case', 'cases', 'outer', 'each', 'of', 'the', 'and', 'with', 'x', 'per',
])
const TO_BASE: Record<string, [number, string]> = {
  kg: [1000, 'g'], kgs: [1000, 'g'], g: [1, 'g'], gm: [1, 'g'], gms: [1, 'g'], gram: [1, 'g'], grams: [1, 'g'],
  l: [1000, 'ml'], lt: [1000, 'ml'], ltr: [1000, 'ml'], ltrs: [1000, 'ml'], litre: [1000, 'ml'], litres: [1000, 'ml'], liter: [1000, 'ml'], liters: [1000, 'ml'],
  ml: [1, 'ml'], mls: [1, 'ml'],
}

/** A name as comparable parts: its sizes ("1 kg" = "1000g") and its words. */
export function nameParts(name: string): { sizes: string[]; words: string[] } {
  const sizes: string[] = []
  let s = ' ' + name.toLowerCase().replace(/½/g, ' 0.5').replace(/\b1\/2\s*(?=k|l)/g, '0.5').replace(/['’]/g, '') + ' '
  // "24x500ml": the 24 is how many, not part of the name.
  s = s.replace(/\b\d+\s*[x×*]\s*(?=\d)/g, ' ')
  s = s.replace(/(\d+(?:[.,]\d+)?)\s*([a-z]+)\b/g, (all, n: string, u: string) => {
    const b = TO_BASE[u]
    if (!b) return all
    sizes.push(`${Math.round(Number(n.replace(',', '.')) * b[0])}${b[1]}`)
    return ' '
  })
  const words = [...new Set(s.split(/[^a-z0-9]+/).filter((w) => w && !NOISE.has(w)))]
  return { sizes: [...new Set(sizes)], words }
}

function oneEditApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  let ea = a.length, eb = b.length
  while (ea > i && eb > i && a[ea - 1] === b[eb - 1]) { ea--; eb-- }
  return ea - i <= 1 && eb - i <= 1
}

function wordScore(a: string, b: string): number {
  if (a === b) return 1
  if (/\d/.test(a) || /\d/.test(b)) return 0 // numbers match exactly or not at all
  if (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a))) return 0.8 // CHOC / chocolate
  if (Math.min(a.length, b.length) >= 5 && oneEditApart(a, b)) return 0.8 // a misread letter
  return 0
}

/** How alike two names are, 0 to 1. Two different sizes are never alike. */
export function nameScore(a: string, b: string): number {
  const x = nameParts(a), y = nameParts(b)
  if (x.words.length === 0 || y.words.length === 0) return 0
  const bothSized = x.sizes.length > 0 && y.sizes.length > 0
  const sameSize = x.sizes.some((s) => y.sizes.includes(s))
  if (bothSized && !sameSize) return 0
  const left = [...y.words]
  let sum = 0
  for (const w of x.words) {
    let best = 0, at = -1
    left.forEach((v, i) => { const sc = wordScore(w, v); if (sc > best) { best = sc; at = i } })
    if (at >= 0) { sum += best; left.splice(at, 1) }
  }
  if (sum === 0) return 0
  const extra = bothSized ? 1 : 0
  const score = (2 * (sum + extra)) / (x.words.length + y.words.length + 2 * extra)
  return x.sizes.length !== y.sizes.length && !bothSized ? score * 0.85 : score
}

export type MatchLevel = 'sure' | 'maybe' | 'none'
export interface Match { productId: number; level: MatchLevel; packSize: number }

/** The product an invoice line most likely means. Only a barcode, wording
 *  the owner confirmed before, or the very same name counts as sure. */
export function matchLine(
  line: Pick<InvoiceReadLine, 'description' | 'barcode' | 'packSize'>,
  products: Product[], units: ProductUnit[], learned: SupplierItemName[],
): Match {
  const active = products.filter((p) => p.active && !p.isGiftCard)
  const read = Math.max(1, line.packSize || 1)
  if (line.barcode) {
    const p = active.find((x) => x.barcode === line.barcode)
    if (p) return { productId: p.id, level: 'sure', packSize: read }
    const u = units.find((x) => x.active && x.barcode === line.barcode && x.factorMilli % MILLI === 0)
    if (u && active.some((x) => x.id === u.productId)) return { productId: u.productId, level: 'sure', packSize: u.factorMilli / MILLI }
  }
  const key = itemNameKey(line.description)
  const known = learned.find((n) => n.name === key && active.some((p) => p.id === n.productId))
  if (known) return { productId: known.productId, level: 'sure', packSize: read > 1 ? read : Math.max(1, known.packSize) }
  let best: Product | null = null, top = 0, second = 0
  for (const p of active) {
    if (itemNameKey(p.name) === key) return { productId: p.id, level: 'sure', packSize: read }
    const sc = nameScore(line.description, p.name)
    if (sc > top) { second = top; top = sc; best = p } else if (sc > second) second = sc
  }
  if (best && top >= 0.6 && top - second >= 0.05) return { productId: best.id, level: 'maybe', packSize: read }
  return { productId: 0, level: 'none', packSize: read }
}

/** The supplier this paper came from, 0 when the shop doesn't have them. */
export function matchSupplier(r: Pick<InvoiceReading, 'supplierName' | 'supplierPhone'>, suppliers: { id: number; name: string; phone: string; active: boolean }[]): number {
  const digits = (v: string) => v.replace(/\D/g, '').slice(-9)
  const strip = (v: string) => nameParts(v.replace(/\b(ltd|limited|co|company|enterprises?|stores?|traders?|wholesalers?|distributors?)\b\.?/gi, ' ')).words.sort().join(' ')
  const live = suppliers.filter((s) => s.active)
  const key = itemNameKey(r.supplierName)
  const same = live.find((s) => key && itemNameKey(s.name) === key)
  if (same) return same.id
  const tel = digits(r.supplierPhone)
  const byPhone = tel.length === 9 ? live.filter((s) => digits(s.phone) === tel) : []
  if (byPhone.length === 1) return byPhone[0].id
  const core = strip(r.supplierName)
  const byCore = core ? live.filter((s) => strip(s.name) === core) : []
  return byCore.length === 1 ? byCore[0].id : 0
}

// ---- the review screen's lines ----

export type VatSave = 'printed' | 'add' | 'remove'

/** VAT-registered shops claim VAT back, so their cost leaves it out; other
 *  shops really pay it, so their cost keeps it. */
export function defaultVatSave(mode: InvoiceReading['vatMode'], shopChargesVat: boolean): VatSave {
  if (mode === 'added' && !shopChargesVat) return 'add'
  if (mode === 'included' && shopChargesVat) return 'remove'
  return 'printed'
}

export interface Draft {
  key: string
  /** the supplier's wording ('' for a line the owner added) */
  description: string
  qty: string
  pack: string
  cost: string
  vatPercent: number
  printedTotalCents: number
  /** hard to read, or the paper's own numbers don't agree */
  unsure: boolean
  /** product = one the shop has, new = make it, skip = leave it out */
  kind: 'product' | 'new' | 'skip' | ''
  level: MatchLevel
  productId: number
  newName: string
  newPrice: string
  newBarcode: string
  newCategoryId: number
  newUnit: string
  expiryDate: string
  batchNo: string
  /** the owner looked at the warnings and said it is right */
  checked: boolean
}

let seq = 1
export function blankDraft(): Draft {
  return {
    key: `l${seq++}`, description: '', qty: '', pack: '1', cost: '', vatPercent: -1, printedTotalCents: 0, unsure: false,
    kind: '', level: 'none', productId: 0, newName: '', newPrice: '', newBarcode: '', newCategoryId: 0, newUnit: 'pc', expiryDate: '', batchNo: '', checked: false,
  }
}

const plainAmount = (cents: number) => centsToAmount(cents).replace(/,/g, '').replace(/\.00$/, '')
const plainQty = (milli: number) => String(milli / MILLI)

export function draftFrom(l: InvoiceReadLine, m: Match): Draft {
  return {
    ...blankDraft(),
    description: l.description,
    qty: l.qtyMilli > 0 ? plainQty(l.qtyMilli) : '',
    pack: String(m.packSize),
    cost: l.costCents > 0 || l.totalCents > 0 ? plainAmount(l.costCents) : '',
    vatPercent: l.vatPercent, printedTotalCents: l.totalCents, unsure: l.unsure,
    kind: m.productId ? 'product' : '', level: m.level, productId: m.productId,
    newName: l.description, newBarcode: l.barcode,
  }
}

/** Match again after the supplier changed: lines the owner has not touched. */
export function rematch(d: Draft, products: Product[], units: ProductUnit[], learned: SupplierItemName[]): Draft {
  if (!d.description || d.checked || d.kind === 'new' || d.kind === 'skip' || (d.kind === 'product' && d.level === 'sure')) return d
  const m = matchLine({ description: d.description, barcode: d.newBarcode, packSize: packOf(d) }, products, units, learned)
  if (m.level === 'none' && d.kind === 'product') return d
  return { ...d, kind: m.productId ? 'product' : '', level: m.level, productId: m.productId, pack: String(m.packSize) }
}

export function packOf(d: Pick<Draft, 'pack'>): number {
  const n = Number(d.pack.trim() || '1')
  return Number.isInteger(n) && n >= 1 && n <= 10000 ? n : 0
}

export interface LineMath {
  qtyMilli: number
  pack: number
  /** pieces (or kg) that go into stock */
  baseMilli: number
  /** the line as printed: quantity × price */
  printedCents: number
  /** what the goods cost once VAT is handled */
  savedCents: number
  /** cost of one piece as it will be saved */
  eachCents: number
}

export function lineMath(d: Draft, vat: VatSave, product?: Product, shopRate = 16): LineMath | null {
  const qtyMilli = parseQtyInput(d.qty)
  const cost = parseToCents(d.cost)
  const pack = packOf(d)
  if (!qtyMilli || cost === null || !pack || qtyMilli * pack > MAX_QTY_MILLI) return null
  const printedCents = Math.round((cost * qtyMilli) / MILLI)
  // The paper's own rate first, then the product's, then the usual one.
  const rate = d.vatPercent >= 0 ? d.vatPercent : product?.vatRate ?? shopRate
  const savedCents = vat === 'add' ? Math.round((printedCents * (100 + rate)) / 100)
    : vat === 'remove' ? Math.round((printedCents * 100) / (100 + rate)) : printedCents
  const baseMilli = qtyMilli * pack
  return { qtyMilli, pack, baseMilli, printedCents, savedCents, eachCents: Math.round((savedCents * MILLI) / baseMilli) }
}

export interface LineState {
  /** must be filled or fixed before saving */
  missing: string[]
  /** may be right, but the owner has to say so */
  look: string[]
  ready: boolean
}

export function lineState(d: Draft, math: LineMath | null, product?: Product): LineState {
  if (d.kind === 'skip') return { missing: [], look: [], ready: true }
  const missing: string[] = []
  const look: string[] = []
  if (!parseQtyInput(d.qty)) missing.push('Type how many came.')
  if (d.cost.trim() === '' || parseToCents(d.cost) === null) missing.push('Type the price from the invoice.')
  if (!packOf(d)) missing.push('Pieces in each must be a whole number, 1 or more.')
  if (d.kind === '' || (d.kind === 'product' && !product)) missing.push('Choose which product this is.')
  if (d.kind === 'new') {
    if (!d.newName.trim()) missing.push('Type a name for the new product.')
    if (!parseToCents(d.newPrice)) missing.push('Type the price you will sell it at.')
  }
  const decimals = d.kind === 'new' ? isFractionUnit(d.newUnit) : !product || !!product.allowFraction
  if (math && math.baseMilli % MILLI !== 0 && !decimals) {
    missing.push('This product is counted in whole pieces, so the quantity can\'t have a decimal.')
  }
  if (d.unsure) look.push('Part of this line was hard to read. Check it against the paper.')
  if (d.kind === 'product' && d.level === 'maybe' && product) look.push(`Is this ${product.name}?`)
  if (d.kind === 'product' && product && !product.trackStock) look.push(`LedgerPOS doesn't count stock for ${product.name}, so its quantity won't change.`)
  if (math && d.printedTotalCents > 0 && Math.abs(math.printedCents - d.printedTotalCents) > 100) {
    look.push(`Quantity times price is ${formatMoneyCompact(math.printedCents)}, but the invoice line says ${formatMoneyCompact(d.printedTotalCents)}.`)
  }
  if (math && d.kind === 'product' && product && product.costCents > 0) {
    const was = product.costCents
    if (math.eachCents > was * 1.5 || math.eachCents < was * 0.5) {
      look.push(`You usually pay ${formatMoneyCompact(was)} for one. This says ${formatMoneyCompact(math.eachCents)}. Check the price and the pieces in each.`)
    }
  }
  return { missing, look, ready: missing.length === 0 && (look.length === 0 || d.checked) }
}

/** The price per counted unit that makes the line total right (a discount). */
export function costFromTotal(d: Draft): string | null {
  const q = parseQtyInput(d.qty)
  return q && d.printedTotalCents > 0 ? plainAmount(Math.round((d.printedTotalCents * MILLI) / q)) : null
}

/** Compares the lines (left-out ones too: they are on the paper) with the
 *  invoice's own totals. null = the paper shows no total to compare with. */
export function totalsAgree(sumCents: number, lines: number, r: Pick<InvoiceReading, 'subtotalCents' | 'vatCents' | 'totalCents'>): boolean | null {
  const targets = [r.subtotalCents, r.totalCents, r.totalCents > r.vatCents ? r.totalCents - r.vatCents : 0].filter((v) => v > 0)
  if (targets.length === 0) return null
  const slack = 100 + lines * 50 // rounding on the paper
  return targets.some((t) => Math.abs(t - sumCents) <= slack)
}
