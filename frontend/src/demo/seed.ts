import type { ProductUnit } from '../lib/api'
// Demo seed — a realistic Nairobi print & branding shop so the static
// (Netlify) build has the same feel as a live box: 3 staff roles, a full
// catalog, ~6 weeks of order history feeding the dashboards, shifts,
// design jobs, and an audit trail. Mirrors the Go server's seeds so demo
// logins match the README (admin/0000, cashier/0000,
// designer/0000 — the demo is purely a playground, password is 0000).

export interface DemoUser {
  id: number
  username: string
  fullName: string
  password: string
  pin: string
  roleId: number
  active: boolean
  mustRotate: boolean
  passwordChangedAt: number
  createdAt: string
}

export interface DemoRole {
  id: number
  name: string
  description: string
  permissions: string[]
  system: boolean
  maxDiscountPct?: number
  maxWriteoffCents?: number
}

export interface DemoCategory {
  id: number
  name: string
  slug: string
  sortOrder: number
}

export interface DemoProduct {
  /** v1.19 sizes and colours (absent = an ordinary product). */
  variantGroup?: string
  variantName?: string
  variantSize?: string
  variantColour?: string
  id: number
  sku: string
  barcode: string
  name: string
  categoryId: number
  priceCents: number
  costCents: number
  /** v1.8.0: integer milli-units (1000 = one unit). */
  stockQtyMilli: number
  trackStock: boolean
  /** Gift-card products mint redeemable codes when sold (never track stock). */
  isGiftCard: boolean
  /** v1.8.0: sellable unit + fractional till input + batch/expiry tracking. */
  unit?: string
  allowFraction?: boolean
  trackBatches?: boolean
  active: boolean
  updatedAt: string
}

/** v1.8.0 — one received lot of a batch-tracked product (demo mirror). */
export interface DemoProductBatch {
  id: number
  productId: number
  batchNo: string
  expiryDate: string
  qtyReceivedMilli: number
  qtyRemainingMilli: number
  costCents: number
  supplierId: number
  reference: string
  status: 'ACTIVE' | 'EXHAUSTED' | 'RECALLED'
  createdAt: string
  updatedAt: string
}

export interface DemoOrderItem {
  id: number
  productId: number
  name: string
  sku: string
  /** v1.8.0: integer milli-units. */
  qtyMilli: number
  unitPriceCents: number
  lineTotalCents: number
  /** v1.15 packs (qtyMilli stays in base units) */
  unitName?: string
  unitFactorMilli?: number
  unitQtyMilli?: number
}

export interface DemoCustomer {
  id: number
  name: string
  phone: string
  creditLimitCents: number
  loyaltyPoints: number
  balanceCents: number
  active: boolean
  noDebtReminders?: boolean
  createdAt: string
  updatedAt: string
}

export interface DemoSupplier {
  id: number
  name: string
  phone: string
  email: string
  address: string
  notes: string
  active: boolean
  createdAt: string
  updatedAt: string
}

export interface DemoPOItem {
  id: number
  poId: number
  productId: number
  name: string
  sku: string
  /** v1.8.0: integer milli-units. */
  qtyMilli: number
  costCents: number
  lineTotalCents: number
  /** v1.8.0: goods-in lot metadata for batch-tracked products. */
  expiryDate?: string
  batchNo?: string
  /** v1.15: bought by the pack */
  unitName?: string
  unitFactorMilli?: number
}

export interface DemoPurchaseOrder {
  id: number
  number: string
  supplierId: number
  supplierName: string
  status: 'PENDING' | 'RECEIVED' | 'CANCELLED'
  subtotalCents: number
  note: string
  items: DemoPOItem[]
  createdAt: string
  receivedAt: string
}

export interface DemoTakeItem {
  id: number
  takeId: number
  productId: number
  name: string
  sku: string
  /** v1.8.0: integer milli-units. */
  expectedQtyMilli: number
  countedQtyMilli: number
}

export interface DemoStockTake {
  id: number
  number: string
  status: 'OPEN' | 'APPLIED' | 'CANCELLED'
  note: string
  items: DemoTakeItem[]
  itemCount: number
  createdAt: string
  appliedAt: string
}

export interface DemoLedgerEntry {
  id: number
  customerId: number
  orderId: number
  kind: 'charge' | 'payment' | 'adjustment' | 'loyalty' | 'opening'
  amountCents: number
  pointsDelta: number
  note: string
  createdBy: number
  createdAt: string
  /** v1.7.0: balance snapshot right after this row (server parity). */
  balanceAfter?: number
  /** v1.7.0: non-zero = this row cancels that entry. */
  reversalOf?: number
}

export interface DemoPayment {
  id: number
  orderId: number
  method: 'cash' | 'mpesa' | 'account'
  mode: string
  amountCents: number
  status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'VOIDED'
  phone: string
  mpesaReceipt: string
  checkoutRequestId: string
  resultDesc: string
  discrepancy: boolean
  createdAt: string
  completedAt: string
  tenderedCents?: number
}

export interface DemoOrder {
  id: number
  number: string
  status: 'PENDING' | 'PAID' | 'VOIDED'
  subtotalCents: number
  taxCents: number
  totalCents: number
  cashierId: number
  customerName: string
  customerId: number
  note: string
  clientUuid: string
  discrepancy: boolean
  /** v1.15: what the sale was, beside its offline id */
  fingerprint?: string
  createdAt: string
  paidAt: string
  voidedAt: string
  voidReason: string
  items: DemoOrderItem[]
  payments: DemoPayment[]
}

export interface DemoShift {
  id: number
  userId: number
  openingFloatCents: number
  expectedCents: number
  countedCents: number
  varianceCents: number
  openedAt: string
  closedAt: string
}

export interface DemoDesignJob {
  id: number
  title: string
  productName: string
  customerName: string
  notes: string
  status: 'queue' | 'in_progress' | 'ready' | 'delivered'
  assigneeId: number
  createdBy: string
  createdAt: string
  updatedAt: string
}

export interface DemoAudit {
  id: number
  userId: number
  username: string
  action: string
  entity: string
  entityId: string
  details: string
  createdAt: string
}

export interface DemoDB {
  v: number
  users: DemoUser[]
  roles: DemoRole[]
  categories: DemoCategory[]
  products: DemoProduct[]
  orders: DemoOrder[]
  customers: DemoCustomer[]
  ledger: DemoLedgerEntry[]
  suppliers: DemoSupplier[]
  purchaseOrders: DemoPurchaseOrder[]
  stockTakes: DemoStockTake[]
  shifts: DemoShift[]
  designJobs: DemoDesignJob[]
  audit: DemoAudit[]
  settings: Record<string, string>
  seq: { user: number; role: number; cat: number; product: number; order: number; item: number; pay: number; shift: number; job: number; audit: number; customer: number; ledger: number; supplier: number; po: number; poItem: number; take: number; takeItem: number }
  dailyOrderSeq: Record<string, number>
  /** v1.8.0: dated lots for batch-tracked products (optional — older
   *  stored seeds migrate lazily in the backend). */
  productBatches?: DemoProductBatch[]
  /** v1.15 pack sizes (optional: older stored seeds start with none). */
  productUnits?: ProductUnit[]
}

// Demo permission catalog — GENERATED from the Go server's catalog
// (internal/models/permissions.go) into permissions.catalog.json. Both sides
// are drift-gated: a Go test fails when the server catalog changes without
// regenerating this file, and a vitest pins the demo to the same JSON. The
// demo is a deliberately reduced sandbox (3 roles), but its permission
// VOCABULARY is now exactly the server's.
import catalogJson from './permissions.catalog.json'

export const PERMISSION_CATALOG: { key: string; group: string; label: string }[] = catalogJson as { key: string; group: string; label: string }[]

const ALL_PERMS = PERMISSION_CATALOG.map((p) => p.key)

const DEMO_SETTINGS: Record<string, string> = {
  app_name: 'Point of Sale',
  store_name: 'Amani Print Studio',
  store_address: 'Moi Avenue, Nairobi CBD',
  store_phone: '+254 712 345 678',
  receipt_footer: 'Asante! Karibu tena. Exchange within 14 days with receipt.',
  currency_code: 'KES',
  currency_symbol: 'KES',
  tax_percent: '16',
  tax_included: 'true',
  brand_color: '#0047AB',
  payment_mode: 'auto',
  till_number: '987654',
  paybill_number: '',
  mpesa_env: 'mock',
  mpesa_shortcode: '',
  mpesa_passkey: '',
  mpesa_consumer_key: '',
  mpesa_consumer_secret: '',
  mpesa_callback_url: '',
  mpesa_mock_delay_ms: '4000',
  mpesa_mock_result_code: '0',
  printer_target: '',
  printer_width: '80',
  auto_print_receipts: 'true',
  drawer_on_cash: 'true',
  printer_auto_find: 'true',
  receipt_logo: 'true',
  offsite_enabled: 'false',
  offsite_endpoint: '',
  offsite_bucket: '',
  offsite_secret_key: '',
  offsite_prefix: '',
  offsite_keep: '14',
  offsite_cloud_enabled: 'true',
  offsite_passphrase: '',
  onboarding_done: 'true',
  update_channel: 'stable',
  update_api_base: 'https://api.github.com',
  low_stock_threshold: '5',
  cashup_variance_limit_cents: '0',
  offline_tab_cap_cents: '200000',
  discount_cap_pct: '0',
  writeoff_cap_cents: '0',
  scale_labels_enabled: 'false',
  scale_label_formats: '21IIIIIWWWWWC,22IIIIIPPPPPC',
  scale_label_price_decimals: '0',
  scale_port: '',
  scale_baud: '9600',
  scale_request: '',
  layby_min_deposit_pct: '20',
  modules_off: '',
  backup_auto: 'true',
  backup_keep: '7',
  // WhatsApp receipts (v1.5.0): automatic-only via whapi.cloud. Demo mode
  // never sends — the panel shows "not connected" with an empty queue.
  whatsapp_auto_send: 'true',
  whatsapp_api_url: '',
  whatsapp_api_key: '',
}

// Deterministic PRNG so seeded history looks the same on every reload
// (until the user interacts — then state persists anyway).
function mulberry32(seed: number) {
  return function () {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const iso = (d: Date) => d.toISOString().slice(0, 19) // "YYYY-MM-DDTHH:MM:SS"

const CATEGORIES: [string, string][] = [
  ['T-Shirts', 'tshirts'],
  ['Hoodies', 'hoodies'],
  ['Mugs & Bottles', 'mugs-bottles'],
  ['Accessories', 'accessories'],
  ['Services', 'services'],
]

const PRODUCTS: [string, string, string, string, number, number, number, boolean][] = [
  // sku, barcode, name, catSlug, priceCents, costCents, stockMilli, track
  ['TS-001', '4001234500011', 'Classic Cotton Tee, Black', 'tshirts', 55000, 32000, 46000, true],
  ['TS-002', '4001234500028', 'Classic Cotton Tee, White', 'tshirts', 55000, 32000, 38000, true],
  ['TS-003', '4001234500035', 'Premium Heavyweight Tee', 'tshirts', 85000, 48000, 22000, true],
  ['TS-004', '4001234500042', 'Oversized Streetwear Tee', 'tshirts', 90000, 52000, 17000, true],
  ['TS-005', '4001234500127', 'Ladies Fitted Tee, Navy', 'tshirts', 65000, 36000, 25000, true],
  ['TS-006', '4001234500134', 'Kids Cotton Tee, Assorted', 'tshirts', 40000, 22000, 30000, true],
  ['HD-001', '4001234500141', 'Pullover Hoodie, Grey', 'hoodies', 180000, 110000, 12000, true],
  ['HD-002', '4001234500158', 'Zip Hoodie, Black', 'hoodies', 200000, 125000, 8000, true],
  ['HD-003', '4001234500165', 'Sleeveless Hoodie, Olive', 'hoodies', 150000, 92000, 4000, true],
  ['MG-001', '4001234500059', 'Ceramic Mug, 11oz', 'mugs-bottles', 45000, 22000, 54000, true],
  ['MG-002', '4001234500066', 'Enamel Camping Mug', 'mugs-bottles', 60000, 34000, 26000, true],
  ['MG-003', '4001234500073', 'Insulated Travel Tumbler', 'mugs-bottles', 120000, 70000, 14000, true],
  ['MG-004', '4001234500172', 'Magic Colour-Changing Mug', 'mugs-bottles', 80000, 45000, 3000, true],
  ['AC-001', '4001234500080', 'Silicone Wristband', 'accessories', 15000, 5000, 210000, true],
  ['AC-002', '4001234500097', 'Fabric Wristband', 'accessories', 20000, 8000, 160000, true],
  ['AC-003', '4001234500103', 'Canvas Tote Bag', 'accessories', 55000, 28000, 33000, true],
  ['AC-004', '4001234500110', 'Embroidered Cap', 'accessories', 70000, 40000, 19000, true],
  ['AC-005', '4001234500189', 'Lanyard with PVC Pouch', 'accessories', 35000, 16000, 75000, true],
  ['SV-001', '', 'Custom Print Run, per design', 'services', 25000, 0, 0, false],
  ['SV-002', '', 'Artwork & Branding Setup', 'services', 100000, 0, 0, false],
  ['SV-003', '', 'Same-Day Rush Fee', 'services', 50000, 0, 0, false],
  ['GC-001', '', 'Gift Card', 'services', 100000, 0, 0, false],
]

// v1.8.0 — the two special-cased demo products: a weighed good (sold by
// the kg, fractional till input) and a batch-tracked good (two dated lots,
// one already expired so the Expiry report has something to show).
const WEIGHED_PRODUCT = {
  sku: 'AC-006', barcode: '', name: 'Maize Flour, 1kg (scoop)', catSlug: 'accessories',
  priceCents: 15000, costCents: 11000, stockMilli: 50000, // 50 kg
  unit: 'kg', allowFraction: true, trackBatches: false,
}
const BATCH_PRODUCT = {
  sku: 'FD-001', barcode: '', name: 'Yoghurt Cup, 500ml', catSlug: 'accessories',
  priceCents: 8000, costCents: 5500,
  unit: 'pc', allowFraction: false, trackBatches: true,
}

const CUSTOMERS = [
  '', 'Grace W.', 'Brian O.', 'Faith M.', 'Kevin K.', 'Wanjiku', 'Otieno', 'Aisha N.',
  '', 'Dennis M.', '', 'Zawadi Ventures Ltd', 'Njeri', '', 'Mutua', 'Priya S.',
]

/** Builds the full demo database (deterministic). */
export function buildSeed(): DemoDB {
  const rnd = mulberry32(20260911)
  const now = new Date()

  const roles: DemoRole[] = [
    { id: 1, name: 'Admin', description: 'Full access: settings, users, stock, reports, KRA returns, and checkout when fixing problems', permissions: [...ALL_PERMS], system: true },
    { id: 2, name: 'Cashier', description: 'Point of sale: checkout, manual M-Pesa entry, shifts', permissions: ['pos.sell', 'pos.void', 'orders.view', 'orders.notify', 'payments.manual', 'shifts.manage', 'customers.view', 'quotes.view'], system: true },
    { id: 3, name: 'Designer', description: 'Design & production board, catalog visibility', permissions: ['design.view', 'design.manage', 'orders.perform', 'products.view', 'orders.view', 'quotes.view'], system: true },
  ]

  const users: DemoUser[] = [
    { id: 1, username: 'admin', fullName: 'Amina Hassan', password: '0000', pin: '1234', roleId: 1, active: true, mustRotate: false, passwordChangedAt: 0, createdAt: iso(new Date(now.getTime() - 90 * 864e5)) },
    { id: 2, username: 'cashier', fullName: 'Brian Otieno', password: '0000', pin: '2222', roleId: 2, active: true, mustRotate: false, passwordChangedAt: 0, createdAt: iso(new Date(now.getTime() - 60 * 864e5)) },
    { id: 3, username: 'designer', fullName: 'Wanjiru Mwangi', password: '0000', pin: '3333', roleId: 3, active: true, mustRotate: false, passwordChangedAt: 0, createdAt: iso(new Date(now.getTime() - 45 * 864e5)) },
  ]

  const categories: DemoCategory[] = CATEGORIES.map(([name, slug], i) => ({ id: i + 1, name, slug, sortOrder: i }))

  const catBySlug: Record<string, number> = {}
  categories.forEach((c) => (catBySlug[c.slug] = c.id))

  const products: DemoProduct[] = [
    ...PRODUCTS.map((p, i) => ({
      id: i + 1,
      sku: p[0],
      barcode: p[1],
      name: p[2],
      categoryId: catBySlug[p[3]],
      priceCents: p[4],
      costCents: p[5],
      stockQtyMilli: p[6],
      trackStock: p[7],
      isGiftCard: p[0].startsWith('GC-'),
      unit: 'pc' as const,
      active: true,
      updatedAt: iso(new Date(now.getTime() - Math.floor(rnd() * 20) * 864e5)),
    })),
    // The weighed good: sold by the kg, till accepts 0.5-style input.
    {
      id: PRODUCTS.length + 1,
      sku: WEIGHED_PRODUCT.sku, barcode: WEIGHED_PRODUCT.barcode, name: WEIGHED_PRODUCT.name,
      categoryId: catBySlug[WEIGHED_PRODUCT.catSlug],
      priceCents: WEIGHED_PRODUCT.priceCents, costCents: WEIGHED_PRODUCT.costCents,
      stockQtyMilli: WEIGHED_PRODUCT.stockMilli, trackStock: true, isGiftCard: false,
      unit: WEIGHED_PRODUCT.unit, allowFraction: WEIGHED_PRODUCT.allowFraction, trackBatches: WEIGHED_PRODUCT.trackBatches,
      active: true,
      updatedAt: iso(new Date(now.getTime() - Math.floor(rnd() * 20) * 864e5)),
    },
    // The batch-tracked good: two dated lots seeded below.
    {
      id: PRODUCTS.length + 2,
      sku: BATCH_PRODUCT.sku, barcode: BATCH_PRODUCT.barcode, name: BATCH_PRODUCT.name,
      categoryId: catBySlug[BATCH_PRODUCT.catSlug],
      priceCents: BATCH_PRODUCT.priceCents, costCents: BATCH_PRODUCT.costCents,
      // Projection equals the SUM of the lot remainders below (12 + 20).
      stockQtyMilli: 32000, trackStock: true, isGiftCard: false,
      unit: BATCH_PRODUCT.unit, allowFraction: BATCH_PRODUCT.allowFraction, trackBatches: BATCH_PRODUCT.trackBatches,
      active: true,
      updatedAt: iso(new Date(now.getTime() - Math.floor(rnd() * 20) * 864e5)),
    },
  ]

  // v1.8.0 — dated lots for the batch-tracked product: one expired
  // (yesterday-ish, still holding stock) and one expiring soon (+20 days),
  // so the Inventory lots panel and the Reports expiry watchlist are alive
  // on a fresh seed. FEFO order = expired first.
  const dayStr = (back: number) => new Date(now.getTime() - back * 864e5).toISOString().slice(0, 10)
  const yoghurtId = PRODUCTS.length + 2
  const productBatches: DemoProductBatch[] = [
    {
      id: 1, productId: yoghurtId, batchNo: 'B-2409', expiryDate: dayStr(3), // 3 days AGO (expired)
      qtyReceivedMilli: 24000, qtyRemainingMilli: 12000, costCents: BATCH_PRODUCT.costCents,
      supplierId: 1, reference: 'seed lot, expired', status: 'ACTIVE',
      createdAt: iso(new Date(now.getTime() - 40 * 864e5)), updatedAt: iso(new Date(now.getTime() - 40 * 864e5)),
    },
    {
      id: 2, productId: yoghurtId, batchNo: 'A-1120', expiryDate: dayStr(-20), // 20 days ahead (expiring soon)
      qtyReceivedMilli: 30000, qtyRemainingMilli: 20000, costCents: BATCH_PRODUCT.costCents,
      supplierId: 1, reference: 'seed lot, fresh', status: 'ACTIVE',
      createdAt: iso(new Date(now.getTime() - 10 * 864e5)), updatedAt: iso(new Date(now.getTime() - 10 * 864e5)),
    },
  ]

  // ---- Tab customers (a few regulars with credit, one cash-only) ----
  const custSeed: [string, string, number, boolean][] = [
    ['Zawadi Ventures Ltd', '0722123456', 5000000, true],
    ['Faith M.', '0733987654', 200000, true],
    ['Kevin K.', '0711223344', 100000, true],
    ['Brian O.', '', 0, true],
    ['Aisha N.', '0755667788', 300000, false],
  ]
  const customers: DemoCustomer[] = custSeed.map((c, i) => ({
    id: i + 1, name: c[0], phone: c[1], creditLimitCents: c[2],
    loyaltyPoints: 0, balanceCents: 0, active: c[3],
    createdAt: iso(new Date(now.getTime() - (40 - i * 5) * 864e5)),
    updatedAt: iso(new Date(now.getTime() - (40 - i * 5) * 864e5)),
  }))

  // ---- Suppliers (two wholesalers) ----
  const suppliers: DemoSupplier[] = [
    { id: 1, name: 'Nairobi Wholesalers', phone: '0722000000', email: 'orders@nbwholesale.co.ke', address: 'River Road, Nairobi', notes: 'Delivery Tue/Thu', active: true, createdAt: iso(new Date(now.getTime() - 50 * 864e5)), updatedAt: iso(new Date(now.getTime() - 50 * 864e5)) },
    { id: 2, name: 'Kiambu Prints Supply', phone: '0733111222', email: '', address: 'Kiambu Town', notes: '', active: true, createdAt: iso(new Date(now.getTime() - 30 * 864e5)), updatedAt: iso(new Date(now.getTime() - 30 * 864e5)) },
  ]

  // ---- Order history: ~45 days, weekend-heavy for a retail feel ----
  const orders: DemoOrder[] = []
  const TAX = 16
  let orderId = 1
  let itemId = 1
  let payId = 1
  const dailySeq: Record<string, number> = {}
  const sellable = products.filter((p) => p.active)

  const mkOrder = (d: Date, cashierId: number, status: 'PAID' | 'VOIDED' | 'PENDING', method: 'cash' | 'mpesa', extraNote = '') => {
    const day = d.toISOString().slice(0, 10)
    dailySeq[day] = (dailySeq[day] || 0) + 1
    const number = `ORD${day.replace(/-/g, '')}${String(dailySeq[day]).padStart(4, '0')}`
    const nLines = 1 + Math.floor(rnd() * 3)
    const items: DemoOrderItem[] = []
    for (let i = 0; i < nLines; i++) {
      const p = sellable[Math.floor(rnd() * sellable.length)]
      const qtyMilli = (1 + Math.floor(rnd() * 3)) * 1000
      items.push({
        id: itemId++, productId: p.id, name: p.name, sku: p.sku, qtyMilli,
        unitPriceCents: p.priceCents, lineTotalCents: Math.round((p.priceCents * qtyMilli) / 1000),
      })
    }
    const subtotal = items.reduce((s, l) => s + l.lineTotalCents, 0)
    const tax = Math.round((subtotal * TAX) / (100 + TAX))
    const total = subtotal
    const createdAt = iso(new Date(d.getTime() + (8 + Math.floor(rnd() * 9)) * 36e5)) // 08:00–17:00
    const pay: DemoPayment = {
      id: payId++, orderId, method, mode: method === 'cash' ? 'cash' : rnd() < 0.75 ? 'stk' : 'manual',
      amountCents: total, status: status === 'PAID' ? 'COMPLETED' : status === 'VOIDED' ? 'VOIDED' : 'PENDING',
      phone: method === 'mpesa' ? '2547' + String(10000000 + Math.floor(rnd() * 89999999)) : '',
      mpesaReceipt: method === 'mpesa' && status === 'PAID' ? receiptCode(rnd) : '',
      checkoutRequestId: method === 'mpesa' ? 'ws_CO_' + Math.floor(rnd() * 1e12).toString(36) : '',
      resultDesc: '', discrepancy: false,
      createdAt,
      completedAt: status === 'PAID' ? createdAt : '',
    }
    orders.push({
      id: orderId++, number, status, subtotalCents: subtotal, taxCents: tax, totalCents: total,
      cashierId, customerName: CUSTOMERS[Math.floor(rnd() * CUSTOMERS.length)],
      customerId: 0,
      note: extraNote, clientUuid: '', discrepancy: false,
      createdAt, paidAt: status === 'PAID' ? createdAt : '',
      voidedAt: status === 'VOIDED' ? iso(new Date(d.getTime() + 18 * 36e5)) : '',
      voidReason: status === 'VOIDED' ? 'Customer changed mind on design' : '',
      items, payments: [pay],
    })
  }

  for (let back = 45; back >= 0; back--) {
    const d = new Date(now.getTime() - back * 864e5)
    const dow = d.getDay()
    const base = dow === 0 ? 0 : dow === 6 ? 6 : 2 // quiet Sundays, busy Saturdays
    const count = base + Math.floor(rnd() * 4)
    for (let i = 0; i < count; i++) {
      const r = rnd()
      const status = r < 0.94 ? 'PAID' : r < 0.97 ? 'VOIDED' : 'PENDING'
      const method = rnd() < 0.42 ? 'cash' : 'mpesa'
      mkOrder(d, rnd() < 0.8 ? 2 : 1, status as 'PAID' | 'VOIDED' | 'PENDING', method)
    }
  }

  // ---- Shifts: last 5 closed + one open today ----
  const shifts: DemoShift[] = []
  for (let i = 5; i >= 1; i--) {
    const opened = new Date(now.getTime() - i * 864e5)
    const openedAt = new Date(opened.getFullYear(), opened.getMonth(), opened.getDate(), 8, 30)
    const closedAt = new Date(opened.getFullYear(), opened.getMonth(), opened.getDate(), 18, 5)
    const dayStr = openedAt.toISOString().slice(0, 10)
    const dayOrders = orders.filter((o) => o.createdAt.slice(0, 10) === dayStr)
    const cash = dayOrders.filter((o) => o.status === 'PAID' && o.payments[0].method === 'cash').reduce((s, o) => s + o.totalCents, 0)
    const opening = 500000
    const expected = opening + cash
    const variance = Math.round((rnd() - 0.5) * 40000)
    shifts.push({
      id: shifts.length + 1, userId: 2, openingFloatCents: opening,
      expectedCents: expected, countedCents: expected + variance, varianceCents: variance,
      openedAt: iso(openedAt), closedAt: iso(closedAt),
    })
  }
  shifts.push({ id: shifts.length + 1, userId: 2, openingFloatCents: 500000, expectedCents: 0, countedCents: 0, varianceCents: 0, openedAt: iso(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 8, 30)), closedAt: '' })

  // ---- Design board ----
  const designJobs: DemoDesignJob[] = [
    { id: 1, title: 'Zawadi Ventures, staff tees', productName: 'Classic Cotton Tee, White', customerName: 'Zawadi Ventures Ltd', notes: 'Logo front pocket, names on back. 25 pcs.', status: 'in_progress', assigneeId: 3, createdBy: 'admin', createdAt: iso(new Date(now.getTime() - 3 * 864e5)), updatedAt: iso(new Date(now.getTime() - 1 * 864e5)) },
    { id: 2, title: 'Wedding, couple mugs', productName: 'Magic Colour-Changing Mug', customerName: 'Faith M.', notes: 'Photos both sides, pastel theme.', status: 'ready', assigneeId: 3, createdBy: 'cashier', createdAt: iso(new Date(now.getTime() - 2 * 864e5)), updatedAt: iso(new Date(now.getTime() - 864e5)) },
    { id: 3, title: 'Church youth camp wristbands', productName: 'Fabric Wristband', customerName: 'Brian O.', notes: '300 pcs, 3 colourways, collect Sunday.', status: 'queue', assigneeId: 3, createdBy: 'cashier', createdAt: iso(new Date(now.getTime() - 864e5)), updatedAt: iso(new Date(now.getTime() - 864e5)) },
    { id: 4, title: 'Company hoodie re-order', productName: 'Pullover Hoodie, Grey', customerName: 'Zawadi Ventures Ltd', notes: 'Same artwork as last batch.', status: 'delivered', assigneeId: 3, createdBy: 'admin', createdAt: iso(new Date(now.getTime() - 9 * 864e5)), updatedAt: iso(new Date(now.getTime() - 5 * 864e5)) },
    { id: 5, title: 'Sports day caps', productName: 'Embroidered Cap', customerName: 'Mutua', notes: 'School crest embroidery, 40 pcs.', status: 'queue', assigneeId: 3, createdBy: 'cashier', createdAt: iso(new Date(now.getTime() - 12 * 36e5)), updatedAt: iso(new Date(now.getTime() - 12 * 36e5)) },
    { id: 6, title: 'Cafe branding tote bags', productName: 'Canvas Tote Bag', customerName: 'Priya S.', notes: 'Single-colour print, kraft handle.', status: 'in_progress', assigneeId: 3, createdBy: 'admin', createdAt: iso(new Date(now.getTime() - 30 * 36e5)), updatedAt: iso(new Date(now.getTime() - 6 * 36e5)) },
  ]

  // ---- Audit trail ----
  const audit: DemoAudit[] = [
    { id: 1, userId: 1, username: 'admin', action: 'SETTINGS_UPDATED', entity: 'settings', entityId: '', details: 'store_name, receipt_footer', createdAt: iso(new Date(now.getTime() - 2 * 864e5)) },
    { id: 2, userId: 1, username: 'admin', action: 'USER_CREATED', entity: 'user', entityId: '3', details: 'designer', createdAt: iso(new Date(now.getTime() - 45 * 864e5)) },
    { id: 3, userId: 1, username: 'admin', action: 'STOCK_ADJUSTED', entity: 'product', entityId: '1', details: '+20 received from supplier', createdAt: iso(new Date(now.getTime() - 4 * 864e5)) },
    { id: 4, userId: 2, username: 'cashier', action: 'ORDER_VOIDED', entity: 'order', entityId: '12', details: 'Wrong size entered', createdAt: iso(new Date(now.getTime() - 6 * 864e5)) },
    { id: 5, userId: 2, username: 'cashier', action: 'SHIFT_OPENED', entity: 'shift', entityId: '6', details: 'float KES 5,000.00', createdAt: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 8, 30).toISOString().slice(0, 19) },
    { id: 6, userId: 1, username: 'admin', action: 'PRODUCTS_IMPORTED', entity: 'product', entityId: '', details: 'created 0, updated 3', createdAt: iso(new Date(now.getTime() - 8 * 864e5)) },
  ]

  return {
    v: 4, users, roles, categories, products, orders, customers, ledger: [],
    suppliers, purchaseOrders: [], stockTakes: [],
    shifts, designJobs, audit,
    settings: { ...DEMO_SETTINGS },
    seq: { user: users.length + 1, role: roles.length + 1, cat: categories.length + 1, product: products.length + 1, order: orderId, item: itemId, pay: payId, shift: shifts.length + 1, job: designJobs.length + 1, audit: audit.length + 1, customer: customers.length + 1, ledger: 1, supplier: suppliers.length + 1, po: 1, poItem: 1, take: 1, takeItem: 1 },
    dailyOrderSeq: dailySeq,
    productBatches,
  }
}

/** Random-looking 10-char M-Pesa receipt code (same charset as Daraja). */
export function receiptCode(rnd: () => number = Math.random): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  let out = ''
  for (let i = 0; i < 10; i++) out += chars[Math.floor(rnd() * chars.length)]
  return out
}
