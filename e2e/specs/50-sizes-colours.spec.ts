import { test, expect, Page } from '@playwright/test'
import { CREDS, api, finding, loginToken, shot, signIn } from './helpers'

// v1.19 sizes and colours, end to end on the real binary: the owner adds a
// shirt in two colours and three sizes, the till asks which one, only that
// one's stock moves, and the receipt names it.

let tok = ''
const NAME = 'Linen shirt E2E'

async function rows(name = NAME): Promise<any[]> {
  const r = await api(tok, 'GET', `/api/v1/products?search=${encodeURIComponent(name)}`)
  return (r.body as any[]).filter((p) => p.variantName === name)
}
const stock = async (colour: string, size: string) =>
  (await rows()).find((p) => p.variantColour === colour && p.variantSize === size)?.stockQtyMilli

async function sell(page: Page) {
  await page.goto('/')
  await page.waitForLoadState('networkidle').catch(() => undefined)
  const clear = page.getByTitle('Clear cart')
  if (await clear.isVisible() && await clear.isEnabled()) await clear.click()
}

test.describe.serial('sizes and colours', () => {
  test.beforeAll(async () => { tok = (await loginToken(CREDS.admin.username, CREDS.admin.password)).token })

  test('add a product that comes in sizes and colours', async ({ page }) => {
    await signIn(page, 'admin')
    await page.goto('/inventory')
    await page.getByRole('button', { name: 'Product', exact: true }).click()
    const dlg = page.getByRole('dialog').first()
    await dlg.getByLabel('Name', { exact: true }).fill(NAME)
    await dlg.getByLabel('Selling price', { exact: true }).fill('1500')
    await dlg.getByLabel('Comes in sizes or colours').check()
    await expect(dlg.getByLabel('Item code')).toHaveCount(0)
    await dlg.getByLabel('Sizes', { exact: true }).fill('S, M, L')
    await dlg.getByLabel('Sizes', { exact: true }).press('Enter')
    await dlg.getByRole('button', { name: 'White', exact: true }).click()
    await dlg.getByRole('button', { name: 'Blue', exact: true }).click()
    await expect(dlg.getByText('6 sizes and colours')).toBeVisible()
    await dlg.getByRole('textbox', { name: 'Same stock for all' }).fill('5')
    await dlg.getByRole('button', { name: 'Same stock for all' }).click()
    await dlg.getByLabel('Stock of Blue, L').fill('1')
    await dlg.getByLabel('Price of Blue, L').fill('1700')
    await dlg.getByLabel('Barcode of White, M').fill('777000111')
    await dlg.getByRole('button', { name: 'Leave out White, S' }).click()
    await shot(page, 'variants-new-product')
    await dlg.getByRole('button', { name: 'Create product' }).click()
    await expect(dlg).toHaveCount(0)

    const made = await rows()
    expect(made.map((p) => p.name).sort()).toEqual(
      ['Blue, L', 'Blue, M', 'Blue, S', 'White, L', 'White, M'].map((x) => `${NAME} (${x})`))
    expect(new Set(made.map((p) => p.sku)).size).toBe(5)
    expect(made.find((p) => p.variantSize === 'L' && p.variantColour === 'Blue')).toMatchObject({ priceCents: 170000, stockQtyMilli: 1000 })

    // Inventory shows one line that opens.
    await page.getByRole('button', { name: `Show the sizes and colours of ${NAME}` }).click()
    await expect(page.getByText('White, M', { exact: true })).toBeVisible()
    await shot(page, 'variants-inventory')
  })

  test('sell one size and colour, change it in the cart, and see it on the receipt', async ({ page }) => {
    await signIn(page, 'admin')
    await sell(page)
    const tile = page.getByRole('button', { name: `Choose size or colour of ${NAME}` })
    await expect(tile).toHaveCount(1)
    await tile.scrollIntoViewIfNeeded()
    await shot(page, 'variants-tile')
    await tile.click()
    const pick = page.getByTestId('variant-picker')
    await pick.getByRole('button', { name: 'White', exact: true }).click()
    await expect(pick.getByRole('button', { name: `Add ${NAME} (White, S) to cart` })).toHaveCount(0)
    await shot(page, 'variants-picker')
    await pick.getByRole('button', { name: `Add ${NAME} (White, L) to cart` }).click()
    await expect(pick).toHaveCount(0)

    // The customer takes the blue one instead; then a white M by barcode.
    const swap = page.getByLabel(`Size and colour of ${NAME}`).first()
    await swap.selectOption({ label: 'Blue, L' })
    const s = page.getByPlaceholder(/Scan barcode/)
    await s.fill('777000111'); await s.press('Enter')
    await expect(page.getByLabel(`Size and colour of ${NAME}`)).toHaveCount(2)
    await shot(page, 'variants-cart')

    // The last blue L is in the cart, so it can't be added again.
    await tile.click()
    await pick.getByRole('button', { name: 'Blue', exact: true }).click()
    await expect(pick.getByRole('button', { name: `Add ${NAME} (Blue, L) to cart` })).toBeDisabled()
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: /^Charge/ }).first().click()
    await page.locator('button[aria-pressed]').filter({ hasText: 'Cash' }).first().click()
    await page.getByLabel('Cash received').fill('4000')
    await page.getByRole('button', { name: /^Take cash/ }).click()
    await expect(page.getByText(/^Receipt ORD/).first()).toBeVisible({ timeout: 15000 })
    const receipt = page.getByRole('dialog').last()
    await expect(receipt.getByText(`${NAME} (Blue, L)`).first()).toBeVisible()
    await expect(receipt.getByText(`${NAME} (White, M)`).first()).toBeVisible()
    await shot(page, 'variants-receipt')

    expect(await stock('Blue', 'L')).toBe(0)
    expect(await stock('White', 'M')).toBe(4000)
    expect(await stock('White', 'L')).toBe(5000)
    const o = (await api(tok, 'GET', '/api/v1/orders?limit=1')).body
    const order = (Array.isArray(o) ? o : o.orders ?? o.items)[0]
    expect(order.totalCents).toBe(170000 + 150000)
    finding('pass', 'variants', 'sold Blue L and White M; only their stock moved')
  })

  test('add a colour later, and turn an ordinary product into sizes', async ({ page }) => {
    await signIn(page, 'admin')
    await page.goto('/inventory')
    await page.getByPlaceholder(/Search name, item code/).fill(NAME)
    await page.getByRole('button', { name: 'Add sizes or colours' }).click()
    const dlg = page.getByRole('dialog').first()
    // White S was never stocked: it is offered, not added.
    await expect(dlg.getByText('Left out, tap to add:')).toBeVisible()
    await dlg.getByRole('button', { name: 'Green', exact: true }).click()
    await expect(dlg.getByText('3 to add')).toBeVisible()
    await dlg.getByLabel('Stock of Green, S').fill('2')
    await shot(page, 'variants-add-colour')
    await dlg.getByRole('button', { name: 'Save sizes and colours' }).click()
    await expect(dlg).toHaveCount(0)
    expect((await rows()).length).toBe(8)
    expect(await stock('Green', 'S')).toBe(2000)
    expect(await stock('White', 'L')).toBe(5000)

    const plain = 'Rubber shoes E2E'
    const made = await api(tok, 'POST', '/api/v1/products', { name: plain, priceCents: 80000, stockQtyMilli: 7000, trackStock: true })
    expect(made.status).toBe(201)
    await page.reload()
    await page.getByPlaceholder(/Search name, item code/).fill(plain)
    await page.getByRole('button', { name: `More actions for ${plain}` }).click()
    await page.getByRole('menuitem', { name: /Add sizes or colours/ }).click()
    await dlg.getByLabel('Its size').fill('40')
    await dlg.getByLabel('Sizes', { exact: true }).fill('40-42')
    await dlg.getByLabel('Sizes', { exact: true }).press('Enter')
    await expect(dlg.getByText('2 to add')).toBeVisible()
    await shot(page, 'variants-convert')
    await dlg.getByRole('button', { name: 'Save sizes and colours' }).click()
    await expect(dlg).toHaveCount(0)
    const shoes = await rows(plain)
    expect(shoes.map((p) => `${p.name}=${p.stockQtyMilli}`).sort()).toEqual([
      `${plain} (size 40)=7000`, `${plain} (size 41)=0`, `${plain} (size 42)=0`])
    expect(shoes.find((p) => p.variantSize === '40').id).toBe(made.body.id)
  })

  test('phone: the picker fits and sells', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await signIn(page, 'cashier')
    await sell(page)
    await page.getByRole('button', { name: `Choose size or colour of ${NAME}` }).click()
    const pick = page.getByTestId('variant-picker')
    await expect(pick).toBeVisible()
    await shot(page, 'variants-phone')
    await pick.getByRole('button', { name: 'White', exact: true }).click()
    await pick.getByRole('button', { name: `Add ${NAME} (White, L) to cart` }).click()
    await expect(page.getByTestId('charge-bar')).toContainText('1,500')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })
})
