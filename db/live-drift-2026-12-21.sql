-- Live definitions on project ixxiqrobcwkvyjtxdkvh that were NOT in this repo,
-- or differed from the newest copy here, exported with pg_get_functiondef on
-- 2026-12-21 (backend check, item 14). Apply order for a fresh cloud:
-- the db/ files in release order, then this file, then deploy-v1180.
-- deploy-v1180-backend-fixes.sql replaces buni_claim_events and device_config.

CREATE OR REPLACE FUNCTION public.buni_claim_events(p_device_id text, p_secret_hash text, p_checkout_ids text[])
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare dev record; out_rows json; v_batch uuid;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash
      and approved and not revoked;
  if dev.device_id is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  if dev.team_code is null or dev.team_code = '' then
    return json_build_object('ok', false, 'error', 'device has no store yet');
  end if;
  if p_checkout_ids is null or array_length(p_checkout_ids, 1) is null then
    return json_build_object('ok', true, 'events', '[]'::json);
  end if;
  -- occasional cleanup (7-day retention, no cron)
  if random() < 0.05 then
    delete from buni_callback_events where created_at < now() - interval '7 days';
    delete from buni_pushes where created_at < now() - interval '30 days';
  end if;
  -- mark first (atomic, idempotent per device, team-scoped), then read
  -- back ONLY the rows this exact call newly claimed (claim_batch).
  v_batch := gen_random_uuid();
  update buni_callback_events w
    set claimed_by = claimed_by || p_device_id, claim_batch = v_batch
    where w.checkout_request_id = any(p_checkout_ids)
      and w.team_code = dev.team_code
      and not (w.claimed_by @> array[p_device_id]);
  select coalesce(json_agg(json_build_object(
      'id', w.id, 'reference', w.reference, 'checkoutRequestId',
      w.checkout_request_id, 'teamCode', w.team_code,
      'payload', w.payload, 'createdAt', w.created_at) order by w.id), '[]'::json)
    into out_rows
    from buni_callback_events w
    where w.claim_batch = v_batch
      and w.claimed_by @> array[p_device_id];
  return json_build_object('ok', true, 'events', out_rows);
end $function$;

CREATE OR REPLACE FUNCTION public.device_config(p_device_id text, p_secret_hash text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare dev record;
begin
  if p_device_id is null or length(p_device_id) < 8
     or p_secret_hash is null or length(p_secret_hash) < 32 then
    return json_build_object('ok', false, 'error', 'invalid identity');
  end if;
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash
      and approved and not revoked;
  if dev.device_id is null then
    return json_build_object('ok', false, 'error', 'device not recognized or not approved');
  end if;
  update sync_devices set last_seen = now() where device_id = dev.device_id;
  return json_build_object(
    'ok', true,
    'config', (select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) from app_config),
    'synced_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
end $function$;

CREATE OR REPLACE FUNCTION public.owner_device_signin(p_device_id text, p_secret_hash text, p_device_name text, p_app_version text, p_username text, p_password text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare acct record; dev record; store record; fails int; matched boolean := false;
        tried text := '';
begin
  -- identity sanity (same gate as sync_register)
  if p_device_id is null or length(p_device_id) < 8
     or p_secret_hash is null or length(p_secret_hash) < 32 then
    return json_build_object('ok', false, 'error', 'invalid identity');
  end if;
  p_username := btrim(coalesce(p_username, ''));
  if p_username = '' or coalesce(p_password, '') = '' then
    return json_build_object('ok', false, 'error', 'username and password are required');
  end if;

  -- brute-force dam #1: per (username, device), one compromised till
  -- cannot spray usernames at the cloud.
  if not public.signin_dam_allow('ownersignin', lower(p_username), p_device_id, 10, 15) then
    return json_build_object('ok', false, 'error',
      'too many attempts, try again in 15 minutes');
  end if;
  -- brute-force dam #2: per username (legacy dam, unchanged semantics)
  select attempts into fails from portal_signin_fails
    where username = p_username and window_start > now() - interval '15 minutes';
  if coalesce(fails, 0) >= 10 then
    return json_build_object('ok', false, 'error',
      'too many attempts, try again in 15 minutes');
  end if;
  -- keep the legacy dam table bounded too
  if random() < 0.05 then
    delete from portal_signin_fails where window_start < now() - interval '1 day';
  end if;

  -- verify against the portal credential store (bcrypt)
  for acct in select * from portal_accounts where lower(username) = lower(p_username) loop
    matched := true;
    if crypt(p_password, acct.password_hash) = acct.password_hash then
      delete from portal_signin_fails where username = p_username;
      perform public.signin_dam_reset('ownersignin', lower(p_username), p_device_id);

      select * into store from sync_stores
        where team_code = acct.team_code and active limit 1;
      if store.id is null then
        return json_build_object('ok', false, 'error',
          'your store is not active in the cloud, contact support');
      end if;

      select * into dev from sync_devices where device_id = p_device_id;
      if dev.device_id is null then
        insert into sync_devices (device_id, team_code, device_name, app_version,
            secret_hash, approved, last_seen)
          values (p_device_id, acct.team_code, coalesce(nullif(btrim(p_device_name), ''), 'owner till'),
                  coalesce(nullif(btrim(p_app_version), ''), ''), p_secret_hash, true, now());
      elsif dev.revoked then
        update sync_devices
          set team_code = acct.team_code, approved = true, revoked = false,
              secret_hash = p_secret_hash, last_seen = now(),
              device_name = coalesce(nullif(btrim(p_device_name), ''), dev.device_name),
              app_version = coalesce(nullif(btrim(p_app_version), ''), dev.app_version)
          where device_id = p_device_id;
      else
        update sync_devices
          set team_code = acct.team_code, approved = true, last_seen = now(),
              secret_hash = p_secret_hash,
              device_name = coalesce(nullif(btrim(p_device_name), ''), dev.device_name),
              app_version = coalesce(nullif(btrim(p_app_version), ''), dev.app_version)
          where device_id = p_device_id;
      end if;

      return json_build_object('ok', true,
        'team_code', acct.team_code, 'store_name', store.name);
    end if;
  end loop;

  if not matched then
    -- equalize timing for unknown usernames (dummy bcrypt burn)
    perform crypt(p_password, '$2a$10$C6UzMDM.H6dfI/f/IKcEeO7VTgxjrpU8k95Lxvtqk1PGCvXnLBDF6');
  end if;

  -- count the failure in BOTH dams
  perform public.signin_dam_fail('ownersignin', lower(p_username), p_device_id, 15);
  insert into portal_signin_fails (username, attempts, window_start)
    values (p_username, 1, now())
    on conflict (username) do update
      set attempts = case when portal_signin_fails.window_start > now() - interval '15 minutes'
                          then portal_signin_fails.attempts + 1 else 1 end,
          window_start = case when portal_signin_fails.window_start > now() - interval '15 minutes'
                              then portal_signin_fails.window_start else now() end;

  return json_build_object('ok', false, 'error',
    'wrong username or password, or cloud sign-in is not activated for your shop yet (activate it from Settings → Team on an existing till)');
end $function$;

CREATE OR REPLACE FUNCTION public.sync_redeem_pin_reset(p_device_id text, p_secret_hash text, p_request_id bigint, p_code text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare dev record; req record;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash
      and approved and not revoked;
  if dev.device_id is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  select * into req from sync_pin_resets
    where id = p_request_id and device_id = dev.device_id;
  if req.id is null then
    return json_build_object('ok', false, 'error', 'reset request not found, send a new one from this screen');
  end if;
  if req.status = 'used' then
    return json_build_object('ok', false, 'error', 'this code was already used');
  end if;
  if req.pin_hash is not null and req.pin_hash <> '' then
    return json_build_object('ok', false, 'error',
      'the owner already set your PIN, go back to the pad and type it');
  end if;
  if req.status <> 'approved' or req.code_hash is null or req.code_hash = '' then
    return json_build_object('ok', false, 'error', 'no approved code yet, the owner still needs to tap Approve');
  end if;
  if req.expires_at is not null and req.expires_at <= now() then
    return json_build_object('ok', false, 'error', 'this code expired, tap Approve on the owner till again');
  end if;
  if req.attempts >= 6 then
    return json_build_object('ok', false, 'error', 'too many wrong tries, send a fresh request');
  end if;
  if encode(digest(coalesce(p_code, ''), 'sha256'), 'hex') <> req.code_hash then
    update sync_pin_resets set attempts = attempts + 1 where id = req.id;
    return json_build_object('ok', false, 'error', 'that code is not right, check the digits and try again');
  end if;
  update sync_pin_resets set status = 'used', used_at = now() where id = req.id;
  return json_build_object('ok', true, 'username', req.username);
end $function$;

CREATE OR REPLACE FUNCTION public.upsert_app_config(p_key text, p_value text, p_secret boolean DEFAULT false)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if p_key is null or btrim(p_key) = '' then
    return json_build_object('ok', false, 'error', 'key required');
  end if;
  if coalesce(p_secret, false) then
    return json_build_object('ok', false, 'error', 'secret rows are managed by the vault RPC');
  end if;
  insert into app_config (key, value, is_secret, updated_at)
    values (btrim(p_key), coalesce(p_value, ''), false, now())
    on conflict (key) do update
      set value = excluded.value, is_secret = false, updated_at = now();
  return json_build_object('ok', true, 'key', btrim(p_key));
end;
$function$;

CREATE OR REPLACE FUNCTION public.sync_register(p_device_id text, p_secret_hash text, p_device_name text, p_app_version text)
 RETURNS json
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select public.sync_register(p_device_id, p_secret_hash, p_device_name, p_app_version, ''::text)
$function$;

CREATE OR REPLACE FUNCTION public.sync_roster(p_device_id text, p_secret_hash text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare dev record; out_rows jsonb;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash and approved and not revoked;
  if dev.device_id is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  -- The roster includes revoked rows (flagged) so a mistaken revoke is
  -- VISIBLE and reversible from Settings -> Team (the Unrevoke button).
  select coalesce(jsonb_agg(jsonb_build_object(
      'device_id', d.device_id, 'device_name', d.device_name, 'app_version', d.app_version,
      'last_seen', d.last_seen, 'approved', d.approved, 'revoked', d.revoked,
      'this_device', d.device_id = p_device_id)
      order by d.last_seen desc), '[]'::jsonb) into out_rows
    from sync_devices d where d.team_code = dev.team_code;
  return json_build_object('ok', true, 'devices', out_rows);
end $function$;
