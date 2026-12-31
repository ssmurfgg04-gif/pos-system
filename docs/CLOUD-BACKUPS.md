# Backups of the online service

What keeps the shops' shared data safe in the Supabase project
(`ledgerpos-backups`), and how to get it back. For a till's own backups see
`docs/OPERATIONS.md`.

Everything below runs by itself on Supabase's free plan. There is no secret
to add anywhere.

## What there is

| Copy | When (Nairobi) | Kept | Where |
|---|---|---|---|
| Quick copy | 03:30 | 14 nights (7 once the data passes 20 MB) | table `snapshots.daily`, inside the database |
| Locked file | 03:45, tried again 05:45 and 07:45 | 30 nights | private folder `cloud-backups` in Supabase Storage |
| The tills | always | | each till's own database, on its own computer |

Each locked file is downloaded again, opened and compared with what was saved
before the night counts as good. GitHub asks every morning at 08:30 whether
there is a good file under 30 hours old, and emails the repository owner if
there isn't.

| If this happens | Use |
|---|---|
| Rows deleted or spoiled by a mistake or a bad update | quick copy, or a locked file for an older night |
| The `snapshots` tables are gone or were skipped (database over 400 MB) | locked file |
| **The whole Supabase project is deleted or lost** | **neither: both are inside it.** The tills still have their own databases. Download a file now and then to cover this (below). |

Not copied: payment and KRA keys (they stay in Vault and are typed in
again), and product photos.

## Get data back

In the Supabase dashboard, open **SQL Editor** and run these one at a time.

1. See which copies there are:

   ```sql
   select file, created_at, row_count from snapshots.cloud_jobs
   where action = 'save' and ok order by created_at desc;
   ```

2. Bring the newest one back (or name one: `cloud_fetch('ledgerpos-….lpb')`).
   This changes nothing in the shops' data:

   ```sql
   select snapshots.cloud_fetch();
   ```

3. Wait a minute, then check it arrived:

   ```sql
   select file, fetched_at from snapshots.fetched order by fetched_at desc;
   ```

4. Put back every row that is missing. Rows that are still there are never
   changed or removed, so this is safe to run twice:

   ```sql
   select * from snapshots.restore_missing(
     (select data from snapshots.fetched order by fetched_at desc limit 1));
   ```

   For one table only, add its name: `…limit 1), 'sync_events');`

To use a quick copy, skip steps 1 to 3 and restore from it:

```sql
select * from snapshots.restore_missing(
  (select data from snapshots.daily where taken_on = '2026-12-30'));
```

**Rows that are there but wrong.** `restore_missing` leaves them alone. Look
at the old version first, then delete only the wrong rows and run step 4:

```sql
select r.* from snapshots.fetched f,
  jsonb_populate_recordset(null::public.sync_stores, f.data->'sync_stores') r;
```

## Keep a copy outside Supabase

In the dashboard: **Storage**, `cloud-backups`, pick the newest file,
**Download**. The file is locked, but it holds customers' details, so keep it
somewhere private and never in this repository, a release or a run file, even
if the repository is private.

It opens with a key that must be kept **apart from the file**, for example in
a password manager. To read the key, in SQL Editor:

```sql
select decrypted_secret from vault.decrypted_secrets where name = 'cloud_backup_key';
```

To open the file on a computer (Node 22.18 or newer):

```bash
BACKUP_KEY=... node scripts/open-cloud-backup.ts ledgerpos-….lpb shop-data.json
```

The project's `service_role` key also opens files made while it was in use:
`SERVICE_KEY=…` in place of `BACKUP_KEY=…`.

**Into a brand-new project:** follow `db/bootstrap/README.md`, run
`db/deploy-v1180-snapshots.sql` and `db/deploy-v1190-cloud-backup.sql`, deploy
the `cloud-backup` function, load `shop-data.json` into
`snapshots.fetched (file, data)`, then step 4.

## When the check fails

```sql
select created_at, ok, note, file_bytes from snapshots.cloud_jobs order by created_at desc limit 5;
```

- `note` says what went wrong. Try again with `select snapshots.cloud_save();`
- `ok` is empty: the server function never answered. Look at the
  `cloud-backup` function's logs. A function gets 2 seconds of processor time
  and 256 MB of memory, so once the shop data is many times today's 8 MB the
  copy will need splitting into parts.
- No rows for last night: the schedule isn't running. Check
  `select * from cron.job_run_details order by start_time desc limit 5;`

## Setting it up on another project

Run `db/deploy-v1190-cloud-backup.sql` and
`supabase functions deploy cloud-backup --no-verify-jwt`, then
`select snapshots.cloud_save();` and look at the first query above a minute
later.
