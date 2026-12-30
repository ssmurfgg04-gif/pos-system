# LedgerPOS: a POS system for shops in Kenya

LedgerPOS is a point of sale (POS) system for Kenyan shops. It takes M-Pesa
and cash, counts stock, tracks customers who owe you, works out VAT, and keeps
selling when the internet is down. It runs on Windows, Mac and Linux.

![The LedgerPOS sell screen: products on the left, and a sale paid part by M-Pesa and part by cash on the right](scripts/assets/site/static/img/till.webp)

**[Download the latest version](https://github.com/ssmurfgg04-gif/pos-system/releases/latest)**
or read [how to set up your shop in seven steps](docs/GET-STARTED.md).

## Who it is for

Dukas, minimarts, hardware shops, chemists, beauty shops and print shops:
anywhere with a counter, a computer, and customers who pay by cash or M-Pesa.
One shop or several branches, one till or many. It is not made for
restaurants, and it doesn't take card payments.

## What it does

- **M-Pesa:** customers pay your till or paybill and the cashier types the
  code. A code can't be used twice. Payment requests to the customer's phone
  can be switched on for a shop after a live test.
- **Offline sales:** cash sales and typed M-Pesa codes are saved on the
  computer and sent when the internet is back.
- **Stock:** barcodes, buying prices, low stock, expiry dates, stock counts,
  suppliers, and goods sold by kilo, litre, metre or pack.
- **Sizes and colours:** clothes and shoes as one product, with its own stock,
  barcode and price for every size and colour. Coming in the next version.
- **Customers who owe:** pay later up to a limit, who owes and for how long,
  statements, lay-by and loyalty points.
- **Cash drawer:** open and close the day, count notes and coins, see short
  or over.
- **Receipts:** 58 mm and 80 mm printers, or a picture on WhatsApp.
- **Staff:** a PIN for each person, and roles that decide who can do what.
- **Several tills:** products, sales and stock shared between a shop's tills.
- **VAT:** 16%, zero-rated and exempt goods, and a monthly file for the
  accountant.
- **Languages:** the selling screens are in English and Kiswahili.

## KRA eTIMS

The eTIMS connection (KRA's OSCU route) is built in: tax invoices with KRA's
number and QR code, credit notes for returns, and stock reports. How to
connect a shop is in [docs/ETIMS.md](docs/ETIMS.md).

## Run it from source

You need Go 1.26 or newer and Node 24.

```bash
cd frontend && npm install && npm run build && cd ..
go build -o pos-app .
SEED_DEMO=true ./pos-app      # http://localhost:3000, with sample products
```

Sign in with `admin` / `admin123`. The app makes you change it.

One Go program serves the API and the React screens, and keeps its data in
SQLite (PostgreSQL also works).

### Run your own cloud

A copy built from source works offline on one till. To share between your own
tills, set up your own Supabase project with
[db/bootstrap/README.md](db/bootstrap/README.md), then start LedgerPOS with
`LEDGERPOS_CLOUD_URL` and `LEDGERPOS_CLOUD_ANON_KEY`. The official installers
use the LedgerPOS online service; copies built from source can't.

## Documentation

| For | Read |
|---|---|
| Shop owners | [Get started](docs/GET-STARTED.md), [owner's guide](docs/GUIDE-ADMIN.md), [when something goes wrong](docs/TROUBLESHOOTING.md) |
| Cashiers | [Cashier's guide](docs/GUIDE-CASHIER.md) |
| Developers | [Servers, settings and builds](docs/SELF-HOST.md), [developer guide](docs/DEVELOPER.md), [architecture](docs/ARCHITECTURE.md), [add-ons](docs/ADDONS.md) |

What changed in each version is in the [changelog](CHANGELOG.md). Found a
problem? [Open an issue](https://github.com/ssmurfgg04-gif/pos-system/issues).

## Licence

[PolyForm Shield 1.0.0](LICENSE). The source is public, but this is a
source-available licence, not an open-source one.

- **You may** run LedgerPOS in your own shop or business, host it yourself,
  change it, and share copies along with the licence.
- **You may not** use it to provide a product or service that competes with
  LedgerPOS, such as a rebranded till for other shops or a hosted POS,
  whether you charge for it or not.

This is a summary; the text in [LICENSE](LICENSE) is what counts. Everything
published before this change, up to and including v1.18.0, was under the MIT
licence and stays under it. Parts written by others keep their own licences,
listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
