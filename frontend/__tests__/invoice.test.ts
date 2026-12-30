// @vitest-environment jsdom
// v1.19 stock from an invoice photo: matching, cost sums, what needs a look,
// and the demo's whole path from reading to stock.
import { beforeEach, describe, expect, it } from 'vitest'
import {
  costFromTotal, defaultVatSave, Draft, draftFrom, itemNameKey, lineMath, lineState, matchLine, matchSupplier, nameParts, nameScore, rematch, totalsAgree,
} from '../src/lib/invoice'
import type { InvoiceReading, InvoiceReadLine, Product, PurchaseOrder } from '../src/lib/api'
import { demoRequest, resetDemo } from '../src/demo/backend'

const product = (id: number, name: string, extra: Partial<Product> = {}): Product => ({
  id, sku: `S${id}`, barcode: '', name, categoryId: 1, categoryName: '', priceCents: 20000, costCents: 0,
  stockQtyMilli: 0, trackStock: true, active: true, updatedAt: '', ...extra,
})
const read = (description: string, extra: Partial<InvoiceReadLine> = {}): InvoiceReadLine => ({
  description, barcode: '', qtyMilli: 2000, packSize: 1, costCents: 10000, totalCents: 20000, vatPercent: -1, unsure: false, ...extra,
})

describe('names', () => {
  it('reads sizes the same way however they are written', () => {
    expect(nameParts('KABRAS SUGAR 1 KG PKT')).toEqual({ sizes: ['1000g'], words: ['kabras', 'sugar'] })
    expect(nameParts('Sugar 1000g').sizes).toEqual(['1000g'])
    expect(nameParts('Soda 24X500ML').sizes).toEqual(['500ml'])
    expect(nameParts('Soda 1/2 L').sizes).toEqual(['500ml'])
    expect(nameParts('Oil 1.5ltr').sizes).toEqual(['1500ml'])
  })
  it('never treats two sizes as one product', () => {
    expect(nameScore('Kabras Sugar 1kg', 'Kabras Sugar 2kg')).toBe(0)
    expect(nameScore('KABRAS SUGAR 1KG', 'Kabras Sugar 1 kg')).toBe(1)
  })
  it('forgives short forms and one misread letter, never a number', () => {
    expect(nameScore('CHOC DIGESTIVE', 'Chocolate Digestive')).toBeGreaterThan(0.8)
    expect(nameScore('KABRAS SUQAR 1KG', 'Kabras Sugar 1kg')).toBeGreaterThan(0.8)
    expect(nameScore('Battery 9V2', 'Battery 9V1')).toBeLessThan(0.6)
  })
})

describe('matching a line', () => {
  const shop = [product(1, 'Kabras Sugar 1kg'), product(2, 'Kabras Sugar 2kg'), product(3, 'Blue Band 500g', { barcode: '6161100000018' }), product(4, 'Old Soap', { active: false })]
  it('is sure only for a barcode, the same name or wording confirmed before', () => {
    expect(matchLine(read('xyz', { barcode: '6161100000018' }), shop, [], [])).toEqual({ productId: 3, level: 'sure', packSize: 1 })
    expect(matchLine(read('kabras  SUGAR 1KG'), shop, [], [])).toMatchObject({ productId: 1, level: 'sure' })
    expect(matchLine(read('KBR SGR X1'), shop, [], [{ name: 'kbr sgr x1', productId: 2, packSize: 10 }])).toEqual({ productId: 2, level: 'sure', packSize: 10 })
    expect(matchLine(read('Sugar Kabras 1000 gms'), shop, [], [])).toMatchObject({ productId: 1, level: 'maybe' })
  })
  it('uses a pack barcode with its size, and trusts the paper over memory for pack size', () => {
    const unit = { id: 9, productId: 1, name: 'Bale', factorMilli: 20000, barcode: '6161100000025', priceCents: 0, active: true }
    expect(matchLine(read('?', { barcode: '6161100000025' }), shop, [unit], [])).toEqual({ productId: 1, level: 'sure', packSize: 20 })
    expect(matchLine(read('a b', { packSize: 24 }), shop, [], [{ name: 'a b', productId: 1, packSize: 12 }])).toMatchObject({ packSize: 24 })
  })
  it('does not guess between two equally good products, or an archived one', () => {
    expect(matchLine(read('Kabras Sugar'), shop, [], []).level).toBe('none')
    expect(matchLine(read('Old Soap'), shop, [], []).level).toBe('none')
  })
  it('tells sizes and colours of one product apart', () => {
    const polo = ['Red, M', 'Red, L', 'Red, XL', 'Blue, L'].map((v, i) => product(10 + i, `Polo shirt (${v})`))
    const shoe = ['41', '42'].map((v, i) => product(20 + i, `Canvas shoe (Black, ${v})`))
    expect(matchLine(read('POLO SHIRT RED L'), polo, [], [])).toMatchObject({ productId: 11, level: 'maybe' })
    expect(matchLine(read('Polo shirt blue'), polo, [], []).level).not.toBe('sure')
    expect(matchLine(read('Polo shirt'), polo, [], []).level).toBe('none')
    expect(matchLine(read('CANVAS SHOE BLACK 42'), shoe, [], [])).toMatchObject({ productId: 21, level: 'maybe' })
    expect(matchLine(read('CANVAS SHOE BLACK 43'), shoe, [], []).level).toBe('none')
  })
  it('finds the supplier by name, phone or the name without "Ltd"', () => {
    const sup = [{ id: 5, name: 'Mwangi Wholesalers', phone: '0722 000 111', active: true }, { id: 6, name: 'Kim Traders', phone: '', active: true }]
    expect(matchSupplier({ supplierName: 'MWANGI WHOLESALERS LTD', supplierPhone: '' }, sup)).toBe(5)
    expect(matchSupplier({ supplierName: 'M.W.', supplierPhone: '+254722000111' }, sup)).toBe(5)
    expect(matchSupplier({ supplierName: 'Somebody Else', supplierPhone: '' }, sup)).toBe(0)
    expect(matchSupplier({ supplierName: '', supplierPhone: '' }, sup)).toBe(0)
  })
})

describe('sums and warnings', () => {
  const p = product(1, 'Kabras Sugar 1kg', { costCents: 7500 })
  const draft = (extra: Partial<Draft> = {}): Draft => ({
    ...draftFrom(read('KABRAS SUGAR 1KG', { packSize: 20, costCents: 150000, totalCents: 300000 }), { productId: 1, level: 'sure', packSize: 20 }), ...extra,
  })
  it('turns cartons into pieces', () => {
    expect(lineMath(draft(), 'printed', p)).toMatchObject({ baseMilli: 40000, savedCents: 300000, eachCents: 7500 })
    expect(lineState(draft(), lineMath(draft(), 'printed', p), p)).toEqual({ missing: [], look: [], ready: true })
  })
  it("adds or takes out VAT at the paper's rate, then the product's", () => {
    const one = draft({ pack: '1', cost: '116', qty: '1' })
    expect(lineMath(one, 'remove', p)!.savedCents).toBe(10000)
    expect(lineMath({ ...one, vatPercent: 0 }, 'remove', p)!.savedCents).toBe(11600)
    expect(lineMath(one, 'remove', { ...p, vatRate: 0 })!.savedCents).toBe(11600)
    expect(lineMath({ ...one, cost: '100' }, 'add', p)!.savedCents).toBe(11600)
    expect([defaultVatSave('added', false), defaultVatSave('included', true), defaultVatSave('added', true), defaultVatSave('none', true)])
      .toEqual(['add', 'remove', 'printed', 'printed'])
  })
  it('stops for a price ten times the usual until the owner says yes', () => {
    const d = draft({ cost: '15000', printedTotalCents: 0 })
    const st = lineState(d, lineMath(d, 'printed', p), p)
    expect(st.ready).toBe(false)
    expect(st.look[0]).toContain('You usually pay')
    expect(lineState({ ...d, checked: true }, lineMath(d, 'printed', p), p).ready).toBe(true)
  })
  it('stops for hard-to-read lines, likely matches and sums that disagree', () => {
    for (const d of [draft({ unsure: true }), draft({ level: 'maybe' }), draft({ printedTotalCents: 270000 })]) {
      expect(lineState(d, lineMath(d, 'printed', p), p).ready).toBe(false)
    }
    expect(costFromTotal(draft({ printedTotalCents: 270000 }))).toBe('1350')
  })
  it('a "yes" never covers something missing', () => {
    for (const d of [draft({ qty: '' }), draft({ cost: '' }), draft({ pack: '0' }), draft({ kind: '' }), draft({ kind: 'new', newPrice: '' }), draft({ qty: '1.5', pack: '1' })]) {
      const st = lineState({ ...d, checked: true }, lineMath(d, 'printed', p), d.kind === 'product' ? p : undefined)
      expect(st.ready).toBe(false)
      expect(st.missing.length).toBeGreaterThan(0)
    }
    const kg = draft({ kind: 'new', newPrice: '80', newUnit: 'kg', qty: '1.5', pack: '1' })
    expect(lineState(kg, lineMath(kg, 'printed'), undefined).missing).toEqual([])
  })
  it('matches again for a new supplier but leaves what the owner chose', () => {
    const learned = [{ name: 'kbr', productId: 1, packSize: 6 }]
    const open = draftFrom(read('KBR'), { productId: 0, level: 'none', packSize: 1 })
    expect(rematch(open, [p], [], learned)).toMatchObject({ kind: 'product', productId: 1, pack: '6' })
    expect(rematch({ ...open, kind: 'skip' }, [p], [], learned).kind).toBe('skip')
    expect(rematch({ ...open, kind: 'new' }, [p], [], learned).kind).toBe('new')
  })
  it("compares with whichever total the paper shows", () => {
    expect(totalsAgree(100000, 2, { subtotalCents: 0, vatCents: 16000, totalCents: 116000 })).toBe(true)
    expect(totalsAgree(90000, 2, { subtotalCents: 100000, vatCents: 0, totalCents: 100000 })).toBe(false)
    expect(totalsAgree(90000, 2, { subtotalCents: 0, vatCents: 0, totalCents: 0 })).toBeNull()
  })
  it('remembers wording the way the server does', () => {
    expect(itemNameKey('  M-ONE \t CTN ')).toBe('m-one ctn')
  })
})

describe('demo', () => {
  beforeEach(async () => {
    localStorage.clear()
    resetDemo()
    const res = await demoRequest<{ token: string }>('POST', '/api/v1/auth/login', { username: 'admin', password: '0000' })
    localStorage.setItem('pos_token', res.token)
  })
  it('adds stock once', async () => {
    const stock = async () => (await demoRequest<Product[]>('GET', '/api/v1/products')).reduce((a, p) => a + p.stockQtyMilli, 0)
    const before = await stock()
    expect(await demoRequest('GET', '/api/v1/stock-invoices/ready')).toEqual({ online: false })
    const products = await demoRequest<Product[]>('GET', '/api/v1/products')
    const mine = products.find((x) => x.active && x.trackStock && !x.isGiftCard && !x.trackBatches && (x.unit ?? 'pc') === 'pc')!
    const r: Pick<InvoiceReading, 'invoiceNo' | 'lines'> = {
      invoiceNo: 'NW-1', lines: [read(mine.name.toUpperCase()), read('Gift Bags, Medium', { packSize: 12, totalCents: 120000 })],
    }
    const lines = r.lines.map((l) => {
      const m = matchLine(l, products, [], [])
      return {
        invoiceName: l.description, productId: m.productId, qtyMilli: l.qtyMilli, packSize: l.packSize, totalCents: l.totalCents, expiryDate: '', batchNo: '',
        ...(m.productId ? {} : { newProduct: { name: l.description, barcode: '', priceCents: 9000, categoryId: 0, unit: 'pc' } }),
      }
    })
    const body = { clientUuid: 'demo-1', supplierId: 1, supplierName: '', supplierPhone: '', invoiceNo: r.invoiceNo, invoiceDate: '', allowDuplicate: false, lines }
    const po = await demoRequest<PurchaseOrder>('POST', '/api/v1/stock-invoices', body)
    expect(po.status).toBe('RECEIVED')
    const added = lines.reduce((a, l) => a + l.qtyMilli * l.packSize, 0)
    expect(await stock()).toBe(before + added)
    await demoRequest('POST', '/api/v1/stock-invoices', body)
    expect(await stock()).toBe(before + added)
    await expect(demoRequest('POST', '/api/v1/stock-invoices', { ...body, clientUuid: 'demo-2' })).rejects.toMatchObject({ status: 409 })
    const names = await demoRequest<unknown[]>('GET', '/api/v1/suppliers/1/item-names')
    expect(names).toHaveLength(lines.length)
  })
})
