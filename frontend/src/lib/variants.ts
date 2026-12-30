// variants.ts — v1.19 sizes and colours (mirror of internal/services/variants.go).
//
// Each size/colour is an ordinary product with its own stock, barcode and
// price; products that share a variantGroup are shown as one. Its `name` is
// already the full one ("Polo shirt (Red, L)"), so carts, receipts and
// searches need nothing from here. This file only groups and sorts them.

import type { Product } from './api'

export interface VariantDraft {
  size: string
  colour: string
}

const clean = (s: string) => s.trim().split(/\s+/).join(' ')
export const variantKey = (size: string, colour: string) => `${size.toLowerCase()}|${colour.toLowerCase()}`

/** "Red, L", "Black, size 42" — the Go VariantLabel twin. */
export function variantLabel(size: string, colour: string): string {
  const s = /^\d/.test(size) ? `size ${size}` : size
  return [colour, s].filter(Boolean).join(', ')
}

/** The name a new size/colour gets: "Polo shirt (Red, L)". */
export function variantFullName(name: string, size: string, colour: string): string {
  const l = variantLabel(size, colour)
  return l ? `${name} (${l})` : name
}

export const labelOf = (p: Product) => variantLabel(p.variantSize ?? '', p.variantColour ?? '')

const LETTERS = ['xxxs', 'xxs', 'xs', 's', 'm', 'l', 'xl', 'xxl', 'xxxl', 'xxxxl']
function sizeRank(s: string): [number, number, string] {
  const t = s.toLowerCase().replace(/^(\d)xl$/, (_, n) => 'x'.repeat(Number(n)) + 'l')
  const i = LETTERS.indexOf(t)
  if (i >= 0) return [0, i, t]
  const n = parseFloat(t)
  return Number.isNaN(n) ? [2, 0, t] : [1, n, t]
}

/** S before M before XL, 9 before 10, then by letter. */
export function compareSizes(a: string, b: string): number {
  const x = sizeRank(a)
  const y = sizeRank(b)
  return x[0] - y[0] || x[1] - y[1] || x[2].localeCompare(y[2])
}

export function compareVariants(a: Product, b: Product): number {
  return (a.variantColour ?? '').localeCompare(b.variantColour ?? '') || compareSizes(a.variantSize ?? '', b.variantSize ?? '')
}

/** What the till and Inventory list: one product, or one product in
 *  several sizes and colours. */
export interface ShelfItem {
  key: string
  name: string
  /** One row for an ordinary product, every size/colour for a grouped one. */
  items: Product[]
  grouped: boolean
}

/** The shared name. If two tills disagree for a moment (a rename still on
 *  its way), the newest edit wins. */
export function sharedName(items: Product[]): string {
  const p = items.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a))
  return p.variantName || p.name
}

/**
 * Groups a filtered, sorted product list. A group sits where its first
 * match sits and holds ALL its rows from `all`, so a search for "polo red"
 * still opens every size. When a search leaves exactly one of them, that
 * one is listed by itself and a tap sells it.
 */
export function shelfItems(filtered: Product[], all: Product[], searching = false): ShelfItem[] {
  const matches = new Map<string, number>()
  const members = new Map<string, Product[]>()
  for (const p of filtered) if (p.variantGroup) matches.set(p.variantGroup, (matches.get(p.variantGroup) ?? 0) + 1)
  for (const p of all) {
    if (!p.variantGroup || !matches.has(p.variantGroup)) continue
    const list = members.get(p.variantGroup)
    if (list) list.push(p)
    else members.set(p.variantGroup, [p])
  }
  const out: ShelfItem[] = []
  const done = new Set<string>()
  for (const p of filtered) {
    const g = p.variantGroup
    const items = g ? members.get(g) ?? [p] : [p]
    if (!g || items.length === 1 || (searching && matches.get(g) === 1)) {
      out.push({ key: `p${p.id}`, name: p.name, items: [p], grouped: false })
      continue
    }
    if (done.has(g)) continue
    done.add(g)
    out.push({ key: g, name: sharedName(items), items: [...items].sort(compareVariants), grouped: true })
  }
  return out
}

/** Lowest and highest price in a group. */
export function priceRange(items: Product[]): [number, number] {
  const prices = items.map((p) => p.priceCents)
  return [Math.min(...prices), Math.max(...prices)]
}

export const isOut = (p: Product) => p.trackStock && p.stockQtyMilli <= 0

/** Total on the shelf, or null when nothing in the group is counted. */
export function groupStockMilli(items: Product[]): number | null {
  const counted = items.filter((p) => p.trackStock)
  return counted.length ? counted.reduce((n, p) => n + p.stockQtyMilli, 0) : null
}

/** Distinct values, first spelling kept. */
export function distinct(values: string[]): string[] {
  const seen = new Set<string>()
  return values.filter((v) => {
    const k = v.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/** What the owner typed in the sizes or colours box: "S, M, L" or a run of
 *  numbers, "36-45". */
export function parseChoices(text: string, max: number): string[] {
  const out: string[] = []
  for (const raw of text.split(/[,;\n]+/)) {
    const t = clean(raw)
    if (!t) continue
    const run = /^(\d{1,3})\s*(?:-|–|to)\s*(\d{1,3})$/i.exec(t)
    if (run) {
      const from = Number(run[1])
      const to = Number(run[2])
      if (to > from && to - from <= 40) {
        for (let n = from; n <= to; n++) out.push(String(n))
        continue
      }
    }
    out.push([...t].slice(0, max).join(''))
  }
  return distinct(out)
}

/** Every size in every colour. One side may be empty. */
export function combine(sizes: string[], colours: string[]): VariantDraft[] {
  if (sizes.length === 0 && colours.length === 0) return []
  const out: VariantDraft[] = []
  for (const colour of colours.length ? colours : ['']) {
    for (const size of sizes.length ? sizes : ['']) out.push({ size, colour })
  }
  return out
}
