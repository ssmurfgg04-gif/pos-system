# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: 50-sizes-colours.spec.ts >> sizes and colours >> add a product that comes in sizes and colours
- Location: specs/50-sizes-colours.spec.ts:28:3

# Error details

```
Error: locator.fill: Error: strict mode violation: getByRole('dialog').first().getByLabel('Selling price') resolved to 2 elements:
    1) <input value="" inputmode="decimal" class="w-full min-h-11 px-3 bg-surface border border-line-strong rounded-input text-ink placeholder:text-ink-subtle focus:outline-none focus-visible:outline-2 focus-visible:outline-brand focus-visible:-outline-offset-0 disabled:bg-surface-muted tabular text-right "/> aka getByRole('textbox', { name: 'Selling price', exact: true })
    2) <input value="" inputmode="decimal" class="w-full min-h-11 px-3 bg-surface border border-line-strong rounded-input text-ink placeholder:text-ink-subtle focus:outline-none focus-visible:outline-2 focus-visible:outline-brand focus-visible:-outline-offset-0 disabled:bg-surface-muted tabular text-right "/> aka getByRole('textbox', { name: 'Buying price No buying price' })

Call log:
  - waiting for getByRole('dialog').first().getByLabel('Selling price')

```

# Page snapshot

```yaml
- generic [ref=f1e3]:
  - banner [ref=f1e4]:
    - generic [ref=f1e5]:
      - generic [ref=f1e6]: LedgerPOS
      - paragraph [ref=f1e7]: Mama Njeri Duka
    - textbox "Search products" [ref=f1e10]:
      - /placeholder: Search products…
    - generic [ref=f1e11]:
      - generic "Local time" [ref=f1e12]: 21:27
      - generic [ref=f1e13]:
        - generic [ref=f1e14]: System Admin
        - generic [ref=f1e15]: Admin
      - button "Log out" [ref=f1e16]
  - generic [ref=f1e20]:
    - navigation "Main" [ref=f1e21]:
      - group "Sell" [ref=f1e22]:
        - paragraph [aria-hidden] [ref=f1e23]: Sell
        - button "Sell" [ref=f1e24]
        - button "Orders" [ref=f1e30]
        - button "Quotes" [ref=f1e33]
        - button "Lay-by" [ref=f1e37]
      - group "Stock" [ref=f1e43]:
        - paragraph [aria-hidden] [ref=f1e44]: Stock
        - button "Inventory" [ref=f1e45]
        - button "Suppliers" [ref=f1e51]
        - button "Transfers" [ref=f1e57]
        - button "Design" [ref=f1e61]
      - group "Money" [ref=f1e68]:
        - paragraph [aria-hidden] [ref=f1e69]: Money
        - button "Shifts" [ref=f1e70]
        - button "M-Pesa check" [ref=f1e76]
        - button "Expenses" [ref=f1e80]
        - button "Books" [ref=f1e84]
        - button "Reports" [ref=f1e87]
      - group "People" [ref=f1e90]:
        - paragraph [aria-hidden] [ref=f1e91]: People
        - button "Customers" [ref=f1e92]
        - button "People" [ref=f1e97]
        - button "Time" [ref=f1e103]
        - button "Promotions" [ref=f1e107]
      - group "Settings and help" [ref=f1e111]:
        - button "Settings" [ref=f1e113]
        - button "Help" [ref=f1e117]
    - main [ref=f1e125]:
      - generic [ref=f1e127]:
        - generic [ref=f1e128]:
          - generic [ref=f1e129]:
            - heading "Inventory" [level=1] [ref=f1e130]
            - paragraph [ref=f1e131]: 15 active products
          - generic [ref=f1e132]:
            - button "Print labels" [disabled]
            - button [ref=f1e134]: Import CSV
            - button "Export" [ref=f1e138]
            - button "Product" [ref=f1e142]
        - generic [ref=f1e145]:
          - generic [ref=f1e146]:
            - tablist [ref=f1e147]:
              - tab "Products" [selected] [ref=f1e148]
              - tab "Categories" [ref=f1e149]
              - tab "Stock count" [ref=f1e150]
            - generic [ref=f1e151]:
              - textbox "Search products" [ref=f1e152]:
                - /placeholder: Search name, item code or barcode
              - combobox "Category" [ref=f1e154]:
                - option "All categories" [selected]
                - option "T-Shirts"
                - option "Mugs & Bottles"
                - option "Accessories"
                - option "Services"
            - generic [ref=f1e155] [cursor=pointer]:
              - checkbox "Show archived (0)" [ref=f1e156]
              - text: Show archived (0)
          - table [ref=f1e158]:
            - rowgroup [ref=f1e159]:
              - row [ref=f1e160]:
                - columnheader "Select all products for label printing" [ref=f1e161]:
                  - checkbox "Select all products for label printing" [ref=f1e162]
                - columnheader "Product" [ref=f1e163]
                - columnheader "Category" [ref=f1e164]
                - columnheader "Price" [ref=f1e165]
                - columnheader "Stock" [ref=f1e166]
                - columnheader [ref=f1e167]
            - rowgroup [ref=f1e168]:
              - row [ref=f1e169]:
                - cell [ref=f1e170]:
                  - checkbox "Select Artwork & Branding Setup for label printing" [ref=f1e171]
                - cell [ref=f1e172]:
                  - generic [ref=f1e175]:
                    - paragraph [ref=f1e176]: Artwork & Branding Setup
                    - paragraph [ref=f1e177]: SV-002
                - cell "Services" [ref=f1e178]
                - cell "1,000.00" [ref=f1e179]
                - cell "service" [ref=f1e180]
                - cell [ref=f1e181]:
                  - generic [ref=f1e182]:
                    - button "Edit" [ref=f1e183]
                    - button "More actions for Artwork & Branding Setup" [ref=f1e187]: More
              - row [ref=f1e192]:
                - cell [ref=f1e193]:
                  - checkbox "Select Canvas Tote Bag for label printing" [ref=f1e194]
                - cell [ref=f1e195]:
                  - generic [ref=f1e198]:
                    - paragraph [ref=f1e199]: Canvas Tote Bag
                    - paragraph [ref=f1e200]: AC-003 · 4001234500103
                - cell "Accessories" [ref=f1e201]
                - cell "550.00" [ref=f1e202]
                - cell "30 pc" [ref=f1e203]:
                  - generic "Low-stock alert at 10 pc (product setting)" [ref=f1e204]: 30 pc
                - cell [ref=f1e205]:
                  - generic [ref=f1e206]:
                    - button "Edit" [ref=f1e207]
                    - button "More actions for Canvas Tote Bag" [ref=f1e211]: More
              - row [ref=f1e216]:
                - cell [ref=f1e217]:
                  - checkbox "Select Ceramic Mug, 11oz for label printing" [ref=f1e218]
                - cell [ref=f1e219]:
                  - generic [ref=f1e222]:
                    - paragraph [ref=f1e223]: Ceramic Mug, 11oz
                    - paragraph [ref=f1e224]: MG-001 · 4001234500059
                - cell "Mugs & Bottles" [ref=f1e225]
                - cell "450.00" [ref=f1e226]
                - cell "45 pc" [ref=f1e227]:
                  - generic "Low-stock alert at 10 pc (product setting)" [ref=f1e228]: 45 pc
                - cell [ref=f1e229]:
                  - generic [ref=f1e230]:
                    - button "Edit" [ref=f1e231]
                    - button "More actions for Ceramic Mug, 11oz" [ref=f1e235]: More
              - row [ref=f1e240]:
                - cell [ref=f1e241]:
                  - checkbox "Select Classic Cotton Tee, Black for label printing" [ref=f1e242]
                - cell [ref=f1e243]:
                  - generic [ref=f1e246]:
                    - paragraph [ref=f1e247]: Classic Cotton Tee, Black
                    - paragraph [ref=f1e248]: TS-001 · 4001234500011
                - cell "T-Shirts" [ref=f1e249]
                - cell "550.00" [ref=f1e250]
                - cell "38 pc" [ref=f1e251]:
                  - generic "Low-stock alert at 10 pc (product setting)" [ref=f1e252]: 38 pc
                - cell [ref=f1e253]:
                  - generic [ref=f1e254]:
                    - button "Edit" [ref=f1e255]
                    - button "More actions for Classic Cotton Tee, Black" [ref=f1e259]: More
              - row [ref=f1e264]:
                - cell [ref=f1e265]:
                  - checkbox "Select Classic Cotton Tee, White for label printing" [ref=f1e266]
                - cell [ref=f1e267]:
                  - generic [ref=f1e270]:
                    - paragraph [ref=f1e271]: Classic Cotton Tee, White
                    - paragraph [ref=f1e272]: TS-002 · 4001234500028
                - cell "T-Shirts" [ref=f1e273]
                - cell "550.00" [ref=f1e274]
                - cell "35 pc" [ref=f1e275]:
                  - generic "Low-stock alert at 10 pc (product setting)" [ref=f1e276]: 35 pc
                - cell [ref=f1e277]:
                  - generic [ref=f1e278]:
                    - button "Edit" [ref=f1e279]
                    - button "More actions for Classic Cotton Tee, White" [ref=f1e283]: More
              - row [ref=f1e288]:
                - cell [ref=f1e289]:
                  - checkbox "Select Cooking Oil, per litre for label printing" [ref=f1e290]
                - cell [ref=f1e291]:
                  - generic [ref=f1e292]:
                    - generic [ref=f1e295]: CO
                    - generic [ref=f1e296]:
                      - paragraph [ref=f1e297]: Cooking Oil, per litre
                      - paragraph [ref=f1e298]: GD-002 · 4001234500134
                - cell "Accessories" [ref=f1e299]
                - cell "350.00" [ref=f1e300]
                - cell "20 l" [ref=f1e301]:
                  - generic "Low-stock alert at 10 l (product setting)" [ref=f1e302]: 20 l
                - cell [ref=f1e303]:
                  - generic [ref=f1e304]:
                    - button "Edit" [ref=f1e305]
                    - button "More actions for Cooking Oil, per litre" [ref=f1e309]: More
              - row [ref=f1e314]:
                - cell [ref=f1e315]:
                  - checkbox "Select Custom Print Run, per design for label printing" [ref=f1e316]
                - cell [ref=f1e317]:
                  - generic [ref=f1e320]:
                    - paragraph [ref=f1e321]: Custom Print Run, per design
                    - paragraph [ref=f1e322]: SV-001
                - cell "Services" [ref=f1e323]
                - cell "250.00" [ref=f1e324]
                - cell "service" [ref=f1e325]
                - cell [ref=f1e326]:
                  - generic [ref=f1e327]:
                    - button "Edit" [ref=f1e328]
                    - button "More actions for Custom Print Run, per design" [ref=f1e332]: More
              - row [ref=f1e337]:
                - cell [ref=f1e338]:
                  - checkbox "Select Embroidered Cap for label printing" [ref=f1e339]
                - cell [ref=f1e340]:
                  - generic [ref=f1e343]:
                    - paragraph [ref=f1e344]: Embroidered Cap
                    - paragraph [ref=f1e345]: AC-004 · 4001234500110
                - cell "Accessories" [ref=f1e346]
                - cell "700.00" [ref=f1e347]
                - cell "19 pc" [ref=f1e348]:
                  - generic "Low-stock alert at 10 pc (product setting)" [ref=f1e349]: 19 pc
                - cell [ref=f1e350]:
                  - generic [ref=f1e351]:
                    - button "Edit" [ref=f1e352]
                    - button "More actions for Embroidered Cap" [ref=f1e356]: More
              - row [ref=f1e361]:
                - cell [ref=f1e362]:
                  - checkbox "Select Enamel Camping Mug for label printing" [ref=f1e363]
                - cell [ref=f1e364]:
                  - generic [ref=f1e367]:
                    - paragraph [ref=f1e368]: Enamel Camping Mug
                    - paragraph [ref=f1e369]: MG-002 · 4001234500066
                - cell "Mugs & Bottles" [ref=f1e370]
                - cell "600.00" [ref=f1e371]
                - cell "25 pc" [ref=f1e372]:
                  - generic "Low-stock alert at 10 pc (product setting)" [ref=f1e373]: 25 pc
                - cell [ref=f1e374]:
                  - generic [ref=f1e375]:
                    - button "Edit" [ref=f1e376]
                    - button "More actions for Enamel Camping Mug" [ref=f1e380]: More
              - row [ref=f1e385]:
                - cell [ref=f1e386]:
                  - checkbox "Select Fabric Wristband for label printing" [ref=f1e387]
                - cell [ref=f1e388]:
                  - generic [ref=f1e391]:
                    - paragraph [ref=f1e392]: Fabric Wristband
                    - paragraph [ref=f1e393]: AC-002 · 4001234500097
                - cell "Accessories" [ref=f1e394]
                - cell "200.00" [ref=f1e395]
                - cell "149 pc" [ref=f1e396]:
                  - generic "Low-stock alert at 10 pc (product setting)" [ref=f1e397]: 149 pc
                - cell [ref=f1e398]:
                  - generic [ref=f1e399]:
                    - button "Edit" [ref=f1e400]
                    - button "More actions for Fabric Wristband" [ref=f1e404]: More
              - row [ref=f1e409]:
                - cell [ref=f1e410]:
                  - checkbox "Select Insulated Travel Tumbler for label printing" [ref=f1e411]
                - cell [ref=f1e412]:
                  - generic [ref=f1e415]:
                    - paragraph [ref=f1e416]: Insulated Travel Tumbler
                    - paragraph [ref=f1e417]: MG-003 · 4001234500073
                - cell "Mugs & Bottles" [ref=f1e418]
                - cell "1,200.00" [ref=f1e419]
                - cell "15 pc" [ref=f1e420]:
                  - generic "Low-stock alert at 10 pc (product setting)" [ref=f1e421]: 15 pc
                - cell [ref=f1e422]:
                  - generic [ref=f1e423]:
                    - button "Edit" [ref=f1e424]
                    - button "More actions for Insulated Travel Tumbler" [ref=f1e428]: More
              - row [ref=f1e433]:
                - cell [ref=f1e434]:
                  - checkbox "Select Maize Flour, 1kg (scoop) for label printing" [ref=f1e435]
                - cell [ref=f1e436]:
                  - generic [ref=f1e437]:
                    - generic [ref=f1e440]: MF
                    - generic [ref=f1e441]:
                      - paragraph [ref=f1e442]: Maize Flour, 1kg (scoop)
                      - paragraph [ref=f1e443]: GD-001 · 4001234500127
                - cell "Accessories" [ref=f1e444]
                - cell "210.00" [ref=f1e445]
                - cell "50 kg" [ref=f1e446]:
                  - generic "Low-stock alert at 10 kg (product setting)" [ref=f1e447]: 50 kg
                - cell [ref=f1e448]:
                  - generic [ref=f1e449]:
                    - button "Edit" [ref=f1e450]
                    - button "More actions for Maize Flour, 1kg (scoop)" [ref=f1e454]: More
              - row [ref=f1e459]:
                - cell [ref=f1e460]:
                  - checkbox "Select Oversized Streetwear Tee for label printing" [ref=f1e461]
                - cell [ref=f1e462]:
                  - generic [ref=f1e465]:
                    - paragraph [ref=f1e466]: Oversized Streetwear Tee
                    - paragraph [ref=f1e467]: TS-004 · 4001234500042
                - cell "T-Shirts" [ref=f1e468]
                - cell "900.00" [ref=f1e469]
                - cell "17 pc" [ref=f1e470]:
                  - generic "Low-stock alert at 10 pc (product setting)" [ref=f1e471]: 17 pc
                - cell [ref=f1e472]:
                  - generic [ref=f1e473]:
                    - button "Edit" [ref=f1e474]
                    - button "More actions for Oversized Streetwear Tee" [ref=f1e478]: More
              - row [ref=f1e483]:
                - cell [ref=f1e484]:
                  - checkbox "Select Premium Heavyweight Tee for label printing" [ref=f1e485]
                - cell [ref=f1e486]:
                  - generic [ref=f1e489]:
                    - paragraph [ref=f1e490]: Premium Heavyweight Tee
                    - paragraph [ref=f1e491]: TS-003 · 4001234500035
                - cell "T-Shirts" [ref=f1e492]
                - cell "850.00" [ref=f1e493]
                - cell "21 pc" [ref=f1e494]:
                  - generic "Low-stock alert at 10 pc (product setting)" [ref=f1e495]: 21 pc
                - cell [ref=f1e496]:
                  - generic [ref=f1e497]:
                    - button "Edit" [ref=f1e498]
                    - button "More actions for Premium Heavyweight Tee" [ref=f1e502]: More
              - row [ref=f1e507]:
                - cell [ref=f1e508]:
                  - checkbox "Select Silicone Wristband for label printing" [ref=f1e509]
                - cell [ref=f1e510]:
                  - generic [ref=f1e513]:
                    - paragraph [ref=f1e514]: Silicone Wristband
                    - paragraph [ref=f1e515]: AC-001 · 4001234500080
                - cell "Accessories" [ref=f1e516]
                - cell "150.00" [ref=f1e517]
                - cell "199 pc" [ref=f1e518]:
                  - generic "Low-stock alert at 10 pc (product setting)" [ref=f1e519]: 199 pc
                - cell [ref=f1e520]:
                  - generic [ref=f1e521]:
                    - button "Edit" [ref=f1e522]
                    - button "More actions for Silicone Wristband" [ref=f1e526]: More
        - dialog [ref=f1e531]:
          - generic [ref=f1e533]:
            - generic [ref=f1e534]:
              - heading "New product" [level=2] [ref=f1e535]
              - button "Close" [ref=f1e536]
            - generic [ref=f1e541]:
              - generic [ref=f1e543]:
                - generic [ref=f1e544]: Photo
                - generic [ref=f1e551]:
                  - button "Photo The photo uploads right after the product is created. PNG, JPEG, WebP or GIF. Large photos are compressed automatically. Shows on the till and inventory." [ref=f1e553]: Choose photo
                  - paragraph [ref=f1e557]: The photo uploads right after the product is created.
                - generic [ref=f1e558]: PNG, JPEG, WebP or GIF. Large photos are compressed automatically. Shows on the till and inventory.
              - generic [ref=f1e560]:
                - generic [ref=f1e561]: Name
                - textbox "Name" [active] [required] [ref=f1e562]: Linen shirt E2E
              - generic [ref=f1e563]:
                - checkbox "Comes in sizes or colours" [ref=f1e564]
                - text: Comes in sizes or colours
              - generic [ref=f1e565]:
                - generic [ref=f1e566]: Item code
                - textbox "Item code Each item needs its own code. Leave empty and we make one." [ref=f1e567]
                - generic [ref=f1e568]: Each item needs its own code. Leave empty and we make one.
              - generic [ref=f1e569]:
                - generic [ref=f1e570]: Barcode
                - textbox "Barcode EAN-13 or any scanner code" [ref=f1e571]
                - generic [ref=f1e572]: EAN-13 or any scanner code
              - generic [ref=f1e573]:
                - generic [ref=f1e574]: Category
                - combobox "Category" [ref=f1e575]:
                  - option "T-Shirts" [selected]
                  - option "Mugs & Bottles"
                  - option "Accessories"
                  - option "Services"
              - generic [ref=f1e576]:
                - generic [ref=f1e577]: Stock quantity
                - spinbutton "Stock quantity Whole units on the shelf" [ref=f1e578]: "0"
                - generic [ref=f1e579]: Whole units on the shelf
              - generic [ref=f1e580]:
                - generic [ref=f1e581]: Selling price
                - textbox "Selling price" [ref=f1e582]
              - generic [ref=f1e583]:
                - generic [ref=f1e584]: Buying price
                - 'textbox "Buying price No buying price: sales of this item will show as unknown profit. What you pay the supplier for one. Profit = selling price - VAT - this" [ref=f1e585]'
                - paragraph [ref=f1e586]: "No buying price: sales of this item will show as unknown profit."
                - generic [ref=f1e587]: What you pay the supplier for one. Profit = selling price - VAT - this
              - generic [ref=f1e590]:
                - generic [ref=f1e591]: VAT on this product
                - combobox "VAT on this product" [ref=f1e592]:
                  - 'option "Shop default: Standard VAT (16%)" [selected]'
                  - option "Standard VAT (16%)"
                  - option "Zero-rated (0%)"
                  - option "Exempt (no VAT)"
                  - option "Not part of VAT"
                - generic [ref=f1e593]: Uses the shop setting in Settings, Money and VAT.
              - generic [ref=f1e594]:
                - generic [ref=f1e595]: Wholesale price (KES)
                - textbox "Wholesale price (KES) 0 = same as retail; wholesale customers auto-get this price at the till" [ref=f1e596]
                - generic [ref=f1e597]: 0 = same as retail; wholesale customers auto-get this price at the till
              - generic [ref=f1e598]:
                - generic [ref=f1e599]: Low stock alert (units)
                - spinbutton "Low stock alert (units) 0 = shop default" [ref=f1e600]: "0"
                - generic [ref=f1e601]: 0 = shop default
              - generic [ref=f1e602]:
                - checkbox "Track stock" [checked] [ref=f1e603]
                - text: Track stock
              - generic [ref=f1e604]:
                - generic [ref=f1e605]: Unit
                - combobox "Unit How the till counts and displays this product" [ref=f1e606]:
                  - option "pc" [selected]
                  - option "kg"
                  - option "g"
                  - option "l"
                  - option "ml"
                  - option "pack"
                  - option "box"
                  - option "dozen"
                  - option "m"
                - generic [ref=f1e607]: How the till counts and displays this product
              - generic [ref=f1e608]:
                - checkbox "Allow fractional quantities" [ref=f1e609]
                - text: Allow fractional quantities
              - generic [ref=f1e610]:
                - checkbox "Track batches / expiry" [ref=f1e611]
                - text: Track batches / expiry
              - generic [ref=f1e612]:
                - checkbox "Gift card" [ref=f1e613]
                - text: Gift card
              - generic [ref=f1e614]:
                - checkbox "Active (sellable)" [checked] [ref=f1e615]
                - text: Active (sellable)
            - generic [ref=f1e616]:
              - button "Cancel" [ref=f1e617]
              - button "Create product" [ref=f1e618]
```

# Test source

```ts
  1   | import { test, expect, Page } from '@playwright/test'
  2   | import { CREDS, api, finding, loginToken, shot, signIn } from './helpers'
  3   | 
  4   | // v1.19 sizes and colours, end to end on the real binary: the owner adds a
  5   | // shirt in two colours and three sizes, the till asks which one, only that
  6   | // one's stock moves, and the receipt names it.
  7   | 
  8   | let tok = ''
  9   | const NAME = 'Linen shirt E2E'
  10  | 
  11  | async function rows(name = NAME): Promise<any[]> {
  12  |   const r = await api(tok, 'GET', `/api/v1/products?search=${encodeURIComponent(name)}`)
  13  |   return (r.body as any[]).filter((p) => p.variantName === name)
  14  | }
  15  | const stock = async (colour: string, size: string) =>
  16  |   (await rows()).find((p) => p.variantColour === colour && p.variantSize === size)?.stockQtyMilli
  17  | 
  18  | async function sell(page: Page) {
  19  |   await page.goto('/')
  20  |   await page.waitForLoadState('networkidle').catch(() => undefined)
  21  |   const clear = page.getByTitle('Clear cart')
  22  |   if (await clear.isVisible() && await clear.isEnabled()) await clear.click()
  23  | }
  24  | 
  25  | test.describe.serial('sizes and colours', () => {
  26  |   test.beforeAll(async () => { tok = (await loginToken(CREDS.admin.username, CREDS.admin.password)).token })
  27  | 
  28  |   test('add a product that comes in sizes and colours', async ({ page }) => {
  29  |     await signIn(page, 'admin')
  30  |     await page.goto('/inventory')
  31  |     await page.getByRole('button', { name: 'Product', exact: true }).click()
  32  |     const dlg = page.getByRole('dialog').first()
  33  |     await dlg.getByLabel('Name', { exact: true }).fill(NAME)
> 34  |     await dlg.getByLabel('Selling price').fill('1500')
      |                                           ^ Error: locator.fill: Error: strict mode violation: getByRole('dialog').first().getByLabel('Selling price') resolved to 2 elements:
  35  |     await dlg.getByLabel('Comes in sizes or colours').check()
  36  |     await expect(dlg.getByLabel('Item code')).toHaveCount(0)
  37  |     await dlg.getByLabel('Sizes').first().fill('S, M, L')
  38  |     await dlg.getByLabel('Sizes').first().press('Enter')
  39  |     await dlg.getByRole('button', { name: 'White', exact: true }).click()
  40  |     await dlg.getByRole('button', { name: 'Blue', exact: true }).click()
  41  |     await expect(dlg.getByText('6 sizes and colours')).toBeVisible()
  42  |     await dlg.getByLabel('Same stock for all').first().fill('5')
  43  |     await dlg.getByRole('button', { name: 'Same stock for all' }).click()
  44  |     await dlg.getByLabel('Stock of Blue, L').fill('1')
  45  |     await dlg.getByLabel('Price of Blue, L').fill('1700')
  46  |     await dlg.getByLabel('Barcode of White, M').fill('777000111')
  47  |     await dlg.getByRole('button', { name: 'Leave out White, S' }).click()
  48  |     await shot(page, 'variants-new-product')
  49  |     await dlg.getByRole('button', { name: 'Create product' }).click()
  50  |     await expect(dlg).toHaveCount(0)
  51  | 
  52  |     const made = await rows()
  53  |     expect(made.map((p) => p.name).sort()).toEqual(
  54  |       ['Blue, L', 'Blue, M', 'Blue, S', 'White, L', 'White, M'].map((x) => `${NAME} (${x})`))
  55  |     expect(new Set(made.map((p) => p.sku)).size).toBe(5)
  56  |     expect(made.find((p) => p.variantSize === 'L' && p.variantColour === 'Blue')).toMatchObject({ priceCents: 170000, stockQtyMilli: 1000 })
  57  | 
  58  |     // Inventory shows one line that opens.
  59  |     await page.getByRole('button', { name: `Show the sizes and colours of ${NAME}` }).click()
  60  |     await expect(page.getByTitle(`${NAME} (White, M)`)).toHaveText('White, M')
  61  |     await shot(page, 'variants-inventory')
  62  |   })
  63  | 
  64  |   test('sell one size and colour, change it in the cart, and see it on the receipt', async ({ page }) => {
  65  |     await signIn(page, 'admin')
  66  |     await sell(page)
  67  |     const tile = page.getByRole('button', { name: `Choose size or colour of ${NAME}` })
  68  |     await expect(tile).toHaveCount(1)
  69  |     await tile.scrollIntoViewIfNeeded()
  70  |     await shot(page, 'variants-tile')
  71  |     await tile.click()
  72  |     const pick = page.getByTestId('variant-picker')
  73  |     await pick.getByRole('button', { name: 'White', exact: true }).click()
  74  |     await expect(pick.getByRole('button', { name: `Add ${NAME} (White, S) to cart` })).toHaveCount(0)
  75  |     await shot(page, 'variants-picker')
  76  |     await pick.getByRole('button', { name: `Add ${NAME} (White, L) to cart` }).click()
  77  |     await expect(pick).toHaveCount(0)
  78  | 
  79  |     // The customer takes the blue one instead; then a white M by barcode.
  80  |     const swap = page.getByLabel(`Size and colour of ${NAME}`).first()
  81  |     await swap.selectOption({ label: 'Blue, L' })
  82  |     const s = page.getByPlaceholder(/Scan barcode/)
  83  |     await s.fill('777000111'); await s.press('Enter')
  84  |     await expect(page.getByLabel(`Size and colour of ${NAME}`)).toHaveCount(2)
  85  |     await shot(page, 'variants-cart')
  86  | 
  87  |     // The last blue L is in the cart, so it can't be added again.
  88  |     await tile.click()
  89  |     await pick.getByRole('button', { name: 'Blue', exact: true }).click()
  90  |     await expect(pick.getByRole('button', { name: `Add ${NAME} (Blue, L) to cart` })).toBeDisabled()
  91  |     await page.keyboard.press('Escape')
  92  | 
  93  |     await page.getByRole('button', { name: /^Charge/ }).first().click()
  94  |     await page.locator('button[aria-pressed]').filter({ hasText: 'Cash' }).first().click()
  95  |     await page.getByLabel('Cash received').fill('4000')
  96  |     await page.getByRole('button', { name: /^Take cash/ }).click()
  97  |     await expect(page.getByText(/^Receipt ORD/).first()).toBeVisible({ timeout: 15000 })
  98  |     const receipt = page.getByRole('dialog').last()
  99  |     await expect(receipt.getByText(`${NAME} (Blue, L)`).first()).toBeVisible()
  100 |     await expect(receipt.getByText(`${NAME} (White, M)`).first()).toBeVisible()
  101 |     await shot(page, 'variants-receipt')
  102 | 
  103 |     expect(await stock('Blue', 'L')).toBe(0)
  104 |     expect(await stock('White', 'M')).toBe(4000)
  105 |     expect(await stock('White', 'L')).toBe(5000)
  106 |     const o = (await api(tok, 'GET', '/api/v1/orders?limit=1')).body
  107 |     const order = (Array.isArray(o) ? o : o.orders ?? o.items)[0]
  108 |     expect(order.totalCents).toBe(170000 + 150000)
  109 |     finding('pass', 'variants', 'sold Blue L and White M; only their stock moved')
  110 |   })
  111 | 
  112 |   test('add a colour later, and turn an ordinary product into sizes', async ({ page }) => {
  113 |     await signIn(page, 'admin')
  114 |     await page.goto('/inventory')
  115 |     await page.getByLabel('Search products').fill(NAME)
  116 |     await page.getByRole('button', { name: 'Add sizes or colours' }).click()
  117 |     const dlg = page.getByRole('dialog').first()
  118 |     // White S was never stocked: it is offered, not added.
  119 |     await expect(dlg.getByText('Left out, tap to add:')).toBeVisible()
  120 |     await dlg.getByRole('button', { name: 'Green', exact: true }).click()
  121 |     await expect(dlg.getByText('3 to add')).toBeVisible()
  122 |     await dlg.getByLabel('Stock of Green, S').fill('2')
  123 |     await shot(page, 'variants-add-colour')
  124 |     await dlg.getByRole('button', { name: 'Save sizes and colours' }).click()
  125 |     await expect(dlg).toHaveCount(0)
  126 |     expect((await rows()).length).toBe(8)
  127 |     expect(await stock('Green', 'S')).toBe(2000)
  128 |     expect(await stock('White', 'L')).toBe(5000)
  129 | 
  130 |     const plain = 'Rubber shoes E2E'
  131 |     const made = await api(tok, 'POST', '/api/v1/products', { name: plain, priceCents: 80000, stockQtyMilli: 7000, trackStock: true })
  132 |     expect(made.status).toBe(201)
  133 |     await page.reload()
  134 |     await page.getByLabel('Search products').fill(plain)
```