const DEFAULT_PASSWORDS = new Set([
  'admin123', 'cashier123', 'designer123', 'password', 'letmein', 'qwerty',
  '1234', '0000', '2222', '3333', '1111', '123456',
])
function isDefaultPassword(pw: string) {
  return DEFAULT_PASSWORDS.has(String(pw || '').trim().toLowerCase())
}

// Demo backend — an in-browser API that mirrors the Go server's routes,
// envelopes, permissions, and money math so the static Netlify build is a
// fully working demo (nothing is a dead stub). State persists in
// localStorage; "Reset demo data" in Settings rebuilds the seed.

import { variantFullName, variantKey, variantLabel } from '../lib/variants'
import { ApiError, token } from '../lib/api'
import type { EtimsNotice, ImportItem, InvoiceStockInput, ProductUnit, SupplierInvoice } from '../lib/api'
import { cartTotals, computeLines, formatMoney } from '../lib/money'
import { cleanCounts, countTotalCents } from '../lib/cashup'
import { itemNameKey } from '../lib/invoice'
import { MAX_QTY_MILLI, fmtQty, isFractionUnit, lineTotalCents } from '../lib/qty'
import { waDigits, waValid } from '../lib/whatsapp'
import { findScaleLabel, parseFormats, type ScaleConfig } from '../lib/scaleLabels'
import { buildSeed, receiptCode, DemoDB, DemoOrder, DemoUser, DemoCustomer, DemoLedgerEntry, DemoPayment, DemoSupplier, DemoPurchaseOrder, DemoStockTake, DemoProductBatch, PERMISSION_CATALOG } from './seed'

const KEY = 'pos-demo-db-v1'
const MASK = '__SET__'
const LATENCY = [90, 260] as const

let db: DemoDB | null = null

// Demo join-link invites (Settings → Team mints them; /auth/team-join
// redeems them). Session-scoped — exactly like a fresh till's view.
interface DemoInvite {
  id: number
  token: string
  roleName: string
  note: string
  createdAt: string
  expiresAt: string
  usedBy: string
  usedAt: string
  revoked: boolean
}
// v1.18 Owner checks (demo memory only, resets on reload).
const demoOwnerChecks: { on: boolean; username: string; setAt: string | null } = { on: false, username: '', setAt: null }
let demoInvites: DemoInvite[] = []

// ---- Retail expansion (v8/v9 server parity) ----

interface DemoHeldSale {
  id: number
  refName: string
  items: { productId: number; qtyMilli: number; unitPriceCents?: number }[]
  customerId: number
  customerName: string
  note: string
  deviceId: string
  createdBy: number
  createdByName: string
  createdAt: string
}

interface DemoQuote {
  id: number
  quoteNo: string
  clientUuid: string
  customerId: number
  customerName: string
  customerPhone: string
  status: 'draft' | 'sent' | 'accepted' | 'declined' | 'converted'
  items: { productId: number; sku: string; name: string; qtyMilli: number; unitPriceCents: number; lineTotalCents: number }[]
  subtotalCents: number
  discountCents: number
  discountLabel: string
  taxCents: number
  totalCents: number
  notes: string
  validUntil: string
  createdBy: number
  createdByName: string
  convertedHeldSaleId: number
  createdAt: string
  updatedAt: string
}

interface DemoVoidReason {
  id: number
  label: string
  active: boolean
  sortOrder: number
}

/** The demo DB gains retail collections; older stored seeds migrate lazily. */
type DemoDBX = DemoDB & {
  voidReasons?: DemoVoidReason[]
  heldSales?: DemoHeldSale[]
  productImages?: Record<string, string>
  stockCounts?: DemoStockCount[]
  giftCards?: DemoGiftCard[]
  quotes?: DemoQuote[]
  expenseTypes?: DemoExpenseType[]
  expenses?: DemoExpense[]
  returns?: DemoReturn[]
  laybys?: DemoLayby[]
  webhooks?: DemoWebhook[]
  apiTokens?: DemoApiToken[]
  /** v1.19 which product a supplier's wording meant */
  itemNames?: { supplierId: number; name: string; productId: number; packSize: number }[]
}
type DemoInvoiceOrder = DemoPurchaseOrder & { clientUuid?: string; invoiceNo?: string }

/** v1.15 add-on webhooks and assistant tokens (server: services/webhooks.go,
 *  services/assistant.go). The demo stores them; it never sends anything. */
interface DemoWebhook {
  id: number; url: string; secret: string; events: string[]; active: boolean; createdAt: string
}
interface DemoApiToken {
  id: number; name: string; prefix: string; createdBy: string; createdAt: string; lastUsedAt: string; revoked: boolean
}
const DEMO_WEBHOOK_EVENTS = ['sale.completed', 'sale.voided', 'sale.refunded', 'stock.low']
function demoRandHex(n: number): string {
  const b = new Uint8Array(n)
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(b)
  else for (let i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256)
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}
function demoWebhookURLError(raw: string): string {
  let u: URL
  try { u = new URL(String(raw || '').trim()) } catch { return 'enter a full web address, like https://addon.example.com/hook' }
  if (u.username || u.password) return 'enter a full web address, like https://addon.example.com/hook'
  if (u.protocol === 'https:') return ''
  if (u.protocol !== 'http:') return 'the address must start with https://'
  const h = u.hostname
  const priv = h === 'localhost' || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  return priv ? '' : "use https, or http only for an add-on on the shop's own network"
}
function demoWebhookEvents(list: unknown): string[] | string {
  const out = Array.from(new Set((Array.isArray(list) ? list : []).map((e) => String(e).trim()))).sort()
  const bad = out.find((e) => !DEMO_WEBHOOK_EVENTS.includes(e))
  if (bad) return `unknown event "${bad}"`
  if (out.length === 0) return 'pick at least one event'
  return out
}
const demoWebhookDTO = (w: DemoWebhook, secret?: string) => ({
  id: w.id, url: w.url, events: w.events, active: w.active, createdAt: w.createdAt,
  lastStatus: '', lastError: '', lastAt: '', pending: 0, ...(secret ? { secret } : {}),
})
const demoTokenDTO = (t: DemoApiToken, token?: string) => ({
  id: t.id, name: t.name, prefix: t.prefix, createdBy: t.createdBy, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt, ...(token ? { token } : {}),
})

/** v1.15 lay-by (server: services/laybys.go). Goods are held off the
 *  shelf from the deposit until the last payment sells them. */
interface DemoLaybyItem {
  id: number
  productId: number
  name: string
  qtyMilli: number
  unitPriceCents: number
  lineTotalCents: number
  heldMilli: number
}
interface DemoLaybyPayment {
  id: number
  amountCents: number
  method: 'cash' | 'mpesa'
  reference: string
  userName: string
  createdAt: string
}
interface DemoLayby {
  id: number
  number: string
  customerId: number
  customerName: string
  status: 'OPEN' | 'COMPLETED' | 'CANCELLED'
  totalCents: number
  paidCents: number
  dueDate: string
  note: string
  orderId: number
  createdByName: string
  createdAt: string
  closedAt: string
  cancelReason: string
  keptCents: number
  items: DemoLaybyItem[]
  payments: DemoLaybyPayment[]
}

// ---- Expenses & returns (v1.6.3 server parity) ----

interface DemoExpenseType {
  id: number
  name: string
  isActive: boolean
}

interface DemoExpense {
  id: number
  number: string
  expenseTypeId: number
  typeName: string
  amountCents: number
  method: 'CASH' | 'MPESA' | 'BANK'
  reference: string
  note: string
  spentOn: string
  createdBy: number
  createdAt: string
}

interface DemoReturnItem {
  id: number
  returnId: number
  orderItemId: number
  productId: number
  name: string
  sku: string
  qtyMilli: number
  unitPriceCents: number
  lineTotalCents: number
}

interface DemoReturn {
  id: number
  number: string
  orderId: number
  orderNumber: string
  totalCents: number
  method: 'CASH' | 'STORE_CREDIT'
  reason: string
  status: string
  customerId: number
  createdBy: number
  createdAt: string
  items: DemoReturnItem[]
}

const DEFAULT_EXPENSE_TYPES = [
  'Rent', 'Electricity', 'Internet / Airtime', 'Transport', 'Salaries', 'Supplies', 'Maintenance', 'Other',
]

/** A few plausible booked expenses so the Expenses page (and the daily
 *  report's money-out figures) are alive on a fresh demo seed. */
function seedExpenses(types: DemoExpenseType[]): DemoExpense[] {
  const day = (back: number) => new Date(Date.now() - back * 864e5).toISOString().slice(0, 10)
  const byName = (n: string) => types.find((t) => t.name === n) || types[0]
  const rows: [string, number, DemoExpense['method'], string, string, number][] = [
    // typeName, amountCents, method, reference, note, daysAgo
    ['Rent', 4500000, 'BANK', 'RENT-SEP', 'Monthly shop rent, Moi Avenue', 2],
    ['Electricity', 348000, 'MPESA', 'KPLC-88213', 'KPLC prepaid tokens', 5],
    ['Internet / Airtime', 250000, 'MPESA', '', 'Fibre line + staff airtime', 1],
    ['Transport', 80000, 'CASH', '', 'Boda delivery to Zawadi Ventures', 0],
  ]
  return rows.map((r, i) => {
    const t = byName(r[0])
    const spentOn = day(r[5])
    return {
      id: i + 1,
      number: `EXP${spentOn.replace(/-/g, '')}${String(i + 1).padStart(4, '0')}`,
      expenseTypeId: t.id, typeName: t.name,
      amountCents: r[1], method: r[2], reference: r[3], note: r[4],
      spentOn, createdBy: 1, createdAt: `${spentOn}T09:0${i}:00`,
    }
  })
}

// ---- Stocktake (count sessions) & gift cards (v10 server parity) ----

interface DemoStockCountLine {
  id: number
  countId: number
  productId: number
  sku: string
  name: string
  expectedQtyMilli: number
  countedQtyMilli: number | null
  systemQtyMilli: number
  unitCostCents: number
  applied: boolean
}

interface DemoStockCount {
  id: number
  number: string
  status: 'OPEN' | 'DONE' | 'CANCELLED'
  note: string
  countedBy: number
  countedByName: string
  openedAt: string
  closedAt: string
  linesTotal: number
  linesCounted: number
  varianceUnits: number
  varianceValueCents: number
  lines: DemoStockCountLine[]
}

interface DemoGiftCard {
  id: number
  code: string
  orderId: number
  initialCents: number
  remainingCents: number
  status: 'ACTIVE' | 'EMPTY'
  issuedAt: string
  redeemedAt: string
  redeemedByCustomerId: number
}

const DEFAULT_VOID_REASONS = [
  'Wrong item', 'Customer changed mind', 'Duplicate order',
  'Price dispute', 'Out of stock', 'Training / test',
]

// v9 added permission keys; the seeded catalog (and demo.test's 20-perm
// assertion on buildSeed) stays untouched — they union in at runtime.
const RETAIL_PERMS = [
  { key: 'pos.hold', group: 'Selling', label: 'Park and resume sales' },
  { key: 'payments.apply_discount', group: 'Payments', label: 'Apply order discounts' },
  { key: 'loyalty.redeem', group: 'Payments', label: 'Redeem loyalty points as payment' },
  { key: 'credit.manage', group: 'Payments', label: 'Top up and take store credit payments' },
]
const FULL_PERMS = [...PERMISSION_CATALOG, ...RETAIL_PERMS.filter((r) => !PERMISSION_CATALOG.some((p) => p.key === r.key))]

function load(): DemoDB {
  if (db) return db
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as DemoDB
      if (parsed && parsed.v >= 1 && parsed.v <= 4) {
        db = parsed
        migrateDemo(db)
        return db
      }
    }
  } catch {
    /* corrupted — reseed */
  }
  db = buildSeed()
  migrateDemo(db)
  persist()
  return db
}

/** Upgrade stored demo DBs (v1 → v2: tabs & credit). Idempotent. */
function migrateDemo(d: DemoDB) {
  let dirty = false
  // v1.1.7 brand refresh: the old demo default green made every add button
  // and selection look "success-colored". Refresh ONLY the untouched
  // default — stores that picked their own color keep it.
  if (d.settings?.brand_color === '#10B981') {
    d.settings.brand_color = '#0047AB'
    dirty = true
  }
  if (!Array.isArray((d as any).customers) || !Array.isArray((d as any).ledger)) {
    const fresh = buildSeed()
    d.customers = fresh.customers
    d.ledger = []
    d.seq.customer = fresh.seq.customer
    d.seq.ledger = 1
    dirty = true
  }
  if (d.seq.customer === undefined) {
    d.seq.customer = d.customers.length + 1
    d.seq.ledger = d.ledger.length + 1
    dirty = true
  }
  for (const o of d.orders) {
    if ((o as any).customerId === undefined) {
      (o as any).customerId = 0
      dirty = true
    }
  }
  for (const u of d.users) {
    if ((u as any).mustRotate === undefined) {
      (u as any).mustRotate = true
      dirty = true
    }
    if ((u as any).passwordChangedAt === undefined) {
      (u as any).passwordChangedAt = 0
      dirty = true
    }
  }
  // Cashiers created before tabs existed need customers.view to use them.
  const cashier = d.roles.find((r) => r.name === 'Cashier')
  if (cashier && !cashier.permissions.includes('customers.view')) {
    cashier.permissions.push('customers.view')
    dirty = true
  }
  if (!Array.isArray((d as any).suppliers)) {
    const fresh = buildSeed()
    d.suppliers = fresh.suppliers
    d.purchaseOrders = []
    d.stockTakes = []
    d.seq.supplier = fresh.seq.supplier
    d.seq.po = 1
    d.seq.poItem = 1
    d.seq.take = 1
    d.seq.takeItem = 1
    dirty = true
  }
  if (d.seq.supplier === undefined) {
    d.seq.supplier = d.suppliers.length + 1
    d.seq.po = d.purchaseOrders.length + 1
    d.seq.poItem = 1
    d.seq.take = d.stockTakes.length + 1
    d.seq.takeItem = 1
    dirty = true
  }
  // ---- Retail expansion: reason catalog, parked sales, product photos,
  // store-credit wallets, program settings defaults (idempotent).
  const x = d as DemoDBX
  if (!Array.isArray(x.voidReasons) || x.voidReasons.length === 0) {
    x.voidReasons = DEFAULT_VOID_REASONS.map((label, i) => ({ id: i + 1, label, active: true, sortOrder: i + 1 }))
    dirty = true
  }
  if ((d.seq as any).voidReason === undefined) {
    ;(d.seq as any).voidReason = x.voidReasons!.length + 1
    dirty = true
  }
  if (!Array.isArray(x.heldSales)) {
    x.heldSales = []
    dirty = true
  }
  if (!Array.isArray(x.laybys)) {
    x.laybys = []
    dirty = true
  }
  if (!Array.isArray(x.webhooks)) {
    x.webhooks = []
    dirty = true
  }
  if (!Array.isArray(x.apiTokens)) {
    x.apiTokens = []
    dirty = true
  }
  if ((d.seq as any).layby === undefined) {
    ;(d.seq as any).layby = 1
    ;(d.seq as any).laybyRow = 1
    dirty = true
  }
  if ((d.seq as any).held === undefined) {
    ;(d.seq as any).held = 1
    dirty = true
  }
  // Quotations (v1.3.0): priced offers with a draft → sent pipeline.
  if (!Array.isArray(x.quotes)) {
    x.quotes = []
    dirty = true
  }
  if ((d.seq as any).quote === undefined) {
    ;(d.seq as any).quote = 1
    dirty = true
  }
  // v10: stock-count sessions, gift cards, gift-card flag on old products.
  if (!Array.isArray(x.stockCounts)) {
    x.stockCounts = []
    dirty = true
  }
  if (!Array.isArray(x.giftCards)) {
    x.giftCards = []
    dirty = true
  }
  if ((d.seq as any).stockCount === undefined) {
    ;(d.seq as any).stockCount = 1
    ;(d.seq as any).stockCountLine = 1
    dirty = true
  }
  if ((d.seq as any).giftCard === undefined) {
    ;(d.seq as any).giftCard = 1
    dirty = true
  }
  // v1.6.3: expense catalog + a few booked expenses, and the returns ledger.
  if (!Array.isArray(x.expenseTypes) || x.expenseTypes.length === 0) {
    x.expenseTypes = DEFAULT_EXPENSE_TYPES.map((name, i) => ({ id: i + 1, name, isActive: true }))
    dirty = true
  }
  if ((d.seq as any).expenseType === undefined) {
    ;(d.seq as any).expenseType = x.expenseTypes!.length + 1
    dirty = true
  }
  if (!Array.isArray(x.expenses)) {
    x.expenses = seedExpenses(x.expenseTypes!)
    dirty = true
  }
  if ((d.seq as any).expense === undefined) {
    ;(d.seq as any).expense = x.expenses!.length + 1
    dirty = true
  }
  if (!Array.isArray(x.returns)) {
    x.returns = []
    dirty = true
  }
  if ((d.seq as any).return === undefined) {
    ;(d.seq as any).return = 1
    ;(d.seq as any).returnItem = 1
    dirty = true
  }
  for (const p of d.products) {
    if (typeof (p as any).isGiftCard !== 'boolean') {
      ;(p as any).isGiftCard = false
      dirty = true
    }
  }
  if (!x.productImages || typeof x.productImages !== 'object') {
    x.productImages = {}
    dirty = true
  }
  for (const c of d.customers) {
    if (typeof (c as any).storeCreditCents !== 'number') {
      ;(c as any).storeCreditCents = 0
      dirty = true
    }
  }
  const settingsDefaults: Record<string, string> = {
    credit_enabled: 'true',
    loyalty_enabled: 'true',
    loyalty_point_cents: '100',
    loyalty_max_percent: '50',
    loyalty_earn_per_cents: '10000',
  }
  for (const [k, v] of Object.entries(settingsDefaults)) {
    if (d.settings[k] === undefined) {
      d.settings[k] = v
      dirty = true
    }
  }
  // v9 server parity: union the new retail permissions into existing roles
  // (Admin gains everything new; Cashier gains the till-side additions).
  for (const role of d.roles) {
    const extra = role.name === 'Admin'
      ? RETAIL_PERMS.map((r) => r.key)
      : role.name === 'Cashier'
        ? ['payments.apply_discount', 'loyalty.redeem', 'credit.manage']
        : []
    for (const k of extra) {
      if (!role.permissions.includes(k)) {
        role.permissions.push(k)
        dirty = true
      }
    }
  }
  // v1.8.0 — the milli upgrade: every legacy quantity is WHOLE units ×1000,
  // and batch/expiry fields come up empty. Idempotent per row (guarded by
  // the milli field's presence), so pre-v1.8 stored demos keep their state.
  for (const p of d.products) {
    const legacy = p as unknown as { stockQty?: number }
    if (legacy.stockQty !== undefined && (p as any).stockQtyMilli === undefined) {
      p.stockQtyMilli = Math.max(0, Math.round(legacy.stockQty * 1000))
      delete legacy.stockQty
      ;(p as any).unit = (p as any).unit ?? 'pc'
      ;(p as any).allowFraction = !!(p as any).allowFraction
      ;(p as any).trackBatches = !!(p as any).trackBatches
      dirty = true
    }
  }
  const upgradeLines = <T extends { qty?: number; qtyMilli?: number }>(rows: T[] | undefined) => {
    for (const r of rows ?? []) {
      const lr = r as { qty?: number; qtyMilli?: number }
      if (lr.qty !== undefined && lr.qtyMilli === undefined) {
        lr.qtyMilli = Math.max(0, Math.round(lr.qty * 1000))
        delete lr.qty
        dirty = true
      }
    }
  }
  for (const o of d.orders) upgradeLines(o.items as unknown as { qty?: number }[])
  for (const po of d.purchaseOrders) upgradeLines(po.items as unknown as { qty?: number }[])
  for (const t of d.stockTakes) {
    for (const it of t.items as unknown as Record<string, unknown>[]) {
      if (it.expectedQty !== undefined && it.expectedQtyMilli === undefined) {
        it.expectedQtyMilli = Math.max(0, Math.round(Number(it.expectedQty) * 1000))
        delete it.expectedQty
        dirty = true
      }
      if (it.countedQty !== undefined && it.countedQtyMilli === undefined) {
        it.countedQtyMilli = Math.max(0, Math.round(Number(it.countedQty) * 1000))
        delete it.countedQty
        dirty = true
      }
    }
  }
  for (const c of x.stockCounts ?? []) {
    const legacyLines = (c.lines ?? []) as unknown as Record<string, unknown>[]
    for (const l of legacyLines) {
      for (const k of ['expectedQty', 'countedQty', 'systemQty'] as const) {
        const milliKey = `${k}Milli`
        if (l[k] !== undefined && l[milliKey] === undefined) {
          l[milliKey] = l[k] === null ? null : Math.max(0, Math.round(Number(l[k]) * 1000))
          delete l[k]
          dirty = true
        }
      }
    }
  }
  for (const r of x.returns ?? []) upgradeLines(r.items as unknown as { qty?: number }[])
  for (const h of x.heldSales ?? []) upgradeLines(h.items as unknown as { qty?: number }[])
  for (const qy of x.quotes ?? []) upgradeLines(qy.items as unknown as { qty?: number }[])
  if (!Array.isArray(x.productBatches)) {
    x.productBatches = []
    dirty = true
  }
  if (d.v < 4) {
    d.v = 4
    dirty = true
  }
  if (dirty) persist()
}

function persist() {
  try {
    if (db) localStorage.setItem(KEY, JSON.stringify(db))
  } catch {
    /* storage full/private mode — demo keeps working in-memory */
  }
}

export function resetDemo() {
  db = buildSeed()
  migrateDemo(db) // seed alone lacks v8+/v9+ unions (retail perms, seq keys)
  persist()
}

export function isDemoSeeded() {
  return !!localStorage.getItem(KEY)
}

// ---- auth helpers ----

const tokenIssued = new Map<string, number>()

function userFromToken(): { user: DemoUser; perms: string[] } {
  const t = token()
  if (!t || !t.startsWith('demo.')) throw new ApiError(401, 'invalid or expired token')
  const id = Number(t.split('.')[1])
  const u = load().users.find((x) => x.id === id)
  if (!u || !u.active) throw new ApiError(403, 'account unavailable')
  // Sessions die with the credentials they were issued for (server parity).
  const issued = tokenIssued.get(t) ?? 0
  if (u.passwordChangedAt && issued < u.passwordChangedAt) {
    throw new ApiError(401, 'session expired, sign in again')
  }
  const role = db!.roles.find((r) => r.id === u.roleId)
  return { user: u, perms: role ? role.permissions : [] }
}

function requirePerm(perms: string[], key: string) {
  if (!perms.includes(key)) throw new ApiError(403, 'missing permission: ' + key)
}

// v1.6.2: mirror of the server's RequirePermissionAny — WhatsApp contact
// endpoints accept orders.notify OR pos.sell.
function requirePermAny(perms: string[], keys: string[]) {
  if (!keys.some((k) => perms.includes(k))) throw new ApiError(403, 'missing permission: ' + keys.join(' or '))
}

function issueToken(u: DemoUser) {
  const t = `demo.${u.id}.${Math.random().toString(36).slice(2)}`
  tokenIssued.set(t, Date.now())
  return t
}

function userDTO(u: DemoUser) {
  const role = db!.roles.find((r) => r.id === u.roleId)
  return {
    id: u.id,
    username: u.username,
    fullName: u.fullName,
    roleId: u.roleId,
    roleName: role ? role.name : '',
    permissions: role ? role.permissions : [],
    active: u.active,
    pinSet: !!u.pin,
    mustRotate: !!u.mustRotate,
    createdAt: u.createdAt,
  }
}

function roleDTO(r: DemoDB['roles'][number]) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    permissions: [...r.permissions],
    system: r.system,
    userCount: db!.users.filter((u) => u.roleId === r.id).length,
    maxDiscountPct: r.maxDiscountPct || 0,
    maxWriteoffCents: r.maxWriteoffCents || 0,
  }
}

function productDTO(p: DemoDB['products'][number]) {
  const c = db!.categories.find((x) => x.id === p.categoryId)
  return {
    id: p.id, sku: p.sku, barcode: p.barcode, name: p.name,
    categoryId: p.categoryId, categoryName: c ? c.name : '',
    priceCents: p.priceCents, costCents: p.costCents, stockQtyMilli: p.stockQtyMilli,
    trackStock: p.trackStock, isGiftCard: !!(p as { isGiftCard?: boolean }).isGiftCard,
    // v1.8.0 — optional so older stored seeds (pre-milli) still serialize.
    unit: p.unit ?? 'pc',
    allowFraction: !!p.allowFraction,
    trackBatches: !!p.trackBatches,
    active: p.active, updatedAt: p.updatedAt,
    etimsTaxType: (p as { etimsTaxType?: string }).etimsTaxType ?? '',
    etimsClsCd: (p as { etimsClsCd?: string }).etimsClsCd ?? '',
    ...(p.variantGroup ? { variantGroup: p.variantGroup, variantName: p.variantName, variantSize: p.variantSize, variantColour: p.variantColour } : {}),
    ...demoVat(p),
  }
}

/** v1.11 — services.vatFor twin: the VAT a product sells at. */
function demoVat(p: DemoDB['products'][number]): { vatType: string; vatRate: number } {
  const d = db!
  const pct = Number(d.settings.tax_percent ?? 16) || 0
  if ((p as { isGiftCard?: boolean }).isGiftCard) return { vatType: 'X', vatRate: 0 }
  let t = String((p as { etimsTaxType?: string }).etimsTaxType || '').toUpperCase()
  if (!/^[A-E]$/.test(t)) t = String(d.settings.etims_default_tax || (pct > 0 ? 'B' : 'D')).toUpperCase()
  if (pct <= 0) return { vatType: t === 'B' || t === 'E' ? 'D' : t, vatRate: 0 }
  return { vatType: t, vatRate: t === 'B' ? pct : t === 'E' ? 8 : 0 }
}

/** v1.8.0 lot DTO: names ride along like the Go GetBatch join. */
function batchDTO(b: DemoProductBatch) {
  const d = load()
  const p = d.products.find((x) => x.id === b.productId)
  const s = d.suppliers.find((x) => x.id === b.supplierId)
  return {
    ...b,
    productName: p ? p.name : '',
    sku: p ? p.sku : '',
    supplierName: s ? s.name : '',
  }
}

function orderDTO(o: DemoOrder) {
  const u = db!.users.find((x) => x.id === o.cashierId)
  const cards = ((db as DemoDBX | null)?.giftCards || []).filter((g) => g.orderId === o.id)
  return {
    id: o.id, number: o.number, status: o.status,
    subtotalCents: o.subtotalCents, taxCents: o.taxCents, totalCents: o.totalCents,
    discountCents: (o as any).discountCents || 0,
    discountLabel: (o as any).discountLabel || '',
    pointsRedeemed: (o as any).pointsRedeemed || 0,
    cashierId: o.cashierId, cashierName: u ? u.fullName || u.username : '',
    customerName: o.customerName, customerId: o.customerId || 0, note: o.note, clientUuid: o.clientUuid,
    discrepancy: o.discrepancy, createdAt: o.createdAt, paidAt: o.paidAt,
    voidedAt: o.voidedAt, voidReason: o.voidReason,
    items: o.items.map((i) => ({ ...i })),
    payments: o.payments.map((p) => ({ ...p })),
    // The code IS the value — same rows as paper, image and HTML.
    ...(cards.length ? { giftCards: cards.map((g) => g.code) } : {}),
  }
}

function customerDTO(c: DemoCustomer) {
  return { ...c }
}

function expenseDTO(e: DemoExpense) {
  const u = db!.users.find((x) => x.id === e.createdBy)
  return {
    id: e.id, number: e.number, expenseTypeId: e.expenseTypeId, typeName: e.typeName,
    amountCents: e.amountCents, method: e.method, reference: e.reference, note: e.note,
    spentOn: e.spentOn, createdBy: e.createdBy,
    createdByName: u ? (u.fullName || u.username) : '',
    createdAt: e.createdAt,
  }
}

function returnDTO(r: DemoReturn) {
  const u = db!.users.find((x) => x.id === r.createdBy)
  return {
    id: r.id, number: r.number, orderId: r.orderId, orderNumber: r.orderNumber,
    totalCents: r.totalCents, method: r.method, reason: r.reason, status: r.status,
    createdBy: r.createdBy, createdByName: u ? (u.fullName || u.username) : '',
    createdAt: r.createdAt,
    items: r.items.map((i) => ({ ...i })),
  }
}

/** Append one ledger row and apply it to the balance/points (server parity). */
function postLedger(customerId: number, orderId: number, kind: DemoLedgerEntry['kind'], amountCents: number, pointsDelta: number, note: string, by: number) {
  const d = load()
  const e: DemoLedgerEntry = {
    id: d.seq.ledger++, customerId, orderId, kind, amountCents,
    pointsDelta, note, createdBy: by, createdAt: nowIso(),
  }
  d.ledger.push(e)
  const c = d.customers.find((x) => x.id === customerId)
  if (c) {
    c.balanceCents += amountCents
    c.loyaltyPoints += pointsDelta
    e.balanceAfter = c.balanceCents // v1.7.0 parity: freeze the resulting balance
  }
  return e
}

function settingsSnapshot() {
  const out: Record<string, any> = {}
  const allowed = ALLOWED_KEYS
  for (const [k, v] of Object.entries(load().settings)) {
    if (k === 'jwt_secret') continue // never exposed (parity with the server fix)
    if (!allowed.has(k)) continue
    out[k] = isSecretKey(k) ? (v === '' ? '' : MASK) : v
  }
  return out
}

const ALLOWED_KEYS = new Set([
  'app_name', 'store_name', 'store_address', 'store_phone', 'receipt_footer',
  'currency_code', 'currency_symbol', 'tax_percent', 'tax_included', 'brand_color',
  'payment_mode', 'till_number', 'paybill_number', 'mpesa_env', 'mpesa_shortcode',
  'mpesa_passkey', 'mpesa_consumer_key', 'mpesa_consumer_secret', 'mpesa_callback_url',
  'mpesa_mock_delay_ms', 'mpesa_mock_result_code', 'printer_target', 'printer_width',
  'auto_print_receipts', 'receipt_logo', 'drawer_on_cash', 'printer_auto_find', 'printer_qr_mode', 'low_stock_threshold', 'backup_auto', 'backup_keep',
  'offsite_enabled', 'offsite_endpoint', 'offsite_bucket', 'offsite_region',
  'offsite_access_key', 'offsite_secret_key', 'offsite_prefix', 'offsite_keep',
  'offsite_passphrase', 'offsite_cloud_enabled', 'onboarding_done', 'update_channel', 'update_api_base',
  'credit_enabled', 'loyalty_enabled', 'loyalty_point_cents', 'loyalty_max_percent', 'loyalty_earn_per_cents',
  // v1.15 limits (server: DefaultSettings)
  'cashup_variance_limit_cents', 'discount_cap_pct', 'writeoff_cap_cents', 'offline_tab_cap_cents',
  'scale_labels_enabled', 'scale_label_formats', 'scale_label_price_decimals', 'scale_port', 'scale_baud', 'scale_request',
  'layby_min_deposit_pct',
  'modules_off',
  // v1.17: VAT control, customers, staff hours, WhatsApp
  'vat_off_rate', 'etims_default_tax', 'crm_auto_capture', 'timecard_weekly_hours', 'timecard_overtime_rate',
  'whatsapp_ready_note', 'whatsapp_auto_send', 'whatsapp_api_key', 'kra_pin',
])

/** v1.17: settings.validValue twin (field + plain words). */
function demoSettingInvalid(k: string, v: string): string {
  const intIn = (lo: number, hi: number) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi }
  switch (k) {
    case 'kra_pin': return v && !/^[AP][0-9]{9}[A-Z]$/.test(v) ? 'A KRA PIN is a letter, 9 numbers and a letter, like A012345678Z.' : ''
    case 'store_name': return v.trim() ? '' : "Type the shop's name. It prints at the top of every receipt."
    case 'brand_color': return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(v) ? '' : 'Pick a colour with the colour box.'
    case 'tax_percent': { const f = Number(v); return v.trim() !== '' && f >= 0 && f <= 100 ? '' : 'VAT must be a number from 0 to 100.' }
    case 'backup_keep': return intIn(1, 365) ? '' : 'Keep from 1 to 365 backups.'
    case 'loyalty_max_percent': case 'layby_min_deposit_pct': case 'discount_cap_pct': return intIn(0, 100) ? '' : 'Use a percent from 0 to 100.'
    case 'etims_default_tax': return v === '' || /^[A-E]$/.test(v) ? '' : 'Pick one of the VAT choices.'
  }
  return ''
}

function isSecretKey(k: string) {
  return k.includes('secret') || k.includes('passkey') || k.includes('passphrase') || k.endsWith('api_key')
}

function brandingDTO() {
  const s = load().settings
  return {
    app_name: s.app_name || 'Point of Sale',
    store_name: s.store_name || '',
    brand_logo_url: '',
    brand_color: s.brand_color || '#0047AB',
    currency_symbol: s.currency_symbol || 'KES',
    currency_code: s.currency_code || 'KES',
    tax_percent: s.tax_percent === undefined || s.tax_percent === '' ? 16 : Number(s.tax_percent) || 0,
    tax_included: (s.tax_included ?? 'true') === 'true',
    payment_mode: (s.payment_mode || 'auto') as 'auto' | 'stk' | 'manual',
    till_number: s.till_number || '',
    paybill_number: s.paybill_number || '',
    mpesa_env: s.mpesa_env || 'mock',
    modules_off: s.modules_off || '',
    etims_default_tax: s.etims_default_tax || '',
    etims_enabled: s.etims_enabled === 'true',
    loyalty_enabled: (s.loyalty_enabled ?? 'true') === 'true',
    credit_enabled: (s.credit_enabled ?? 'true') === 'true',
    kra_pin: s.kra_pin || '',
    store_address: s.store_address || '',
    store_phone: s.store_phone || '',
    receipt_footer: s.receipt_footer || '',
  }
}

function audit(userId: number, username: string, action: string, entity: string, entityId: string, details: string) {
  const d = load()
  d.audit.unshift({ id: d.seq.audit++, userId, username, action, entity, entityId, details, createdAt: nowIso() })
  if (d.audit.length > 300) d.audit.length = 300
}

// v1.15 KRA readiness, same weights as services/kra_readiness.go.
function demoKraReadiness(d: DemoDB, on: boolean) {
  const pin = String(d.settings.kra_pin || '').toUpperCase()
  const pinOk = /^[A-Z]\d{9}[A-Z]$/.test(pin)
  const active = d.products.filter((p) => (p as { isActive?: boolean }).isActive !== false)
  const noClass = active.filter((p) => !String((p as { etimsClsCd?: string }).etimsClsCd || '').trim()).length
  const hasDefault = !!String(d.settings.etims_cls || '').trim()
  const itemPts = active.length === 0 || noClass === 0 || hasDefault ? 20 : Math.floor((20 * (active.length - noClass)) / active.length)
  const checks = [
    { key: 'connected', label: 'Connect to KRA online', ok: on, points: on ? 30 : 0, max: 30, detail: on ? 'Done. KRA signs every sale.' : 'Fill in the form below with the details KRA gave you.' },
    { key: 'pin', label: 'Enter your business KRA PIN', ok: pinOk, points: pinOk ? 15 : 0, max: 15, detail: pinOk ? `Done: ${pin}.` : 'No KRA PIN is saved yet. Add it in Settings, Shop.' },
    { key: 'items', label: 'Give products a KRA item class', ok: itemPts === 20, points: itemPts, max: 20, detail: itemPts === 20 ? 'Every product sends with a KRA item class.' : `${noClass} product(s) have no KRA item class and there is no shop default.` },
    { key: 'queue', label: 'Sales reach KRA', ok: true, points: 25, max: 25, detail: 'Nothing is stuck.' },
    { key: 'branch', label: 'All tills are one branch', ok: true, points: 10, max: 10, detail: 'No sign of a second branch on this device.' },
  ]
  return { score: checks.reduce((a, c) => a + c.points, 0), checks }
}

// v1.15 supervisor sign-off (services/approvals.go): the caller's own role,
// or another active user's PIN whose role holds perm. Returns who approved.
function demoApprove(d: DemoDB, user: DemoUser, perms: string[], perm: string, body: any, reason: string): string {
  if (perms.includes(perm)) return user.fullName || user.username
  const id = Number(body?.approverId) || 0
  if (!id || !body?.approverPin) throw new ApiError(403, reason, { error: reason, needsApproval: true, permission: perm })
  const a = d.users.find((x) => x.id === id && x.active)
  if (!a || a.id === user.id || a.pin !== String(body.approverPin)) {
    throw new ApiError(403, 'wrong supervisor PIN', { error: 'wrong supervisor PIN', needsApproval: true, permission: perm })
  }
  if (!(d.roles.find((r) => r.id === a.roleId)?.permissions || []).includes(perm)) {
    throw new ApiError(403, "that person's role can't approve this", { error: "that person's role can't approve this", needsApproval: true, permission: perm })
  }
  return a.fullName || a.username
}

// v1.15 FIFO debt ageing (services/receivables.go ageMoves)
// v1.15: the demo's sample KRA lists (supplier invoice, import, notice).
let demoKra: { invoices: SupplierInvoice[]; imports: ImportItem[]; notices: EtimsNotice[] } | null = null
// v1.15: the same checks as services.validUnit.
function demoValidUnit(d: DemoDB, prod: DemoDB['products'][number], body: any, exceptId: number) {
  const name = String(body?.name || '').trim()
  const factorMilli = Math.round(Number(body?.factorMilli) || 0)
  const barcode = String(body?.barcode || '').trim()
  const priceCents = Math.round(Number(body?.priceCents) || 0)
  if (!name || name.length > 40) throw new ApiError(400, 'pack name must be 1 to 40 characters')
  if (!(factorMilli > 1000) || factorMilli > 100_000_000) throw new ApiError(400, 'a pack must hold more than one unit')
  if (!prod.allowFraction && factorMilli % 1000 !== 0) throw new ApiError(400, 'this product is sold in whole units, so a pack must hold a whole number of them')
  if (priceCents < 0) throw new ApiError(400, 'pack price out of range')
  if (barcode && (d.products.some((x) => x.barcode === barcode) || (d.productUnits ?? []).some((x) => x.id !== exceptId && x.active && x.barcode === barcode))) {
    throw new ApiError(400, `barcode ${barcode} is already used`)
  }
  return { name, factorMilli, barcode, priceCents }
}

/** v1.19 — services.checkVariants + addVariantsTx twin. */
function demoAddVariants(d: DemoDB, base: DemoDB['products'][number], group: string, name: string, raw: any): number[] {
  const list: any[] = Array.isArray(raw) ? raw : []
  if (list.length === 0) throw new ApiError(400, 'add at least one size or colour')
  const seen = new Set(d.products.filter((x) => x.variantGroup === group).map((x) => variantKey(x.variantSize ?? '', x.variantColour ?? '')))
  const codes = new Set<string>()
  const rows = list.map((v) => {
    const size = String(v?.size ?? '').trim()
    const colour = String(v?.colour ?? '').trim()
    if (!size && !colour) throw new ApiError(400, 'give it a size or a colour')
    const key = variantKey(size, colour)
    if (seen.has(key)) throw new ApiError(400, `${variantLabel(size, colour)} is there twice`)
    seen.add(key)
    const barcode = String(v?.barcode ?? '').trim()
    if (barcode && (codes.has(barcode) || d.products.some((x) => x.barcode === barcode))) throw new ApiError(400, `barcode ${barcode} is already used`)
    codes.add(barcode)
    return { size, colour, barcode, stock: Math.max(0, Math.round(Number(v?.stockQtyMilli) || 0)), price: v?.priceCents }
  })
  return rows.map((v) => {
    const id = d.seq.product++
    d.products.push({
      ...base, id, sku: `SKU-${id}`, barcode: v.barcode, name: variantFullName(name, v.size, v.colour), active: true,
      priceCents: v.price == null ? base.priceCents : Math.max(0, Number(v.price) || 0),
      stockQtyMilli: base.trackStock ? v.stock : 0, updatedAt: nowIso(),
      variantGroup: group, variantName: name, variantSize: v.size, variantColour: v.colour,
    })
    return id
  })
}

// v1.15 offline tabs and the sale fingerprint (services/offline_tabs.go).
/** v1.15 scale settings as the till reads them (server parity). */
function demoScaleConfig(d: DemoDB): ScaleConfig {
  const { formats, error } = parseFormats(d.settings.scale_label_formats ?? '')
  return {
    labelsEnabled: (d.settings.scale_labels_enabled ?? 'false') === 'true',
    formats: error ? [] : formats,
    priceDecimals: Number(d.settings.scale_label_price_decimals ?? '0') || 0,
    scaleSet: !!d.settings.scale_port,
  }
}

const DEMO_SCALE_PORT = /^(COM[1-9][0-9]?|\/dev\/(ttyUSB[0-9]{1,2}|ttyACM[0-9]{1,2}|ttyS[0-9]{1,2}|serial\/by-id\/[A-Za-z0-9._:+-]{1,120}))$/

/** v1.16: mirror of settings.OptionalModules. */
const DEMO_MODULES = new Set(['quotes', 'design', 'laybys', 'transfers', 'promotions', 'time', 'books'])

/** Mirror of settings.validScaleSetting. */
function demoScaleSettingError(k: string, v: string): string | null {
  switch (k) {
    case 'scale_label_formats': return parseFormats(v).error
    case 'scale_label_price_decimals': return ['0', '1', '2'].includes(v) ? null : 'scale label price decimals must be 0, 1 or 2'
    case 'scale_port': return v === '' || (DEMO_SCALE_PORT.test(v) && !v.includes('..')) ? null : 'the scale port must be like COM3 or /dev/ttyUSB0'
    case 'scale_baud': return ['1200', '2400', '4800', '9600', '19200', '38400', '57600', '115200'].includes(v) ? null : 'the scale speed must be one of 1200, 2400, 4800, 9600, 19200, 38400, 57600 or 115200'
    case 'scale_request': return v.length > 16 ? 'the scale request is at most 16 characters' : null
    case 'layby_min_deposit_pct': return /^\d{1,2}$/.test(v) ? null : 'the lay-by deposit must be a percent from 0 to 99'
    case 'modules_off': {
      const bad = v.split(',').map((x) => x.trim()).find((x) => x && !DEMO_MODULES.has(x))
      return v === '' || (bad === undefined && !v.split(',').some((x) => !x.trim())) ? null : `unknown module "${bad ?? ''}": the modules you can switch off are quotes, design, laybys, transfers, promotions, time and books`
    }
  }
  return null
}

/** Set only while a lay-by's last payment turns it into a sale, so the
 *  'layby' method and its locked prices can't be used from the till. */
let demoLaybySale = ''

function demoLaybyPct(d: DemoDB): number {
  const n = Number(d.settings.layby_min_deposit_pct ?? '20')
  return Number.isInteger(n) && n >= 0 && n <= 99 ? n : 20
}

/** Cash, or M-Pesa with a 10-character receipt code (manual permission). */
function demoLaybyTender(d: DemoDB, perms: string[], body: any): { method: 'cash' | 'mpesa'; reference: string } {
  const method = String(body?.method || 'cash')
  if (method === 'cash') return { method: 'cash', reference: '' }
  if (method !== 'mpesa') throw new ApiError(400, 'a lay-by payment is cash or M-Pesa')
  if (!perms.includes('payments.manual')) throw new ApiError(403, "Your role can't enter M-Pesa codes by hand. Ask a manager.")
  const code = String(body?.reference || '').trim().toUpperCase()
  if (!/^[A-Z0-9]{10}$/.test(code)) throw new ApiError(400, 'receipt code must be 10 letters/digits')
  const used = d.orders.some((o) => o.payments.some((pp) => pp.mpesaReceipt === code)) ||
    ((d as DemoDBX).laybys || []).some((l) => l.payments.some((pp) => pp.reference === code))
  if (used) throw new ApiError(409, 'this receipt code was already used')
  return { method: 'mpesa', reference: code }
}

function laybyDTO(d: DemoDB, l: DemoLayby) {
  const today = new Date().toISOString().slice(0, 10)
  const o = l.orderId ? d.orders.find((x) => x.id === l.orderId) : undefined
  return {
    ...l,
    balanceCents: l.totalCents - l.paidCents,
    overdue: l.status === 'OPEN' && !!l.dueDate && l.dueDate < today,
    orderNumber: o ? o.number : '',
  }
}

/** The last payment turns the lay-by into a sale at the locked prices,
 *  paid by 'layby' so the instalment money isn't counted twice. */
async function demoCompleteLayby(l: DemoLayby): Promise<string> {
  for (const it of l.items) if (it.heldMilli > 0) adjustStock(it.productId, it.heldMilli)
  const uuid = 'layby-demo-' + l.number
  demoLaybySale = uuid
  try {
    const o = await demoRequest<{ id: number }>('POST', '/api/v1/orders/checkout', {
      items: l.items.map((it) => ({ productId: it.productId, qtyMilli: it.qtyMilli, unitPriceCents: it.unitPriceCents })),
      customerId: l.customerId, paymentMethod: 'layby', clientUuid: uuid, note: 'Lay-by ' + l.number,
    })
    for (const it of l.items) it.heldMilli = 0
    l.status = 'COMPLETED'
    l.orderId = o.id
    l.closedAt = nowIso()
    persist()
    return ''
  } catch (e) {
    // Hold the goods again and leave the lay-by open; the money is kept and
    // the sale can be finished from the Lay-by screen (server parity).
    for (const it of l.items) if (it.heldMilli > 0) adjustStock(it.productId, -it.heldMilli)
    persist()
    return e instanceof Error ? e.message : String(e)
  } finally {
    demoLaybySale = ''
  }
}

const DEMO_ID_REUSED = "this sale's offline id was already used for a different sale; ring it up again"

function demoOfflineTabCap(d: DemoDB): number {
  const v = d.settings.offline_tab_cap_cents
  if (v === undefined || v === '') return 200000
  return Math.max(0, Math.round(Number(v)) || 0)
}

/** What was sold and how it was paid, leaving out what a replay adds. */
function demoFingerprint(body: any): string {
  const qty = new Map<string, number>()
  for (const it of Array.isArray(body?.items) ? body.items : []) {
    const k = `${Number(it.productId) || 0}:${Number(it.unitId) || 0}`
    qty.set(k, (qty.get(k) || 0) + (Math.round(Number(it.qtyMilli)) || 0))
  }
  const items = [...qty.entries()].sort(([a], [b]) => {
    const [ap, au] = a.split(':').map(Number)
    const [bp, bu] = b.split(':').map(Number)
    return ap - bp || au - bu
  }).map(([k, v]) => `|i=${k}:${v}`).join('')
  const legs = (Array.isArray(body?.splitPayments) ? body.splitPayments : [])
    .map((l: any) => `${String(l.method).toLowerCase()}:${Math.round(Number(l.amountCents)) || 0}`).sort().map((l: string) => `|l=${l}`).join('')
  const text = `v1|m=${String(body?.paymentMethod || '').toLowerCase()}|c=${Number(body?.customerId) || 0}|d=${Math.round(Number(body?.discountCents)) || 0}|r=${Math.round(Number(body?.redeemPoints)) || 0}${items}${legs}`
  // FNV-1a, twice with different seeds: a stable 16-hex-digit tag.
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ 0x9e3779b9
  for (let i = 0; i < text.length; i++) {
    h1 = Math.imul(h1 ^ text.charCodeAt(i), 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ text.charCodeAt(i), 0x01000193) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

function demoKraLists(d: DemoDB) {
  if (demoKra) return demoKra
  const first = d.products.find((p) => (p as { isActive?: boolean }).isActive !== false)
  demoKra = {
    invoices: [{
      id: 1, supplierTin: 'P051234567Z', supplierBranch: '00', supplierInvoiceNo: 311, supplierName: 'Demo Wholesalers Ltd',
      salesDate: '20261215', totalCents: 116000, taxCents: 16000, status: 'new', purchaseNo: 0, error: '', decidedBy: '', decidedAt: '',
      lines: [
        { seq: 1, itemCode: 'KE2NTU0000001', name: first?.name ?? 'Sample item', barcode: '', qty: 10, unit: 'U', priceCents: 5800, totalCents: 58000, taxCents: 8000, taxType: 'B', productId: first?.id ?? 0 },
        { seq: 2, itemCode: 'KE2NTU0000002', name: 'Carton tape 48mm', barcode: '', qty: 5, unit: 'U', priceCents: 11600, totalCents: 58000, taxCents: 8000, taxType: 'B', productId: 0 },
      ],
    }],
    imports: [{
      id: 1, taskCode: '2231943', declarationDate: '20261210', declarationNo: 'C3333-2026', itemSeq: 1, hsCode: '8471300000',
      name: 'Receipt printers', supplier: 'Shenzhen Demo Co', agent: 'Demo Clearing Agent', origin: 'CN', qty: 4, unit: 'U',
      amount: 520, currency: 'USD', status: 'new', productId: 0, error: '', decidedBy: '', decidedAt: '', kraStatus: '2',
    }],
    notices: [{
      id: 1, noticeNo: 17, title: 'Sample notice: planned eTIMS maintenance', body: 'This is a demo notice. Real notices from KRA show here once eTIMS is connected.',
      url: '', date: '20261217090000', readAt: '',
    }],
  }
  return demoKra
}

function demoAgeCustomer(d: DemoDB, c: DemoDB['customers'][number]) {
  const now = Date.now()
  const days = (at: string) => Math.max(0, Math.floor((now - Date.parse(at.endsWith('Z') ? at : at + 'Z')) / 86400000))
  const queue: { at: string; left: number }[] = []
  let spare = 0
  let lastPay = ''
  for (const e of d.ledger.filter((x) => x.customerId === c.id && x.amountCents !== 0).sort((a, b) => a.id - b.id)) {
    if (e.amountCents > 0) {
      let left = e.amountCents
      const use = Math.min(spare, left)
      spare -= use
      left -= use
      if (left > 0) queue.push({ at: e.createdAt, left })
      continue
    }
    if (e.kind === 'payment') lastPay = e.createdAt
    let pay = -e.amountCents
    while (pay > 0 && queue.length) {
      const use = Math.min(pay, queue[0].left)
      queue[0].left -= use
      pay -= use
      if (queue[0].left === 0) queue.shift()
    }
    spare += pay
  }
  const buckets = { current: 0, d31to60: 0, d61to90: 0, over90: 0 }
  const balance = Math.max(c.balanceCents, 0)
  let open = queue.reduce((a, q) => a + q.left, 0)
  if (balance > open) queue.unshift({ at: new Date(now - 91 * 86400000).toISOString().slice(0, 19), left: balance - open })
  while (open > balance && queue.length) {
    const use = Math.min(open - balance, queue[0].left)
    queue[0].left -= use
    open -= use
    if (queue[0].left === 0) queue.shift()
  }
  if (balance > 0) {
    for (const q of queue) {
      const n = days(q.at)
      if (n <= 30) buckets.current += q.left
      else if (n <= 60) buckets.d31to60 += q.left
      else if (n <= 90) buckets.d61to90 += q.left
      else buckets.over90 += q.left
    }
  }
  return {
    customerId: c.id, name: c.name, phone: c.phone, balanceCents: balance, creditLimitCents: c.creditLimitCents,
    buckets, oldestDays: balance > 0 && queue.length ? days(queue[0].at) : 0, lastPaymentAt: lastPay || undefined,
  }
}

// smallest positive of a role cap and a till setting (0 = no cap)
function demoCap(role: number | undefined, setting: string | undefined): number {
  const caps = [Number(role) || 0, Number(setting) || 0].filter((c) => c > 0)
  return caps.length ? Math.min(...caps) : 0
}

function demoRoleCaps(body: any): { maxDiscountPct: number; maxWriteoffCents: number } {
  const pct = Math.round(Number(body?.maxDiscountPct) || 0)
  const wo = Math.round(Number(body?.maxWriteoffCents) || 0)
  if (pct < 0 || pct > 100 || wo < 0) throw new ApiError(400, "discount cap is 0 to 100 percent and the write-off cap can't be negative")
  return { maxDiscountPct: pct, maxWriteoffCents: wo }
}

function nowIso() {
  return new Date().toISOString().slice(0, 19)
}

function nextOrderNumber(d: DemoDB) {
  const day = new Date().toISOString().slice(0, 10)
  d.dailyOrderSeq[day] = (d.dailyOrderSeq[day] || 0) + 1
  return `ORD${day.replace(/-/g, '')}${String(d.dailyOrderSeq[day]).padStart(4, '0')}`
}

function nextDocNumber(d: DemoDB, prefix: string) {
  const day = new Date().toISOString().slice(0, 10)
  const key = `${prefix}:${day}`
  d.dailyOrderSeq[key] = (d.dailyOrderSeq[key] || 0) + 1
  return `${prefix}${day.replace(/-/g, '')}${String(d.dailyOrderSeq[key]).padStart(4, '0')}`
}

/** Weighted-average unit cost in cents, half-up (server parity). */
function avgCost(oldStock: number, oldCost: number, recvQty: number, unitCost: number) {
  const newStock = oldStock + recvQty
  if (newStock <= 0 || recvQty <= 0) return unitCost
  return Math.floor((oldStock * oldCost + recvQty * unitCost + newStock / 2) / newStock)
}

function supplierDTO(s: DemoSupplier) {
  return { ...s }
}

function takeDTO(t: DemoStockTake) {
  return { ...t, itemCount: t.items.length }
}

// ---- v1.8.0 batch helpers (mirror of internal/services/batches.go) ----

function lotQueue(d: DemoDB, productId: number): DemoProductBatch[] {
  const x = d as DemoDBX
  return (x.productBatches || [])
    .filter((b) => b.productId === productId && b.status === 'ACTIVE' && b.qtyRemainingMilli > 0)
    // FEFO: dated lots by expiry (undated last), oldest receipt first.
    .sort((a, b) =>
      (a.expiryDate === '' ? 1 : 0) - (b.expiryDate === '' ? 1 : 0) ||
      a.expiryDate.localeCompare(b.expiryDate) ||
      a.id - b.id)
}

/** Take milli out of a batch-tracked product's lots FEFO-style. The
 *  projection has ALREADY been decremented by the caller. */
function deductBatches(d: DemoDB, productId: number, takeMilli: number) {
  let need = takeMilli
  for (const lot of lotQueue(d, productId)) {
    if (need <= 0) break
    const take = Math.min(lot.qtyRemainingMilli, need)
    lot.qtyRemainingMilli -= take
    if (lot.qtyRemainingMilli <= 0) {
      lot.qtyRemainingMilli = 0
      lot.status = 'EXHAUSTED'
    }
    lot.updatedAt = nowIso()
    need -= take
  }
  if (need > 0) {
    throw new ApiError(409, `batch-tracked product is short by ${need} milli across all lots (concurrent sale?)`)
  }
}

/** Put positive milli back on a batch-tracked product: joins the OPENING
 *  lot (creating it once), mirroring ensureOpeningBatchTx. */
function restockBatches(d: DemoDB, productId: number, addMilli: number) {
  const x = d as DemoDBX
  x.productBatches = x.productBatches || []
  let opening = x.productBatches.find((b) => b.productId === productId && b.batchNo === 'OPENING')
  if (!opening) {
    const prod = d.products.find((p) => p.id === productId)
    opening = {
      id: x.productBatches.reduce((m, b) => Math.max(m, b.id), 0) + 1,
      productId,
      batchNo: 'OPENING',
      expiryDate: '',
      qtyReceivedMilli: 0,
      qtyRemainingMilli: 0,
      costCents: prod ? prod.costCents : 0,
      supplierId: 0,
      reference: 'auto (returns/adjustments catch-all)',
      status: 'ACTIVE',
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    x.productBatches.push(opening)
  }
  opening.qtyReceivedMilli += addMilli
  opening.qtyRemainingMilli += addMilli
  if (opening.status === 'EXHAUSTED') opening.status = 'ACTIVE'
  opening.updatedAt = nowIso()
}

/** Milli-aware stock movement; batch-tracked products keep the lot sums
 *  reconciled with the projection (every move touches BOTH sides). */
function adjustStock(productId: number, deltaMilli: number) {
  const d = load()
  const p = d.products.find((x) => x.id === productId)
  if (!p || !p.trackStock) return
  const before = p.stockQtyMilli
  p.stockQtyMilli = Math.max(0, before + deltaMilli)
  const applied = p.stockQtyMilli - before // equals deltaMilli unless clamped at zero
  if (p.trackBatches) {
    if (applied > 0) restockBatches(d, productId, applied)
    if (applied < 0) deductBatches(d, productId, -applied)
  }
}

/** Store-credit ledger rows (kinds the seed type doesn't know about). */
function postCreditLedger(d: DemoDB, customerId: number, orderId: number, kind: 'credit_topup' | 'credit_redeem', amountCents: number, note: string, by: number) {
  d.ledger.push({
    id: d.seq.ledger++, customerId, orderId,
    kind: kind as unknown as DemoLedgerEntry['kind'],
    amountCents, pointsDelta: 0, note, createdBy: by, createdAt: nowIso(),
  })
}

function completeOrder(orderId: number, opts: { receipt?: string; method: 'cash' | 'mpesa' | 'credit'; mode: string; amountCents?: number }) {
  const d = load()
  const o = d.orders.find((x) => x.id === orderId)
  if (!o || o.status !== 'PENDING') return
  const pay = o.payments[o.payments.length - 1]
  o.status = 'PAID'
  o.paidAt = nowIso()
  pay.status = 'COMPLETED'
  pay.completedAt = nowIso()
  if (opts.receipt) pay.mpesaReceipt = opts.receipt
  if (opts.amountCents !== undefined && opts.amountCents !== o.totalCents) {
    pay.discrepancy = true
    o.discrepancy = true
    pay.amountCents = opts.amountCents
  }
  // Guarded stock decrement (never double-deduct: only PENDING→PAID passes).
  for (const it of o.items) adjustStock(it.productId, -it.qtyMilli)
  // Gift-card products mint one redeemable code per unit when the sale is
  // PAID (server parity — value products, stock is never deducted).
  for (const it of o.items) {
    const p = d.products.find((x) => x.id === it.productId)
    if (p && p.isGiftCard) {
      const units = Math.round(it.qtyMilli / 1000)
      for (let i = 0; i < units; i++) mintGiftCard(d, o.id, it.unitPriceCents)
    }
  }
  // Loyalty earns on EVERY paid order tied to a customer (server parity).
  if (o.customerId && (d.settings.loyalty_enabled ?? 'true') !== 'false') {
    const per = Math.round(Number(d.settings.loyalty_earn_per_cents))
    const earn = Math.floor(o.totalCents / (per > 0 ? per : 10000))
    if (earn > 0) {
      postLedger(o.customerId, o.id, 'loyalty', 0, earn, `loyalty earned ${o.number}`, o.cashierId)
    }
  }
}

/** Mint one gift-card code (GC-XXXX-XXXX) for a paid order. */
function mintGiftCard(d: DemoDBX, orderId: number, amountCents: number): DemoGiftCard {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const token = (n: number) =>
    Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join('')
  const card: DemoGiftCard = {
    id: (d.seq as any).giftCard++,
    code: `GC-${token(4)}-${token(4)}`,
    orderId,
    initialCents: amountCents,
    remainingCents: amountCents,
    status: 'ACTIVE',
    issuedAt: nowIso(),
    redeemedAt: '',
    redeemedByCustomerId: 0,
  }
  d.giftCards = [...(d.giftCards || []), card]
  return card
}

// ---- product photo helpers (demo stores data URLs in-memory) ----

function sniffedImage(b: Uint8Array): boolean {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true // png
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true // jpeg
  const head6 = String.fromCharCode(...b.slice(0, 6))
  if (b.length >= 6 && (head6 === 'GIF87a' || head6 === 'GIF89a')) return true // gif
  if (b.length >= 12 && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') return true // webp
  return false
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

/** SKUs that ship with a bundled catalog photo in /public/demo-products.
 *  Custom uploads (productImages map) always win over these. */
const BUNDLED_PRODUCT_SKUS = new Set([
  'TS-001', 'TS-002', 'TS-003', 'TS-004', 'TS-005', 'TS-006',
  'HD-001', 'HD-002', 'HD-003',
  'MG-001', 'MG-002', 'MG-003', 'MG-004',
  'AC-001', 'AC-002', 'AC-003', 'AC-004', 'AC-005',
  'SV-001', 'SV-002', 'SV-003', 'GC-001',
])

/** Bundled catalog photo URL for a SKU ('' when that SKU has no bundled
 *  photo). BASE_URL-relative: '/' in dev and on tills, '/demo/' on the
 *  Netlify site. Exported so the real-mode photo chain (lib/photos.ts) can
 *  fall back to the bundled photo on tills too — a fresh till seeds the
 *  starter catalog with no uploads, and the bundled photos ride inside the
 *  binary (go:embed frontend/dist → public/demo-products). */
export function bundledDemoProductImageUrl(sku: string): string {
  if (!sku || !BUNDLED_PRODUCT_SKUS.has(sku)) return ''
  const base = import.meta.env.BASE_URL || '/'
  return `${base.endsWith('/') ? base : base + '/'}demo-products/${sku}.jpg`
}

/** Photo for a product in demo mode: a cashier-uploaded image if one
 *  exists, else the bundled web-sourced catalog photo for that SKU, else
 *  '' (the UI renders its professional monogram fallback). Demo <img>
 *  srcs can't hit the real /image route on a static host. */
export function demoProductImageUrl(productId: number): string {
  const x = load() as DemoDBX
  const custom = x.productImages?.[String(productId)]
  if (custom) return custom
  const sku = x.products?.find((p) => p.id === productId)?.sku
  return bundledDemoProductImageUrl(sku || '')
}

/** Simulate the M-Pesa STK lifecycle (mock provider semantics). */
function simulateStk(orderId: number) {
  const d = load()
  const delay = Math.max(1200, Number(d.settings.mpesa_mock_delay_ms) || 4000)
  const resultCode = Number(d.settings.mpesa_mock_result_code) || 0
  window.setTimeout(() => {
    const o = load().orders.find((x) => x.id === orderId)
    if (!o || o.status !== 'PENDING') return // already settled (manual entry, void…)
    const pay = o.payments[o.payments.length - 1]
    if (pay.status !== 'PENDING' || !pay.checkoutRequestId) return
    if (resultCode === 0) {
      completeOrder(orderId, { receipt: receiptCode(), method: 'mpesa', mode: pay.mode })
    } else {
      pay.status = 'FAILED'
      pay.resultDesc = resultCode === 1032 ? 'Request cancelled by user' : `M-Pesa error ${resultCode}`
    }
    persist()
  }, delay)
}

// ---- reports ----

function dayBounds(date: string) {
  return [date + 'T00:00:00', date + 'T23:59:59'] as const
}

// v1.10 profit block — the same rule as services.profitBlock on the server.
function demoProfit(d: ReturnType<typeof load>, paid: { totalCents: number; taxCents: number; items: { productId: number; qtyMilli: number; lineTotalCents: number; costCents?: number }[] }[], expensesCents: number) {
  let cogs = 0, uncostedLines = 0, uncostedSalesCents = 0
  const sales = paid.reduce((s, o) => s + o.totalCents, 0)
  const vat = paid.reduce((s, o) => s + (o.taxCents || 0), 0)
  for (const o of paid) for (const it of o.items) {
    const unit = (it.costCents && it.costCents > 0) ? it.costCents : (d.products.find((p) => p.id === it.productId)?.costCents ?? 0)
    if (unit <= 0) { uncostedLines++; uncostedSalesCents += it.lineTotalCents }
    else cogs += Math.round(unit * it.qtyMilli / 1000)
  }
  const profit = sales - vat - cogs
  return {
    cogsCents: cogs, grossProfitCents: sales - cogs,
    marginPct: sales > 0 ? Math.round(((sales - cogs) / sales) * 1000) / 10 : 0,
    disposalCount: 0, disposalValueCents: 0,
    salesVatCents: vat, profitCents: profit, netProfitCents: profit - expensesCents,
    uncostedLines, uncostedSalesCents,
  }
}

function dailySummary(date: string) {
  const d = load()
  const day = date || new Date().toISOString().slice(0, 10)
  const [from, to] = dayBounds(day)
  const inDay = d.orders.filter((o) => o.createdAt >= from && o.createdAt <= to)
  const paid = inDay.filter((o) => o.status === 'PAID')
  const sales = paid.reduce((s, o) => s + o.totalCents, 0)
  const completedPays = d.orders.flatMap((o) => o.payments).filter((p) => p.status === 'COMPLETED' && p.completedAt >= from && p.completedAt <= to)
  const cash = completedPays.filter((p) => p.method === 'cash').reduce((s, p) => s + p.amountCents, 0)
  const mpesa = completedPays.filter((p) => p.method === 'mpesa').reduce((s, p) => s + p.amountCents, 0)
  const topMap = new Map<number, { productId: number; name: string; qtyMilli: number; salesCents: number }>()
  for (const o of paid) {
    for (const it of o.items) {
      const cur = topMap.get(it.productId) || { productId: it.productId, name: it.name, qtyMilli: 0, salesCents: 0 }
      cur.qtyMilli += it.qtyMilli
      cur.salesCents += it.lineTotalCents
      topMap.set(it.productId, cur)
    }
  }
  const topProducts = [...topMap.values()].sort((a, b) => b.salesCents - a.salesCents).slice(0, 10)
  const series: { date: string; salesCents: number; orders: number }[] = []
  const start = new Date(day + 'T00:00:00')
  for (let i = 6; i >= 0; i--) {
    const dt = new Date(start.getTime() - i * 864e5).toISOString().slice(0, 10)
    const [f, t] = dayBounds(dt)
    const dayPaid = d.orders.filter((o) => o.status === 'PAID' && o.createdAt >= f && o.createdAt <= t)
    series.push({ date: dt, salesCents: dayPaid.reduce((s, o) => s + o.totalCents, 0), orders: dayPaid.length })
  }
  // v1.6.3 — money out (expenses), money back (returns), shelf value.
  const dx = d as DemoDBX
  const dayExpenses = (dx.expenses || []).filter((e) => e.spentOn === day)
  const expensesCents = dayExpenses.reduce((s, e) => s + e.amountCents, 0)
  const dayReturns = (dx.returns || []).filter((r) => r.createdAt >= from && r.createdAt <= to)
  const returnsCents = dayReturns.reduce((s, r) => s + r.totalCents, 0)
  const shelveable = d.products.filter((p) => p.active && p.trackStock)
  const stockQtyMilli = shelveable.reduce((s, p) => s + Math.max(0, p.stockQtyMilli), 0)
  const stockValueCents = shelveable.reduce((s, p) => s + Math.max(0, p.stockQtyMilli) * p.costCents / 1000, 0)
  const th = Number(d.settings.low_stock_threshold) || 5
  const lowStockCount = shelveable.filter((p) => p.stockQtyMilli <= th * 1000).length
  return {
    date: day, salesCents: sales, ordersPaid: paid.length,
    ordersOpen: inDay.filter((o) => o.status === 'PENDING').length,
    ordersVoided: inDay.filter((o) => o.status === 'VOIDED').length,
    avgOrderCents: paid.length ? Math.round(sales / paid.length) : 0,
    cashCents: cash, mpesaCents: mpesa,
    discrepancies: paid.filter((o) => o.discrepancy).length,
    topProducts, series,
    expensesCents, returnsCents, returnsCount: dayReturns.length,
    netSalesCents: sales - returnsCents,
    stockQtyMilli: Math.round(stockQtyMilli), stockValueCents, lowStockCount,
    ...demoProfit(d, paid, expensesCents),
  }
}

function monthlySummary(month: string) {
  const d = load()
  const m = month || new Date().toISOString().slice(0, 7)
  if (!/^\d{4}-\d{2}$/.test(m)) throw new ApiError(400, 'month must look like YYYY-MM')
  const [y, mo] = m.split('-').map(Number)
  const from = `${m}-01T00:00:00`
  const lastDay = new Date(y, mo, 0).getDate()
  const to = `${m}-${String(lastDay).padStart(2, '0')}T23:59:59`
  const paid = d.orders.filter((o) => o.status === 'PAID' && o.createdAt >= from && o.createdAt <= to)
  const gross = paid.reduce((s, o) => s + o.totalCents, 0)
  const vat = paid.reduce((s, o) => s + o.taxCents, 0)
  const completedPays = d.orders.flatMap((o) => o.payments).filter((p) => p.status === 'COMPLETED' && p.completedAt >= from && p.completedAt <= to)
  const series: { date: string; salesCents: number; orders: number }[] = []
  for (let i = 1; i <= lastDay; i++) {
    const dt = `${m}-${String(i).padStart(2, '0')}`
    const [f, t] = dayBounds(dt)
    const dayPaid = d.orders.filter((o) => o.status === 'PAID' && o.createdAt >= f && o.createdAt <= t)
    series.push({ date: dt, salesCents: dayPaid.reduce((s, o) => s + o.totalCents, 0), orders: dayPaid.length })
  }
  const topMap = new Map<number, { productId: number; name: string; qtyMilli: number; salesCents: number }>()
  for (const o of paid) {
    for (const it of o.items) {
      const cur = topMap.get(it.productId) || { productId: it.productId, name: it.name, qtyMilli: 0, salesCents: 0 }
      cur.qtyMilli += it.qtyMilli
      cur.salesCents += it.lineTotalCents
      topMap.set(it.productId, cur)
    }
  }
  const monthExpenses = ((d as DemoDBX).expenses || []).filter((e) => e.spentOn.slice(0, 7) === m).reduce((s, e) => s + e.amountCents, 0)
  return {
    month: m, grossCents: gross, nettCents: gross - vat, vatCents: vat,
    ordersPaid: paid.length,
    ordersVoided: d.orders.filter((o) => o.status === 'VOIDED' && o.createdAt >= from && o.createdAt <= to).length,
    avgOrderCents: paid.length ? Math.round(gross / paid.length) : 0,
    cashCents: completedPays.filter((p) => p.method === 'cash').reduce((s, p) => s + p.amountCents, 0),
    mpesaCents: completedPays.filter((p) => p.method === 'mpesa').reduce((s, p) => s + p.amountCents, 0),
    discrepancies: paid.filter((o) => o.discrepancy).length,
    taxPercent: Number(d.settings.tax_percent) || 16,
    taxIncluded: (d.settings.tax_included ?? 'true') === 'true',
    series,
    topProducts: [...topMap.values()].sort((a, b) => b.salesCents - a.salesCents).slice(0, 10),
    // v1.6.3 — expenses booked in the month + refunds given out.
    expensesCents: monthExpenses,
    returnsCents: ((d as DemoDBX).returns || []).filter((r) => r.createdAt.slice(0, 7) === m).reduce((s, r) => s + r.totalCents, 0),
    ...demoProfit(d, paid, monthExpenses),
  }
}

// ---- CSV ----

function csvField(s: string) {
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function productsCSV() {
  const d = load()
  const rows = ['sku,barcode,name,category,price,cost,stock,track_stock,active,product_group,size,colour']
  for (const p of d.products) {
    const c = d.categories.find((x) => x.id === p.categoryId)
    // CSV keeps the human UNITS column (the import side parses units too).
    rows.push(`${csvField(p.sku)},${csvField(p.barcode)},${csvField(p.name)},${csvField(c ? c.name : '')},${(p.priceCents / 100).toFixed(2)},${(p.costCents / 100).toFixed(2)},${p.stockQtyMilli / 1000},${p.trackStock},${p.active},${csvField(p.variantName ?? '')},${csvField(p.variantSize ?? '')},${csvField(p.variantColour ?? '')}`)
  }
  return rows.join('\n') + '\n'
}

function parseCSV(text: string): string[][] {
  const records: string[][] = []
  let rec: string[] = []
  let field = ''
  let inQ = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ } else inQ = false
      } else field += ch
    } else if (ch === '"') inQ = true
    else if (ch === ',') { rec.push(field); field = '' }
    else if (ch === '\n') { rec.push(field); field = ''; if (rec.some((f) => f.trim() !== '')) records.push(rec); rec = [] }
    else if (ch !== '\r') field += ch
  }
  if (field || rec.length) { rec.push(field); if (rec.some((f) => f.trim() !== '')) records.push(rec) }
  return records
}

// ---- route dispatch ----

type Body = any

const sleep = () => new Promise((r) => setTimeout(r, LATENCY[0] + Math.random() * (LATENCY[1] - LATENCY[0])))

/** handle routes a request to the demo dataset; returns the `data` payload. */
export async function demoRequest<T>(method: string, path: string, body?: Body): Promise<T> {
  await sleep()
  const d = load()
  const url = new URL(path, 'http://demo.local')
  const p = url.pathname.replace(/^\/api\/v1/, '') || '/'
  const q = url.searchParams
  const m = method.toUpperCase()

  // ---------- public ----------
  if (m === 'POST' && p === '/auth/login') {
    const u = d.users.find((x) => x.username === String(body?.username || '').trim())
    if (!u || u.password !== body?.password) throw new ApiError(401, 'invalid username or password')
    if (!u.active) throw new ApiError(403, 'account deactivated')
    audit(u.id, u.username, 'LOGIN', 'user', String(u.id), 'password')
    persist()
    return { token: issueToken(u), user: userDTO(u) } as T
  }
  if (m === 'GET' && p === '/auth/pin-users') {
    return d.users.filter((u) => u.active && u.pin).map((u) => {
      const role = d.roles.find((r) => r.id === u.roleId)
      return { id: u.id, username: u.username, fullName: u.fullName || u.username, roleName: role ? role.name : '' }
    }) as T
  }
  if (m === 'POST' && p === '/auth/pin') {
    const u = d.users.find((x) => x.id === Number(body?.userId))
    if (!u || !u.active || u.pin !== String(body?.pin || '')) throw new ApiError(401, 'invalid PIN')
    audit(u.id, u.username, 'LOGIN', 'user', String(u.id), 'pin quick-switch')
    persist()
    return { token: issueToken(u), user: userDTO(u) } as T
  }
  if (m === 'POST' && p === '/auth/signup') {
    const username = String(body?.username || '').trim()
    if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) throw new ApiError(400, 'username must be 3-32 letters, digits, dot, underscore, or hyphen')
    if (isDefaultPassword(String(body?.password))) throw new ApiError(400, 'choose a stronger password, that one is public')
    if (!body?.shopName || String(body.shopName).trim().length > 80) throw new ApiError(400, 'shop name required')
    // Single-shop demo: no tenant provisioning here.
    throw new ApiError(501, 'signup is not available in the demo')
  }
  // Team join link redemption (demo): the invite minted via Settings → Team
  // is the credential; the worker picks a name + PIN and lands in the POS.
  if (m === 'POST' && p === '/auth/team-join') {
    const link = String(body?.link || '')
    const name = String(body?.name || '').trim()
    const pin = String(body?.pin || '')
    const km = link.match(/k=([A-Za-z0-9-]{12,64})/)
    const inv = demoInvites.find((i) => i.token === (km ? km[1] : link.trim()) && !i.revoked && !i.usedBy)
    if (!inv) throw new ApiError(422, 'this invite is invalid, already used, or expired, ask the owner for a fresh link')
    if (name.length < 2) throw new ApiError(422, 'enter the worker\'s name (2-40 characters)')
    if (!/^\d{4}$/.test(pin) || pin === '0000' || pin === '1234') throw new ApiError(422, "choose a 4-digit PIN that isn't 0000 or 1234")
    const role = d.roles.find((r) => r.name === inv.roleName) || d.roles.find((r) => r.name === 'Cashier')
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'worker'
    let username = base
    let n = 2
    while (d.users.some((u) => u.username === username)) username = `${base}-${n++}`
    const u: DemoUser = {
      id: Math.max(0, ...d.users.map((x) => x.id)) + 1,
      username, fullName: name, password: 'demo-' + Math.random().toString(36).slice(2, 10),
      pin, roleId: role ? role.id : d.roles[0].id, active: true, mustRotate: false,
      passwordChangedAt: Date.now(), createdAt: nowIso(),
    }
    d.users.push(u)
    inv.usedBy = 'demo-joined-till'
    inv.usedAt = nowIso()
    audit(u.id, u.username, 'TEAM_JOIN_LINK_USED', 'user', username, `role ${inv.roleName}`)
    persist()
    return { token: issueToken(u), user: userDTO(u), teamCode: 'KIAMBU-MAIN', storeName: brandingDTO().store_name || 'Main Store', roleName: inv.roleName } as T
  }
  if (m === 'GET' && p === '/branding') return brandingDTO() as T

  // Public product photo (like the real route, <img> tags can't auth).
  const pubImg = p.match(/^\/products\/(\d+)\/image$/)
  if (m === 'GET' && pubImg) {
    const dataUrl = (d as DemoDBX).productImages?.[pubImg[1]] || ''
    if (!dataUrl) throw new ApiError(404, 'no image')
    return dataUrl as T
  }

  // ---------- everything else needs auth ----------
  const { user, perms } = userFromToken()

  // Forced rotation parity: seeded defaults stop here until changed.
  if (user.mustRotate) {
    const rotAllow = p === '/me' || p === '/branding' ||
      p.startsWith('/auth/') || /\/users\/\d+\/(password|pin)$/.test(p)
    if (!rotAllow) throw new ApiError(403, 'password rotation required')
  }

  if (m === 'GET' && p === '/me') return userDTO(user) as T

  // Tender capabilities snapshot (public identifiers only, server parity).
  if (m === 'GET' && p === '/payments/config') {
    return {
      mpesa: {
        env: d.settings.mpesa_env || 'mock',
        route: 'buni',
        till: d.settings.till_number || '',
        paybill: d.settings.paybill_number || '',
      },
      creditEnabled: (d.settings.credit_enabled ?? 'true') !== 'false',
      loyaltyEnabled: (d.settings.loyalty_enabled ?? 'true') !== 'false',
      loyaltyPointCents: Number(d.settings.loyalty_point_cents ?? 100),
      loyaltyMaxPercent: Number(d.settings.loyalty_max_percent ?? 50),
      offlineTabCapCents: demoOfflineTabCap(d),
    } as T
  }

  // products & categories
  if (m === 'GET' && p === '/products') return d.products.map(productDTO) as T
  // v1.15 shop scales.
  if (m === 'GET' && p === '/scale/config') return demoScaleConfig(d) as T
  if (m === 'GET' && p === '/scale/label') {
    const sh = findScaleLabel(d.products.map(productDTO) as any, demoScaleConfig(d), String(q.get('code') ?? ''))
    if (!sh) throw new ApiError(404, 'not found')
    if ('error' in sh) throw new ApiError(422, 'scale label: ' + sh.error)
    return { productId: sh.product.id, productName: sh.product.name, kind: sh.label.kind, value: sh.label.value,
      qtyMilli: sh.qtyMilli, itemCode: sh.label.itemCode, labelCode: String(q.get('code') ?? '').trim() } as T
  }
  if (m === 'GET' && p === '/scale/read') {
    if (!d.settings.scale_port) throw new ApiError(422, 'no scale is set up on this till; add its port in Settings')
    // The demo has no scale on a cable: it answers like one holding 1.250 kg.
    return { weightMilli: 1250, stable: true, raw: 'ST,GS,+  1.250kg' } as T
  }
  // v1.15 packs and pieces.
  if (m === 'GET' && p === '/product-units') {
    return (d.productUnits ?? []).filter((u) => u.active).map((u) => ({ ...u })) as T
  }
  const unitsOf = p.match(/^\/products\/(\d+)\/units$/)
  if (unitsOf) {
    requirePerm(perms, 'products.manage')
    const prod = d.products.find((x) => x.id === Number(unitsOf[1]))
    if (!prod) throw new ApiError(404, 'product not found')
    if (m === 'GET') return (d.productUnits ?? []).filter((u) => u.productId === prod.id).map((u) => ({ ...u })) as T
    if (m === 'POST') {
      const u = demoValidUnit(d, prod, body, 0)
      d.productUnits = d.productUnits ?? []
      if (d.productUnits.filter((x) => x.productId === prod.id).length >= 10) throw new ApiError(400, 'a product can have at most 10 pack sizes')
      const id = d.productUnits.reduce((n, x) => Math.max(n, x.id), 0) + 1
      const row: ProductUnit = { id, productId: prod.id, ...u, active: body?.active === undefined ? true : !!body.active }
      d.productUnits.push(row)
      audit(user.id, user.username, 'PRODUCT_UNIT_ADD', 'product', String(prod.id), `${row.name} = ${fmtQty(row.factorMilli)} units, price ${row.priceCents}`)
      persist()
      return { ...row } as T
    }
  }
  const unitOne = p.match(/^\/product-units\/(\d+)$/)
  if (unitOne && (m === 'PUT' || m === 'DELETE')) {
    requirePerm(perms, 'products.manage')
    const row = (d.productUnits ?? []).find((x) => x.id === Number(unitOne[1]))
    if (!row) throw new ApiError(404, 'pack not found')
    if (m === 'DELETE') {
      d.productUnits = (d.productUnits ?? []).filter((x) => x !== row)
      audit(user.id, user.username, 'PRODUCT_UNIT_DELETE', 'product', String(row.productId), row.name)
      persist()
      return { ok: true } as T
    }
    const prod = d.products.find((x) => x.id === row.productId)
    if (!prod) throw new ApiError(404, 'product not found')
    Object.assign(row, demoValidUnit(d, prod, body, row.id))
    if (body?.active !== undefined) row.active = !!body.active
    audit(user.id, user.username, 'PRODUCT_UNIT_EDIT', 'product', String(row.productId), row.name)
    persist()
    return { ...row } as T
  }
  if (m === 'GET' && p === '/products/low-stock') {
    requirePerm(perms, 'products.view')
    const th = Number(d.settings.low_stock_threshold) || 5
    return d.products.filter((x) => x.active && x.trackStock && x.stockQtyMilli <= th * 1000).map(productDTO) as T
  }
  // Stock ledger (v1.6.3): the demo keeps no audited movement rows — an
  // empty list renders the UI's empty state instead of an error.
  if (m === 'GET' && p === '/stock-movements') {
    requirePerm(perms, 'products.view')
    return [] as T
  }
  // v1.7.0: structured disposal (loss recording) — guarded deduction with
  // a reason; the demo ledger keeps no movement rows, so just apply it.
  // v1.8.0: the wire takes qtyMilli (an optional batchId names the lot).
  const disposeMatch = p.match(/^\/products\/(\d+)\/dispose$/)
  if (m === 'POST' && disposeMatch) {
    requirePerm(perms, 'products.manage')
    const d = load()
    const prod = d.products.find((x) => x.id === Number(disposeMatch[1]))
    if (!prod) throw new ApiError(404, 'product not found')
    const qtyMilli = Math.round(Number(body?.qtyMilli) || 0)
    const reason = String(body?.reason || '')
    if (!(qtyMilli > 0)) throw new ApiError(400, 'disposal quantity must be positive')
    if (!['expired', 'spoilt', 'lost', 'damaged', 'other'].includes(reason)) throw new ApiError(400, `invalid disposal reason "${reason}"`)
    // v1.15 write-off cap (services/limits.go), checked before anything moves
    const woCap = demoCap(d.roles.find((r) => r.id === user.roleId)?.maxWriteoffCents, d.settings.writeoff_cap_cents)
    if (woCap > 0) {
      const lotCost = ((d as DemoDBX).productBatches || []).find((b) => b.id === Math.round(Number(body?.batchId) || 0))?.costCents || 0
      const value = Math.floor((qtyMilli * (lotCost || prod.costCents || 0)) / 1000)
      if (value > woCap) {
        demoApprove(d, user, perms, 'limits.override', body,
          `This write-off is worth KES ${Math.round(value / 100).toLocaleString('en-KE')} at cost, over the KES ${Math.round(woCap / 100).toLocaleString('en-KE')} limit. A supervisor needs to approve it.`)
      }
    }
    if (prod.trackStock) {
      if (prod.stockQtyMilli < qtyMilli) throw new ApiError(409, `not enough stock to dispose (requested ${fmtQty(qtyMilli)}, ${fmtQty(prod.stockQtyMilli)} left)`)
      const batchId = Math.round(Number(body?.batchId) || 0)
      if (batchId > 0) {
        if (!prod.trackBatches) throw new ApiError(400, 'product does not track batches')
        const x = d as DemoDBX
        const lot = (x.productBatches || []).find((b) => b.id === batchId && b.productId === prod.id)
        if (!lot) throw new ApiError(404, 'batch not found for this product')
        if (lot.status !== 'ACTIVE' || lot.qtyRemainingMilli <= 0) throw new ApiError(409, 'that lot is not sellable')
        if (lot.qtyRemainingMilli < qtyMilli) throw new ApiError(409, `lot ${lot.batchNo || batchId} only has ${fmtQty(lot.qtyRemainingMilli)} left`)
      }
      prod.stockQtyMilli -= qtyMilli
      if (prod.trackBatches) {
        if (batchId > 0) {
          const x = d as DemoDBX
          const lot = (x.productBatches || []).find((b) => b.id === batchId)!
          lot.qtyRemainingMilli -= qtyMilli
          if (lot.qtyRemainingMilli <= 0) {
            lot.qtyRemainingMilli = 0
            lot.status = 'EXHAUSTED'
          }
          lot.updatedAt = nowIso()
        } else {
          deductBatches(d, prod.id, qtyMilli)
        }
      }
    }
    prod.updatedAt = nowIso()
    audit(user.id, user.username, 'STOCK_DISPOSAL', 'product', String(prod.id), `${fmtQty(qtyMilli)} x ${reason}`)
    persist()
    return { id: prod.id, stockQtyMilli: prod.stockQtyMilli, disposed: qtyMilli, reason } as T
  }
  const movMatch = p.match(/^\/products\/(\d+)\/movements$/)
  if (m === 'GET' && movMatch) {
    requirePerm(perms, 'products.view')
    return [] as T
  }
  if (m === 'GET' && p === '/categories') {
    return d.categories.map((c) => ({ id: c.id, name: c.name, slug: c.slug, productCount: d.products.filter((x) => x.categoryId === c.id).length })) as T
  }
  // v1.19 sizes and colours.
  if (m === 'POST' && p === '/products/variants') {
    requirePerm(perms, 'products.manage')
    const name = String(body?.name || '').trim()
    if (!name) throw new ApiError(400, 'give the product a name')
    const cat = d.categories.find((c) => c.id === Number(body?.categoryId)) || d.categories[0]
    const group = `vg:${d.seq.product}`
    const ids = demoAddVariants(d, {
      id: 0, sku: '', barcode: '', name, categoryId: cat.id, priceCents: Math.max(0, Number(body?.priceCents) || 0),
      costCents: Math.max(0, Number(body?.costCents) || 0), stockQtyMilli: 0, trackStock: body?.trackStock !== false,
      isGiftCard: false, active: true, updatedAt: nowIso(), unit: String(body?.unit || 'pc'), allowFraction: false, trackBatches: false,
    }, group, name, body?.variants)
    audit(user.id, user.username, 'PRODUCT_CREATED', 'product', name, `in ${ids.length} sizes and colours`)
    persist()
    return { group, ids } as T
  }
  const variantsOf = p.match(/^\/products\/(\d+)\/variants$/)
  if (m === 'POST' && variantsOf) {
    requirePerm(perms, 'products.manage')
    const prod = d.products.find((x) => x.id === Number(variantsOf[1]))
    if (!prod) throw new ApiError(404, 'product not found')
    const was = { ...prod }
    if (!prod.variantGroup) {
      const size = String(body?.ownSize ?? '').trim()
      const colour = String(body?.ownColour ?? '').trim()
      if (!size && !colour) throw new ApiError(400, 'say which size or colour the stock you already have is')
      Object.assign(prod, { variantGroup: `vg:p${prod.id}`, variantName: prod.name, variantSize: size, variantColour: colour, name: variantFullName(prod.name, size, colour), updatedAt: nowIso() })
    }
    try {
      const ids = demoAddVariants(d, prod, prod.variantGroup!, prod.variantName!, body?.variants)
      audit(user.id, user.username, 'PRODUCT_VARIANTS_ADDED', 'product', prod.variantName!, `${ids.length} sizes and colours added`)
      persist()
      return { group: prod.variantGroup, ids } as T
    } catch (e) {
      d.products[d.products.indexOf(prod)] = was
      throw e
    }
  }
  if (m === 'POST' && p === '/products') {
    requirePerm(perms, 'products.manage')
    const sku = String(body?.sku || '').trim() || `SKU-${d.seq.product}`
    if (d.products.some((x) => x.sku === sku)) throw new ApiError(409, 'sku already exists')
    const cat = d.categories.find((c) => c.id === Number(body?.categoryId)) || d.categories[0]
    const isGiftCard = !!body?.isGiftCard
    const prod = {
      id: d.seq.product++, sku, barcode: String(body?.barcode || ''), name: String(body?.name || ''),
      categoryId: cat.id, priceCents: Math.max(0, Number(body?.priceCents) || 0),
      costCents: Math.max(0, Number(body?.costCents) || 0), stockQtyMilli: Math.max(0, Math.round(Number(body?.stockQtyMilli) || 0)),
      trackStock: isGiftCard ? false : body?.trackStock !== false, // gift cards sell value, not shelf stock
      isGiftCard, active: body?.active !== false, updatedAt: nowIso(),
      unit: String(body?.unit || 'pc'),
      allowFraction: !!body?.allowFraction,
      trackBatches: !!body?.trackBatches,
    }
    d.products.push(prod)
    audit(user.id, user.username, 'PRODUCT_CREATED', 'product', String(prod.id), prod.name)
    persist()
    return productDTO(prod) as T
  }
  const prodMatch = p.match(/^\/products\/(\d+)$/)
  if (prodMatch) {
    const prod = d.products.find((x) => x.id === Number(prodMatch[1]))
    if (!prod) throw new ApiError(404, 'product not found')
    if (m === 'PUT') {
      requirePerm(perms, 'products.manage')
      if (prod.variantGroup) {
        const size = body?.variantSize !== undefined ? String(body.variantSize).trim() : prod.variantSize ?? ''
        const colour = body?.variantColour !== undefined ? String(body.variantColour).trim() : prod.variantColour ?? ''
        if (!size && !colour) throw new ApiError(400, 'give it a size or a colour')
        const mates = d.products.filter((x) => x.variantGroup === prod.variantGroup && x.id !== prod.id)
        if (mates.some((x) => variantKey(x.variantSize ?? '', x.variantColour ?? '') === variantKey(size, colour))) throw new ApiError(400, `this product already has ${variantLabel(size, colour)}`)
        const shared = String(body?.variantName ?? prod.variantName ?? '').trim() || prod.variantName!
        Object.assign(prod, { variantName: shared, variantSize: size, variantColour: colour, name: variantFullName(shared, size, colour) })
        for (const x of mates) {
          Object.assign(x, { variantName: shared, name: variantFullName(shared, x.variantSize ?? '', x.variantColour ?? '') })
          if (body?.applyToVariants) {
            for (const k of ['categoryId', 'priceCents', 'costCents'] as const) if (body[k] !== undefined) x[k] = Number(body[k])
          }
          x.updatedAt = nowIso()
        }
      } else if (body?.name !== undefined) prod.name = String(body.name)
      if (body?.sku !== undefined) prod.sku = String(body.sku)
      if (body?.barcode !== undefined) prod.barcode = String(body.barcode)
      if (body?.categoryId !== undefined) prod.categoryId = Number(body.categoryId)
      if (body?.priceCents !== undefined) prod.priceCents = Math.max(0, Number(body.priceCents))
      if (body?.costCents !== undefined) prod.costCents = Math.max(0, Number(body.costCents))
      if (body?.stockQtyMilli !== undefined) prod.stockQtyMilli = Math.max(0, Math.round(Number(body.stockQtyMilli)))
      if (body?.trackStock !== undefined) prod.trackStock = !!body.trackStock
      if (body?.unit !== undefined) prod.unit = String(body.unit) || 'pc'
      if (body?.allowFraction !== undefined) prod.allowFraction = !!body.allowFraction
      if (body?.trackBatches !== undefined) prod.trackBatches = !!body.trackBatches
      if (body?.isGiftCard !== undefined) {
        prod.isGiftCard = !!body.isGiftCard
        if (prod.isGiftCard) prod.trackStock = false // server parity: value, not shelf stock
      }
      if (body?.active !== undefined) prod.active = !!body.active
      prod.updatedAt = nowIso()
      audit(user.id, user.username, 'PRODUCT_UPDATED', 'product', String(prod.id), prod.name)
      persist()
      return productDTO(prod) as T
    }
    if (m === 'DELETE') {
      requirePerm(perms, 'products.manage')
      prod.active = false
      audit(user.id, user.username, 'PRODUCT_DEACTIVATED', 'product', String(prod.id), prod.name)
      persist()
      return { deactivated: true } as T
    }
  }
  const adjMatch = p.match(/^\/products\/(\d+)\/adjust-stock$/)
  if (m === 'POST' && adjMatch) {
    requirePerm(perms, 'products.manage')
    const prod = d.products.find((x) => x.id === Number(adjMatch[1]))
    if (!prod) throw new ApiError(404, 'product not found')
    const deltaMilli = Math.round(Number(body?.deltaMilli) || 0)
    if (!deltaMilli) throw new ApiError(400, 'deltaMilli must be non-zero')
    adjustStock(prod.id, deltaMilli)
    prod.updatedAt = nowIso()
    audit(user.id, user.username, 'STOCK_ADJUSTED', 'product', String(prod.id), `${deltaMilli > 0 ? '+' : ''}${fmtQty(deltaMilli)} ${body?.reason || ''}`.trim())
    persist()
    return productDTO(prod) as T
  }

  // ---- v1.8.0 batch/expiry lots (mirror of internal/handlers/batches.go) ----
  const batchListMatch = p.match(/^\/products\/(\d+)\/batches$/)
  if (m === 'GET' && batchListMatch) {
    requirePerm(perms, 'products.manage')
    const prod = d.products.find((x) => x.id === Number(batchListMatch[1]))
    if (!prod) throw new ApiError(404, 'product not found')
    const x = d as DemoDBX
    const lots = (x.productBatches || []).filter((b) => b.productId === prod.id)
      // ACTIVE first, then RECALLED, then exhausted — inside each group
      // dated lots by expiry (undated last), oldest receipt first (FEFO).
      .sort((a, b) => {
        const rank = (s: string) => (s === 'ACTIVE' ? 0 : s === 'RECALLED' ? 1 : 2)
        return rank(a.status) - rank(b.status) ||
          (a.expiryDate === '' ? 1 : 0) - (b.expiryDate === '' ? 1 : 0) ||
          a.expiryDate.localeCompare(b.expiryDate) ||
          a.id - b.id
      })
      .map(batchDTO)
    return lots as T
  }
  if (m === 'POST' && batchListMatch) {
    requirePerm(perms, 'products.manage')
    const prod = d.products.find((x) => x.id === Number(batchListMatch[1]))
    if (!prod) throw new ApiError(404, 'product not found')
    if (!prod.trackBatches) throw new ApiError(400, 'product does not track batches')
    const qtyMilli = Math.round(Number(body?.qtyMilli) || 0)
    if (qtyMilli <= 0 || qtyMilli > MAX_QTY_MILLI) throw new ApiError(400, 'quantity out of range')
    if (qtyMilli % 1000 !== 0) throw new ApiError(400, 'goods-in quantity must be whole units')
    const costCents = Math.max(0, Math.round(Number(body?.costCents) || 0))
    const expiryDate = String(body?.expiryDate || '')
    if (expiryDate !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) throw new ApiError(400, 'expiry date must be YYYY-MM-DD (or empty)')
    const batchNo = String(body?.batchNo || '').trim()
    if (batchNo.length > 80) throw new ApiError(400, 'batch number too long (max 80)')
    const x = d as DemoDBX
    x.productBatches = x.productBatches || []
    const lot: DemoProductBatch = {
      id: x.productBatches.reduce((m2, b) => Math.max(m2, b.id), 0) + 1,
      productId: prod.id,
      batchNo,
      expiryDate,
      qtyReceivedMilli: qtyMilli,
      qtyRemainingMilli: qtyMilli,
      costCents: costCents || prod.costCents, // 0 = use the product's cost (server parity)
      supplierId: Math.max(0, Math.round(Number(body?.supplierId) || 0)),
      reference: String(body?.note || '').slice(0, 80),
      status: 'ACTIVE',
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    x.productBatches.push(lot)
    // Goods-in moves BOTH sides (lot + projection), like CreateBatchGoodsIn.
    prod.stockQtyMilli += qtyMilli
    prod.updatedAt = nowIso()
    audit(user.id, user.username, 'BATCH_GOODS_IN', 'product', String(prod.id), `batch "${batchNo}" expiry ${expiryDate} qty ${qtyMilli}`)
    persist()
    return batchDTO(lot) as T
  }
  const recallMatch = p.match(/^\/batches\/(\d+)\/recall$/)
  if (m === 'POST' && recallMatch) {
    requirePerm(perms, 'products.manage')
    const x = d as DemoDBX
    const lot = (x.productBatches || []).find((b) => b.id === Number(recallMatch[1]))
    if (!lot) throw new ApiError(404, 'batch not found')
    if (lot.status === 'RECALLED') throw new ApiError(409, 'batch already recalled')
    const reason = String(body?.reason || '').trim()
    if (!reason) throw new ApiError(400, 'a recall reason is required')
    const prod = d.products.find((pp) => pp.id === lot.productId)
    if (prod && lot.qtyRemainingMilli > 0) {
      // The goods physically leave: projection loses the remaining stock.
      prod.stockQtyMilli = Math.max(0, prod.stockQtyMilli - lot.qtyRemainingMilli)
      prod.updatedAt = nowIso()
    }
    lot.status = 'RECALLED'
    lot.qtyRemainingMilli = 0
    lot.updatedAt = nowIso()
    audit(user.id, user.username, 'BATCH_RECALLED', 'product', String(lot.productId), `batch ${lot.id}: ${reason.slice(0, 200)}`)
    persist()
    return batchDTO(lot) as T
  }
  if (m === 'GET' && p === '/reports/expiry') {
    requirePerm(perms, 'reports.view')
    const days = q.get('days') !== null ? Number(q.get('days')) : 30
    if (Number.isNaN(days)) throw new ApiError(400, 'days must be a number (-1 = all)')
    const x = d as DemoDBX
    const todayStr = new Date().toISOString().slice(0, 10)
    const horizon = days >= 0 ? new Date(Date.now() + days * 864e5).toISOString().slice(0, 10) : ''
    const rows = (x.productBatches || [])
      .filter((b) => b.expiryDate !== '' && b.qtyRemainingMilli > 0 && b.status !== 'RECALLED' && (days < 0 || b.expiryDate <= horizon))
      .sort((a, b) => a.expiryDate.localeCompare(b.expiryDate) || a.id - b.id)
      .map((b) => {
        const prod = d.products.find((pp) => pp.id === b.productId)
        return {
          batchId: b.id,
          productId: b.productId,
          name: prod ? prod.name : '',
          sku: prod ? prod.sku : '',
          batchNo: b.batchNo,
          expiryDate: b.expiryDate,
          qtyRemainingMilli: b.qtyRemainingMilli,
          costCents: b.costCents,
          valueCents: lineTotalCents(b.costCents, b.qtyRemainingMilli),
          status: b.status,
        }
      })
    const expired = rows.filter((r) => r.expiryDate < todayStr)
    const soon = rows.filter((r) => r.expiryDate >= todayStr)
    const valueCents = rows.reduce((s, r) => s + r.valueCents, 0)
    return { days, expired, soon, valueCents } as T
  }
  // Product photo upload (multipart 'file', ≤2 MB, raster images only, 
  // stored as a data URL, served public from the GET image route).
  const imgMatch = p.match(/^\/products\/(\d+)\/image$/)
  if (m === 'POST' && imgMatch) {
    requirePerm(perms, 'products.manage')
    const prod = d.products.find((x) => x.id === Number(imgMatch[1]))
    if (!prod) throw new ApiError(404, 'product not found')
    const file = body instanceof FormData ? (body.get('file') as File | null) : null
    if (!file) throw new ApiError(400, "multipart file field required ('file')")
    if (file.size > 2 << 20) throw new ApiError(413, 'image too large (max 2 MB)')
    const mime = (file as File & { type?: string }).type || ''
    if (!mime.startsWith('image/') || mime.includes('svg')) {
      throw new ApiError(422, 'only png, jpeg, webp or gif images are allowed')
    }
    const buf = new Uint8Array(await file.arrayBuffer())
    if (!sniffedImage(buf)) throw new ApiError(422, 'file content is not a recognised image')
    const dataUrl = `data:${mime};base64,${bytesToBase64(buf)}`
    const x = d as DemoDBX
    x.productImages = { ...(x.productImages || {}), [String(prod.id)]: dataUrl }
    prod.updatedAt = nowIso()
    audit(user.id, user.username, 'PRODUCT_IMAGE_SET', 'product', String(prod.id), `${buf.length} bytes`)
    persist()
    return { imageUrl: dataUrl } as T
  }
  if (m === 'DELETE' && imgMatch) {
    requirePerm(perms, 'products.manage')
    const prod = d.products.find((x) => x.id === Number(imgMatch[1]))
    if (!prod) throw new ApiError(404, 'product not found')
    const x = d as DemoDBX
    if (x.productImages) {
      const next = { ...x.productImages }
      delete next[String(prod.id)]
      x.productImages = next
    }
    prod.updatedAt = nowIso()
    audit(user.id, user.username, 'PRODUCT_IMAGE_CLEARED', 'product', String(prod.id), '')
    persist()
    return { deleted: true } as T
  }
  if (m === 'POST' && p === '/products/import') {
    requirePerm(perms, 'products.manage')
    const text = await (body instanceof FormData ? (body.get('file') as File)?.text?.() : Promise.resolve(''))
    if (!text) throw new ApiError(400, 'CSV file required (multipart field \'file\')')
    const records = parseCSV(text)
    if (records.length < 2) throw new ApiError(400, 'empty CSV')
    const header = records[0].map((h) => h.trim().toLowerCase().replace(/^\ufeff/, ''))
    const col = (k: string) => header.indexOf(k)
    for (const want of ['sku', 'barcode', 'name', 'category', 'price', 'cost', 'stock', 'track_stock', 'active']) {
      if (col(want) < 0) throw new ApiError(400, 'missing column ' + want + ' (use the template endpoint)')
    }
    let created = 0
    let updated = 0
    for (const r of records.slice(1)) {
      const get = (k: string) => (r[col(k)] || '').trim()
      const name = get('name')
      if (!name) continue
      const cents = (s: string) => Math.round(parseFloat(s.replace(/,/g, '')) * 100) || 0
      let cat = d.categories.find((c) => c.name.toLowerCase() === get('category').toLowerCase())
      if (!cat && get('category')) {
        cat = { id: d.seq.cat++, name: get('category'), slug: get('category').toLowerCase().replace(/[^a-z0-9]+/g, '-'), sortOrder: d.categories.length }
        d.categories.push(cat)
      }
      cat = cat || d.categories[0]
      const existing = get('sku') ? d.products.find((x) => x.sku === get('sku')) : undefined
      const fields = {
        barcode: get('barcode'), name, categoryId: cat.id,
        priceCents: cents(get('price')), costCents: cents(get('cost')),
        // CSV stock is typed in UNITS; the store keeps milli.
        stockQtyMilli: Math.round((parseFloat(get('stock')) || 0) * 1000),
        trackStock: ['true', '1', 'yes'].includes(get('track_stock').toLowerCase()),
        active: ['true', '1', 'yes'].includes(get('active').toLowerCase()),
      }
      if (existing) {
        Object.assign(existing, fields)
        existing.updatedAt = nowIso()
        updated++
      } else {
        d.products.push({ id: d.seq.product++, sku: get('sku') || `SKU-${d.seq.product}`, ...fields, isGiftCard: false, updatedAt: nowIso() })
        created++
      }
    }
    audit(user.id, user.username, 'PRODUCTS_IMPORTED', 'product', '', `created ${created}, updated ${updated}`)
    persist()
    return { created, updated } as T
  }
  if (m === 'POST' && p === '/categories') {
    requirePerm(perms, 'products.manage')
    const name = String(body?.name || '').trim()
    if (!name) throw new ApiError(400, 'name required')
    const cat = { id: d.seq.cat++, name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), sortOrder: d.categories.length }
    d.categories.push(cat)
    audit(user.id, user.username, 'CATEGORY_CREATED', 'category', String(cat.id), name)
    persist()
    return cat as T
  }
  const catMatch = p.match(/^\/categories\/(\d+)$/)
  if (catMatch) {
    const cat = d.categories.find((x) => x.id === Number(catMatch[1]))
    if (!cat) throw new ApiError(404, 'category not found')
    if (m === 'PUT') {
      requirePerm(perms, 'products.manage')
      cat.name = String(body?.name || cat.name)
      cat.slug = cat.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      audit(user.id, user.username, 'CATEGORY_UPDATED', 'category', String(cat.id), cat.name)
      persist()
      return cat as T
    }
    if (m === 'DELETE') {
      requirePerm(perms, 'products.manage')
      if (d.products.some((x) => x.categoryId === cat.id)) throw new ApiError(409, 'category has products, move them first')
      d.categories = d.categories.filter((x) => x.id !== cat.id)
      audit(user.id, user.username, 'CATEGORY_DELETED', 'category', String(cat.id), cat.name)
      persist()
      return { deleted: true } as T
    }
  }

  // orders
  if (m === 'GET' && p === '/orders') {
    requirePerm(perms, 'orders.view')
    let list = [...d.orders].sort((a, b) => b.id - a.id)
    const status = q.get('status')
    if (status) list = list.filter((o) => o.status === status)
    const search = (q.get('search') || '').toLowerCase()
    if (search) {
      list = list.filter((o) =>
        o.number.toLowerCase().includes(search) ||
        o.customerName.toLowerCase().includes(search) ||
        o.payments.some((pay) => pay.mpesaReceipt.toLowerCase().includes(search) || pay.phone.includes(search)))
    }
    const cashierId = q.get('cashierId')
    if (cashierId) list = list.filter((o) => String(o.cashierId) === cashierId)
    const from = q.get('from')
    if (from) list = list.filter((o) => o.createdAt >= from + 'T00:00:00')
    // Exclusive upper bound, matching the server: a 23:59:59.999 sale
    // belongs to its own day (the old T23:59:59 compare dropped it).
    const to = q.get('to')
    if (to) {
      const toExcl = new Date(Date.parse(to + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10) + 'T00:00:00'
      list = list.filter((o) => o.createdAt < toExcl)
    }
    const limit = Math.min(200, Number(q.get('limit')) || 50)
    const offset = Number(q.get('offset')) || 0
    return list.slice(offset, offset + limit).map(orderDTO) as T
  }
  if (m === 'GET' && p === '/orders/cashiers') {
    requirePerm(perms, 'orders.view')
    if (!perms.includes('orders.view.all')) throw new ApiError(403, 'the cashier filter needs full order access')
    return db!.users.filter((u) => u.active).map((u) => ({ id: u.id, name: u.fullName || u.username })).sort((a, b) => a.name.localeCompare(b.name)) as T
  }
  const orderMatch = p.match(/^\/orders\/(\d+)$/)
  if (m === 'GET' && orderMatch) {
    requirePerm(perms, 'orders.view')
    const o = d.orders.find((x) => x.id === Number(orderMatch[1]))
    if (!o) throw new ApiError(404, 'order not found')
    const dto = orderDTO(o) as Record<string, unknown>
    // v1.10 demo eTIMS: a paid sale made after "connecting" shows a TEST
    // signature (nothing is sent anywhere in the demo).
    if (d.settings.etims_enabled === 'true' && o.status === 'PAID' && o.createdAt >= (d.settings.etims_enabled_at || '~')) {
      const n = o.id
      const k = new Date(new Date(o.createdAt).getTime() + 3 * 3600_000).toISOString().replace(/\D/g, '').slice(0, 14)
      const sign = `DEMO${String(n).padStart(4, '0')}TESTSIGN`.slice(0, 16)
      dto.etims = {
        status: 'signed', invcNo: n, curRcptNo: n, totRcptNo: n, intrlData: `DEMOINTERNAL${String(n).padStart(6, '0')}`,
        rcptSign: sign, sdcDateTime: k, sdcId: 'KRACU0100000001', mrcNo: 'WIS01000001', attempts: 1,
        qr: `https://etims-sbx.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data=${encodeURIComponent((d.settings.kra_pin || '') + '00' + sign)}`,
      }
    }
    return dto as T
  }
  // WhatsApp queue (demo): automatic-only since v1.5.0 — demo mode never
  // sends, so the admin list is empty and the test send fakes success.
  if (m === 'GET' && p === '/whatsapp/jobs') {
    requirePerm(perms, 'settings.manage')
    return { jobs: [] } as T
  }
  if (m === 'POST' && p === '/whatsapp/test') {
    requirePerm(perms, 'settings.manage')
    const raw = String(body?.phone || '').replace(/[^0-9]/g, '')
    const intl = raw.startsWith('0') ? '254' + raw.slice(1) : raw
    if (intl.length < 10) throw new ApiError(422, 'not a Kenyan mobile number: ' + (body?.phone || ''))
    return { sent: true, phone: intl } as T
  }
  if (m === 'POST' && p.match(/^\/whatsapp\/jobs\/(\d+)\/retry$/)) {
    requirePerm(perms, 'settings.manage')
    throw new ApiError(404, 'job not found')
  }
  if (m === 'POST' && p === '/whatsapp/verify-receipt') {
    requirePerm(perms, 'settings.manage')
    // Demo has no real watermark engine; answer with the shape the
    // Settings panel expects so the flow is demonstrable.
    return { valid: true, layer: 'block', orderId: 42, number: 'ORD-1042', orderStatus: 'PAID', totalCents: 55000, totalMatchesOrder: true, issuedAt: new Date().toISOString() } as T
  }
  // Share-via-WhatsApp, server leg (v1.6.0). The demo has no gateway, so
  // it mirrors the refusal the real till gives when no token is set —
  // the UI falls back to the device share paths either way.
  const rpMatch = p.match(/^\/orders\/(\d+)\/receipt-phone$/)
  if (m === 'POST' && rpMatch) {
    requirePerm(perms, 'orders.view')
    const o = d.orders.find((x) => x.id === Number(rpMatch[1]))
    if (!o) throw new ApiError(404, 'order not found')
    const digits = waDigits(String(body?.phone || ''))
    if (!waValid(digits)) throw new ApiError(400, 'Type the whole number, like 0712 345 678.')
    ;(o as any).customerPhone = digits
    return { phone: digits } as T
  }
  const waSendMatch = p.match(/^\/orders\/(\d+)\/whatsapp-send$/)
  if (m === 'POST' && waSendMatch) {
    requirePerm(perms, 'orders.view')
    const o = d.orders.find((x) => x.id === Number(waSendMatch[1]))
    if (!o) throw new ApiError(404, 'order not found')
    if (o.status !== 'PAID') throw new ApiError(409, 'only a PAID sale can be sent to the customer’s WhatsApp')
    throw new ApiError(409, 'WhatsApp sending is not set up on this till. Share the image from this device instead.')
  }
  if (m === 'POST' && p === '/orders/checkout') {
    requirePerm(perms, 'pos.sell')
    const items = Array.isArray(body?.items) ? body.items : []
    if (items.length === 0) throw new ApiError(400, 'cart is empty')
    const laybySale = !!demoLaybySale && body?.clientUuid === demoLaybySale
    // resolve lines (override price only with permission)
    // v1.15 packs: a pack line prices as packs × pack price (calcQty /
    // calcPrice) and is stored in base units, as the server does.
    const lines: { product: DemoDB['products'][number]; qtyMilli: number; unitPriceCents: number; calcQty: number; calcPrice: number; unit?: ProductUnit; packsMilli?: number }[] = []
    for (const it of items) {
      const prod = d.products.find((x) => x.id === Number(it.productId))
      if (!prod || (!prod.active && !body?._replay)) throw new ApiError(400, 'product not found or inactive')
      if (it.unitId) {
        const u = (d.productUnits ?? []).find((x) => x.id === Number(it.unitId))
        if (!u || u.productId !== prod.id) throw new ApiError(400, 'that pack is not a pack of ' + prod.name)
        if (u.priceCents <= 0 || (!u.active && !body?._replay)) throw new ApiError(400, `${prod.name} is not sold as a ${u.name}`)
        const packsMilli = Math.round(Number(it.qtyMilli) || 0)
        if (packsMilli < 1000 || packsMilli % 1000 !== 0) throw new ApiError(422, `${u.name} is sold in whole packs`)
        if (it.unitPriceCents !== undefined && Number(it.unitPriceCents) !== u.priceCents) throw new ApiError(400, "a pack's price cannot be changed at the till")
        const base = (packsMilli / 1000) * u.factorMilli
        if (base > MAX_QTY_MILLI) throw new ApiError(422, 'quantity exceeds maximum')
        if (prod.trackStock && base > prod.stockQtyMilli && !body?._replay) throw new ApiError(400, `insufficient stock for ${prod.name} (${fmtQty(prod.stockQtyMilli)} left)`)
        lines.push({ product: prod, qtyMilli: base, unitPriceCents: Math.round((u.priceCents * 1000) / u.factorMilli), calcQty: packsMilli, calcPrice: u.priceCents, unit: u, packsMilli })
        continue
      }
      // v1.8.0: integer milli-units — 1000 = one unit, min 1 milli.
      const qtyMilli = Math.round(Number(it.qtyMilli) || 0)
      if (qtyMilli < 1 || qtyMilli > MAX_QTY_MILLI) throw new ApiError(400, 'quantity out of range (1 milli to 100k units)')
      // Whole-unit products reject sub-unit lines (the server does too).
      if (!prod.allowFraction && qtyMilli % 1000 !== 0) {
        throw new ApiError(400, `${prod.name} sells whole units only (${prod.unit || 'pc'}), ask for a whole amount`)
      }
      if (prod.trackStock && qtyMilli > prod.stockQtyMilli && !body?._replay) throw new ApiError(400, `insufficient stock for ${prod.name} (${fmtQty(prod.stockQtyMilli)} left)`)
      let unit = prod.priceCents
      if (it.unitPriceCents !== undefined && Number(it.unitPriceCents) !== prod.priceCents) {
        if (!perms.includes('payments.override_price') && !laybySale) throw new ApiError(403, 'price override needs permission')
        unit = Math.max(0, Number(it.unitPriceCents))
      }
      lines.push({ product: prod, qtyMilli, unitPriceCents: unit, calcQty: qtyMilli, calcPrice: unit })
    }
    // idempotent replay (offline sync); v1.15: the same id with a
    // different basket is a different sale (services/offline_tabs.go).
    const fingerprint = body?.clientUuid ? demoFingerprint(body) : ''
    if (body?.clientUuid) {
      const existing = d.orders.find((o) => o.clientUuid === body.clientUuid)
      if (existing) {
        if (existing.fingerprint && existing.fingerprint !== fingerprint) throw new ApiError(409, DEMO_ID_REUSED)
        return orderDTO(existing) as T
      }
    }
    const taxPercent = Number(d.settings.tax_percent) || 16
    const taxIncluded = (d.settings.tax_included ?? 'true') === 'true'
    const t = cartTotals(lines.map((l) => ({ qtyMilli: l.calcQty, unitPriceCents: l.calcPrice, vatRate: demoVat(l.product).vatRate })), taxPercent, taxIncluded)
    const rawMethod = body?.paymentMethod
    if (rawMethod === 'layby' && !laybySale) throw new ApiError(400, 'a lay-by sale is finished from the Lay-by screen')
    if (laybySale && (body?.discountCents || body?.redeemPoints || (Array.isArray(body?.splitPayments) && body.splitPayments.length))) {
      throw new ApiError(400, 'a lay-by sale takes no discount, points or split payment')
    }
    const method =
      laybySale ? 'layby'
      : rawMethod === 'mpesa' ? 'mpesa'
      : rawMethod === 'account' ? 'account'
      : rawMethod === 'credit' ? 'credit'
      : rawMethod === 'paystack' ? 'paystack'
      : 'cash'
    const mode = method === 'mpesa'
      ? (body?.paymentMode || d.settings.payment_mode || 'auto')
      : method === 'cash' ? 'cash' : ''
    // Tab checkout, store-credit checkout and loyalty redemption all need a
    // live customer up front (server parity: active, and the charge fits
    // inside the limit/wallet, points inside the balance).
    const wantPoints = Math.round(Number(body?.redeemPoints) || 0)
    let tabCustomer: DemoCustomer | undefined
    if (method === 'account' || method === 'credit' || wantPoints > 0) {
      const cid = Number(body?.customerId) || 0
      if (!cid) throw new ApiError(400, `${wantPoints > 0 ? 'redeeming points' : method === 'credit' ? 'store credit' : 'tab'} checkout needs a customer`)
      tabCustomer = d.customers.find((x) => x.id === cid)
      if (!tabCustomer) throw new ApiError(404, 'customer not found')
      if (!tabCustomer.active && !(body?._replay && method === 'account')) throw new ApiError(409, 'customer is inactive')
    }
    // Order-level discount (server parity: permission-gated, must stay
    // below the subtotal; tax is recomputed on the discounted subtotal).
    const discount = Math.round(Number(body?.discountCents) || 0)
    if (discount < 0 || discount >= t.subtotal) {
      throw new ApiError(400, `discount out of range (0 to ${t.subtotal - 1})`)
    }
    if (discount > 0 && !perms.includes('payments.apply_discount')) {
      throw new ApiError(403, "Your role can't give discounts. Ask a manager.")
    }
    // v1.15 discount cap (services/limits.go)
    if (discount > 0) {
      const capPct = demoCap(d.roles.find((r) => r.id === user.roleId)?.maxDiscountPct, d.settings.discount_cap_pct)
      if (capPct > 0 && discount * 100 > capPct * t.subtotal) {
        demoApprove(d, user, perms, 'limits.override', body,
          `A ${Math.round((discount * 100) / t.subtotal)}% discount is over the ${capPct}% this till allows. A supervisor needs to approve it.`)
      }
    }
    // v1.11 per-line VAT (server parity: money.ComputeLines)
    const vatLines = lines.map((l) => ({ amountCents: lineTotalCents(l.calcPrice, l.calcQty), rate: demoVat(l.product).vatRate }))
    let priced = computeLines(vatLines, discount, 0, taxIncluded)
    let taxCents = priced.taxCents
    const totalCents = priced.totalCents
    // Loyalty redemption: points × point value, capped at a configured
    // share of the order total (whole points only). Spent points are
    // deducted now and refunded automatically if the order is voided.
    let pointCents = Math.round(Number(d.settings.loyalty_point_cents))
    if (isNaN(pointCents) || pointCents < 0) pointCents = 100
    let maxPct = Math.round(Number(d.settings.loyalty_max_percent))
    if (isNaN(maxPct) || maxPct < 0 || maxPct > 100) maxPct = 50
    let redeemCents = 0
    let redeemSpent = 0
    if (wantPoints > 0) {
      if (!perms.includes('loyalty.redeem')) throw new ApiError(403, "Your role can't redeem loyalty points. Ask a manager.")
      if ((d.settings.loyalty_enabled ?? 'true') === 'false') throw new ApiError(400, 'loyalty program is disabled')
      if (!tabCustomer) throw new ApiError(400, 'redeeming points needs a customer')
      const capCents = (totalCents * maxPct) / 100
      redeemCents = wantPoints * pointCents
      if (redeemCents > capCents) {
        redeemCents = pointCents > 0 ? Math.floor(capCents / pointCents) * pointCents : 0
      }
      if (redeemCents < 0) redeemCents = 0
      if (pointCents > 0) redeemSpent = Math.floor(redeemCents / pointCents)
      if (redeemSpent === 0) throw new ApiError(400, 'points value too small to apply on this order')
      if (tabCustomer.loyaltyPoints < redeemSpent) {
        throw new ApiError(409, `not enough loyalty points: has ${tabCustomer.loyaltyPoints}, wants ${redeemSpent}`)
      }
    }
    // Payable is what changes hands (discount + points already applied).
    const payable = Math.max(0, totalCents - redeemCents)
    if (redeemCents > 0) {
      priced = computeLines(vatLines, discount, redeemCents, taxIncluded)
      taxCents = priced.taxCents
    }
    // ---- Split / mixed tender validation (server parity): legs must sum
    // exactly to the payable, at most one async leg (mpesa), no account
    // tabs; credit legs need a live customer and wallet coverage. (Card
    // legs rode the retired Paystack rail — removed v1.4.4.)
    const rawLegs: any[] = Array.isArray(body?.splitPayments) ? body.splitPayments : []
    const isSplit = rawLegs.length > 0
    const splitLegs: { method: 'cash' | 'mpesa' | 'credit'; amountCents: number; phone: string; email: string; mode: string }[] = []
    if (isSplit) {
      if (method === 'account') throw new ApiError(400, 'split tender cannot include account tabs')
      let sum = 0
      let asyncCount = 0
      for (const lg of rawLegs) {
        const lm = String(lg?.method || '')
        if (lm !== 'cash' && lm !== 'mpesa' && lm !== 'credit') {
          throw new ApiError(400, `invalid split method "${lm}"`)
        }
        const amt = Math.round(Number(lg?.amountCents) || 0)
        if (!(amt > 0)) throw new ApiError(400, 'split legs need positive amounts')
        sum += amt
        if (lm === 'mpesa') asyncCount++
        splitLegs.push({
          method: lm, amountCents: amt,
          phone: String(lg?.phone || ''), email: String(lg?.email || ''),
          mode: lm === 'cash'
            ? 'cash'
            : lm === 'mpesa'
              ? String(body?.paymentMode || d.settings.payment_mode || 'auto')
              : '',
        })
      }
      if (sum !== payable) throw new ApiError(400, `split total (${sum}) does not match the amount due (${payable})`)
      if (asyncCount > 1) throw new ApiError(400, 'only one of the two payments can be M-Pesa or card')
      const creditTotal = splitLegs.filter((l) => l.method === 'credit').reduce((s, l) => s + l.amountCents, 0)
      if (creditTotal > 0) {
        const cid = Number(body?.customerId) || 0
        if (!cid) throw new ApiError(400, 'credit split needs a customer')
        tabCustomer = d.customers.find((x) => x.id === cid)
        if (!tabCustomer) throw new ApiError(404, 'customer not found')
        if (!tabCustomer.active) throw new ApiError(409, 'customer is inactive')
        const wallet = Math.round(Number((tabCustomer as any).storeCreditCents) || 0)
        if (wallet < creditTotal) throw new ApiError(409, `not enough store credit: has ${wallet}, needs ${creditTotal}`)
        ;(tabCustomer as any).storeCreditCents = wallet - creditTotal
      }
    }
    const o: DemoOrder = {
      id: d.seq.order++, number: nextOrderNumber(d), status: 'PENDING',
      subtotalCents: t.subtotal, taxCents: taxCents, totalCents: payable,
      cashierId: user.id, customerName: tabCustomer ? tabCustomer.name : String(body?.customerName || ''),
      customerId: tabCustomer ? tabCustomer.id : 0, note: String(body?.note || ''),
      clientUuid: String(body?.clientUuid || ''), discrepancy: false, fingerprint,
      // Offline replay keeps the sale's real time (server parity, H3).
      createdAt: body?._replay && body?.offlineCapturedAt ? String(body.offlineCapturedAt) : nowIso(), paidAt: '', voidedAt: '', voidReason: '',
      items: lines.map((l, i) => ({
        id: d.seq.item++, productId: l.product.id, name: l.product.name, sku: l.product.sku,
        qtyMilli: l.qtyMilli, unitPriceCents: l.unitPriceCents,
        lineTotalCents: lineTotalCents(l.calcPrice, l.calcQty),
        ...(l.unit ? { unitName: l.unit.name, unitFactorMilli: l.unit.factorMilli, unitQtyMilli: l.packsMilli } : {}),
        costCents: l.product.costCents || 0, // v1.7 cost snapshot, as the server does
        // v1.11 per-line VAT frozen on the line, as the server does
        taxType: demoVat(l.product).vatType, taxRate: vatLines[i].rate,
        taxCents: priced.lines[i].taxCents, paidCents: priced.lines[i].paidCents,
      })),
      payments: [],
    }
    if (discount > 0) {
      ;(o as any).discountCents = discount
      if (body?.discountLabel) (o as any).discountLabel = String(body.discountLabel).slice(0, 120)
    }
    ;(o as any).pointsRedeemed = redeemSpent
    // v1.17.1: the number typed at checkout stays with the sale, so the
    // receipt's WhatsApp box fills itself (server parity).
    {
      const saved = waDigits(String((tabCustomer as any)?.phone || ''))
      const typed = waDigits(String(body?.customerPhone || ''))
      if (waValid(saved)) (o as any).customerPhone = saved
      else if (waValid(typed)) (o as any).customerPhone = typed
    }
    if (isSplit) {
      // Record each leg as a payment; the async leg rides LAST so the STK
      // simulator / manual completion targets it (payments[last]).
      const asyncLeg = splitLegs.find((l) => l.method === 'mpesa')
      const ordered = asyncLeg ? [...splitLegs.filter((l) => l !== asyncLeg), asyncLeg] : splitLegs
      for (const l of ordered) {
        o.payments.push({
          id: d.seq.pay++, orderId: o.id, method: l.method as 'cash' | 'mpesa' | 'account', mode: l.mode,
          amountCents: l.amountCents, status: 'PENDING' as const, phone: l.phone,
          mpesaReceipt: '', checkoutRequestId: '',
          resultDesc: '', discrepancy: false, createdAt: nowIso(), completedAt: '',
        })
      }
      d.orders.push(o)
      const creditTotal = splitLegs.filter((l) => l.method === 'credit').reduce((s, l) => s + l.amountCents, 0)
      if (creditTotal > 0 && tabCustomer) {
        postCreditLedger(d, tabCustomer.id, o.id, 'credit_redeem', -creditTotal, `store credit payment ${o.number}`, user.id)
      }
      if (redeemSpent > 0 && tabCustomer) {
        postLedger(tabCustomer.id, o.id, 'loyalty', 0, -redeemSpent, 'points redeemed at checkout', user.id)
      }
      if (asyncLeg?.method === 'mpesa') {
        if (asyncLeg.mode !== 'manual') {
          ;(o.payments[o.payments.length - 1] as DemoPayment).checkoutRequestId = 'ws_CO_' + Math.random().toString(36).slice(2, 12)
          simulateStk(o.id)
        } // manual mode: stays PENDING until the receipt code is entered
        // Instant legs complete at the till even while the async leg pends
        // (server parity); a later void refunds them via the existing rules.
        for (const p of o.payments) {
          if (p.method === 'cash' || (p.method as string) === 'credit') {
            p.status = 'COMPLETED'
            p.completedAt = nowIso()
          }
        }
      } else if (!asyncLeg) {
        // All-instant split (cash/credit only): complete now, then finish
        // every leg so reports see the full mixed tender.
        completeOrder(o.id, { method: 'cash', mode: 'cash' })
        for (const p of o.payments) {
          if (p.status === 'PENDING') {
            p.status = 'COMPLETED'
            p.completedAt = nowIso()
          }
        }
      } // paystack async: PENDING until init/verify (501 in the demo)
      audit(user.id, user.username, 'ORDER_CREATED', 'order', String(o.id), `${o.number} split(${ordered.map((l) => l.method).join('+')})`)
      persist()
      return orderDTO(o) as T
    }
    const pay = {
      id: d.seq.pay++, orderId: o.id, method: method as 'cash' | 'mpesa' | 'account', mode: mode as string, amountCents: payable,
      status: 'PENDING' as const, phone: '', mpesaReceipt: '', checkoutRequestId: '',
      resultDesc: '', discrepancy: false, createdAt: nowIso(), completedAt: '',
      tenderedCents: method === 'cash' && Number(body?.cashTenderedCents) >= payable ? Number(body?.cashTenderedCents) : 0,
    }
    if (method === 'layby') {
      const lc = d.customers.find((c) => c.id === Number(body?.customerId))
      if (lc) {
        o.customerId = lc.id
        o.customerName = lc.name
      }
      pay.mode = ''
      ;(pay as any).method = 'layby'
      o.payments.push(pay)
      d.orders.push(o)
      completeOrder(o.id, { method: 'cash', mode: '' })
      audit(user.id, user.username, 'CHECKOUT_LAYBY', 'order', o.number, `lay-by ${String(body?.note || '')}`)
      persist()
      return orderDTO(o) as T
    }
    if (method === 'account') {
      const c = tabCustomer!
      // v1.5.0 policy: any active customer can be charged to tab; the
      // credit-limit field is advisory (server parity — no gate).
      // Stock was fail-fast checked per line above; the guarded deduction
      // happens once at settle time (server parity, never here).
      o.payments.push(pay)
      d.orders.push(o)
      postLedger(c.id, o.id, 'charge', payable, 0, `tab charge ${o.number}`, user.id)
      if (redeemSpent > 0) {
        postLedger(c.id, o.id, 'loyalty', 0, -redeemSpent, 'points redeemed at checkout', user.id)
      }
      audit(user.id, user.username, 'TAB_CHARGED', 'order', o.number, `total ${payable}`)
      persist()
      return orderDTO(o) as T
    } else if (method === 'credit') {
      const c = tabCustomer!
      const wallet = Math.round(Number((c as any).storeCreditCents) || 0)
      if (wallet < payable) {
        throw new ApiError(409, `not enough store credit: has ${wallet}, needs ${payable}`)
      }
      ;(c as any).storeCreditCents = wallet - payable
      o.payments.push(pay)
      d.orders.push(o)
      postCreditLedger(d, c.id, o.id, 'credit_redeem', -payable, `store credit payment ${o.number}`, user.id)
      if (redeemSpent > 0) {
        postLedger(c.id, o.id, 'loyalty', 0, -redeemSpent, 'points redeemed at checkout', user.id)
      }
      audit(user.id, user.username, 'ORDER_CREATED', 'order', String(o.id), `${o.number} credit`)
      completeOrder(o.id, { method: 'credit', mode: '' })
      persist()
      return orderDTO(o) as T
    } else if (method === 'cash') {
      o.payments.push(pay)
      d.orders.push(o)
      if (redeemSpent > 0 && tabCustomer) {
        postLedger(tabCustomer.id, o.id, 'loyalty', 0, -redeemSpent, 'points redeemed at checkout', user.id)
      }
      completeOrder(o.id, { method: 'cash', mode: 'cash' })
    } else if (method === 'paystack') {
      // Server parity: the order is created PENDING and checkout is opened
      // by a separate init call, which the demo answers with 501 below.
      o.payments.push(pay)
      d.orders.push(o)
      if (redeemSpent > 0 && tabCustomer) {
        postLedger(tabCustomer.id, o.id, 'loyalty', 0, -redeemSpent, 'points redeemed at checkout', user.id)
      }
    } else if (mode === 'manual') {
      o.payments.push(pay)
      d.orders.push(o) // stays PENDING until the cashier enters the receipt code
      if (redeemSpent > 0 && tabCustomer) {
        postLedger(tabCustomer.id, o.id, 'loyalty', 0, -redeemSpent, 'points redeemed at checkout', user.id)
      }
    } else {
      pay.phone = String(body?.customerPhone || '')
      pay.checkoutRequestId = 'ws_CO_' + Math.random().toString(36).slice(2, 12)
      o.payments.push(pay)
      d.orders.push(o)
      if (redeemSpent > 0 && tabCustomer) {
        postLedger(tabCustomer.id, o.id, 'loyalty', 0, -redeemSpent, 'points redeemed at checkout', user.id)
      }
      simulateStk(o.id)
    }
    audit(user.id, user.username, 'ORDER_CREATED', 'order', String(o.id), `${o.number} ${method}`)
    persist()
    return orderDTO(o) as T
  }
  const voidMatch = p.match(/^\/orders\/(\d+)\/void$/)
  if (m === 'POST' && voidMatch) {
    requirePerm(perms, 'pos.void')
    const o = d.orders.find((x) => x.id === Number(voidMatch[1]))
    if (!o) throw new ApiError(404, 'order not found')
    if (o.status === 'VOIDED') throw new ApiError(409, 'order already voided')
    if (o.status === 'PAID') {
      for (const it of o.items) adjustStock(it.productId, it.qtyMilli) // restore
    }
    // Tab void: reverse the ledger charge so a cancelled sale leaves no
    // debt on the balance (server parity, applies to PENDING and PAID).
    if (o.customerId && o.payments.some((pay) => pay.method === 'account')) {
      postLedger(o.customerId, o.id, 'adjustment', -o.totalCents, 0, 'void reversal', user.id)
    }
    // Refund loyalty points redeemed at checkout, a cancelled sale gives
    // the points back (server parity).
    const spent = Math.round(Number((o as any).pointsRedeemed) || 0)
    if (spent > 0 && o.customerId) {
      const c = d.customers.find((x) => x.id === o.customerId)
      if (c) {
        c.loyaltyPoints += spent
        d.ledger.push({
          id: d.seq.ledger++, customerId: c.id, orderId: o.id, kind: 'loyalty',
          amountCents: 0, pointsDelta: spent, note: 'void refund, points returned',
          createdBy: user.id, createdAt: nowIso(),
        })
      }
    }
    // A completed store-credit payment goes back to the wallet.
    const creditPay = o.payments.find((pay) => (pay.method as string) === 'credit' && pay.status === 'COMPLETED')
    if (creditPay && o.customerId) {
      const c = d.customers.find((x) => x.id === o.customerId)
      if (c) {
        ;(c as any).storeCreditCents = Math.round(Number((c as any).storeCreditCents) || 0) + creditPay.amountCents
        postCreditLedger(d, c.id, o.id, 'credit_redeem', creditPay.amountCents, 'void refund, store credit returned', user.id)
      }
    }
    o.status = 'VOIDED'
    o.voidedAt = nowIso()
    o.voidReason = String(body?.reason || '')
    for (const pay of o.payments) if (pay.status === 'PENDING') pay.status = 'VOIDED'
    audit(user.id, user.username, 'ORDER_VOIDED', 'order', String(o.id), o.voidReason)
    persist()
    return orderDTO(o) as T
  }
  const stkMatch = p.match(/^\/orders\/(\d+)\/stkpush$/)
  if (m === 'POST' && stkMatch) {
    requirePerm(perms, 'pos.sell')
    const o = d.orders.find((x) => x.id === Number(stkMatch[1]))
    if (!o) throw new ApiError(404, 'order not found')
    if (o.status !== 'PENDING') return orderDTO(o) as T
    const phone = String(body?.phone || '')
    if (!/^254[17]\d{8}$/.test(phone.replace(/^0/, '254').replace(/^\+?254/, '254'))) {
      // light validation, the UI normalizes; accept 07.. too
      const norm = phone.replace(/[\s-]/g, '').replace(/^0/, '254')
      if (!/^254[17]\d{8}$/.test(norm)) throw new ApiError(400, 'a valid Safaricom number is required')
    }
    const pay = o.payments[o.payments.length - 1]
    pay.phone = phone.replace(/[\s-]/g, '').replace(/^0/, '254')
    pay.mode = pay.mode === 'manual' ? 'stk' : pay.mode || 'stk'
    pay.checkoutRequestId = 'ws_CO_' + Math.random().toString(36).slice(2, 12)
    pay.status = 'PENDING'
    simulateStk(o.id)
    persist()
    return orderDTO(o) as T
  }
  const manualMatch = p.match(/^\/orders\/(\d+)\/manual$/)
  if (m === 'POST' && manualMatch) {
    requirePerm(perms, 'payments.manual')
    const o = d.orders.find((x) => x.id === Number(manualMatch[1]))
    if (!o) throw new ApiError(404, 'order not found')
    if (o.status !== 'PENDING') throw new ApiError(409, 'order is not pending')
    const code = String(body?.receiptCode || '').toUpperCase()
    if (!/^[A-Z0-9]{10}$/.test(code)) throw new ApiError(400, 'receipt code must be 10 letters/digits')
    if (d.orders.some((x) => x.payments.some((pay) => pay.mpesaReceipt === code))) {
      throw new ApiError(409, 'this receipt code was already used')
    }
    completeOrder(o.id, { receipt: code, method: 'mpesa', mode: 'manual' })
    audit(user.id, user.username, 'PAYMENT_CONFIRMED', 'order', String(o.id), `receipt ${code}`)
    persist()
    return orderDTO(o) as T
  }
  // v1.15: M-Pesa prompt for a tab from the customer screen. The demo has
  // no phone to prompt, so the customer "pays" at once.
  const settleStkMatch = p.match(/^\/orders\/(\d+)\/settle-stk$/)
  if (m === 'POST' && settleStkMatch) {
    requirePerm(perms, 'pos.sell')
    const o = d.orders.find((x) => x.id === Number(settleStkMatch[1]))
    if (!o) throw new ApiError(404, 'order not found')
    if (o.status !== 'PENDING') throw new ApiError(409, `this tab is already ${o.status}`)
    const tabPay = o.payments.find((pay) => pay.method === 'account' && pay.status === 'PENDING')
    if (!tabPay || !o.customerId) throw new ApiError(409, 'order has no pending tab payment')
    const norm = String(body?.phone || '').replace(/[\s-]/g, '').replace(/^\+/, '').replace(/^0/, '254')
    if (!/^254[17]\d{8}$/.test(norm)) throw new ApiError(400, 'customer phone: a valid Safaricom number is required')
    tabPay.mode = 'stk'
    tabPay.phone = norm
    completeOrder(o.id, { method: 'mpesa', mode: 'stk', receipt: 'DEMO' + Math.random().toString(36).slice(2, 8).toUpperCase() })
    postLedger(o.customerId, o.id, 'payment', -tabPay.amountCents, 0, `tab settled ${o.number}`, user.id)
    audit(user.id, user.username, 'TAB_SETTLED', 'order', o.number, 'mpesa prompt')
    persist()
    return orderDTO(o) as T
  }
  const settleMatch = p.match(/^\/orders\/(\d+)\/settle$/)
  if (m === 'POST' && settleMatch) {
    requirePerm(perms, 'pos.sell')
    const o = d.orders.find((x) => x.id === Number(settleMatch[1]))
    if (!o) throw new ApiError(404, 'order not found')
    if (o.status !== 'PENDING') throw new ApiError(409, 'order is not pending')
    const tabPay = o.payments.find((pay) => pay.method === 'account' && pay.status === 'PENDING')
    if (!tabPay || !o.customerId) throw new ApiError(409, 'order has no pending tab payment')
    const method = body?.method === 'mpesa' ? 'mpesa' : 'cash'
    if (method === 'mpesa') {
      const code = String(body?.receiptCode || '').toUpperCase()
      if (!/^[A-Z0-9]{10}$/.test(code)) throw new ApiError(400, 'receipt code must be 10 letters/digits')
      if (d.orders.some((x) => x.payments.some((pay) => pay.mpesaReceipt === code))) {
        throw new ApiError(409, 'this receipt code was already used')
      }
      // Manual-confirm path (server parity): receipt on the tab payment.
      tabPay.mpesaReceipt = code
      tabPay.mode = 'manual'
      completeOrder(o.id, { method: 'mpesa', mode: 'manual' })
    } else {
      tabPay.mode = 'cash'
      completeOrder(o.id, { method: 'cash', mode: 'cash' })
    }
    // Ledger payment posted after the guarded transition; loyalty now
    // earns inside completeOrder (every paid order, server parity).
    postLedger(o.customerId, o.id, 'payment', -o.totalCents, 0, `tab settled ${o.number}`, user.id)
    audit(user.id, user.username, 'TAB_SETTLED', 'order', o.number, method)
    persist()
    return orderDTO(o) as T
  }

  // ---- Paystack checkout (demo: init/verify always refuse, no gateway,
  // no secret key. The PENDING order can be reopened from Orders or voided.)
  const psInitMatch = p.match(/^\/orders\/(\d+)\/paystack\/init$/)
  if (m === 'POST' && psInitMatch) {
    requirePerm(perms, 'pos.sell')
    if (!d.orders.some((x) => x.id === Number(psInitMatch[1]))) throw new ApiError(404, 'order not found')
    throw new ApiError(501, 'payments unavailable in demo mode')
  }
  const psVerifyMatch = p.match(/^\/orders\/(\d+)\/paystack\/verify$/)
  if (m === 'POST' && psVerifyMatch) {
    requirePerm(perms, 'pos.sell')
    if (!d.orders.some((x) => x.id === Number(psVerifyMatch[1]))) throw new ApiError(404, 'order not found')
    throw new ApiError(501, 'payments unavailable in demo mode')
  }

  // ---- parked (held) sales ----
  // ---------- v1.15 add-on webhooks + assistant tokens (server: handlers/assistant.go) ----------
  if (p === '/webhooks' || p.startsWith('/webhooks/') || p === '/api-tokens' || p.startsWith('/api-tokens/')) {
    requirePerm(perms, 'settings.manage')
    const x = d as DemoDBX
    const hooks = (x.webhooks ||= [])
    const toks = (x.apiTokens ||= [])
    if (m === 'GET' && p === '/webhooks') return hooks.map((w) => demoWebhookDTO(w)) as T
    if (m === 'POST' && p === '/webhooks') {
      const urlErr = demoWebhookURLError(body?.url)
      if (urlErr) throw new ApiError(400, urlErr)
      const ev = demoWebhookEvents(body?.events)
      if (typeof ev === 'string') throw new ApiError(400, ev)
      if (hooks.length >= 10) throw new ApiError(400, 'a shop can have up to 10 add-ons')
      const id = hooks.reduce((n, w) => Math.max(n, w.id), 0) + 1
      const w: DemoWebhook = { id, url: String(body.url).trim(), secret: 'whsec_' + demoRandHex(32), events: ev, active: true, createdAt: nowIso() }
      hooks.push(w)
      audit(user.id, user.username, 'WEBHOOK_ADDED', 'webhook', String(id), w.url.slice(0, 120))
      persist()
      return demoWebhookDTO(w, w.secret) as T
    }
    const wm = p.match(/^\/webhooks\/(\d+)(\/(secret|test))?$/)
    if (wm) {
      const w = hooks.find((h) => h.id === Number(wm[1]))
      if (!w) throw new ApiError(404, 'not found')
      if (m === 'PUT' && !wm[2]) {
        if (String(body?.url || '').trim()) {
          const urlErr = demoWebhookURLError(body.url)
          if (urlErr) throw new ApiError(400, urlErr)
          w.url = String(body.url).trim()
        }
        if (body?.events) {
          const ev = demoWebhookEvents(body.events)
          if (typeof ev === 'string') throw new ApiError(400, ev)
          w.events = ev
        }
        if (typeof body?.active === 'boolean') w.active = body.active
        audit(user.id, user.username, 'WEBHOOK_CHANGED', 'webhook', String(w.id), w.url.slice(0, 120))
        persist()
        return demoWebhookDTO(w) as T
      }
      if (m === 'POST' && wm[3] === 'secret') {
        w.secret = 'whsec_' + demoRandHex(32)
        audit(user.id, user.username, 'WEBHOOK_SECRET_CHANGED', 'webhook', String(w.id), '')
        persist()
        return demoWebhookDTO(w, w.secret) as T
      }
      if (m === 'POST' && wm[3] === 'test') return { queued: true } as T
      if (m === 'DELETE' && !wm[2]) {
        x.webhooks = hooks.filter((h) => h.id !== w.id)
        audit(user.id, user.username, 'WEBHOOK_REMOVED', 'webhook', String(w.id), '')
        persist()
        return { deleted: true } as T
      }
    }
    if (m === 'GET' && p === '/api-tokens') return toks.filter((t) => !t.revoked).map((t) => demoTokenDTO(t)) as T
    if (m === 'POST' && p === '/api-tokens') {
      const name = String(body?.name || '').trim()
      if (!name || name.length > 40) throw new ApiError(400, 'give the token a short name (up to 40 letters), like "Claude on my laptop"')
      if (toks.filter((t) => !t.revoked).length >= 10) throw new ApiError(400, 'a shop can have up to 10 assistant tokens; remove one first')
      const token = 'lpk_.' + demoRandHex(24)
      const t: DemoApiToken = { id: toks.reduce((n, k) => Math.max(n, k.id), 0) + 1, name, prefix: token.slice(0, 12), createdBy: user.username, createdAt: nowIso(), lastUsedAt: '', revoked: false }
      toks.push(t)
      audit(user.id, user.username, 'API_TOKEN_CREATED', 'api_token', '', name)
      persist()
      return demoTokenDTO(t, token) as T
    }
    const tm = p.match(/^\/api-tokens\/(\d+)$/)
    if (tm && m === 'DELETE') {
      const t = toks.find((k) => k.id === Number(tm[1]) && !k.revoked)
      if (!t) throw new ApiError(404, 'not found')
      t.revoked = true
      audit(user.id, user.username, 'API_TOKEN_REVOKED', 'api_token', String(t.id), '')
      persist()
      return { revoked: true } as T
    }
  }

  // ---------- v1.15 lay-by (server: handlers/laybys.go) ----------
  if (m === 'GET' && p === '/layby-config') {
    requirePerm(perms, 'pos.sell')
    return { minDepositPct: demoLaybyPct(d) } as T
  }
  if (m === 'GET' && p === '/laybys') {
    requirePerm(perms, 'pos.sell')
    const x = d as DemoDBX
    const st = String(q.get('status') || '')
    const cid = Number(q.get('customerId') || 0)
    return (x.laybys || [])
      .filter((l) => (!st || l.status === st) && (!cid || l.customerId === cid))
      .sort((a, b) => b.id - a.id)
      .map((l) => laybyDTO(d, l)) as T
  }
  if (m === 'POST' && p === '/laybys') {
    requirePerm(perms, 'pos.sell')
    const x = d as DemoDBX
    const cust = d.customers.find((c) => c.id === Number(body?.customerId))
    if (!cust) throw new ApiError(400, 'a lay-by needs a customer, so you know whose goods are on hold')
    if (!cust.active) throw new ApiError(409, 'customer is inactive')
    const raw: any[] = Array.isArray(body?.items) ? body.items : []
    if (raw.length === 0) throw new ApiError(400, 'a lay-by needs at least one item')
    const merged = new Map<number, number>()
    for (const it of raw) {
      const pid = Math.round(Number(it?.productId) || 0)
      const qm = Math.round(Number(it?.qtyMilli) || 0)
      if (pid <= 0 || qm <= 0) throw new ApiError(400, 'each lay-by item needs a product and a quantity')
      merged.set(pid, (merged.get(pid) || 0) + qm)
    }
    const items: DemoLaybyItem[] = []
    for (const [pid, qm] of merged) {
      const prod = d.products.find((pp) => pp.id === pid)
      if (!prod || !prod.active) throw new ApiError(400, 'product not found or inactive')
      if (prod.isGiftCard) throw new ApiError(400, `${prod.name} is a gift card and can't go on lay-by`)
      if (prod.trackBatches) throw new ApiError(400, `${prod.name} is tracked by batch and can't go on lay-by yet`)
      if (qm > MAX_QTY_MILLI) throw new ApiError(422, 'quantity exceeds maximum')
      if (!prod.allowFraction && qm % 1000 !== 0) throw new ApiError(422, `${prod.name} sells whole units only, ask for a whole quantity`)
      if (prod.trackStock && qm > prod.stockQtyMilli) throw new ApiError(409, `insufficient stock for ${prod.name} (${fmtQty(prod.stockQtyMilli)} left)`)
      items.push({
        id: (d.seq as any).laybyRow++, productId: prod.id, name: prod.name, qtyMilli: qm,
        unitPriceCents: prod.priceCents, lineTotalCents: lineTotalCents(prod.priceCents, qm),
        heldMilli: prod.trackStock ? qm : 0,
      })
    }
    const taxIncluded = (d.settings.tax_included ?? 'true') === 'true'
    const total = computeLines(
      items.map((it) => {
        const prod = d.products.find((pp) => pp.id === it.productId)!
        return { amountCents: it.lineTotalCents, rate: demoVat(prod).vatRate }
      }), 0, 0, taxIncluded).totalCents
    const deposit = Math.round(Number(body?.depositCents) || 0)
    const minDep = Math.ceil((total * demoLaybyPct(d)) / 100)
    if (deposit <= 0 || deposit < minDep) throw new ApiError(400, `the deposit must be at least ${minDep} (the shop asks for ${demoLaybyPct(d)}%)`)
    if (deposit >= total) throw new ApiError(400, 'that covers the whole price, so ring it up as a normal sale')
    const due = String(body?.dueDate || '')
    if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) throw new ApiError(400, 'the due date must look like 2027-01-31')
    const tender = demoLaybyTender(d, perms, body)
    for (const it of items) if (it.heldMilli > 0) adjustStock(it.productId, -it.heldMilli)
    const seqNo = (d.seq as any).layby++
    const l: DemoLayby = {
      id: seqNo, number: 'LB' + String(seqNo).padStart(5, '0'), customerId: cust.id, customerName: cust.name,
      status: 'OPEN', totalCents: total, paidCents: deposit, dueDate: due, note: String(body?.note || '').slice(0, 300),
      orderId: 0, createdByName: user.fullName || user.username, createdAt: nowIso(), closedAt: '', cancelReason: '', keptCents: 0,
      items, payments: [{ id: (d.seq as any).laybyRow++, amountCents: deposit, ...tender, userName: user.fullName || user.username, createdAt: nowIso() }],
    }
    x.laybys = [...(x.laybys || []), l]
    audit(user.id, user.username, 'LAYBY_CREATED', 'layby', l.number, `total ${total} deposit ${deposit}`)
    persist()
    return laybyDTO(d, l) as T
  }
  const laybyMatch = p.match(/^\/laybys\/(\d+)(\/(payments|complete|cancel))?$/)
  if (laybyMatch) {
    const x = d as DemoDBX
    const l = (x.laybys || []).find((y) => y.id === Number(laybyMatch[1]))
    const act = laybyMatch[3] || ''
    if (m === 'GET' && !act) {
      requirePerm(perms, 'pos.sell')
      if (!l) throw new ApiError(404, 'lay-by not found')
      return laybyDTO(d, l) as T
    }
    if (m === 'POST' && act) {
      requirePerm(perms, act === 'cancel' ? 'pos.void' : 'pos.sell')
      if (!l) throw new ApiError(404, 'lay-by not found')
      if (l.status !== 'OPEN') throw new ApiError(409, `this lay-by is already ${l.status === 'COMPLETED' ? 'collected' : 'cancelled'}`)
      if (act === 'payments') {
        const amt = Math.round(Number(body?.amountCents) || 0)
        if (amt <= 0) throw new ApiError(400, 'enter the amount the customer is paying')
        if (amt > l.totalCents - l.paidCents) throw new ApiError(400, `that is more than the ${l.totalCents - l.paidCents} still owed`)
        const tender = demoLaybyTender(d, perms, body)
        l.paidCents += amt
        l.payments.push({ id: (d.seq as any).laybyRow++, amountCents: amt, ...tender, userName: user.fullName || user.username, createdAt: nowIso() })
        audit(user.id, user.username, 'LAYBY_PAYMENT', 'layby', l.number, `paid ${amt}`)
        persist()
        const completeError = l.paidCents >= l.totalCents ? await demoCompleteLayby(l) : ''
        return { ...laybyDTO(d, l), ...(completeError ? { completeError } : {}) } as T
      }
      if (act === 'complete') {
        if (l.paidCents < l.totalCents) throw new ApiError(409, `this lay-by still owes ${l.totalCents - l.paidCents}`)
        const completeError = await demoCompleteLayby(l)
        return { ...laybyDTO(d, l), ...(completeError ? { completeError } : {}) } as T
      }
      // cancel
      const reason = String(body?.reason || '').trim()
      if (!reason) throw new ApiError(400, 'give a reason for cancelling the lay-by')
      const refund = Math.round(Number(body?.refundCents) || 0)
      if (refund < 0 || refund > l.paidCents) throw new ApiError(400, `the refund must be from 0 to the ${l.paidCents} paid`)
      for (const it of l.items) if (it.heldMilli > 0) { adjustStock(it.productId, it.heldMilli); it.heldMilli = 0 }
      if (refund > 0) l.payments.push({ id: (d.seq as any).laybyRow++, amountCents: -refund, method: 'cash', reference: 'refund', userName: user.fullName || user.username, createdAt: nowIso() })
      l.status = 'CANCELLED'
      l.cancelReason = reason.slice(0, 200)
      l.keptCents = l.paidCents - refund
      l.closedAt = nowIso()
      audit(user.id, user.username, 'LAYBY_CANCELLED', 'layby', l.number, `refund ${refund} kept ${l.keptCents}`)
      persist()
      return laybyDTO(d, l) as T
    }
  }
  if (m === 'GET' && p === '/held-sales') {
    requirePerm(perms, 'pos.hold')
    const x = d as DemoDBX
    return [...(x.heldSales || [])].sort((a, b) => b.id - a.id) as T
  }
  if (m === 'POST' && p === '/held-sales') {
    requirePerm(perms, 'pos.hold')
    const x = d as DemoDBX
    const rawItems = Array.isArray(body?.cart?.items) ? body.cart.items : []
    const items = rawItems
      .map((it: any) => ({
        productId: Math.round(Number(it?.productId) || 0),
        qtyMilli: Math.max(1, Math.round(Number(it?.qtyMilli) || 0)),
        unitPriceCents: it?.unitPriceCents === undefined ? undefined : Math.max(0, Math.round(Number(it.unitPriceCents)) || 0),
      }))
      .filter((it: any) => it.productId > 0)
    if (items.length === 0) throw new ApiError(400, 'nothing to hold, the cart is empty')
    const customerId = Math.round(Number(body?.cart?.customerId) || 0)
    let customerName = String(body?.cart?.customerName || '')
    if (customerId) {
      const c = d.customers.find((y) => y.id === customerId)
      if (c) customerName = c.name
    }
    const sale: DemoHeldSale = {
      id: (d.seq as any).held++,
      refName: String(body?.refName || '').trim().slice(0, 120) || 'Sale',
      items,
      customerId,
      customerName,
      note: String(body?.cart?.note || '').slice(0, 500),
      deviceId: 'demo-device',
      createdBy: user.id,
      createdByName: user.fullName || user.username,
      createdAt: nowIso(),
    }
    x.heldSales = [...(x.heldSales || []), sale]
    audit(user.id, user.username, 'SALE_HELD', 'held_sale', String(sale.id), sale.refName)
    persist()
    return sale as T
  }
  const heldMatch = p.match(/^\/held-sales\/(\d+)$/)
  if (m === 'DELETE' && heldMatch) {
    requirePerm(perms, 'pos.hold')
    const x = d as DemoDBX
    const before = (x.heldSales || []).length
    x.heldSales = (x.heldSales || []).filter((s) => s.id !== Number(heldMatch[1]))
    if (x.heldSales.length === before) throw new ApiError(404, 'held sale not found')
    persist()
    return { deleted: true } as T
  }

  // ---- forgot-PIN recovery (needs the real cloud, demo says so plainly) ----
  if (p === '/auth/forgot-pin' || p === '/auth/forgot-pin/status' || p === '/auth/forgot-pin/redeem') {
    throw new ApiError(501, 'resetting a PIN needs LedgerPOS online, try it on a real till')
  }

  // ---- quotations (v1.3.0 parity with the real server) ----
  // GET lists (status/q filters), POST creates, PUT edits draft/sent,
  // /status moves the pipeline, /convert parks the lines as a held sale.
  if (m === 'GET' && p === '/quotes') {
    requirePerm(perms, 'quotes.view')
    const x = d as DemoDBX
    const status = (q.get('status') || 'all').trim()
    const needle = (q.get('q') || '').trim().toLowerCase()
    let out = [...(x.quotes || [])].sort((a, b) => b.id - a.id)
    if (status !== 'all') {
      const allow = new Set(status.split(',').map((s) => s.trim()).filter(Boolean))
      out = out.filter((qy) => allow.has(qy.status))
    }
    if (needle) {
      out = out.filter((qy) =>
        qy.quoteNo.toLowerCase().includes(needle) ||
        qy.customerName.toLowerCase().includes(needle) ||
        qy.customerPhone.toLowerCase().includes(needle))
    }
    return out.slice(0, Number(q.get('limit')) || 100) as T
  }
  const quoteDemoTotals = (items: DemoQuote['items'], discountCents: number) => {
    const subtotal = items.reduce((a, it) => a + it.lineTotalCents, 0)
    const discount = Math.min(Math.max(0, discountCents), Math.max(0, subtotal - 1))
    const discounted = subtotal - discount
    const pct = Number(d.settings.tax_percent) || 16
    const included = (d.settings.tax_included ?? 'true') === 'true'
    const tax = included
      ? Math.round(discounted * pct / (100 + pct))
      : Math.round(discounted * pct / 100)
    const total = included ? discounted : discounted + tax
    return { subtotal, discount, tax, total }
  }
  const demoQuoteInput = () => {
    const inItems = Array.isArray(body?.items) ? body.items : []
    const items: DemoQuote['items'] = inItems.map((it: any) => {
      const qtyMilli = Math.max(1, Math.round(Number(it?.qtyMilli) || 0))
      const unitPriceCents = Math.max(0, Math.round(Number(it?.unitPriceCents) || 0))
      return {
        productId: Math.round(Number(it?.productId) || 0),
        sku: String(it?.sku || ''),
        name: String(it?.name || 'Item'),
        qtyMilli, unitPriceCents,
        lineTotalCents: lineTotalCents(unitPriceCents, qtyMilli),
      }
    }).filter((it: any) => it.qtyMilli > 0)
    if (items.length === 0) throw new ApiError(422, 'add at least one line item')
    const customerId = Math.round(Number(body?.customerId) || 0)
    const customerName = String(body?.customerName || '').trim()
    if (!customerId && !customerName) throw new ApiError(422, 'pick a customer or type a name for the quote')
    return {
      items, customerId, customerName,
      customerPhone: String(body?.customerPhone || '').trim(),
      discountCents: Math.max(0, Math.round(Number(body?.discountCents) || 0)),
      discountLabel: String(body?.discountLabel || '').trim().slice(0, 120),
      notes: String(body?.notes || '').slice(0, 2000),
      validUntil: String(body?.validUntil || '').slice(0, 10),
    }
  }
  if (m === 'POST' && p === '/quotes') {
    requirePerm(perms, 'quotes.manage')
    const x = d as DemoDBX
    const inp = demoQuoteInput()
    const t = quoteDemoTotals(inp.items, inp.discountCents)
    const id = (d.seq as any).quote++
    const now = nowIso()
    const qy: DemoQuote = {
      id, quoteNo: `QT-${String(id).padStart(6, '0')}`, clientUuid: `demo-${id}-${Date.now()}`,
      ...inp,
      status: 'draft',
      subtotalCents: t.subtotal, discountCents: t.discount, taxCents: t.tax, totalCents: t.total,
      createdBy: user.id, createdByName: user.fullName || user.username,
      convertedHeldSaleId: 0, createdAt: now, updatedAt: now,
    }
    x.quotes = [...(x.quotes || []), qy]
    audit(user.id, user.username, 'QUOTE_CREATED', 'quote', qy.quoteNo, qy.customerName)
    persist()
    return qy as T
  }
  const qIdMatch = p.match(/^\/quotes\/(\d+)$/)
  if (m === 'GET' && qIdMatch) {
    requirePerm(perms, 'quotes.view')
    const x = d as DemoDBX
    const qy = (x.quotes || []).find((z) => z.id === Number(qIdMatch[1]))
    if (!qy) throw new ApiError(404, 'quote not found')
    return qy as T
  }
  if (m === 'PUT' && qIdMatch) {
    requirePerm(perms, 'quotes.manage')
    const x = d as DemoDBX
    const qy = (x.quotes || []).find((z) => z.id === Number(qIdMatch[1]))
    if (!qy) throw new ApiError(404, 'quote not found')
    if (qy.status !== 'draft' && qy.status !== 'sent') throw new ApiError(422, `a ${qy.status} quote can no longer be edited`)
    const inp = demoQuoteInput()
    const t = quoteDemoTotals(inp.items, inp.discountCents)
    Object.assign(qy, inp, {
      subtotalCents: t.subtotal, discountCents: t.discount, taxCents: t.tax, totalCents: t.total,
      updatedAt: nowIso(),
    })
    audit(user.id, user.username, 'QUOTE_UPDATED', 'quote', qy.quoteNo, '')
    persist()
    return qy as T
  }
  const qStatusMatch = p.match(/^\/quotes\/(\d+)\/status$/)
  if (m === 'POST' && qStatusMatch) {
    requirePerm(perms, 'quotes.manage')
    const x = d as DemoDBX
    const qy = (x.quotes || []).find((z) => z.id === Number(qStatusMatch[1]))
    if (!qy) throw new ApiError(404, 'quote not found')
    const next = String(body?.status || '')
    if (next === 'sent') {
      if (qy.status !== 'draft') throw new ApiError(422, 'only a draft can be marked sent')
    } else if (next === 'accepted' || next === 'declined') {
      if (qy.status === 'converted') throw new ApiError(422, 'this quote was already converted to a sale')
    } else {
      throw new ApiError(422, 'unknown status')
    }
    qy.status = next as DemoQuote['status']
    qy.updatedAt = nowIso()
    audit(user.id, user.username, `QUOTE_${next.toUpperCase()}`, 'quote', qy.quoteNo, '')
    persist()
    return qy as T
  }
  const qConvertMatch = p.match(/^\/quotes\/(\d+)\/convert$/)
  if (m === 'POST' && qConvertMatch) {
    requirePerm(perms, 'quotes.manage')
    const x = d as DemoDBX
    const qy = (x.quotes || []).find((z) => z.id === Number(qConvertMatch[1]))
    if (!qy) throw new ApiError(404, 'quote not found')
    if (qy.status === 'converted') throw new ApiError(422, 'this quote was already moved to a till')
    if (qy.status === 'declined') throw new ApiError(422, 'this quote was declined')
    const lines = qy.items.filter((it) => it.productId > 0)
    if (lines.length === 0) throw new ApiError(422, 'this quote has no catalog products to move to the till')
    const heldId = (d.seq as any).held++
    const sale: DemoHeldSale = {
      id: heldId,
      refName: `Quote ${qy.quoteNo}, ${qy.customerName}`,
      items: lines.map((it) => ({ productId: it.productId, qtyMilli: it.qtyMilli, unitPriceCents: it.unitPriceCents })),
      customerId: qy.customerId, customerName: qy.customerName,
      note: `From quote ${qy.quoteNo}`,
      deviceId: 'demo-device',
      createdBy: user.id, createdByName: user.fullName || user.username,
      createdAt: nowIso(),
    }
    x.heldSales = [...(x.heldSales || []), sale]
    qy.status = 'converted'
    qy.convertedHeldSaleId = heldId
    qy.updatedAt = nowIso()
    audit(user.id, user.username, 'QUOTE_CONVERTED', 'quote', qy.quoteNo, `held sale ${heldId}`)
    persist()
    return sale as T
  }

  // ---- void-reason catalog (GET is any-authed; edits need settings.manage)
  if (m === 'GET' && p === '/void-reasons') {
    const x = d as DemoDBX
    const all = q.get('all') === 'true'
    return (x.voidReasons || [])
      .filter((r) => all || r.active)
      .sort((a, b) => a.sortOrder - b.sortOrder) as T
  }
  if (m === 'POST' && p === '/void-reasons') {
    requirePerm(perms, 'settings.manage')
    const x = d as DemoDBX
    const label = String(body?.label || '').trim()
    if (!label) throw new ApiError(400, 'label required')
    if ((x.voidReasons || []).some((r) => r.label.toLowerCase() === label.toLowerCase())) throw new ApiError(409, 'reason exists')
    const r: DemoVoidReason = {
      id: (d.seq as any).voidReason++, label,
      active: body?.active !== false,
      sortOrder: (x.voidReasons || []).length + 1,
    }
    x.voidReasons = [...(x.voidReasons || []), r]
    audit(user.id, user.username, 'VOID_REASON_CREATED', 'void_reason', String(r.id), r.label)
    persist()
    return r as T
  }
  const vrMatch = p.match(/^\/void-reasons\/(\d+)$/)
  if (m === 'PUT' && vrMatch) {
    requirePerm(perms, 'settings.manage')
    const x = d as DemoDBX
    const r = (x.voidReasons || []).find((v) => v.id === Number(vrMatch[1]))
    if (!r) throw new ApiError(404, 'reason not found')
    if (body?.label !== undefined && String(body.label).trim()) r.label = String(body.label).trim()
    if (body?.active !== undefined) r.active = !!body.active
    audit(user.id, user.username, 'VOID_REASON_UPDATED', 'void_reason', String(r.id), r.label)
    persist()
    return { updated: true } as T
  }
  if (m === 'POST' && p === '/sync') {
    requirePerm(perms, 'pos.sell')
    const txs = Array.isArray(body?.transactions) ? body.transactions : []
    // Server parity (services/offline_replay.go): a sale rung up offline
    // already happened — it is recorded even when stock ran out (flagged),
    // keeps its time, and a typed M-Pesa code is checked now; a bad code
    // flags the order for the owner instead of losing the sale.
    const results: { clientUuid: string; orderId: number; orderNumber?: string; status?: string; error?: string; rejected?: boolean; needsReview?: boolean; reviewNote?: string }[] = []
    for (const r of txs) {
      const req = { ...r, _replay: true } as any
      const code = String(r?.mpesaReceipt || '').trim().toUpperCase()
      if (code && req.paymentMethod === 'mpesa') req.paymentMode = 'manual'
      const short: string[] = []
      for (const it of Array.isArray(r?.items) ? r.items : []) {
        const prod = d.products.find((x) => x.id === Number(it.productId))
        if (prod && prod.trackStock && Number(it.qtyMilli) > prod.stockQtyMilli) short.push(`${prod.name} went below zero stock`)
      }
      try {
        let reused = false
        let o: DemoOrder
        try {
          o = await demoRequest<DemoOrder>('POST', '/api/v1/orders/checkout', req)
        } catch (e: any) {
          if (!(e instanceof ApiError && e.message === DEMO_ID_REUSED)) throw e
          // The id belongs to a different sale: record this one under an
          // id of its own (stable, so a resend lands on the same row).
          reused = true
          req.clientUuid = `${String(r.clientUuid).slice(0, 48)}~${demoFingerprint(req).slice(0, 12)}`
          o = await demoRequest<DemoOrder>('POST', '/api/v1/orders/checkout', req)
        }
        const res: (typeof results)[number] = { clientUuid: r.clientUuid, orderId: o.id, orderNumber: o.number, status: o.status }
        const live = load().orders.find((x) => x.id === o.id)
        const review: string[] = []
        if (reused) review.push('This offline sale arrived with the id of a different sale. It was recorded as its own sale; check it is not a double.')
        if (req.paymentMethod === 'account' && r.offlineCapturedAt) {
          const cap = demoOfflineTabCap(d)
          const cust = d.customers.find((x) => x.id === Number(r.customerId))
          if (cap === 0) review.push('tab sale was rung up offline while offline tabs are turned off')
          else if (o.totalCents > cap) review.push(`offline tab sale of KES ${(o.totalCents / 100).toFixed(2)} is over the offline tab limit of KES ${(cap / 100).toFixed(2)}`)
          if (cust && !cust.active) review.push(`${cust.name} was made inactive before this offline tab sale arrived`)
        }
        if (review.length && live) {
          live.discrepancy = true
          res.needsReview = true
          res.reviewNote = 'Recorded, but check it in Sales: ' + review.join(', ')
        }
        if (code && o.status === 'PENDING') {
          try {
            const done = await demoRequest<DemoOrder>('POST', `/api/v1/orders/${o.id}/manual`, { receiptCode: code })
            res.status = done.status
          } catch (e: any) {
            if (live) live.discrepancy = true
            res.needsReview = true
            res.reviewNote = `M-Pesa code ${code}: ${e?.message || 'could not be checked'}. Check the M-Pesa statement, then enter the right code or void the sale.`
          }
        }
        if (short.length && live) {
          live.discrepancy = true
          res.needsReview = true
          res.reviewNote = res.reviewNote || 'Recorded, but check it in Sales: ' + short.join(', ')
        }
        persist()
        results.push(res)
      } catch (e: any) {
        results.push({ clientUuid: r.clientUuid, orderId: 0, error: e?.message || 'rejected', rejected: e instanceof ApiError && e.status < 500 })
      }
    }
    return results as T
  }

  // ---- customers & tabs (mirrors the Go routes + permission gates) ----
  if (m === 'GET' && p === '/customers') {
    requirePerm(perms, 'customers.view')
    const needle = (q.get('search') || '').trim().toLowerCase()
    const list = d.customers
      .filter((c) => !needle || c.name.toLowerCase().includes(needle) || (c.phone || '').includes(needle))
      .sort((a, b) => Number(b.active) - Number(a.active) || b.balanceCents - a.balanceCents || a.name.localeCompare(b.name))
      .slice(0, 200)
    return list.map(customerDTO) as T
  }
  if (m === 'POST' && p === '/customers') {
    requirePerm(perms, 'customers.manage')
    const name = String(body?.name || '').trim()
    if (!name) throw new ApiError(400, 'customer name required')
    const limit = Math.round(Number(body?.creditLimitCents) || 0)
    if (limit < 0) throw new ApiError(400, 'credit limit cannot be negative')
    const c: DemoCustomer = {
      id: d.seq.customer++, name, phone: String(body?.phone || '').trim(),
      creditLimitCents: limit, loyaltyPoints: 0, balanceCents: 0, active: true,
      createdAt: nowIso(), updatedAt: nowIso(),
    }
    d.customers.push(c)
    audit(user.id, user.username, 'CUSTOMER_CREATED', 'customer', String(c.id), name)
    persist()
    return customerDTO(c) as T
  }
  // v1.15 receivables (services/receivables.go)
  if (m === 'GET' && p === '/receivables/ageing') {
    requirePerm(perms, 'customers.view')
    const rows = d.customers.filter((c) => c.balanceCents > 0).map((c) => demoAgeCustomer(d, c))
    rows.sort((a, b) => b.buckets.over90 - a.buckets.over90 || b.oldestDays - a.oldestDays || b.balanceCents - a.balanceCents)
    const totals = { current: 0, d31to60: 0, d61to90: 0, over90: 0 }
    for (const r of rows) for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += r.buckets[k]
    return { asOf: nowIso(), totals, customers: rows } as T
  }
  const stmtMatch = p.match(/^\/customers\/(\d+)\/statement$/)
  if (m === 'GET' && stmtMatch) {
    requirePerm(perms, 'customers.view')
    const c = d.customers.find((x) => x.id === Number(stmtMatch[1]))
    if (!c) throw new ApiError(404, 'customer not found')
    const to = q.get('to') || new Date().toISOString().slice(0, 10)
    const from = q.get('from') || new Date(Date.parse(to) - 30 * 86400000).toISOString().slice(0, 10)
    if (from > to) throw new ApiError(400, 'the start date is after the end date')
    const rows = d.ledger.filter((e) => e.customerId === c.id && e.amountCents !== 0).sort((a, b) => a.id - b.id)
    let opening = 0
    for (const e of rows) if (e.createdAt.slice(0, 10) < from) opening += e.amountCents
    let bal = opening, charges = 0, payments = 0
    const lines = rows.filter((e) => e.createdAt.slice(0, 10) >= from && e.createdAt.slice(0, 10) <= to).map((e) => {
      bal += e.amountCents
      if (e.amountCents > 0) charges += e.amountCents
      else payments -= e.amountCents
      const num = e.orderId ? d.orders.find((o) => o.id === e.orderId)?.number : ''
      const label = e.kind === 'charge' ? 'Sale on account' : e.kind === 'payment' ? 'Payment' : e.kind === 'opening' ? 'Opening balance' : 'Adjustment'
      return {
        at: e.createdAt, kind: e.kind, description: num ? `${label} ${num}` : label, orderId: e.orderId || undefined,
        chargeCents: Math.max(e.amountCents, 0), paidCents: Math.max(-e.amountCents, 0), balanceCents: bal,
      }
    })
    const openTabs = d.orders
      .filter((o) => o.customerId === c.id && o.status === 'PENDING')
      .flatMap((o) => o.payments.filter((pay) => pay.method === 'account' && pay.status === 'PENDING')
        .map((pay) => ({ orderId: o.id, number: o.number, amountCents: pay.amountCents, createdAt: o.createdAt })))
    return {
      customer: customerDTO(c), from, to, openingCents: opening, chargesCents: charges, paymentsCents: payments,
      closingCents: bal, lines, ageing: demoAgeCustomer(d, c).buckets, openTabs,
    } as T
  }
  const custMatch = p.match(/^\/customers\/(\d+)(\/(ledger|payments|adjustments))?$/)
  if (custMatch) {
    const c = d.customers.find((x) => x.id === Number(custMatch[1]))
    if (!c) throw new ApiError(404, 'customer not found')
    const sub = custMatch[3] || ''
    if (m === 'PUT' && !sub) {
      requirePerm(perms, 'customers.manage')
      const name = String(body?.name || '').trim()
      if (!name) throw new ApiError(400, 'customer name required')
      const limit = Math.round(Number(body?.creditLimitCents) || 0)
      if (limit < 0) throw new ApiError(400, 'credit limit cannot be negative')
      c.name = name
      c.phone = String(body?.phone || '').trim()
      c.creditLimitCents = limit
      if (body?.active !== undefined) c.active = !!body.active
      c.updatedAt = nowIso()
      audit(user.id, user.username, 'CUSTOMER_UPDATED', 'customer', String(c.id), name)
      persist()
      return customerDTO(c) as T
    }
    if (m === 'GET' && sub === 'ledger') {
      requirePerm(perms, 'customers.view')
      return d.ledger
        .filter((e) => e.customerId === c.id)
        .sort((a, b) => b.id - a.id)
        .slice(0, 200) as T
    }
    if (m === 'POST' && sub === 'payments') {
      // Walk-in till payments ride pos.sell: cashiers take them all day.
      requirePerm(perms, 'pos.sell')
      const cents = Math.round(Number(body?.amountCents) || 0)
      if (!(cents > 0)) throw new ApiError(400, 'payment amount must be positive')
      if (!c.active) throw new ApiError(409, 'customer is inactive')
      if (cents > c.balanceCents) throw new ApiError(409, `overpayment: ${cents} against balance ${c.balanceCents}`)
      // v1.16 parity: cash (default) or an M-Pesa code paid to the till.
      const method = String(body?.method || 'cash').toLowerCase()
      let note = String(body?.note || '').trim()
      if (method === 'mpesa') {
        const code = String(body?.receiptCode || '').trim().toUpperCase()
        if (!/^[A-Z0-9]{10}$/.test(code)) throw new ApiError(400, 'invalid input: the M-Pesa code must be 10 letters and numbers')
        const used = d.ledger.some((e) => e.kind === 'payment' && (e.note === `M-Pesa ${code}` || String(e.note || '').startsWith(`M-Pesa ${code},`)))
          || d.orders.some((o) => o.payments.some((pay) => pay.mpesaReceipt === code))
        if (used) throw new ApiError(409, `receipt code already recorded: ${code}`)
        note = note ? `M-Pesa ${code}, ${note}` : `M-Pesa ${code}`
      } else if (method !== 'cash') {
        throw new ApiError(400, 'invalid input: payment method must be cash or mpesa')
      }
      postLedger(c.id, 0, 'payment', -cents, 0, note || 'walk-in payment', user.id)
      audit(user.id, user.username, 'CUSTOMER_PAYMENT', 'customer', String(c.id), `${cents} ${method}`)
      persist()
      return customerDTO(c) as T
    }
    if (m === 'POST' && sub === 'adjustments') {
      requirePerm(perms, 'customers.manage')
      const note = String(body?.note || '').trim()
      if (!note) throw new ApiError(400, 'adjustment needs a note')
      const cents = Math.round(Number(body?.amountCents) || 0)
      postLedger(c.id, 0, 'adjustment', cents, 0, note, user.id)
      audit(user.id, user.username, 'CUSTOMER_ADJUST', 'customer', String(c.id), note)
      persist()
      return customerDTO(c) as T
    }
  }
  // v1.7.0: opening balance — debt carried in as a first-class ledger row.
  const openBalMatch = p.match(/^\/customers\/(\d+)\/opening-balance$/)
  if (m === 'POST' && openBalMatch) {
    requirePerm(perms, 'customers.manage')
    const d = load()
    const c = d.customers.find((x) => x.id === Number(openBalMatch[1]))
    if (!c) throw new ApiError(404, 'customer not found')
    if (!c.active) throw new ApiError(409, 'customer is inactive')
    const cents = Math.round(Number(body?.amountCents) || 0)
    if (cents === 0) throw new ApiError(400, 'opening balance must be non-zero')
    postLedger(c.id, 0, 'opening', cents, 0, String(body?.note || 'opening balance'), user.id)
    audit(user.id, user.username, 'CUSTOMER_OPENING_BALANCE', 'customer', String(c.id), String(cents))
    persist()
    return customerDTO(c) as T
  }
  // v1.7.0: soft reversal — a mirrored row pointing at the entry.
  const revMatch = p.match(/^\/customers\/(\d+)\/ledger\/(\d+)\/reverse$/)
  if (m === 'POST' && revMatch) {
    requirePerm(perms, 'customers.manage')
    const d = load()
    const c = d.customers.find((x) => x.id === Number(revMatch[1]))
    if (!c) throw new ApiError(404, 'customer not found')
    const reason = String(body?.reason || '').trim()
    if (!reason) throw new ApiError(400, 'a reversal reason is required')
    const entry = d.ledger.find((x) => x.id === Number(revMatch[2]) && x.customerId === c.id)
    if (!entry) throw new ApiError(404, 'ledger entry not found')
    if (entry.orderId !== 0) throw new ApiError(409, 'order-linked entries are corrected via returns or voids, not direct reversal')
    if (d.ledger.some((x) => (x as DemoLedgerEntry).reversalOf === entry.id)) throw new ApiError(409, 'entry is already reversed')
    const e = postLedger(c.id, 0, entry.kind, -entry.amountCents, -entry.pointsDelta, `reversal: ${reason}`.slice(0, 200), user.id)
    e.reversalOf = entry.id
    audit(user.id, user.username, 'LEDGER_REVERSED', 'customer', String(c.id), `entry ${entry.id}: ${reason}`)
    persist()
    return customerDTO(c) as T
  }
  // Store-credit top-up (credit.manage), prepaid money in, wallet grows,
  // ledger records it without touching the tab balance (server parity).
  const topupMatch = p.match(/^\/customers\/(\d+)\/credit-topup$/)
  if (m === 'POST' && topupMatch) {
    requirePerm(perms, 'credit.manage')
    const c = d.customers.find((x) => x.id === Number(topupMatch[1]))
    if (!c) throw new ApiError(404, 'customer not found')
    if (!c.active) throw new ApiError(409, 'customer is inactive')
    const cents = Math.round(Number(body?.amountCents) || 0)
    if (!(cents > 0)) throw new ApiError(400, 'amountCents (positive) required')
    ;(c as any).storeCreditCents = Math.round(Number((c as any).storeCreditCents) || 0) + cents
    c.updatedAt = nowIso()
    postCreditLedger(d, c.id, 0, 'credit_topup', cents, String(body?.note || 'store credit top-up'), user.id)
    audit(user.id, user.username, 'CREDIT_TOPUP', 'customer', String(c.id), String(cents))
    persist()
    return customerDTO(c) as T
  }

  // ---- suppliers & stock-in (mirrors the Go routes + gates) ----
  if (m === 'GET' && p === '/suppliers') {
    requirePerm(perms, 'suppliers.view')
    const needle = (q.get('search') || '').trim().toLowerCase()
    const list = d.suppliers
      .filter((s) => !needle || s.name.toLowerCase().includes(needle) || (s.phone || '').includes(needle))
      .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name))
      .slice(0, 200)
    return list.map(supplierDTO) as T
  }
  if (m === 'POST' && p === '/suppliers') {
    requirePerm(perms, 'suppliers.manage')
    const name = String(body?.name || '').trim()
    if (!name) throw new ApiError(400, 'supplier name required')
    const s: DemoSupplier = {
      id: d.seq.supplier++, name, phone: String(body?.phone || '').trim(),
      email: String(body?.email || '').trim(), address: String(body?.address || '').trim(),
      notes: String(body?.notes || '').trim(), active: true,
      createdAt: nowIso(), updatedAt: nowIso(),
    }
    d.suppliers.push(s)
    audit(user.id, user.username, 'SUPPLIER_CREATED', 'supplier', String(s.id), name)
    persist()
    return supplierDTO(s) as T
  }
  const supMatch = p.match(/^\/suppliers\/(\d+)$/)
  if (m === 'PUT' && supMatch) {
    requirePerm(perms, 'suppliers.manage')
    const s = d.suppliers.find((x) => x.id === Number(supMatch[1]))
    if (!s) throw new ApiError(404, 'supplier not found')
    const name = String(body?.name || '').trim()
    if (!name) throw new ApiError(400, 'supplier name required')
    s.name = name
    s.phone = String(body?.phone || '').trim()
    s.email = String(body?.email || '').trim()
    s.address = String(body?.address || '').trim()
    s.notes = String(body?.notes || '').trim()
    if (body?.active !== undefined) s.active = !!body.active
    s.updatedAt = nowIso()
    audit(user.id, user.username, 'SUPPLIER_UPDATED', 'supplier', String(s.id), name)
    persist()
    return supplierDTO(s) as T
  }
  // ---- v1.19 stock from an invoice photo (the demo reads a sample paper) ----
  if (m === 'GET' && p === '/stock-invoices/ready') {
    requirePerm(perms, 'suppliers.manage')
    return { ready: true } as T
  }
  if (m === 'POST' && p === '/stock-invoices/read') {
    requirePerm(perms, 'suppliers.manage')
    const have = d.products.filter((x) => x.active && x.trackStock && !x.isGiftCard && !x.trackBatches && (x.unit ?? 'pc') === 'pc').slice(0, 2)
    const lines = have.map((x, i) => {
      const cost = x.costCents || 10000
      const qty = (i + 1) * 6
      return { description: x.name.toUpperCase(), barcode: '', qtyMilli: qty * 1000, packSize: 1, costCents: cost, totalCents: cost * qty, vatPercent: -1, unsure: false }
    })
    lines.push({ description: 'Gift Bags, Medium', barcode: '', qtyMilli: 2000, packSize: 12, costCents: 60000, totalCents: 120000, vatPercent: -1, unsure: true })
    const total = lines.reduce((a, l) => a + l.totalCents, 0)
    await new Promise((r) => setTimeout(r, 600))
    return {
      supplierName: 'Nairobi Wholesalers', supplierPhone: '0722000000', invoiceNo: `NW-${1000 + d.seq.po}`, invoiceDate: nowIso().slice(0, 10),
      subtotalCents: total, vatCents: 0, totalCents: total, vatMode: 'none', lines,
    } as T
  }
  const namesMatch = p.match(/^\/suppliers\/(\d+)\/item-names$/)
  if (m === 'GET' && namesMatch) {
    requirePerm(perms, 'suppliers.manage')
    return ((d as DemoDBX).itemNames ?? []).filter((n) => n.supplierId === Number(namesMatch[1]))
      .map((n) => ({ name: n.name, productId: n.productId, packSize: n.packSize })) as T
  }
  if (m === 'POST' && p === '/stock-invoices') {
    requirePerm(perms, 'suppliers.manage')
    const x = d as DemoDBX
    const inv = body as InvoiceStockInput
    const again = d.purchaseOrders.find((o) => (o as DemoInvoiceOrder).clientUuid === inv.clientUuid)
    if (again) return again as T
    if (!inv.lines?.length) throw new ApiError(400, 'there are no items to add')
    if (inv.lines.some((l) => l.newProduct)) requirePerm(perms, 'products.manage')
    let sup = d.suppliers.find((s) => s.id === inv.supplierId)
    const no = inv.invoiceNo.trim()
    const dup = sup && no && !inv.allowDuplicate && d.purchaseOrders.find((o) =>
      o.supplierId === sup!.id && o.status !== 'CANCELLED' && (o as DemoInvoiceOrder).invoiceNo?.toLowerCase() === no.toLowerCase())
    if (dup) throw new ApiError(409, 'this invoice looks already added', { code: 'duplicate_invoice', orderNumber: dup.number, invoiceNo: no, addedAt: dup.createdAt })
    for (const l of inv.lines) {
      if (!(l.qtyMilli > 0) || !(l.packSize >= 1) || !(l.totalCents >= 0)) throw new ApiError(400, 'type how many came')
      if (l.newProduct ? !l.newProduct.name || !(l.newProduct.priceCents > 0) : !d.products.some((q) => q.id === l.productId && q.active)) {
        throw new ApiError(400, 'choose which product each item is')
      }
    }
    if (!sup) {
      if (!inv.supplierName) throw new ApiError(400, 'choose the supplier first')
      sup = {
        id: d.seq.supplier++, name: inv.supplierName, phone: inv.supplierPhone, email: '', address: '', notes: '',
        active: true, createdAt: nowIso(), updatedAt: nowIso(),
      }
      d.suppliers.push(sup)
    }
    const o: DemoInvoiceOrder = {
      id: d.seq.po++, number: nextDocNumber(d, 'PO'), supplierId: sup.id, supplierName: sup.name, status: 'PENDING', subtotalCents: 0,
      note: no ? `Invoice ${no}` : 'From an invoice photo', items: [], createdAt: nowIso(), receivedAt: '', clientUuid: inv.clientUuid, invoiceNo: no,
    }
    x.itemNames = x.itemNames ?? []
    for (const l of inv.lines) {
      let prod = d.products.find((q) => q.id === l.productId)
      if (l.newProduct) {
        prod = {
          id: d.seq.product++, sku: `SKU-${d.seq.product}`, barcode: l.newProduct.barcode, name: l.newProduct.name,
          categoryId: l.newProduct.categoryId || d.categories[0].id, priceCents: l.newProduct.priceCents, costCents: 0, stockQtyMilli: 0,
          trackStock: true, isGiftCard: false, active: true, updatedAt: nowIso(), unit: l.newProduct.unit || 'pc',
          allowFraction: isFractionUnit(l.newProduct.unit), trackBatches: false,
        } as (typeof d.products)[number]
        d.products.push(prod)
      }
      const base = l.qtyMilli * l.packSize
      o.items.push({
        id: d.seq.poItem++, poId: o.id, productId: prod!.id, name: prod!.name, sku: prod!.sku, qtyMilli: base,
        costCents: Math.round((l.totalCents * 1000) / base), lineTotalCents: l.totalCents,
        expiryDate: l.expiryDate || undefined, batchNo: l.batchNo || undefined,
        ...(l.packSize > 1 ? { unitName: 'Pack', unitFactorMilli: l.packSize * 1000 } : {}),
      })
      o.subtotalCents += l.totalCents
      const key = itemNameKey(l.invoiceName)
      if (key) {
        x.itemNames = x.itemNames.filter((n) => n.supplierId !== sup!.id || n.name !== key)
        x.itemNames.push({ supplierId: sup.id, name: key, productId: prod!.id, packSize: l.packSize })
      }
    }
    d.purchaseOrders.push(o)
    persist()
    return demoRequest<T>('POST', `/api/v1/purchase-orders/${o.id}/receive`, {})
  }
  if (m === 'GET' && p === '/purchase-orders') {
    requirePerm(perms, 'suppliers.view')
    return [...d.purchaseOrders].sort((a, b) => b.id - a.id).slice(0, 200) as T
  }
  if (m === 'POST' && p === '/purchase-orders') {
    requirePerm(perms, 'suppliers.manage')
    const sup = d.suppliers.find((x) => x.id === Number(body?.supplierId))
    if (!sup) throw new ApiError(404, 'supplier not found')
    if (!sup.active) throw new ApiError(409, 'supplier is inactive')
    const items = Array.isArray(body?.items) ? body.items : []
    if (items.length === 0) throw new ApiError(400, 'purchase order needs at least one line')
    const o: DemoPurchaseOrder = {
      id: d.seq.po++, number: nextDocNumber(d, 'PO'), supplierId: sup.id, supplierName: sup.name,
      status: 'PENDING', subtotalCents: 0, note: String(body?.note || ''),
      items: [], createdAt: nowIso(), receivedAt: '',
    }
    for (const it of items) {
      const prod = d.products.find((x) => x.id === Number(it.productId))
      if (!prod || !prod.active) throw new ApiError(400, `product ${it.productId} not found or inactive`)
      // v1.8.0: milli quantities — any positive amount up to the cap.
      let qtyMilli = Math.round(Number(it.qtyMilli) || 0)
      if (!(qtyMilli > 0) || qtyMilli > MAX_QTY_MILLI) throw new ApiError(400, 'quantity must be positive (max 100k units)')
      let cost = Math.max(0, Math.round(Number(it.costCents)) || 0)
      const expiryDate = String(it?.expiryDate || '')
      if (expiryDate !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) throw new ApiError(400, 'expiry date must be YYYY-MM-DD (or empty)')
      // v1.15: bought by the pack — qty counts packs, cost is per pack;
      // stored in base units with the exact pack total (server parity).
      let lineTotal = lineTotalCents(cost, qtyMilli)
      let pack: ProductUnit | undefined
      if (it.unitId) {
        pack = (d.productUnits ?? []).find((x) => x.id === Number(it.unitId))
        if (!pack || pack.productId !== prod.id) throw new ApiError(400, 'that pack is not a pack of ' + prod.name)
        if (qtyMilli % 1000 !== 0) throw new ApiError(422, `${pack.name} is bought in whole packs`)
        lineTotal = (qtyMilli / 1000) * cost
        qtyMilli = (qtyMilli / 1000) * pack.factorMilli
        cost = Math.round((cost * 1000) / pack.factorMilli)
      }
      o.items.push({
        id: d.seq.poItem++, poId: o.id, productId: prod.id, name: prod.name, sku: prod.sku,
        qtyMilli, costCents: cost, lineTotalCents: lineTotal,
        expiryDate: expiryDate || undefined,
        batchNo: String(it?.batchNo || '').trim().slice(0, 80) || undefined,
        ...(pack ? { unitName: pack.name, unitFactorMilli: pack.factorMilli } : {}),
      })
    }
    o.subtotalCents = o.items.reduce((s, i) => s + i.lineTotalCents, 0)
    d.purchaseOrders.push(o)
    audit(user.id, user.username, 'PO_CREATED', 'purchase_order', o.number, `total ${o.subtotalCents}`)
    persist()
    return o as T
  }
  const poMatch = p.match(/^\/purchase-orders\/(\d+)(\/(receive|cancel))?$/)
  if (poMatch) {
    const o = d.purchaseOrders.find((x) => x.id === Number(poMatch[1]))
    if (!o) throw new ApiError(404, 'purchase order not found')
    const op = poMatch[3] || ''
    if (m === 'GET' && !op) {
      requirePerm(perms, 'suppliers.view')
      return o as T
    }
    if (m === 'POST' && op === 'receive') {
      requirePerm(perms, 'suppliers.manage')
      if (o.status !== 'PENDING') throw new ApiError(409, 'only pending orders receive')
      for (const it of o.items) {
        const prod = d.products.find((x) => x.id === it.productId)
        if (!prod) throw new ApiError(400, `product ${it.productId} not found`)
        if (prod.trackStock) {
          prod.stockQtyMilli += it.qtyMilli
          // Weighted-average unit cost over MILLI stock (server parity).
          prod.costCents = avgCost(prod.stockQtyMilli - it.qtyMilli, prod.costCents, it.qtyMilli, it.costCents)
          // v1.8.0: a received line of a batch-tracked product BECOMES a
          // lot (batchNo defaults to the PO number, per the Go receive).
          if (prod.trackBatches) {
            const x = d as DemoDBX
            x.productBatches = x.productBatches || []
            const batchNo = String(it.batchNo || '').trim() || o.number
            x.productBatches.push({
              id: x.productBatches.reduce((m2, b) => Math.max(m2, b.id), 0) + 1,
              productId: prod.id,
              batchNo,
              expiryDate: String(it.expiryDate || ''),
              qtyReceivedMilli: it.qtyMilli,
              qtyRemainingMilli: it.qtyMilli,
              costCents: it.costCents || prod.costCents,
              supplierId: o.supplierId,
              reference: o.number,
              status: 'ACTIVE',
              createdAt: nowIso(),
              updatedAt: nowIso(),
            })
          }
        }
      }
      o.status = 'RECEIVED'
      o.receivedAt = nowIso()
      audit(user.id, user.username, 'PO_RECEIVED', 'purchase_order', o.number, `total ${o.subtotalCents}`)
      persist()
      return o as T
    }
    if (m === 'POST' && op === 'cancel') {
      requirePerm(perms, 'suppliers.manage')
      if (o.status !== 'PENDING') throw new ApiError(409, 'only pending orders cancel')
      o.status = 'CANCELLED'
      audit(user.id, user.username, 'PO_CANCELLED', 'purchase_order', o.number, String(body?.reason || ''))
      persist()
      return o as T
    }
  }
  if (m === 'GET' && p === '/stock-takes') {
    requirePerm(perms, 'suppliers.view')
    return [...d.stockTakes].sort((a, b) => b.id - a.id).slice(0, 200).map(takeDTO) as T
  }
  if (m === 'POST' && p === '/stock-takes') {
    requirePerm(perms, 'suppliers.manage')
    const ids: number[] = Array.isArray(body?.productIds) ? body.productIds.map(Number) : []
    let prods = d.products.filter((x) => x.active && x.trackStock)
    if (ids.length > 0) {
      prods = ids.map((id) => {
        const prod = d.products.find((x) => x.id === id)
        if (!prod) throw new ApiError(400, `product ${id} not found`)
        return prod
      })
    }
    const t: DemoStockTake = {
      id: d.seq.take++, number: nextDocNumber(d, 'STK'), status: 'OPEN',
      note: String(body?.note || ''), items: [], itemCount: 0,
      createdAt: nowIso(), appliedAt: '',
    }
    for (const prod of prods) {
      t.items.push({
        id: d.seq.takeItem++, takeId: t.id, productId: prod.id, name: prod.name, sku: prod.sku,
        expectedQtyMilli: prod.stockQtyMilli, countedQtyMilli: prod.stockQtyMilli,
      })
    }
    t.itemCount = t.items.length
    d.stockTakes.push(t)
    audit(user.id, user.username, 'TAKE_CREATED', 'stock_take', t.number, t.note)
    persist()
    return t as T
  }
  const takeMatch = p.match(/^\/stock-takes\/(\d+)(\/(count|apply|cancel))?$/)
  if (takeMatch) {
    const t = d.stockTakes.find((x) => x.id === Number(takeMatch[1]))
    if (!t) throw new ApiError(404, 'stock take not found')
    const op = takeMatch[3] || ''
    if (m === 'GET' && !op) {
      requirePerm(perms, 'suppliers.view')
      return t as T
    }
    if (m === 'POST' && op === 'count') {
      requirePerm(perms, 'suppliers.manage')
      if (t.status !== 'OPEN') throw new ApiError(409, 'only open takes take counts')
      // v1.8.0: the counts map is MILLI (1000 = one unit).
      const counts = body?.counts || {}
      for (const [pid, qty] of Object.entries(counts)) {
        const line = t.items.find((i) => i.productId === Number(pid))
        if (!line) throw new ApiError(400, `product ${pid} is not on this take`)
        const q = Math.round(Number(qty))
        if (!(q >= 0)) throw new ApiError(400, 'count cannot be negative')
        if (q > 1_000_000_000) throw new ApiError(422, 'count out of range (max 1M units)')
        line.countedQtyMilli = q
      }
      audit(user.id, user.username, 'TAKE_COUNTED', 'stock_take', String(t.id), `${Object.keys(counts).length} lines`)
      persist()
      return t as T
    }
    if (m === 'POST' && op === 'apply') {
      requirePerm(perms, 'suppliers.manage')
      if (t.status !== 'OPEN') throw new ApiError(409, 'only open takes apply')
      for (const line of t.items) {
        const prod = d.products.find((x) => x.id === line.productId)
        if (prod && prod.trackStock) prod.stockQtyMilli = Math.max(0, line.countedQtyMilli)
      }
      t.status = 'APPLIED'
      t.appliedAt = nowIso()
      audit(user.id, user.username, 'TAKE_APPLIED', 'stock_take', t.number, `${t.items.length} lines`)
      persist()
      return t as T
    }
    if (m === 'POST' && op === 'cancel') {
      requirePerm(perms, 'suppliers.manage')
      if (t.status !== 'OPEN') throw new ApiError(409, 'only open takes cancel')
      t.status = 'CANCELLED'
      audit(user.id, user.username, 'TAKE_CANCELLED', 'stock_take', String(t.id), String(body?.reason || ''))
      persist()
      return t as T
    }
  }

  // ---- stock-count sessions (suppliers.manage group, server parity) ----
  const countDTO = (c: DemoStockCount): Omit<DemoStockCount, 'lines'> => {
    const { lines, ...rest } = c
    void lines
    return { ...rest }
  }
  if (m === 'GET' && p === '/stock-counts') {
    requirePerm(perms, 'suppliers.manage')
    const limit = Math.min(200, Number(q.get('limit')) || 50)
    const x = d as DemoDBX
    return { counts: [...(x.stockCounts || [])].sort((a, b) => b.id - a.id).slice(0, limit).map(countDTO) } as T
  }
  if (m === 'POST' && p === '/stock-counts') {
    requirePerm(perms, 'suppliers.manage')
    const x = d as DemoDBX
    const cid = (d.seq as any).stockCount++
    // Snapshot every active, stock-tracked product (gift cards never track stock).
    const snap = d.products.filter((prod) => prod.active && prod.trackStock)
    const c: DemoStockCount = {
      id: cid, number: nextDocNumber(d, 'CNT'), status: 'OPEN',
      note: String(body?.note || '').slice(0, 300),
      countedBy: user.id, countedByName: user.fullName || user.username,
      openedAt: nowIso(), closedAt: '',
      linesTotal: snap.length, linesCounted: 0, varianceUnits: 0, varianceValueCents: 0,
      lines: snap.map((prod) => ({
        id: (d.seq as any).stockCountLine++, countId: cid, productId: prod.id,
        sku: prod.sku, name: prod.name, expectedQtyMilli: prod.stockQtyMilli, countedQtyMilli: null,
        systemQtyMilli: prod.stockQtyMilli, unitCostCents: prod.costCents, applied: false,
      })),
    }
    x.stockCounts = [...(x.stockCounts || []), c]
    audit(user.id, user.username, 'STOCKCOUNT_OPENED', 'stocktake', c.number, `${c.linesTotal} lines`)
    persist()
    return countDTO(c) as T
  }
  const cntMatch = p.match(/^\/stock-counts\/(\d+)(\/(lines|complete))?$/)
  if (cntMatch) {
    requirePerm(perms, 'suppliers.manage')
    const x = d as DemoDBX
    const c = (x.stockCounts || []).find((s) => s.id === Number(cntMatch[1]))
    if (!c) throw new ApiError(404, 'count session not found')
    const op = cntMatch[3] || ''
    if (m === 'GET' && !op) {
      return { count: countDTO(c), lines: c.lines.map((l) => ({ ...l })) } as T
    }
    if (m === 'PUT' && op === 'lines') {
      if (c.status !== 'OPEN') throw new ApiError(422, `count session ${c.number} is closed`)
      const pid = Math.round(Number(body?.productId) || 0)
      const line = c.lines.find((l) => l.productId === pid)
      if (!line) throw new ApiError(400, 'product is not on this count')
      // v1.8.0: countedQtyMilli — null clears the count.
      if (body?.countedQtyMilli === null || body?.countedQtyMilli === undefined || body?.countedQtyMilli === '') {
        line.countedQtyMilli = null // clears the count
      } else {
        const qty = Math.round(Number(body.countedQtyMilli))
        if (!(qty >= 0) || qty > 1_000_000_000) throw new ApiError(422, 'counted quantity out of range')
        line.countedQtyMilli = qty
      }
      c.linesCounted = c.lines.filter((l) => l.countedQtyMilli !== null).length
      audit(user.id, user.username, 'STOCKCOUNT_LINE_SAVED', 'stocktake', c.number, `${line.sku} = ${line.countedQtyMilli ?? ', '}`)
      persist()
      return { saved: true } as T
    }
    if (m === 'POST' && op === 'complete') {
      if (c.status !== 'OPEN') throw new ApiError(422, `count session ${c.number} is already closed`)
      const apply = !!body?.apply
      // Variance vs LIVE stock at close time (sales may have moved since open).
      // v1.8.0: the variance sums MILLI diffs (the Go service stores milli
      // in variance_units too), so the UI formats it with fmtQty.
      let varianceUnits = 0
      let varianceValue = 0
      for (const l of c.lines) {
        if (l.countedQtyMilli === null) continue
        const prod = d.products.find((pp) => pp.id === l.productId)
        const system = prod ? prod.stockQtyMilli : l.expectedQtyMilli
        l.systemQtyMilli = system
        const diff = l.countedQtyMilli - system
        varianceUnits += diff
        varianceValue += diff * l.unitCostCents / 1000
        l.applied = apply && diff !== 0
        if (apply && diff !== 0 && prod) {
          prod.stockQtyMilli = Math.max(0, l.countedQtyMilli)
          prod.updatedAt = nowIso()
        }
      }
      c.status = 'DONE'
      c.closedAt = nowIso()
      c.varianceUnits = varianceUnits
      c.varianceValueCents = Math.round(varianceValue)
      audit(user.id, user.username, apply ? 'STOCKCOUNT_APPLIED' : 'STOCKCOUNT_CLOSED', 'stocktake', c.number,
        `variance ${varianceUnits} milli, value ${Math.round(varianceValue)}${apply ? ' (applied)' : ''}`)
      persist()
      return countDTO(c) as T
    }
  }

  // ---- gift cards (credit.manage, server parity) ----
  if (m === 'GET' && p === '/gift-cards') {
    requirePerm(perms, 'credit.manage')
    const x = d as DemoDBX
    const orderId = Number(q.get('orderId')) || 0
    let cards = [...(x.giftCards || [])].sort((a, b) => b.id - a.id)
    if (orderId > 0) cards = cards.filter((g) => g.orderId === orderId)
    return { cards: cards.slice(0, 200) } as T
  }
  if (m === 'POST' && p === '/gift-cards/redeem') {
    requirePerm(perms, 'credit.manage')
    const x = d as DemoDBX
    const code = String(body?.code || '').trim().toUpperCase()
    if (!code) throw new ApiError(400, 'code is required')
    const card = (x.giftCards || []).find((g) => g.code.toUpperCase() === code)
    if (!card) throw new ApiError(422, `gift card ${code} not found`)
    if (card.status !== 'ACTIVE' || card.remainingCents <= 0) throw new ApiError(422, `gift card ${code} is already used`)
    const cust = d.customers.find((c) => c.id === Number(body?.customerId))
    if (!cust) throw new ApiError(422, 'customer not found')
    if (!cust.active) throw new ApiError(422, 'customer is inactive')
    const amount = card.remainingCents
    ;(cust as any).storeCreditCents = Math.round(Number((cust as any).storeCreditCents) || 0) + amount
    cust.updatedAt = nowIso()
    postCreditLedger(d, cust.id, 0, 'credit_topup', amount, `gift card ${card.code}`, user.id)
    card.status = 'EMPTY'
    card.remainingCents = 0
    card.redeemedAt = nowIso()
    card.redeemedByCustomerId = cust.id
    audit(user.id, user.username, 'GIFT_CARD_REDEEMED', 'customer', String(cust.id), `${card.code}: ${amount} to ${cust.name}`)
    persist()
    return { customer: customerDTO(cust) } as T
  }

  // ---- team sync (Settings → Team; the demo till is always cloud-linked) ----
  // Zero-config identity: the till finds its team in the cloud database, 
  // no join codes, no keys. The status carries no teamCode for that reason.
  // Multi-store: the demo cloud has one store, so the stores view shows the
  // default store and there is nothing pending assignment.
  if (m === 'GET' && p === '/team-sync') {
    requirePerm(perms, 'settings.manage')
    return {
      enabled: true,
      deviceId: 'demo-device',
      deviceName: 'Demo Till',
      lastPush: nowIso(),
      lastPull: nowIso(),
      pending: 0,
      lastError: '',
      source: 'cloud',
      registered: true,
      approved: true,
      autoApprove: true,
      storePending: false,
      multiStore: false,
      stores: [{ slug: 'main', name: 'Main Store', teamCode: 'KIAMBU-MAIN', devices: 3 }],
      pendingDevices: [],
      invites: demoInvites.map((i) => ({ id: i.id, roleName: i.roleName, note: i.note, createdAt: i.createdAt, expiresAt: i.expiresAt, usedBy: i.usedBy, usedAt: i.usedAt, revoked: i.revoked })),
      devices: [
        { deviceId: 'demo-device', deviceName: 'Demo Till (this browser)', appVersion: 'demo', lastSeen: nowIso(), thisDevice: true, approved: true },
        { deviceId: 'till-back-counter', deviceName: 'Back-counter laptop', appVersion: 'demo', lastSeen: nowIso(), thisDevice: false, approved: true },
        { deviceId: 'till-kiambu-02', deviceName: 'Front-counter till 2', appVersion: '1.1.0', lastSeen: nowIso(), thisDevice: false, approved: true },
      ],
    } as T
  }
  if (m === 'PUT' && p === '/team-sync') {
    requirePerm(perms, 'settings.manage')
    audit(user.id, user.username, 'TEAM_SYNC_CONFIGURED', 'settings', '', 'team sync settings changed')
    persist()
    return { saved: true } as T
  }
  if (m === 'POST' && p === '/team-sync/create') {
    requirePerm(perms, 'settings.manage')
    // v1.1 flow: tills find their team in the cloud database by themselves.
    // Codes only exist as a manual fallback for a till with no cloud
    // reachability, the demo till is always cloud-linked, so teach that.
    throw new ApiError(409, 'No team code needed, this till already found its team through LedgerPOS online. Codes are only for tills that cannot reach LedgerPOS online.')
  }
  // v1.9: one cloud, many businesses. The demo till already owns its own
  // business; payments use the demo's own till number (no real STK).
  if (m === 'POST' && p === '/team-sync/register-business') {
    requirePerm(perms, 'settings.manage')
    throw new ApiError(422, 'this till is already connected to a shop in LedgerPOS online')
  }
  // v1.15 eTIMS supplier invoices, imports and notices: sample lists held in
  // memory (never sent anywhere); decisions last until the page reloads.
  if (p.startsWith('/etims/supplier-invoices') || p.startsWith('/etims/imports')) {
    const kra = demoKraLists(d)
    const isInv = p.startsWith('/etims/supplier-invoices')
    if (m === 'GET') {
      requirePerm(perms, 'suppliers.view')
      return (isInv ? kra.invoices : kra.imports) as T
    }
    requirePerm(perms, 'suppliers.manage')
    if (p.endsWith('/refresh')) return { new: 0, total: isInv ? kra.invoices.length : kra.imports.length } as T
    const dm = p.match(/^\/etims\/(supplier-invoices|imports)\/(\d+)\/decide$/)
    if (m === 'POST' && dm) {
      const req = body as { decision?: string; lines?: Record<string, number>; productId?: number }
      if (req.decision !== 'accept' && req.decision !== 'reject') throw new ApiError(422, 'choose accept or reject')
      const status = req.decision === 'accept' ? 'accepted' : 'rejected'
      if (isInv) {
        const inv = kra.invoices.find((v) => v.id === Number(dm[2]))
        if (!inv) throw new ApiError(404, 'not found')
        if (inv.status !== 'new') throw new ApiError(422, `this supplier invoice was already ${inv.status}`)
        for (const l of inv.lines) {
          const pid = Number(req.lines?.[String(l.seq)] || l.productId)
          if (!pid) throw new ApiError(422, `match line ${l.seq} (${l.name}) to one of your products first`)
          l.productId = pid
        }
        Object.assign(inv, { status, purchaseNo: 1, decidedBy: user.username, decidedAt: nowIso(), error: '' })
        audit(user.id, user.username, `ETIMS_PURCHASE_${req.decision.toUpperCase()}`, 'etims_supplier_invoice', String(inv.id), 'demo')
        return inv as T
      }
      const it = kra.imports.find((v) => v.id === Number(dm[2]))
      if (!it) throw new ApiError(404, 'not found')
      if (it.status !== 'new') throw new ApiError(422, `this import line was already ${it.status}`)
      if (req.decision === 'accept' && !req.productId) throw new ApiError(422, 'match the import to one of your products first')
      Object.assign(it, { status, productId: req.productId || 0, decidedBy: user.username, decidedAt: nowIso() })
      return { ok: true } as T
    }
  }
  if (p.startsWith('/etims/notices')) {
    requirePerm(perms, 'settings.manage')
    const kra = demoKraLists(d)
    if (m === 'GET') return kra.notices as T
    if (m === 'POST' && p === '/etims/notices/refresh') return { new: 0, total: kra.notices.length } as T
    const rm = p.match(/^\/etims\/notices\/(\d+)\/read$/)
    if (m === 'POST' && rm) {
      const n = kra.notices.find((v) => v.id === Number(rm[1]))
      if (n && !n.readAt) n.readAt = nowIso()
      return { ok: true } as T
    }
  }
  // v1.10 KRA eTIMS — the demo pretends to be a connected TEST device; no
  // sale is ever sent anywhere.
  if (p.startsWith('/etims/')) {
    const st = () => {
      const on = d.settings.etims_enabled === 'true'
      return {
        enabled: on, enabledAt: d.settings.etims_enabled_at || '', defaultTax: d.settings.etims_default_tax || 'B',
        device: on ? {
          connected: true, env: 'sandbox', tin: d.settings.kra_pin || 'P051234567X', bhfId: '00', dvcSrlNo: 'DEMO-OSCU-01',
          tradeName: d.settings.store_name || 'Demo shop', branchName: 'Head office', sdcId: 'KRACU0100000001',
          mrcNo: 'WIS01000001', defaultClsCd: d.settings.etims_cls || '', nextInvoiceNo: 1,
        } : { connected: false },
        signed: 0, pending: 0, failed: 0, lastError: '',
        readiness: demoKraReadiness(d, on),
      }
    }
    if (m === 'GET' && p === '/etims/classes') {
      const all = [
        { code: '5020230100', name: 'Clothing and apparel', level: 4, taxType: 'B' },
        { code: '5020230200', name: 'Printed T-shirts', level: 4, taxType: 'B' },
        { code: '5020230300', name: 'Mugs and drinkware', level: 4, taxType: 'B' },
        { code: '8010180100', name: 'Printing and branding services', level: 4, taxType: 'B' },
      ]
      const q2 = (q.get('q') || '').toLowerCase()
      return all.filter((c) => !q2 || c.name.toLowerCase().includes(q2) || c.code.startsWith(q2)) as T
    }
    requirePerm(perms, 'settings.manage')
    if (m === 'GET' && p === '/etims/status') return st() as T
    if (m === 'POST' && p === '/etims/connect') {
      const req = body as { tin?: string; dvcSrlNo?: string }
      if (!/^[A-Z]\d{9}[A-Z]$/.test((req.tin || '').toUpperCase())) throw new ApiError(422, 'KRA PIN looks wrong (e.g. P051234567X)')
      if (!req.dvcSrlNo) throw new ApiError(422, 'enter the OSCU device serial number from the eTIMS portal')
      d.settings.etims_enabled = 'true'
      d.settings.etims_enabled_at = nowIso()
      d.settings.kra_pin = (req.tin || '').toUpperCase()
      persist()
      return st().device as T
    }
    if (m === 'PUT' && p === '/etims/defaults') {
      const req = body as { defaultTax?: string; defaultClsCd?: string }
      if (req.defaultTax) d.settings.etims_default_tax = req.defaultTax
      if (req.defaultClsCd) d.settings.etims_cls = req.defaultClsCd
      persist()
      return st() as T
    }
    if (m === 'POST' && p === '/etims/retry') return { requeued: 0 } as T
    if (m === 'POST' && p === '/etims/disable') { d.settings.etims_enabled = 'false'; persist(); return st() as T }
  }
  // ---------- v1.15 Safaricom code check (server: services/mpesa_safaricom.go) ----------
  // The demo keeps only the non-secret parts and never contacts Safaricom.
  if (p === '/payments/code-check' && (m === 'GET' || m === 'PUT')) {
    requirePerm(perms, 'settings.manage')
    const st = d.settings as Record<string, string>
    const view = () => {
      const on = st.demo_sfc_enabled === 'true'
      return {
        linked: true, enabled: on, environment: st.demo_sfc_env === 'sandbox' ? 'sandbox' : 'production',
        shortcode: on ? st.demo_sfc_short || '' : '', identifierType: st.demo_sfc_type === '2' ? 2 : 4,
        initiator: on ? st.demo_sfc_initiator || '' : '', hasKeys: on, hasCredential: on, waiting: 0, lastProblem: '',
      }
    }
    if (m === 'GET') return view() as T
    const req = (body || {}) as { enabled?: boolean; environment?: string; shortcode?: string; identifierType?: number; initiator?: string; consumerKey?: string; consumerSecret?: string; securityCredential?: string }
    if (!req.enabled) {
      for (const k of ['demo_sfc_enabled', 'demo_sfc_short', 'demo_sfc_initiator', 'demo_sfc_env', 'demo_sfc_type']) delete st[k]
      persist()
      return view() as T
    }
    const short = String(req.shortcode || '').replace(/\s/g, '')
    const initiator = String(req.initiator || '').trim()
    const env = req.environment || 'production'
    const it = req.identifierType || 4
    if (!/^\d{5,10}$/.test(short)) throw new ApiError(422, 'enter the till or paybill number the keys belong to')
    if (env !== 'production' && env !== 'sandbox') throw new ApiError(422, 'unknown Safaricom environment')
    if (it !== 2 && it !== 4) throw new ApiError(422, 'unknown number type')
    if (!initiator || initiator.length > 60) throw new ApiError(422, 'enter the initiator name from the M-Pesa portal')
    const had = st.demo_sfc_enabled === 'true'
    if (!had && !(req.consumerKey?.trim() && req.consumerSecret?.trim() && req.securityCredential?.trim())) {
      throw new ApiError(422, 'enter the consumer key, consumer secret and security credential')
    }
    Object.assign(st, { demo_sfc_enabled: 'true', demo_sfc_short: short, demo_sfc_initiator: initiator, demo_sfc_env: env, demo_sfc_type: String(it) })
    audit(user.id, user.username, 'SAFARICOM_CODE_CHECK_SAVED', 'settings', '', 'on for ' + short)
    persist()
    return view() as T
  }
  if (m === 'GET' && p === '/payments/profile') {
    requirePerm(perms, 'settings.manage')
    return {
      stkMode: 'manual', stkAvailable: false,
      tillNumber: d.settings.till_number || '', paybillNumber: d.settings.paybill_number || '',
      displayName: d.settings.store_name || '', orgShortcode: '', ownRequested: false,
      ownVerified: false, hasPasskey: false, linked: true,
    } as T
  }
  if (m === 'PUT' && p === '/payments/profile') {
    requirePerm(perms, 'settings.manage')
    const req = body as { stkMode?: string; tillNumber?: string; paybillNumber?: string; displayName?: string; orgShortcode?: string; tumaEmail?: string; tumaApiKey?: string }
    const digits = (v?: string) => (v || '').replace(/\s/g, '')
    for (const v of [req.tillNumber, req.paybillNumber, req.orgShortcode]) {
      if (!/^\d{0,10}$/.test(digits(v))) throw new ApiError(422, 'till and paybill numbers are digits only (up to 10)')
    }
    if (req.stkMode === 'own' && !digits(req.orgShortcode)) throw new ApiError(422, 'enter the till or paybill number M-Pesa requests should pay')
    const tumaEmail = (req.tumaEmail || '').trim().toLowerCase()
    if (req.stkMode === 'tuma' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(tumaEmail)) throw new ApiError(422, 'enter the email of your Tuma account')
    if ((req.tumaApiKey || '').trim().length > 200) throw new ApiError(422, 'that Tuma key is too long')
    d.settings.till_number = digits(req.tillNumber)
    d.settings.paybill_number = digits(req.paybillNumber)
    audit(user.id, user.username, 'PAYMENT_PROFILE_SAVED', 'settings', '', req.stkMode || 'manual')
    persist()
    const own = req.stkMode === 'own'
    const tuma = req.stkMode === 'tuma'
    return {
      stkMode: own ? 'own' : tuma ? 'tuma' : 'manual', stkAvailable: false,
      tumaEmail: tuma ? tumaEmail : '', hasTumaKey: tuma && !!(req.tumaApiKey || '').trim(),
      tillNumber: d.settings.till_number, paybillNumber: d.settings.paybill_number,
      displayName: (req.displayName || '').slice(0, 40), orgShortcode: own ? digits(req.orgShortcode) : '',
      ownRequested: own, ownVerified: false, hasPasskey: false, linked: true,
    } as T
  }
  if (m === 'POST' && p === '/team-sync/stores') {
    requirePerm(perms, 'settings.manage')
    const req = body as { name?: string; slug?: string }
    const name = (req.name || '').trim()
    if (name.length < 2) throw new ApiError(422, 'give the store a name (2+ characters)')
    audit(user.id, user.username, 'TEAM_STORE_CREATED', 'settings', '', name)
    persist()
    return { slug: (req.slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-')).replace(/^-+|-+$/g, ''), name, teamCode: 'DEMO-' + Math.random().toString(36).slice(2, 6).toUpperCase(), devices: 0 } as T
  }
  if (m === 'POST' && p === '/team-sync/assign') {
    requirePerm(perms, 'settings.manage')
    const req = body as { deviceId?: string; teamCode?: string }
    if (!req.deviceId || !req.teamCode) throw new ApiError(422, 'deviceId and teamCode are required')
    audit(user.id, user.username, 'TEAM_DEVICE_ASSIGNED', 'settings', '', `${req.deviceId} → ${req.teamCode}`)
    persist()
    return { saved: true } as T
  }
  if (m === 'POST' && p === '/team-sync/remove') {
    requirePerm(perms, 'settings.manage')
    const req = body as { deviceId?: string }
    if (!req.deviceId) throw new ApiError(422, 'deviceId is required')
    if (req.deviceId === 'demo-device') throw new ApiError(422, 'cannot remove this device while using it')
    audit(user.id, user.username, 'TEAM_DEVICE_REVOKED', 'settings', '', req.deviceId)
    persist()
    return { saved: true } as T
  }
  if (m === 'POST' && p === '/team-sync/invites') {
    requirePerm(perms, 'settings.manage')
    const req = body as { roleName?: string; note?: string }
    const roleName = (req.roleName || '').trim()
    if (roleName.length < 2) throw new ApiError(422, 'pick the role this worker should have')
    const token = 'DEMO-JOIN-' + Math.random().toString(36).slice(2, 6).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase()
    const inv: DemoInvite = {
      id: demoInvites.length + 1, token, roleName,
      note: (req.note || '').trim(), createdAt: nowIso(),
      expiresAt: new Date(Date.now() + 7 * 864e5).toISOString(),
      usedBy: '', usedAt: '', revoked: false,
    }
    demoInvites.unshift(inv)
    audit(user.id, user.username, 'TEAM_INVITE_CREATED', 'settings', '', 'role ' + roleName)
    persist()
    return { teamCode: 'KIAMBU-MAIN', token: inv.token, roleName: inv.roleName, expiresAt: inv.expiresAt } as T
  }
  if (m === 'POST' && p === '/team-sync/invites/revoke') {
    requirePerm(perms, 'settings.manage')
    const req = body as { id?: number }
    const inv = demoInvites.find((i) => i.id === Number(req?.id))
    if (!inv || inv.usedBy || inv.revoked) throw new ApiError(422, 'invite not found or already used')
    inv.revoked = true
    audit(user.id, user.username, 'TEAM_INVITE_REVOKED', 'settings', '', String(inv.id))
    persist()
    return { saved: true } as T
  }
  if (m === 'POST' && p === '/team-sync/approve') {
    requirePerm(perms, 'settings.manage')
    const req = body as { deviceId?: string }
    if (!req.deviceId) throw new ApiError(422, 'deviceId is required')
    audit(user.id, user.username, 'TEAM_DEVICE_APPROVED', 'settings', '', req.deviceId)
    persist()
    return { saved: true } as T
  }
  // v1.18: Owner checks row. The demo shop starts with them off; turning
  // them on needs the signed-in owner's password (demo: any non-empty).
  // Owner password dialog: the demo never asks (no cloud gate), but the
  // mint endpoint answers like a real till so the dialog can be tried.
  if (m === 'GET' && p === '/team-sync/owner-checks') {
    requirePerm(perms, 'settings.manage')
    const canSet = perms.includes('settings.manage') && perms.includes('users.manage')
    return { linked: true, on: demoOwnerChecks.on, username: demoOwnerChecks.username, setAt: demoOwnerChecks.setAt, canSet } as T
  }
  if (m === 'POST' && p === '/team-sync/owner-checks') {
    requirePerm(perms, 'settings.manage')
    if (!(perms.includes('settings.manage') && perms.includes('users.manage'))) throw new ApiError(403, 'Only the shop owner can turn on owner checks.')
    const pw = String((body as { password?: string })?.password || '')
    if (!pw) throw new ApiError(400, 'Enter your password.')
    demoOwnerChecks.on = true
    demoOwnerChecks.username = user.username
    demoOwnerChecks.setAt = nowIso()
    audit(user.id, user.username, 'OWNER_CHECKS_ON', 'settings', '', 'owner login saved online for ' + user.username)
    persist()
    return { linked: true, on: true, username: user.username, setAt: demoOwnerChecks.setAt, canSet: true } as T
  }
  if (m === 'POST' && p === '/team-sync/owner-approval') {
    requirePerm(perms, 'settings.manage')
    const req = body as { username?: string; password?: string }
    if (!req?.username || !req?.password) throw new ApiError(400, 'owner username and password are required')
    return { owner: req.username, expiresAt: new Date(Date.now() + 30 * 60e3).toISOString(), expiresInS: 1800 } as T
  }
  if (m === 'GET' && p === '/team-sync/owner-approval') {
    requirePerm(perms, 'settings.manage')
    return { state: null } as T
  }
  if (m === 'POST' && p === '/team-sync/now') {
    requirePerm(perms, 'settings.manage')
    audit(user.id, user.username, 'TEAM_SYNC_NOW', 'settings', '', 'pushed 0, applied 0')
    persist()
    return { pushed: 0, applied: 0 } as T
  }
  if (m === 'POST' && p === '/team-sync/use-cloud') {
    requirePerm(perms, 'settings.manage')
    audit(user.id, user.username, 'TEAM_SYNC_CLOUD', 'settings', '', 'switched to automatic cloud identity')
    persist()
    return { saved: true } as T
  }

  if (m === 'POST' && p === '/printer/kick') {
    requirePerm(perms, 'printer.test')
    // No hardware in the demo: the same plain answer the server gives
    // with no printer chosen.
    throw new ApiError(422, 'No receipt printer is set up yet. Choose one in Settings, Printer and scale.')
  }
  // v1.17 printer screens. The demo has no hardware: Find printers lists
  // nothing, and the Print button falls back to the print window (409).
  if (m === 'GET' && p === '/printers/find') {
    requirePerm(perms, 'printer.test')
    return { printers: [], current: d.settings.printer_target || '' } as T
  }
  if (m === 'GET' && p === '/printer/status') {
    const t = d.settings.printer_target || ''
    return { target: t, name: t ? t.replace(/^tcp:\/\//, 'Network printer at ') : 'No printer chosen', ready: !!t, borrowed: false,
      lastStatus: '', lastAt: '', lastError: '', lastOrderNumber: '', waiting: 0 } as T
  }
  const printMatch = p.match(/^\/orders\/(\d+)\/print$/) || p.match(/^\/returns\/(\d+)\/print$/) || p.match(/^\/laybys\/payments\/(\d+)\/print$/)
  if (m === 'POST' && printMatch) {
    requirePerm(perms, p.startsWith('/laybys') ? 'pos.sell' : 'orders.view')
    throw new ApiError(409, 'No receipt printer is set up yet. Choose one in Settings, Printer and scale.')
  }
  if (m === 'GET' && p === '/system/offsite') {
    requirePerm(perms, 'settings.manage')
    return { enabled: false, mode: '', pending: 0, lastOk: '', lastError: '', lastAt: '', hasKey: false } as T
  }
  if (m === 'GET' && p === '/system/offsite/key') {
    requirePerm(perms, 'settings.manage')
    throw new ApiError(501, 'Off-till backups work on a real till, not in the demo.')
  }
  if (m === 'GET' && p === '/system/update') {
    requirePerm(perms, 'settings.manage')
    return { current: 'demo', latest: '', notes: '', url: '', updateAvailable: false, checkedAt: nowIso(), lastError: '', staged: false } as T
  }
  if (m === 'POST' && (p === '/system/update/refresh' || p === '/system/update/download' || p === '/system/update/install')) {
    requirePerm(perms, 'settings.manage')
    throw new ApiError(501, 'updates are not available in the demo')
  }

  // ---- expenses (v1.6.3 parity): money out of the till ----
  if (m === 'GET' && p === '/expenses/types') {
    requirePermAny(perms, ['expenses.view', 'expenses.manage'])
    const dx = d as DemoDBX
    return (dx.expenseTypes || []).map((t) => ({ id: t.id, name: t.name, isActive: t.isActive })) as T
  }
  if (m === 'GET' && p === '/expenses') {
    requirePerm(perms, 'expenses.view')
    const dx = d as DemoDBX
    let list = [...(dx.expenses || [])].sort((a, b) => b.id - a.id)
    const date = q.get('date')
    if (date) list = list.filter((e) => e.spentOn === date)
    return list.map(expenseDTO) as T
  }
  if (m === 'POST' && p === '/expenses') {
    requirePerm(perms, 'expenses.manage')
    const dx = d as DemoDBX
    const t = (dx.expenseTypes || []).find((x) => x.id === Number(body?.expenseTypeId))
    if (!t) throw new ApiError(400, 'expense type not found')
    const cents = Math.round(Number(body?.amountCents) || 0)
    if (!(cents > 0)) throw new ApiError(400, 'amount must be greater than zero')
    const method = String(body?.method || '')
    if (!['CASH', 'MPESA', 'BANK'].includes(method)) throw new ApiError(400, 'method must be CASH, MPESA or BANK')
    const spentOn = String(body?.spentOn || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(spentOn)) throw new ApiError(400, 'spentOn must look like YYYY-MM-DD')
    const e: DemoExpense = {
      id: (d.seq as any).expense++,
      number: nextDocNumber(d, 'EXP'),
      expenseTypeId: t.id, typeName: t.name,
      amountCents: cents, method: method as DemoExpense['method'],
      reference: String(body?.reference || '').trim(),
      note: String(body?.note || '').trim(),
      spentOn,
      createdBy: user.id, createdAt: nowIso(),
    }
    dx.expenses!.unshift(e)
    audit(user.id, user.username, 'EXPENSE_RECORDED', 'expense', String(e.id), `${t.name} ${cents}`)
    persist()
    return expenseDTO(e) as T
  }

  // ---- returns (v1.6.3 parity): money back to the customer ----
  if (m === 'GET' && p === '/returns') {
    requirePermAny(perms, ['returns.manage', 'orders.view'])
    const dx = d as DemoDBX
    return [...(dx.returns || [])].sort((a, b) => b.id - a.id).map(returnDTO) as T
  }
  if (m === 'POST' && p === '/returns') {
    requirePerm(perms, 'returns.manage')
    const dx = d as DemoDBX
    if (!dx.returns) dx.returns = []
    const o = d.orders.find((x) => x.id === Number(body?.orderId))
    if (!o) throw new ApiError(404, 'order not found')
    if (o.status !== 'PAID') throw new ApiError(409, 'only a PAID order can be returned')
    const method = String(body?.method || '')
    if (method !== 'CASH' && method !== 'STORE_CREDIT') throw new ApiError(400, 'method must be CASH or STORE_CREDIT')
    let customerId = 0
    if (method === 'STORE_CREDIT') {
      customerId = Number(body?.customerId) || 0
      const c = d.customers.find((x) => x.id === customerId)
      if (!c || !c.active) throw new ApiError(400, 'STORE_CREDIT refunds need an active customer to credit')
    }
    // Over-return guard against every prior return of this order (the
    // server's 4xx is user-friendly — mirror the same clarity here).
    const already = new Map<number, number>()
    for (const r of dx.returns) {
      if (r.orderId !== o.id) continue
      for (const it of r.items) already.set(it.orderItemId, (already.get(it.orderItemId) || 0) + it.qtyMilli)
    }
    const lines = Array.isArray(body?.lines) ? body.lines : []
    const items: DemoReturnItem[] = []
    for (const l of lines) {
      // v1.8.0: qtyMilli on the wire (integer milli-units, min 1).
      const qtyMilli = Math.round(Number(l?.qtyMilli) || 0)
      if (qtyMilli <= 0) continue
      const oi = o.items.find((i) => i.id === Number(l?.orderItemId))
      if (!oi) throw new ApiError(400, 'order item not found in this order')
      const done = already.get(oi.id) || 0
      if (qtyMilli + done > oi.qtyMilli) {
        throw new ApiError(422, `cannot return ${fmtQty(qtyMilli)} of ${oi.name}: only ${fmtQty(oi.qtyMilli - done)} of the ${fmtQty(oi.qtyMilli)} sold has not been returned yet`)
      }
      items.push({
        id: (d.seq as any).returnItem++,
        returnId: 0, // patched once the return doc exists
        orderItemId: oi.id, productId: oi.productId, name: oi.name, sku: oi.sku,
        qtyMilli, unitPriceCents: oi.unitPriceCents, lineTotalCents: lineTotalCents(oi.unitPriceCents, qtyMilli),
      })
    }
    if (items.length === 0) throw new ApiError(400, 'pick at least one item and a quantity above zero to return')
    const ret: DemoReturn = {
      id: (d.seq as any).return++,
      number: nextDocNumber(d, 'RET'),
      orderId: o.id, orderNumber: o.number,
      totalCents: items.reduce((s, i) => s + i.lineTotalCents, 0),
      method: method as DemoReturn['method'],
      reason: String(body?.reason || '').trim(),
      status: 'COMPLETED',
      customerId, createdBy: user.id, createdAt: nowIso(),
      items,
    }
    for (const it of ret.items) it.returnId = ret.id
    dx.returns.unshift(ret)
    // STORE_CREDIT refunds land in the customer's wallet (server parity).
    if (method === 'STORE_CREDIT' && customerId) {
      const c = d.customers.find((x) => x.id === customerId)
      if (c) {
        ;(c as any).storeCreditCents = Math.round(Number((c as any).storeCreditCents) || 0) + ret.totalCents
        c.updatedAt = nowIso()
        postCreditLedger(d, customerId, 0, 'credit_topup', ret.totalCents, `Return ${ret.number} refunded as store credit`, user.id)
      }
    }
    audit(user.id, user.username, 'ORDER_RETURNED', 'order', o.number, `${ret.number} ${ret.totalCents}`)
    persist()
    return returnDTO(ret) as T
  }

  // reports
  if (m === 'GET' && p === '/reports/daily') return dailySummary(q.get('date') || '') as T
  if (m === 'GET' && p === '/reports/monthly') return monthlySummary(q.get('month') || '') as T

  // shifts
  if (m === 'POST' && p === '/shifts/open') {
    requirePerm(perms, 'shifts.manage')
    if (d.shifts.some((s) => s.userId === user.id && !s.closedAt)) throw new ApiError(409, 'you already have an open shift')
    const shift = { id: d.seq.shift++, userId: user.id, openingFloatCents: Math.max(0, Number(body?.openingFloatCents) || 0), expectedCents: 0, countedCents: 0, varianceCents: 0, openedAt: nowIso(), closedAt: '' }
    d.shifts.push(shift)
    audit(user.id, user.username, 'SHIFT_OPENED', 'shift', String(shift.id), `float ${(shift.openingFloatCents / 100).toFixed(2)}`)
    persist()
    return shift as T
  }
  if (m === 'POST' && p === '/shifts/close') {
    requirePerm(perms, 'shifts.manage')
    const shift = d.shifts.find((s) => s.userId === user.id && !s.closedAt)
    if (!shift) throw new ApiError(404, 'no open shift')
    const cash = d.orders
      .filter((o) => o.status === 'PAID' && o.payments[0].method === 'cash' && o.paidAt >= shift.openedAt)
      .reduce((s, o) => s + o.totalCents, 0)
    const counts = (body?.counts || null) as Record<string, number> | null
    const counted = counts && Object.keys(counts).length ? countTotalCents(counts) : Math.max(0, Number(body?.countedCents) || 0)
    const expected = shift.openingFloatCents + cash
    const variance = counted - expected
    const limit = Number(d.settings.cashup_variance_limit_cents) || 0
    let signoff = ''
    if (limit > 0 && Math.abs(variance) > limit) {
      signoff = demoApprove(d, user, perms, 'shifts.signoff', body,
        `The drawer is ${variance > 0 ? 'over' : 'short'} by KES ${(Math.abs(variance) / 100).toLocaleString()}, more than the KES ${(limit / 100).toLocaleString()} allowed. A supervisor needs to sign off.`)
    }
    shift.expectedCents = expected
    shift.countedCents = counted
    shift.varianceCents = variance
    ;(shift as any).countDetail = counts ? cleanCounts(counts) : undefined
    ;(shift as any).signoffBy = signoff || undefined
    ;(shift as any).closeNote = String(body?.note || '').slice(0, 300) || undefined
    shift.closedAt = nowIso()
    audit(user.id, user.username, 'SHIFT_CLOSED', 'shift', String(shift.id), `variance ${(shift.varianceCents / 100).toFixed(2)}`)
    persist()
    return shift as T
  }
  if (m === 'GET' && p === '/approvers') {
    const perm = q.get('perm') || ''
    return d.users.filter((u) => u.active && u.pin && (d.roles.find((r) => r.id === u.roleId)?.permissions || []).includes(perm))
      .map((u) => ({ id: u.id, username: u.username, fullName: u.fullName || u.username, roleName: d.roles.find((r) => r.id === u.roleId)?.name || '' })) as T
  }
  if (m === 'GET' && p === '/shifts/current') {
    const shift = d.shifts.find((s) => s.userId === user.id && !s.closedAt)
    return (shift || null) as T
  }
  if (m === 'GET' && p === '/shifts') {
    return d.shifts
      .filter((s) => s.userId === user.id)
      .sort((a, b) => b.id - a.id)
      .map((s) => ({ ...s, userName: (d.users.find((u) => u.id === s.userId)?.fullName) || '' })) as T
  }

  // X/Z report (P6), previously 404'd in demo mode, so the download page's
  // headline feature showed "Report failed, not found" to every prospect.
  if (m === 'GET' && p === '/shifts/report') {
    const q = url.searchParams
    const shiftId = Number(q.get('shift') || 0)
    const shift = shiftId ? d.shifts.find((s) => s.id === shiftId) : d.shifts.find((s) => s.userId === user.id && !s.closedAt)
    if (!shift) throw new ApiError(404, 'no shift to report on, open a session first')
    const [from, to] = shift.closedAt ? [shift.openedAt, shift.closedAt] : [shift.openedAt, new Date().toISOString()]
    const inShift = d.orders.filter((o) => o.createdAt >= from && o.createdAt <= to)
    const paid = inShift.filter((o) => o.status === 'PAID')
    const completedPays = inShift.flatMap((o) => o.payments).filter((p) => p.status === 'COMPLETED')
    const by = (method: string) => completedPays.filter((p) => p.method === method).reduce((s, p) => s + p.amountCents, 0)
    const cash = by('cash')
    const open = !shift.closedAt
    return {
      shift,
      open,
      ordersCount: paid.length,
      voidsCount: inShift.filter((o) => o.status === 'VOIDED').length,
      grossCents: paid.reduce((s, o) => s + o.totalCents, 0),
      cashCents: cash,
      mpesaCents: by('mpesa'),
      paystackCents: by('paystack'),
      creditCents: by('credit'),
      otherCents: by('account'),
      expectedCashCents: open ? shift.openingFloatCents + cash : shift.expectedCents,
      countedCents: shift.countedCents,
      varianceCents: shift.varianceCents,
    } as T
  }

  // Recheck (P6), demo orders settle instantly, so a recheck always
  // resolves to the current truth with a friendly message instead of 404.
  if (m === 'POST' && /^\/orders\/\d+\/recheck$/.test(p)) {
    const id = Number(p.split('/')[2])
    const o = d.orders.find((x) => x.id === id)
    if (!o) throw new ApiError(404, 'order not found')
    const msg = o.status === 'PAID' ? 'Payment already confirmed.' : o.status === 'VOIDED' ? 'Order was voided.' : 'No provider payment found yet, the sale is still pending.'
    return { order: orderDTO(o), message: msg } as T
  }

  // design board — scoping parity with the server: staff WITHOUT
  // orders.assign only see the jobs assigned to them (services/design.go
  // scopes the same way). The demo's designer role demonstrates it.
  if (m === 'GET' && p === '/design') {
    requirePerm(perms, 'design.view')
    const scoped = perms.includes('orders.assign')
      ? d.designJobs
      : d.designJobs.filter((j) => j.assigneeId === user.id)
    return scoped.map((j) => ({
      ...j,
      assigneeName: (d.users.find((u) => u.id === j.assigneeId)?.fullName) || '',
    })) as T
  }
  if (m === 'POST' && p === '/design') {
    // Creating is a DELEGATION action (router gates orders.assign), not
    // design.manage — parity with the Go router.
    requirePerm(perms, 'orders.assign')
    const job = {
      id: d.seq.job++, title: String(body?.title || 'Untitled'), productName: String(body?.productName || ''),
      customerName: String(body?.customerName || ''), notes: String(body?.notes || ''),
      status: 'queue' as const, assigneeId: Number(body?.assigneeId) || 3,
      deadline: body?.deadline ? String(body.deadline) : '', priority: String(body?.priority || 'normal'),
      createdBy: user.username, createdAt: nowIso(), updatedAt: nowIso(),
    }
    d.designJobs.push(job)
    audit(user.id, user.username, 'DESIGN_JOB_CREATED', 'design', String(job.id), job.title)
    persist()
    return job as T
  }
  // Attachments + WhatsApp notify are real-till features (file storage,
  // the whapi gateway) — the demo says so instead of 404ing.
  if (/^\/design\/\d+\/files$/.test(p)) {
    if (m === 'GET') requirePerm(perms, 'design.view')
    if (m === 'POST') requirePerm(perms, 'design.manage')
    throw new ApiError(501, 'Attachments work on a real till, not in the demo.')
  }
  if (m === 'DELETE' && /^\/design\/\d+\/files\/\d+$/.test(p)) {
    requirePerm(perms, 'design.manage')
    throw new ApiError(501, 'Attachments work on a real till, not in the demo.')
  }
  if (m === 'POST' && /^\/design-jobs\/\d+\/notify$/.test(p)) {
    requirePermAny(perms, ['orders.notify', 'pos.sell'])
    throw new ApiError(501, 'WhatsApp messages need WhatsApp sending set up on a real till.')
  }
  const designMatch = p.match(/^\/design\/(\d+)$/)
  if (designMatch) {
    requirePerm(perms, 'design.manage')
    const job = d.designJobs.find((x) => x.id === Number(designMatch[1]))
    if (!job) throw new ApiError(404, 'job not found')
    if (m === 'PUT') {
      if (body?.title !== undefined) job.title = String(body.title)
      if (body?.productName !== undefined) job.productName = String(body.productName)
      if (body?.customerName !== undefined) job.customerName = String(body.customerName)
      if (body?.notes !== undefined) job.notes = String(body.notes)
      if (body?.assigneeId !== undefined) job.assigneeId = Number(body.assigneeId)
      job.updatedAt = nowIso()
      audit(user.id, user.username, 'DESIGN_JOB_UPDATED', 'design', String(job.id), job.title)
      persist()
      return job as T
    }
    if (m === 'DELETE') {
      d.designJobs = d.designJobs.filter((x) => x.id !== job.id)
      persist()
      return { deleted: true } as T
    }
  }
  const designMove = p.match(/^\/design\/(\d+)\/move$/)
  if (m === 'POST' && designMove) {
    requirePerm(perms, 'design.manage')
    const job = d.designJobs.find((x) => x.id === Number(designMove[1]))
    if (!job) throw new ApiError(404, 'job not found')
    const to = String(body?.status || '')
    if (!['queue', 'in_progress', 'ready', 'delivered'].includes(to)) throw new ApiError(400, 'bad status')
    job.status = to as typeof job.status
    job.updatedAt = nowIso()
    audit(user.id, user.username, 'DESIGN_JOB_MOVED', 'design', String(job.id), job.status)
    persist()
    return job as T
  }

  // users & roles
  if (m === 'GET' && p === '/users') {
    requirePerm(perms, 'users.manage')
    return d.users.map(userDTO) as T
  }
  if (m === 'POST' && p === '/users') {
    requirePerm(perms, 'users.manage')
    const username = String(body?.username || '').trim()
    if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) throw new ApiError(400, 'username must be 3-32 letters, digits, dot, underscore, or hyphen')
    if (d.users.some((u) => u.username === username)) throw new ApiError(409, 'username taken')
    if (!body?.password || String(body.password).length < 6 || String(body.password).length > 128) throw new ApiError(400, 'password must be 6-128 characters')
    if (isDefaultPassword(String(body.password))) throw new ApiError(400, 'choose a stronger password, that one is public')
    if (body?.pin && !/^\d{4}$/.test(String(body.pin))) throw new ApiError(400, 'PIN must be exactly 4 digits')
    const u: DemoUser = {
      id: d.seq.user++, username, fullName: String(body?.fullName || ''),
      password: String(body.password), pin: body?.pin ? String(body.pin) : '',
      roleId: Number(body?.roleId) || 2, active: true, mustRotate: true, passwordChangedAt: 0, createdAt: nowIso(),
    }
    d.users.push(u)
    audit(user.id, user.username, 'USER_CREATED', 'user', String(u.id), username)
    persist()
    return userDTO(u) as T
  }
  const userMatch = p.match(/^\/users\/(\d+)(\/(password|pin))?$/)
  if (userMatch) {
    const u = d.users.find((x) => x.id === Number(userMatch[1]))
    if (!u) throw new ApiError(404, 'user not found')
    const kind = userMatch[3]
    if (m === 'PUT' && (kind === 'password' || kind === 'pin')) {
      // Self-service rotation; managing others needs users.manage.
      // Resetting someone else re-arms rotation (server parity).
      const self = u.id === user.id
      if (!self) requirePerm(perms, 'users.manage')
      if (kind === 'password') {
        if (!body?.password || String(body.password).length < 6 || String(body.password).length > 128) throw new ApiError(400, 'password must be 6-128 characters')
        if (isDefaultPassword(String(body.password))) throw new ApiError(400, 'choose a stronger password, that one is public')
        u.password = String(body.password)
        u.mustRotate = !self
        u.passwordChangedAt = Date.now()
        audit(user.id, user.username, 'PASSWORD_RESET', 'user', String(u.id), u.username)
      } else {
        if (!/^\d{4}$/.test(String(body?.pin || ''))) throw new ApiError(400, 'PIN must be exactly 4 digits')
        if (isDefaultPassword(String(body.pin))) throw new ApiError(400, 'choose a stronger PIN, that one is well-known')
        u.pin = String(body.pin)
        u.mustRotate = !self
        u.passwordChangedAt = Date.now()
        audit(user.id, user.username, 'PIN_UPDATED', 'user', String(u.id), u.username)
      }
      persist()
      return { updated: true } as T
    }
    requirePerm(perms, 'users.manage')
    if (m === 'PUT' && !kind) {
      if (body?.fullName !== undefined) u.fullName = String(body.fullName)
      if (body?.roleId !== undefined) u.roleId = Number(body.roleId)
      if (body?.active !== undefined) u.active = !!body.active
      audit(user.id, user.username, 'USER_UPDATED', 'user', String(u.id), u.username)
      persist()
      return userDTO(u) as T
    }
    if (m === 'DELETE' && !kind) {
      u.active = false
      audit(user.id, user.username, 'USER_DEACTIVATED', 'user', String(u.id), u.username)
      persist()
      return { deactivated: true } as T
    }
  }
  if (m === 'GET' && p === '/roles') {
    requirePerm(perms, 'roles.manage')
    return d.roles.map(roleDTO) as T
  }
  if (m === 'GET' && p === '/permissions') {
    requirePerm(perms, 'roles.manage')
    return { catalog: FULL_PERMS } as T
  }
  if (m === 'POST' && p === '/roles') {
    requirePerm(perms, 'roles.manage')
    const name = String(body?.name || '').trim()
    if (!name) throw new ApiError(400, 'name required')
    if (d.roles.some((r) => r.name === name)) throw new ApiError(409, 'role exists')
    for (const k of body?.permissions || []) {
      if (!FULL_PERMS.some((pc) => pc.key === k)) throw new ApiError(400, 'unknown permission: ' + k)
    }
    const role = {
      id: d.seq.role++, name, description: String(body?.description || ''), permissions: [...(body?.permissions || [])], system: false,
      ...demoRoleCaps(body),
    }
    d.roles.push(role)
    audit(user.id, user.username, 'ROLE_CREATED', 'role', String(role.id), name)
    persist()
    return roleDTO(role) as T
  }
  const roleMatch = p.match(/^\/roles\/(\d+)$/)
  if (roleMatch) {
    requirePerm(perms, 'roles.manage')
    const role = d.roles.find((x) => x.id === Number(roleMatch[1]))
    if (!role) throw new ApiError(404, 'role not found')
    if (m === 'PUT') {
      for (const k of body?.permissions || []) {
        if (!FULL_PERMS.some((pc) => pc.key === k)) throw new ApiError(400, 'unknown permission: ' + k)
      }
      if (!role.system && body?.name) role.name = String(body.name)
      if (body?.description !== undefined) role.description = String(body.description)
      role.permissions = [...(body?.permissions || role.permissions)]
      const caps = demoRoleCaps(body)
      if (body?.maxDiscountPct !== undefined) role.maxDiscountPct = caps.maxDiscountPct
      if (body?.maxWriteoffCents !== undefined) role.maxWriteoffCents = caps.maxWriteoffCents
      audit(user.id, user.username, 'ROLE_UPDATED', 'role', String(role.id), `${role.permissions.length} permissions`)
      persist()
      return roleDTO(role) as T
    }
    if (m === 'DELETE') {
      if (role.system) throw new ApiError(409, 'system roles cannot be deleted')
      if (d.users.some((u) => u.roleId === role.id)) throw new ApiError(409, 'role still has users')
      d.roles = d.roles.filter((x) => x.id !== role.id)
      audit(user.id, user.username, 'ROLE_DELETED', 'role', String(role.id), role.name)
      persist()
      return { deleted: true } as T
    }
  }

  // settings, printer, audit, system
  if (m === 'GET' && p === '/settings') {
    requirePerm(perms, 'settings.manage')
    return settingsSnapshot() as T
  }
  if (m === 'PUT' && p === '/settings') {
    requirePerm(perms, 'settings.manage')
    const values = body?.values || {}
    for (const [k, v] of Object.entries(values)) {
      if (!ALLOWED_KEYS.has(k)) {
        if (v === MASK) continue // untouched read-only echo, skip (server parity)
        throw new ApiError(400, 'unknown setting key: ' + k)
      }
      if (String(v).length > 500) throw new ApiError(400, 'value too long for key: ' + k)
    }
    for (const [k, v] of Object.entries(values)) {
      const bad = demoScaleSettingError(k, String(v))
      if (bad) throw new ApiError(400, bad)
      const wrong = demoSettingInvalid(k, String(v))
      if (wrong) throw new ApiError(400, wrong, { error: wrong, field: k })
    }
    const changed: string[] = []
    for (const [k, v] of Object.entries(values)) {
      if (!ALLOWED_KEYS.has(k)) continue
      if (isSecretKey(k)) {
        if (v === MASK || v === '') continue // untouched echo or cleared-by-accident, keep stored secret
        if (v === '__CLEAR__') {
          if (d.settings[k]) changed.push(k)
          d.settings[k] = ''
          continue
        }
      }
      if (d.settings[k] !== String(v)) changed.push(k)
      d.settings[k] = String(v)
    }
    audit(user.id, user.username, 'SETTINGS_UPDATED', 'settings', '', changed.join(', '))
    persist()
    return settingsSnapshot() as T
  }
  if (m === 'POST' && p === '/settings/test-print') {
    requirePerm(perms, 'printer.test')
    audit(user.id, user.username, 'PRINTER_TESTED', 'printer', d.settings.printer_target || '', '')
    persist()
    return { printed: true } as T
  }
  if (m === 'GET' && p === '/print-jobs') {
    requirePerm(perms, 'printer.test')
    return [] as T
  }
  if (m === 'GET' && p === '/audit') {
    requirePerm(perms, 'audit.view')
    return d.audit.slice(0, 200) as T
  }
  if (m === 'POST' && p === '/system/backup') {
    requirePerm(perms, 'settings.manage')
    const file = `pos-backup-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').slice(0, 15)}.db`
    const bytes = 50000 + d.orders.length * 1200
    audit(user.id, user.username, 'BACKUP_CREATED', 'backup', file, `${bytes} bytes (simulated)`)
    persist()
    return { file, bytes, at: nowIso() } as T
  }
  if (m === 'GET' && p === '/system/backups') {
    requirePerm(perms, 'settings.manage')
    const keep = Number(d.settings.backup_keep) || 7
    const out: { file: string; bytes: number; at: string }[] = []
    for (let i = 0; i < Math.min(keep, 3); i++) {
      const dt = new Date(Date.now() - i * 864e5)
      out.push({ file: `pos-backup-${dt.toISOString().slice(0, 10).replace(/-/g, '')}-020000.db`, bytes: 50000 + Math.max(0, d.orders.length - i * 40) * 1200, at: dt.toISOString().slice(0, 19) })
    }
    return out as T
  }

  if (m === 'GET' && p === '/system/health') {
    requirePerm(perms, 'settings.manage')
    // Demo parity: a healthy shop with an empty sync queue and no drift.
    return {
      schemaVersion: 26, migrationsApplied: 26,
      indexesOk: true, indexesFound: ['idx_orders_status'], indexesMissing: [],
      dbSizeBytes: 50000 + d.orders.length * 1200, journalMode: 'wal',
      outboxPending: 0, outboxFailed: 0, deadLetters: 0,
      customersChecked: d.customers.length, customerDriftCount: 0, customerDrift: [],
      stockChecked: 0, stockDriftCount: 0, stockDrift: [], stockNoLedger: 0,
      lastBackupFile: 'pos-backup-demo.db', lastBackupAt: nowIso(), backupCount: 3,
    } as T
  }
  if (m === 'GET' && p === '/reports/disposals') {
    requirePerm(perms, 'reports.view')
    return [] as T
  }

  // ---- v1.12 demo parity: time clock, transfers, books, promotions ----
  // The demo is one shop in one browser: the clock works in memory; the
  // cloud-backed features explain themselves instead of failing.
  if (p === '/timeclock/me') {
    const w = window as unknown as { __demoClock?: { in: string; out: string; brk: number; brkAt: string }[] }
    const list = (w.__demoClock ??= [])
    const open = list.find((e) => !e.out)
    if (m === 'POST') {
      const a = String(body?.action || '')
      if (a === 'in' && !open) list.push({ in: new Date().toISOString(), out: '', brk: 0, brkAt: '' })
      else if (a === 'break' && open && !open.brkAt) open.brkAt = new Date().toISOString()
      else if (a === 'resume' && open?.brkAt) { open.brk += (Date.now() - Date.parse(open.brkAt)) / 1000; open.brkAt = '' }
      else if (a === 'out' && open) {
        if (open.brkAt) { open.brk += (Date.now() - Date.parse(open.brkAt)) / 1000; open.brkAt = '' }
        open.out = new Date().toISOString()
      } else throw new ApiError(409, a === 'in' ? 'already clocked in' : 'not clocked in')
    }
    const view = (e: { in: string; out: string; brk: number; brkAt: string }, i: number) => {
      const end = e.brkAt ? Date.parse(e.brkAt) : e.out ? Date.parse(e.out) : Date.now()
      return {
        id: i + 1, userId: 1, username: 'demo', fullName: 'You', clockIn: e.in, clockOut: e.out, breakSeconds: Math.round(e.brk),
        breakStarted: e.brkAt, onBreak: !!e.brkAt, open: !e.out, note: '', status: 'active', editedBy: '', editReason: '',
        workedSeconds: Math.max(0, Math.round((end - Date.parse(e.in)) / 1000 - e.brk)), flag: '',
      }
    }
    const entries = list.map(view)
    const worked = entries.reduce((a, e) => a + e.workedSeconds, 0)
    const cur = list.find((e) => !e.out)
    const report = {
      from: '', to: '', weeklyHours: 52, overtimeRate: 1.5, entries, totalSeconds: worked, totalPayCents: 0,
      people: entries.length ? [{ userId: 1, username: 'demo', fullName: 'You', hourlyRateCents: 0, daysWorked: 1, workedSeconds: worked,
        normalSeconds: worked, overtimeSeconds: 0, breakSeconds: 0, payCents: 0, openEntries: cur ? 1 : 0, flags: 0, days: [] }] : [],
    }
    if (m === 'POST') return view(list[list.length - 1], list.length - 1) as T
    return { open: cur ? view(cur, list.indexOf(cur)) : null, report } as T
  }
  if (m === 'GET' && p === '/transfers') {
    return { online: false, error: 'The web demo is a single shop: stock transfers need two shops linked to the cloud', myTeam: '', shops: [], transfers: [] } as T
  }
  const remindOff = p.match(/^\/customers\/(\d+)\/reminders-off$/)
  if (m === 'PUT' && remindOff) {
    requirePerm(perms, 'customers.manage')
    const c = d.customers.find((x) => x.id === Number(remindOff[1]))
    if (!c) throw new ApiError(404, 'customer not found')
    c.noDebtReminders = !!body?.off
    persist()
    return { off: c.noDebtReminders } as T
  }
  // Payment reminders: the demo shows the message and who owes, and never
  // sends anything (services/debtreminders.go).
  if (p === '/debt-reminders' || p === '/debt-reminders/preview' || /^\/customers\/\d+\/reminder$/.test(p)) {
    requirePerm(perms, 'marketing.send')
    if (m !== 'GET' && p !== '/debt-reminders/preview') throw new ApiError(422, 'The web demo does not send SMS: install LedgerPOS to use this')
    const def = 'Hi {name}, this is {shop}. You still have {amount} to pay us. Please pay when you can. If you need more time, call {phone}. Thank you!'
    const cfg = m === 'POST' ? { message: String(body?.message || '').trim() || def, afterDays: Number(body?.afterDays) || 30, everyDays: Number(body?.everyDays) || 7, maxTimes: Number(body?.maxTimes) || 3 }
      : { message: def, afterDays: 30, everyDays: 7, maxTimes: 3 }
    const fill = (name: string, cents: number, days: number) => cfg.message
      .split('{name}').join(name.split(' ')[0]).split('{amount}').join(formatMoney(cents).replace(/\.00$/, ''))
      .split('{days}').join(String(days)).split('{shop}').join(d.settings.store_name || 'the shop').split('{phone}').join(d.settings.store_phone || '')
    const parts = (t: string) => (t.length <= 160 ? 1 : Math.ceil(t.length / 153))
    const phoneOk = (v: string) => /^(\+?254|0)[17]\d{8}$/.test(v.replace(/[\s-]/g, ''))
    const one = p.match(/^\/customers\/(\d+)/)
    if (one) {
      const c = d.customers.find((x) => x.id === Number(one[1]))
      if (!c) throw new ApiError(404, 'customer not found')
      const a = demoAgeCustomer(d, c)
      const message = fill(c.name, a.balanceCents, a.oldestDays)
      return { customerId: c.id, name: c.name, phone: c.phone, phoneOk: phoneOk(c.phone), balanceCents: a.balanceCents, oldestDays: a.oldestDays,
        message, parts: parts(message), lastAt: '', off: !!c.noDebtReminders, providerSet: false, quietNow: false, quietStart: '20:00', quietEnd: '08:00' } as T
    }
    const late = d.customers.filter((c) => c.active && !c.noDebtReminders && c.balanceCents > 0).map((c) => demoAgeCustomer(d, c)).filter((a) => a.oldestDays >= cfg.afterDays)
    const due = late.filter((a) => phoneOk(a.phone)).map((a) => ({ customerId: a.customerId, name: a.name, phone: a.phone, balanceCents: a.balanceCents, oldestDays: a.oldestDays }))
    const text = due[0] ? fill(due[0].name, due[0].balanceCents, due[0].oldestDays) : fill('Wanjiku', 120000, cfg.afterDays)
    const preview = { body: text, parts: parts(text), due: due.slice(0, 20), dueCount: due.length, noPhone: late.length - due.length }
    if (m === 'POST') return preview as T
    return { config: cfg, defaultMessage: def, auto: 'off', autoNote: '', providerSet: false, quietNow: false, quietStart: '20:00', quietEnd: '08:00', preview, recent: [] } as T
  }
  if (p.startsWith('/accounting') || p.startsWith('/promotions') || p.startsWith('/timecards')) {
    throw new ApiError(422, 'Not in the web demo: install LedgerPOS to use this')
  }
  throw new ApiError(404, 'not found: ' + m + ' ' + p)
}

/** raw (text) downloads for CSV endpoints, mirrors api.raw in demo mode. */
export async function demoRaw(path: string): Promise<string> {
  await sleep()
  const url = new URL(path, 'http://demo.local')
  const p = url.pathname.replace(/^\/api\/v1/, '')
  const q = url.searchParams
  const { perms } = userFromToken()
  if (p === '/products/export') {
    requirePerm(perms, 'products.manage')
    return productsCSV()
  }
  if (p === '/products/template') {
    requirePerm(perms, 'products.manage')
    return 'sku,barcode,name,category,price,cost,stock,track_stock,active\nTS-101,4001234500103,Sample T-Shirt,T-Shirts,550.00,320.00,40,true,true\n'
  }
  if (p === '/reports/monthly.csv') {
    requirePerm(perms, 'reports.view')
    const m = monthlySummary(q.get('month') || '')
    const rows = [
      'KRA MONTHLY VAT RETURN SUMMARY',
      `Business,${csvField(load().settings.store_name || 'Store')}`,
      `Period,${m.month}`,
      'Figure,Amount',
      `Gross sales (KES),${(m.grossCents / 100).toFixed(2)}`,
      `Taxable value / nett (KES),${(m.nettCents / 100).toFixed(2)}`,
      `VAT at ${m.taxPercent}% (KES),${(m.vatCents / 100).toFixed(2)}`,
      `Transactions,${m.ordersPaid}`,
      `Average transaction (KES),${(m.avgOrderCents / 100).toFixed(2)}`,
      `Cash takings (KES),${(m.cashCents / 100).toFixed(2)}`,
      `M-Pesa takings (KES),${(m.mpesaCents / 100).toFixed(2)}`,
      `Voided orders,${m.ordersVoided}`,
      `Amount discrepancies,${m.discrepancies}`,
      '',
      'Top products',
      'Product,Qty,Sales (KES)',
      ...m.topProducts.map((tp) => `${csvField(tp.name)},${tp.qtyMilli / 1000},${(tp.salesCents / 100).toFixed(2)}`),
    ]
    return rows.join('\n') + '\n'
  }
  if (/^\/orders\/\d+\/receipt-image$/.test(p)) {
    requirePerm(perms, 'orders.view')
    // Demo cannot render the Go-branded PNG; serve a small brand-colored
    // placeholder so the Share flow is exercisable end to end.
    return DEMO_RECEIPT_PNG
  }
  throw new ApiError(404, 'not found')
}

// A 1x1 brand-blue PNG (43 bytes) — enough for the demo share flow.
const DEMO_RECEIPT_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkqPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
