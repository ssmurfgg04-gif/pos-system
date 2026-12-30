import { test, expect } from '@playwright/test'
import http from 'node:http'
import { CREDS, signIn, shot, step, watch, loginToken, api } from './helpers'

// Payment reminders to customers who owe. No real SMS: a stand-in for
// Africa's Talking runs here on localhost and the till is pointed at it
// (setting sms_api_url), so every message lands in this array.

const sent: { to: string; message: string }[] = []
let answer = 101
const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const f = new URLSearchParams(raw)
    sent.push({ to: f.get('to') || '', message: f.get('message') || '' })
    res.writeHead(201, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ SMSMessageData: { Message: 'ok', Recipients: [{ number: f.get('to'), statusCode: answer, status: answer === 101 ? 'Success' : 'InsufficientBalance', messageId: 'ATXid_e2e' }] } }))
  })
})
const PORT = 9211
const SMS_KEYS = { sms_username: 'sandbox', sms_api_key: 'e2e-not-a-key', sms_env: 'sandbox', sms_api_url: `http://127.0.0.1:${PORT}`, promo_quiet_start: '00:00', promo_quiet_end: '00:00' }

let tok = ''
let custId = 0
const NAME = 'Wanjiku Deni'
test.beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(PORT, '127.0.0.1', () => r()))
  tok = (await loginToken(CREDS.admin.username, CREDS.admin.password)).token
  const c = await api(tok, 'POST', '/api/v1/customers', { name: NAME, phone: '0700000199' })
  custId = c.body.id
  const o = await api(tok, 'POST', `/api/v1/customers/${custId}/opening-balance`, { amountCents: 125000, note: 'old book' })
  expect(o.ok).toBeTruthy()
})
test.afterAll(async () => {
  await api(tok, 'PUT', '/api/v1/debt-reminders', { message: '', afterDays: 30, everyDays: 7, maxTimes: 3, auto: false })
  await api(tok, 'PUT', '/api/v1/settings', { values: { sms_username: '', sms_api_key: '__CLEAR__', sms_env: 'production', sms_api_url: '', promo_quiet_start: '20:00', promo_quiet_end: '08:00' } })
  fake.close()
})

test('payment reminders: off by default, one customer by hand, then automatic', async ({ page }) => {
  const w = watch(page, 'reminders')
  await signIn(page, 'admin')
  const flow = 'reminders'

  await step(page, flow, 'with no SMS account it says so and cannot send', async () => {
    await page.goto('/customers'); await page.waitForLoadState('networkidle')
    await page.getByRole('row').filter({ hasText: NAME }).last().getByRole('button', { name: 'Send reminder' }).click()
    const d = page.getByRole('dialog')
    await expect(d.getByText("This till can't send SMS yet.")).toBeVisible()
    await expect(d.getByRole('button', { name: 'Send SMS' })).toBeDisabled()
    await shot(page, 'reminder-no-sms')
    await d.getByRole('button', { name: 'Set up SMS' }).click()
    await expect(page.getByRole('heading', { name: 'Sending setup' })).toBeVisible()
    expect((await api(tok, 'POST', `/api/v1/customers/${custId}/reminder`, {})).ok).toBeFalsy()
  })

  const set = await api(tok, 'PUT', '/api/v1/settings', { values: SMS_KEYS })
  expect(set.ok).toBeTruthy()

  await step(page, flow, 'see the message, change it, send it', async () => {
    await page.goto('/customers'); await page.waitForLoadState('networkidle')
    await page.getByRole('button', { name: `More actions for ${NAME}` }).click()
    await page.getByRole('menuitem', { name: 'Send reminder' }).click()
    const d = page.getByRole('dialog')
    const box = d.locator('textarea')
    await expect(box).toHaveValue(/Hi Wanjiku, this is .*You still have KES 1,250 to pay us/)
    await shot(page, 'reminder-window')
    expect(sent.length).toBe(0)
    await box.fill('Hi Wanjiku, KES 1,250 is still open. Asante!')
    await d.getByRole('button', { name: 'Send SMS' }).click()
    // The window closes only after the till has answered. ("No reminder sent
    // yet." inside it matches 'Reminder sent' too, so don't wait on that.)
    await expect(d).toHaveCount(0)
    await expect(page.getByText('Reminder sent', { exact: true })).toBeVisible()
    expect(sent).toEqual([{ to: '+254700000199', message: 'Hi Wanjiku, KES 1,250 is still open. Asante!' }])
    await expect(page.getByText(/^Reminded \d/)).toBeVisible()
    await shot(page, 'reminder-sent')
  })

  await step(page, flow, 'a second tap does not text them twice', async () => {
    const again = await api(tok, 'POST', `/api/v1/customers/${custId}/reminder`, {})
    expect(again.status).toBe(409)
    expect(sent.length).toBe(1)
  })

  await step(page, flow, 'owner edits the message; automatic is off until confirmed', async () => {
    await page.getByRole('button', { name: 'Payment reminders' }).click()
    const d = page.getByRole('dialog').first()
    await expect(d.getByTestId('reminders-auto')).not.toBeChecked()
    await d.locator('textarea').fill('Hello {name}, {amount} is waiting. {shop}')
    await expect(d.getByTestId('reminder-preview')).toContainText(/Hello \w+, KES .* is waiting/)
    await d.getByLabel('Days to wait first').fill('14')
    await expect(d.getByTestId('reminder-due')).toContainText('Nobody has owed that long yet')
    await shot(page, 'reminder-settings')
    await d.getByTestId('reminders-auto').check()
    await d.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('Send reminders automatically?')).toBeVisible()
    await shot(page, 'reminder-auto-confirm')
    await page.getByRole('button', { name: 'Not now' }).click()
    expect((await api(tok, 'GET', '/api/v1/debt-reminders')).body.auto).toBe('off')
    await d.getByRole('button', { name: 'Save', exact: true }).click()
    await page.getByRole('button', { name: 'Turn on' }).click()
    await expect(d.getByText(/This till sends the reminders/)).toBeVisible()
    const s = (await api(tok, 'GET', '/api/v1/debt-reminders')).body
    expect(s.auto).toBe('here')
    expect(s.config).toMatchObject({ afterDays: 14, message: 'Hello {name}, {amount} is waiting. {shop}' })
    await shot(page, 'reminder-auto-on')
  })

  await step(page, flow, 'bad numbers are refused in plain words', async () => {
    const d = page.getByRole('dialog').first()
    await d.getByLabel('Days to wait first').fill('0')
    await expect(d.getByRole('alert')).toContainText('The days to wait must be from 1 to 365')
    await d.getByLabel('Days to wait first').fill('14')
  })

  await step(page, flow, 'SMS account out of credit is said plainly', async () => {
    answer = 405
    const c = await api(tok, 'POST', '/api/v1/customers', { name: 'Otieno Deni', phone: '0700000198' })
    await api(tok, 'POST', `/api/v1/customers/${c.body.id}/opening-balance`, { amountCents: 5000 })
    await page.goto('/customers'); await page.waitForLoadState('networkidle')
    await page.getByRole('row').filter({ hasText: 'Otieno Deni' }).last().getByRole('button', { name: 'Send reminder' }).click()
    await page.getByRole('button', { name: 'Send SMS' }).click()
    // Inside the window: the "didn't print" bar from the printing spec's
    // last receipts is an alert too, and can appear while this runs.
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Your SMS account has run out of credit')
    await shot(page, 'reminder-no-credit')
    answer = 101
  })
  w.flush()
})

test('payment reminders: a cashier sees no reminder buttons and is refused', async ({ page }) => {
  await signIn(page, 'cashier')
  await step(page, 'reminders', 'cashier', async () => {
    await page.goto('/customers'); await page.waitForLoadState('networkidle')
    await expect(page.getByText('Who owes, and for how long')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Send reminder' })).toHaveCount(0)
    const t = (await loginToken(CREDS.cashier.username, CREDS.cashier.password)).token
    const before = sent.length
    expect((await api(t, 'POST', `/api/v1/customers/${custId}/reminder`, {})).status).toBe(403)
    expect((await api(t, 'PUT', '/api/v1/debt-reminders', { message: 'x', afterDays: 1, everyDays: 1, maxTimes: 1, auto: true })).status).toBe(403)
    expect(sent.length).toBe(before)
  })
})
