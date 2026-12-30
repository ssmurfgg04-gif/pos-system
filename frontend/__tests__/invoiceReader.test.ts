// v1.19 the free invoice reader: what happens to a photo before the reading,
// and to the words after it. The words in fixtures/ are what the reader
// really answered for two test photos (e2e reads a real picture end to end).
import { describe, expect, it } from 'vitest'
import { Grey, levelRows, prepare } from '../src/lib/invoicePrep'
import { readPages } from '../src/lib/invoiceReader'
import { packIn, readDate, readInvoiceText, readNumber, Word } from '../src/lib/invoiceText'
import saved from './fixtures/invoice-words.json'

const words = (k: keyof typeof saved): Word[] => (saved[k] as [string, number, number, number, number, number, number][])
  .map(([text, conf, line, x0, y0, x1, y1]) => ({ text, conf, line, x0, y0, x1, y1 }))
/** "2@300 Sugar" puts Sugar at x = 300. One string is one line of print. */
const page = (...rows: [number, string][][]): Word[] => rows.flatMap((r, line) => r.flatMap(([x, t]) => {
  let at = x
  return t.split(' ').map((text) => { const w = { text, conf: 95, line, x0: at, y0: line * 60, x1: at + text.length * 16, y1: line * 60 + 30 }; at = w.x1 + 14; return w })
}))
const brief = (w: Word[]) => readInvoiceText([w])?.lines.map((l) => [l.description, l.qtyMilli / 1000, l.costCents / 100, l.unsure])

describe('figures and dates', () => {
  it('reads money however it is printed', () => {
    for (const [t, v] of [['1,612.00', 1612], ['1.612,00', 1612], ['1.612.00', 1612], ['1,500', 1500], ['250/=', 250], ['Ksh.45.50', 45.5], ['KES1,200.00', 1200], ['2O5.00', 205], ['12', 12]] as const) {
      expect(readNumber(t)[0]).toBe(v)
    }
    expect(readNumber('39500')).toEqual([39500, 395]) // the point may be lost
    for (const t of ['500ml', '2kg', 'A4', '12/12/2026', '-', '1.2345']) expect(readNumber(t)).toEqual([])
  })
  it('reads dates day first and refuses ones that do not exist', () => {
    expect(readDate('Date: 05/12/2026')).toBe('2026-12-05')
    expect(readDate('2026-12-05')).toBe('2026-12-05')
    expect(readDate('5th Dec 2026')).toBe('2026-12-05')
    expect(readDate('31-02-2026')).toBe('')
    expect(readDate('0722 111 222')).toBe('')
  })
  it('sees pieces in a carton', () => {
    expect([packIn('Soda 24x500ml', ''), packIn('Coke 500ml CTN 24', ''), packIn('Sugar 2kg x 12', ''), packIn('Nails 3 inch', ''), packIn('Always Ultra 8s', '')]).toEqual([24, 24, 12, 1, 1])
  })
})

describe('words to items', () => {
  it('reads a ruled table with VAT added at the end', () => {
    const r = readInvoiceText([words('table')])!
    expect(r).toMatchObject({ supplierName: 'Mwangi Wholesalers Ltd', supplierPhone: '0722 271 897', invoiceNo: '65627', invoiceDate: '2026-12-15', subtotalCents: 2043500, vatCents: 326960, totalCents: 2370460, vatMode: 'added' })
    expect(r.lines.map((l) => [l.qtyMilli / 1000, l.costCents / 100, l.unsure])).toEqual([[10, 395, false], [2, 215, false], [21, 410, false], [16, 172, false], [1, 198, false], [29, 155, false]])
    expect(r.lines[4].description).toBe('Pembe Wheat Flour 2kg')
  })
  it('reads a till slip with the name above its figures', () => {
    const r = readInvoiceText([words('slip')])!
    expect(r.lines).toHaveLength(6)
    expect(r.lines.every((l) => !l.unsure && l.qtyMilli * l.costCents === l.totalCents * 1000)).toBe(true)
    expect(r.lines.reduce((a, l) => a + l.totalCents, 0)).toBe(r.totalCents)
  })
  it('marks a line whose sum does not work out, and keeps the rest', () => {
    const head: [number, string][] = [[0, 'Qty'], [200, 'Description'], [900, 'Price'], [1200, 'Amount']]
    const row = (q: string, n: string, p: string, a: string): [number, string][] => [[0, q], [200, n], [900, p], [1200, a]]
    expect(brief(page(head, row('2', 'Kabras Sugar', '150.00', '300.00'), row('3', 'Bar Soap', '100.00', '380.00'), row('4', 'Blue Band', '50.00', '200.00'), row('6', 'Salt', '20.00', '120.00'), [[900, 'TOTAL'], [1200, '920.00']])))
      .toEqual([['Kabras Sugar', 2, 150, false], ['Bar Soap', 3, 100, true], ['Blue Band', 4, 50, false], ['Salt', 6, 20, false]])
  })
  it('trusts no line when many sums fail: rows were mixed up', () => {
    const head: [number, string][] = [[0, 'Qty'], [200, 'Description'], [900, 'Price'], [1200, 'Amount']]
    const row = (q: string, n: string, p: string, a: string): [number, string][] => [[0, q], [200, n], [900, p], [1200, a]]
    expect(brief(page(head, row('2', 'Kabras Sugar', '100.00', '300.00'), row('3', 'Bar Soap', '50.00', '300.00'), row('4', 'Blue Band', '50.00', '200.00')))!.every((l) => l[3])).toBe(true)
  })
  it('takes no items from addresses, totals or payment lines', () => {
    const r = brief(page(
      [[0, 'Kim Traders']], [[0, 'P.O. Box 4521 00100 Nairobi']], [[0, 'Tel 0722 000 111']],
      [[0, 'Item'], [500, 'Qty'], [700, 'Rate'], [900, 'Total']],
      [[0, 'Omo 1kg'], [500, '2'], [700, '300.00'], [900, '600.00']],
      [[0, 'Total'], [900, '600.00']], [[0, 'Cash'], [900, '1,000.00']], [[0, 'Change'], [900, '400.00']], [[0, 'Paybill 522522 Account 0012345']]))
    expect(r).toEqual([['Omo 1kg', 2, 300, false]])
    expect(brief(page([[0, 'Dear customer']], [[0, 'We close at 5 today']]))).toBeUndefined()
  })
  it('leaves out row numbers, codes and units, and fixes common misreads in sizes', () => {
    const head: [number, string][] = [[0, 'Code'], [200, 'Item'], [900, 'Unit'], [1050, 'Qty'], [1200, 'Price'], [1400, 'Total']]
    expect(brief(page(head,
      [[0, '1017'], [200, 'Blue Band 5009'], [900, 'PCS'], [1050, '2'], [1200, '265.00'], [1400, '530.00']],
      [[0, 'KE20X1100'], [200, 'Rice Skg'], [900, 'PCS'], [1050, '1'], [1200, '890.00'], [1400, '890.00']],
      [[0, '1019'], [200, 'A4 Books 96pg'], [900, 'PCS'], [1050, '3'], [1200, '40.00'], [1400, '120.00']])))
      .toEqual([['Blue Band 500g', 2, 265, false], ['Rice 5kg', 1, 890, false], ['A4 Books 96pg', 3, 40, false]])
  })
})

/** Rows of letter-like blocks, tilted by `slope` and bent, on uneven light. */
function drawn(slope: number, bend: number): Grey {
  const w = 900, h = 700, px = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const u = (x / w) * 2 - 1, yy = y - slope * x - bend * u * u, row = Math.floor((yy - 100) / 40), inRow = (yy - 100) - row * 40
    const wide = [780, 700, 820, 640, 760][((row % 5) + 5) % 5]
    const ink = row >= 0 && row < 12 && inRow < 14 && x > 60 && x < wide && x % 12 < 5 && (x * 7 + row * 13) % 90 > 14
    const light = 230 - 110 * (x / w)
    px[y * w + x] = ink ? light * 0.25 : light
  }
  return { w, h, px }
}
/** How cleanly rows of print and gaps alternate, 0 to 1. */
function clean({ w, h, px }: Grey) {
  let empty = 0, used = 0
  for (let y = 0; y < h; y++) { let n = 0; for (let x = 0; x < w; x++) if (px[y * w + x] < 128) n++; if (n > w * 0.12) used++; else if (n < w * 0.004) empty++ }
  return (empty + used) / h
}

describe('cleaning up the photo', () => {
  it('levels tilted and bent rows and takes out the shadow', () => {
    for (const [slope, bend] of [[0, 0], [0.09, 0], [-0.12, 18]]) {
      const out = prepare(drawn(slope, bend))
      expect(clean(out)).toBeGreaterThan(0.85)
    }
  })
  it('leaves a page with almost nothing on it alone', () => {
    const blank: Grey = { w: 200, h: 200, px: new Uint8Array(40000).fill(200) }
    expect(levelRows(blank, new Uint8Array(40000))).toBe(blank)
    expect(prepare(blank).px.every((v) => v === 255)).toBe(true)
  })
  it('looks again at the top, smaller, when the shop name was passed over', async () => {
    const all = words('table'), top = all.filter((w) => w.line === all[0].line)
    const seen: Grey[] = []
    const r = await readPages([drawn(0, 0)], (g) => g, async (g) => {
      seen.push(g)
      return seen.length === 1 ? all.filter((w) => !top.includes(w)) : top.map((w) => ({ ...w, x0: w.x0 / 2, x1: w.x1 / 2, y0: w.y0 / 2, y1: w.y1 / 2 }))
    })
    expect(r?.supplierName).toBe('Mwangi Wholesalers Ltd')
    expect(seen[1].w).toBe(Math.round(seen[0].w / 2))
    expect(await readPages([drawn(0, 0)], (g) => g, async () => [])).toBeNull()
  })
})
