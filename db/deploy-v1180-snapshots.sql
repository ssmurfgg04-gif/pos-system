-- =====================================================================
-- LedgerPOS v1.18.0: a daily copy of the shop data inside the cloud.
--
-- The free Supabase plan keeps no backups. Every night at 00:30 UTC this
-- copies every table in public into snapshots.daily (one row per day, the
-- data compressed by Postgres) and keeps the newest 14 (7 once the shop data
-- passes 20 MB; none new while the database is over 400 MB). It guards against
-- the likely losses: a bad update, an accidental delete, an app bug that
-- wipes rows. It does NOT survive losing the whole project; for that, use
-- Supabase Pro backups or .github/workflows/cloud-backup.yml.
-- Payment and KRA keys stay in Vault and are not copied.
--
-- Read one table back from the newest copy, for example sync_events:
--   select r.* from snapshots.daily d,
--     jsonb_populate_recordset(null::public.sync_events, d.data->'sync_events') r
--   where d.taken_on = (select max(taken_on) from snapshots.daily);
-- Re-runnable.
-- =====================================================================
create schema if not exists snapshots;
revoke all on schema snapshots from public, anon, authenticated;

create table if not exists snapshots.daily (
  taken_on date primary key,
  taken_at timestamptz not null default now(),
  tables int not null default 0,
  data jsonb not null
);
revoke all on snapshots.daily from public, anon, authenticated;

create or replace function snapshots.take()
returns json language plpgsql security definer set search_path to 'public' as $$
declare t record; doc jsonb := '{}'::jsonb; rows_json jsonb; n int := 0; keep int := 14;
begin
  -- The free plan allows 500 MB. Never let the copies fill it: skip a day when
  -- the database is already over 400 MB, and keep fewer days as shops grow.
  if pg_database_size(current_database()) > 400 * 1024 * 1024 then
    delete from snapshots.daily where taken_on not in (select taken_on from snapshots.daily order by taken_on desc limit 3);
    return json_build_object('ok', false, 'skipped', 'database over 400 MB');
  end if;
  if (select coalesce(sum(pg_total_relation_size(c.oid)), 0) from pg_class c join pg_namespace s on s.oid = c.relnamespace
       where s.nspname = 'public' and c.relkind in ('r', 'p')) > 20 * 1024 * 1024 then
    keep := 7;
  end if;
  for t in
    select c.relname from pg_class c join pg_namespace s on s.oid = c.relnamespace
     where s.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
     order by c.relname
  loop
    execute format('select coalesce(jsonb_agg(to_jsonb(x)), ''[]''::jsonb) from public.%I x', t.relname) into rows_json;
    doc := doc || jsonb_build_object(t.relname, rows_json);
    n := n + 1;
  end loop;
  insert into snapshots.daily (taken_on, taken_at, tables, data)
    values (current_date, now(), n, doc)
    on conflict (taken_on) do update set taken_at = excluded.taken_at, tables = excluded.tables, data = excluded.data;
  delete from snapshots.daily
   where taken_on not in (select taken_on from snapshots.daily order by taken_on desc limit keep);
  return json_build_object('ok', true, 'tables', n, 'day', current_date, 'kept_days', keep);
end $$;
revoke all on function snapshots.take() from public, anon, authenticated;

do $$
begin
  if to_regnamespace('cron') is not null then
    perform cron.unschedule(jobid) from cron.job where jobname = 'ledgerpos-daily-snapshot';
    perform cron.schedule('ledgerpos-daily-snapshot', '30 0 * * *', 'select snapshots.take()');
  end if;
end $$;

select snapshots.take();
