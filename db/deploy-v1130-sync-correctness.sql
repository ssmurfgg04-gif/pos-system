-- v1.13.0 — team-sync correctness (cloud side). NOT applied automatically:
-- the owner reviews and applies this in the Supabase SQL editor.
--
-- 1) L5: a legacy device row with an EMPTY secret_hash could be claimed by
--    anyone who knew its device_id (LAN discovery exposes ids). Claiming
--    one now records the hash but drops approval: the owner re-approves
--    it from Settings → Team before it can push or pull again.
--    Affected: only rows with no hash (tills that have not heartbeated since
--    hashes were introduced). Such a till shows "awaiting approval" and its
--    sales wait in its outbox until the owner re-approves it. Count first:
--      select count(*) from sync_devices
--       where coalesce(secret_hash,'') = '' and approved and not revoked;
-- 2) M10: config events that change payment routing or tax are stripped of
--    those keys unless the event says an Owner/Admin made the change (tills
--    from v1.13 stamp actorRole; receivers enforce the same rule locally).
--    The role is still asserted by the till, so this blocks the normal
--    cashier path and older tills, not a tampered binary.
-- 3) H2 (see the note at the end): sync_pull's body is not in this repo.

-- ------------------------------------------------------------------ 1. L5
create or replace function public.sync_register(p_device_id text, p_secret_hash text,
  p_device_name text, p_app_version text, p_lan_addr text default ''::text)
returns json language plpgsql security definer set search_path to 'public' as $$
declare cur record; v_lan text;
begin
  if p_device_id is null or length(p_device_id) < 8
     or p_secret_hash is null or length(p_secret_hash) < 32 then
    return json_build_object('ok', false, 'error', 'invalid identity');
  end if;
  v_lan := coalesce(nullif(btrim(coalesce(p_lan_addr, '')), ''), null);
  select * into cur from sync_devices where device_id = p_device_id;
  if cur.device_id is not null then
    if cur.revoked then
      return json_build_object('ok', false, 'error', 'device revoked');
    end if;
    if coalesce(cur.secret_hash, '') <> '' and cur.secret_hash <> p_secret_hash then
      return json_build_object('ok', false, 'error', 'identity mismatch');
    end if;
    if coalesce(cur.secret_hash, '') = '' then
      -- First hash for a legacy row: bind it, but approval must come from
      -- the owner again (knowing a device_id does not make you the till).
      update sync_devices set device_name = p_device_name, app_version = p_app_version,
          secret_hash = p_secret_hash, approved = false,
          lan_addr = coalesce(v_lan, cur.lan_addr), last_seen = now()
        where device_id = p_device_id;
      return json_build_object('ok', true, 'approved', false,
          'team_code', cur.team_code, 'pending', cur.team_code is null);
    end if;
    update sync_devices set device_name = p_device_name, app_version = p_app_version,
        secret_hash = p_secret_hash, lan_addr = coalesce(v_lan, cur.lan_addr),
        last_seen = now()
      where device_id = p_device_id;
    return json_build_object('ok', true, 'approved', cur.approved,
        'team_code', cur.team_code, 'pending', cur.team_code is null);
  end if;
  insert into sync_devices (device_id, team_code, device_name, app_version,
      secret_hash, approved, lan_addr, last_seen)
    values (p_device_id, null, coalesce(p_device_name, 'till'),
            coalesce(p_app_version, ''), p_secret_hash, false,
            coalesce(v_lan, ''), now());
  return json_build_object('ok', true, 'approved', false, 'pending', true);
end $$;

-- ------------------------------------------------------------------ 2. M10
create or replace function public._sync_events_config_guard()
returns trigger language plpgsql security definer set search_path to 'public' as $$
declare p jsonb;
begin
  -- Works whether sync_events.payload is json or jsonb (cast for the check,
  -- assigned back through the column's type). Any error is swallowed: the
  -- event passes unchanged (receivers enforce the same rule), so this
  -- trigger can never stop a push.
  if new.entity = 'config' then
    begin
      p := new.payload::jsonb;
      if p ? 'values' and lower(coalesce(p->>'actorRole', '')) not in ('owner', 'admin') then
        p := jsonb_set(p, '{values}',
          (p->'values') - array['payment_mode','till_number','paybill_number',
            'tax_percent','tax_included','currency_code','paystack_enabled',
            'paystack_public_key','paystack_currency','paystack_callback_url']);
        new.payload := p;
      end if;
    exception when others then
      raise warning 'sync config guard skipped: %', sqlerrm;
    end;
  end if;
  return new;
end $$;
drop trigger if exists sync_events_config_guard on public.sync_events;
create trigger sync_events_config_guard before insert on public.sync_events
  for each row execute function public._sync_events_config_guard();

-- ------------------------------------------------------------------ 3. H2
-- sync_pull returns rows `id > p_since_id order by id`. sync_events.id is
-- a sequence, so concurrent sync_push transactions can commit out of id
-- order and a puller can move its cursor past rows that become visible
-- later. v1.13 tills recover from this themselves (a 2-minute re-read
-- window, deduped by sync_applied), but the server should stop handing
-- out unsettled ids. Recommended change to the live sync_pull (its body is
-- not committed here; please export it into db/ when applying):
--
--     ... and e.created_at < now() - interval '5 seconds'
--
-- or, stricter, only rows whose inserting transaction is older than every
-- in-flight one:
--
--     ... and e.xmin::text::xid8 < pg_snapshot_xmin(pg_current_snapshot())
--
-- Optional, for restore recovery (M7): a sync_pull_own(p_device_id,
-- p_secret_hash, p_since_id, p_limit) returning the caller's OWN events
-- would let a till restored from a backup re-import the sales it made
-- after that backup. Done in v1.13.1: db/deploy-v1131-restore-recovery.sql.
