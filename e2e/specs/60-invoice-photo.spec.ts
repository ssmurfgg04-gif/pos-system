import { test, expect, Page, Route } from '@playwright/test'
import { CREDS, api, loginToken, shot, signIn, step, watch } from './helpers'

// v1.19: stock from a photo of a supplier's invoice. Only the reading of the
// photo is faked (page.route); matching, the review screen and the save run
// against the real till.
const flow = 'invoice-photo'
const RUN = Date.now().toString(36).toUpperCase()
const TEE = 'Classic Cotton Tee, Black'
const MUG = 'Ceramic Mug, 11oz'
const NEW = `Ndengu${RUN}` // one word, so an earlier run's is never suggested
const SUPPLIER = `Mwangi Wholesalers ${RUN}`
const INV = `INV-${RUN}`
const PHONE = `07${String(Date.now()).slice(-8)}` // suppliers are recognised by phone too

const line = (l: object) => ({ barcode: '', packSize: 1, vatPercent: -1, unsure: false, ...l })
const READING = {
  supplierName: SUPPLIER, supplierPhone: PHONE, invoiceNo: INV, invoiceDate: '2026-12-28',
  subtotalCents: 840000, vatCents: 0, totalCents: 840000, vatMode: 'none',
  lines: [
    // Known by its barcode, came as 2 cartons of 12.
    line({ description: 'TEE BLK CTN', barcode: '4001234500011', qtyMilli: 2000, packSize: 12, costCents: 240000, totalCents: 480000 }),
    // Nothing in the shop is called this: the owner has to say what it is.
    line({ description: 'CRMC MG WHT', qtyMilli: 6000, costCents: 30000, totalCents: 180000 }),
    // A new product, with a smudged quantity.
    line({ description: NEW, qtyMilli: 12000, costCents: 15000, totalCents: 180000, unsure: true }),
  ],
}

const row = (page: Page, name: string) => page.getByTestId('invoice-line').filter({ has: page.getByText(name, { exact: true }) })
async function product(tok: string, name: string) {
  const r = await api(tok, 'GET', '/api/v1/products')
  return (r.body as any[]).find((p) => p.name === name)
}
const orders = async (tok: string) => ((await api(tok, 'GET', '/api/v1/purchase-orders')).body as any[]).length

/** A picture of a paper invoice, as a phone would send it. */
async function photo(page: Page) {
  const p = await page.context().newPage()
  await p.setViewportSize({ width: 900, height: 1200 })
  await p.setContent(`<body style="font:22px monospace;padding:40px"><h2>${SUPPLIER}</h2><p>${INV}</p>
    <pre>2 CTN x12 TEE BLK CTN  2400  4800\n6     CRMC MG WHT       300  1800\n12    ${NEW}  150  1800\n\nTOTAL 8400</pre>`)
  const buffer = await p.screenshot({ type: 'jpeg', quality: 80 })
  await p.close()
  return { name: 'invoice.jpg', mimeType: 'image/jpeg', buffer }
}

async function open(page: Page, read: (r: Route) => Promise<void>) {
  await page.route('**/api/v1/stock-invoices/ready', (r) => r.fulfill({ json: { data: { ready: true } } }))
  await page.route('**/api/v1/stock-invoices/read', read)
  await page.goto('/suppliers')
  await page.getByRole('tab', { name: 'Purchase orders' }).click()
  await page.getByRole('button', { name: 'From an invoice photo' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
}

test('photo, then review, then saved stock', async ({ page }) => {
  const w = watch(page, flow)
  const tok = await signIn(page, 'admin')
  const tee = await product(tok, TEE), mug = await product(tok, MUG), before = await orders(tok)
  let sent = 0

  // Each step needs the one before it, so stop at the first that fails.
  const ok = await step(page, flow, 'the photo is sent and every line shown', async () => {
    await open(page, async (r) => {
      sent = (r.request().postDataBuffer() ?? Buffer.alloc(0)).length
      await r.fulfill({ json: { data: READING } })
    })
    await shot(page, 'invoice-1-photo')
    await expect(page.getByRole('button', { name: 'Read the invoice' })).toBeDisabled()
    await page.getByTestId('invoice-file').setInputFiles(await photo(page))
    await expect(page.getByAltText('Page 1')).toBeVisible()
    await page.getByRole('button', { name: 'Read the invoice' }).click()
    await expect(page.getByTestId('invoice-line')).toHaveCount(3)
    expect(sent).toBeGreaterThan(5000)
    await expect(page.getByTestId('invoice-totals')).toContainText('agrees with the invoice')
    await shot(page, 'invoice-2-review', true)
  })

  if (!ok) return
  await step(page, flow, 'nothing is saved while lines still need the owner', async () => {
    await expect(row(page, 'TEE BLK CTN')).toContainText('Ready')
    await expect(row(page, 'TEE BLK CTN')).toContainText(TEE)
    await expect(page.getByTestId('invoice-status')).toContainText('2 items need your attention')
    await expect(page.getByRole('button', { name: /^Add 3 items to stock/ })).toBeDisabled()
    expect(await orders(tok)).toBe(before)
    expect((await product(tok, TEE)).stockQtyMilli).toBe(tee.stockQtyMilli)
  })

  const added = await step(page, flow, 'the owner matches, corrects and adds', async () => {
    const second = row(page, 'CRMC MG WHT')
    await second.getByRole('button', { name: 'Choose a product' }).click()
    await second.getByLabel('Find the product').fill('ceramic mug')
    await second.getByRole('button', { name: new RegExp(MUG) }).click()
    await expect(second).toContainText(`Goes to ${MUG}`)
    const yes = second.getByRole('button', { name: 'Yes, this is right' })
    if (await yes.isVisible().catch(() => false)) await yes.click()

    // The paper says 12 but 10 came.
    const third = row(page, NEW)
    await third.getByRole('button', { name: 'Add as new' }).click()
    await third.getByLabel(/^How many/).fill('10')
    await expect(third).toContainText('Not finished') // no selling price yet
    await third.getByLabel(/Selling price/).fill('190')
    if (await third.getByRole('button', { name: 'Yes, this is right' }).isVisible().catch(() => false)) {
      await third.getByRole('button', { name: 'Yes, this is right' }).click()
    }
    await expect(page.getByTestId('invoice-status')).toContainText('Total cost')
    await shot(page, 'invoice-3-ready', true)
    await page.getByRole('button', { name: 'Add 3 items to stock' }).click()
    await expect(page.getByTestId('invoice-done')).toContainText(SUPPLIER)
    await shot(page, 'invoice-4-done')
  })

  if (!added) return
  await step(page, flow, 'stock, cost, the new product and the order are right', async () => {
    const t = await product(tok, TEE), m = await product(tok, MUG), n = await product(tok, NEW)
    expect(t.stockQtyMilli).toBe(tee.stockQtyMilli + 24000)
    expect(m.stockQtyMilli).toBe(mug.stockQtyMilli + 6000)
    expect(n).toMatchObject({ stockQtyMilli: 10000, costCents: 15000, priceCents: 19000 })
    const list = (await api(tok, 'GET', '/api/v1/purchase-orders')).body as any[]
    expect(list.length).toBe(before + 1)
    expect(list.find((o) => o.supplierName === SUPPLIER)).toMatchObject({ status: 'RECEIVED', subtotalCents: 810000 })
  })

  await step(page, flow, 'next time the wording is known, and the same invoice is questioned', async () => {
    await open(page, (r) => r.fulfill({ json: { data: { ...READING, lines: READING.lines.map((l) => ({ ...l, unsure: false })) } } }))
    await page.getByTestId('invoice-file').setInputFiles(await photo(page))
    await page.getByRole('button', { name: 'Read the invoice' }).click()
    for (const [paper, ours] of [['TEE BLK CTN', TEE], ['CRMC MG WHT', MUG], [NEW, NEW]]) {
      await expect(row(page, paper)).toContainText(`Goes to ${ours}`)
      await expect(row(page, paper)).toContainText('Ready')
    }
    await page.getByRole('button', { name: 'Add 3 items to stock' }).click()
    await expect(page.getByText('You may have added this invoice already')).toBeVisible()
    await page.waitForTimeout(400) // the box fades in
    await shot(page, 'invoice-5-same-again')
    await page.getByRole('button', { name: "Don't add" }).click()
    expect((await product(tok, TEE)).stockQtyMilli).toBe(tee.stockQtyMilli + 24000)
    expect(await orders(tok)).toBe(before + 1)
  })
  w.flush()
})

test('a bad photo is explained, and typing still works on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const tok = await signIn(page, 'admin')
  const mug = await product(tok, MUG)
  await step(page, flow, 'a photo that cannot be read says so', async () => {
    await open(page, (r) => r.fulfill({ status: 422, json: { error: 'No items could be read in that photo. Take it again in better light, or type the items in.' } }))
    await page.getByTestId('invoice-camera').setInputFiles(await photo(page))
    await shot(page, 'invoice-phone-1-photo')
    await page.getByRole('button', { name: 'Read the invoice' }).click()
    await expect(page.getByRole('alert')).toContainText('better light')
    await page.getByTestId('invoice-file').setInputFiles({ name: 'x.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('not a picture') })
    await expect(page.getByRole('alert')).toContainText('could not be opened')
  })
  await step(page, flow, 'items typed by hand are added the same way', async () => {
    await page.getByRole('button', { name: 'Type it in instead' }).click()
    await page.getByRole('combobox', { name: /^Supplier/ }).selectOption({ label: 'New supplier' })
    await page.getByLabel("New supplier's name").fill(`Typed ${RUN}`)
    const one = page.getByTestId('invoice-line').first()
    await one.getByLabel('Find the product').fill('ceramic mug')
    await one.getByRole('button', { name: new RegExp(MUG) }).click()
    await one.getByLabel(/^How many/).fill('3')
    await one.getByLabel(/^Price for each/).fill('300')
    const yes = one.getByRole('button', { name: 'Yes, this is right' })
    if (await yes.isVisible().catch(() => false)) await yes.click()
    await shot(page, 'invoice-phone-2-review')
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(over).toBeLessThanOrEqual(0)
    await page.getByRole('button', { name: 'Add 1 item to stock' }).click()
    await expect(page.getByTestId('invoice-done')).toBeVisible()
    expect((await product(tok, MUG)).stockQtyMilli).toBe(mug.stockQtyMilli + 3000)
  })
})

test('a cashier cannot reach it', async () => {
  const { token } = await loginToken(CREDS.cashier.username, CREDS.cashier.password)
  for (const [m, u] of [['GET', '/api/v1/stock-invoices/ready'], ['POST', '/api/v1/stock-invoices']]) {
    expect((await api(token, m, u, m === 'POST' ? {} : undefined)).status).toBe(403)
  }
})
