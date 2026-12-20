import { test, expect } from '@playwright/test'
import { CREDS, signIn, shot, step, watch, loginToken, api } from './helpers'

// v1.17: the receipts, settings and VAT fixes. Owners control VAT (on or
// off for the shop, the rate, the default, each product's own VAT); the
// settings are regrouped with a receipt preview; bad values are refused
// in plain words; a return gives a refund slip; a reopened receipt never
// says "Change to give"; and the receipt opens inside the order window.

let tok = ''
test.beforeAll(async () => { tok = (await loginToken(CREDS.admin.username, CREDS.admin.password)).token })

test('settings: VAT off and on, rate kept, regrouped tabs, receipt preview', async ({ page }) => {
  const w = watch(page, 'v117-settings')
  await signIn(page, 'admin')
  await page.goto('/settings')
  await page.waitForLoadState('networkidle').catch(() => undefined)
  await shot(page, 'v117-settings-shop')

  await step(page, 'v117-settings', 'Money and VAT: switch VAT off, save, then on again', async () => {
    await page.getByRole('tab', { name: 'Money and VAT' }).click()
    await expect(page.getByTestId('vat-on')).toBeChecked()
    await shot(page, 'v117-settings-vat-on')
    await page.getByTestId('vat-on').uncheck()
    await expect(page.getByLabel('VAT rate')).toHaveCount(0)
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(page.getByText('All changes saved.')).toBeVisible()
    let b = await api(tok, 'GET', '/api/v1/branding')
    expect(Number(b.body.tax_percent)).toBe(0)
    await shot(page, 'v117-settings-vat-off')
    await page.getByTestId('vat-on').check()
    await expect(page.getByLabel('VAT rate')).toHaveValue('16')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(page.getByText('All changes saved.')).toBeVisible()
    b = await api(tok, 'GET', '/api/v1/branding')
    expect(Number(b.body.tax_percent)).toBe(16)
  })

  await step(page, 'v117-settings', 'Customers and staff: loyalty switch and values', async () => {
    await page.getByRole('tab', { name: 'Customers and staff' }).click()
    await expect(page.getByTestId('loyalty-on')).toBeVisible()
    await shot(page, 'v117-settings-customers-staff')
  })

  await step(page, 'v117-settings', 'Receipts: live preview follows the footer', async () => {
    await page.getByRole('tab', { name: 'Receipts' }).click()
    await page.getByLabel('Receipt footer').fill('Exchange within 7 days with this receipt')
    await expect(page.getByTestId('receipt-preview')).toContainText('Exchange within 7 days')
    await shot(page, 'v117-settings-receipt-preview')
  })

  await step(page, 'v117-settings', 'leaving with unsaved changes asks first', async () => {
    await page.getByRole('link', { name: /^Orders/ }).first().click().catch(async () => {
      await page.getByRole('button', { name: /^Orders/ }).first().click()
    })
    await expect(page.getByText('Leave without saving?')).toBeVisible()
    await shot(page, 'v117-settings-leave-warning')
    await page.getByRole('button', { name: 'Stay' }).click()
    await expect(page).toHaveURL(/\/settings/)
  })

  await step(page, 'v117-settings', 'a bad KRA PIN is refused under the field', async () => {
    await page.getByRole('tab', { name: 'Shop' }).click()
    await page.getByLabel('Business KRA PIN').fill('HELLO')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(page.getByRole('alert').filter({ hasText: 'A KRA PIN is a letter, 9 numbers and a letter' })).toBeVisible()
    await shot(page, 'v117-settings-bad-pin')
    await page.getByLabel('Business KRA PIN').fill('')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(page.getByText('All changes saved.')).toBeVisible()
  })

  await step(page, 'v117-settings', 'KRA eTIMS: a plain checklist', async () => {
    await page.getByRole('tab', { name: 'KRA eTIMS' }).click()
    await expect(page.getByText(/KRA checklist/)).toBeVisible({ timeout: 15000 })
    await shot(page, 'v117-settings-kra-checklist')
  })

  await step(page, 'v117-settings', 'System: one plain health line', async () => {
    await page.getByRole('tab', { name: 'System' }).click()
    await expect(page.getByTestId('health-line')).toBeVisible({ timeout: 15000 })
    await shot(page, 'v117-settings-system')
  })
  w.flush()
})

test('product VAT choice is on the product form', async ({ page }) => {
  const w = watch(page, 'v117-product-vat')
  await signIn(page, 'admin')
  await step(page, 'v117-product-vat', 'VAT on this product', async () => {
    await page.goto('/inventory'); await page.waitForLoadState('networkidle')
    await page.getByRole('row').filter({ hasText: 'Oversized Streetwear Tee' }).first().getByRole('button', { name: /Edit/ }).click()
    await expect(page.getByLabel('VAT on this product')).toBeVisible({ timeout: 10000 })
    await page.getByLabel('VAT on this product').scrollIntoViewIfNeeded()
    await shot(page, 'v117-product-vat')
  })
  w.flush()
})

test('return gives a refund slip; reopened receipt has no change box; receipt inside the order', async ({ page }) => {
  const w = watch(page, 'v117-return')
  await signIn(page, 'admin')
  // A cash sale with change, made through the API.
  const prods = await api(tok, 'GET', '/api/v1/products')
  const list: any[] = Array.isArray(prods.body) ? prods.body : (prods.body.items ?? prods.body.products ?? [])
  const p = list.find((x) => /Oversized Streetwear Tee/.test(x.name)) ?? list.find((x) => x.isActive !== false && (x.stockQtyMilli ?? 0) > 2000) ?? list[0]
  const sale = await api(tok, 'POST', '/api/v1/orders/checkout', {
    items: [{ productId: p.id, qtyMilli: 2000 }], paymentMethod: 'cash',
    cashTenderedCents: (p.priceCents ?? 0) * 2 + 50000, clientUuid: 'v117-return-' + Date.now(),
  })
  expect(sale.ok).toBe(true)
  const order = sale.body

  await step(page, 'v117-return', 'order window shows the receipt inside it', async () => {
    await page.goto('/orders'); await page.waitForLoadState('networkidle')
    await page.getByRole('row').filter({ hasText: order.number }).first().getByRole('button', { name: 'View' }).click()
    await page.getByRole('button', { name: 'Receipt' }).click()
    await expect(page.getByTestId('inline-receipt')).toBeVisible()
    await expect(page.getByTestId('receipt-title')).toHaveText(/Sales receipt/i)
    await expect(page.getByText('Change to give')).toHaveCount(0)
    await shot(page, 'v117-order-inline-receipt')
    await page.getByRole('button', { name: 'Close' }).last().click()
  })

  await step(page, 'v117-return', 'return then refund slip', async () => {
    await page.goto('/orders'); await page.waitForLoadState('networkidle')
    const row = page.getByRole('row').filter({ hasText: order.number }).first()
    await row.getByRole('button', { name: /Return/ }).click()
    await page.waitForTimeout(500)
    const qty = page.getByRole('spinbutton').first()
    if (await qty.isVisible().catch(() => false)) await qty.fill('1')
    else await page.getByRole('button', { name: /^\+|One more|Add one/ }).first().click()
    await page.getByLabel(/Reason/).first().fill('Too small').catch(() => undefined)
    await page.getByRole('button', { name: /^Refund/ }).click()
    await expect(page.getByTestId('refund-slip')).toBeVisible({ timeout: 15000 })
    await page.waitForTimeout(800) // let the window finish opening
    await shot(page, 'v117-refund-slip')
  })
  w.flush()
})
