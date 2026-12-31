# Run your own LedgerPOS cloud

LedgerPOS works fully offline on one till. Sharing between tills (products,
sales, stock, team, owner checks, photos, backups) goes through an online
service, which is a Supabase project.

The official LedgerPOS installers use the LedgerPOS online service. **Copies
built from this source code have no online service set up.** If you build
LedgerPOS yourself and want tills to share, create your own free Supabase
project and point your copy at it. Do not point it at the LedgerPOS service:
official release builds are the only ones allowed on it, and other copies
are refused.

## 1. Create the project

1. Sign up at supabase.com and create a new project (any region close to
   your shops).
2. In **Project Settings → API**, copy the **Project URL** and the
   **anon public** key. You will need both later.

## 2. Create the tables and functions

In the project's **SQL Editor**, run these files from this folder, in this
order, each one whole:

1. `db/bootstrap/00-tables.sql` (every table, locked to the public key)
2. `db/bootstrap/10-functions.sql` (every function as of v1.17)
3. `db/deploy-v1180-backend-fixes.sql` (the v1.18 fixes: owner checks,
   keys in Vault, limits, photo and backup folders, daily cleanup)
4. `db/deploy-v1190-invoice-scans.sql` (optional: only for the paid online
   invoice reader; tills read invoices by themselves without it)
5. `db/deploy-v1180-snapshots.sql` and `db/deploy-v1190-cloud-backup.sql`
   (optional: nightly copies, see docs/CLOUD-BACKUPS.md)

Then add the row that tells new tills where they are:

```sql
insert into public.sync_bootstrap (id, project_url, team_code, auto_approve)
values (1, 'https://YOUR-PROJECT.supabase.co', '', false)
on conflict (id) do nothing;
```

To undo the v1.18 step, run `db/deploy-v1180-rollback.sql`.

## 3. Deploy the server functions (optional parts)

With the Supabase CLI (`supabase login`, `supabase link --project-ref YOUR-REF`):

```bash
supabase functions deploy till-files        # product photos and online backups
supabase functions deploy cloud-backup --no-verify-jwt   # nightly copies (docs/CLOUD-BACKUPS.md)
supabase functions deploy invoice-read      # optional paid invoice reader (docs/INVOICE-PHOTOS.md)
supabase functions deploy buni-stkpush       # KCB M-Pesa prompts (needs KCB keys)
supabase functions deploy buni-callback --no-verify-jwt
supabase functions deploy etims              # KRA eTIMS (needs a KRA device)
supabase functions deploy mpesa-code-check   # Safaricom code check
supabase functions deploy daraja-result --no-verify-jwt
supabase functions deploy tuma-callback --no-verify-jwt
```

Payment and KRA services need their own accounts and secrets
(`supabase secrets set NAME=value`); each function's first lines list the
secrets it reads.

## 4. Point your copy at your project

Start LedgerPOS with these two settings, either as environment variables or
in a `.env` file next to the database (desktop: `%APPDATA%\LedgerPOS\.env`):

```
LEDGERPOS_CLOUD_URL=https://YOUR-PROJECT.supabase.co
LEDGERPOS_CLOUD_ANON_KEY=your-anon-public-key
```

Settings → Team then shows sharing as available. The first till registers a
shop and becomes its owner till; set the owner cloud password there before
adding more tills.

## 5. Updates

Copies built from source don't download updates. Pull the latest source,
rebuild, and run any new `db/deploy-*.sql` file named in the changelog.

## Checking it

`db/test/run.sh` builds a throwaway copy of the cloud on any Postgres 16+
and runs the cloud tests, including that one shop can never read or change
another shop's data.
