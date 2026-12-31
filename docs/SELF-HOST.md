# Running LedgerPOS from source, or on your own server

For developers and shops with their own IT person. Shop owners should use
the [installers](https://github.com/ssmurfgg04-gif/pos-system/releases/latest)
and the [setup steps](GET-STARTED.md) instead.

Building and running from source is in the [README](../README.md#run-it-from-source).
Sharing between your own tills is in [db/bootstrap/README.md](../db/bootstrap/README.md).

## What is inside, in detail

- **Dynamic RBAC**, an admin creates any role and edits its permissions
  from a catalog (`pos.sell`, `payments.manual`, `products.manage`,
  `customers.view`, `customers.manage`, …). Seeded system roles:
  **Admin** (everything), **Cashier** (sell, void, manual M-Pesa entry,
  shifts, customer tabs), **Designer** (design/production board).
  Enforcement is server-side only; the UI just hides what you can't do.
- **Suppliers & stock-in**, supplier records, purchase orders that post
  stock with weighted-average costing on receive, and stock takes that
  reconcile counted vs expected with a per-line variance report.
- **Multiple shops, hard isolation**, one box serves many shops: signup
  provisions a shop file, login routes to the correct shop, and tokens are
  shop-scoped (a user can never see another shop's data, verified by
  isolation tests). Server mode only (`ALLOW_SIGNUP=true`); desktop stays
  single-shop. Footprint per shop: a seeded shop database is ~0.2 MB
  (binary 27 MB, installer 10 MB, frontend bundle 0.4 MB).
- **Customer tabs & credit**, regulars take goods now and pay later.
  Each customer has a credit limit (0 = cash only), a live balance, and
  a loyalty balance (1 pt per 100 KES of settled sales). The till shows
  who owes what while tendering, the server enforces the limit at charge
  time, and every charge / payment / correction lands in an auditable
  per-customer ledger. Tabs settle in cash or against an M-Pesa receipt;
  voiding a tab reverses its charge so cancelled sales leave no debt.
- **M-Pesa, three ways**, provider is swappable behind one interface:
  `mock` (demos/training, default), Daraja `sandbox`, Daraja `production`.
  Payment modes: `auto` (STK push, manual fallback), `stk`, `manual`.
  LAN boxes can't receive webhooks, so a **sweeper polls stkpushquery**
  every 5s and completes orders itself; the public callback endpoint works
  too, and both are idempotent.
- **Manual receipt entry (first-class)**, customer pays to the
  till/paybill themselves; the cashier types the 10-character M-Pesa
  receipt code. Format-validated (`^[A-Z0-9]{10}$`), unique-indexed,
  amount-checked. Paying the wrong amount flags a **discrepancy** for
  admin review instead of silently trusting it.
- **Crash-safety everywhere**, integer cents for money, guarded stock
  deduction (`WHERE status != 'PAID'`, no double-deduct even if two
  completions race), persistent `print_jobs` (power loss = reprint on
  boot), idempotent offline sync keyed by `client_uuid`.
- **Offline-first terminals**, the SPA queues cash sales in IndexedDB
  when the network drops, shows a banner, and syncs on reconnect. The
  server replays idempotently, so double-submits are harmless.
- **ESC/POS printing**, 80mm/58mm receipts over TCP (`tcp://host:9100`)
  or USB (`file:///dev/usb/lp0`), retry queue with backoff, browser-print
  fallback at `/api/v1/orders/{id}/receipt`. The brand logo prints atop
  every receipt (toggleable), and the cash drawer kicks automatically on
  cash sales (plus a test button in Settings → Printer).
- **Shifts & reconciliation**, open with a float, close counting the
  drawer; expected cash is computed from completed cash payments, variance
  highlighted. Full audit log of who did what.
- **KRA monthly returns**, Reports → Monthly gives the accountant one
  calendar month of VAT figures (gross, taxable value, VAT collected,
  transaction count, cash/M-Pesa split, per-day chart) and downloads it
  as a CSV to attach to the iTax return.
- **Automatic backups**, a daily 02:00 `VACUUM INTO` snapshot into
  `backups/` (consistent even mid-sale) with configurable retention; a
  manual **Back up now** button lives in Settings → System. Snapshots
  are plain SQLite files, copy them to USB/cloud for off-site safety.
- **Encrypted off-site backup**, every snapshot can encrypt itself
  (AES-256-GCM, your passphrase) and push to your own Supabase project
  over plain Bearer-auth REST (no signing dance, immune to shop-PC clock
  drift), retrying on its own until it lands. One project per shop, so a
  leaked key only ever opens that shop. Nobody commutes to copy files;
  `ledgerpos restore-backup` pulls the newest copy back down and
  decrypts it.
- **Remote owner playbook**, `docs/REMOTE-OWNER.md`: Tailscale tunnel +
  a read-only Owner role, so the owner watches sales, shifts, voids, and
  stock from anywhere without touching the till.
- **Add-ons**, `docs/ADDONS.md`: signed webhooks for sales, refunds and
  low stock, and a read-only assistant key so an AI assistant can answer
  the owner's questions about sales and stock.
- **Self-updating**, the app checks the signed update notice on boot and shows
  admins a banner when a newer build exists; one click downloads it and
  launches the installer (Windows), then quits so the install can land.
  Set `update_channel` to `off` to stay manual.
- **Windows install note**, the installer is currently **unsigned**, so
  SmartScreen shows "Windows protected your PC". Verify first: the file
  must come from the LedgerPOS website, match the published SHA-256,
  and show ProductVersion in file Properties → Details. Then **More
  info → Run anyway**. Never disable SmartScreen, never run copies from
  anywhere else. Full policy: `docs/DISTRIBUTION-TRUST.md`.
- **Barcode scanners (no focus needed)**, hardware USB/Bluetooth
  scanners fire straight into the cart via a global HID listener that
  only accepts scanner-speed keystroke bursts; focused typing into the
  search box works too.
- **Every screen works on phones**, the POS stacks under 1024px with a
  full cart bottom-sheet (add/remove/qty), and the charge modal's
  quick-tender buttons are 48px touch targets.
- **White-label by construction**, every visible string (app name, store
  name/address/phone, receipt footer, currency, VAT %, brand color, till/
  paybill numbers) comes from the settings table, plus an uploadable
  **brand logo** (Settings → Store) shown on login and the topbar.
  No company name is hardcoded anywhere. Secrets are masked (`__SET__`)
  in the API.
- **Fast shift handoff**, 4-digit PIN quick-switch (bcrypt-hashed,
  escalating lockout, rate-limited). JWT 12h, per-request permission
  reload so role edits apply immediately.
- **mDNS discovery**, broadcasts `_pos-server._tcp.local` so terminals
  find the server on the LAN (best-effort; never fatal).

## Server mode

`./ledgerpos serve` runs the
LAN-appliance mode (env-driven, mDNS discovery, 0.0.0.0 bind) for
multi-terminal setups, and `./ledgerpos --uninstall` removes the
Windows desktop install.

## Environment variables

| Var           | Default    | Purpose                              |
|---------------|------------|--------------------------------------|
| `PORT`        | `3000`     | HTTP port                            |
| `DB_DRIVER`   | `sqlite`   | `sqlite` or `postgres`               |
| `DB_PATH`     | `pos.db`   | SQLite file                          |
| `POSTGRES_DSN`|,          | e.g. `postgres://user:pw@host/db`    |
| `SEED_DEMO`   | `false`    | Seed the demo catalog (demos/tests)  |
| `MDNS_ENABLED`| `true`     | LAN discovery broadcast              |
| `ALLOW_MOCK_PAYMENTS` | `false` | Opt-in for the auto-succeeding test provider (tests/demos) |
| `ALLOW_SIGNUP` | `false` | Self-serve owner signup on the login screen |
| `CORS_EXTRA_ORIGINS` | — | Extra browser origins for appliance deployments (the Android client origin is built in) |
| `LEDGERPOS_CLOUD_URL` | — | Your own Supabase project URL (copies built from source have none) |
| `LEDGERPOS_CLOUD_ANON_KEY` | — | That project's anon public key |

(The Paystack env keys retired with that rail in v1.4.4; Buni keys live in
Supabase Edge Function secrets, never on tills — see docs/ACCESS-CONTROL.md.)

**Secrets belong in `.env`, not forms.** Place a `.env` file next to the
database (desktop: `%APPDATA%\LedgerPOS\.env`) with the keys above and
restart the till, payment config becomes zero-touch and nothing
sensitive ever appears in the Settings UI.

## Go real with M-Pesa (Daraja)

1. Settings → Payments → environment: `sandbox` (test credentials) or
   `production`.
2. Fill shortcode, passkey, consumer key/secret. The callback URL is
   optional, polling covers LAN deployments.
3. Leave the mode on `auto`: customers get an STK push; if they pay at
   the till instead, the cashier enters the receipt code. Both complete
   the same order.

## Production notes

- Put the binary on a disk that survives reboots; the SQLite file *is*
  the till. WAL mode + `synchronous=NORMAL` is the right trade for a POS.
- Run it behind Caddy/nginx for TLS if terminals connect over Wi-Fi you
  don't fully trust. Set `TRUSTED_PROXIES` to the proxy's address (comma-
  separated IPs/CIDRs) so per-client rate limits see the real client IP;
  by default `X-Forwarded-For` is ignored. The API uses a strict origin allowlist (same-origin + dev hosts + the Android client; extras via CORS_EXTRA_ORIGINS) (LAN appliance)
 , scope that down if you expose it publicly.
- `GET /api/v1/health` for uptime checks; the audit log is under
  Settings → Audit log.

## Build the installers

Build the installers yourself (cross-compiles all four targets,
CGO-free, from any OS):

```bash
python3 scripts/package_desktop.py 1.1.0   # full pipeline (needs Go + npm + NSIS for the Windows setup.exe)
python3 scripts/build_installer.py 1.1.0   # Windows setup.exe only
python3 scripts/repack.py                  # re-shrink existing installers
python3 scripts/build_site.py 1.1.0        # re-assemble the site only
```
(On Windows use `python` instead of `python3`, and `winget install NSIS.NSIS` for the installer step.)

Packages are zopfli-deflated and kept **under 10 MB each** so the whole
site (landing page + demo + installers, ~37 MB) deploys via Netlify
drag-and-drop; `downloads/checksums.txt` carries the SHA-256 of every
package.

## The website

`scripts/netlify_build.py` builds it, as `netlify.toml` tells Netlify to:

| Address | What the visitor gets |
|---|---|
| `/` | home page and downloads (installers come from the public download folder) |
| `/get-started/` | setup steps for a new shop |
| `/guides/` | eTIMS, M-Pesa, VAT and choosing a till |
| `/share/` | a message to pass on to another shop owner |
| `/demo/` | the whole app in the browser, with sample data and pretend M-Pesa |
| `/portal/`, `/join/` | owner login, and the page join links open |

Pages live in `scripts/assets/site/pages/`. Edit one, then check them all
without building the demo:

```bash
python3 scripts/site_pages.py            # render, check wording and links
python3 scripts/netlify_build.py         # the whole site, as Netlify does it
```

The check refuses prices for LedgerPOS, the word "free" and rewards, because
pricing isn't decided. The site's address in links, the sitemap and the share
message follows Netlify's main address for the site, so a new domain is
picked up on the next deploy. Set `LEDGERPOS_CONTACT_EMAIL` in Netlify to
show a contact address in the footer.

The app's join links and share message use `SITE_URL` in
`frontend/src/lib/site.ts` (creativeconceptspos.netlify.app). Tills keep the
address they were built with, so after a domain change update `SITE_URL` and
`DEFAULT_URL` in `scripts/site_pages.py`, and keep the old address working
until every till has updated.

## Development

```bash
# backend
go vet ./... && go test ./...

# frontend (Vite dev server proxies /api → :3000)
cd frontend && npm run dev

# tests
cd frontend && npm test

# end-to-end smoke (server must be running on :3000)
python3 scripts/smoke_test.py
```

Project layout:

```
internal/
  config/     env config
  database/   dual-driver open, migrations, seeds
  models/     DTOs + permission catalog
  settings/   key/value store with in-memory cache
  auth/       JWT, bcrypt, PIN lockout, rate limiter, middleware
  hash/       bcrypt (dependency-free to avoid import cycles)
  mpesa/      Provider interface, Daraja, Manual validation, Mock
  printer/    ESC/POS renderer + persistent print worker
  mdns/       LAN discovery
  ws/         websocket hub (token auth on first message)
  services/   checkout, payments, void, sync, sweeper, shifts, design, reports
  handlers/   HTTP layer
  router/     routes + permission gates + embedded SPA
frontend/     React 18 + Vite + TS + Tailwind v4 (Ledger design system)
scripts/      E2E smoke test
```
