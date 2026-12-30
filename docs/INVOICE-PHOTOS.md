# Stock from a photo of a supplier's invoice

Suppliers → Purchase orders → **From an invoice photo**, or Inventory →
**Add stock from an invoice**. Staff who may manage suppliers see it; making
new products from it also needs the permission to manage products.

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
after a dropped connection never adds the goods twice. If photos can't be
read, "Type it in instead" opens the same screen empty.

## Why the photo is read online

| | Online reading (chosen) | Reading on the till |
|---|---|---|
| Windows and Android | one version for both | two engines to build and keep up |
| Creased paper, handwriting, columns | made for it | weak: text without which number is which |
| Size of the app | no change | tens of MB more |
| Works with no internet | no, type it in | yes |
| Cost | per photo, below | none |

Till → server function `invoice-read` → Anthropic's API → lines back to the
till. The key lives only in the server function. A till has to be approved
for sharing to use it.

The text on an invoice is only ever treated as text. The reader has no tools,
its answer has to fit a fixed list of fields, the till cleans and limits every
field again, and nothing is saved without the owner.

## What a photo costs

Worked out from list prices in December 2026 for one full page of about 20
items (about 5,200 tokens in, 2,200 out), at KSh 129 to the dollar. Not yet
measured on real invoices; `invoice_scans` records the real figures.

| `INVOICE_MODEL` | One photo | 1,000 photos |
|---|---|---|
| `claude-opus-5-6` (default) | about US$0.065, KSh 8 | about US$65 |
| `claude-sonnet-5-6` | about US$0.033, KSh 4 | about US$33 |
| `claude-haiku-5-5` | about US$0.002, under KSh 1 | about US$2 |

Try the cheaper ones on a dozen real invoices, with the default beside them,
before switching: a misread quantity costs the shop more than the photo.

Two limits stop a runaway bill: 40 photos a shop a day, and 1,500 photos a
month for all shops together (about US$100 at the default). Change them with
the secrets below. At a limit the till says so and typing still works.

## Switching it on

Nothing is on until these steps are done; until then the till says reading
isn't switched on yet and offers typing.

1. Run `db/deploy-v1190-invoice-scans.sql` in the SQL editor. It adds one
   table and two functions and changes nothing else; its header has the undo.
2. Make a key at the Anthropic Console, set a monthly spend limit there, then:

   ```bash
   supabase secrets set ANTHROPIC_API_KEY=your-key
   supabase functions deploy invoice-read
   ```
3. Optional secrets: `INVOICE_MODEL`, `INVOICE_SHOP_DAY_PAGES` (40),
   `INVOICE_SERVICE_MONTH_PAGES` (1500).
4. Photograph one real invoice on a test shop and check every line.

What it has used this month:

```sql
select count(*) scans, sum(pages) photos, sum(input_tokens) tokens_in, sum(output_tokens) tokens_out
from invoice_scans where created_at >= date_trunc('month', now());
```

## What happens to the photo

The till shrinks it and strips the place it was taken before sending.
LedgerPOS keeps no copy, on the till or online: `invoice_scans` holds only
counts. The reading service is outside Kenya and may keep what it was sent
for up to 30 days (the default model requires that; see Anthropic's current
terms). An invoice names the supplier and sometimes a person, so say this in
your shop terms and privacy notice before switching it on.
