// Turns the words the free reader found on an invoice (each with its place on
// the page) into the same InvoiceReading the review screen already takes.
//
// It knows nothing about the shop. What it leans on is that an invoice checks
// itself: quantity times price is the amount. A line where that sum works out
// was read right. A line where it doesn't is marked "unsure", and the review
// screen then makes the owner look at it.

import type { InvoiceReading, InvoiceReadLine } from './api'

/** line: words the reader found on one line of print share a number. */
export interface Word { text: string; conf: number; line: number; x0: number; y0: number; x1: number; y1: number }

interface Tok extends Word { nums: number[]; letters: number; plain: boolean }
interface Row { toks: Tok[]; text: string; y: number; h: number; page: number }
type Col = 'qty' | 'name' | 'price' | 'total' | 'vat' | 'other'

const MAX_LINES = 200

// ---- numbers ----

/** Amounts a printed figure can mean, likeliest first; [] when it isn't one.
 *  "1,612.00", "1.612,00", "1 500/=", "Ksh250", "39500" (a lost point). */
export function readNumber(text: string): number[] {
  let t = text.replace(/^(kshs?|kes|shs?)\.?:?/i, '').replace(/(\/[=\-~]?|=|[-–—|:;*'"`]+)$/g, '').replace(/^[-–—|:;*'"`~(]+|[)|]+$/g, '')
  if (!/\d/.test(t)) return []
  // Letters that are really figures, only where nearly all of it is figures.
  const fixed = t.replace(/[oOQ]/g, '0').replace(/[lI|!]/g, '1').replace(/S/g, '5').replace(/B/g, '8')
  const figures = (t.match(/\d/g) ?? []).length
  if (fixed !== t && figures >= 2 && figures * 2 > t.replace(/[.,]/g, '').length) t = fixed
  t = t.replace(/[.,]$/, '')
  if (!/^\d[\d.,]*$/.test(t)) return []
  const cut = Math.max(t.lastIndexOf('.'), t.lastIndexOf(','))
  if (cut < 0) {
    const v = Number(t)
    return t.length >= 4 ? [v, v / 100] : [v]
  }
  const after = t.length - cut - 1, whole = t.slice(0, cut).replace(/[.,]/g, '')
  if (after === 3 && t[cut] === ',') return [Number(whole + t.slice(cut + 1))]
  if (after === 3 && t[cut] === '.') return [Number(`${whole}.${t.slice(cut + 1)}`), Number(whole + t.slice(cut + 1))]
  if (after > 3) return []
  return [Number(`${whole}.${t.slice(cut + 1)}`)]
}

const looksMoney = (t: string) => /[.,]\d\d\D*$/.test(t) || /\/[=-]/.test(t) || /^(ksh|kes)/i.test(t)
/** Quantity times price is the amount, allowing for cents rounded away. */
const worksOut = (qty: number, price: number, amount: number) => Math.abs(qty * price - amount) <= 0.011 + qty * 0.005 + (Number.isInteger(amount) && !Number.isInteger(price * qty) ? 0.5 : 0)

// ---- rows ----

function toRows(words: Word[], page: number): Row[] {
  const clean = words
    .map((w) => ({ ...w, text: w.text.replace(/[|_~“”„‘’«»]+/g, (m, i) => (i === 0 ? '' : m)).trim() }))
    .filter((w) => /[A-Za-z0-9@#]/.test(w.text) && w.y1 - w.y0 > 4)
  const byLine = new Map<number, Tok[]>()
  for (const w of clean) {
    const tok: Tok = { ...w, nums: readNumber(w.text), letters: (w.text.match(/[A-Za-z]/g) ?? []).length, plain: /^\d+$/.test(w.text) }
    byLine.set(w.line, [...(byLine.get(w.line) ?? []), tok])
  }
  // The reader sometimes ends a line at a wide gap and starts another beside it.
  const rows: Tok[][] = []
  const side = (r: Tok[]) => ({ x0: Math.min(...r.map((t) => t.x0)), x1: Math.max(...r.map((t) => t.x1)) })
  for (const r of byLine.values()) {
    const me = side(r)
    const other = rows.find((o) => {
      const it = side(o)
      const [left, right] = it.x1 <= me.x0 ? [o, r] : me.x1 <= it.x0 ? [r, o] : []
      if (!left || !right) return false
      const a = left.reduce((m, t) => (t.x1 > m.x1 ? t : m)), b = right.reduce((m, t) => (t.x0 < m.x0 ? t : m))
      return Math.abs(a.y0 + a.y1 - b.y0 - b.y1) / 2 < Math.min(a.y1 - a.y0, b.y1 - b.y0) * 0.5
    })
    if (other) other.push(...r)
    else rows.push(r)
  }
  return rows.map((toks) => {
    toks.sort((a, b) => a.x0 - b.x0)
    const joined = joinSplit(toks)
    const hs = joined.map((t) => t.y1 - t.y0).sort((a, b) => a - b)
    return { toks: joined, text: joined.map((t) => t.text).join(' '), y: Math.min(...joined.map((t) => t.y0)), h: hs[Math.floor(hs.length / 2)], page }
  }).sort((a, b) => a.y - b.y)
}

/** "3 ,950.00" and "27950 .00" are one figure the reader cut in two. */
function joinSplit(toks: Tok[]): Tok[] {
  const out: Tok[] = []
  for (const t of toks) {
    const p = out[out.length - 1]
    if (p && t.x0 - p.x1 < (t.y1 - t.y0) * 0.9 && /^\d[\d.,]*$/.test(p.text) && (/^[.,]\d/.test(t.text) || (/[.,]$/.test(p.text) && /^\d/.test(t.text)))) {
      p.text += t.text
      p.x1 = t.x1
      p.conf = Math.min(p.conf, t.conf)
      p.nums = readNumber(p.text)
      p.plain = false
    } else out.push({ ...t })
  }
  return out
}

// ---- the table's heading ----

const HEAD: [Col, RegExp][] = [
  ['name', /^(description|descr?|particulars?|items?|products?|details|goods|name|article)$/],
  ['qty', /^(qty|quantity|qnty|quant|qtty|oty|aty|pcs|units|no\.?of)$/],
  ['price', /^(price|rate|@|each|cost|u\/?price|unitprice|per|ush|unitcost)$/],
  ['total', /^(amount|total|value|shs|kshs?|ksh|kes|amt|sum|ext|extended)$/],
  ['vat', /^(vat%?|tax%?|disc%?|discount)$/],
  ['other', /^(code|sku|no|sn|s\/n|#|uom|unit|pack|size|cts|ct|barcode|ref|batch|expiry|hs)$/],
]

interface Head { at: number; cols: { col: Col; x0: number; x1: number }[] }

function findHead(rows: Row[]): Head | null {
  let best: Head | null = null, most = 1
  rows.forEach((r, at) => {
    const cols: Head['cols'] = []
    for (const t of r.toks) {
      const key = t.text.toLowerCase().replace(/[.:,()]/g, '')
      const col = HEAD.find(([, re]) => re.test(key))?.[0]
      if (!col) continue
      const prev = cols[cols.length - 1]
      // "Unit price", "Total amount", "Item code", "VAT amount" are one heading.
      if (prev && t.x0 - prev.x1 < (t.y1 - t.y0) * 1.2) {
        if (prev.col === 'other' || (prev.col === 'total' && col === 'price')) prev.col = col === 'name' ? 'name' : col
        else if (prev.col === 'name' && col === 'other') prev.col = 'other'
        prev.x1 = t.x1
      } else cols.push({ col, x0: t.x0, x1: t.x1 })
    }
    const kinds = new Set(cols.map((c) => c.col).filter((c) => c !== 'other' && c !== 'vat'))
    const figures = r.toks.filter((t) => t.nums.length && !/^\d$/.test(t.text)).length
    if (kinds.size > most && figures <= 1) { most = kinds.size; best = { at, cols } }
  })
  return best
}

/** Which heading a figure stands under: the one it overlaps or is nearest. */
function under(head: Head | null, t: Tok): Col | null {
  if (!head) return null
  let col: Col | null = null, gap = Infinity
  for (const c of head.cols) {
    const d = Math.max(0, c.x0 - t.x1, t.x0 - c.x1) + Math.min(Math.abs(c.x0 - t.x0), Math.abs(c.x1 - t.x1), Math.abs(c.x0 + c.x1 - t.x0 - t.x1) / 2) * 0.2
    if (d < gap) { gap = d; col = c.col }
  }
  return col
}

// ---- one line of goods ----

const UOM = /^(pcs?|pes|pos|pieces?|ctns?|cartons?|cases?|pkts?|packets?|bales?|bags?|box(es)?|doz(en)?|ea|each|nos?|units?|rolls?|tins?|btls?|bottles?|kgs?|ltrs?|sets?|pairs?|outers?|trays?|crates?|sacks?|jars?)\.?$/i
const BULK = /\b(ctns?|cartons?|cases?|bales?|box(es)?|outers?|crates?|trays?|doz(en)?|pkts?|packs?)\b/i
const END = /\b(sub\s*-?\s*total|total|totals|amount\s+due|balance|grand|net\s+(amount|payable|total)|vatable|v\.?a\.?t\.?\s*(amount|16|@|:)|cash|change|tendered|paid|m-?pesa|rounding|discount|items?\s*(sold|count|:))\b/i

/** proof: quantity times price is the amount, and they stand under their own
 *  headings (14 x 172 and 172 x 14 come to the same). */
interface Pick { qty: number; price: number; total: number; used: Set<Tok>; score: number; sums: boolean; proof: boolean; conf: number }

/** The figures on a row that are quantity, price and amount. */
function pickFigures(toks: Tok[], head: Head | null): Pick | null {
  const figs = toks.filter((t) => t.nums.length)
  const at = new Map(figs.map((t) => [t, under(head, t)]))
  let best: Pick | null = null
  const consider = (q: Tok | null, p: Tok | null, a: Tok | null) => {
    for (const qv of q ? q.nums.slice(0, 1) : [0]) for (const pv of p ? p.nums : [0]) for (const av of a ? a.nums : [0]) {
      if ((q && qv <= 0) || (p && pv <= 0) || (a && av <= 0)) continue
      const sums = !!(q && p && a) && worksOut(qv, pv, av)
      let score = sums ? (qv === 1 ? 5 : 8) : 0
      for (const [t, col] of [[q, 'qty'], [p, 'price'], [a, 'total']] as [Tok | null, Col][]) {
        if (!t) continue
        score += 0.6
        const c = at.get(t)
        if (c === col) score += 3
        else if (c) score -= c === 'name' ? 1.5 : 2.5
        if (col !== 'qty') score += looksMoney(t.text) ? 1 : 0
        else if (looksMoney(t.text)) score -= 1.5
      }
      if (p && pv !== p.nums[0]) score -= 1
      if (a && av !== a.nums[0]) score -= 1
      if (a && a === figs[figs.length - 1]) score += 0.5
      if (p && a && p.x0 > a.x0) score -= 3
      if (q && qv > 5000) score -= 2
      if (!best || score > best.score) {
        const used = [q, p, a].filter((t): t is Tok => !!t)
        const has = (c: Col) => !!head?.cols.some((x) => x.col === c)
        const placed = !!q && !!p && (!has('qty') || at.get(q) === 'qty') && (!has('price') || at.get(p) === 'price')
        // With no heading to go by, only cents tell a price from a quantity.
        const plainly = has('qty') ? !looksMoney(q?.text.replace(/\.00$/, '') ?? '') : !!q && !!p && !looksMoney(q.text) && looksMoney(p.text)
        const proof = sums && placed && plainly && pv !== 1 && (p!.nums[0] === pv || a!.nums[0] === av)
        best = { qty: qv, price: pv, total: av, used: new Set(used), score, sums, proof, conf: Math.min(...used.map((t) => t.conf)) }
      }
    }
  }
  const some = [null, ...figs.slice(-9)]
  for (const q of some) for (const p of some) for (const a of some) {
    if ((!p && !a) || (q && (q === p || q === a)) || (p && p === a)) continue
    consider(q, p, a)
  }
  return best
}

/** The mix-ups this reader makes in sizes and names: "4509" for 450g, "500m"
 *  for 500ml, "Skg" for 5kg, "0il" for Oil. */
function tidy(t: string, last: boolean): string {
  if (last) t = t.replace(/^(\d*[05]0)9$/, '$1g').replace(/^([2-9][05]0)m$/, '$1ml').replace(/^(\d{1,2})1\.$/, '$1L')
  return t.replace(/^(\d{2,4})m[\]!|1iI]$/, '$1ml').replace(/^[lI|](k?gs?|ml|l|L|ltrs?)$/, '1$1').replace(/^S(k?gs?|ml|l|L|ltrs?)$/, '5$1').replace(/^1l(kg|g)$/, '1$1').replace(/^0(?=[a-z]{2})/, 'O')
}

/** The words that name the goods, without the row number, code or unit. */
function nameOf(toks: Tok[], used: Set<Tok>, head: Head | null): string {
  let rest = toks.filter((t) => !used.has(t) && !/^[@=]$/.test(t.text))
  // Figures right of the words (VAT %, discount) belong to other columns.
  let last = -1
  rest.forEach((t, i) => { if (t.letters >= 2 && !UOM.test(t.text)) last = i })
  if (last < 0) return ''
  const firstUsedRight = [...used].filter((u) => u.x0 > rest[last].x0).sort((a, b) => a.x0 - b.x0)[0]
  rest = rest.filter((t, i) => i <= last || (!looksMoney(t.text) && under(head, t) !== 'vat' && (!firstUsedRight || t.x1 < firstUsedRight.x0) && t.x0 - rest[i - 1].x1 < (t.y1 - t.y0) * 1.5))
  // An item code: in its own column, or plainly one ("KE20X1100").
  if (rest.length > 1 && /\d/.test(rest[0].text) && rest[1].letters + (rest[2]?.letters ?? 0) >= 2
    && (/^(?=.*\d.*\d.*\d)[A-Z0-9][A-Z0-9/-]{5,}$/.test(rest[0].text) || (under(head, rest[0]) === 'other' && rest[1].x0 - rest[0].x1 > (rest[1].y1 - rest[1].y0)))) rest.shift()
  while (rest.length && !(rest[0].letters >= 2 && !UOM.test(rest[0].text))) {
    const next = rest[1]
    // "A4 exercise book", unless it stands in a column of codes.
    if (/^[A-Z]\d$/i.test(rest[0].text) && next && next.x0 - rest[0].x1 < (next.y1 - next.y0) * 0.8 && under(head, rest[0]) !== 'other') break
    // "7 Up", "3 inch nails": a figure close to the word is part of the name.
    if (rest[0].plain && next && next.x0 - rest[0].x1 < (next.y1 - next.y0) * 0.8 && under(head, rest[0]) !== 'other' && next.letters >= 2 && !UOM.test(next.text) && rest[0].text.length < 3 && head) break
    rest.shift()
  }
  // Whatever stands well apart at the end, in another column: a unit, a stain.
  for (let cut = true; cut && rest.length > 1;) {
    cut = false
    for (let i = rest.length - 1; i > 0; i--) {
      const gap = rest[i].x0 - rest[i - 1].x1, tail = rest.slice(i)
      if (gap > (rest[0].y1 - rest[0].y0) * 1.5 && (UOM.test(tail[0].text) || (head && tail.every((t) => under(head, t) !== 'name')))) { rest = rest.slice(0, i); cut = true; break }
    }
  }
  while (rest.length && /^[x×*]$/i.test(rest[rest.length - 1].text)) rest.pop()
  return rest.map((t, i) => tidy(t.text, i === rest.length - 1)).join(' ').replace(/\s+/g, ' ').replace(/^[^A-Za-z0-9(]+|[^A-Za-z0-9)%"'/.]+$/g, '').slice(0, 200)
}

/** "24x500ml", "CTN 24", "x 12": pieces inside one carton, or 1. */
export function packIn(name: string, unit: string): number {
  const m = /\b(\d{1,3})\s*[x×*]\s*\d+(?:\.\d+)?\s*(?:g|gms?|kgs?|ml|l|ltrs?|s|pcs?)?\b/i.exec(name)
    ?? /\b(?:ctns?|cartons?|cases?|bales?|box|outers?|pack|pkt)\s*(?:of\s*)?(\d{1,3})(?:'?s|pcs?)?\b/i.exec(name)
    ?? /\b[x×*]\s*(\d{1,3})(?:'?s|pcs?)?$/i.exec(name)
    ?? /\b(\d{1,3})\s*(?:pcs?|pieces)?\s*(?:\/|per\s*)(?:ctn|carton|case|bale|box)\b/i.exec(name)
  const n = m ? Number(m[1]) : 0
  if (n < 2 || n > 500) return 1
  return BULK.test(name) || BULK.test(unit) || /[x×*]/i.test(m![0]) ? n : 1
}

function toLine(name: string, p: Pick, unit: string): InvoiceReadLine {
  let { qty, price, total } = p
  if (!price && qty && total) price = total / qty
  if (!qty && price && total && worksOut(Math.round(total / price), price, total)) qty = Math.round(total / price)
  if (!total && qty && price) total = qty * price
  const pack = packIn(name, unit)
  return {
    description: name, barcode: '', packSize: pack, vatPercent: -1,
    qtyMilli: Math.round(Math.min(qty, 1e6) * 1000), costCents: Math.round(price * 100), totalCents: Math.round(total * 100),
    // Sums that work out are proof; a guessed carton size never is.
    unsure: !p.proof || pack > 1 || p.conf < 25,
  }
}

// ---- the whole invoice ----

/** null when no line of goods could be made out. */
export function readInvoiceText(pages: Word[][]): InvoiceReading | null {
  const lines: InvoiceReadLine[] = []
  const all: Row[] = []
  let top: Row[] = [], foot: Row[] = []
  let head: Head | null = null
  pages.forEach((words, n) => {
    const rows = toRows(words, n)
    all.push(...rows)
    const own = findHead(rows)
    if (own) head = own
    const { got, from, to } = pageLines(rows, own ? own.at + 1 : 0, own ?? head)
    lines.push(...got)
    if (!top.length) top = rows.slice(0, from)
    if (got.length) foot = rows.slice(to)
  })
  if (!lines.length) return null
  // Where many sums fail, rows were mixed up, and one can work out by chance.
  if (lines.filter((l) => l.unsure).length * 3 > lines.length) for (const l of lines) l.unsure = true
  const sum = lines.reduce((a, l) => a + l.totalCents, 0)
  return { ...findTop(top.length ? top : all, all), ...findTotals(foot, sum), lines: lines.slice(0, MAX_LINES) }
}

function pageLines(rows: Row[], start: number, head: Head | null) {
  const got: InvoiceReadLine[] = []
  let from = start, to = rows.length, waiting = '', first = -1
  for (let i = start; i < rows.length; i++) {
    const r = rows[i]
    const letters = r.toks.reduce((a, t) => a + t.letters, 0)
    const pick = pickFigures(r.toks, head)
    const name = nameOf(r.toks, pick?.used ?? new Set(), head)
    const real = (name.match(/[A-Za-z]/g) ?? []).length >= 3
    const total = END.test(r.text) && !(pick?.sums && real && !/^\W*(sub|total|grand|vat|cash|balance)/i.test(name))
    if (total) {
      if (first < 0) { waiting = ''; continue }
      to = i
      break
    }
    if (!pick) {
      // Words only: this item's name when the figures come on the next row,
      // or the rest of a long name from the row above.
      if (letters >= 3) {
        const next = rows[i + 1], np = next && pickFigures(next.toks, head)
        const nextNamed = next && (nameOf(next.toks, np?.used ?? new Set(), head).match(/[A-Za-z]/g) ?? []).length >= 3
        if (np && !nextNamed) waiting = nameOf(r.toks, new Set(), head) || r.text
        else if (got.length && first >= 0 && r.y - rows[i - 1].y < r.h * 2.2 && head) {
          const l = got[got.length - 1]
          l.description = `${l.description} ${nameOf(r.toks, new Set(), head)}`.trim().slice(0, 200)
        }
      }
      continue
    }
    const unit = r.toks.find((t) => UOM.test(t.text) && !pick.used.has(t))?.text ?? ''
    const money = [...pick.used].some((t) => looksMoney(t.text))
    const figures = pick.used.size
    const said = real ? name : waiting
    // Before the first proven line without a heading, addresses and dates
    // also have words and figures: wait for a sum that works out.
    if (!said || (first < 0 && !head && !pick.sums) || (!pick.sums && !(figures >= 2 && (money || head)) && !(money && head))) {
      if (!pick.sums && letters >= 3 && !real) waiting = ''
      else if (real && !pick.sums) waiting = nameOf(r.toks, new Set(), head)
      continue
    }
    if (first < 0) { first = i; from = Math.min(i, waiting && !real ? i - 1 : i, head ? start - 1 : i) }
    got.push(toLine(said, pick, unit))
    waiting = ''
  }
  return { got, from: Math.max(0, from), to }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** Day first, as Kenyan invoices write it. '' when there is no real date. */
export function readDate(text: string): string {
  const iso = (y: number, m: number, d: number) => {
    if (y < 100) y += 2000
    const t = new Date(Date.UTC(y, m - 1, d))
    return y >= 2015 && y < 2100 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : ''
  }
  let m = /\b(20\d\d)[-/.](\d{1,2})[-/.](\d{1,2})\b/.exec(text)
  if (m) return iso(+m[1], +m[2], +m[3])
  m = /\b(\d{1,2})\s?[-/.]\s?(\d{1,2})\s?[-/.]\s?(20\d\d|\d\d)\b/.exec(text)
  if (m) return iso(+m[3], +m[2], +m[1])
  m = /\b(\d{1,2})(?:st|nd|rd|th)?[\s-]*([A-Za-z]{3})[a-z]*[\s,-]*(20\d\d|\d\d)\b/.exec(text)
  const mon = m ? MONTHS.indexOf(m[2].toLowerCase()) : -1
  return m && mon >= 0 ? iso(+m[3], mon + 1, +m[1]) : ''
}

const NOT_A_NAME = /\b(invoice|receipt|cash\s*sale|tax|tel|phone|mobile|cell|fax|pin|vat|p\.?\s*o\.?\s*box|box|date|bill(ed)?\s*to|customer|m\/s|to:|no\.?|number|email|www|till|paybill|page|copy|original|delivery|note|dealers?|wholesale\s+and|suppliers?\s+of|quotation|order)\b|@|\.com|\.co\./i

function findTop(top: Row[], all: Row[]) {
  const text = [...top, ...all.filter((r) => !top.includes(r))].map((r) => r.text)
  const names = top.filter((r) => r.toks.reduce((a, t) => a + t.letters, 0) >= 4 && !NOT_A_NAME.test(r.text) && r.toks.every((t) => t.conf > 30)).slice(0, 4)
  // The supplier's own name is the biggest print at the top.
  const name = names.sort((a, b) => b.h - a.h || a.y - b.y)[0]
  const phone = text.map((t) => /(?:\+?\s?254|\b0)[\s-]?[17]\d(?:[\s-]?\d){7}\b/.exec(t)?.[0]).find(Boolean) ?? ''
  let no = ''
  for (const t of text) {
    if (/\bpin\b/i.test(t) && !/invoice/i.test(t)) continue
    const m = /\b(?:invoice|inv|receipt|cash\s*sale|delivery\s*note|bill|document|doc)\s*(?:no|number|num|n0|#)?\s*[.:#]*\s*((?=[A-Z0-9/-]*\d)[A-Z0-9][A-Z0-9/-]{1,30})\b/i.exec(t)
      ?? /(?:^|\s)(?:no|№|#)\s*[.:]+\s*((?=[A-Z0-9/-]*\d)[A-Z0-9][A-Z0-9/-]{1,30})\b/i.exec(t)
    if (m && !readDate(m[1])) { no = m[1]; break }
  }
  return {
    supplierName: (name?.text ?? '').replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9).]+$/g, '').slice(0, 120), supplierPhone: phone.trim(), invoiceNo: no.slice(0, 60),
    invoiceDate: (text.filter((t) => /date/i.test(t)).map(readDate).find(Boolean) || text.map(readDate).find(Boolean)) ?? '',
  }
}

function findTotals(foot: Row[], linesSum: number): Pick2 {
  const amount = (r: Row) => {
    const f = r.toks.filter((t) => t.nums.length && (looksMoney(t.text) || t.nums[0] >= 20))
    return f.length ? Math.round(f[f.length - 1].nums[0] * 100) : 0
  }
  let subtotalCents = 0, vatCents = 0, totalCents = 0
  for (const r of foot) {
    const v = amount(r)
    if (!v) continue
    if (/\b(sub\s*-?\s*total|vatable|net\s+amount|excl)/i.test(r.text)) subtotalCents ||= v
    else if (/\b(v\.?a\.?t|tax)\b/i.test(r.text) && !/total|incl/i.test(r.text)) vatCents ||= v
    else if (/\b(total|amount\s+due|payable|grand)\b/i.test(r.text) && !/items|qty/i.test(r.text)) totalCents = Math.max(totalCents, v)
  }
  const same = (a: number, b: number) => Math.abs(a - b) <= Math.max(300, b * 0.002)
  // A VAT figure must fit the rest, or it is some other number.
  if (vatCents && !(same(subtotalCents + vatCents, totalCents) || same(linesSum + vatCents, totalCents) || same((totalCents * 16) / 116, vatCents))) vatCents = 0
  const added = vatCents > 0 && same(linesSum + vatCents, totalCents)
  if (added && !subtotalCents) subtotalCents = totalCents - vatCents
  if (!added && subtotalCents && !same(subtotalCents, linesSum) && same(totalCents, linesSum)) subtotalCents = 0
  return { subtotalCents, vatCents, totalCents, vatMode: added ? 'added' : vatCents > 0 ? 'included' : 'none' }
}
type Pick2 = Omit<InvoiceReading, 'supplierName' | 'supplierPhone' | 'invoiceNo' | 'invoiceDate' | 'lines'>
