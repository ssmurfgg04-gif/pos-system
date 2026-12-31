-- =====================================================================
-- LedgerPOS v1.19.0: a locked copy of the shop data in private file storage,
-- every night, with no secret for anyone to add.
--
-- How a night goes:
--   1. pg_cron calls snapshots.cloud_save(). It writes a one-time job number
--      and sends it to the cloud-backup server function (pg_net).
--   2. The function hands the job number back and gets every table of the shop
--      data, packs it, locks it (AES-256) and puts it in the PRIVATE
--      cloud-backups folder.
--   3. It then downloads that file again, opens it and gives it back here.
--      cloud_backup_done() checks it is exactly what left, row by row, and
--      only then marks the night as good.
-- The lock's key is made here at random, in Vault. Nobody types or sees it.
-- A job number works once, for 15 minutes, so the function has no password.
--
-- This sits beside snapshots.daily (deploy-v1180-snapshots.sql), which it
-- does not touch. It does NOT survive losing the whole Supabase project: see
-- docs/CLOUD-BACKUPS.md for what protects what, and how to restore.
-- Payment and KRA keys stay in Vault and are not copied.
--
-- Needs: deploy-v1180-snapshots.sql, the cloud-backup function, and the
-- project's address in public.sync_bootstrap. Additions only. Re-runnable.
-- Undo:
--   select cron.unschedule('ledgerpos-cloud-backup');
--   drop function public.cloud_backup_claim(uuid), public.cloud_backup_data(uuid),
--     public.cloud_backup_done(uuid, jsonb, bigint), public.cloud_backup_fail(uuid, text),
--     public.cloud_backup_health();
--   drop function snapshots.cloud_save(interval), snapshots.cloud_fetch(text),
--     snapshots.cloud_send(uuid), snapshots.all_tables(), snapshots.restore_missing(jsonb, text);
--   drop table snapshots.cloud_jobs, snapshots.fetched;
-- =====================================================================
create schema if not exists snapshots;
revoke all on schema snapshots from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_net with schema extensions;
  end if;
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit)
      values ('cloud-backups', 'cloud-backups', false, 47185920)
      on conflict (id) do update set public = false;
  end if;
  if not exists (select 1 from vault.secrets where name = 'cloud_backup_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'cloud_backup_key',
      'Opens the files in the cloud-backups folder. Deleting it makes them unreadable.');
  end if;
end $$;

-- one row per try, kept 90 days
create table if not exists snapshots.cloud_jobs (
  id uuid primary key default gen_random_uuid(),
  action text not null check (action in ('save', 'fetch')),
  file text not null,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  ok boolean,                      -- null while running, or if it never answered
  tables int,
  row_count bigint,
  data_bytes bigint,
  data_md5 text,
  file_bytes bigint,
  note text not null default ''
);
create index if not exists idx_cloud_jobs_time on snapshots.cloud_jobs (created_at);

-- copies brought back by cloud_fetch(), waiting to be used; kept 7 days
create table if not exists snapshots.fetched (
  file text primary key,
  fetched_at timestamptz not null default now(),
  data jsonb not null
);
alter table snapshots.cloud_jobs enable row level security;
alter table snapshots.fetched enable row level security;
revoke all on snapshots.cloud_jobs, snapshots.fetched from public, anon, authenticated, service_role;

-- Every public table as {"table": [rows]}. STABLE, so all of them are read at
-- the same instant.
create or replace function snapshots.all_tables()
returns jsonb language plpgsql stable set search_path to 'public' as $$
declare t record; doc jsonb := '{}'::jsonb; rows_json jsonb;
begin
  for t in
    select c.relname from pg_class c join pg_namespace s on s.oid = c.relnamespace
     where s.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
     order by c.relname
  loop
    execute format('select coalesce(jsonb_agg(to_jsonb(x)), ''[]''::jsonb) from public.%I x', t.relname) into rows_json;
    doc := doc || jsonb_build_object(t.relname, rows_json);
  end loop;
  return doc;
end $$;

create or replace function snapshots.cloud_send(p_job uuid)
returns void language plpgsql set search_path to 'public' as $$
declare base text;
begin
  select rtrim(project_url, '/') into base from sync_bootstrap where project_url like 'https://%' limit 1;
  if base is null then
    raise exception 'public.sync_bootstrap has no project address, so the backup function can''t be reached';
  end if;
  perform net.http_post(url := base || '/functions/v1/cloud-backup',
    body := jsonb_build_object('job', p_job), timeout_milliseconds := 140000);
end $$;

-- Start a backup now, or (from cron) only when the last good one is older
-- than p_older_than, so a failed night is tried again two hours later.
create or replace function snapshots.cloud_save(p_older_than interval default null)
returns uuid language plpgsql set search_path to 'public' as $$
declare j uuid;
begin
  delete from snapshots.cloud_jobs where created_at < now() - interval '90 days';
  delete from snapshots.fetched where fetched_at < now() - interval '7 days';
  if p_older_than is not null and exists (
    select 1 from snapshots.cloud_jobs where action = 'save' and ok and created_at > now() - p_older_than) then
    return null;
  end if;
  insert into snapshots.cloud_jobs (action, file)
    values ('save', 'ledgerpos-' || to_char(clock_timestamp() at time zone 'utc', 'YYYYMMDD"T"HH24MISS"Z"') || '.lpb')
    returning id into j;
  perform snapshots.cloud_send(j);
  return j;
end $$;

-- Bring a stored copy back into snapshots.fetched. No name: the newest good one.
create or replace function snapshots.cloud_fetch(p_file text default null)
returns text language plpgsql set search_path to 'public' as $$
declare f text := p_file; j uuid;
begin
  if f is null then
    select file into f from snapshots.cloud_jobs where action = 'save' and ok order by created_at desc limit 1;
  end if;
  if f is null then raise exception 'there is no good copy to bring back'; end if;
  if f !~ '^ledgerpos-[0-9]{8}T[0-9]{6}Z\.lpb$' then raise exception 'that is not a backup file name'; end if;
  insert into snapshots.cloud_jobs (action, file) values ('fetch', f) returning id into j;
  perform snapshots.cloud_send(j);
  return f;
end $$;

-- ------------------------------------------- what the server function calls
-- (service_role only; each needs a live job number)
create or replace function public.cloud_backup_claim(p_job uuid)
returns json language plpgsql security definer set search_path to 'public' as $$
declare j snapshots.cloud_jobs; k text;
begin
  update snapshots.cloud_jobs set started_at = now()
    where id = p_job and started_at is null and created_at > now() - interval '15 minutes'
    returning * into j;
  if j.id is null then return json_build_object('ok', false); end if;
  select decrypted_secret into k from vault.decrypted_secrets where name = 'cloud_backup_key';
  if coalesce(length(k), 0) <> 64 then
    update snapshots.cloud_jobs set finished_at = now(), ok = false, note = 'cloud_backup_key is missing from Vault' where id = p_job;
    return json_build_object('ok', false);
  end if;
  return json_build_object('ok', true, 'action', j.action, 'file', j.file, 'key', k);
end $$;

create or replace function public.cloud_backup_data(p_job uuid)
returns jsonb language plpgsql security definer set search_path to 'public' set statement_timeout to '60s' as $$
declare doc jsonb;
begin
  if not exists (select 1 from snapshots.cloud_jobs
      where id = p_job and action = 'save' and finished_at is null and started_at > now() - interval '15 minutes') then
    raise exception 'no such job';
  end if;
  doc := snapshots.all_tables();
  update snapshots.cloud_jobs set data_md5 = md5(doc::text), data_bytes = octet_length(doc::text) where id = p_job;
  return doc;
end $$;

-- p_doc is what came out of the stored file after downloading and opening it.
create or replace function public.cloud_backup_done(p_job uuid, p_doc jsonb, p_file_bytes bigint)
returns json language plpgsql security definer set search_path to 'public' set statement_timeout to '60s' as $$
declare j snapshots.cloud_jobs; t text; same boolean; n bigint; total bigint := 0; tabs int := 0; problem text := '';
begin
  select * into j from snapshots.cloud_jobs
    where id = p_job and finished_at is null and started_at > now() - interval '15 minutes' for update;
  if j.id is null then raise exception 'no such job'; end if;
  if jsonb_typeof(p_doc) is distinct from 'object' then
    problem := 'the file did not hold shop data';
  elsif j.action = 'fetch' then
    insert into snapshots.fetched (file, data) values (j.file, p_doc)
      on conflict (file) do update set data = excluded.data, fetched_at = now();
    select count(*), coalesce(sum(jsonb_array_length(value)), 0) into tabs, total from jsonb_each(p_doc);
  elsif j.data_md5 is distinct from md5(p_doc::text) then
    problem := 'the stored file is not the same as the data that was saved';
  else
    -- every row must also fit back into its table unchanged
    for t in select jsonb_object_keys(p_doc) loop
      execute format('select coalesce(jsonb_agg(to_jsonb(r)), ''[]''::jsonb) = $1, count(*)
                        from jsonb_populate_recordset(null::public.%I, $1) r', t) into same, n using p_doc->t;
      if not same then problem := 'rows of ' || t || ' do not fit back into their table'; exit; end if;
      tabs := tabs + 1; total := total + n;
    end loop;
    if problem = '' and coalesce(jsonb_array_length(p_doc->'sync_stores'), 0) = 0 and exists (select 1 from sync_stores) then
      problem := 'no shops in the copy';
    end if;
  end if;
  update snapshots.cloud_jobs set finished_at = now(), ok = (problem = ''), note = problem,
    tables = tabs, row_count = total, file_bytes = p_file_bytes where id = p_job;
  return json_build_object('ok', problem = '', 'tables', tabs, 'rows', total);
end $$;

create or replace function public.cloud_backup_fail(p_job uuid, p_note text)
returns void language sql security definer set search_path to 'public' as $$
  update snapshots.cloud_jobs set finished_at = now(), ok = false, note = left(p_note, 300)
    where id = p_job and finished_at is null;
$$;

-- Open to the public key: only says when the last good copy was made, so the
-- nightly GitHub check can raise the alarm without holding any secret.
create or replace function public.cloud_backup_health()
returns json language sql stable security definer set search_path to 'public' as $$
  select json_build_object('last_good', max(created_at),
    'ok', coalesce(max(created_at) > now() - interval '30 hours', false))
    from snapshots.cloud_jobs where action = 'save' and ok;
$$;

-- ---------------------------------------------------------------- restore
-- Puts back rows that are in the copy and missing from the tables. Never
-- changes or deletes a row that is there. One table by name, or all of them.
--   select * from snapshots.restore_missing((select data from snapshots.fetched order by fetched_at desc limit 1));
create or replace function snapshots.restore_missing(p_doc jsonb, p_table text default null)
returns table (table_name text, in_copy bigint, put_back bigint)
language plpgsql set search_path to 'public' as $$
declare t text; todo text[]; cols text; n bigint; s record; guarded boolean;
begin
  if p_doc is null then raise exception 'there is no copy to restore from'; end if;
  if p_table is not null and not p_doc ? p_table then raise exception 'the copy has no table %', p_table; end if;
  select array_agg(k order by k) into todo from jsonb_object_keys(p_doc) k where p_table is null or k = p_table;
  while cardinality(todo) > 0 loop
    -- next: a table that doesn't point at another one still waiting (shops
    -- before their payment settings, and so on)
    select x into t from unnest(todo) x order by exists (
        select 1 from pg_constraint c where c.contype = 'f' and c.confrelid <> c.conrelid
           and c.conrelid = to_regclass(format('public.%I', x))
           and c.confrelid in (select to_regclass(format('public.%I', y)) from unnest(todo) y)), x limit 1;
    todo := array_remove(todo, t);
    table_name := t; in_copy := jsonb_array_length(p_doc->t); put_back := 0;
    if in_copy > 0 and to_regclass(format('public.%I', t)) is not null then
      -- columns added after the copy was made keep their defaults
      select string_agg(quote_ident(attname), ', ' order by attnum) into cols from pg_attribute
        where attrelid = to_regclass(format('public.%I', t)) and attnum > 0 and not attisdropped
          and attgenerated = '' and p_doc->t->0 ? attname;
      -- rows go back exactly as they were, so the table's own triggers rest
      guarded := exists (select 1 from pg_trigger where tgrelid = to_regclass(format('public.%I', t)) and not tgisinternal and tgenabled <> 'D');
      if guarded then execute format('alter table public.%I disable trigger user', t); end if;
      execute format('insert into public.%I (%s) overriding system value
                        select %s from jsonb_populate_recordset(null::public.%I, $1) on conflict do nothing',
                     t, cols, cols, t) using p_doc->t;
      get diagnostics put_back = row_count;
      if guarded then execute format('alter table public.%I enable trigger user', t); end if;
      -- numbering carries on after the highest number put back
      for s in select a.attname, coalesce(pg_get_serial_sequence(format('public.%I', t), a.attname),
                   -- a plain "default nextval(...)" the column does not own
                   (select dep.refobjid::regclass::text from pg_attrdef d
                      join pg_depend dep on dep.classid = 'pg_attrdef'::regclass and dep.objid = d.oid and dep.refclassid = 'pg_class'::regclass
                      join pg_class q on q.oid = dep.refobjid and q.relkind = 'S'
                     where d.adrelid = a.attrelid and d.adnum = a.attnum limit 1)) seq
                 from pg_attribute a
                where a.attrelid = to_regclass(format('public.%I', t)) and a.attnum > 0 and not a.attisdropped loop
        if s.seq is not null then
          execute format('select max(%I)::bigint from public.%I', s.attname, t) into n;
          if n is not null then
            execute format('select setval(%1$L, %2$s) from %1$s where last_value < %2$s or (last_value = %2$s and not is_called)', s.seq, n);
          end if;
        end if;
      end loop;
    end if;
    return next;
  end loop;
end $$;

-- ------------------------------------------------------- who may call what
revoke all on function snapshots.all_tables(), snapshots.cloud_send(uuid), snapshots.cloud_save(interval),
  snapshots.cloud_fetch(text), snapshots.restore_missing(jsonb, text) from public, anon, authenticated, service_role;
revoke all on function public.cloud_backup_claim(uuid), public.cloud_backup_data(uuid),
  public.cloud_backup_done(uuid, jsonb, bigint), public.cloud_backup_fail(uuid, text),
  public.cloud_backup_health() from public, anon, authenticated;
grant execute on function public.cloud_backup_claim(uuid), public.cloud_backup_data(uuid),
  public.cloud_backup_done(uuid, jsonb, bigint), public.cloud_backup_fail(uuid, text) to service_role;
grant execute on function public.cloud_backup_health() to anon, authenticated, service_role;

do $$
begin
  if to_regnamespace('cron') is not null then
    -- 03:45 in Nairobi, tried again at 05:45 and 07:45 if it did not work
    perform cron.schedule('ledgerpos-cloud-backup', '45 0,2,4 * * *', $c$select snapshots.cloud_save('12 hours')$c$);
  end if;
end $$;
