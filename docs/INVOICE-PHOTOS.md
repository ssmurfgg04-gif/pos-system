# Stock from a photo of a supplier's invoice

Suppliers → Purchase orders → **From an invoice photo**, or Inventory →
**Add stock from an invoice**. Staff who may manage suppliers see it; making
new products from it also needs the permission to manage products.

It is free, needs no key and no internet, and is on from the start: the photo
is read on the till or phone itself and is not sent anywhere.

1. **Photo.** Take or choose up to 4 photos (one invoice, up to 4 pages).
2. **Check.** Every line is shown with its quantity, pieces per carton, price
   and the product it goes to. A line is Ready only when its barcode or exact
   name is one of the shop's products, or the owner matched the same wording
   from the same supplier before. Everything else waits for a yes, a choice
   or a correction. The same goes for a figure that was hard to read, a line
   that doesn't add up, and a price over one and a half times, or under half,
   the usual cost.
3. **Add to stock.** Only now is anything saved: an ordinary purchase order,
   already received, so stock, average cost, stock history, batches and
   sharing with other tills work exactly as for an order typed by hand.

The same invoice added twice is questioned first. Pressing the button again
after a dropped connection never adds the goods twice. "Type it in instead"
opens the same screen empty.

## How well it reads

Measured in December 2026 on made-up printed invoices, 7 layouts, photographed
by a program that adds tilt, bends, shadows, grain and blur. The last batch of
87 items was new to the reader:

| Photo | Lines with the right quantity and price |
|---|---|
| Flat, good light | 100% |
| Handheld, some tilt and shadow | 100% |
| Bad: strong angle, dark shadow, blurred | about 90% |

- **Figures check themselves.** Quantity times price has to be the amount
  printed. Where it isn't, the line is marked and waits for the owner. No
  wrong figure got past that check in that batch.
- **A line can be missed** in a bad photo. The screen compares its sum with
  the invoice's own total and says when they differ. Count the lines anyway.
- **Names** come out a letter wrong now and then (2 to 10 in 100). A product
  the shop has still matches; check the name of a new one.
- **Handwriting can't be read.** Cash sale books filled in by hand have to be
  typed in.
- **Not yet measured on real invoices.** Real paper has stamps, creases and
  odd layouts, so expect it to do somewhat worse than the table.

Best photo: page flat, light from the side, the page filling the picture.

## How it works

`frontend/src/lib/`: `invoicePrep.ts` takes out shadows, straightens the page
and removes table lines; [Tesseract](https://github.com/naptha/tesseract.js)
(open source, Apache 2.0) reads the words; `invoiceText.ts` turns them into
items. Tesseract's files are copied from node_modules into the app at build
time (`frontend/vite.ocr.ts`) and make it about 7 MB bigger. A page takes a
few seconds on a computer and longer on an old phone.

Text on an invoice is only ever treated as text, and nothing is saved without
the owner.

## Optional: the paid online reader

Nobody needs this. It is for whoever runs the online service and wants
sharper reading of poor photos, and is willing to pay per photo. With a key
added, tills send photos to it by themselves, and go back to reading them on
the till when it is unreachable, over its limit or switched off.

| `INVOICE_MODEL` | One photo (estimate, about 20 items) | 1,000 photos |
|---|---|---|
| `claude-opus-5-6` (default) | about US$0.065, KSh 8 | about US$65 |
| `claude-sonnet-5-6` | about US$0.033, KSh 4 | about US$33 |
| `claude-haiku-5-5` | about US$0.002, under KSh 1 | about US$2 |

To switch it on:

1. Run `db/deploy-v1190-invoice-scans.sql` in the SQL editor. It adds one
   table and two functions and changes nothing else; its header has the undo.
2. Make a key at the Anthropic Console, set a monthly spend limit there, then:

   ```bash
   supabase secrets set ANTHROPIC_API_KEY=your-key
   supabase functions deploy invoice-read
   ```
3. Optional secrets: `INVOICE_MODEL`, `INVOICE_SHOP_DAY_PAGES` (40 photos a
   shop a day), `INVOICE_SERVICE_MONTH_PAGES` (1500 a month for all shops).

Tills notice within 15 minutes. To switch it off, remove the key.

The till shrinks the photo and strips the place it was taken before sending.
LedgerPOS keeps no copy, only counts (`invoice_scans`). The reading service is
outside Kenya and may keep what it was sent for up to 30 days, so say so in
the shop terms and privacy notice before switching it on. The screen tells
the user which of the two is reading.
