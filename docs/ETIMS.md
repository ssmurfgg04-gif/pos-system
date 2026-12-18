# KRA eTIMS in LedgerPOS (v1.10)

LedgerPOS sends every paid sale to KRA eTIMS through LedgerPOS Cloud, as an
**OSCU** (Online Sales Control Unit) integration. Each receipt becomes a
**TAX INVOICE** with the control-unit (SCU) number, KRA's signature and a
verification QR. Returns go to KRA as credit notes against the original
invoice.

## What the shop needs

1. An eTIMS **OSCU** registration for the business on the KRA eTIMS portal
   (etims.kra.go.ke), which gives a **device serial number**.
2. The business **KRA PIN** and the **branch ID** (`00` for the head office).
3. The till linked to LedgerPOS Cloud (Settings → Team shows "connected").

Test with KRA's sandbox first if KRA issued test credentials.

## Connect (owner, once per shop)

Settings → **eTIMS** → choose *Test (sandbox)* or *Live*, enter the PIN,
branch and device serial → **Connect to KRA**. Then set the defaults:

- **Tax type**: B (16%) for most VAT-registered shops; D for shops not
  registered for VAT; A/C/E for exempt, zero-rated and 8% goods.
- **KRA item class**: search KRA's list and pick the class that fits most
  products. KRA refuses an item without one.

Products can override both in Inventory → edit product → *KRA eTIMS*.

If the device already sent invoices from another system, enter the last
invoice number it used, so numbering continues without a clash.

From v1.14 connecting once switches eTIMS on for **every till** in the store
(through team sync). A till that connected before v1.14 shares its setting
on its first sync after the update.

From v1.14.1 the other tills accept eTIMS, tax and payment settings only
from someone whose role has the permission **Manage eTIMS and payment
settings for every till** (Settings → Roles, under Administration). Owner
and Admin have it. Give it to a branch manager's role if they should set
the branch's paybill, till number or eTIMS. Anyone with *Manage settings*
can still change these on their own till, but other tills ignore the
change and show a note saying why.

## One team per branch

KRA gives each branch its own **branch ID** (`00` head office, `01`, `02` …)
and each branch's OSCU device its own serial. In LedgerPOS a **team** (the
tills linked under one team code in Settings → Team) holds one eTIMS
connection, and its tills share stock. So a team is one branch:

| Business | Set up |
| --- | --- |
| One shop, any number of tills | One shop, one team, one eTIMS connection (branch `00`). |
| Head office plus branches | One shop account per branch, each with **its own team code** and its own eTIMS connection (`00`, `01`, `02` …, each with that branch's device serial). |
| Owner who runs every branch | Sign up each branch with the same username and password. **Switch shop** in the menu then moves between branches without asking for the password again (v1.14.1). |
| Staff at one branch | Create them in that branch only, with the role that fits. Each branch has its own users and roles. |

Never link tills from two branches into one team: their sales would all
reach KRA under one branch ID, and their stock would mix. Every till's
eTIMS screen shows the branch ID and name it reports as. From v1.14.1 a
till also warns *"These tills may be at more than one branch"* when another
till of its team sets a different store name or address. If they really
are one branch (the name was just corrected), press **They are one
branch**; otherwise move the other branch to its own team.

The daily report can still show every branch together: Reports →
consolidated view (`?shop=all`) for an owner signed in to several shops.

## How it works

- Checkout never waits on KRA. Paid sales queue on the till and are sent
  within a few seconds; offline sales go when the internet is back.
- The cloud gives invoice numbers to the whole store, so several tills
  share one gapless sequence. Re-sending the same sale reuses its number.
- **Strict order (v1.11).** Every send holds a short per-store lease. Inside
  it, any earlier invoice still waiting (KRA was unreachable) is sent
  first, and nothing newer is numbered until it gets through. The request
  is saved before it is sent, so a send that dies half way is re-sent with
  the same number and content. A number KRA refuses for good is handed
  back, so the sequence never has a gap.
- **Per-product VAT (v1.11).** Each product's tax type sets its rate:
  B = shop rate (16%), E = 8%, A/C/D = 0%. One sale can mix rates; the
  receipt shows a VAT line per rate, and KRA gets exactly the per-line
  discount and VAT the receipt printed. Loyalty points reduce the VAT to
  the VAT inside what the customer actually paid.
- **Gift cards** are not sales for VAT: selling one is never sent to KRA
  and is not counted as profit (it becomes income when it is spent).
- **Stock (v1.11).** Stock received, adjusted, written off and returned is
  reported with `insertStockIO` (its own gapless number per store) and the
  item's remaining stock with `saveStockMaster`, after the related invoice.
- Products are registered with KRA automatically the first time they sell.
  Their tax type and item class sync to every till in the shop.
- Weighed quantities that don't fit KRA's 2 decimals (0.125 kg) are sent as
  one line at the exact amount, with the real quantity in the item name.
- KRA's key (cmcKey) stays in the cloud; tills never hold it.
- Only sales made after eTIMS was switched on are sent.

## The QR code

Paper, screen and WhatsApp receipts all carry KRA's verification QR.
Thermal printers get it as a picture by default (`GS v 0`), which every
ESC/POS printer prints. If a printer prints the picture badly, Settings →
Printer → *KRA QR code* → **Printer's own QR** uses the printer's built-in
QR command (`GS ( k`) instead.

## When KRA refuses a sale

Settings → eTIMS → *Send queue* shows KRA's message. Fix the cause
(usually the item class or tax type), then **Send again now**. Network
problems are retried automatically with backoff.

## Supplier invoices, imports and KRA notices (v1.15)

- **Suppliers → KRA invoices.** *Check KRA* reads every eTIMS invoice a
  supplier issued to the shop's PIN (`selectTrnsPurchaseSalesList`). Open
  one, match each line to a product (barcode or exact name match is done
  for you), then **Accept** or **Reject**. That goes to KRA as
  `insertTrnsPurchase` with the shop's own purchase number (one sequence per
  store, reused on retry), so accepted invoices count as input VAT.
  Accepting does not add stock: receive a purchase order as before.
- **Suppliers → Imports.** Customs import lines declared for the PIN
  (`selectImportItemList`). Match each to a product and accept, or reject
  (`updateImportItem`).
- **Settings → eTIMS → Notices from KRA** (`selectNoticeList`): maintenance
  windows and rule changes, with a count of unread ones.

Each list is read from where the till last stopped (KRA's `lastReqDt`).
Needs the v1.15 cloud SQL (`db/deploy-v1150-etims-purchases.sql`) and a
redeploy of the `etims` function.

## Not covered yet

- Not yet run against the KRA sandbox: that needs the shop's PIN and a
  sandbox OSCU device from the eTIMS portal. Purchase status codes (02
  accept, 04 reject) and import status codes (3 accept, 4 reject) follow the
  OSCU spec and should be confirmed in the sandbox first.

Spec: KRA OSCU Specification v2.0. Cloud: `supabase/functions/etims`,
`db/deploy-v1100-etims.sql`, `db/deploy-v1110-etims-order.sql`, `db/deploy-v1150-etims-purchases.sql`. Till: `internal/services/etims.go`.
