import { create } from 'zustand'
import { Product, ProductUnit } from '../lib/api'
import { cartTotals } from '../lib/money'
import { MAX_QTY_MILLI } from '../lib/qty'
import { tierPriceCents } from '../lib/pricing'
import { useBranding } from './branding'
import { useAuth } from './auth'

export interface CartLine {
  productId: number
  name: string
  sku: string
  unitPriceCents: number
  /** v1.8.0: integer milli-units (1000 = one unit). */
  qtyMilli: number
  trackStock: boolean
  stockQtyMilli: number
  /** v1.11: the product's VAT percent (undefined = the shop rate) */
  vatRate?: number
  /** v1.15 packs: set when the line is sold as a pack. qtyMilli then
   *  counts packs and unitPriceCents is the pack price. */
  unitId?: number
  unitName?: string
  unitFactorMilli?: number
}

/** Same product, same pack (0 = pieces). */
function sameLine(l: CartLine, productId: number, unitId?: number): boolean {
  return l.productId === productId && (l.unitId ?? 0) === (unitId ?? 0)
}

interface CartState {
  lines: CartLine[]
  customerName: string
  note: string
  /** v1.6.3 price tier of the customer on this sale ('retail' = walk-in). */
  priceTier: 'retail' | 'wholesale'
  add: (p: Product, qtyMilli?: number, unit?: ProductUnit) => void
  /** qtyMilli <= 0 removes the line. unitId picks the pack line. */
  setQty: (productId: number, qtyMilli: number, unitId?: number) => void
  remove: (productId: number, unitId?: number) => void
  /** v1.15: sell a line as a different pack (or as pieces), same count. */
  setUnit: (productId: number, fromUnitId: number | undefined, p: Product, unit?: ProductUnit) => void
  /** v1.19: swap a line to another size/colour, same count (up to what is
   *  on the shelf), at that one's own price. */
  setVariant: (fromProductId: number, to: Product) => void
  /** Cashier price override (payments.override_price) — writes the unit
   *  price back to the line so totals and the charge amount follow. */
  setUnitPrice: (productId: number, unitPriceCents: number) => void
  /** v1.6.3 wholesale tier — the price tier of the customer attached to
   *  this sale ('retail' = walk-in default). `byId` (product id → catalog
   *  row) reprices lines that still sit at a catalog price; lines the
   *  cashier manually re-priced keep their price. */
  setPriceTier: (tier: 'retail' | 'wholesale', byId?: Map<number, Product>) => void
  clear: () => void
  setCustomerName: (v: string) => void
  setNote: (v: string) => void
  totals: () => { subtotal: number; tax: number; total: number; count: number; byRate?: { rate: number; taxCents: number; grossCents: number }[] }
}

// The cart survives a full page reload in-session (sessionStorage): the 401
// interceptor hard-navigates to /login when a 12h JWT expires mid-sale, and
// a cashier who re-scans an entire basket because of an expired token WILL
// mis-scan something. Session-scoped storage means closing the tab still
// starts clean; login clears it when the USER changed (no cross-staff leaks).
const CART_KEY = 'pos_cart_session'
type PersistedCart = { lines: CartLine[]; customerName: string; note: string; priceTier: 'retail' | 'wholesale'; userId: number | null }

function loadPersistedCart(): PersistedCart {
  try {
    const raw = sessionStorage.getItem(CART_KEY)
    if (raw) {
      const p = JSON.parse(raw) as PersistedCart
      if (Array.isArray(p.lines))
        return {
          ...p,
          priceTier: p.priceTier === 'wholesale' ? 'wholesale' : 'retail',
          lines: p.lines.filter((l) => l && typeof l.productId === 'number'),
        }
    }
  } catch {
    /* corrupt storage = fresh cart */
  }
  return { lines: [], customerName: '', note: '', priceTier: 'retail', userId: null }
}

function writePersistedCart(s: { lines: CartLine[]; customerName: string; note: string; priceTier: 'retail' | 'wholesale' }) {
  try {
    sessionStorage.setItem(
      CART_KEY,
      JSON.stringify({ ...s, userId: useAuth.getState().user?.id ?? null } satisfies PersistedCart),
    )
  } catch {
    /* private mode quota — cart still works in memory */
  }
}

const persisted = loadPersistedCart()

export const useCart = create<CartState>((set, get) => ({
  lines: persisted.lines,
  customerName: persisted.customerName,
  note: persisted.note,
  priceTier: persisted.priceTier,
  add: (p, qtyMilli = 1000, unit) =>
    set((s) => {
      const existing = s.lines.find((l) => sameLine(l, p.id, unit?.id))
      if (existing) {
        return {
          lines: s.lines.map((l) =>
            sameLine(l, p.id, unit?.id)
              ? { ...l, qtyMilli: Math.min(MAX_QTY_MILLI, l.qtyMilli + qtyMilli) }
              : l,
          ),
        }
      }
      if (unit) {
        // A pack line: whole packs at the pack price.
        return {
          lines: [
            ...s.lines,
            {
              productId: p.id,
              name: p.name,
              sku: p.sku,
              unitPriceCents: unit.priceCents,
              qtyMilli: Math.max(1000, Math.round(qtyMilli / 1000) * 1000),
              trackStock: p.trackStock,
              stockQtyMilli: p.stockQtyMilli,
              vatRate: p.vatRate,
              unitId: unit.id,
              unitName: unit.name,
              unitFactorMilli: unit.factorMilli,
            },
          ],
        }
      }
      return {
        lines: [
          ...s.lines,
          {
            productId: p.id,
            name: p.name,
            sku: p.sku,
            unitPriceCents: p.priceCents,
            qtyMilli: Math.min(MAX_QTY_MILLI, Math.max(0, qtyMilli)),
            trackStock: p.trackStock,
            stockQtyMilli: p.stockQtyMilli,
            vatRate: p.vatRate,
          },
        ],
      }
    }),
  setQty: (productId, qtyMilli, unitId) =>
    set((s) => ({
      lines:
        qtyMilli <= 0
          ? s.lines.filter((l) => !sameLine(l, productId, unitId))
          : s.lines.map((l) => (sameLine(l, productId, unitId) ? { ...l, qtyMilli: l.unitId ? Math.max(1000, Math.round(qtyMilli / 1000) * 1000) : qtyMilli } : l)),
    })),
  remove: (productId, unitId) => set((s) => ({ lines: s.lines.filter((l) => !sameLine(l, productId, unitId)) })),
  setUnit: (productId, fromUnitId, p, unit) => {
    const line = get().lines.find((l) => sameLine(l, productId, fromUnitId))
    if (!line || (line.unitId ?? 0) === (unit?.id ?? 0)) return
    const count = Math.max(1000, Math.round(line.qtyMilli / 1000) * 1000)
    get().remove(productId, fromUnitId)
    get().add(p, count, unit)
  },
  setVariant: (fromProductId, to) =>
    set((s) => {
      const from = s.lines.find((l) => sameLine(l, fromProductId))
      if (!from || fromProductId === to.id) return {}
      const there = s.lines.find((l) => sameLine(l, to.id))
      const want = from.qtyMilli + (there?.qtyMilli ?? 0)
      const next: CartLine = {
        productId: to.id,
        name: to.name,
        sku: to.sku,
        unitPriceCents: there?.unitPriceCents ?? tierPriceCents(to, s.priceTier),
        qtyMilli: to.trackStock ? Math.max(1000, Math.min(want, to.stockQtyMilli)) : want,
        trackStock: to.trackStock,
        stockQtyMilli: to.stockQtyMilli,
        vatRate: to.vatRate,
      }
      return { lines: s.lines.filter((l) => l !== there).map((l) => (l === from ? next : l)) }
    }),
  // A pack's price is fixed; only a pieces line takes an override.
  setUnitPrice: (productId, unitPriceCents) =>
    set((s) => ({
      lines: s.lines.map((l) =>
        sameLine(l, productId, undefined) ? { ...l, unitPriceCents: Math.max(0, Math.round(unitPriceCents)) } : l,
      ),
    })),
  // v1.6.3: picking/clearing a customer flips the sale's tier. Only lines
  // still priced at a CATALOG price follow the tier (a wholesale pick
  // moves retail-priced lines to the wholesale price; going back to retail
  // moves wholesale-priced lines down) — a manually overridden price is
  // never touched. tierPriceCents is the single pricing rule.
  setPriceTier: (tier, byId) =>
    set((s) => {
      if (s.priceTier === tier) return { priceTier: tier }
      const lines = byId
        ? s.lines.map((l) => {
            const p = byId.get(l.productId)
            if (!p || l.unitId) return l
            const target = tierPriceCents(p, tier)
            const untouched =
              tier === 'wholesale'
                ? l.unitPriceCents === p.priceCents
                : l.unitPriceCents === tierPriceCents(p, 'wholesale')
            return untouched && target !== l.unitPriceCents ? { ...l, unitPriceCents: target } : l
          })
        : s.lines
      return { priceTier: tier, lines }
    }),
  clear: () => set({ lines: [], customerName: '', note: '', priceTier: 'retail' }),
  setCustomerName: (v) => set({ customerName: v }),
  setNote: (v) => set({ note: v }),
  totals: () => {
    const b = useBranding.getState().branding
    const t = cartTotals(
      get().lines.map((l) => ({ qtyMilli: l.qtyMilli, unitPriceCents: l.unitPriceCents, vatRate: l.vatRate })),
      b.tax_percent,
      b.tax_included,
    )
    // v1.8.0: the count is in UNITS again (sum of milli / 1000) and can be
    // fractional for weighed lines (0.5 kg) — keep the number as-is.
    return { ...t, count: get().lines.reduce((n, l) => n + l.qtyMilli, 0) / 1000 }
  },
}))

// Persist on every change + reset when the signed-in user changes.
useCart.subscribe((s) => writePersistedCart(s))

/** Called by the auth store on login/PIN and logout. Same user → the cart
 *  (and an in-flight sale) survives an expired-token reload; a different
 *  user starts clean — nobody sells another cashier's basket. */
export function cartResetForUser(userId: number | null) {
  const p = loadPersistedCart()
  if (p.userId !== null && p.userId !== userId) {
    useCart.getState().clear()
    try {
      sessionStorage.removeItem(CART_KEY)
    } catch {
      /* ignore */
    }
    return
  }
  if (userId === null) {
    useCart.getState().clear()
    try {
      sessionStorage.removeItem(CART_KEY)
    } catch {
      /* ignore */
    }
  }
}
