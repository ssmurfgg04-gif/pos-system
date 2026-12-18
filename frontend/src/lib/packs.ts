// packs.ts — v1.15 packs and pieces (mirror of internal/services/product_units.go).
//
// A pack line keeps the cart's usual shape: qtyMilli counts PACKS
// (2000 = 2 crates) and unitPriceCents is the pack price, so the cart's
// totals need no special case. The server stores the base quantity
// (packs × factor) so stock, returns and KRA stay in the product's unit.

import type { OrderItem, Product, ProductUnit } from './api'
import { MILLI, fmtQty } from './qty'

/** Base milli-units a pack line takes off the shelf. */
export function packBaseMilli(packsMilli: number, factorMilli: number): number {
  return Math.round(packsMilli / MILLI) * factorMilli
}

/** "Crate (24)" — the pack name with how many base units it holds. */
export function packLabel(u: Pick<ProductUnit, 'name' | 'factorMilli'>): string {
  return `${u.name} (${fmtQty(u.factorMilli)})`
}

/** How a sale line's quantity reads on a receipt: "2 × Crate (24)" for a
 *  pack line, the plain quantity otherwise. */
export function itemQtyLabel(it: Pick<OrderItem, 'qtyMilli' | 'unitName' | 'unitFactorMilli' | 'unitQtyMilli'>): string {
  if (it.unitName && it.unitFactorMilli && it.unitQtyMilli) {
    return `${fmtQty(it.unitQtyMilli)} × ${packLabel({ name: it.unitName, factorMilli: it.unitFactorMilli })}`
  }
  return fmtQty(it.qtyMilli)
}

/** A scanned code: a product's own barcode first, then a pack's. */
export function findByBarcode(
  products: Product[],
  units: ProductUnit[],
  code: string,
): { product: Product; unit?: ProductUnit } | null {
  if (!code) return null
  const p = products.find((x) => x.active && x.barcode && x.barcode === code)
  if (p) return { product: p }
  const u = units.find((x) => x.active && x.priceCents > 0 && x.barcode === code)
  if (!u) return null
  const owner = products.find((x) => x.id === u.productId && x.active)
  return owner ? { product: owner, unit: u } : null
}

/** Pack sizes of one product the till can sell. */
export function saleUnitsFor(units: ProductUnit[], productId: number): ProductUnit[] {
  return units.filter((u) => u.productId === productId && u.active && u.priceCents > 0)
}

/** Validate a pack size before saving (the server checks again). */
export function packError(factorMilli: number, allowFraction: boolean | undefined, name: string): string | null {
  if (!name.trim()) return 'Give the pack a name, like Crate or Bale'
  if (!(factorMilli > MILLI)) return 'A pack must hold more than one unit'
  if (!allowFraction && factorMilli % MILLI !== 0) return 'This product is sold in whole units, so a pack must hold a whole number of them'
  return null
}
