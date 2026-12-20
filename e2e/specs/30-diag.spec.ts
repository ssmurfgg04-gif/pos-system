// Diagnosis run only (diag/** branches): receipts in every form, every
// setting toggled end to end, and the screens a new cashier and an owner
// meet. Writes to out/diag/. Never gates anything: it records what it saw.
import { test, Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { OUT, CREDS, signIn, loginToken, api, BASE } from './helpers'

test.skip(!process.env.DIAG, 'diagnosis run only')
test.setTimeout(600_000)

const D = path.join(OUT, 'diag')
const RD = path.join(D, 'receipts')
const SD = path.join(D, 'settings')
const WD = path.join(D, 'walk')
for (const d of [D, RD, SD, WD]) fs.mkdirSync(d, { recursive: true })
const note = (area: string, what: string, extra: Record<string, unknown> = {}) =>
  fs.appendFileSync(path.join(D, 'notes.jsonl'), JSON.stringify({ area, what, ...extra }) + '\n')
const save = (file: string, data: unknown) => fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 2))
const sql = (q: string) => {
  try { return execSync(`sqlite3 -json "${process.env.DIAG_DB}" ${JSON.stringify(q)}`, { encoding: 'utf8' }) }
  catch (e: any) { note('sql', `failed: ${q}`, { err: String(e?.stderr || e).slice(0, 300) }); return '' }
}
const list = (b: any, k = 'orders') => (Array.isArray(b) ? b : b?.[k] || b?.items || [])
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function shotEl(page: Page, sel: string, file: string) {
  const el = page.locator(sel).first()
  if (await el.isVisible().catch(() => false)) { await el.screenshot({ path: file }); return true }
  await page.screenshot({ path: file.replace(/\.png$/, '-page.png') }).catch(() => undefined)
  return false
}
async function setS(tok: string, values: Record<string, string>) {
  const r = await api(tok, 'PUT', '/api/v1/settings', { values })
  if (!r.ok) note('settings', `save refused ${JSON.stringify(values)}`, { status: r.status, body: r.body })
  return r
}
async function product(tok: string, sku: string) {
  return list((await api(tok, 'GET', '/api/v1/products')).body, 'products').find((p: any) => p.sku === sku)
}
async function mkProduct(tok: string, p: Record<string, unknown>) {
  const ex = await product(tok, String(p.sku))
  if (ex) return ex
  const r = await api(tok, 'POST', '/api/v1/products', { trackStock: true, active: true, stockQtyMilli: 100000, ...p })
  if (!r.ok) note('setup', `product ${p.sku} refused`, { status: r.status, body: r.body })
  return r.body
}
async function checkout(tok: string, body: Record<string, unknown>, label: string) {
  const r = await api(tok, 'POST', '/api/v1/orders/checkout', body)
  note('checkout', label, { status: r.status, number: r.body?.number, total: r.body?.totalCents, err: r.ok ? undefined : r.body })
  return r
}

test('diag: receipts in every form', async ({ page }) => {
  const tok = (await loginToken(CREDS.admin.username, CREDS.admin.password)).token
  // Extra sales the flows don't make: discount, buyer PIN, mixed VAT with a
  // long name, a kilo item, an M-Pesa typed code, a voided sale.
  const tee = await product(tok, 'TS-001')
  const mug = list((await api(tok, 'GET', '/api/v1/products')).body, 'products').find((p: any) => /Mug/.test(p.name))
  const milk = await mkProduct(tok, { name: 'Brookside Whole Milk Long Life 500ml Packet (Tetra Pak)', sku: 'DIAG-MILK', priceCents: 6500, etimsTaxType: 'A' })
  const oil = await mkProduct(tok, { name: 'Cooking oil 1L', sku: 'DIAG-OIL', priceCents: 39000, etimsTaxType: 'E' })
  const sugar = await mkProduct(tok, { name: 'Sugar loose', sku: 'DIAG-SUGAR', priceCents: 16000, unit: 'kg', allowFraction: true })
  const made: Record<string, string> = {}
  const c1 = await checkout(tok, { items: [{ productId: tee?.id, qtyMilli: 3000 }], paymentMethod: 'cash', discountCents: 15000, discountLabel: 'regular customer', cashTenderedCents: 200000 }, 'discount')
  made.discount = c1.body?.number
  const c2 = await checkout(tok, { items: [{ productId: mug?.id, qtyMilli: 1000 }], paymentMethod: 'cash', buyerPin: 'A012345678Z', customerName: 'Kamau Hardware Ltd', cashTenderedCents: 100000 }, 'buyer-pin')
  made.buyerpin = c2.body?.number
  const c3 = await checkout(tok, { items: [{ productId: milk?.id, qtyMilli: 2000 }, { productId: oil?.id, qtyMilli: 1000 }, { productId: tee?.id, qtyMilli: 1000 }, { productId: sugar?.id, qtyMilli: 1500 }], paymentMethod: 'cash', cashTenderedCents: 500000 }, 'mixed-vat')
  made.mixedvat = c3.body?.number
  const c4 = await checkout(tok, { items: [{ productId: tee?.id, qtyMilli: 1000 }], paymentMethod: 'mpesa', paymentMode: 'manual', mpesaReceipt: 'TLK9XY12AB', customerPhone: '0712345678' }, 'mpesa-code')
  made.mpesacode = c4.body?.number
  const c5 = await checkout(tok, { items: [{ productId: mug?.id, qtyMilli: 2000 }], paymentMethod: 'cash' }, 'to-void')
  if (c5.body?.id) {
    const v = await api(tok, 'POST', `/api/v1/orders/${c5.body.id}/void`, { reason: 'Customer changed mind' })
    note('checkout', 'void', { status: v.status, body: v.ok ? undefined : v.body })
    made.voided = c5.body?.number
  }
  // eTIMS: KRA signature planted on the mixed-VAT sale (no KRA sandbox here).
  if (c3.body?.id) {
    sql(`INSERT OR REPLACE INTO etims_receipts (kind, ref_id, status, invc_no, cur_rcpt_no, tot_rcpt_no, intrl_data, rcpt_sign, sdc_date_time, sdc_id, mrc_no, qr) VALUES ('S', ${c3.body.id}, 'signed', 118, 118, 4521, 'ZK3V4XKBVFEHMOXYQTJQ6J2YGE', 'H7B2HG3DUQ2ZR6JM', '20261220143005', 'KRACU0300001234', 'KRAMW017202207051234', 'https://etims-sbx.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data=P051234567X00KRACU0300001234ZK3V4XKBVFEHMOXYQTJQ6J2YGE')`)
    made.etims = c3.body?.number
  }
  save(path.join(D, 'made-orders.json'), made)
  await wait(4000)

  const orders = list((await api(tok, 'GET', '/api/v1/orders?limit=200')).body)
  const returns = list((await api(tok, 'GET', '/api/v1/returns')).body, 'returns')
  save(path.join(D, 'orders.json'), orders)
  save(path.join(D, 'returns.json'), returns)
  const returnedIds = new Set(returns.map((r: any) => r.orderId))
  // Pick one of each kind.
  const kinds: Record<string, any> = {}
  for (const o of orders) {
    const m = (o.payments || []).map((p: any) => p.method)
    const k = o.status === 'VOIDED' ? 'voided'
      : returnedIds.has(o.id) ? 'returned'
      : (o.payments || []).length > 1 ? 'split'
      : m.includes('layby') ? 'layby'
      : m.includes('account') ? 'tab'
      : m.includes('credit') ? 'storecredit'
      : m.includes('mpesa') ? 'mpesa'
      : 'cash'
    if (!kinds[k]) kinds[k] = o
  }
  for (const [k, num] of Object.entries(made)) { const o = orders.find((x: any) => x.number === num); if (o) kinds[k] = o }
  save(path.join(D, 'kinds.json'), Object.fromEntries(Object.entries(kinds).map(([k, o]) => [k, o.number])))

  await signIn(page, 'admin')
  for (const [k, o] of Object.entries(kinds)) {
    // 1) server HTML receipt
    const h = await (await (await import('@playwright/test')).request.newContext({ baseURL: BASE, extraHTTPHeaders: { Authorization: `Bearer ${tok}` } })).get(`/api/v1/orders/${o.id}/receipt`)
    const html = await h.text()
    save(path.join(RD, `${k}-server.html`), html)
    // 2) WhatsApp image
    const img = await (await (await import('@playwright/test')).request.newContext({ baseURL: BASE, extraHTTPHeaders: { Authorization: `Bearer ${tok}` } })).get(`/api/v1/orders/${o.id}/receipt-image`)
    if (img.ok()) fs.writeFileSync(path.join(RD, `${k}-whatsapp.png`), await img.body())
    else note('receipt', `${k}: image ${img.status()}`)
    // 3) on-screen receipt + browser print
    try {
      await page.goto('/orders'); await page.waitForLoadState('networkidle')
      await page.getByLabel('Search orders').fill(o.number)
      await page.getByLabel('Search orders').press('Enter')
      await page.waitForTimeout(800)
      // voided / pending orders may sit on another tab: try All first
      const all = page.getByRole('tab', { name: /^All/ })
      if (await all.isVisible().catch(() => false)) { await all.click().catch(() => undefined); await page.waitForTimeout(500) }
      await page.getByRole('button', { name: 'View' }).first().click()
      await page.waitForTimeout(600)
      await page.screenshot({ path: path.join(RD, `${k}-order-detail.png`) })
      await page.getByRole('dialog').getByRole('button', { name: /Receipt/ }).first().click()
      await page.waitForTimeout(1500)
      await page.screenshot({ path: path.join(RD, `${k}-modal.png`) })
      await shotEl(page, '#receipt-print', path.join(RD, `${k}-screen.png`))
      await page.evaluate(() => document.body.classList.add('printing-receipt'))
      await page.emulateMedia({ media: 'print' })
      for (const w of ['80mm', '58mm']) {
        await page.pdf({ path: path.join(RD, `${k}-browserprint-${w}.pdf`), width: w, height: '297mm', printBackground: true }).catch((e) => note('receipt', `pdf ${w} failed`, { e: String(e) }))
      }
      await page.emulateMedia({ media: 'screen' })
      await page.evaluate(() => document.body.classList.remove('printing-receipt'))
    } catch (e: any) {
      note('receipt', `${k}: screen receipt failed`, { e: String(e?.message || e).slice(0, 300) })
      await page.screenshot({ path: path.join(RD, `${k}-FAIL.png`) }).catch(() => undefined)
    }
  }
  // Returns: is there anything to hand the customer?
  await page.goto('/orders'); await page.waitForLoadState('networkidle')
  const rt = page.getByRole('tab', { name: /Returns/ })
  if (await rt.isVisible().catch(() => false)) { await rt.click(); await page.waitForTimeout(800) }
  await page.screenshot({ path: path.join(RD, 'returns-tab.png'), fullPage: true })
  note('receipt', 'returns tab print buttons', { count: await page.getByRole('button', { name: /print|receipt|slip|credit note/i }).count() })

  // 4) Paper: reprint every kind at 80mm and 58mm through the real worker.
  const ids = Object.values(kinds).map((o: any) => o.id)
  for (const w of ['80', '58']) {
    await setS(tok, { printer_width: w })
    for (const id of ids) sql(`INSERT INTO print_jobs (order_id, target) VALUES (${id}, 'tcp://127.0.0.1:9100')`)
    await wait(3000 + ids.length * 2500)
  }
  await setS(tok, { printer_width: '80' })
  const tp = await api(tok, 'POST', '/api/v1/settings/test-print')
  note('printer', 'test print 80', { status: tp.status, body: tp.body })
  save(path.join(D, 'print-jobs.json'), (await api(tok, 'GET', '/api/v1/print-jobs')).body)
})

test('diag: every setting end to end', async ({ page }) => {
  const tok = (await loginToken(CREDS.admin.username, CREDS.admin.password)).token
  const cash = (await loginToken(CREDS.cashier.username, CREDS.cashier.password)).token
  const before = (await api(tok, 'GET', '/api/v1/settings')).body
  save(path.join(SD, 'settings-before.json'), before)
  const tee = await product(tok, 'TS-001')
  const sale = (t: string, extra: Record<string, unknown> = {}, label = 'sale') =>
    checkout(t, { items: [{ productId: tee?.id, qtyMilli: 1000 }], paymentMethod: 'cash', ...extra }, label)
  let jobsCache: any[] = []
  async function await_jobs() { jobsCache = list((await api(tok, 'GET', '/api/v1/print-jobs')).body, 'jobs'); return jobsCache }

  // Every tab, as the owner sees it.
  await signIn(page, 'admin')
  await page.goto('/settings'); await page.waitForLoadState('networkidle')
  for (const t of ['Store', 'Payments', 'eTIMS', 'Printer', 'WhatsApp', 'Team', 'Add-ons', 'System', 'Audit log']) {
    const tab = page.getByRole('tab', { name: t, exact: true })
    if (await tab.isVisible().catch(() => false)) { await tab.click(); await page.waitForTimeout(900) }
    await page.screenshot({ path: path.join(SD, `tab-${t.replace(/\W+/g, '')}.png`), fullPage: true })
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/settings'); await page.waitForLoadState('networkidle')
  await page.screenshot({ path: path.join(SD, 'tab-Store-phone.png'), fullPage: true })
  await page.setViewportSize({ width: 1366, height: 768 })

  // Test print uses the saved address, not the one typed on screen.
  await page.goto('/settings'); await page.waitForLoadState('networkidle')
  await page.getByRole('tab', { name: 'Printer', exact: true }).click()
  const tgt = page.getByPlaceholder('tcp://192.168.1.200:9100')
  await tgt.fill('tcp://10.9.9.9:9100')
  await page.getByRole('button', { name: /Send test print/ }).click()
  await page.waitForTimeout(2500)
  await page.screenshot({ path: path.join(SD, 'printer-test-unsaved.png') })
  note('printer', 'test print with an unsaved typed address', { toast: await page.locator('[role=status], [role=alert]').allInnerTexts().catch(() => []) })
  await page.goto('/settings')
  // A typo address: does Save warn?
  await page.getByRole('tab', { name: 'Printer', exact: true }).click()
  await page.getByPlaceholder('tcp://192.168.1.200:9100').fill('192.168.1.50')
  await page.getByRole('button', { name: /Save changes/ }).click(); await page.waitForTimeout(1200)
  await page.screenshot({ path: path.join(SD, 'printer-typo-saved.png') })
  note('printer', 'typo address save result', { saved: (await api(tok, 'GET', '/api/v1/settings')).body?.printer_target })
  await setS(tok, { printer_target: 'tcp://127.0.0.1:9100' })

  // auto_print_receipts off: a sale must not print.
  await await_jobs(); const n0 = jobsCache.length
  await setS(tok, { auto_print_receipts: 'false' })
  await sale(tok, {}, 'autoprint-off'); await wait(3000)
  await await_jobs(); note('setting', 'auto_print_receipts=false', { newJobs: jobsCache.length - n0 })
  await setS(tok, { auto_print_receipts: 'true' })
  await sale(tok, {}, 'autoprint-on'); await wait(3000)
  await await_jobs(); note('setting', 'auto_print_receipts=true', { newJobs: jobsCache.length - n0 })

  // receipt_logo off + printer_qr_mode native on the eTIMS sale.
  const kinds = JSON.parse(fs.readFileSync(path.join(D, 'kinds.json'), 'utf8'))
  const orders = list((await api(tok, 'GET', '/api/v1/orders?limit=200')).body)
  const et = orders.find((o: any) => o.number === kinds.etims)
  await setS(tok, { receipt_logo: 'false', printer_qr_mode: 'native' })
  if (et) sql(`INSERT INTO print_jobs (order_id, target) VALUES (${et.id}, 'tcp://127.0.0.1:9100')`)
  await wait(5000)
  await setS(tok, { receipt_logo: 'true', printer_qr_mode: 'image' })
  note('setting', 'receipt_logo=false + printer_qr_mode=native printed for eTIMS sale', { order: kinds.etims })

  // Kick drawer with a printer set.
  const k = await api(tok, 'POST', '/api/v1/printer/kick'); note('printer', 'kick', { status: k.status, body: k.body })

  // Currency symbol / code: where does each one show?
  await setS(tok, { currency_symbol: 'Ksh', currency_code: 'KES' })
  const cs = await sale(tok, { cashTenderedCents: 200000 }, 'currency')
  await wait(3000)
  await page.goto('/'); await page.waitForLoadState('networkidle')
  await page.screenshot({ path: path.join(SD, 'currency-sell.png') })
  if (cs.body?.id) {
    const ctx = await (await import('@playwright/test')).request.newContext({ baseURL: BASE, extraHTTPHeaders: { Authorization: `Bearer ${tok}` } })
    fs.writeFileSync(path.join(SD, 'currency-whatsapp.png'), await (await ctx.get(`/api/v1/orders/${cs.body.id}/receipt-image`)).body())
    save(path.join(SD, 'currency-server.html'), await (await ctx.get(`/api/v1/orders/${cs.body.id}/receipt`)).text())
  }
  await setS(tok, { currency_symbol: before.currency_symbol || 'KES', currency_code: before.currency_code || 'KES' })

  // VAT: 16% added at checkout, then 8% included, then back.
  for (const [pct, inc] of [['16', 'false'], ['8', 'true']]) {
    await setS(tok, { tax_percent: pct, tax_included: inc })
    const r = await sale(tok, {}, `vat-${pct}-${inc}`)
    note('setting', `tax_percent=${pct} tax_included=${inc}`, { price: tee?.priceCents, subtotal: r.body?.subtotalCents, tax: r.body?.taxCents, total: r.body?.totalCents, taxPercent: r.body?.taxPercent })
    await page.goto('/'); await page.waitForLoadState('networkidle')
    await page.getByRole('button', { name: /Classic Cotton Tee, Black/ }).first().click().catch(() => undefined)
    await page.waitForTimeout(500)
    await page.screenshot({ path: path.join(SD, `vat-${pct}-${inc}-sell.png`) })
    await page.getByTitle('Clear cart').click().catch(() => undefined)
    const ok = page.getByRole('button', { name: /^(clear|yes|ok|confirm)/i }).last()
    if (await ok.isVisible({ timeout: 800 }).catch(() => false)) await ok.click().catch(() => undefined)
  }
  await setS(tok, { tax_percent: before.tax_percent || '16', tax_included: before.tax_included || 'true' })
  for (const bad of ['abc', '250', '16.5.1', '-5']) {
    const r = await api(tok, 'PUT', '/api/v1/settings', { values: { tax_percent: bad } })
    note('validation', `tax_percent=${bad}`, { status: r.status, saved: r.body?.tax_percent, err: r.ok ? undefined : r.body })
  }
  for (const bad of ['123', 'hello world', '']) {
    const r = await api(tok, 'PUT', '/api/v1/settings', { values: { kra_pin: bad } })
    note('validation', `kra_pin=${JSON.stringify(bad)}`, { status: r.status, saved: r.body?.kra_pin, err: r.ok ? undefined : r.body })
  }
  for (const bad of ['', '#zzzzzz', 'red']) {
    const r = await api(tok, 'PUT', '/api/v1/settings', { values: { store_name: bad === '' ? '' : 'Mama Njeri Duka', brand_color: bad || '#0047AB' } })
    note('validation', `store_name/brand_color=${JSON.stringify(bad)}`, { status: r.status, saved: { n: r.body?.store_name, c: r.body?.brand_color }, err: r.ok ? undefined : r.body })
  }
  await setS(tok, { kra_pin: 'P051234567X', store_name: 'Mama Njeri Duka', brand_color: before.brand_color || '' })

  // Brand color: does it reach the screen?
  await setS(tok, { brand_color: '#B5121B' })
  await page.goto('/'); await page.waitForLoadState('networkidle'); await page.waitForTimeout(800)
  note('setting', 'brand_color=#B5121B', { cssBrand: await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--brand') || getComputedStyle(document.documentElement).getPropertyValue('--color-brand')) })
  await page.screenshot({ path: path.join(SD, 'brandcolor-sell.png') })
  await setS(tok, { brand_color: before.brand_color || '' })

  // Browser tab name.
  await setS(tok, { app_name: 'Njeri Till' })
  await page.goto('/'); await page.waitForLoadState('networkidle'); await page.waitForTimeout(600)
  note('setting', 'app_name=Njeri Till', { title: await page.title() })
  await page.goto('/login').catch(() => undefined)
  await setS(tok, { app_name: before.app_name || '' })

  // Low-stock threshold.
  const ls1 = list((await api(tok, 'GET', '/api/v1/products/low-stock')).body, 'products').length
  await setS(tok, { low_stock_threshold: '100000' })
  const ls2 = list((await api(tok, 'GET', '/api/v1/products/low-stock')).body, 'products').length
  note('setting', 'low_stock_threshold 5 -> 100000', { before: ls1, after: ls2 })
  await setS(tok, { low_stock_threshold: before.low_stock_threshold || '5' })

  // Discount cap: owner vs cashier.
  await setS(tok, { discount_cap_pct: '10' })
  const d1 = await sale(cash, { discountCents: Math.round((tee?.priceCents || 1000) / 2), discountLabel: 'test' }, 'cap-cashier-50pct')
  const d2 = await sale(tok, { discountCents: Math.round((tee?.priceCents || 1000) / 2), discountLabel: 'test' }, 'cap-owner-50pct')
  note('setting', 'discount_cap_pct=10', { cashier: [d1.status, d1.body?.error || d1.body?.message], owner: [d2.status, d2.body?.error || d2.body?.message] })
  await setS(tok, { discount_cap_pct: before.discount_cap_pct || '0' })

  // Payment mode: what the cashier sees.
  for (const pm of ['auto', 'stk', 'manual']) {
    await setS(tok, { payment_mode: pm })
    await page.goto('/'); await page.waitForLoadState('networkidle')
    await page.getByRole('button', { name: /Classic Cotton Tee, Black/ }).first().click().catch(() => undefined)
    await page.getByRole('button', { name: /^Charge/ }).first().click().catch(() => undefined)
    await page.waitForTimeout(500)
    await page.locator('button[aria-pressed]').filter({ hasText: 'M-Pesa' }).first().click().catch(() => undefined)
    await page.waitForTimeout(500)
    await page.screenshot({ path: path.join(SD, `paymode-${pm}.png`) })
  }
  await setS(tok, { payment_mode: 'auto' })

  // Modules off.
  await setS(tok, { modules_off: 'quotes,design' })
  await page.goto('/'); await page.waitForLoadState('networkidle')
  await page.screenshot({ path: path.join(SD, 'modules-off.png') })
  note('setting', 'modules_off=quotes,design', { navText: (await page.locator('nav').allInnerTexts().catch(() => [])).join(' | ').slice(0, 800) })
  await page.goto('/quotes'); await page.waitForLoadState('networkidle')
  await page.screenshot({ path: path.join(SD, 'modules-off-direct-url.png') })
  await setS(tok, { modules_off: before.modules_off || '' })

  // Backups: keep 2, run 4.
  await setS(tok, { backup_keep: '2' })
  for (let i = 0; i < 4; i++) { const b = await api(tok, 'POST', '/api/v1/system/backup'); if (!b.ok) note('setting', 'backup refused', { status: b.status, body: b.body }); await wait(1200) }
  const bl = list((await api(tok, 'GET', '/api/v1/system/backups')).body, 'backups')
  note('setting', 'backup_keep=2 after 4 backups', { kept: bl.length })
  await setS(tok, { backup_keep: before.backup_keep || '7' })

  // WhatsApp auto-send with no token.
  await setS(tok, { whatsapp_auto_send: 'true' })
  await sale(tok, { customerPhone: '0712345678' }, 'wa-auto-no-token'); await wait(2500)
  note('setting', 'whatsapp_auto_send=true without token', { jobs: (await api(tok, 'GET', '/api/v1/whatsapp/jobs')).body })
  await page.goto('/settings'); await page.waitForLoadState('networkidle')
  await page.getByRole('tab', { name: 'WhatsApp', exact: true }).click().catch(() => undefined)
  await page.waitForTimeout(800)
  await page.screenshot({ path: path.join(SD, 'whatsapp-auto-no-token.png'), fullPage: true })
  await setS(tok, { whatsapp_auto_send: before.whatsapp_auto_send || 'false' })

  // Kiswahili.
  await page.goto('/'); await page.waitForLoadState('networkidle')
  await page.evaluate(() => {
    for (const k of Object.keys(localStorage)) if (/lang/i.test(k)) localStorage.removeItem(k)
  })
  await page.goto('/settings'); await page.waitForLoadState('networkidle')
  await page.getByRole('button', { name: 'Kiswahili' }).first().click().catch(() => undefined)
  await page.waitForTimeout(500)
  for (const r of ['/', '/orders', '/settings', '/shifts']) {
    await page.goto(r); await page.waitForLoadState('networkidle'); await page.waitForTimeout(500)
    await page.screenshot({ path: path.join(SD, `sw-${r.replace(/\W/g, '') || 'sell'}.png`) })
  }
  await page.goto('/'); await page.waitForLoadState('networkidle')
  await page.getByRole('button', { name: /Classic Cotton Tee, Black/ }).first().click().catch(() => undefined)
  await page.getByRole('button', { name: /^(Charge|Lipa)/ }).first().click().catch(() => undefined)
  await page.waitForTimeout(600)
  await page.screenshot({ path: path.join(SD, 'sw-pay.png') })
  await page.goto('/settings'); await page.waitForLoadState('networkidle')
  await page.getByRole('button', { name: 'English' }).first().click().catch(() => undefined)

  // Unsaved changes when leaving the page.
  await page.goto('/settings'); await page.waitForLoadState('networkidle')
  await page.getByLabel('Store phone').fill('0700 000 000').catch(() => undefined)
  let dialog = ''
  page.once('dialog', (d) => { dialog = d.message(); d.dismiss().catch(() => undefined) })
  await page.getByRole('link', { name: /Sell/ }).first().click().catch(() => undefined)
  await page.waitForTimeout(800)
  note('settings', 'leave settings with unsaved change', { url: page.url(), dialog })
  save(path.join(SD, 'settings-after.json'), (await api(tok, 'GET', '/api/v1/settings')).body)
})

test('diag: walk as a new cashier', async ({ page }) => {
  await signIn(page, 'cashier')
  for (const vp of [{ n: 'desk', w: 1366, h: 768 }, { n: 'phone', w: 390, h: 844 }]) {
    await page.setViewportSize({ width: vp.w, height: vp.h })
    await page.goto('/'); await page.waitForLoadState('networkidle'); await page.waitForTimeout(500)
    await page.screenshot({ path: path.join(WD, `cashier-${vp.n}-sell.png`) })
    const navs = await page.locator('nav a, nav button').allInnerTexts().catch(() => [])
    note('walk', `cashier ${vp.n} nav`, { items: navs.map((s) => s.trim()).filter(Boolean) })
    for (const r of ['/orders', '/shifts', '/customers', '/laybys', '/settings', '/reports', '/help']) {
      await page.goto(r); await page.waitForLoadState('networkidle'); await page.waitForTimeout(400)
      await page.screenshot({ path: path.join(WD, `cashier-${vp.n}${r.replace(/\//g, '-')}.png`), fullPage: vp.n === 'desk' })
    }
  }
  await page.setViewportSize({ width: 1366, height: 768 })
  // A cashier's pay panel and every choice in it.
  await page.goto('/'); await page.waitForLoadState('networkidle')
  await page.getByRole('button', { name: /Classic Cotton Tee, Black/ }).first().click().catch(() => undefined)
  await page.getByRole('button', { name: /^Charge/ }).first().click().catch(() => undefined)
  await page.waitForTimeout(600)
  await page.screenshot({ path: path.join(WD, 'cashier-pay-panel.png') })
  const btns = await page.locator('button:visible').allInnerTexts().catch(() => [])
  note('walk', 'cashier pay panel buttons', { buttons: btns.map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean) })
  for (const m of ['Cash', 'M-Pesa', 'Pay later', 'Store credit', 'Lay-by', 'Card']) {
    const b = page.locator('button[aria-pressed]').filter({ hasText: m }).first()
    if (await b.isVisible().catch(() => false)) { await b.click(); await page.waitForTimeout(400); await page.screenshot({ path: path.join(WD, `cashier-pay-${m.replace(/\W/g, '')}.png`) }) }
  }
})

test('diag: walk as the owner', async ({ page }) => {
  await signIn(page, 'admin')
  await page.goto('/'); await page.waitForLoadState('networkidle')
  const navs = await page.locator('nav a, nav button').allInnerTexts().catch(() => [])
  note('walk', 'owner nav', { items: navs.map((s) => s.trim()).filter(Boolean) })
  for (const r of ['/', '/orders', '/inventory', '/customers', '/reports', '/shifts', '/users', '/promotions', '/books', '/expenses', '/suppliers', '/help']) {
    await page.goto(r); await page.waitForLoadState('networkidle'); await page.waitForTimeout(500)
    await page.screenshot({ path: path.join(WD, `owner${r.replace(/\//g, '-') || '-sell'}.png`), fullPage: true })
  }
  // Add a product as a new owner would.
  await page.goto('/inventory'); await page.waitForLoadState('networkidle')
  const add = page.getByRole('button', { name: /^(Add product|New product|\+ ?Add)/i }).first()
  if (await add.isVisible().catch(() => false)) {
    await add.click(); await page.waitForTimeout(700)
    await page.screenshot({ path: path.join(WD, 'owner-add-product.png'), fullPage: true })
    const labels = await page.getByRole('dialog').locator('label').allInnerTexts().catch(() => [])
    note('walk', 'add product form labels', { labels: labels.map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean) })
  } else note('walk', 'no add product button found')
  // Close the day.
  await page.goto('/shifts'); await page.waitForLoadState('networkidle')
  const close = page.getByRole('button', { name: /close (shift|the day)|end shift/i }).first()
  if (await close.isVisible().catch(() => false)) { await close.click(); await page.waitForTimeout(700); await page.screenshot({ path: path.join(WD, 'owner-close-shift.png'), fullPage: true }) }
})
