// scaleLabels.ts — v1.15 shop-scale labels (mirror of internal/scale/label.go).
//
// Butcheries and greengrocers print labels whose barcode holds the item
// and its weight or price ("21IIIIIWWWWWC": prefix 21, item code, weight
// in grams, check digit). The till reads them offline from the catalogue
// it already holds; the server answers the same at /scale/label.

import { create } from 'zustand'
import type { Product } from './api'
import { MAX_QTY_MILLI, MILLI } from './qty'

export interface ScaleConfig {
  labelsEnabled: boolean
  formats: string[]
  priceDecimals: number
  scaleSet: boolean
}

export interface ScaleLabel {
  format: string
  itemCode: string
  kind: 'weight' | 'price'
  /** Thousandths of a kg/l for a weight, cents for a price. */
  value: number
}

export const MAX_FORMATS = 8

/** Why a label pattern is unusable, or null when it is fine. */
export function formatError(f: string): string | null {
  const n = f.length
  if (n < 8 || n > 18) return `${f}: one symbol for each digit, 8 to 18 of them`
  if (!/^[0-9]/.test(f)) return `${f}: start with the shop's prefix digits, like 21`
  if (/[^0-9IWPXC]/.test(f)) return `${f}: use only digits and the letters I, W, P, X and C`
  if (f.slice(0, -1).includes('C')) return `${f}: the check digit C can only be last`
  const runs = (c: string) => (f.match(new RegExp(`${c}+`, 'g')) || []).length
  if (runs('I') !== 1) return `${f}: needs one group of I for the item code`
  if (runs('W') + runs('P') !== 1) return `${f}: needs one group of W (weight) or P (price), not both`
  const count = (c: string) => f.split(c).length - 1
  if (count('W') > 7 || count('P') > 9 || count('I') > 13) return `${f}: too many digits for one value`
  return null
}

/** Split the setting and check each pattern. */
export function parseFormats(s: string): { formats: string[]; error: string | null } {
  const formats = s.toUpperCase().split(/[\s,;]+/).filter(Boolean)
  if (formats.length > MAX_FORMATS) return { formats, error: `At most ${MAX_FORMATS} formats` }
  for (const f of formats) {
    const e = formatError(f)
    if (e) return { formats, error: e }
  }
  return { formats, error: null }
}

/** GTIN (EAN-8, UPC-A, EAN-13) check digit. */
export function checkDigitOK(code: string): boolean {
  if (code.length < 2 || !/^\d+$/.test(code)) return false
  let sum = 0
  for (let i = code.length - 2; i >= 0; i--) {
    let d = Number(code[i])
    if ((code.length - 2 - i) % 2 === 0) d *= 3
    sum += d
  }
  return (10 - (sum % 10)) % 10 === Number(code[code.length - 1])
}

/** Read a code with the first format that fits. */
export function matchLabel(formats: string[], code: string, priceDecimals: number): ScaleLabel | null {
  const c = code.trim()
  if (!/^\d+$/.test(c)) return null
  for (const f of formats) {
    if (f.length !== c.length) continue
    let item = ''
    let val = ''
    let kind: ScaleLabel['kind'] | '' = ''
    let ok = true
    for (let i = 0; i < f.length && ok; i++) {
      const s = f[i]
      if (s === 'I') item += c[i]
      else if (s === 'W') { kind = 'weight'; val += c[i] }
      else if (s === 'P') { kind = 'price'; val += c[i] }
      else if (s === 'X') { /* ignored */ }
      else if (s === 'C') ok = checkDigitOK(c)
      else ok = c[i] === s
    }
    if (!ok || !kind) continue
    let v = Number(val)
    if (!(v > 0)) continue
    if (kind === 'price') v *= priceDecimals <= 0 ? 100 : priceDecimals === 1 ? 10 : 1
    return { format: f, itemCode: item, kind, value: v }
  }
  return null
}

/** A barcode or SKU is the label's item code when the digits match, leading zeros aside. */
export function itemCodeMatches(itemCode: string, candidate: string | undefined): boolean {
  const cand = (candidate || '').trim()
  if (!/^\d+$/.test(cand)) return false
  const a = itemCode.replace(/^0+/, '')
  return a !== '' && a === cand.replace(/^0+/, '')
}

/** The line quantity a label sells; a string is the reason it can't. */
export function labelQtyMilli(l: ScaleLabel, p: Pick<Product, 'unit' | 'priceCents' | 'allowFraction'>): number | string {
  let q: number
  if (l.kind === 'weight') {
    q = p.unit === 'g' || p.unit === 'ml' ? l.value * MILLI : l.value
  } else {
    if (!(p.priceCents > 0)) return 'this product has no price, so a price label can’t be read'
    q = Math.round((l.value * MILLI) / p.priceCents)
  }
  if (q <= 0) return 'the label’s quantity rounds to nothing'
  if (q > MAX_QTY_MILLI) return 'the label’s quantity is over the limit'
  if (!p.allowFraction && q % MILLI !== 0) return 'this product is sold in whole units, so a scale label can’t sell part of one'
  return q
}

export type ScaleHit =
  | { product: Product; qtyMilli: number; label: ScaleLabel }
  | { error: string; label: ScaleLabel }

/** A scanned code as a scale label, against the products on this till.
 *  null: not a scale label (or labels are off), so it's an ordinary code. */
export function findScaleLabel(products: Product[], cfg: ScaleConfig | null, code: string): ScaleHit | null {
  if (!cfg || !cfg.labelsEnabled) return null
  const l = matchLabel(cfg.formats, code, cfg.priceDecimals)
  if (!l) return null
  const live = products.filter((p) => p.active)
  let hits = live.filter((p) => itemCodeMatches(l.itemCode, p.barcode))
  if (hits.length === 0) hits = live.filter((p) => itemCodeMatches(l.itemCode, p.sku))
  if (hits.length === 0) return { error: `No product has scale item code ${l.itemCode}`, label: l }
  if (hits.length > 1) return { error: `Two products use scale item code ${l.itemCode}; give one of them another barcode`, label: l }
  const q = labelQtyMilli(l, hits[0])
  if (typeof q === 'string') return { error: `${hits[0].name}: ${q}`, label: l }
  return { product: hits[0], qtyMilli: q, label: l }
}

const CFG_KEY = 'pos_scale_cfg'

function savedConfig(): ScaleConfig | null {
  try {
    const raw = localStorage.getItem(CFG_KEY)
    return raw ? (JSON.parse(raw) as ScaleConfig) : null
  } catch {
    return null
  }
}

/** The till's scale settings, loaded with the catalogue and kept for
 *  a till that starts with no internet. */
export const useScale = create<{ config: ScaleConfig | null; set: (c: ScaleConfig | null) => void }>((set) => ({
  config: savedConfig(),
  set: (config) => {
    try {
      if (config) localStorage.setItem(CFG_KEY, JSON.stringify(config))
      else localStorage.removeItem(CFG_KEY)
    } catch { /* storage full or blocked: the in-memory copy still works */ }
    set({ config })
  },
}))
