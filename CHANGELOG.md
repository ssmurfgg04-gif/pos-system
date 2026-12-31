# Changelog

Release notes and known limitations. The full commit history is on GitHub;
this file records what each release means for the shop.

## Unreleased

- **Nightly copies of the online service, with nothing to set up.** The
  shared data is locked and kept for 30 nights in private storage, and each
  copy is opened and checked before it counts. It replaces a GitHub job that
  needed two secrets and would have kept the copies outside Supabase, open to
  anyone who could see the repository.
  Restore steps are in docs/CLOUD-BACKUPS.md.

## v1.19.1 - Importing products from a spreadsheet no longer hangs

Tills on any earlier version update straight to this one. The online service
needs no change, and nothing in a shop's data changes on updating.

- **Import CSV is quick again.** Since v1.15, every new product with stock in
  the file took 5 seconds: a list of 100 took over 8 minutes, and the till
  could not save a sale meanwhile. The opening stock is now also in the
  product's stock history; it used to be missing there. The stock counts
  themselves were always right.
- **Cancelling a sale that sold a gift card** took 5 seconds and left no note
  about the cancelled card in the activity log. Both are fixed.
- **Installers have a new home.** Tills and the website fetch them from
  LedgerPOS's own download folder instead of GitHub. Nothing changes on a
  till, and older versions update the same way.

## v1.19.0 - Sizes and colours, reminders to customers who owe, stock from an invoice photo, and a real website

Tills on any earlier version update straight to this one. The online service
needs no change. If something goes wrong on a till, Settings, System, Undo
last update puts the previous version and its data back.

### Reminders, help and the website

- **First steps on the Help page.** Owners see what to do after setup, in
  order, with a button to each page. It is open while the shop has no
  products and folded away after that. The empty Sell screen points to it.
- **Tell another shop owner.** Help has a ready message to copy into a chat,
  SMS or email. The till sends nothing and counts nothing.
- **A real website.** Home, setup steps, four guides (eTIMS, M-Pesa, VAT,
  choosing a till) and a share page replace the single download page. The
  owner login and join pages work again with the site's security header,
  which was refusing the scripts written inside them.
- **New website address.** Join links and the message for another shop owner
  now use creativeconceptspos.netlify.app. A till changes over when it
  updates. A join link with the old address still works when it is pasted
  into the app.
- **Remind a customer who owes you.** Customers, "Who owes, and for how
  long", has a Send reminder button. The message is ready with their name
  and what they owe; change it if you like, then send. It uses the shop's own
  SMS account, the one promotions already use.
- **Automatic reminders, if you want them.** Off until the owner turns them
  on. The owner writes the message and picks how many days to wait, how many
  days between messages and the most messages one customer can get. The till
  names who will get a message before it goes on.
- **One message, not three.** One till sends for the whole shop, every till
  knows who was reminded, and nothing goes out at night, to a customer who
  has paid, or to one marked "No automatic payment reminders".
- Database v55 adds one table and two customer columns; nothing is removed.
  The online service needs no change.
- **New licence.** From this release on, LedgerPOS is under the PolyForm
  Shield licence 1.0.0 instead of MIT. Shops can still run it, host it
  themselves and change it. It may not be used to offer a competing POS
  product or hosted service. Versions up to v1.18.0 stay under MIT.

### Sizes and colours

For clothes and shoe shops. A shirt in 3 colours and 4 sizes is one product
on the till, with its own stock, barcode and price for each size and colour.
Shops that don't use it see no change.

- **Adding.** Inventory, Product, tick "Comes in sizes or colours", tap or
  type the sizes ("S, M, L" or "36-45") and colours, then type how many of
  each are on the shelf. A size can have its own price. Ones the shop
  doesn't stock can be left out.
- **Products you already have.** "Add sizes or colours" on a product asks
  which size or colour the one on the shelf is. Its stock, barcode and past
  sales stay with it.
- **Selling.** The product is one tile. Tap it, pick the colour, tap the
  size. Sizes that are finished are greyed out. Scanning a size's barcode
  adds it straight away. In the cart the size can be changed when the
  customer changes their mind.
- **Receipts, reports, refunds and KRA** show each one by its full name,
  like "Polo shirt (Red, L)". Each is its own KRA item with the product's
  item class and VAT.
- **Other tills.** They travel like any product. A till still on an older
  version sells them by their full names and groups them by itself after it
  updates. Stock sent to another shop stays grouped too.
- **CSV files** have three more columns, product_group, size and colour.
  Files without them import as before.
- **Fixed:** on a brand-new till, the very first stock change could hang for
  several seconds.
- Database step 56 only adds columns. The online service needs no change.

### Stock from a photo of the supplier's invoice

- **Photograph a supplier's invoice instead of typing it in.** Suppliers,
  Purchase orders, From an invoice photo (also on Inventory). The till reads
  the items, quantities and prices, matches them to your products, and shows
  every line for you to check. Nothing goes into stock until you press Add
  to stock. New items can be added as products on the same screen, and the
  till remembers what each supplier calls your products.
- **The same invoice twice is questioned** before it is counted twice.
- **No photo needed.** The same screen can be typed in by hand.
- **Receiving stock on a brand-new till no longer pauses** for 5 seconds a
  line before its first sale.
- **Purchase orders open again on server set-ups that use Postgres.**

The photo is read on the till or phone itself: free, with no internet and no
key, and it is not sent anywhere. It reads printed invoices, not handwriting,
and makes the app about 7 MB bigger. An online reader that costs money per
photo can be added by whoever runs the online service, but nothing needs it
(docs/INVOICE-PHOTOS.md). Database v57 adds two columns to purchase orders and
one table; nothing is removed.

Also fixed: the purchase order list showed 0 lines, and an empty order when
opened, for the newest orders once there were two or more. The orders
themselves were always saved correctly.

Known limits: not yet tried on a wide range of real invoices, so check every
line, and count them against the paper. Paper receipts, barcode scanning and
KRA signing for sizes and colours, and a real reminder SMS, have been tested
only with stand-ins.

## v1.18.0 - Owner checks, safer payment keys, and copies built from source use their own cloud

This release follows a full check of the LedgerPOS online service. Every
shop's data was already kept apart from every other shop's; these fixes
close the gaps found inside a shop and around it. The online service needs
the matching update (db/deploy-v1180-backend-fixes.sql); undo with
db/deploy-v1180-rollback.sql.

- **Owner checks are on again.** Adding staff, approving or removing tills,
  moving a till to another shop, approving PIN resets, changing where
  customers pay and connecting eTIMS all need the owner's password again.
  Before, a cashier's till could make an Owner invite, change the till
  number and remove the owner's till. A shop with no owner cloud password
  is asked to set one first, in Settings, Team, Owner checks.
- **Money settings.** A change to the till number, tax or VAT made on a till
  that was never confirmed by the owner is kept off the other tills.
- **Payment and KRA keys are locked away.** KCB, Tuma and Safaricom keys and
  the KRA device key are kept in the service's locked store instead of plain
  table columns.
- **M-Pesa prompts.** If the service has trouble saving a prompt's record,
  it tries again and still tells the till the prompt was sent, so the
  cashier waits instead of sending a second prompt the customer might pay.
  A "paid" answer for a different amount than asked is set aside and never
  completes a sale. Result checks no longer flood the service.
- **Removed tills.** Sales made by a till before it was removed stay
  visible to the rest of the shop.
- **Sign-up limits.** New shops and new tills are limited per internet
  address, so a flood of fake sign-ups can't lock real shops out. Tills that
  signed up but never joined a shop are cleared after 7 days.
- **Invite codes** come from a secure random source and only a fingerprint
  of each code is kept.
- **Product photos** go to file storage instead of the sharing history, once
  every till in the shop is on 1.18.0. Sharing is much lighter.
- **Online backups through LedgerPOS online.** Tills can keep encrypted
  backups online without anyone typing a storage key; Settings, System shows
  the backup key to keep safe. restore-backup --online brings one back.
- **Daily tidy-up** runs on the service itself: payment results are kept 30
  days, prompt records 60 days.
- **Copies built from source use their own cloud.** The app's code no
  longer contains the LedgerPOS online address or key; only the official
  release builds have them added. A copy built from source works offline,
  is kept off LedgerPOS online, and shows how to set up its own Supabase
  project (README, "Run your own cloud"). Copies built from source don't
  download updates.
- **The customer's WhatsApp number is never typed twice.** A number typed
  for the customer at checkout (Customer phone, or the M-Pesa number) is
  kept on the sale, so the receipt's WhatsApp box already shows it and the
  cashier only taps Send. A number typed on the receipt is remembered, and a
  corrected M-Pesa number is followed. A saved customer's own number still
  comes first. Database v54 adds one column to sales; nothing is removed.
- **Retired.** The old Paystack server functions now answer "no longer used".

Known limits: tills on 1.17 or older can't do owner-only actions once the
service is updated, until they update. Physical eTIMS, KCB and printer runs
still need a real till to prove.

## v1.17.0 - Printing that works with Windows, and WhatsApp to the customer's chat

- **USB receipt printers on Windows.** A printer installed in Windows (most
  USB receipt printers) now prints receipts directly, through the Windows
  print queue in raw printer language, so it cuts and opens the drawer like
  a network printer. Before, only network and cable-port printers worked
  and USB shops were left with the print window on every sale.
- **Find printers.** Settings, Printer lists every printer the till can
  reach in plain words: printers installed in Windows, Bluetooth and cable
  ports, and network printers on the shop WiFi. Each has Test and Use
  this. Typing an address is folded away for odd setups, and a wrong
  address is refused when saving instead of silently stopping printing.
- **Receipts look right.** Every line used to ask the printer for its
  largest text size; normal text is normal now and the shop name and
  TOTAL print double size. Long names end in "." instead of junk
  characters, and accented letters, curly quotes and dashes print as plain
  letters.
- **The till says when a receipt didn't print.** The printer is asked about
  paper and its lid before and after each receipt. If it can't print, a bar
  on every screen says why in plain words ("The printer is out of paper.")
  with Print again. Before, the till marked such receipts printed.
- **The cash drawer opens on cash sales.** It only opened when a tab was
  settled in cash. It opens with the receipt, as one job, and can be
  switched off in Settings.
- **Print means the receipt printer.** The Print button on a receipt sends
  it to the receipt printer; "Print on another printer" opens the print
  window. Without a receipt printer, Print opens the print window as before.
- **Cable and Bluetooth ports.** COM10 and above work (Bluetooth printers
  often get them), the port speed can be set, and a printer that is
  switched off can no longer hold up the receipt queue.
- **A network printer that gets a new address is found again** when it is
  the only receipt printer on the network, and the till says so.
- **Each shop prints its own receipts.** A till running two shops printed
  the second shop's sales from the first shop's records.
- **No firewall popup on one-till shops.** Windows asked about the firewall
  on first start because of the till-to-till link. That link now starts
  only once the till joins a team. The installer no longer runs PowerShell
  with its safety policy switched off.
- **WhatsApp opens the customer's own chat.** The receipt and the paid
  screen show the customer's number (or ask for it, with a check that it is
  a whole number) before WhatsApp opens, and the chat opens on them with the
  thank-you typed. On the phone app the receipt picture lands in the chat;
  on a PC it is ready to paste. "Chat didn't open?" opens the same chat
  through the WhatsApp website.


Receipts, settings and VAT (the full diagnosis of v1.16.1):

- **The paper receipt has the whole sale.** Discounts, "VAT (16%, incl.)"
  and the buyer's KRA PIN now print (paper used to drop them and say
  "VAT (0%)"). Each payment shows its amount, M-Pesa numbers print as
  0712***678, and the item count shows.
- **Same words everywhere.** Paper, screen and the WhatsApp picture say
  "SALES RECEIPT", "Receipt no", "Paid by cash", "Paid by M-Pesa" and
  "Thank you for shopping with us!". The unused HTML receipt page is gone.
- **Refund slips.** A return prints a refund slip (a KRA credit note when
  KRA signs it), shows it on screen with Print, and the Returns list has
  View and print. Sales with a return say "Partly returned".
- **Proof for money owed and paid in parts.** A pay-later sale prints its
  receipt with "Owed" and a line to sign; each lay-by deposit and
  instalment prints a slip with the balance left, and can be printed again.
- **58 mm paper.** Addresses, long product names, the footer and KRA's
  fields wrap onto the next line instead of being cut. The logo and the KRA
  QR print centred, and the logo is a sensible size.
- **WhatsApp picture fixed.** The date, "Served by" and the customer no
  longer print on top of each other, and a pay-later sale says "To pay
  later: KES 550 owed" instead of "PENDING".
- **"Change to give" only after the sale.** Opening an old receipt no
  longer tells the cashier to give change again.
- **VAT is the owner's choice.** Settings, Money and VAT: switch VAT on or
  off for the shop (switching off remembers the rate), set the rate, choose
  whether prices include VAT and the VAT for products that don't choose
  their own. Each product has "VAT on this product": Standard (16%),
  Zero-rated (0%), Exempt or Not part of VAT, with or without KRA eTIMS.
  Nothing changes for existing shops until the owner changes it.
- **Settings regrouped:** Shop, Receipts (with a live paper preview), Money
  and VAT, Customers and staff, Payments, KRA eTIMS, Printer and scale.
  Loyalty points, store credit, saving customers, the lay-by deposit, staff
  hours and overtime, and the WhatsApp "ready" note have switches at last.
- **Settings are checked.** A wrong KRA PIN, an empty shop name or a bad
  colour is refused with a message under the field. Leaving Settings with
  unsaved changes asks first. Payments has one Save, and "Only type the
  M-Pesa code" needs a till or paybill number first.
- **Plain System, WhatsApp and KRA eTIMS tabs.** One health line instead of
  developer figures; WhatsApp setup in three steps, and sending by itself
  can only be switched on once a test has gone through; eTIMS as a
  checklist with the next step marked.
- **Other screens.** Switched-off pages go back to Sell; the receipt opens
  inside the order window; new shops are asked what kind of shop they are
  (Quotes and Design only for print shops) and whether they charge VAT;
  more of the Sell and pay screens are in Kiswahili; the top bar shows a
  wide logo properly; the print window prints one receipt-length page.

Database: one new step (v53) adds two columns to the print queue (receipt,
drawer) and a new queue for refund and lay-by slips. Nothing is removed or
rewritten; older receipts in the queue keep printing as before.

## v1.16.1 - Plain words, and sending the M-Pesa request again

- **Send the M-Pesa request again.** While the till waits on a customer,
  the cashier can send the request again once it has been on their phone
  for 75 seconds. The till still sends only one request per sale by itself.
- **Plain words everywhere.** Screens, errors, receipts and WhatsApp
  messages use everyday words: no "STK push", "sync", "webhook" or server
  codes. "Void" is explained as cancelling the sale, receipts say
  "CANCELLED", and a pay-later sale says "Pay later".
- **Dates as dd/mm/yyyy** in every date box and report.
- Receipts no longer print the default "Point of Sale" name, the waiting
  screen shows the number as 0712 345 678, and the phone Sell screen no
  longer cuts off its heading.

No database, cloud or KCB changes: the KCB M-Pesa route works as in
v1.16.0.

## v1.16.0 - Cleaner till, fewer surprises at the counter

Every finding from the December UI and end-to-end audit is fixed. The
update keeps every sale, payment, return and stock count: it was tested by
upgrading tills made on v1.15.0 and v1.14.1, on Windows and Linux. A
Playwright suite now drives 17 till flows on every pull request.

- **One M-Pesa prompt per sale.** Checkout sends the prompt and the till
  waits on it. It used to resend straight away, so the customer got two
  prompts. Training (mock) M-Pesa sales no longer land flagged "check
  amount", and review flags show in amber, not green or red.
- **Change due stays on screen.** The receipt window opens with the change
  to give, and the screen and paper receipts print cash given and change.
  Quick-cash buttons offer the next notes above the total.
- **Sell screen fits a 1024px touch till.** The menu shrinks to icons on
  Sell and below 1280px, the cart is narrower, and product tiles add with
  one tap (no "+ Add" button), so 12 to 15 products fit at 1366px.
- **Scans you can trust.** An unknown barcode beeps, says "Barcode not
  found" and clears the box. No toast for every item scanned.
- **Split payments** no longer cut off the amount boxes.
- **Tabs.** A tab sale shows "On tab" and who owes, not "Pending"; the
  receipt names the customer. Settling a tab asks cash or M-Pesa, and an
  M-Pesa payment no longer counts as cash in the drawer.
- **Lay-by** can add a new customer without leaving the sale.
- **Plain screens.** Grouped menu (Sell, Stock, Money, People), and the
  owner can switch off modules the shop doesn't use (Settings, Store,
  Modules). Row actions sit behind one menu so tables fit. The app's own
  dialogs replace the 20 browser pop-ups, and Switch shop hides the
  password as it is typed. Errors read as sentences, not server codes.
- **Consistent design.** One type scale, 1px lines, bold only for money
  and titles, one page header, one filter control, sentence-case table
  heads, the shop logo or the LedgerPOS wordmark instead of a letter
  tile, and dates as dd/mm/yyyy.
- **Lighter pages.** The till only asks for product photos that exist.

Upgrade notes: one new till database change (cash given on cash
payments). No cloud database or edge function changes.

## v1.15.0 — Ideas from 20 other POS systems

Features picked from a study of 20 point-of-sale systems used in
Kenya and abroad. Each has its own tests, and the web demo shows each one.
The update keeps every sale, payment, return and stock count: it was tested
by upgrading tills made on v1.14.1 and v1.13.1, on Windows and Linux.

- **eTIMS that recovers by itself.** KRA's "00" and "0000" answers count as
  success, and a sale KRA says it already has (code 994) is marked sent
  instead of failing forever. Settings → eTIMS shows a KRA readiness score
  with what is still missing.
- **Cash-up by note count.** The cashier counts each note and coin; a
  difference above the limit needs a supervisor to sign off. Owners can cap
  how big a discount or write-off each role may give.
- **Money owed, by age.** Customers shows who owes for 0–30, 31–60, 61–90
  and over 90 days, prints a statement per customer, and can send an M-Pesa
  prompt for the tab balance.
- **KRA supplier invoices and imports.** Suppliers has two new tabs that
  read what KRA lists for the shop's PIN, match each line to a product and
  accept or reject it with KRA. Settings → eTIMS shows KRA notices. Needs
  the cloud update in db/deploy-v1150-etims-purchases.sql.
- **Packs and pieces.** A product can be sold or bought by the crate or the
  piece; stock is kept in pieces.
- **Offline tab sales.** Tab sales and parked sales work with no internet,
  and a sale sent twice from the offline queue is recognised by its
  fingerprint and kept once.
- **Scale labels and scales.** The till reads barcodes from weighing-scale
  labels with the weight or price inside (formats are set in Settings), and
  a scale plugged into the till fills in the weight with a Weigh button.
- **Lay-by.** Take a deposit, collect payments over time and hand over the
  goods with the last payment. The goods are held off the shelf meanwhile.
  Cancelling refunds what was paid.
- **M-Pesa prompts through Tuma.** A shop with its own Tuma account can send
  M-Pesa prompts through it (Settings → Payments). Needs
  db/deploy-v1150-tuma.sql and the tuma-callback function.
- **Camera barcode scanning.** On phones whose browser can read barcodes
  (most Android phones), the till has a camera button. It is hidden where
  the browser can't (iPhone, most desktops, and pages opened over plain
  http).
- **Add-ons and an owner assistant.** Settings → Add-ons sends signed
  webhooks to another system when a sale is completed, voided or refunded or
  stock runs low. Owners can also make a read-only assistant key so an AI
  assistant can answer questions like "what sold today" or "what is low"
  (an MCP endpoint at /api/mcp). The key cannot change anything.
- **Safaricom check of typed M-Pesa codes.** For shops on their own
  Safaricom Daraja app, a code typed at the till is checked with Safaricom
  after the sale: a code Safaricom has no record of, or a short payment, is
  flagged for the owner. It never blocks a sale. Off by default; needs
  db/deploy-v1150-daraja-status.sql, the mpesa-code-check and daraja-result
  functions, and the shop's own Daraja keys. See docs/PAYMENTS.md.

Known limits: lay-by uses shelf prices only, and eTIMS stock reports don't
yet subtract goods held on lay-by. Tuma is M-Pesa only (no Airtel or bank).
The Safaricom check's wording for an unknown code must be confirmed in the
Daraja sandbox before a shop relies on it.

## v1.14.1 — Shops with several branches

For businesses with more than one branch, and staff with different access.
Each change has its own test.

- **A branch manager can set the branch's payments and eTIMS.** Other tills
  used to accept payment, tax and eTIMS settings only from a role named
  exactly Owner or Admin. A new permission, *Manage eTIMS and payment
  settings for every till*, now decides. Owner and Admin keep it after the
  update; give it to any other role that should have it.
- **Every till shows which KRA branch it reports as.** Settings → eTIMS
  shows the branch ID and name. A till warns when another till of its team
  uses a different store name or address, because every till in a team
  sends its sales to KRA under the same branch ID.
- **Switch shop for owners of several branches.** After signing in, an
  owner moves between their branches without typing the password again,
  until they sign out or a password changes. The list now shows only
  shops the person actually signed in to, not every shop that happens to
  use the same username.
- **The all-branches daily report shows only your branches.** It used to
  add up the takings of every shop with the same username, including
  someone else's shop. It now counts only branches you signed in to, and
  only where your role there may see reports.
- **Setup guide.** docs/ETIMS.md has a new section, *One team per branch*.

## v1.14.0 — Money fixes from the December review, safer saving and updates

Fixes from the December 2026 code review. Each one has its own regression
test.

- **Returns refund what the customer paid.** A return used to pay back the
  shelf price, ignoring discounts and loyalty points, so a discounted sale
  was over-refunded. It now refunds the share of the amount actually paid
  for the returned items; returning part of a line refunds its fair part,
  and the last part refunds what is left to the cent.
- **A returned sale can no longer be voided.** Voiding after a return put
  the stock and the store credit back twice. The till now refuses and asks
  for the remaining items to be returned instead.
- **Sending the M-Pesa prompt again asks only for what is still owed.** On a
  split payment (part cash, part M-Pesa) a retry used to ask for the whole
  bill.
- **The cash-up counts tab cash and cash refunds.** Cash taken to pay a tab
  (Settle, or "record payment" on a customer) now adds to the expected
  drawer, and cash refunded for returns comes off it. The shift report shows
  both lines.
- **Typing an M-Pesa code on a tab sale clears the customer's balance.** It
  used to mark the sale paid and leave the debt, so the customer was billed
  again. It now works exactly like Settle → M-Pesa.
- **Shops with several tills and eTIMS:** returns made on another till now
  reach the till that made the sale and get their KRA credit note (a number
  format bug dropped their lines, and returns were never sent to other
  tills). Connecting eTIMS once now switches it on for every till of the
  store; only an owner or admin can change it.
- **Offline uploads can't set their own price or cashier.** A sale sent from
  the offline queue keeps an older price only when the till's new price
  history shows the shelf really had that price at the time. A sale sent
  under another cashier's name is kept but flagged for review.
- **Switching shop asks for your password** (servers hosting many shops):
  the username alone is no longer enough, so a stranger who signs up with the
  same name can't open another shop.
- **Power cuts no longer lose recent sales.** Every sale is written to disk
  before the till confirms it (SQLite synchronous=FULL).
- **A failed update puts the previous version back by itself** (Windows).
  If the new version can't upgrade the database on its first start, it
  restores the data and program saved just before the update, starts the
  previous version, and won't install that version again by itself. It does
  nothing when a sale was recorded since the update or the backup is more
  than two days old.
- **Receipt numbers carry on after restoring a backup.** The till now keeps
  the highest receipt number it has issued in a small file beside its
  database. Restoring an older database no longer rolls the numbering back,
  so sales made after the restore never reuse a number already printed,
  even offline, and recovered sales keep their exact original numbers (no
  more "-XY" suffix). If the whole data folder is replaced (for example a
  new computer), the till falls back to the previous behaviour until
  recovery has run.
- **Security updates.** Built with Go 1.26.12 and golang.org/x/net 0.64.0,
  which fix five newly published problems in Go's web and upload code.

## v1.13.1 — Recover sales after a restore, check M-Pesa codes

- **Check typed M-Pesa codes against your M-Pesa statement.** Owners and
  admins get a new "M-Pesa check" screen. Import the business statement
  from the M-Pesa org portal (CSV or Excel; PDF is not supported) and every
  M-Pesa code typed by hand, online or offline, is checked: matched, amount
  too low, code too old or wrong date, already used on another sale, not on
  the statement, or waiting for a statement. Problems flag the sale and go
  to the audit log, and the screen totals the money at risk per cashier.
  M-Pesa prompts sent from the till are already confirmed by Safaricom and
  are not part of this check.
- **Restoring a backup no longer loses sales.** When a till's database is
  copied back from an older backup, the till now re-imports from the cloud
  the sales, stock moves and customer balance changes it made after that
  backup, with the same order numbers, cashier and payments. It runs
  automatically on the next sync, or from Settings → Team → "Recover sales
  made after the backup". It can be interrupted and run again safely:
  nothing is applied twice. When it finishes the warning clears and the
  audit log records what came back (DB_RESTORE_RECOVERED).
- Cloud: new `sync_pull_own` RPC; `sync_pull` now skips rows committed in
  the last 5 seconds (H2). See db/deploy-v1131-restore-recovery.sql.
- Limits: (fixed in v1.13.2: receipt numbers no longer repeat). Recovery needs the restored
  database's own records (its outbox, kept 7 days, or its last sync time)
  to find where the backup ends; a till whose clock was far off may need
  the owner to check stock after recovery.

## v1.13.0 — Phone till, offline M-Pesa, sync fixes, security hardening

**Upgrade every till in a shop together.** New tills keep the old sync
rules until every approved till reports v1.13.0, so a mixed team stays
consistent, but the fixes below only fully apply once all tills are updated.

- **Android phone till (beta).** The Android app can now run the full till
  by itself, no PC needed ("This phone is the till"), or connect to a PC till
  on the same WiFi as before. Bluetooth receipt printers and WhatsApp receipts
  work from the phone. Not yet tested on real phones: try it on one phone
  before using it for real sales (checklist in docs/ANDROID.md).
- **M-Pesa works offline.** With no internet, type the M-Pesa code from the
  customer's SMS; the sale is saved and checked when the till reconnects. A
  bad or reused code leaves the sale recorded and flagged for the owner.
  Only users allowed to confirm M-Pesa codes by hand can confirm this way.
- **Offline sales are never deleted silently.** If stock ran out meanwhile,
  the sale is still recorded and flagged. A sale the server refuses stays on
  the device under "needs attention". Every screen shows "Offline – N sales
  waiting to send".
- **Phone-friendly selling.** Bigger buttons, a total-and-Charge bar fixed at
  the bottom, a bottom menu (Sell, Sales today, Stock, More), plain words
  instead of jargon, and English/Kiswahili on the cashier screens. Setup
  defaults to KES and 16% VAT and no longer asks for a printer address.
- **Multi-till sync fixes.** Settling a tab or voiding a sale no longer
  applies twice on other tills; stock stays the same on every till when a sale
  is paid on a different till; syncing survives a power cut and no longer
  skips changes; renaming a product or changing a customer's phone no longer
  creates duplicates; voids that arrive early are retried.
- **Only an owner or admin can change the paybill, till number or VAT** for
  the team. Changes from cashiers or older tills are refused and shown in
  Settings → Team.
- **eTIMS** never reuses an invoice number that may already be at KRA.
- **Security.** Removed an unused public M-Pesa callback that could mark a
  sale paid; update signatures are always required; updates only install the
  current published release; receipt text can no longer open the cash drawer;
  request timeouts and size limits; login lockout can't be dodged with headers;
  undoing an update asks first and keeps the sales made since; Go 1.26.11 and
  patched libraries.
- **Postgres mode works** (login, checkout, payments) for server deployments.
- Loyalty at checkout now uses the shop's own point value and cap.

Known limits: restoring an old backup warns but does not yet recover later
sales; stock adjustments lost in transit are not re-sent; the server cannot
check the amount on an offline M-Pesa code, only that it is valid and unused.

## v1.12.2 — Cashier attribution, team remove/presence, WhatsApp save & send

- **Cashier attribution fixed.** When a sale arrived from another till, the
  system looked up the seller's display name as if it were a username. That
  lookup failed, so the sale fell back to the first account on the receiving
  machine. Now each sale stores the real seller's name and username, and the
  receiving till matches by username first, then full name. Fixes the Orders
  "Cashier" column, the "Served by" line on receipts, and per-staff reports.
  Sales that already synced wrongly stay wrong.
- **Removing people.** The Team page has a new **Remove** button. A removed
  person can't sign in with a password or PIN and drops off staff lists.
  Their past sales stay on record. Remove only works on the till where you
  press it (staff accounts don't sync between tills).
- **Who is active.** The Team page now shows "N active now" with names, plus
  a Seen column ("Online now" or "last seen 2 h ago") and an "On the clock"
  tag for anyone clocked in. "Online now" means active in the last 5 minutes.
- **WhatsApp share.** When the customer's number is known, the button saves
  the receipt image (to Downloads and the clipboard) and opens the chat straight
  on that number. The cashier then pastes (Ctrl+V) or attaches the image and
  sends. The server-queue step, which reported "queued" but never opened
  WhatsApp, has been removed. The phone share sheet, which lost the contact,
  now only appears when there's no number.

## v1.12.1 — Live updates actually live, review fixes

- **Live updates were never connecting.** The WebSocket route sat behind the
  `Authorization`-header check, which a browser cannot send on a socket, so
  every till got HTTP 401 and quietly fell back to polling. The route is now
  reachable and the hub authenticates the first message itself (10 s, 4 KB
  limit), still scoped to the signed-in shop.
- **No duplicate sockets.** Logging in or switching shop left a second socket
  behind (the old socket's late close re-armed a retry), which would have made
  every live event fire twice. One socket at a time now, retries cancelled on
  sign-out.
- A fractional quantity on a whole-unit product returned HTTP 500; it is a
  clean 422 now.
- Cloud: `_transfer_lines_ok` pinned to a fixed `search_path` (Supabase
  security advisor).
- Smoke test: stale assertions fixed (schema version, expiry window).

## v1.12.0 — Timecards, stock transfers, the books, promotions

- **Staff time clock.** Clock in and out with your PIN right on the PIN
  screen, or from Time with breaks. Managers see everyone's hours, normal
  and overtime (52-hour week, 1.5x, both adjustable), estimated pay from an
  hourly rate, and fix missed punches with a reason that is kept.
  Payroll CSV.
- **Stock transfers between your shops.** Send stock to another shop of the
  business (works offline, goes when the internet is back); they receive
  what actually arrived; anything short is recorded. Cancel before it is
  received and the goods come back. Reported to KRA as stock movements.
- **QuickBooks and Xero.** Books: one balanced journal entry per day (sales,
  VAT, every way of payment, returns, cost of goods, write-offs, expenses,
  tabs, store credit, gift cards) as a QuickBooks Online or Xero import file.
  Account names and codes match your accountant's chart.
- **Promotions by SMS or WhatsApp.** Only to customers who agreed (a new
  "OK to send offers" tick on the customer), with an opt-out line on every
  message, quiet hours, and a preview of who and how many before sending.
  SMS through your own Africa's Talking account. Pauses itself when the SMS
  account runs out of credit, and never sends anyone the same promotion
  twice.
- Guide: docs/STAFF-STOCK-BOOKS-PROMOS.md. Migration v32; cloud
  `db/deploy-v1120-transfers.sql` (applied).

## v1.11.1 — Updates reach every till, WhatsApp opens the customer's chat

- **Tills now find a quiet moment to update.** The "selling right now"
  check compared two different time formats, so after the first sale of
  the day a till looked busy until 3am, and a PC switched off at night
  never updated. An open customer tab or an abandoned M-Pesa prompt also
  blocked updates forever. Now only a sale in the last 15 minutes or a
  payment prompt in the last 10 minutes holds an update back.
- **WhatsApp opens straight to the customer.** A cash sale to a saved
  customer now uses the customer's own number (it used to look only at
  the M-Pesa payer, so the chat opened with no contact).
- **Cashier PCs on the shop network.** A second PC using the POS in a
  browser now opens WhatsApp on its own screen; before, the request
  opened WhatsApp on the main till instead and nothing happened at the
  counter.
- **No Windows share sheet when the number is known.** On a PC it opened
  WhatsApp without the contact; the chat now opens with the contact
  loaded and the receipt on the clipboard (Ctrl+V, Enter).
- When the till itself has no WhatsApp Desktop, the receipt screen falls
  back to WhatsApp Web instead of stopping at "not installed". Windows
  now asks the system properly whether WhatsApp is installed, and spaces
  in the message no longer show as "+".

## v1.11.0 — Mixed VAT, strict KRA order, stock to KRA, QR everywhere

- **Mixed VAT in one sale.** Each product's KRA tax type now sets its VAT:
  16% standard, 8%, or 0% for exempt and zero-rated goods (maize flour,
  milk, ...). The cart, the receipt and KRA all agree to the cent, with a
  VAT line per rate when a sale mixes them. Shops that only sell 16% goods
  get exactly the same totals as before.
- **Points lower the VAT too.** When a customer pays part with loyalty
  points, the VAT is the VAT inside what they actually paid, on the
  receipt and at KRA.
- **Gift cards are not income until spent.** Selling a gift card is no
  longer counted as profit and is never sent to KRA as a sale.
- **KRA always gets invoices in order.** With several tills, or after the
  internet was down, invoices reach KRA strictly in number order with no
  gaps, even if a send is cut off half way.
- **Stock reported to KRA.** Goods received, adjustments, write-offs and
  returns are sent to KRA as stock movements, with the remaining stock.
- **KRA QR on every receipt.** Thermal receipts print the QR as a picture
  that works on any ESC/POS printer (switchable to the printer's own QR in
  Settings → Printer), and the WhatsApp receipt image carries it too.
- **KRA product settings sync.** A product's tax type and KRA item class
  set on one till now reach every till in the shop.
- **F12 to charge.** F12 opens the payment step; F12 again takes the
  payment. Cash is two key presses.
- Under the hood: migration v31 (per-line tax on order items), cloud
  schema `db/deploy-v1110-etims-order.sql`, `etims` function v3, one
  shared money fixture (`testdata/money_lines.json`) pinning the Go and
  TypeScript maths to the same answers.

## v1.10.0 — KRA eTIMS, real profit, a cart that shows everything

- **KRA eTIMS (OSCU).** Connect the shop's eTIMS device in Settings →
  eTIMS and every paid sale is signed by KRA in the background. Receipts
  become **TAX INVOICES** with the SCU number, signature and a
  verification QR, on screen and on thermal paper. Returns go to KRA as
  credit notes. Checkout never waits on KRA, offline sales queue, and the
  cloud keeps one gapless invoice sequence across all tills in a shop.
  Products register with KRA automatically; tax type (A to E) and KRA item
  class can be set per product. See docs/ETIMS.md.
- **Profit = sell minus buying price.** Reports now read: Sales − VAT −
  buying price = **Profit**, then − expenses − write-offs = **What you
  keep**. VAT never counts as profit. Items sold without a buying price
  are flagged instead of quietly counting as 100% profit.
- **Profit on every sale.** The order screen shows the profit on that sale
  for owners and managers (cashiers never see buying prices), and the
  product form shows "You make KES X on each" as you type.
- **The cart shows every item.** The right side now gives the whole height
  to the items with one big **Charge** button. Tapping it opens the
  payment step, with the items folded into a "5 items · KES 3,500 · Edit"
  bar. Before, the payment form covered everything after the second item.
- **Voids and returns are honest with KRA and with profit.** Voiding a
  sale KRA already signed sends a credit note, so you don't owe VAT on a
  sale that never happened; a sale voided before sending is never sent.
  Returns now come off profit (the refund goes out, the buying price of
  the returned goods comes back).
- **The paper receipt is the tax invoice.** Sales are sent to KRA within
  seconds and the printer waits briefly for the signature. If KRA is slow
  or the internet is down it prints straight away and says so.
- Under the hood: migration v30 (eTIMS outbox, product tax type / class),
  cloud schema `db/deploy-v1100-etims.sql` and the `etims` function, a
  receipt that always loads the latest copy of the sale.

## v1.9.1 — Review fixes for the multi-business release

- **Payment routes stay current.** Tills re-check where their M-Pesa money
  goes when sync starts and every 30 minutes. A shop verified for its own
  short code starts getting prompts without anyone opening Settings, and
  a till that was refused once recovers on its own.
- **New founding-business stores work out of the box.** A store our own
  business creates later uses the shared KCB till by default (v1.9.0 only
  set this up for Main Store, so a second store would have been refused
  M-Pesa prompts). Cloud: `db/deploy-v191-platform-default.sql`, applied.
- **Safer updates.** The release job now prints ready-to-run OTA SQL built
  from the exact signed bytes, and tills accept a manifest stored with the
  release file's trailing newline instead of refusing the update.
- A long shop name with non-English letters is shortened without breaking
  a character.

## v1.9.0 — One cloud, many businesses; weighed goods and expiry dates

The first release where LedgerPOS can be sold to a second business. Until
now the cloud assumed one shop: every new install joined Main Store, new
shops showed the first shop's demo stock, and every M-Pesa prompt said the
same name and paid the same till. This release also ships the v1.8.0 work
(weighed quantities, batches and expiry) that was never released on its own.

- **Each business is its own cloud.** A shop set up from scratch now
  registers as a new business with its own store and owner till. Store
  lists, store creation and the waiting-device pool only show your own
  business, and the store registry is no longer readable by anyone with
  the app key. Fresh devices never auto-join someone else's shop.
- **Join links join the right team.** A join link or owner sign-in is
  refused on a till that already holds products, sales or customers, so
  a working shop can't be pulled into another team by accident, and an
  approved till keeps its team. If the cloud does move a till, its unsent
  events are held back instead of landing in the new team.
- **New shops start empty.** No demo print-shop products or stock in a
  new shop: one "General" category and nothing else.
- **Each shop is paid on its own numbers.** Settings → Payments has a new
  **Where customers pay** panel: your till or paybill and the name
  customers see. Our own stores keep the shared KCB till as before.
  Another business gets prompts to its own short code once that short
  code is verified, and until then the prompt is refused and the
  customer pays the shop's till directly, so no money lands on the wrong
  till.
- **Owner login can't be taken over.** Once an owner account exists, no
  till can overwrite it, and owner usernames are unique.
- **Weighed goods (from v1.8.0).** Products have a unit (pc, kg, g, l,
  ml, pack, box, dozen, m) and the till sells fractions: 0.5 kg, 250 g.
  Quantities are stored as whole thousandths, like cents for money, so
  totals never drift. Receipts, reports and CSV all show the real amount.
- **Batches and expiry (from v1.8.0).** Goods-in can record a batch
  number and expiry date. Sales take the batch that expires first, a loss
  can name the batch, and a new expiry report shows what is about to go
  off.
- **Customer screen.** A second monitor facing the customer shows each
  item and the total, the change, and for M-Pesa the exact amount and the
  till or paybill to pay. Open it from the monitor icon in the cart.
- **Receipts are honest about tax.** A receipt with a buyer KRA PIN now
  says **INVOICE** and "Not an eTIMS tax invoice" instead of TAX INVOICE,
  until real eTIMS submission lands.
- **Phones and screens.** The app now fits on a phone. Stock badges read
  "46 in stock" and "3 left", the 7-day chart no longer clips, dates are
  day-first everywhere (14 Nov 2026), and inventory actions are clearer.
- **Under the hood:** migrations v27/v28 (milli quantities, batches) and
  v29 (indexes on 7 foreign-key columns), cloud schema
  `db/deploy-v190-multitenant.sql` and `db/deploy-v171.sql` (internal
  sign-in helpers locked), `buni-stkpush` routes per store, CI deploys
  only from main and only after tests pass, and the nightly COGS test
  flake is fixed.

## v1.7.0 — Shopkeeper's ledger: margin, opening balances, reversals, disposals

The second wave of the deep research (the friend's SmartPOS schema — 54
tables and a 37 MB production dump — plus OSPOS, FloCafe, managiha,
BizYangu and the Tuma M-Pesa fork). Where v1.6.3 made the database an
accountant, this one makes it an auditor that can prove its own numbers.

- **Gross margin, finally true.** Every order line now freezes the
  product's cost at sale time (`cost_cents` on the line — the OSPOS
  pattern; without it margin is only right while costs stand still).
  Daily and monthly reports gained **cost of goods, gross profit and
  margin %**, and top products now show profit per product, not just
  takings. Existing lines were backfilled with current costs as the best
  available approximation.
- **Opening balances are real documents.** A customer's carried-in debt
  (the old notebook balance) is now a first-class ledger row — receipted,
  disputable, reversible — instead of a bare number nobody can match a
  payment against (SmartPOS learned this the hard way: KES 216,880 of
  unallocated receipts).
- **Soft reversals.** Manual ledger entries (opening balances, walk-in
  payments, adjustments) can be reversed with a reason: the reversal is a
  new mirrored row pointing at the original — money rows are never edited
  or deleted. Double reversals are refused; order charges stay on the
  returns/void path so stock and money move together.
- **The ledger remembers where it stood.** Every customer ledger row now
  snapshots the balance it produced (`balance_after`) — the SmartPOS
  watchdog lesson. A drifted balance is now provable, not invisible.
- **Structured losses.** Inventory gained **Record loss**: expired,
  spoilt, lost, damaged, other — guarded deduction, DISPOSAL ledger rows,
  and a disposal report (and daily/monthly write-off totals) with the
  loss value computed from product cost.
- **System health, self-audited.** Settings → System gained a health
  panel: schema version, all declared indexes verified as present, sync
  queue depth (pending / failing / dead), customer-ledger and stock
  projection reconciliation with the drifted names listed, and the newest
  backup snapshot. Before it breaks your day-end, the till tells you.
- **Under the hood:** migration v26 (two new columns + two composite
  indexes), team-sync carries the cost snapshots and balance snapshots,
  demo parity for all four new surfaces, 5 new Go integration tests, and
  the live smoke suite grew from 84 to 115 checks.

## v1.6.3 — Shop brain: stock ledger, returns, expenses, wholesale prices

A deep study of a friend's Kenyan SmartPOS (its full 54-table MySQL dump,
26 page snapshots, screenshots) plus the big open-source POS systems
(OSPOS, Tuma's M-Pesa fork, Store-POS) fed this release. The theme: the
database stops being a counter and becomes an accountant.

- **Stock ledger (the headline).** Every stock change — sale, void
  restore, manual adjust, PO goods-in, stock-take apply, customer
  return — now writes an append-only `stock_movements` row: kind, signed
  delta, balance after, who, which till, what referenced it. Inventory
  got a **History** button per product (the full audit trail), and the
  ledger starts from an OPENING anchor per product so day-one stock is
  auditable. Wrong numbers can now be explained, not just corrected.
- **Returns & refunds.** The Orders page gained a **Return** action on
  paid sales: pick lines and quantities, choose refund by cash or store
  credit (with the customer's account), give a reason, and the till
  mints a `RET-` document, restocks the shelf, and records the refund.
  Partial returns are fine — each line tracks what is still returnable,
  over-returns are refused with a readable message.
- **Expenses.** The money side of the day finally lives in the till:
  seeded types (Rent, Electricity, Internet/Airtime, Transport,
  Salaries, Supplies, Maintenance, Other), an `EXP-`-numbered log, a new
  **Expenses** page, and the daily/monthly reports now show money out,
  money back (returns), **net sales**, stock value on the shelf, and
  low-stock alert counts.
- **Wholesale prices.** Products can carry a wholesale price, customers
  a price tier; pick a wholesale customer at the till and the cart
  auto-prices (manual overrides still win). Inventory marks low stock
  per product (its own threshold, or the shop default).
- **Under the hood:** 11 hot-path indexes (orders, items, payments,
  ledger, audit), returns/expenses/team-sync over the same encrypted
  Supabase events as everything else (older tills skip unknown events
  gracefully), new permissions (`returns.manage`, `expenses.view`,
  `expenses.manage`) unioned into the seeded roles by migration, and the
  smoke suite grew to 101 checks — the whole returns/expenses/ledger
  surface is exercised against a live server on every release.

Schema is at **v25** (v22 ledger + indexes, v23 returns, v24 expenses,
v25 wholesale tiers). Migrations are additive and idempotent; a till can
be updated one device at a time as always.

## v1.6.2 — WhatsApp opens WhatsApp: the app, the contact, every till

Customer complaints on v1.6.1, fixed one by one:

- **"We share on WhatsApp but it doesn't open the app."** The desktop
  Share now asks the **Go host itself** to launch the customer's chat
  (`POST /api/v1/whatsapp-open` — the host process hands
  `whatsapp://send` with phone + caption preloaded straight to the OS,
  no "Open WhatsApp?" dialog, no WebView2 moodiness). WhatsApp Desktop
  opens the conversation ready; if WhatsApp is not installed the screen
  says so honestly. The v1.6.1 in-page deep link and wa.me stay as
  fallbacks for browser-only tills.
- **"This interface is on the admin ones alone, the cyber PC is not
  showing it."** The WhatsApp contact buttons on Orders and the Design
  Board are no longer `orders.notify`-only: any role that can sell
  (`pos.sell`) sees and uses them. Every till's local roles got
  `orders.notify` unioned in by a database migration, and the Cashier
  preset carries it for new shops — the cyber-café machines are first-
  class users now.
- **"It asks which app to use and the contact doesn't load."** The
  contact-a-customer modals (order drawer, design board) now open the
  chat directly through the same app-first flow — number + caption ride
  the link, so the contact is loaded before WhatsApp even appears. The
  OS share sheet is never on the chat path (it stays available for the
  branded PNG where the device supports it).

Also: Kenyan numbers normalize everywhere (07…, 7…, +2547… → 2547…) so
the contact loads whether it came from checkout, CRM, or the payer's
M-Pesa leg; the smoke suite grew to 84 checks with two WhatsApp-app
checks; the schema is at v21 (union-only backfill, admin edits and
custom roles untouched).

## v1.6.1 — Share on WhatsApp that actually shows up on the desktop PC

### What was wrong

v1.6.0 put the Share button back, but it lived *inside* the receipt
modal — and the till a shop runs on Windows was still on v1.5.0, where
the button did not exist at all. From the cashier's chair: "the Share
via WhatsApp button is not showing on the desktop PC." On top of that,
the desktop's no-file-share fallback dead-ended in a downloaded file and
an open browser tab — nothing that opens the WhatsApp **app** itself.

### The fix — one Share, every device

- **The button is now impossible to miss.** "Share on WhatsApp" sits
  directly on the *Sale complete* screen (between "Start a new sale" and
  "View receipt"), and stays in the receipt modal. Same one-tap action,
  no modal hunting.
- **Desktop PCs open the installed WhatsApp app itself.** The receipt
  PNG lands on the **clipboard** (and in Downloads as a backup) and the
  `whatsapp://send?phone=…` deep link jumps the **WhatsApp desktop app**
  straight into the customer's chat with the thank-you typed — the
  cashier presses **Ctrl+V, then Enter** and the picture is on its way.
  First time only, Windows asks "Open WhatsApp?" — tick **Always
  allow**. No WhatsApp app on that PC? WhatsApp Web stays one click away
  ("Open WhatsApp Web instead" under the button).
- **Phones keep the one-tap sheet** (image + caption straight into
  WhatsApp) wherever the browser supports file sharing; the gateway path
  (PAID order + token) is still the silent first leg everywhere.
- The whole tree lives in one tested module (`lib/receipt-share.ts`):
  server queue → native share sheet → desktop app hop → wa.me web.

### Notes for the shop

- The deep link needs the WhatsApp desktop app installed and logged in
  (WhatsApp Desktop from the Microsoft Store or whatsapp.com). Without
  it, the button still saves the image and offers WhatsApp Web.
- Clipboard paste works in the LedgerPOS app and in Chrome/Edge; if the
  clipboard is blocked, the toast says so and the Downloads copy is the
  drag-in fallback.

## v1.6.0 — the Share button is back, receipts you can prove, orders you can find

### Share via WhatsApp — the image, three ways

The whapi gateway is still under review, so the manual path is back —
and it sends the **branded receipt image**, never bare text:

- **Server leg (gateway connected):** the receipt screen's Share button
  queues the branded image straight to the customer's number — one tap,
  the customer receives the picture with the thank-you caption on the
  shop's own WhatsApp. It is an honest re-send: "I didn't get it" is the
  button's reason to exist, and every attempt lands in the Settings
  queue list and the audit log.
- **Device share (no gateway):** the same PNG rides the phone's share
  sheet (image + caption into WhatsApp) where the device supports file
  sharing — on a LAN HTTP till the button saves the image and opens the
  customer's chat with the caption typed; the cashier drags the picture
  in and presses send.
- **Format:** PNG on purpose — for a text receipt it is *smaller* than a
  JPEG at usable quality, it is lossless (the invisible watermark's
  exact layer survives every lossless copy), and WhatsApp accepts it
  like any photo.

### The invisible watermark — proof you can verify

Every branded image now carries a hidden, HMAC-signed payload (order id,
issue time, total) keyed with a per-shop secret that never leaves the
shop (it rides team sync so any till can verify any till's receipts):

- Two layers: an exact one that survives every lossless copy, and a
  JPEG-survivable one (majority-voted cells in a dedicated white strip)
  that rides out WhatsApp's own re-encoding and screenshots of flat
  areas.
- **Verify a receipt:** Settings → WhatsApp → *Verify a receipt image*.
  Upload the screenshot a customer sent "as proof": the shop reads its
  own hidden mark and answers plainly — genuine, or not issued by this
  shop / modified past recovery; for genuine ones it also compares the
  watermarked total against the order **as it exists now** and flags
  doctored amounts, and refuses VOIDED receipts as proof of anything.
  Edited amounts, AI-generated fakes and foreign shops' receipts fail.

### The receipt content audit — every copy reconciles

All four renderers (branded image, thermal paper, browser print, on-screen)
were audited against a Kenyan counter's needs and now agree:

- Contact row (shop phone · address) and **KRA PIN** where set; a buyer
  PIN turns the document into a **TAX INVOICE** with the buyer's PIN on
  it (eTIMS habit).
- **Subtotal → Discount (with the reason) → Points redeemed as money →
  VAT (rate + "included" when tax-inclusive) → TOTAL** reconciles on
  every renderer — points redemption prints the shillings it took off,
  not just "120 pts", and VAT-off shops no longer print "KES 0.00" rows.
- **Honest payment legs everywhere**: an unconfirmed M-Pesa leg says
  "M-Pesa (pending)" on paper, browser and image alike — a pending
  sale's image carries a **\*\*\* PENDING \*\*\*** banner and a voided
  one \*\*\* VOIDED \*\*\*; neither can be mistaken for proof of
  payment.
- Gift-card codes minted by the sale print on every copy (the code IS
  the value); tab charges show the customer's **balance after this
  charge**; the on-screen receipt shows the paid-at time (an STK sale
  paid at 10:02 no longer prints 09:55).

### Orders you can actually find

- The Orders page gained **server-side date filters (Nairobi calendar
  days — a 23:59:59 sale belongs to its own day), a cashier filter**
  (Admin/Owner only — scoped staff see their own sales, and the picker
  refuses to leak the roster) **and pagination** (50 rows a page).
- Case-insensitive customer + quote search on the cloud Postgres (bare
  LIKE was case-sensitive there).

### Fixes for the pages nobody was watching

- **Reports**: dates are Nairobi-local (midnight-to-3am sales no longer
  land on yesterday), best sellers finally render, all-shop view no
  longer trips on per-day series, the payment-split bars are
  proportional (the old 12% floor showed 48% for a 10% share), and the
  consolidated average is total ÷ count (the old average-of-averages
  read 5,500 for a real ~1,089).
- **Inventory**: restoring an archived product no longer wipes its
  stock, tracking flag and barcode.
- **Suppliers**: a purchase-order line's unit cost no longer multiplies
  by 100 twice (a KES 50 part priced as KES 5,000).
- **Design board**: creating a job follows the one true rule
  (`orders.assign` — the front desk hands work to the studio) at every
  layer; staff without it only see jobs assigned to them.
- **WhatsApp queue**: an order that vanished can no longer starve every
  later send (the job fails instead of panic-looping at the head of the
  batch), and demo boxes (SEED_DEMO=true) no longer inherit production
  secrets from the cloud vault.

### For the record

- Smoke suite grew to 82 checks (orders filters + pagination, watermark
  roundtrip, share-button server leg, receipt-HTML audit rows); Go tests
  20 packages, vitest 126.
- Known notes: on a LAN HTTP till the Web-Share sheet is unavailable
  (browsers require HTTPS for file sharing) — the Save + chat fallback
  is the expected path there; payment-label wording still varies
  slightly between modal and server renderers (cosmetic, tracked for
  v1.6.1); receipt verification stays admin-only (Settings) for now.

## v1.5.0 — tabs for anyone, WhatsApp receipts that send themselves

### Tab: charge anyone, no setup (the "button not clickable" fix)

- **Root cause of the dead button:** until v1.4.7 a customer needed a
  credit limit before tab charges unlocked — nobody had one, so the
  button never lit up. That gate is gone for good.
- **New policy: a tab is always allowed for any customer.** No
  eligibility flag, no credit-limit requirement, no blocklist. Pick the
  customer, press the button, done — whether or not they were picked
  beforehand. The credit-limit field stays on the Customers page as an
  advisory number only; refusing a tab is a human call at the counter,
  never a software stop.
- **The customer list is right there when you tap Tab** — the roster
  loads the moment the tab panel opens (no typing needed), and typing
  just narrows it. Enter picks the first match. Store credit stays a
  completely separate tender with its own balance rule.
- Backend: the charge moves the customer's balance atomically inside
  the checkout transaction (two tills can never lose an increment);
  stock is still checked before the tab is created and deducted once at
  settle.

### WhatsApp: branded receipt images, sent automatically

- **Automatic-only.** The manual WhatsApp button is gone; a paid sale
  enqueues exactly one WhatsApp job by itself and the customer receives
  a **branded receipt image** — the shop's logo (or a brand-colored
  monogram), itemized lines, discount, VAT, TOTAL, and the M-Pesa code —
  with a short English caption ("Thank you for shopping with {store} —
  we're glad you chose us"). No SMS/email fallback: Safaricom already
  texts the customer about the payment.
- **One gateway: whapi.cloud.** Admin pastes the API token once per till
  in Settings → WhatsApp (the number is QR-linked on whapi's side),
  presses Send test, and every paid sale after that delivers on its
  own. No token = nothing is queued and the sale completes normally.
- **Zero cashier steps, zero risk to the sale.** Sending is best-effort
  like printing: it never blocks or fails a checkout. Retries are
  bounded (5 attempts, a minute apart); permanent failures land in
  Settings → WhatsApp → Failed sends with a Retry button. Voided sales
  cancel their queued receipt. The token never team-syncs.
- Receipt images render server-side (`receipt_image.go`) from the same
  data as the paper receipt, so the two can never disagree.

### Also

- Settings → WhatsApp is the only WhatsApp surface: token, auto-send
  toggle, one-click test send, failed-sends list with retry. The old
  provider presets (ultramsg/custom) and shop-number fields are gone.
- Regression sweep: full Go suite + 108 vitest + E2E smoke extended
  with v1.5.0 checks (zero-limit tab charge, WhatsApp admin endpoints).

## v1.4.7 — daily report hotfix (found by the 58-check E2E sweep)

- **The daily report 500'd on any day that HAD sales.** SQLite's AVG()
  returns a float and the summary scanned it into an integer — quiet
  days worked (NULL → 0), busy days broke. Fixed with an integer CAST;
  a regression test locks a sales-day + an empty-day summary.
- Design-board refusals are 403s now, not 500s: designers cannot create
  jobs (front desk/owners do) and cannot move jobs assigned to others —
  both are policy, not server faults.
- The E2E smoke suite was realigned with the product (seed product names,
  design-board roles, retired Daraja settings keys) and taught to switch
  the Buni route off locally; it runs 58/58 against a live server.

## v1.4.6 — WhatsApp receipts, team-visible shifts, honest tab guidance

### WhatsApp receipts to the customer's number (the headline)

- **Every receipt gains a WhatsApp button.** One tap opens the shop's own
  WhatsApp with the receipt already typed to the customer's number — the
  cashier presses send. Zero configuration, works from day one, cannot
  break the money path.
- **Automated sending is opt-in**: Settings → WhatsApp → pick a gateway
  (whapi.cloud / ultramsg presets or a custom endpoint), paste its API
  key, flip auto-send on. Every completed sale with a customer phone then
  delivers its receipt without anyone touching a phone.
- Delivery is a persistent queue (`whatsapp_jobs`) drained by a worker
  with bounded retries — a restart never loses a receipt; permanent
  failures land in the audit log and the order's timeline. The gateway
  key is a masked secret that never team-syncs.
- Receipt text is one source of truth shared by both paths: bold store
  name, aligned item/totals block, M-Pesa code, VAT, served-by. An
  unconfirmed M-Pesa leg reads "M-Pesa (pending)" — never "Paid".

### Shifts are now team-wide (the "not visible on Admin" report)

- A shift opened on one till reaches every other till's Shifts page the
  moment it opens, and its close-out travels too (replay-keyed, exactly
  once). Before this release shifts were the one major entity that never
  left the machine they were opened on — an admin on another device
  simply could not see them.

### Tab (charge-to-account) guidance

- The tab charge button is guarded by design: pick a customer who has a
  credit limit, or the button stays disabled. What changed is that the
  rail now SAYS what unlocks it — every blocked state (no customer yet,
  no match, cash-only customer, offline) names the exact fix instead of
  a dead button.
- Pressing Enter in the tab-customer search picks the first match.

### Also

- The paper receipt no longer prints "(pending)" next to an unconfirmed
  M-Pesa leg; the M-Pesa code row prints only once the code exists.
- New database migration v20 (shifts.client_uuid + whatsapp_jobs).

## v1.4.5 — product creation unblocked (SKU 2067)

- **"Can't add products — product failed sku 2067" is fixed.** The old
  generator drew blank-SKU product codes from a fixed window that the
  fleet had exhausted; every new product hit the unique constraint. The
  generator is now date+random (unbounded), duplicate SKUs answer with a
  clear 409, and CSV imports fall back safely. Existing SKUs untouched.

## v1.4.4 — sales privacy, till attribution, single payment rail

### Sales visibility & accountability (the headline)

- **Only Admin/Owner browse individual sale records.** A new
  `orders.view.all` permission gates the whole order surface (list,
  detail, receipt, timeline, notes, void, WhatsApp notify, customer
  purchase history, held carts). Staff without it see only their own
  sales — probing URLs or ids answers "not found" and reveals nothing.
- **Every sale now carries its originating till** (`device_id`), completing
  the traceability chain: till → cashier → timestamps → payment legs →
  status. The daily report gains a **By till** breakdown that reconciles
  to the orders screen by construction.
- Live reports reconcile: daily/monthly tenders are now keyed to the
  parent order's window (the midnight-crossing skew is gone). Shift X/Z
  keeps real cash-drawer semantics.
- WebSocket broadcasts no longer carry line items or totals — a staff
  client sees "Order ORD… paid", nothing more.
- Other staff's shift Z reports need `reports.view`.

### Payments

- **"Duplicated MSISDN" fixed at the source**: a 75-second per-order
  cooldown refuses a second STK push while a prompt may still be on the
  customer's phone (KCB error 4999), with a friendly counter message; the
  raw KCB error text is translated everywhere; the Resend button is locked
  while a prompt is live.
- **Paystack and Daraja rails retired** (owner decision — unused since the
  Buni migration). Removed: providers, routes, CSP entries, edge-function
  mirrors, the Card tender tile, card split legs, and all config/secrets
  (edge secret + cloud config rows deleted). Historical card payments stay
  readable everywhere (orders, receipts, reports). M-Pesa STK (Buni),
  manual M-Pesa, cash, store credit, loyalty and splits (cash/credit/
  M-Pesa) are the tenders. If card acquiring is ever needed again, it
  returns as a NEW integration — the old one was removed, not disabled.
- Unconfirmed payments still never complete by themselves: callback-only
  completion, fail-closed amount gate, exactly-once claims.

### Performance (the ones that pay rent at fleet size)

- Offline queue: failed-sale bookkeeping went from rewriting the entire
  queue per failure to a single-record update; badge counts no longer
  re-walk the queue three times per flush.
- Checkout number allocation: the daily "heal" probe uses the index range
  instead of a LIKE scan inside every sale's write transaction.
- Receipt printer worker no longer takes the checkout write lock every 2s
  when idle.
- POS screen: product reloads can no longer stack on a reconnect.

### Android client (new)

- `ledgerpos-android-<version>.apk`: a thin LAN terminal for a till in
  serve mode. First-launch Connect screen captures the till address; the
  app never falls back to the demo backend. Built by CI on every frontend
  change; release-signed once the keystore secrets are configured.

### Docs

- New: `docs/GUIDE-CASHIER.md`, `docs/GUIDE-ADMIN.md`,
  `docs/TROUBLESHOOTING.md`, `docs/DEVELOPER.md`, `docs/OPERATIONS.md`,
  `docs/DEADLOCK.md`, and this changelog.

## v1.4.3 — hardening release

- STK supersede is now one transaction on all rails; a completed push can
  no longer be resurrected by a retry.
- Admin password change refuses the seeded default passwords.
- Paystack webhook edge function gained a 256KB body cap (DoS guard).
- payments(status, completed_at) index for X/Z and daily reports.
- The download-site version is derived from the release manifest (the
  site can no longer drift from the release train).

## v1.4.2 — fleet + brand

- Buni account reference on the customer prompt became the stable brand
  tag `7853959-CDC` (was `-ORD2` fragments).
- Cloud DB hardening: RLS closed on 8 tables, anon write grants revoked
  (incl. TRUNCATE), app_config writes admin-only.

## v1.4.1 — install fix

- The OTA offer could loop forever ("install v1.4" after installing) —
  fixed; store-name edits persisted reliably.

## v1.4.0 — KCB Buni is the M-Pesa rail

- Buni STK via Supabase Edge Functions (keys never on tills), callback-
  driven completion, real-money E2E verified. Paystack demoted to
  fallback (later retired in v1.4.4). Signed OTA update train.

## Known limitations (honest list)

- **No returns document** — refunds of taken money are a void + refund-
  owed flag; the money moves on the provider dashboard. A returns flow is
  the top roadmap item.
- **No cash pay-in/payout ledger on shifts** — drawer drops/expenses make
  Z variances look worse than they are; note them on paper.
- **No per-product stock movements ledger** — stock truth is guarded
  quantity updates + audit rows; FEATURES.md's old claim of a movements
  ledger was removed.
- **eTIMS not integrated** — buyer KRA PIN and VAT exports are ready;
  integration waits for KRA enforcement timelines.
- **Local till DB is unencrypted** — use OS disk encryption; a stolen till
  can read synced data at rest (staff API access is still scoped).
- **Sync replicates all tills' orders to every till's disk** (needed for
  offline ops) — reading is scoped per user; at-rest scoping is a future
  sync-filter feature.
- **`sync_events` grows unbounded** — pruning is an owner decision away.
- **Discount reporting is thin** — order-level discounts are stored and
  audited but not yet aggregated as a report line (sales CSV next).
- **Two stocktake systems exist** — prefer Inventory → Stock count; the
  supplier-screen stocktake is legacy and will be retired.
- **Print via the OS dialog on Windows** uses driver rendering, not raw
  ESC/POS — set the printer target to the ESC/POS device for best
  receipts.
- **The Android APK is a LAN terminal** — it needs a till running in serve
  mode on the shop network; it is not a standalone cloud POS (deliberate:
  money logic stays in the audited Go binary).
