import { test, expect, Page } from '@playwright/test'
import net from 'node:net'
import { CREDS, signIn, shot, step, watch, loginToken, api } from './helpers'

// v1.17: Settings → Printer (Find printers, Use this, test page, drawer),
// a cash sale printing with the drawer, the "didn't print" bar with Print
// again, and the WhatsApp panel that opens the customer's own chat.
//
// A fake network receipt printer runs here on port 9100: it records what
// it is sent and answers the ESC/POS status questions (paper, lid).

class FakePrinter {
  data = Buffer.alloc(0)
  paperOut = false
  server = net.createServer((sock) => {
    sock.on('data', (chunk) => {
      let buf = chunk
      for (;;) {
        const i = buf.indexOf(Buffer.from([0x10, 0x04]))
        if (i < 0 || i + 2 >= buf.length) break
        const q = buf[i + 2]
        this.data = Buffer.concat([this.data, buf.subarray(0, i)])
        buf = buf.subarray(i + 3)
        let ans = 0x12
        if (this.paperOut) ans |= q === 2 ? 0x20 : q === 4 ? 0x60 : q === 1 ? 0x08 : 0
        sock.write(Buffer.from([ans]))
      }
      this.data = Buffer.concat([this.data, buf])
    })
    sock.on('error', () => undefined)
  })
  listen() { return new Promise<void>((r) => this.server.listen(9100, '0.0.0.0', () => r())) }
  text() { return this.data.toString('latin1') }
  close() { this.server.close() }
}

const fake = new FakePrinter()
test.beforeAll(async () => { await fake.listen() })
test.afterAll(() => fake.close())

async function waitFor(cond: () => boolean, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 250))
  }
  return cond()
}

async function cashSale(page: Page, customerPhone = '') {
  await page.goto('/')
  await page.waitForLoadState('networkidle').catch(() => undefined)
  const s = page.getByPlaceholder(/Scan barcode/)
  await s.fill('4001234500059'); await s.press('Enter'); await page.waitForTimeout(300)
  await page.getByRole('button', { name: /^Charge/ }).first().click()
  await page.waitForTimeout(400)
  await page.locator('button[aria-pressed]').filter({ hasText: 'Cash' }).first().click()
  if (customerPhone) {
    await page.getByRole('button', { name: /^More \(name/ }).click()
    await page.getByLabel(/^Customer phone/).fill(customerPhone)
  }
  await page.getByLabel('Cash received').fill('1000')
  await page.getByRole('button', { name: /^Take cash/ }).click()
  await expect(page.getByText(/^Receipt ORD/).first()).toBeVisible({ timeout: 15000 })
}

test('printer: find, choose, test page, drawer', async ({ page }) => {
  const w = watch(page, 'printer-settings')
  await signIn(page, 'admin')
  await page.goto('/settings')
  await page.getByRole('tab', { name: 'Printer and scale' }).click()
  await expect(page.getByText('No printer chosen yet')).toBeVisible()
  await shot(page, 'v117-printer-none')

  await step(page, 'printer', 'Find printers lists the network printer', async () => {
    await page.getByRole('button', { name: 'Find printers' }).click()
    await expect(page.getByRole('heading', { name: /printers? found/ })).toBeVisible({ timeout: 20000 })
    await shot(page, 'v117-printer-found')
  })
  const row = page.getByTestId('found-printer').filter({ hasText: /Network printer at/ }).first()
  if (await row.isVisible().catch(() => false)) {
    await row.getByRole('button', { name: 'Use this' }).click()
  } else {
    // No private network on this machine: type the address instead.
    await page.getByText('Type the printer address yourself').click()
    await page.getByLabel('Printer address').fill('127.0.0.1:9100')
    await page.getByRole('button', { name: 'Save changes' }).click()
  }
  await expect(page.getByTestId('printer-name')).toContainText('Network printer at', { timeout: 10000 })
  await shot(page, 'v117-printer-chosen')

  await page.getByRole('button', { name: 'Print a test page' }).click()
  expect(await waitFor(() => fake.text().includes('PRINTER TEST PAGE'))).toBe(true)
  await page.getByRole('button', { name: 'Open the cash drawer' }).click()
  expect(await waitFor(() => fake.data.includes(Buffer.from([0x1b, 0x70, 0, 25, 250])))).toBe(true)
  await page.waitForTimeout(800)
  await shot(page, 'v117-printer-tested')
  w.flush()
})

test('cash sale prints with the drawer; out of paper shows the bar and Print again', async ({ page }) => {
  const w = watch(page, 'printer-sale')
  await signIn(page, 'admin')
  fake.data = Buffer.alloc(0)
  await cashSale(page)
  expect(await waitFor(() => fake.text().includes('TOTAL'))).toBe(true)
  // the drawer opens first, in the same job as the receipt
  expect(fake.data.subarray(0, 5).equals(Buffer.from([0x1b, 0x70, 0, 25, 250]))).toBe(true)
  // receipts never send the largest text size any more
  expect(fake.data.includes(Buffer.from([0x1d, 0x21, 0xff]))).toBe(false)
  await shot(page, 'v117-sale-receipt-window')

  // The WhatsApp panel: no number on a cash sale → the cashier types it.
  await step(page, 'whatsapp', 'type the number, open the chat', async () => {
    const box = page.getByRole('dialog').getByPlaceholder('0712 345 678')
    await expect(box).toBeVisible()
    const send = page.getByRole('dialog').getByRole('button', { name: 'Send receipt on WhatsApp' })
    await expect(send).toBeDisabled()
    await box.fill('0712 345 67')
    await expect(send).toBeDisabled()
    await shot(page, 'v117-whatsapp-number-short')
    await box.fill('0712 345 678')
    await expect(send).toBeEnabled()
    await shot(page, 'v117-whatsapp-number')
    await send.click()
    await expect(page.getByText('WhatsApp is open on 0712 345 678')).toBeVisible({ timeout: 15000 })
    await shot(page, 'v117-whatsapp-opened')
  })

  await step(page, 'printer', 'out of paper → bar → Print again', async () => {
    fake.paperOut = true
    await page.getByRole('dialog').getByRole('button', { name: 'Print receipt' }).click()
    await expect(page.getByTestId('print-problem-bar')).toContainText('The printer is out of paper.', { timeout: 20000 })
    await page.keyboard.press('Escape').catch(() => undefined)
    await page.waitForTimeout(300)
    await shot(page, 'v117-print-problem-bar')
    fake.paperOut = false
    fake.data = Buffer.alloc(0)
    await page.getByTestId('print-problem-bar').getByRole('button', { name: 'Print again' }).click()
    await expect(page.getByTestId('print-problem-bar')).toBeHidden({ timeout: 10000 })
    expect(await waitFor(() => fake.text().includes('TOTAL'))).toBe(true)
  })
  w.flush()
})

test('paid screen offers WhatsApp with the customer number', async ({ page }) => {
  const { token } = await loginToken(CREDS.admin.username, CREDS.admin.password)
  // switch auto-print off so this sale doesn't print (the drawer still would)
  await api(token, 'PUT', '/api/v1/settings', { values: { auto_print_receipts: 'false' } })
  await signIn(page, 'admin')
  await cashSale(page)
  await page.keyboard.press('Escape').catch(() => undefined)
  await page.waitForTimeout(400)
  await shot(page, 'v117-paid-screen-whatsapp')
  await api(token, 'PUT', '/api/v1/settings', { values: { auto_print_receipts: 'true' } })
})

// v1.17.1, Jack: "having Cashier have to retype customers phone number when
// sending the receipt on whats app". A number typed at checkout fills the
// WhatsApp box by itself, and a number typed on the receipt is remembered
// on the sale for the next time it opens.
test('the customer number typed at checkout is already in the WhatsApp box', async ({ page }) => {
  const w = watch(page, 'whatsapp-prefill')
  const { token } = await loginToken(CREDS.admin.username, CREDS.admin.password)
  await api(token, 'PUT', '/api/v1/settings', { values: { auto_print_receipts: 'false' } })
  await signIn(page, 'admin')
  await cashSale(page, '0723 456 789')
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('To 0723 456 789')).toBeVisible()
  await expect(dialog.getByPlaceholder('0712 345 678')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Send receipt on WhatsApp' })).toBeEnabled()
  await shot(page, 'v1171-whatsapp-number-filled')
  await api(token, 'PUT', '/api/v1/settings', { values: { auto_print_receipts: 'true' } })
  w.flush()
})

test('a number typed on the receipt is remembered on the sale', async ({ page }) => {
  const w = watch(page, 'whatsapp-remember')
  const { token } = await loginToken(CREDS.admin.username, CREDS.admin.password)
  await api(token, 'PUT', '/api/v1/settings', { values: { auto_print_receipts: 'false' } })
  await signIn(page, 'admin')
  await cashSale(page)
  const dialog = page.getByRole('dialog')
  const number = await page.getByText(/^Receipt ORD/).first().textContent()
  await dialog.getByPlaceholder('0712 345 678').fill('0734 567 890')
  await dialog.getByRole('button', { name: 'Send receipt on WhatsApp' }).click()
  await expect(page.getByText('WhatsApp is open on 0734 567 890')).toBeVisible({ timeout: 15000 })
  const orderNo = (number || '').replace(/^Receipt\s+/, '').trim()
  let phone = ''
  for (let i = 0; i < 20 && phone !== '254734567890'; i++) {
    const list = await api(token, 'GET', `/api/v1/orders?search=${encodeURIComponent(orderNo)}`)
    const rows = (Array.isArray(list.body) ? list.body : []) as Array<{ id: number; number: string }>
    const row = rows.find((r) => r.number === orderNo)
    if (row) {
      const one = await api(token, 'GET', `/api/v1/orders/${row.id}`)
      phone = one.body?.customerPhone ?? ''
    }
    if (phone !== '254734567890') await page.waitForTimeout(250)
  }
  expect(phone).toBe('254734567890')
  await api(token, 'PUT', '/api/v1/settings', { values: { auto_print_receipts: 'true' } })
  w.flush()
})
