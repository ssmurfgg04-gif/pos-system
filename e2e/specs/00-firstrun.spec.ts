import { test, expect } from '@playwright/test'
import { FRESH, BASE, CREDS, shot, finding, watch, step, loginToken, api } from './helpers'

// A brand-new till (fresh database on :3001): what a shop owner sees first.
test('first run: login, forced rotation, onboarding, PIN pad (fresh till)', async ({ page }) => {
  const w = watch(page, 'firstrun')
  const flow = 'first-run'
  await page.goto(FRESH + '/')
  await page.waitForLoadState('networkidle')
  await shot(page, 'firstrun-login')
  await page.setViewportSize({ width: 390, height: 844 })
  await shot(page, 'firstrun-login-phone')
  await page.setViewportSize({ width: 1366, height: 768 })

  await step(page, flow, 'sign in with seeded admin', async () => {
    await page.getByLabel('Username').first().fill('admin')
    await page.getByLabel('Password').first().fill('admin123')
    await page.getByRole('button', { name: /sign in|log in/i }).first().click()
    await page.waitForTimeout(1500)
    await shot(page, 'firstrun-after-login')
  })
  await step(page, flow, 'forced password + PIN rotation', async () => {
    await expect(page.getByLabel('New password')).toBeVisible()
    await page.getByLabel('New password').fill(CREDS.admin.password)
    await page.getByLabel('New 4-digit PIN').fill(CREDS.admin.pin)
    await shot(page, 'firstrun-rotate-filled')
    await page.getByRole('button').filter({ hasText: /save|continue|set/i }).first().click()
    await page.waitForTimeout(1500)
  })
  // Onboarding wizard: fill what is obvious, press the primary button, screenshot each step.
  for (let i = 0; i < 9; i++) {
    await shot(page, `firstrun-onboarding-step${i + 1}`)
    const name = page.getByLabel('Shop name')
    if (await name.isVisible().catch(() => false)) await name.fill('Mama Njeri Duka')
    // v1.17: the shop-kind question. The screens test visits Quotes and
    // Design, so this test shop keeps the print-shop pages.
    const kind = page.getByLabel('Kind of shop')
    if (await kind.isVisible().catch(() => false)) await kind.selectOption('print')
    const pw = page.getByLabel('Admin password')
    if (await pw.isVisible().catch(() => false)) await pw.fill(CREDS.admin.password)
    const pin = page.getByLabel('Admin PIN')
    if (await pin.isVisible().catch(() => false)) await pin.fill(CREDS.admin.pin)
    const next = page.getByRole('button', { name: /^(next|continue|save|finish|done|start selling|open the till|open shop|skip for now|get started)/i }).last()
    if (!(await next.isVisible().catch(() => false))) break
    if (await next.isDisabled()) { finding('rough', flow, `onboarding step ${i + 1}: primary button disabled with defaults`); break }
    await next.click()
    await page.waitForTimeout(1200)
    if (await page.getByPlaceholder(/Scan barcode/).isVisible().catch(() => false)) break
  }
  await shot(page, 'firstrun-landing-after-onboarding')
  // Empty-catalog till straight after onboarding (fresh DB has no products unless seeded).
  await page.setViewportSize({ width: 390, height: 844 })
  await shot(page, 'firstrun-landing-phone')
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.evaluate(() => localStorage.removeItem('pos_token'))
  await page.goto(FRESH + '/pin')
  await page.waitForLoadState('networkidle')
  await shot(page, 'firstrun-pin-pad')
  w.flush()
})

// Prepare the main server (:3000) through the API so every later test starts signed in.
test('setup main till via API', async () => {
  for (const [role, seed] of [['admin', 'admin123'], ['cashier', 'cashier123']] as const) {
    const c = CREDS[role]
    let t: string, user: any
    try {
      ({ token: t, user } = await loginToken(c.username, seed))
    } catch {
      ({ token: t, user } = await loginToken(c.username, c.password)) // re-run on same DB
      continue
    }
    const r1 = await api(t, 'PUT', `/api/v1/users/${user.id}/password`, { password: c.password })
    expect(r1.ok, JSON.stringify(r1.body)).toBeTruthy()
    t = (await loginToken(c.username, c.password)).token
    const r2 = await api(t, 'PUT', `/api/v1/users/${user.id}/pin`, { pin: c.pin })
    expect(r2.ok, JSON.stringify(r2.body)).toBeTruthy()
  }
  const { token } = await loginToken(CREDS.admin.username, CREDS.admin.password)
  const s = await api(token, 'PUT', '/api/v1/settings', { values: { onboarding_done: 'true', mpesa_env: 'mock', store_name: 'Mama Njeri Duka' } })
  expect(s.ok, JSON.stringify(s.body)).toBeTruthy()
  const me = await api(token, 'GET', '/api/v1/me')
  require('node:fs').writeFileSync(require('node:path').join(__dirname, '../out/admin-me.json'), JSON.stringify(me.body, null, 2))
  const settings = await api(token, 'GET', '/api/v1/settings')
  require('node:fs').writeFileSync(require('node:path').join(__dirname, '../out/settings.json'), JSON.stringify(settings.body, null, 2))
})
