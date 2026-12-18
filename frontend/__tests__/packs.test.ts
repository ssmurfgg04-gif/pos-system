// @vitest-environment jsdom
// v1.15 packs and pieces: the pure helpers, the cart and the demo backend.
import { beforeEach, describe, expect, it } from 'vitest'
import { findByBarcode, itemQtyLabel, packBaseMilli, packError, packLabel, saleUnitsFor } from '../src/lib/packs'
import { useCart } from '../src/stores/cart'
import { useBranding } from '../src/stores/branding'
import { demoRequest, resetDemo } from '../src/demo/backend'
import type { Product, ProductUnit } from '../src/lib/api'

type Any = Record<string, any>

const prod = (id: number, opts: Partial<Product> = {}): Product => ({
  id, sku: `SKU-${id}`, barcode: `B${id}`, name: `Soda ${id}`, categoryId: 1, categoryName: 'Cat',
  priceCents: 6000, costCents: 4000, stockQtyMilli: 100_000, trackStock: true, active: true, updatedAt: '',
  ...opts,
})
const crate: ProductUnit = { id: 7, productId: 1, name: 'Crate', factorMilli: 24000, barcode: 'C24', priceCents: 132000, active: true }

beforeEach(() => {
  useCart.getState().clear()
  useBranding.setState({
    branding: {
      app_name: 'Test', store_name: '', brand_color: '#10B981', currency_symbol: 'KES',
      currency_code: 'KES', tax_percent: 16, tax_included: true, payment_mode: 'auto',
      till_number: '', paybill_number: '', mpesa_env: 'mock',
    },
    loaded: true,
  } as any)
})

describe('pack helpers', () => {
  it('converts packs to base units and labels them', () => {
    expect(packBaseMilli(2000, 24000)).toBe(48000)
    expect(packLabel(crate)).toBe('Crate (24)')
    expect(itemQtyLabel({ qtyMilli: 48000, unitName: 'Crate', unitFactorMilli: 24000, unitQtyMilli: 2000 })).toBe('2 × Crate (24)')
    expect(itemQtyLabel({ qtyMilli: 2500 })).toBe('2.5')
  })
  it('finds a product by its own barcode first, then by a pack barcode', () => {
    const products = [prod(1), prod(2, { active: false })]
    expect(findByBarcode(products, [crate], 'B1')?.unit).toBeUndefined()
    expect(findByBarcode(products, [crate], 'C24')?.unit?.id).toBe(7)
    expect(findByBarcode(products, [{ ...crate, priceCents: 0 }], 'C24')).toBeNull()
    expect(findByBarcode(products, [{ ...crate, productId: 2 }], 'C24')).toBeNull()
    expect(saleUnitsFor([crate, { ...crate, id: 8, active: false }], 1)).toHaveLength(1)
  })
  it('checks a pack size before saving', () => {
    expect(packError(24000, false, 'Crate')).toBeNull()
    expect(packError(1000, false, 'Crate')).toMatch(/more than one/)
    expect(packError(2500, false, 'Crate')).toMatch(/whole number/)
    expect(packError(2500, true, 'Bag')).toBeNull()
    expect(packError(24000, false, ' ')).toMatch(/name/)
  })
})

describe('cart pack lines', () => {
  it('keeps crates and bottles as separate lines priced their own way', () => {
    const c = useCart.getState()
    c.add(prod(1), 1000, crate)
    c.add(prod(1), 3000)
    c.add(prod(1), 1000, crate)
    const lines = useCart.getState().lines
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ unitId: 7, qtyMilli: 2000, unitPriceCents: 132000 })
    expect(useCart.getState().totals().total).toBe(2 * 132000 + 3 * 6000)
    c.setQty(1, 1000, 7)
    expect(useCart.getState().lines.find((l) => l.unitId === 7)?.qtyMilli).toBe(1000)
    c.setUnitPrice(1, 1)
    expect(useCart.getState().lines.find((l) => l.unitId === 7)?.unitPriceCents).toBe(132000)
    c.remove(1)
    expect(useCart.getState().lines).toHaveLength(1)
    c.setUnit(1, 7, prod(1), undefined)
    expect(useCart.getState().lines[0]).toMatchObject({ qtyMilli: 1000, unitPriceCents: 6000 })
    expect(useCart.getState().lines[0].unitId).toBeUndefined()
  })
})

describe('demo backend packs', () => {
  it('sells a pack in base units at the pack price and buys by the pack', async () => {
    resetDemo()
    localStorage.clear()
    const res = await demoRequest<{ token: string }>('POST', '/api/v1/auth/login', { username: 'admin', password: '0000' })
    localStorage.setItem('pos_token', res.token)
    const products = await demoRequest<Any[]>('GET', '/api/v1/products')
    const p = products.find((x) => x.trackStock && !x.allowFraction && x.stockQtyMilli >= 4000)!
    const u = await demoRequest<Any>('POST', `/api/v1/products/${p.id}/units`, { name: 'Pair', factorMilli: 2000, barcode: 'PAIR-1', priceCents: p.priceCents * 2 - 100 })
    await expect(demoRequest<Any>('POST', `/api/v1/products/${p.id}/units`, { name: 'Odd', factorMilli: 2500, priceCents: 1 })).rejects.toMatchObject({ status: 400 })
    expect(await demoRequest<Any[]>('GET', '/api/v1/product-units')).toHaveLength(1)
    const o = await demoRequest<Any>('POST', '/api/v1/orders/checkout', {
      items: [{ productId: p.id, qtyMilli: 2000, unitId: u.id }], paymentMethod: 'cash',
    })
    expect(o.items[0]).toMatchObject({ qtyMilli: 4000, unitName: 'Pair', unitQtyMilli: 2000, lineTotalCents: 2 * (p.priceCents * 2 - 100) })
    const after = (await demoRequest<Any[]>('GET', '/api/v1/products')).find((x) => x.id === p.id)!
    expect(after.stockQtyMilli).toBe(p.stockQtyMilli - 4000)
    await expect(demoRequest<Any>('POST', '/api/v1/orders/checkout', {
      items: [{ productId: p.id, qtyMilli: 500, unitId: u.id }], paymentMethod: 'cash',
    })).rejects.toMatchObject({ status: 422 })
    const sups = await demoRequest<Any[]>('GET', '/api/v1/suppliers?search=')
    const sup = sups.find((s) => s.active)
    if (sup) {
      const po = await demoRequest<Any>('POST', '/api/v1/purchase-orders', { supplierId: sup.id, items: [{ productId: p.id, qtyMilli: 3000, costCents: 1000, unitId: u.id }] })
      expect(po.items[0]).toMatchObject({ qtyMilli: 6000, costCents: 500, lineTotalCents: 3000, unitName: 'Pair' })
    }
    await demoRequest<Any>('DELETE', `/api/v1/product-units/${u.id}`)
    expect(await demoRequest<Any[]>('GET', '/api/v1/product-units')).toHaveLength(0)
  })
})
