// @vitest-environment jsdom
// v1.15 shop-scale labels (mirror of internal/scale) and the demo's
// /scale routes and settings checks.
import { beforeEach, describe, expect, it } from 'vitest'
import {
  checkDigitOK, findScaleLabel, formatError, itemCodeMatches, labelQtyMilli, matchLabel, parseFormats, useScale,
  type ScaleConfig,
} from '../src/lib/scaleLabels'
import { demoRequest, resetDemo } from '../src/demo/backend'
import type { Product } from '../src/lib/api'

type Any = Record<string, any>

/** Twelve digits plus the right check digit. */
const gtin = (s: string) => {
  for (let d = 0; d <= 9; d++) if (checkDigitOK(s + d)) return s + d
  throw new Error(s)
}

const prod = (over: Partial<Product>): Product => ({
  id: 1, sku: 'X', barcode: '', name: 'Beef', categoryId: 1, categoryName: '', imageUrl: '',
  priceCents: 70000, costCents: 0, stockQtyMilli: 10000, trackStock: true, active: true, isGiftCard: false,
  unit: 'kg', allowFraction: true, ...over,
} as Product)

const cfg: ScaleConfig = { labelsEnabled: true, formats: ['21IIIIIWWWWWC', '22IIIIIPPPPPC'], priceDecimals: 0, scaleSet: false }

beforeEach(() => localStorage.clear())

describe('scale label formats', () => {
  it('accepts shop formats and refuses ones that would misread', () => {
    for (const f of ['21IIIIIWWWWWC', '22IIIIIPPPPPC', '2XIIIIIWWWWWC', '20IIIIPPPP']) expect(formatError(f)).toBeNull()
    for (const f of ['IIIIIIWWWWWWC', '21IIIIICWWWWW', '21IIWIIWWWWWC', '21IIIIIWWPPPC', '21PPPPPPPPPPC', '21IIIII-WWWWC', '21IIW']) {
      expect(formatError(f)).not.toBeNull()
    }
    expect(parseFormats('21iiiiiwwwwwc, 22IIIIIPPPPPC')).toEqual({ formats: ['21IIIIIWWWWWC', '22IIIIIPPPPPC'], error: null })
    expect(parseFormats('').formats).toEqual([])
  })
  it('checks GTIN check digits', () => {
    for (const c of ['4006381333931', '5901234123457', '96385074', '036000291452']) expect(checkDigitOK(c)).toBe(true)
    expect(checkDigitOK('4006381333932')).toBe(false)
  })
})

describe('reading labels', () => {
  it('reads weight and price labels like the server', () => {
    const w = gtin('210012301234')
    expect(matchLabel(cfg.formats, w, 0)).toEqual({ format: '21IIIIIWWWWWC', itemCode: '00123', kind: 'weight', value: 1234 })
    const misread = w.slice(0, 8) + '9' + w.slice(9)
    expect(matchLabel(cfg.formats, misread, 0)).toBeNull()
    const p = gtin('220004500450')
    expect(matchLabel(cfg.formats, p, 0)?.value).toBe(45000)
    expect(matchLabel(cfg.formats, p, 2)?.value).toBe(450)
    expect(matchLabel(cfg.formats, '5901234123457', 0)).toBeNull()
    expect(matchLabel(cfg.formats, gtin('210012300000'), 0)).toBeNull()
  })
  it('turns a label into a quantity', () => {
    expect(itemCodeMatches('00123', '123')).toBe(true)
    expect(itemCodeMatches('00123', '1234')).toBe(false)
    expect(itemCodeMatches('00123', 'SKU-123')).toBe(false)
    const w = { format: '', itemCode: '1', kind: 'weight' as const, value: 1234 }
    expect(labelQtyMilli(w, { unit: 'kg', priceCents: 70000, allowFraction: true })).toBe(1234)
    expect(labelQtyMilli(w, { unit: 'g', priceCents: 70, allowFraction: true })).toBe(1234000)
    expect(labelQtyMilli(w, { unit: 'pc', priceCents: 5000, allowFraction: false })).toMatch(/whole units/)
    const pr = { format: '', itemCode: '1', kind: 'price' as const, value: 45000 }
    expect(labelQtyMilli(pr, { unit: 'kg', priceCents: 70000, allowFraction: true })).toBe(643)
    expect(labelQtyMilli({ ...pr, value: 15000 }, { unit: 'pc', priceCents: 5000, allowFraction: false })).toBe(3000)
    expect(labelQtyMilli(pr, { unit: 'kg', priceCents: 0, allowFraction: true })).toMatch(/no price/)
  })
  it('finds the product on the till, barcode before SKU', () => {
    const beef = prod({ id: 1, barcode: '123' })
    const bread = prod({ id: 2, name: 'Bread', sku: '00045', unit: 'pc', allowFraction: false, priceCents: 5000 })
    const hit = findScaleLabel([beef, bread], cfg, gtin('210012301234')) as Any
    expect(hit.product.id).toBe(1)
    expect(hit.qtyMilli).toBe(1234)
    expect((findScaleLabel([beef, bread], cfg, gtin('220004500150')) as Any).qtyMilli).toBe(3000)
    expect((findScaleLabel([beef, bread], cfg, gtin('220004500160')) as Any).error).toMatch(/whole units/)
    expect((findScaleLabel([beef, bread], cfg, gtin('210099901000')) as Any).error).toMatch(/No product/)
    const goat = prod({ id: 3, name: 'Goat', barcode: '0123' })
    expect((findScaleLabel([beef, goat], cfg, gtin('210012301234')) as Any).error).toMatch(/Two products/)
    expect(findScaleLabel([beef], { ...cfg, labelsEnabled: false }, gtin('210012301234'))).toBeNull()
    expect(findScaleLabel([beef], cfg, '5901234123457')).toBeNull()
  })
  it('keeps the settings for a till that starts offline', () => {
    useScale.getState().set(cfg)
    expect(JSON.parse(localStorage.getItem('pos_scale_cfg') || 'null')).toEqual(cfg)
    useScale.getState().set(null)
    expect(localStorage.getItem('pos_scale_cfg')).toBeNull()
  })
})

describe('demo scale routes', () => {
  const login = async () => {
    resetDemo()
    const res = await demoRequest<{ token: string }>('POST', '/api/v1/auth/login', { username: 'admin', password: '0000' })
    localStorage.setItem('pos_token', res.token)
  }
  it('reads labels once they are on, and checks the settings', async () => {
    await login()
    const products = await demoRequest<Any[]>('GET', '/api/v1/products')
    const weighed = products.find((p) => p.allowFraction)!
    // The weighed good's SKU is not digits, so give it a scale PLU barcode.
    await demoRequest('PUT', `/api/v1/products/${weighed.id}`, { ...weighed, barcode: '601' })
    const code = gtin('210060101500') // 1.5 kg
    await expect(demoRequest('GET', `/api/v1/scale/label?code=${code}`)).rejects.toMatchObject({ status: 404 })
    await expect(demoRequest('PUT', '/api/v1/settings', { values: { scale_port: '/etc/passwd' } })).rejects.toMatchObject({ status: 400 })
    await expect(demoRequest('PUT', '/api/v1/settings', { values: { scale_label_formats: 'IIIIIIWWWWWWC' } })).rejects.toMatchObject({ status: 400 })
    await demoRequest('PUT', '/api/v1/settings', { values: { scale_labels_enabled: 'true', scale_port: 'COM3' } })
    const c = await demoRequest<Any>('GET', '/api/v1/scale/config')
    expect(c).toMatchObject({ labelsEnabled: true, scaleSet: true, priceDecimals: 0 })
    const r = await demoRequest<Any>('GET', `/api/v1/scale/label?code=${code}`)
    expect(r).toMatchObject({ productId: weighed.id, kind: 'weight', qtyMilli: 1500 })
    const w = await demoRequest<Any>('GET', '/api/v1/scale/read')
    expect(w.weightMilli).toBeGreaterThan(0)
  })
  it('says when no scale is wired to the till', async () => {
    await login()
    await expect(demoRequest('GET', '/api/v1/scale/read')).rejects.toMatchObject({ status: 422 })
  })
})
