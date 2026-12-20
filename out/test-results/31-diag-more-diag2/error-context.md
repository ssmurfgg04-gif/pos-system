# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: 31-diag-more.spec.ts >> diag2
- Location: specs/31-diag-more.spec.ts:15:1

# Error details

```
ReferenceError: tee is not defined
```

# Page snapshot

```yaml
- generic [ref=f3e3]:
  - banner [ref=f3e4]:
    - generic [ref=f3e5]:
      - img "Mama Njeri Duka" [ref=f3e6]
      - paragraph [ref=f3e7]: Mama Njeri Duka
    - textbox "Search products" [ref=f3e10]:
      - /placeholder: Search products…
    - generic [ref=f3e11]:
      - generic "Local time" [ref=f3e12]: 18:30
      - generic [ref=f3e13]:
        - generic [ref=f3e14]: System Admin
        - generic [ref=f3e15]: Admin
      - button "Log out" [ref=f3e16]
  - generic [ref=f3e20]:
    - navigation "Main" [ref=f3e21]:
      - group "Sell" [ref=f3e22]:
        - paragraph [aria-hidden] [ref=f3e23]: Sell
        - button "Sell" [ref=f3e24]
        - button "Orders" [ref=f3e30]
        - button "Quotes" [ref=f3e34]
        - button "Lay-by" [ref=f3e38]
      - group "Stock" [ref=f3e44]:
        - paragraph [aria-hidden] [ref=f3e45]: Stock
        - button "Inventory" [ref=f3e46]
        - button "Suppliers" [ref=f3e51]
        - button "Transfers" [ref=f3e57]
        - button "Design" [ref=f3e61]
      - group "Money" [ref=f3e68]:
        - paragraph [aria-hidden] [ref=f3e69]: Money
        - button "Shifts" [ref=f3e70]
        - button "M-Pesa check" [ref=f3e76]
        - button "Expenses" [ref=f3e80]
        - button "Books" [ref=f3e84]
        - button "Reports" [ref=f3e87]
      - group "People" [ref=f3e90]:
        - paragraph [aria-hidden] [ref=f3e91]: People
        - button "Customers" [ref=f3e92]
        - button "People" [ref=f3e97]
        - button "Time" [ref=f3e103]
        - button "Promotions" [ref=f3e107]
      - group "Settings and help" [ref=f3e111]:
        - button "Settings" [ref=f3e113]
        - button "Help" [ref=f3e117]
    - main [ref=f3e125]:
      - generic [ref=f3e127]:
        - generic [ref=f3e129]:
          - heading "Orders" [level=1] [ref=f3e130]
          - paragraph [ref=f3e131]: 1 shown
        - generic [ref=f3e133]:
          - tablist [ref=f3e135]:
            - tab "All" [ref=f3e136]
            - tab "Paid" [ref=f3e137]
            - tab "Not paid yet" [ref=f3e138]
            - tab "Cancelled" [ref=f3e139]
            - tab "Returns" [active] [selected] [ref=f3e140]
          - table [ref=f3e145]:
            - rowgroup [ref=f3e146]:
              - row [ref=f3e147]:
                - columnheader "Number" [ref=f3e148]
                - columnheader "Created" [ref=f3e149]
                - columnheader "Order" [ref=f3e150]
                - columnheader "Total" [ref=f3e151]
                - columnheader "Method" [ref=f3e152]
                - columnheader "By" [ref=f3e153]
                - columnheader "Reason" [ref=f3e154]
            - rowgroup [ref=f3e155]:
              - row [ref=f3e156]:
                - cell "RET-202612200002" [ref=f3e157]
                - cell "20 Dec 2026, 18:30" [ref=f3e158]
                - cell "ORD202612200001" [ref=f3e159]
                - cell "550.00" [ref=f3e160]
                - cell "Cash" [ref=f3e161]
                - cell "admin" [ref=f3e166]
                - cell "Wrong size" [ref=f3e167]
```

# Test source

```ts
  1  | // Diagnosis run 2: full-height Settings tabs, the return flow end to end,
  2  | // lay-by and tab payments, and leaving Settings with unsaved changes.
  3  | import { test } from '@playwright/test'
  4  | import fs from 'node:fs'
  5  | import path from 'node:path'
  6  | import { OUT, CREDS, signIn, loginToken, api } from './helpers'
  7  | 
  8  | test.skip(!process.env.DIAG, 'diagnosis run only')
  9  | test.setTimeout(400_000)
  10 | const D = path.join(OUT, 'diag2'); fs.mkdirSync(D, { recursive: true })
  11 | const note = (area: string, what: string, extra: Record<string, unknown> = {}) =>
  12 |   fs.appendFileSync(path.join(D, 'notes.jsonl'), JSON.stringify({ area, what, ...extra }) + '\n')
  13 | const list = (b: any, k: string) => (Array.isArray(b) ? b : b?.[k] || b?.items || [])
  14 | 
  15 | test('diag2', async ({ page }) => {
  16 |   const tok = (await loginToken(CREDS.admin.username, CREDS.admin.password)).token
  17 |   await signIn(page, 'admin')
  18 |   // Leaving Settings with an unsaved change.
  19 |   await page.goto('/settings'); await page.waitForLoadState('networkidle')
  20 |   await page.getByLabel('Store phone').fill('0700 000 000')
  21 |   let dialog = ''
  22 |   page.once('dialog', (d) => { dialog = d.message(); d.dismiss().catch(() => undefined) })
  23 |   await page.getByRole('button', { name: 'Orders', exact: true }).first().click()
  24 |   await page.waitForTimeout(1000)
  25 |   await page.goto('/settings'); await page.waitForLoadState('networkidle')
  26 |   note('settings', 'leave with unsaved change', { dialog, phoneAfterComingBack: await page.getByLabel('Store phone').inputValue() })
  27 | 
  28 |   try {
  29 |   // A sale, then a return through the screen: what does the customer get?
  30 |   const prods = list((await api(tok, 'GET', '/api/v1/products')).body, 'products')
  31 |   const tee = prods.find((p: any) => p.sku === 'TS-001')
  32 |   const sale = await api(tok, 'POST', '/api/v1/orders/checkout', { items: [{ productId: tee.id, qtyMilli: 2000 }], paymentMethod: 'cash' })
  33 |   await page.goto('/orders'); await page.waitForLoadState('networkidle')
  34 |   await page.getByLabel('Search orders').fill(sale.body.number); await page.getByLabel('Search orders').press('Enter')
  35 |   await page.waitForTimeout(800)
  36 |   await page.getByRole('button', { name: /Return/ }).first().click()
  37 |   await page.waitForTimeout(800)
  38 |   await page.screenshot({ path: path.join(D, 'return-modal.png') })
  39 |   const qty = page.getByRole('dialog').locator('input').first()
  40 |   await qty.fill('1').catch(() => undefined)
  41 |   const reason = page.getByRole('dialog').getByLabel(/reason/i).first()
  42 |   if (await reason.isVisible().catch(() => false)) {
  43 |     const tag = await reason.evaluate((e) => e.tagName)
  44 |     if (tag === 'SELECT') await reason.selectOption({ index: 1 }).catch(() => undefined)
  45 |     else await reason.fill('Wrong size').catch(() => undefined)
  46 |   }
  47 |   await page.screenshot({ path: path.join(D, 'return-filled.png') })
  48 |   await page.getByRole('button', { name: /^Refund/ }).click().catch((e) => note('return', 'refund click failed', { e: String(e).slice(0, 200) }))
  49 |   await page.waitForTimeout(1500)
  50 |   await page.screenshot({ path: path.join(D, 'return-after.png') })
  51 |   note('return', 'after refund', { dialogs: await page.getByRole('dialog').count(), buttons: (await page.locator('button:visible').allInnerTexts()).slice(-12) })
  52 |   await page.getByRole('tab', { name: /Returns/ }).click().catch(() => undefined)
  53 |   await page.waitForTimeout(800)
  54 |   await page.screenshot({ path: path.join(D, 'returns-list.png') })
  55 |   await page.getByRole('button', { name: 'View' }).first().click().catch(() => undefined)
  56 |   await page.waitForTimeout(800)
  57 |   await page.screenshot({ path: path.join(D, 'original-order-after-return.png') })
  58 | 
  59 |   } catch (e: any) { note('return', 'failed', { e: String(e?.message || e).slice(0, 300) }); await page.screenshot({ path: path.join(D, 'return-FAIL.png') }) }
  60 | 
  61 |   // Lay-by: open with a deposit, pay an instalment.
  62 |   const cust = await api(tok, 'POST', '/api/v1/customers', { name: 'Njoki Wambui', phone: '0711222333' })
> 63 |   const lb = await api(tok, 'POST', '/api/v1/laybys', { customerId: cust.body?.id, items: [{ productId: tee.id, qtyMilli: 1000 }], depositCents: 20000, method: 'cash' })
     |                                                                                                         ^ ReferenceError: tee is not defined
  64 |   note('layby', 'create', { status: lb.status, body: lb.ok ? { id: lb.body?.id, number: lb.body?.number } : lb.body })
  65 |   await page.goto('/laybys'); await page.waitForLoadState('networkidle'); await page.waitForTimeout(600)
  66 |   await page.screenshot({ path: path.join(D, 'laybys.png') })
  67 |   const pay = page.getByRole('button', { name: /^(Pay|Take payment|Add payment)/ }).first()
  68 |   if (await pay.isVisible().catch(() => false)) {
  69 |     await pay.click(); await page.waitForTimeout(700)
  70 |     await page.screenshot({ path: path.join(D, 'layby-pay-modal.png') })
  71 |     const amt = page.getByRole('dialog').locator('input').first()
  72 |     await amt.fill('100').catch(() => undefined)
  73 |     await page.getByRole('dialog').getByRole('button').last().click().catch(() => undefined)
  74 |     await page.waitForTimeout(1500)
  75 |     await page.screenshot({ path: path.join(D, 'layby-after-payment.png') })
  76 |   } else note('layby', 'no pay button found')
  77 | })
  78 | 
```