// Diagnosis run 2: full-height Settings tabs, the return flow end to end,
// lay-by and tab payments, and leaving Settings with unsaved changes.
import { test } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { OUT, CREDS, signIn, loginToken, api } from './helpers'

test.skip(!process.env.DIAG, 'diagnosis run only')
test.setTimeout(400_000)
const D = path.join(OUT, 'diag2'); fs.mkdirSync(D, { recursive: true })
const note = (area: string, what: string, extra: Record<string, unknown> = {}) =>
  fs.appendFileSync(path.join(D, 'notes.jsonl'), JSON.stringify({ area, what, ...extra }) + '\n')
const list = (b: any, k: string) => (Array.isArray(b) ? b : b?.[k] || b?.items || [])

test('diag2', async ({ page }) => {
  const tok = (await loginToken(CREDS.admin.username, CREDS.admin.password)).token
  await signIn(page, 'admin')
  await page.setViewportSize({ width: 1366, height: 3200 })
  await page.goto('/settings'); await page.waitForLoadState('networkidle')
  for (const t of ['Store', 'Payments', 'eTIMS', 'Printer', 'WhatsApp', 'Team', 'Add-ons', 'System']) {
    await page.getByRole('tab', { name: t, exact: true }).click().catch(() => undefined)
    await page.waitForTimeout(1200)
    await page.screenshot({ path: path.join(D, `tall-${t.replace(/\W+/g, '')}.png`) })
  }
  await page.setViewportSize({ width: 390, height: 3200 })
  await page.goto('/settings'); await page.waitForLoadState('networkidle'); await page.waitForTimeout(800)
  await page.screenshot({ path: path.join(D, 'tall-Store-phone.png') })
  await page.setViewportSize({ width: 1366, height: 768 })

  // Leaving Settings with an unsaved change.
  await page.goto('/settings'); await page.waitForLoadState('networkidle')
  await page.getByLabel('Store phone').fill('0700 000 000')
  let dialog = ''
  page.once('dialog', (d) => { dialog = d.message(); d.dismiss().catch(() => undefined) })
  await page.locator('a[href="/orders"]').first().click()
  await page.waitForTimeout(1000)
  await page.goto('/settings'); await page.waitForLoadState('networkidle')
  note('settings', 'leave with unsaved change', { dialog, phoneAfterComingBack: await page.getByLabel('Store phone').inputValue() })

  // A sale, then a return through the screen: what does the customer get?
  const prods = list((await api(tok, 'GET', '/api/v1/products')).body, 'products')
  const tee = prods.find((p: any) => p.sku === 'TS-001')
  const sale = await api(tok, 'POST', '/api/v1/orders/checkout', { items: [{ productId: tee.id, qtyMilli: 2000 }], paymentMethod: 'cash' })
  await page.goto('/orders'); await page.waitForLoadState('networkidle')
  await page.getByLabel('Search orders').fill(sale.body.number); await page.getByLabel('Search orders').press('Enter')
  await page.waitForTimeout(800)
  await page.getByRole('button', { name: /Return/ }).first().click()
  await page.waitForTimeout(800)
  await page.screenshot({ path: path.join(D, 'return-modal.png') })
  const qty = page.getByRole('dialog').locator('input').first()
  await qty.fill('1').catch(() => undefined)
  const reason = page.getByRole('dialog').getByLabel(/reason/i).first()
  if (await reason.isVisible().catch(() => false)) {
    const tag = await reason.evaluate((e) => e.tagName)
    if (tag === 'SELECT') await reason.selectOption({ index: 1 }).catch(() => undefined)
    else await reason.fill('Wrong size').catch(() => undefined)
  }
  await page.screenshot({ path: path.join(D, 'return-filled.png') })
  await page.getByRole('button', { name: /^Refund/ }).click().catch((e) => note('return', 'refund click failed', { e: String(e).slice(0, 200) }))
  await page.waitForTimeout(1500)
  await page.screenshot({ path: path.join(D, 'return-after.png') })
  note('return', 'after refund', { dialogs: await page.getByRole('dialog').count(), buttons: (await page.locator('button:visible').allInnerTexts()).slice(-12) })
  await page.getByRole('tab', { name: /Returns/ }).click().catch(() => undefined)
  await page.waitForTimeout(800)
  await page.screenshot({ path: path.join(D, 'returns-list.png') })
  await page.getByRole('button', { name: 'View' }).first().click().catch(() => undefined)
  await page.waitForTimeout(800)
  await page.screenshot({ path: path.join(D, 'original-order-after-return.png') })

  // Lay-by: open with a deposit, pay an instalment.
  const cust = await api(tok, 'POST', '/api/v1/customers', { name: 'Njoki Wambui', phone: '0711222333' })
  const lb = await api(tok, 'POST', '/api/v1/laybys', { customerId: cust.body?.id, items: [{ productId: tee.id, qtyMilli: 1000 }], depositCents: 20000, method: 'cash' })
  note('layby', 'create', { status: lb.status, body: lb.ok ? { id: lb.body?.id, number: lb.body?.number } : lb.body })
  await page.goto('/laybys'); await page.waitForLoadState('networkidle'); await page.waitForTimeout(600)
  await page.screenshot({ path: path.join(D, 'laybys.png') })
  const pay = page.getByRole('button', { name: /^(Pay|Take payment|Add payment)/ }).first()
  if (await pay.isVisible().catch(() => false)) {
    await pay.click(); await page.waitForTimeout(700)
    await page.screenshot({ path: path.join(D, 'layby-pay-modal.png') })
    const amt = page.getByRole('dialog').locator('input').first()
    await amt.fill('100').catch(() => undefined)
    await page.getByRole('dialog').getByRole('button').last().click().catch(() => undefined)
    await page.waitForTimeout(1500)
    await page.screenshot({ path: path.join(D, 'layby-after-payment.png') })
  } else note('layby', 'no pay button found')
})
