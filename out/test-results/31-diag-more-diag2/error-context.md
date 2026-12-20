# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: 31-diag-more.spec.ts >> diag2
- Location: specs/31-diag-more.spec.ts:15:1

# Error details

```
TimeoutError: locator.click: Timeout 15000ms exceeded.
Call log:
  - waiting for locator('a[href="/orders"]').first()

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
      - generic "Local time" [ref=f3e12]: 18:27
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
        - button "Quotes" [ref=f3e33]
        - button "Lay-by" [ref=f3e37]
      - group "Stock" [ref=f3e43]:
        - paragraph [aria-hidden] [ref=f3e44]: Stock
        - button "Inventory" [ref=f3e45]
        - button "Suppliers" [ref=f3e50]
        - button "Transfers" [ref=f3e56]
        - button "Design" [ref=f3e60]
      - group "Money" [ref=f3e67]:
        - paragraph [aria-hidden] [ref=f3e68]: Money
        - button "Shifts" [ref=f3e69]
        - button "M-Pesa check" [ref=f3e75]
        - button "Expenses" [ref=f3e79]
        - button "Books" [ref=f3e83]
        - button "Reports" [ref=f3e86]
      - group "People" [ref=f3e89]:
        - paragraph [aria-hidden] [ref=f3e90]: People
        - button "Customers" [ref=f3e91]
        - button "People" [ref=f3e96]
        - button "Time" [ref=f3e102]
        - button "Promotions" [ref=f3e106]
      - group "Settings and help" [ref=f3e110]:
        - button "Settings" [ref=f3e112]
        - button "Help" [ref=f3e117]
    - main [ref=f3e125]:
      - generic [ref=f3e127]:
        - heading "Settings" [level=1] [ref=f3e130]
        - generic [ref=f3e132]:
          - tablist [ref=f3e134]:
            - tab "Store" [selected] [ref=f3e135]
            - tab "Payments" [ref=f3e136]
            - tab "eTIMS" [ref=f3e137]
            - tab "Printer" [ref=f3e138]
            - tab "WhatsApp" [ref=f3e139]
            - tab "Team" [ref=f3e140]
            - tab "Add-ons" [ref=f3e141]
            - tab "System" [ref=f3e142]
            - tab "Audit log" [ref=f3e143]
          - generic [ref=f3e144]:
            - generic [ref=f3e146]:
              - paragraph [ref=f3e147]: Language
              - group "Language" [ref=f3e148]:
                - button "English" [pressed] [ref=f3e149]
                - button "Kiswahili" [ref=f3e150]
            - generic [ref=f3e151]:
              - generic [ref=f3e152]: Store name
              - textbox "Store name Printed on receipts and shown in the topbar" [ref=f3e153]: Mama Njeri Duka
              - generic [ref=f3e154]: Printed on receipts and shown in the topbar
            - generic [ref=f3e155]:
              - generic [ref=f3e156]: Store address
              - textbox "Store address" [ref=f3e157]: Shop 14, Kenyatta Market, Nairobi
            - generic [ref=f3e158]:
              - generic [ref=f3e159]: Store phone
              - textbox "Store phone" [active] [ref=f3e160]: 0700 000 000
            - generic [ref=f3e161]:
              - generic [ref=f3e162]:
                - generic [ref=f3e163]: Currency symbol
                - textbox "Currency symbol" [ref=f3e164]: KES
              - generic [ref=f3e165]:
                - generic [ref=f3e166]: Currency code
                - textbox "Currency code" [ref=f3e167]: KES
              - generic [ref=f3e168]:
                - generic [ref=f3e169]: VAT percent
                - textbox "VAT percent" [ref=f3e170]: "16"
              - generic [ref=f3e171]:
                - generic [ref=f3e172]: VAT mode
                - combobox "VAT mode" [ref=f3e173]:
                  - option "Included in prices" [selected]
                  - option "Added at checkout"
              - generic [ref=f3e174]:
                - generic [ref=f3e175]: Low-stock alert threshold
                - textbox "Low-stock alert threshold" [ref=f3e176]: "5"
              - generic [ref=f3e177]:
                - generic [ref=f3e178]: Cash-up limit (KES)
                - textbox "Cash-up limit (KES) A drawer over or short by more than this needs a supervisor's PIN. 0 means no limit." [ref=f3e179]: "0"
                - generic [ref=f3e180]: A drawer over or short by more than this needs a supervisor's PIN. 0 means no limit.
              - generic [ref=f3e181]:
                - generic [ref=f3e182]: Discount cap (%)
                - textbox "Discount cap (%) A discount bigger than this share of the sale needs a supervisor's PIN. A role can set a smaller cap. 0 means no cap." [ref=f3e183]: "0"
                - generic [ref=f3e184]: A discount bigger than this share of the sale needs a supervisor's PIN. A role can set a smaller cap. 0 means no cap.
              - generic [ref=f3e185]:
                - generic [ref=f3e186]: Write-off cap (KES)
                - textbox "Write-off cap (KES) Recording a loss worth more than this at cost needs a supervisor's PIN. 0 means no cap." [ref=f3e187]: "0"
                - generic [ref=f3e188]: Recording a loss worth more than this at cost needs a supervisor's PIN. 0 means no cap.
              - generic [ref=f3e189]:
                - generic [ref=f3e190]: Offline tab limit (KES)
                - textbox "Offline tab limit (KES) With no internet, a customer can take up to this much on their tab. The owner sees anything over it. 0 turns pay later off while offline." [ref=f3e191]: "2000"
                - generic [ref=f3e192]: With no internet, a customer can take up to this much on their tab. The owner sees anything over it. 0 turns pay later off while offline.
            - generic [ref=f3e193]:
              - generic [ref=f3e194]: Brand color
              - generic [ref=f3e195]:
                - textbox "Brand color picker" [ref=f3e196] [cursor=pointer]: "#0047ab"
                - textbox [ref=f3e197]: "#0047ab"
              - generic [ref=f3e198]: Buttons and highlights across the app
            - generic [ref=f3e199]:
              - generic [ref=f3e200]: Receipt footer
              - textbox "Receipt footer Printed at the bottom of every receipt" [ref=f3e201]: Asante! Karibu tena. Exchange within 7 days with this receipt.
              - generic [ref=f3e202]: Printed at the bottom of every receipt
            - generic [ref=f3e203]:
              - generic [ref=f3e204]: KRA PIN (eTIMS)
              - textbox "KRA PIN (eTIMS) Your business KRA PIN. Receipts print it and checkout can add the buyer's PIN. To send sales to KRA and print signed tax invoices, connect eTIMS in the eTIMS tab." [ref=f3e205]:
                - /placeholder: P051234567X
                - text: P051234567X
              - generic [ref=f3e206]: Your business KRA PIN. Receipts print it and checkout can add the buyer's PIN. To send sales to KRA and print signed tax invoices, connect eTIMS in the eTIMS tab.
            - generic [ref=f3e207]:
              - generic [ref=f3e208]: Brand logo
              - generic [ref=f3e209]:
                - img "Brand logo" [ref=f3e211]
                - generic [ref=f3e212]:
                  - button "Brand logo Brand logo Remove PNG or JPEG, 2 MB max. Shown on login and the topbar." [ref=f3e213]: Upload
                  - button "Remove" [ref=f3e214]
              - generic [ref=f3e215]: PNG or JPEG, 2 MB max. Shown on login and the topbar.
            - group "Modules" [ref=f3e216]:
              - paragraph [ref=f3e218]: Untick what your shop does not use. It leaves the menu for everyone here. Your records stay, and you can switch it back on at any time.
              - generic [ref=f3e219]:
                - generic [ref=f3e220]:
                  - checkbox "Quotes (print shops)" [checked] [ref=f3e221]
                  - text: Quotes (print shops)
                - generic [ref=f3e222]:
                  - checkbox "Design board (print shops)" [checked] [ref=f3e223]
                  - text: Design board (print shops)
                - generic [ref=f3e224]:
                  - checkbox "Lay-by" [checked] [ref=f3e225]
                  - text: Lay-by
                - generic [ref=f3e226]:
                  - checkbox "Stock transfers between shops" [checked] [ref=f3e227]
                  - text: Stock transfers between shops
                - generic [ref=f3e228]:
                  - checkbox "Promotions (SMS and WhatsApp offers)" [checked] [ref=f3e229]
                  - text: Promotions (SMS and WhatsApp offers)
                - generic [ref=f3e230]:
                  - checkbox "Time clock for staff" [checked] [ref=f3e231]
                  - text: Time clock for staff
                - generic [ref=f3e232]:
                  - checkbox "Books (accounting export)" [checked] [ref=f3e233]
                  - text: Books (accounting export)
            - generic [ref=f3e234]:
              - paragraph [ref=f3e235]: Reasons for cancelling a sale
              - paragraph [ref=f3e236]: The list cashiers pick from when cancelling a sale. Switched-off reasons stay on past sales but can't be chosen at the till. Changes reach every connected till.
              - table [ref=f3e238]:
                - rowgroup [ref=f3e239]:
                  - row [ref=f3e240]:
                    - columnheader "Reason" [ref=f3e241]
                    - columnheader "Status" [ref=f3e242]
                    - columnheader [ref=f3e243]
                - rowgroup [ref=f3e244]:
                  - row [ref=f3e245]:
                    - cell "Wrong item" [ref=f3e246]
                    - cell "Active" [ref=f3e247]
                    - cell [ref=f3e250]:
                      - generic [ref=f3e251]:
                        - button "Rename" [ref=f3e252]
                        - button "Hide" [ref=f3e253]
                  - row [ref=f3e254]:
                    - cell "Customer changed mind" [ref=f3e255]
                    - cell "Active" [ref=f3e256]
                    - cell [ref=f3e259]:
                      - generic [ref=f3e260]:
                        - button "Rename" [ref=f3e261]
                        - button "Hide" [ref=f3e262]
                  - row [ref=f3e263]:
                    - cell "Duplicate order" [ref=f3e264]
                    - cell "Active" [ref=f3e265]
                    - cell [ref=f3e268]:
                      - generic [ref=f3e269]:
                        - button "Rename" [ref=f3e270]
                        - button "Hide" [ref=f3e271]
                  - row [ref=f3e272]:
                    - cell "Price dispute" [ref=f3e273]
                    - cell "Active" [ref=f3e274]
                    - cell [ref=f3e277]:
                      - generic [ref=f3e278]:
                        - button "Rename" [ref=f3e279]
                        - button "Hide" [ref=f3e280]
                  - row [ref=f3e281]:
                    - cell "Out of stock" [ref=f3e282]
                    - cell "Active" [ref=f3e283]
                    - cell [ref=f3e286]:
                      - generic [ref=f3e287]:
                        - button "Rename" [ref=f3e288]
                        - button "Hide" [ref=f3e289]
                  - row [ref=f3e290]:
                    - cell "Training / test" [ref=f3e291]
                    - cell "Active" [ref=f3e292]
                    - cell [ref=f3e295]:
                      - generic [ref=f3e296]:
                        - button "Rename" [ref=f3e297]
                        - button "Hide" [ref=f3e298]
              - generic [ref=f3e299]:
                - textbox "New void reason" [ref=f3e300]:
                  - /placeholder: e.g. Wrong item scanned, Customer changed mind…
                - button "Add reason" [disabled]
            - group [ref=f3e301]:
              - generic "Advanced" [ref=f3e302] [cursor=pointer]
          - generic [ref=f3e303]:
            - status [ref=f3e304]: You have unsaved changes.
            - button "Save changes" [ref=f3e305]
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
  18 |   await page.setViewportSize({ width: 1366, height: 3200 })
  19 |   await page.goto('/settings'); await page.waitForLoadState('networkidle')
  20 |   for (const t of ['Store', 'Payments', 'eTIMS', 'Printer', 'WhatsApp', 'Team', 'Add-ons', 'System']) {
  21 |     await page.getByRole('tab', { name: t, exact: true }).click().catch(() => undefined)
  22 |     await page.waitForTimeout(1200)
  23 |     await page.screenshot({ path: path.join(D, `tall-${t.replace(/\W+/g, '')}.png`) })
  24 |   }
  25 |   await page.setViewportSize({ width: 390, height: 3200 })
  26 |   await page.goto('/settings'); await page.waitForLoadState('networkidle'); await page.waitForTimeout(800)
  27 |   await page.screenshot({ path: path.join(D, 'tall-Store-phone.png') })
  28 |   await page.setViewportSize({ width: 1366, height: 768 })
  29 | 
  30 |   // Leaving Settings with an unsaved change.
  31 |   await page.goto('/settings'); await page.waitForLoadState('networkidle')
  32 |   await page.getByLabel('Store phone').fill('0700 000 000')
  33 |   let dialog = ''
  34 |   page.once('dialog', (d) => { dialog = d.message(); d.dismiss().catch(() => undefined) })
> 35 |   await page.locator('a[href="/orders"]').first().click()
     |                                                   ^ TimeoutError: locator.click: Timeout 15000ms exceeded.
  36 |   await page.waitForTimeout(1000)
  37 |   await page.goto('/settings'); await page.waitForLoadState('networkidle')
  38 |   note('settings', 'leave with unsaved change', { dialog, phoneAfterComingBack: await page.getByLabel('Store phone').inputValue() })
  39 | 
  40 |   // A sale, then a return through the screen: what does the customer get?
  41 |   const prods = list((await api(tok, 'GET', '/api/v1/products')).body, 'products')
  42 |   const tee = prods.find((p: any) => p.sku === 'TS-001')
  43 |   const sale = await api(tok, 'POST', '/api/v1/orders/checkout', { items: [{ productId: tee.id, qtyMilli: 2000 }], paymentMethod: 'cash' })
  44 |   await page.goto('/orders'); await page.waitForLoadState('networkidle')
  45 |   await page.getByLabel('Search orders').fill(sale.body.number); await page.getByLabel('Search orders').press('Enter')
  46 |   await page.waitForTimeout(800)
  47 |   await page.getByRole('button', { name: /Return/ }).first().click()
  48 |   await page.waitForTimeout(800)
  49 |   await page.screenshot({ path: path.join(D, 'return-modal.png') })
  50 |   const qty = page.getByRole('dialog').locator('input').first()
  51 |   await qty.fill('1').catch(() => undefined)
  52 |   const reason = page.getByRole('dialog').getByLabel(/reason/i).first()
  53 |   if (await reason.isVisible().catch(() => false)) {
  54 |     const tag = await reason.evaluate((e) => e.tagName)
  55 |     if (tag === 'SELECT') await reason.selectOption({ index: 1 }).catch(() => undefined)
  56 |     else await reason.fill('Wrong size').catch(() => undefined)
  57 |   }
  58 |   await page.screenshot({ path: path.join(D, 'return-filled.png') })
  59 |   await page.getByRole('button', { name: /^Refund/ }).click().catch((e) => note('return', 'refund click failed', { e: String(e).slice(0, 200) }))
  60 |   await page.waitForTimeout(1500)
  61 |   await page.screenshot({ path: path.join(D, 'return-after.png') })
  62 |   note('return', 'after refund', { dialogs: await page.getByRole('dialog').count(), buttons: (await page.locator('button:visible').allInnerTexts()).slice(-12) })
  63 |   await page.getByRole('tab', { name: /Returns/ }).click().catch(() => undefined)
  64 |   await page.waitForTimeout(800)
  65 |   await page.screenshot({ path: path.join(D, 'returns-list.png') })
  66 |   await page.getByRole('button', { name: 'View' }).first().click().catch(() => undefined)
  67 |   await page.waitForTimeout(800)
  68 |   await page.screenshot({ path: path.join(D, 'original-order-after-return.png') })
  69 | 
  70 |   // Lay-by: open with a deposit, pay an instalment.
  71 |   const cust = await api(tok, 'POST', '/api/v1/customers', { name: 'Njoki Wambui', phone: '0711222333' })
  72 |   const lb = await api(tok, 'POST', '/api/v1/laybys', { customerId: cust.body?.id, items: [{ productId: tee.id, qtyMilli: 1000 }], depositCents: 20000, method: 'cash' })
  73 |   note('layby', 'create', { status: lb.status, body: lb.ok ? { id: lb.body?.id, number: lb.body?.number } : lb.body })
  74 |   await page.goto('/laybys'); await page.waitForLoadState('networkidle'); await page.waitForTimeout(600)
  75 |   await page.screenshot({ path: path.join(D, 'laybys.png') })
  76 |   const pay = page.getByRole('button', { name: /^(Pay|Take payment|Add payment)/ }).first()
  77 |   if (await pay.isVisible().catch(() => false)) {
  78 |     await pay.click(); await page.waitForTimeout(700)
  79 |     await page.screenshot({ path: path.join(D, 'layby-pay-modal.png') })
  80 |     const amt = page.getByRole('dialog').locator('input').first()
  81 |     await amt.fill('100').catch(() => undefined)
  82 |     await page.getByRole('dialog').getByRole('button').last().click().catch(() => undefined)
  83 |     await page.waitForTimeout(1500)
  84 |     await page.screenshot({ path: path.join(D, 'layby-after-payment.png') })
  85 |   } else note('layby', 'no pay button found')
  86 | })
  87 | 
```