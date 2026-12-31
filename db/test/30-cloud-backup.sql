-- Nightly cloud copy: job numbers, the check, the alarm and the restore.
-- Stand-in for pg_net: remember the call instead of making it.
create schema if not exists net;
create table if not exists net.calls (url text, body jsonb);
create or replace function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 2000)
  returns bigint language sql as $$ insert into net.calls values (url, body); select 1::bigint $$;
insert into public.sync_bootstrap (id, project_url, team_code, auto_approve) values (1, 'https://test.example/', '', false)
  on conflict (id) do update set project_url = excluded.project_url;

create or replace function pg_temp.must(ok boolean, what text) returns void language plpgsql as $$
begin
  if ok is not true then raise exception 'FAIL: %', what; end if;
  raise notice 'PASS: %', what;
end $$;

do $$
declare j uuid; j2 uuid; c json; doc jsonb; r json; before jsonb; n bigint; n2 bigint; k text; f text; refused boolean; fn text;
begin
  perform pg_temp.must((select count(*) = 1 from vault.secrets where name = 'cloud_backup_key'), 'one lock key, even when applied twice');
  perform pg_temp.must((public.cloud_backup_health()->>'ok') = 'false', 'the alarm is on before the first copy');

  perform pg_temp.must((select count(*) > 0 from public.sync_stores), 'the earlier tests left shops to copy');
  insert into public.webhook_log (event, body) values ('one', '{"a": 1.50}'), ('two', '{"b": "é"}');
  j := snapshots.cloud_save();
  perform pg_temp.must((select url = 'https://test.example/functions/v1/cloud-backup' and body = jsonb_build_object('job', j) from net.calls), 'the function is called with only the job number');
  perform pg_temp.must((public.cloud_backup_claim(gen_random_uuid())->>'ok') = 'false', 'a made-up job number is refused');
  c := public.cloud_backup_claim(j);
  perform pg_temp.must((c->>'ok') = 'true' and length(c->>'key') = 64 and c->>'action' = 'save', 'the real one works');
  perform pg_temp.must((public.cloud_backup_claim(j)->>'ok') = 'false', 'but only once');

  doc := public.cloud_backup_data(j);
  perform pg_temp.must((select count(*) from jsonb_object_keys(doc)) = (select count(*) from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'), 'every table is in the copy');
  r := public.cloud_backup_done(j, doc, 123);
  perform pg_temp.must((r->>'ok') = 'true' and (r->>'rows')::int > 0, 'a copy that comes back the same is good');
  perform pg_temp.must((public.cloud_backup_health()->>'ok') = 'true', 'the alarm goes off');
  perform pg_temp.must(snapshots.cloud_save('12 hours') is null, 'a good night is not repeated');

  j2 := snapshots.cloud_save();
  perform public.cloud_backup_claim(j2); perform public.cloud_backup_data(j2);
  r := public.cloud_backup_done(j2, jsonb_set(doc, '{sync_stores}', '[]'), 123);
  perform pg_temp.must((r->>'ok') = 'false', 'a copy with rows missing is refused');

  f := snapshots.cloud_fetch();
  perform pg_temp.must(f = (select file from snapshots.cloud_jobs where id = j), 'bringing back picks the newest good copy');
  select id into j2 from snapshots.cloud_jobs where action = 'fetch';
  perform public.cloud_backup_claim(j2); perform public.cloud_backup_done(j2, doc, 123);
  refused := false;
  begin perform snapshots.cloud_fetch('../till-backups/x'); exception when others then refused := true; end;
  perform pg_temp.must(refused, 'only backup file names can be asked for');

  -- lose everything, then put it back from the fetched copy, as the kind of
  -- user Supabase gives: it owns the tables but is not a superuser
  if not exists (select 1 from pg_roles where rolname = 'shop_owner') then create role shop_owner nologin; end if;
  grant usage, create on schema public, snapshots to shop_owner;
  grant execute on all functions in schema snapshots to shop_owner;
  for fn in select format('alter %s %s owner to shop_owner', case relkind when 'S' then 'sequence' else 'table' end, oid::regclass)
      from pg_class c where relnamespace in ('public'::regnamespace, 'snapshots'::regnamespace) and relkind in ('r', 'S')
        and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype in ('i', 'a') and relkind = 'S') loop
    execute fn;
  end loop;
  perform set_config('role', 'shop_owner', true);
  before := snapshots.all_tables();
  select sum(jsonb_array_length(value)) into n from jsonb_each(before);
  execute (select 'truncate ' || string_agg(oid::regclass::text, ', ') || ' restart identity cascade' from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r');
  perform setval('public.webhook_log_id_seq', 1, false);
  select sum(jsonb_array_length(value)) into n2 from jsonb_each(snapshots.all_tables());
  perform pg_temp.must(n > 0 and n2 = 0, 'all ' || n || ' rows wiped');
  select sum(put_back) into n2 from snapshots.restore_missing((select data from snapshots.fetched));
  perform pg_temp.must(n2 = n and not exists (
      select 1 from jsonb_object_keys(before) t
       where (select jsonb_agg(x order by x) from jsonb_array_elements(before->t) x)
         is distinct from (select jsonb_agg(x order by x) from jsonb_array_elements(snapshots.all_tables()->t) x)),
    'every row is back exactly as it was');
  select sum(put_back) into n2 from snapshots.restore_missing((select data from snapshots.fetched));
  perform pg_temp.must(n2 = 0, 'restoring twice adds nothing');
  perform set_config('role', 'none', true);
  perform pg_temp.must((select count(*) > 0 and bool_and(tgenabled = 'O') from pg_trigger t join pg_class c on c.oid = tgrelid
    where relnamespace = 'public'::regnamespace and not tgisinternal), 'the tables'' own triggers are on again');
  insert into public.webhook_log default values returning id into n;
  perform pg_temp.must(n > coalesce((select max((x->>'id')::bigint) from jsonb_array_elements(before->'webhook_log') x), 0), 'numbering carries on');

  foreach fn in array array['public.cloud_backup_claim(uuid)', 'public.cloud_backup_data(uuid)', 'public.cloud_backup_done(uuid,jsonb,bigint)', 'public.cloud_backup_fail(uuid,text)', 'snapshots.restore_missing(jsonb,text)', 'snapshots.all_tables()'] loop
    perform pg_temp.must(not has_function_privilege('anon', fn, 'execute') and not has_function_privilege('authenticated', fn, 'execute'), fn || ' is closed to the public key');
  end loop;
  perform pg_temp.must(not has_schema_privilege('anon', 'snapshots', 'usage'), 'the copies are closed to the public key');
  raise notice 'ALL CLOUD BACKUP TESTS PASSED';
end $$;
