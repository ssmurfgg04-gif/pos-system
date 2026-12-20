import { test, expect, Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { OUT, CREDS, signIn, shot, finding, watch, step, loginToken, api } from './helpers'

const dump = (name: string, data: unknown) => fs.writeFileSync(path.join(OUT, `api-${name}.json`), JSON.stringify(data, null, 2))

async function adminToken() { return (await loginToken(CREDS.admin.username, CREDS.admin.password)).token }

async function product(token: string, sku: string) {
  const r = await api(token, 'GET', '/api/v1/products')
  const list = Array.isArray(r.body) ? r.body : r.body?.products || r.body?.items || []
  return list.find((p: any) => p.sku === sku)
}
async function latestOrder(token: string) {
  const r = await api(token, 'GET', '/api/v1/orders?limit=5')
  const list = Array.isArray(r.body) ? r.body : r.body?.orders || r.body?.items || []
  return list[0]
}

async function freshSell(page: Page) {
  await page.goto('/')
  await page.waitForLoadState('networkidle').catch(() => undefined)
  // Clear any leftover cart.
  const clear = page.getByTitle('Clear cart')
  if (await clear.isVisible().catch(() => false) && await clear.isEnabled().catch(() => false)) {
    await clear.click().catch(() => undefined)
    const ok = page.getByRole('button', { name: /^(clear|yes|ok|confirm)/i }).last()
    if (await ok.isVisible({ timeout: 800 }).catch(() => false)) await ok.click().catch(() => undefined)
  }
}
const BARCODES: Record<string, string> = {
  'Classic Cotton Tee, Black': '4001234500011', 'Classic Cotton Tee, White': '4001234500028',
  'Premium Heavyweight Tee': '4001234500035', 'Oversized Streetwear Tee': '4001234500042',
  'Ceramic Mug, 11oz': '4001234500059', 'Enamel Camping Mug': '4001234500066',
  'Insulated Travel Tumbler': '4001234500073', 'Silicone Wristband': '4001234500080',
  'Fabric Wristband': '4001234500097', 'Canvas Tote Bag': '4001234500103', 'Embroidered Cap': '4001234500110',
}
// Add by scanning (what a real till does); falls back to tapping the tile.
async function add(page: Page, name: string) {
  const s = page.getByPlaceholder(/Scan barcode/)
  const code = BARCODES[name]
  if (code && await s.isVisible().catch(() => false)) {
    await s.fill(code); await s.press('Enter'); await page.waitForTimeout(250)
    return
  }
  await page.getByRole('button', { name: new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first().click()
}
async function openPay(page: Page) {
  await page.getByRole('button', { name: /^Charge/ }).first().click()
  await page.waitForTimeout(400)
}

test.describe('till flows (admin)', () => {
  let tok = ''
  test.beforeAll(async () => { tok = await adminToken() })

  test('shift open', async ({ page }) => {
    const w = watch(page, 'shift-open'); await signIn(page, 'admin')
    await step(page, 'shift', 'open shift with float 2,000', async () => {
      await page.goto('/shifts'); await page.waitForLoadState('networkidle')
      await shot(page, 'flow-shift-before-open')
      const open = page.getByRole('button', { name: /open shift/i }).first()
      if (!(await open.isVisible().catch(() => false))) { finding('rough', 'shift', 'No "Open shift" button visible (already open or hidden)'); return }
      await open.click()
      await page.waitForTimeout(400)
      await shot(page, 'flow-shift-open-modal')
      const inp = page.getByRole('dialog').locator('input').first()
      await inp.fill('2000')
      await page.getByRole('dialog').getByRole('button').last().click()
      await page.waitForTimeout(800)
      await shot(page, 'flow-shift-opened')
    })
    const cur = await api(tok, 'GET', '/api/v1/shifts/current'); dump('shift-current-after-open', cur)
    if (!cur.ok || !cur.body) finding('bug', 'shift', `shift not open after UI: ${cur.status}`)
    w.flush()
  })

  test('cash sale with change', async ({ page }) => {
    const w = watch(page, 'cash-sale'); await signIn(page, 'admin')
    const before = await product(tok, 'TS-001')
    await freshSell(page)
    await shot(page, 'flow-sell-empty')
    await step(page, 'cash', 'add 2 tees + mug', async () => {
      await add(page, 'Classic Cotton Tee, Black'); await add(page, 'Classic Cotton Tee, Black'); await add(page, 'Ceramic Mug, 11oz')
      await shot(page, 'flow-cash-cart')
    })
    await step(page, 'cash', 'charge → cash → received 2000 → take cash', async () => {
      await openPay(page)
      await page.locator('button[aria-pressed]').filter({ hasText: 'Cash' }).first().click()
      await shot(page, 'flow-cash-pay-panel')
      const field = page.getByLabel('Cash received')
      await field.fill('2000')
      await shot(page, 'flow-cash-received')
      await page.getByRole('button', { name: /^Take cash/ }).click()
      await expect(page.getByText(/^Receipt ORD/).first()).toBeVisible({ timeout: 15000 })
      await shot(page, 'flow-cash-complete')
      if (!(await page.getByText(/^Change\b/).first().isVisible().catch(() => false))) finding('gap', 'cash', 'after a cash sale the change due (KES 450) is not on screen; the receipt shows no amount tendered or change')
    })
    const o = await latestOrder(tok); dump('cash-order', o)
    const after = await product(tok, 'TS-001')
    if (before && after && before.stockQtyMilli - after.stockQtyMilli !== 2000) finding('bug', 'cash', `stock TS-001 moved ${before.stockQtyMilli}→${after.stockQtyMilli}, expected -2000 milli`)
    w.flush()
  })

  test('barcode scan + keyboard shortcuts (F2, F12)', async ({ page }) => {
    const w = watch(page, 'scan'); await signIn(page, 'admin')
    await freshSell(page)
    await step(page, 'scan', 'type barcode + Enter adds Canvas Tote', async () => {
      const s = page.getByPlaceholder(/Scan barcode/)
      await s.fill('4001234500103'); await s.press('Enter')
      await page.waitForTimeout(500)
      await expect(page.getByText(/Canvas Tote Bag/).first()).toBeVisible()
      await shot(page, 'flow-scan-added')
      const cartHas = await page.locator('text=Canvas Tote Bag').count()
      if (cartHas < 2) finding('gap', 'scan', 'After scanning, tote appears only once on screen (cart line may not show, or search filter replaced grid)')
    })
    await step(page, 'scan', 'unknown barcode gives clear feedback', async () => {
      const s = page.getByPlaceholder(/Scan barcode/)
      await s.fill('9999999999999'); await s.press('Enter')
      await page.waitForTimeout(600)
      await shot(page, 'flow-scan-unknown')
    })
    await step(page, 'scan', 'F12 opens payment', async () => {
      await page.keyboard.press('Escape')
      await page.locator('body').click({ position: { x: 5, y: 300 } }).catch(() => undefined)
      await page.keyboard.press('F12')
      await page.waitForTimeout(500)
      await shot(page, 'flow-f12')
      const vis = await page.getByRole('button', { name: /^Take cash|^Send M-Pesa|^Confirm M-Pesa/ }).first().isVisible().catch(() => false)
      if (!vis) finding('bug', 'scan', 'F12 did not open the payment step')
    })
    w.flush()
  })

  test('M-Pesa STK (mock) sale', async ({ page }) => {
    const w = watch(page, 'mpesa'); await signIn(page, 'admin')
    await freshSell(page)
    await step(page, 'mpesa', 'STK prompt completes', async () => {
      await add(page, 'Embroidered Cap')
      await openPay(page)
      await page.locator('button[aria-pressed]').filter({ hasText: 'M-Pesa' }).first().click()
      await page.getByPlaceholder('07XX XXX XXX').first().fill('0712345678')
      await shot(page, 'flow-mpesa-phone')
      await page.getByRole('button', { name: /^Send M-Pesa request|^Confirm M-Pesa/ }).click()
      await page.waitForTimeout(1500)
      await shot(page, 'flow-mpesa-waiting')
      await expect(page.getByText('Sale complete', { exact: true })).toBeVisible({ timeout: 45000 })
      await shot(page, 'flow-mpesa-complete')
    })
    const mo = await latestOrder(tok); dump('mpesa-order', mo)
    const audit = await api(tok, 'GET', '/api/v1/audit?limit=200'); dump('audit', audit)
    const rows = Array.isArray(audit.body) ? audit.body : audit.body?.entries || audit.body?.items || []
    const pushes = rows.filter((a: any) => /STK_INITIATED/.test(JSON.stringify(a)) && JSON.stringify(a).includes(mo?.number || '#'))
    finding(pushes.length > 1 ? 'bug' : 'pass', 'mpesa', `${mo?.number}: ${pushes.length} STK pushes recorded for one sale; payments: ${(mo?.payments || []).map((p: any) => `${p.mode}/${p.status}/${p.resultDesc}`).join(' ; ')}`)
    w.flush()
  })

  test('M-Pesa typed receipt code (manual fallback)', async ({ page }) => {
    const w = watch(page, 'mpesa-manual'); await signIn(page, 'admin')
    // Switch the till to manual so the cashier types the code.
    const s = await api(tok, 'PUT', '/api/v1/settings', { values: { payment_mode: 'manual' } })
    if (!s.ok) finding('rough', 'mpesa-manual', `could not set payment_mode=manual: ${s.status}`)
    await freshSell(page)
    await step(page, 'mpesa-manual', 'type code and confirm', async () => {
      await add(page, 'Silicone Wristband')
      await openPay(page)
      await page.locator('button[aria-pressed]').filter({ hasText: 'M-Pesa' }).first().click()
      await shot(page, 'flow-mpesa-manual-panel')
      const code = page.getByPlaceholder(/NLJ7RT61SV|SJK1ABC2DE/).first()
      if (await code.isVisible().catch(() => false)) await code.fill('SLK4AB12CD')
      await page.getByRole('button', { name: /^Confirm M-Pesa|^Send M-Pesa/ }).click()
      await page.waitForTimeout(1500)
      await shot(page, 'flow-mpesa-manual-after')
      const code2 = page.getByPlaceholder(/NLJ7RT61SV/).first()
      if (await code2.isVisible().catch(() => false)) {
        await code2.fill('SLK4AB12CD')
        await page.getByRole('button', { name: /confirm|save|use code/i }).last().click()
        await page.waitForTimeout(1500)
      }
      await expect(page.getByText('Sale complete', { exact: true })).toBeVisible({ timeout: 15000 })
      await shot(page, 'flow-mpesa-manual-complete')
    })
    dump('mpesa-manual-order', await latestOrder(tok))
    await api(tok, 'PUT', '/api/v1/settings', { values: { payment_mode: 'auto' } })
    w.flush()
  })

  test('split tender cash + M-Pesa', async ({ page }) => {
    const w = watch(page, 'split'); await signIn(page, 'admin')
    await freshSell(page)
    await step(page, 'split', 'two-way payment', async () => {
      await add(page, 'Premium Heavyweight Tee')
      await openPay(page)
      await page.getByLabel(/Two ways/).check()
      await page.waitForTimeout(300)
      await shot(page, 'flow-split-editor')
      const amts = page.locator('input[placeholder="0.00"]')
      const n = await amts.count()
      if (n >= 2) { await amts.nth(0).fill('500'); await amts.nth(1).fill('350') }
      const sel = page.locator('select')
      if (await sel.count() >= 2) await sel.nth(1).selectOption({ label: 'M-Pesa' }).catch(() => undefined)
      const ph = page.getByLabel('M-Pesa phone for this leg')
      if (await ph.isVisible().catch(() => false)) await ph.fill('0712345678')
      await shot(page, 'flow-split-filled')
      await page.getByRole('button', { name: /^Charge .*payment/ }).click()
      await page.waitForTimeout(2000)
      await shot(page, 'flow-split-after')
      await expect(page.getByText('Sale complete', { exact: true })).toBeVisible({ timeout: 45000 })
    })
    dump('split-order', await latestOrder(tok))
    w.flush()
  })

  test('pay later on a customer tab', async ({ page }) => {
    const w = watch(page, 'tab'); await signIn(page, 'admin')
    const c = await api(tok, 'POST', '/api/v1/customers', { name: 'Wanjiku Kamau', phone: '0722000111', creditLimitCents: 500000 })
    dump('customer-create', c)
    if (!c.ok) finding('rough', 'tab', `create customer via API failed ${c.status}: ${JSON.stringify(c.body).slice(0, 200)}`)
    await freshSell(page)
    await step(page, 'tab', 'sell on tab', async () => {
      await add(page, 'Canvas Tote Bag')
      await openPay(page)
      await page.getByRole('button', { name: /Pay later/ }).first().click()
      await page.getByPlaceholder('Type a name or phone…').fill('Wanjiku')
      await page.waitForTimeout(800)
      await shot(page, 'flow-tab-search')
      await page.getByRole('button', { name: /Wanjiku Kamau/ }).first().click()
      await shot(page, 'flow-tab-picked')
      await page.getByRole('button', { name: /^Pay later ·/ }).click()
      await expect(page.getByText(/Sale complete|on tab|owes/i).first()).toBeVisible({ timeout: 15000 })
      await shot(page, 'flow-tab-done')
    })
    dump('tab-order', await latestOrder(tok))
    w.flush()
  })

  test('weighed item (maize flour per kg)', async ({ page }) => {
    const w = watch(page, 'weighed'); await signIn(page, 'admin')
    await freshSell(page)
    await step(page, 'weighed', 'type 0.75 kg', async () => {
      const q = page.getByLabel(/Maize Flour, 1kg \(scoop\) quantity/)
      await q.fill('0.75'); await q.press('Enter')
      await page.waitForTimeout(500)
      await shot(page, 'flow-weighed-cart')
      await openPay(page)
      await page.locator('button[aria-pressed]').filter({ hasText: 'Cash' }).first().click()
      const quick = page.getByRole('button', { name: /^Exact|^KSh|^Ksh/ }).first()
      if (await quick.isVisible().catch(() => false)) await quick.click(); else await page.getByLabel('Cash received').fill('200')
      await page.getByRole('button', { name: /^Take cash/ }).click()
      await expect(page.getByText(/^Receipt ORD/).first()).toBeVisible({ timeout: 15000 })
    })
    dump('weighed-order', await latestOrder(tok))
    w.flush()
  })

  test('park and resume a sale', async ({ page }) => {
    const w = watch(page, 'park'); await signIn(page, 'admin')
    await freshSell(page)
    await step(page, 'park', 'park + resume', async () => {
      await add(page, 'Enamel Camping Mug')
      await page.getByRole('button', { name: 'Park for later' }).click()
      await page.getByLabel('Reference name').fill('Otieno, mug')
      await shot(page, 'flow-park-modal')
      await page.getByRole('dialog').getByRole('button', { name: /park/i }).last().click()
      await page.waitForTimeout(600)
      await page.getByTitle('Parked sales').click()
      await page.waitForTimeout(500)
      await shot(page, 'flow-park-drawer')
      await page.getByText('Otieno, mug').first().click()
      await page.getByRole('button', { name: /resume|open|restore/i }).first().click().catch(() => undefined)
      await page.waitForTimeout(500)
      await shot(page, 'flow-park-resumed')
      await expect(page.getByText('Enamel Camping Mug').first()).toBeVisible()
    })
    w.flush()
  })

  test('lay-by: open, pay, complete', async ({ page }) => {
    const w = watch(page, 'layby'); await signIn(page, 'admin')
    const c = await api(tok, 'POST', '/api/v1/customers', { name: 'Achieng Odhiambo', phone: '0733111222' })
    if (!c.ok) finding('rough', 'layby', `create customer via API failed ${c.status}`)
    await freshSell(page)
    await step(page, 'layby', 'open lay-by from till with 20% deposit', async () => {
      await add(page, 'Insulated Travel Tumbler')
      await page.locator('aside').getByRole('button', { name: 'Lay-by', exact: true }).click()
      const d = page.getByRole('dialog')
      await d.locator('input').first().fill('Achieng')
      await page.waitForTimeout(800)
      await d.getByText('Achieng Odhiambo').first().click()
      await shot(page, 'flow-layby-picked')
      await d.getByRole('button', { name: /^Take .*deposit/ }).click()
      await page.waitForTimeout(1200)
      await shot(page, 'flow-layby-after')
    })
    const l = await api(tok, 'GET', '/api/v1/laybys'); dump('laybys', l)
    if (!(l.body || []).length) finding('bug', 'layby', 'no lay-by exists after the till flow')
    await step(page, 'layby', 'pay the balance on the Lay-by page and finish', async () => {
      await page.goto('/laybys'); await page.waitForLoadState('networkidle')
      await shot(page, 'flow-layby-list')
      await page.getByText(/Achieng/).first().click()
      await page.waitForTimeout(500)
      await shot(page, 'flow-layby-detail')
      const d = page.getByRole('dialog')
      const amt = d.locator('input').first()
      await amt.fill('960')
      await d.getByRole('button', { name: /^Take / }).click()
      await page.waitForTimeout(1500)
      await shot(page, 'flow-layby-paid')
      const fin = d.getByRole('button', { name: 'Finish the sale' })
      if (await fin.isVisible().catch(() => false)) { await fin.click(); await page.waitForTimeout(1500) }
      await shot(page, 'flow-layby-finished')
    })
    const l2 = await api(tok, 'GET', '/api/v1/laybys'); dump('laybys-after', l2)
    const lb = (l2.body || [])[0]
    if (lb && lb.status !== 'COMPLETED') finding('bug', 'layby', `lay-by status after paying in full: ${lb.status} (balance ${lb.balanceCents})`)
    w.flush()
  })

  test('settle a tab from the customer screen', async ({ page }) => {
    const w = watch(page, 'settle'); await signIn(page, 'admin')
    await step(page, 'settle', 'customer page shows balance and takes cash', async () => {
      await page.goto('/customers'); await page.waitForLoadState('networkidle')
      await shot(page, 'flow-customers-list')
      const row = page.getByRole('row', { name: /Wanjiku Kamau/ }).first()
      await shot(page, 'flow-customer-detail')
      // One primary action per row: "Take payment" when they owe.
      await row.getByRole('button', { name: 'Take payment' }).click()
      await page.waitForTimeout(600)
      await shot(page, 'flow-customer-settle')
      const d = page.getByRole('dialog')
      await d.getByRole('tab', { name: /Cash/ }).click()
      await d.getByRole('button', { name: 'Full amount' }).click()
      await shot(page, 'flow-customer-settle-filled')
      await d.getByRole('button', { name: 'Record cash payment' }).click()
      await page.waitForTimeout(1000)
      await shot(page, 'flow-customer-settle-after')
    })
    w.flush()
  })

  test('return and void from Orders', async ({ page }) => {
    const w = watch(page, 'orders'); await signIn(page, 'admin')
    await step(page, 'return', 'return one tee from the cash sale', async () => {
      await page.goto('/orders'); await page.waitForLoadState('networkidle')
      await shot(page, 'flow-orders-list')
      const ret = page.getByRole('button', { name: /^Return/ }).first()
      await ret.click()
      await page.waitForTimeout(500)
      await shot(page, 'flow-return-modal')
      const d = page.getByRole('dialog')
      const qty = d.locator('input[type=number], input[inputmode=numeric], input[inputmode=decimal]').first()
      if (await qty.isVisible().catch(() => false)) await qty.fill('1')
      const method = d.locator('select').first()
      const def = await method.inputValue().catch(() => '')
      const opts = await method.locator('option').allInnerTexts().catch(() => [])
      finding('rough', 'return', `refund method default on a cash sale: "${def}" (options: ${opts.join(' | ')})`)
      const cashOpt = opts.find((o) => /cash/i.test(o))
      if (cashOpt) await method.selectOption({ label: cashOpt })
      const reasonIn = d.getByPlaceholder(/wrong size/)
      if (await reasonIn.isVisible().catch(() => false)) await reasonIn.fill('Wrong size')
      await shot(page, 'flow-return-filled')
      await d.getByRole('button').last().click()
      await page.waitForTimeout(1200)
      await shot(page, 'flow-return-after')
    })
    dump('returns', await api(tok, 'GET', '/api/v1/returns'))
    await step(page, 'void', 'void the latest unrelated order', async () => {
      await page.goto('/orders'); await page.waitForLoadState('networkidle')
      // A sale with a return can't be voided: its Void button is off. Open
      // orders from the top until one can be voided.
      const views = page.getByRole('button', { name: 'View' })
      const n = Math.min(await views.count(), 8)
      let found = false
      for (let i = 0; i < n && !found; i++) {
        await views.nth(i).click()
        await page.waitForLoadState('networkidle').catch(() => undefined)
        await page.waitForTimeout(400)
        const v = page.getByRole('button', { name: 'Void order' })
        if (await v.isVisible().catch(() => false) && await v.isEnabled().catch(() => false)) {
          found = true
        } else {
          if (i === 0) await shot(page, 'flow-order-detail-void-off')
          await page.keyboard.press('Escape')
          await page.waitForTimeout(300)
        }
      }
      if (!found) { finding('rough', 'void', 'no voidable order among the newest 8'); return }
      await shot(page, 'flow-order-detail')
      await page.getByRole('button', { name: 'Void order' }).click()
      await page.waitForTimeout(400)
      await shot(page, 'flow-void-modal')
      const d = page.getByRole('dialog')
      const sel = d.locator('select').first()
      if (await sel.isVisible().catch(() => false)) await sel.selectOption({ index: 1 }).catch(() => undefined)
      const ta = d.locator('textarea, input').first()
      if (await ta.isVisible().catch(() => false)) await ta.fill('Customer changed mind').catch(() => undefined)
      await d.getByRole('button', { name: /Void & restore stock/ }).click()
      await page.waitForTimeout(1200)
      await shot(page, 'flow-void-after')
    })
    w.flush()
  })

  test('offline cash sale then sync', async ({ page, context }) => {
    const w = watch(page, 'offline'); await signIn(page, 'admin')
    await freshSell(page)
    const before = await api(tok, 'GET', '/api/v1/orders?limit=200')
    const nBefore = (Array.isArray(before.body) ? before.body : before.body?.orders || []).length
    await step(page, 'offline', 'sell while offline', async () => {
      await context.setOffline(true)
      await page.waitForTimeout(6000)
      await shot(page, 'flow-offline-banner')
      await add(page, 'Fabric Wristband')
      await openPay(page)
      await page.locator('button[aria-pressed]').filter({ hasText: 'Cash' }).first().click()
      await page.getByLabel('Cash received').fill('500')
      await shot(page, 'flow-offline-pay')
      await page.getByRole('button', { name: /^Take cash/ }).click()
      await page.waitForTimeout(1500)
      await shot(page, 'flow-offline-saved')
    })
    await step(page, 'offline', 'back online, queue drains', async () => {
      await context.setOffline(false)
      await page.waitForTimeout(12000)
      await shot(page, 'flow-offline-synced')
    })
    const after = await api(tok, 'GET', '/api/v1/orders?limit=200')
    const nAfter = (Array.isArray(after.body) ? after.body : after.body?.orders || []).length
    if (nAfter <= nBefore) finding('bug', 'offline', `offline sale did not reach the server within 12s of reconnect (orders ${nBefore} → ${nAfter})`)
    w.flush()
  })

  test('stock: adjust + purchase order receive', async ({ page }) => {
    const w = watch(page, 'stock'); await signIn(page, 'admin')
    await step(page, 'stock', 'inventory page + product edit', async () => {
      await page.goto('/inventory'); await page.waitForLoadState('networkidle')
      await page.getByText('Oversized Streetwear Tee').first().click()
      await page.waitForTimeout(600)
      await shot(page, 'flow-inventory-product')
    })
    await step(page, 'stock', 'suppliers page: new supplier + PO', async () => {
      await page.goto('/suppliers'); await page.waitForLoadState('networkidle')
      await shot(page, 'flow-suppliers')
      const add = page.getByRole('button', { name: /new supplier|add supplier/i }).first()
      if (await add.isVisible().catch(() => false)) { await add.click(); await page.waitForTimeout(400); await shot(page, 'flow-supplier-modal'); await page.keyboard.press('Escape') }
      const po = page.getByRole('button', { name: /purchase order|new order|new PO/i }).first()
      if (await po.isVisible().catch(() => false)) { await po.click(); await page.waitForTimeout(400); await shot(page, 'flow-po-modal'); await page.keyboard.press('Escape') }
    })
    w.flush()
  })

  test('close shift with counted cash-up', async ({ page }) => {
    const w = watch(page, 'cashup'); await signIn(page, 'admin')
    await step(page, 'cashup', 'close day', async () => {
      await page.goto('/shifts'); await page.waitForLoadState('networkidle')
      await shot(page, 'flow-shift-open-state')
      await page.getByRole('button', { name: /close/i }).first().click()
      await page.waitForTimeout(600)
      await shot(page, 'flow-cashup-modal')
      await shot(page, 'flow-cashup-modal-full', true)
      const d = page.getByRole('dialog')
      const inputs = d.locator('input')
      const n = await inputs.count()
      finding('pass', 'cashup', `cash-up modal has ${n} inputs`)
      if (n > 0) await inputs.first().fill('2')
      await shot(page, 'flow-cashup-typed')
      await d.getByRole('button').last().click()
      await page.waitForTimeout(1200)
      await shot(page, 'flow-cashup-after')
    })
    dump('shifts', await api(tok, 'GET', '/api/v1/shifts'))
    dump('shift-report', await api(tok, 'GET', '/api/v1/shifts/report'))
    w.flush()
  })
})

test('cashier role: what they see and cannot do', async ({ page }) => {
  const w = watch(page, 'cashier')
  const t = await signIn(page, 'cashier')
  await page.goto('/'); await page.waitForLoadState('networkidle')
  await shot(page, 'flow-cashier-sell')
  const nav = await page.locator('nav[aria-label=Main] button').allInnerTexts()
  finding('pass', 'cashier', `cashier nav: ${nav.join(', ')}`)
  for (const [m, u, b] of [
    ['GET', '/api/v1/settings', undefined], ['PUT', '/api/v1/settings', { values: { store_name: 'x' } }],
    ['GET', '/api/v1/reports/daily', undefined], ['POST', '/api/v1/products', { name: 'hack', priceCents: 1 }],
    ['GET', '/api/v1/users', undefined],
  ] as const) {
    const r = await api(t, m, u, b)
    if (r.ok) finding('bug', 'cashier', `cashier can ${m} ${u} (${r.status})`)
  }
  await page.goto('/settings'); await shot(page, 'flow-cashier-settings-denied')
  // Discount cap: try a big discount as cashier.
  await page.goto('/'); await page.waitForLoadState('networkidle')
  await step(page, 'cashier', 'big discount is blocked or needs approval', async () => {
    await add(page, 'Classic Cotton Tee, White')
    await openPay(page)
    const more = page.getByRole('button', { name: /More \(name, email, discount\)/ })
    if (await more.isVisible().catch(() => false)) await more.click()
    await shot(page, 'flow-cashier-more')
    const amt = page.getByLabel('Discount amount')
    if (!(await amt.isVisible().catch(() => false))) { finding('pass', 'cashier', 'cashier sees no discount field'); return }
    await amt.fill('400')
    await page.getByRole('button', { name: /^Take cash|^Send M-Pesa/ }).first().click().catch(() => undefined)
    await page.waitForTimeout(800)
    await shot(page, 'flow-cashier-discount')
  })
  w.flush()
})
