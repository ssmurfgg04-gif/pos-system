-- =====================================================================
-- LedgerPOS v1.18.0 cloud changes: the Dec 21, 2026 backend check fixes.
-- Additive and re-runnable. Rollback: db/deploy-v1180-rollback.sql.
--
-- Pattern for gated functions: the v1.17 body is kept unchanged under a
-- "_v117_" name that nobody outside can call, and a thin wrapper with the
-- public name adds the new check in front of it. Rollback renames back.
--
--  1. Owner checks: owner-only actions need the owner's short-lived pass
--     (owner_mint_capability) again. A shop with no owner cloud login yet
--     is told to set one first (Settings → Team). v1.3.6 had switched the
--     check off because no shop had a login; v1.18 tills set it up.
--  2. A removed till's sales stay visible to the team (revoked_at).
--  3. Sign-up and new-till limits per internet address; waiting tills that
--     never joined are deleted after 7 days.
--  4. Payment, Safaricom and eTIMS keys move into Supabase Vault.
--  5. Daily cleanup by pg_cron instead of "1 call in 20" deletes; payment
--     results kept 30 days; a result that arrived before its push was
--     recorded can still be claimed by the shop that pushed it.
--  6. Invite codes from a secure random source, stored only as a hash.
--  7. Settings changes that move money are kept only from owner tills once
--     owner checks are on; the protected list matches the till's.
--  8. Storage folders for product photos (public) and till backups.
--  9. Tidy-up: internal functions not callable from outside, a missing
--     index, a duplicate index, two stray tables (one held a copy of the
--     owner-pass signing key), the retired Paystack claim function.
-- =====================================================================

create extension if not exists pgcrypto with schema extensions;

-- ------------------------------------------------------------- columns
alter table public.sync_devices add column if not exists revoked_at timestamptz;
alter table public.sync_devices add column if not exists owner_seen_at timestamptz;
alter table public.sync_devices add column if not exists registered_ip text not null default '';
alter table public.sync_devices add column if not exists created_at timestamptz not null default now();
alter table public.portal_accounts add column if not exists set_by_device text not null default '';
alter table public.store_payment_profiles add column if not exists org_passkey_id uuid;
alter table public.store_payment_profiles add column if not exists tuma_api_key_id uuid;
alter table public.store_daraja_keys add column if not exists consumer_key_id uuid;
alter table public.store_daraja_keys add column if not exists consumer_secret_id uuid;
alter table public.store_daraja_keys add column if not exists security_credential_id uuid;
alter table public.etims_devices add column if not exists cmc_key_id uuid;

-- ------------------------------------------------------------- helpers
-- The caller's internet address as PostgREST passes it on ('' when unknown,
-- e.g. a call from SQL or an edge function).
create or replace function public._client_ip()
returns text language plpgsql stable security definer set search_path to 'public' as $$
declare h json; ip text;
begin
  begin
    h := nullif(current_setting('request.headers', true), '')::json;
  exception when others then
    return '';
  end;
  if h is null then return ''; end if;
  ip := coalesce(h->>'cf-connecting-ip', split_part(coalesce(h->>'x-forwarded-for', ''), ',', 1), '');
  return left(btrim(ip), 64);
end $$;

-- The approved team of a device identity, or null.
create or replace function public._device_team_or_null(p_device_id text, p_secret_hash text)
returns text language sql stable security definer set search_path to 'public' as $$
  select d.team_code from sync_devices d
   where d.device_id = p_device_id and d.secret_hash = p_secret_hash
     and d.approved and not d.revoked and d.team_code is not null
   limit 1
$$;

-- null = allowed; otherwise the refusal text. The till keys its owner
-- password dialog on "owner approval required".
create or replace function public._owner_gate(p_team text, p_capability text, p_action text)
returns text language plpgsql security definer set search_path to 'public', 'extensions' as $$
begin
  if p_team is null then
    return null; -- unknown device: the wrapped function gives its own answer
  end if;
  if not exists (select 1 from portal_accounts where team_code = p_team) then
    return 'owner approval required: set the owner cloud password first (Settings → Team)';
  end if;
  if public.owner_capability_check(p_capability, p_action, p_team) is null then
    return 'owner approval required, confirm with the owner password';
  end if;
  return null;
end $$;

-- Vault helpers: store or replace a secret, read it back.
create or replace function public._secret_put(p_id uuid, p_value text)
returns uuid language plpgsql security definer set search_path to 'public' as $$
begin
  if p_value is null or p_value = '' then
    return p_id;
  end if;
  if p_id is not null and exists (select 1 from vault.secrets where id = p_id) then
    perform vault.update_secret(p_id, p_value);
    return p_id;
  end if;
  return vault.create_secret(p_value);
end $$;

create or replace function public._secret_get(p_id uuid)
returns text language sql stable security definer set search_path to 'public' as $$
  select coalesce((select decrypted_secret from vault.decrypted_secrets where id = p_id), '')
$$;

create or replace function public._secret_drop(p_id uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
begin
  if p_id is not null then
    delete from vault.secrets where id = p_id;
  end if;
end $$;

-- ------------------------------------------- keep the v1.17 bodies aside
do $$
declare r record;
begin
  for r in select * from (values
      ('sync_create_invite', 'text, text, text, jsonb, text, integer, text'),
      ('sync_revoke_invite', 'text, text, bigint, text'),
      ('sync_approve_device', 'text, text, text, text'),
      ('sync_remove_device', 'text, text, text, text'),
      ('sync_assign_device', 'text, text, text, text, text'),
      ('sync_create_store', 'text, text, text, text, text, text'),
      ('sync_approve_pin_reset', 'text, text, bigint, text, text'),
      ('sync_join_team', 'text, text, text'),
      ('sync_register', 'text, text, text, text, text'),
      ('sync_register_business', 'text, text, text, text, text, text'),
      ('portal_set_credentials', 'text, text, text, text, text'),
      ('owner_mint_capability', 'text, text, text, text, integer'),
      ('owner_device_signin', 'text, text, text, text, text, text')
    ) v(fn, args)
  loop
    if to_regprocedure(format('public._v117_%s(%s)', r.fn, r.args)) is null
       and to_regprocedure(format('public.%s(%s)', r.fn, r.args)) is not null then
      execute format('alter function public.%I(%s) rename to %I', r.fn, r.args, '_v117_' || r.fn);
    end if;
    if to_regprocedure(format('public._v117_%s(%s)', r.fn, r.args)) is not null then
      execute format('revoke all on function public.%I(%s) from public, anon, authenticated',
                     '_v117_' || r.fn, r.args);
    end if;
  end loop;
end $$;

-- ------------------------------------------------- 1. owner-gated actions
create or replace function public.sync_create_invite(p_device_id text, p_secret_hash text,
  p_role_name text, p_permissions jsonb default '[]'::jsonb, p_note text default '',
  p_days integer default 7, p_owner_capability text default null)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare team text; err text; res jsonb; tok text; old_tok text;
begin
  team := public._device_team_or_null(p_device_id, p_secret_hash);
  err := public._owner_gate(team, p_owner_capability, 'invite.create');
  if err is not null then
    return json_build_object('ok', false, 'error', err);
  end if;
  res := public._v117_sync_create_invite(p_device_id, p_secret_hash, p_role_name, p_permissions,
           p_note, p_days, p_owner_capability)::jsonb;
  if coalesce((res->>'ok')::boolean, false) then
    -- 6: replace the md5(random()) code with a secure one, keep only its hash
    old_tok := res->>'token';
    tok := upper(encode(gen_random_bytes(4), 'hex')) || '-' || upper(encode(gen_random_bytes(4), 'hex'))
           || '-' || upper(encode(gen_random_bytes(4), 'hex'));
    update sync_invites set token_hash = encode(digest(tok, 'sha256'), 'hex')
      where token_hash = old_tok and team_code = team;
    res := jsonb_set(res, '{token}', to_jsonb(tok));
  end if;
  return res::json;
end $$;

create or replace function public.sync_revoke_invite(p_device_id text, p_secret_hash text,
  p_invite_id bigint, p_owner_capability text default null)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare err text;
begin
  err := public._owner_gate(public._device_team_or_null(p_device_id, p_secret_hash),
                            p_owner_capability, 'invite.revoke');
  if err is not null then
    return json_build_object('ok', false, 'error', err);
  end if;
  return public._v117_sync_revoke_invite(p_device_id, p_secret_hash, p_invite_id, p_owner_capability);
end $$;

create or replace function public.sync_approve_device(p_device_id text, p_secret_hash text,
  p_target_device_id text, p_owner_capability text default null)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare err text; res jsonb;
begin
  err := public._owner_gate(public._device_team_or_null(p_device_id, p_secret_hash),
                            p_owner_capability, 'device.approve');
  if err is not null then
    return json_build_object('ok', false, 'error', err);
  end if;
  res := public._v117_sync_approve_device(p_device_id, p_secret_hash, p_target_device_id, p_owner_capability)::jsonb;
  if coalesce((res->>'ok')::boolean, false) then
    update sync_devices set revoked_at = null where device_id = p_target_device_id;
  end if;
  return res::json;
end $$;

create or replace function public.sync_remove_device(p_device_id text, p_secret_hash text,
  p_target_device_id text, p_owner_capability text default null)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare err text; res jsonb;
begin
  err := public._owner_gate(public._device_team_or_null(p_device_id, p_secret_hash),
                            p_owner_capability, 'device.remove');
  if err is not null then
    return json_build_object('ok', false, 'error', err);
  end if;
  res := public._v117_sync_remove_device(p_device_id, p_secret_hash, p_target_device_id, p_owner_capability)::jsonb;
  if coalesce((res->>'ok')::boolean, false) then
    -- 2: remember WHEN, so the till's earlier sales stay visible
    update sync_devices set revoked_at = coalesce(revoked_at, now())
      where device_id = p_target_device_id and revoked;
  end if;
  return res::json;
end $$;

create or replace function public.sync_assign_device(p_device_id text, p_secret_hash text,
  p_target_device_id text, p_team_code text, p_owner_capability text default null)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare err text;
begin
  err := public._owner_gate(public._device_team_or_null(p_device_id, p_secret_hash),
                            p_owner_capability, 'device.assign');
  if err is not null then
    return json_build_object('ok', false, 'error', err);
  end if;
  return public._v117_sync_assign_device(p_device_id, p_secret_hash, p_target_device_id, p_team_code, p_owner_capability);
end $$;

create or replace function public.sync_create_store(p_device_id text, p_secret_hash text,
  p_name text, p_slug text, p_business_tz text default 'Africa/Nairobi'::text,
  p_owner_capability text default null)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare err text;
begin
  err := public._owner_gate(public._device_team_or_null(p_device_id, p_secret_hash),
                            p_owner_capability, 'store.create');
  if err is not null then
    return json_build_object('ok', false, 'error', err);
  end if;
  return public._v117_sync_create_store(p_device_id, p_secret_hash, p_name, p_slug, p_business_tz, p_owner_capability);
end $$;

create or replace function public.sync_approve_pin_reset(p_device_id text, p_secret_hash text,
  p_request_id bigint, p_owner_capability text default null, p_new_pin text default null)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare err text;
begin
  err := public._owner_gate(public._device_team_or_null(p_device_id, p_secret_hash),
                            p_owner_capability, 'pin_reset.approve');
  if err is not null then
    return json_build_object('ok', false, 'error', err);
  end if;
  return public._v117_sync_approve_pin_reset(p_device_id, p_secret_hash, p_request_id, p_owner_capability, p_new_pin);
end $$;

-- invite codes: the till sends the code it was given; stored as a hash now
create or replace function public.sync_join_team(p_device_id text, p_secret_hash text, p_token text)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare res jsonb; tok text;
begin
  tok := upper(btrim(coalesce(p_token, '')));
  if length(tok) >= 12 then
    res := public._v117_sync_join_team(p_device_id, p_secret_hash, encode(digest(tok, 'sha256'), 'hex'))::jsonb;
    if coalesce((res->>'ok')::boolean, false) then
      return res::json;
    end if;
  end if;
  -- codes made before v1.18 were stored as typed
  return public._v117_sync_join_team(p_device_id, p_secret_hash, p_token);
end $$;

-- owner login: the first one for a shop can be set by any till of the shop
-- (the till only sends an owner-level user's password after checking it),
-- every change after that needs the current owner's pass. Recorded.
create or replace function public.portal_set_credentials(p_device_id text, p_secret_hash text,
  p_username text, p_password_hash text, p_owner_capability text default null)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare res jsonb; team text; cur record;
begin
  team := public._device_team_or_null(p_device_id, p_secret_hash);
  if team is not null then
    select * into cur from portal_accounts where team_code = team;
    -- the same owner signing in again with an unchanged password: nothing to do
    if cur.team_code is not null and lower(cur.username) = lower(btrim(coalesce(p_username, '')))
       and cur.password_hash = btrim(coalesce(p_password_hash, '')) then
      update sync_devices set owner_seen_at = now() where device_id = p_device_id;
      return json_build_object('ok', true, 'unchanged', true);
    end if;
  end if;
  res := public._v117_portal_set_credentials(p_device_id, p_secret_hash, p_username, p_password_hash, p_owner_capability)::jsonb;
  if coalesce((res->>'ok')::boolean, false) and team is not null then
    update portal_accounts set set_by_device = p_device_id where team_code = team;
    update sync_devices set owner_seen_at = now() where device_id = p_device_id;
  end if;
  return res::json;
end $$;

create or replace function public.owner_mint_capability(p_device_id text, p_secret_hash text,
  p_username text, p_password text, p_ttl_minutes integer default 15)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare res jsonb;
begin
  res := public._v117_owner_mint_capability(p_device_id, p_secret_hash, p_username, p_password, p_ttl_minutes)::jsonb;
  if coalesce((res->>'ok')::boolean, false) then
    update sync_devices set owner_seen_at = now() where device_id = p_device_id;
  end if;
  return res::json;
end $$;

create or replace function public.owner_device_signin(p_device_id text, p_secret_hash text,
  p_device_name text, p_app_version text, p_username text, p_password text)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare res jsonb;
begin
  res := public._v117_owner_device_signin(p_device_id, p_secret_hash, p_device_name, p_app_version, p_username, p_password)::jsonb;
  if coalesce((res->>'ok')::boolean, false) then
    update sync_devices set owner_seen_at = now(), revoked_at = null where device_id = p_device_id;
  end if;
  return res::json;
end $$;

-- the till's "Owner checks" row
create or replace function public.owner_checks_status(p_device_id text, p_secret_hash text)
returns json language plpgsql security definer set search_path to 'public' as $$
declare team text; acct record;
begin
  team := public._device_team_or_null(p_device_id, p_secret_hash);
  if team is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  select * into acct from portal_accounts where team_code = team;
  return json_build_object('ok', true, 'on', acct.team_code is not null,
    'username', coalesce(acct.username, ''), 'set_at', acct.updated_at);
end $$;

-- ---------------------------------- 1 + 4. payment profile (gate + Vault)
create or replace function public.payment_profile_get(p_device_id text, p_secret_hash text)
returns json language plpgsql security definer set search_path to 'public' as $$
declare dev record; pr record; plat boolean; mode text;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash and approved and not revoked;
  if dev.device_id is null or dev.team_code is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  select coalesce(b.is_platform, false) into plat from sync_stores s
    join businesses b on b.id = s.business_id where s.team_code = dev.team_code;
  select * into pr from store_payment_profiles where team_code = dev.team_code;
  mode := coalesce(pr.stk_mode, case when coalesce(plat, false) then 'shared' else 'manual' end);
  return json_build_object('ok', true,
    'stk_mode', mode,
    'stk_available', (mode = 'shared' and coalesce(plat, false))
                     or (mode in ('own', 'tuma') and coalesce(pr.own_verified, false)),
    'till_number', coalesce(pr.till_number, ''),
    'paybill_number', coalesce(pr.paybill_number, ''),
    'display_name', coalesce(pr.display_name, ''),
    'org_shortcode', coalesce(pr.org_shortcode, ''),
    'own_requested', mode in ('own', 'tuma'),
    'own_verified', coalesce(pr.own_verified, false),
    'has_passkey', pr.org_passkey_id is not null or coalesce(pr.org_passkey <> '', false),
    'tuma_email', coalesce(pr.tuma_email, ''),
    'has_tuma_key', pr.tuma_api_key_id is not null or coalesce(pr.tuma_api_key <> '', false));
end $$;

create or replace function public.payment_profile_set(p_device_id text, p_secret_hash text,
  p_owner_capability text, p_stk_mode text, p_till_number text, p_paybill_number text,
  p_display_name text, p_org_shortcode text default ''::text, p_org_passkey text default null::text,
  p_tuma_email text default ''::text, p_tuma_api_key text default null::text)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare dev record; plat boolean; mode text; prev record; err text;
        new_passkey boolean; new_tuma boolean; keep_verified boolean;
        pk_id uuid; tk_id uuid;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash and approved and not revoked;
  if dev.device_id is null or dev.team_code is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  err := public._owner_gate(dev.team_code, p_owner_capability, 'payment_profile_set');
  if err is not null then
    return json_build_object('ok', false, 'error', err);
  end if;
  select b.is_platform into plat from sync_stores s join businesses b on b.id = s.business_id
   where s.team_code = dev.team_code;
  mode := coalesce(nullif(btrim(p_stk_mode), ''), 'manual');
  if mode not in ('shared', 'own', 'tuma', 'manual') then
    return json_build_object('ok', false, 'error', 'unknown payment mode');
  end if;
  if mode = 'shared' and not coalesce(plat, false) then
    return json_build_object('ok', false, 'error', 'that payment route is not available for this shop');
  end if;
  p_till_number := regexp_replace(coalesce(p_till_number, ''), '\s', '', 'g');
  p_paybill_number := regexp_replace(coalesce(p_paybill_number, ''), '\s', '', 'g');
  p_org_shortcode := regexp_replace(coalesce(p_org_shortcode, ''), '\s', '', 'g');
  p_tuma_email := lower(btrim(coalesce(p_tuma_email, '')));
  if p_till_number !~ '^[0-9]{0,10}$' or p_paybill_number !~ '^[0-9]{0,10}$'
     or p_org_shortcode !~ '^[0-9]{0,10}$' then
    return json_build_object('ok', false, 'error', 'till, paybill and short code are digits only');
  end if;
  if mode = 'own' and p_org_shortcode = '' then
    return json_build_object('ok', false, 'error', 'enter the short code M-Pesa prompts should pay');
  end if;
  select * into prev from store_payment_profiles where team_code = dev.team_code;
  new_passkey := p_org_passkey is not null and btrim(p_org_passkey) <> '';
  new_tuma := p_tuma_api_key is not null and btrim(p_tuma_api_key) <> '';
  if mode = 'tuma' then
    if p_tuma_email !~ '^[^@\s]{1,64}@[^@\s]{1,190}\.[a-z]{2,}$' then
      return json_build_object('ok', false, 'error', 'enter the email of your Tuma account');
    end if;
    if not new_tuma and prev.tuma_api_key_id is null and coalesce(prev.tuma_api_key, '') = '' then
      return json_build_object('ok', false, 'error', 'enter your Tuma API key');
    end if;
  end if;
  if new_tuma and length(btrim(p_tuma_api_key)) > 200 then
    return json_build_object('ok', false, 'error', 'that Tuma API key is too long');
  end if;
  if p_org_passkey is not null and length(p_org_passkey) > 200 then
    return json_build_object('ok', false, 'error', 'that passkey is too long');
  end if;
  keep_verified := prev.team_code is not null and (
       (mode = 'own' and prev.stk_mode = 'own' and prev.org_shortcode = p_org_shortcode and p_org_passkey is null)
    or (mode = 'tuma' and prev.stk_mode = 'tuma'
        and (p_tuma_email = '' or prev.tuma_email = p_tuma_email) and not new_tuma));
  pk_id := prev.org_passkey_id;
  tk_id := prev.tuma_api_key_id;
  if p_org_passkey is not null then
    if new_passkey then
      pk_id := public._secret_put(pk_id, p_org_passkey);
    else
      perform public._secret_drop(pk_id); -- an empty passkey clears it, as before
      pk_id := null;
    end if;
  end if;
  if new_tuma then
    tk_id := public._secret_put(tk_id, btrim(p_tuma_api_key));
  end if;
  insert into store_payment_profiles (team_code, stk_mode, till_number, paybill_number,
      display_name, org_shortcode, org_passkey, org_passkey_id, own_verified,
      tuma_email, tuma_api_key, tuma_api_key_id, updated_at)
    values (dev.team_code, mode, p_till_number, p_paybill_number,
            left(btrim(coalesce(p_display_name, '')), 40), p_org_shortcode,
            '', pk_id, false, p_tuma_email, '', tk_id, now())
    on conflict (team_code) do update set
      stk_mode = excluded.stk_mode,
      till_number = excluded.till_number,
      paybill_number = excluded.paybill_number,
      display_name = excluded.display_name,
      org_shortcode = excluded.org_shortcode,
      org_passkey = case when p_org_passkey is null then store_payment_profiles.org_passkey else '' end,
      org_passkey_id = excluded.org_passkey_id,
      tuma_email = case when excluded.tuma_email = '' then store_payment_profiles.tuma_email
                        else excluded.tuma_email end,
      tuma_api_key = case when new_tuma then '' else store_payment_profiles.tuma_api_key end,
      tuma_api_key_id = excluded.tuma_api_key_id,
      own_verified = case when keep_verified then store_payment_profiles.own_verified else false end,
      updated_at = now();
  return public.payment_profile_get(p_device_id, p_secret_hash);
end $$;

-- service-only: the payment edge functions read the route with real keys
create or replace function public.stk_route_for_team(p_team text)
returns json language sql stable security definer set search_path to 'public' as $$
  select json_build_object(
    'stk_mode', coalesce(pr.stk_mode, case when b.is_platform then 'shared' else 'manual' end),
    'own_verified', coalesce(pr.own_verified, false),
    'org_shortcode', coalesce(pr.org_shortcode, ''),
    'org_passkey', coalesce(nullif(public._secret_get(pr.org_passkey_id), ''), pr.org_passkey, ''),
    'display_name', coalesce(nullif(pr.display_name, ''), s.name, ''),
    'is_platform', coalesce(b.is_platform, false),
    'tuma_email', coalesce(pr.tuma_email, ''),
    'tuma_api_key', coalesce(nullif(public._secret_get(pr.tuma_api_key_id), ''), pr.tuma_api_key, ''))
  from sync_stores s
  join businesses b on b.id = s.business_id
  left join store_payment_profiles pr on pr.team_code = s.team_code
  where s.team_code = p_team and s.active
$$;

-- -------------------------------------- 1 + 4. Safaricom keys (gate + Vault)
create or replace function public.daraja_keys_get(p_device_id text, p_secret_hash text)
returns json language plpgsql security definer set search_path to 'public' as $$
declare dev record; k record; has_keys boolean; has_cred boolean;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash and approved and not revoked;
  if dev.device_id is null or dev.team_code is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  select * into k from store_daraja_keys where team_code = dev.team_code;
  has_keys := (k.consumer_key_id is not null or coalesce(k.consumer_key, '') <> '')
          and (k.consumer_secret_id is not null or coalesce(k.consumer_secret, '') <> '');
  has_cred := k.security_credential_id is not null or coalesce(k.security_credential, '') <> '';
  return json_build_object('ok', true,
    'enabled', coalesce(k.enabled, false) and coalesce(has_keys, false) and coalesce(has_cred, false)
               and coalesce(k.initiator, '') <> '' and coalesce(k.shortcode, '') <> '',
    'environment', coalesce(k.environment, 'production'),
    'shortcode', coalesce(k.shortcode, ''),
    'identifier_type', coalesce(k.identifier_type, 4),
    'initiator', coalesce(k.initiator, ''),
    'has_keys', coalesce(has_keys, false),
    'has_credential', coalesce(has_cred, false));
end $$;

create or replace function public.daraja_keys_set(p_device_id text, p_secret_hash text,
  p_owner_capability text, p_enabled boolean, p_environment text, p_shortcode text,
  p_identifier_type integer, p_initiator text, p_consumer_key text default null::text,
  p_consumer_secret text default null::text, p_security_credential text default null::text)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare dev record; prev record; err text; ck uuid; cs uuid; sc uuid;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash and approved and not revoked;
  if dev.device_id is null or dev.team_code is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  err := public._owner_gate(dev.team_code, p_owner_capability, 'payment_profile_set');
  if err is not null then
    return json_build_object('ok', false, 'error', err);
  end if;
  select * into prev from store_daraja_keys where team_code = dev.team_code;
  if not coalesce(p_enabled, false) then
    perform public._secret_drop(prev.consumer_key_id);
    perform public._secret_drop(prev.consumer_secret_id);
    perform public._secret_drop(prev.security_credential_id);
    delete from store_daraja_keys where team_code = dev.team_code;
    return public.daraja_keys_get(p_device_id, p_secret_hash);
  end if;
  p_shortcode := regexp_replace(coalesce(p_shortcode, ''), '\s', '', 'g');
  p_initiator := btrim(coalesce(p_initiator, ''));
  if p_shortcode !~ '^[0-9]{5,10}$' then
    return json_build_object('ok', false, 'error', 'enter the short code or till number the keys belong to');
  end if;
  if p_initiator = '' or length(p_initiator) > 60 then
    return json_build_object('ok', false, 'error', 'enter the initiator name from the M-Pesa portal');
  end if;
  if coalesce(p_environment, 'production') not in ('production', 'sandbox') then
    return json_build_object('ok', false, 'error', 'unknown Safaricom environment');
  end if;
  if coalesce(p_identifier_type, 4) not in (2, 4) then
    return json_build_object('ok', false, 'error', 'unknown number type');
  end if;
  if length(coalesce(p_consumer_key, '')) > 200 or length(coalesce(p_consumer_secret, '')) > 200
     or length(coalesce(p_security_credential, '')) > 2000 then
    return json_build_object('ok', false, 'error', 'one of the keys is too long');
  end if;
  if (nullif(btrim(p_consumer_key), '') is null and prev.consumer_key_id is null and coalesce(prev.consumer_key, '') = '')
     or (nullif(btrim(p_consumer_secret), '') is null and prev.consumer_secret_id is null and coalesce(prev.consumer_secret, '') = '')
     or (nullif(btrim(p_security_credential), '') is null and prev.security_credential_id is null and coalesce(prev.security_credential, '') = '') then
    return json_build_object('ok', false, 'error', 'enter the consumer key, consumer secret and security credential');
  end if;
  ck := public._secret_put(prev.consumer_key_id, nullif(btrim(p_consumer_key), ''));
  cs := public._secret_put(prev.consumer_secret_id, nullif(btrim(p_consumer_secret), ''));
  sc := public._secret_put(prev.security_credential_id, nullif(btrim(p_security_credential), ''));
  insert into store_daraja_keys (team_code, enabled, environment, shortcode, identifier_type, initiator,
      consumer_key, consumer_secret, security_credential,
      consumer_key_id, consumer_secret_id, security_credential_id, updated_at)
    values (dev.team_code, true, coalesce(p_environment, 'production'), p_shortcode,
      coalesce(p_identifier_type, 4), p_initiator, '', '', '', ck, cs, sc, now())
    on conflict (team_code) do update set
      enabled = true, environment = excluded.environment, shortcode = excluded.shortcode,
      identifier_type = excluded.identifier_type, initiator = excluded.initiator,
      consumer_key = case when nullif(btrim(p_consumer_key), '') is null then store_daraja_keys.consumer_key else '' end,
      consumer_secret = case when nullif(btrim(p_consumer_secret), '') is null then store_daraja_keys.consumer_secret else '' end,
      security_credential = case when nullif(btrim(p_security_credential), '') is null then store_daraja_keys.security_credential else '' end,
      consumer_key_id = excluded.consumer_key_id, consumer_secret_id = excluded.consumer_secret_id,
      security_credential_id = excluded.security_credential_id, updated_at = now();
  return public.daraja_keys_get(p_device_id, p_secret_hash);
end $$;

-- service-only: mpesa-code-check reads the shop's keys through this
create or replace function public.daraja_keys_for_team(p_team text)
returns json language sql stable security definer set search_path to 'public' as $$
  select json_build_object('team_code', k.team_code, 'enabled', k.enabled,
    'environment', k.environment, 'shortcode', k.shortcode, 'identifier_type', k.identifier_type,
    'initiator', k.initiator,
    'consumer_key', coalesce(nullif(public._secret_get(k.consumer_key_id), ''), k.consumer_key, ''),
    'consumer_secret', coalesce(nullif(public._secret_get(k.consumer_secret_id), ''), k.consumer_secret, ''),
    'security_credential', coalesce(nullif(public._secret_get(k.security_credential_id), ''), k.security_credential, ''))
  from store_daraja_keys k where k.team_code = p_team and k.enabled
$$;

-- service-only: the etims edge function reads and saves the KRA key here
create or replace function public.etims_cmc_key_get(p_team text)
returns text language sql stable security definer set search_path to 'public' as $$
  select coalesce(nullif(public._secret_get(d.cmc_key_id), ''), d.cmc_key, '')
    from etims_devices d where d.team_code = p_team
$$;

create or replace function public.etims_cmc_key_put(p_team text, p_key text)
returns boolean language plpgsql security definer set search_path to 'public' as $$
declare cur uuid;
begin
  select cmc_key_id into cur from etims_devices where team_code = p_team;
  if not found then
    return false;
  end if;
  update etims_devices set cmc_key_id = public._secret_put(cur, p_key),
         cmc_key = case when coalesce(p_key, '') = '' then cmc_key else 'vault' end
   where team_code = p_team;
  return true;
end $$;

-- move any key already stored in plain text (none on 2026-12-21)
do $$
declare r record;
begin
  for r in select * from store_payment_profiles where coalesce(org_passkey, '') <> '' or coalesce(tuma_api_key, '') <> '' loop
    update store_payment_profiles set
      org_passkey_id = case when r.org_passkey <> '' then public._secret_put(r.org_passkey_id, r.org_passkey) else org_passkey_id end,
      tuma_api_key_id = case when r.tuma_api_key <> '' then public._secret_put(r.tuma_api_key_id, r.tuma_api_key) else tuma_api_key_id end,
      org_passkey = '', tuma_api_key = ''
     where team_code = r.team_code;
  end loop;
  for r in select * from store_daraja_keys where consumer_key <> '' or consumer_secret <> '' or security_credential <> '' loop
    update store_daraja_keys set
      consumer_key_id = public._secret_put(r.consumer_key_id, nullif(r.consumer_key, '')),
      consumer_secret_id = public._secret_put(r.consumer_secret_id, nullif(r.consumer_secret, '')),
      security_credential_id = public._secret_put(r.security_credential_id, nullif(r.security_credential, '')),
      consumer_key = '', consumer_secret = '', security_credential = ''
     where team_code = r.team_code;
  end loop;
  for r in select * from etims_devices where cmc_key <> '' and cmc_key <> 'vault' loop
    update etims_devices set cmc_key_id = public._secret_put(r.cmc_key_id, r.cmc_key), cmc_key = 'vault'
     where team_code = r.team_code;
  end loop;
end $$;

-- ------------------------------------- 2. removed tills keep their history
create or replace function public.sync_pull(p_device_id text, p_secret_hash text, p_since_id bigint, p_limit integer default 200)
returns json language plpgsql security definer set search_path to 'public' as $$
declare dev record; out_rows jsonb;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash and approved and not revoked;
  if dev.device_id is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  select coalesce(jsonb_agg(row_to_json(t) order by t.id), '[]'::jsonb) into out_rows
    from (
      select e.id, e.device_id, e.entity, e.op, e.client_uuid, e.payload
      from sync_events e
      join sync_devices src on src.device_id = e.device_id
      where e.team_code = dev.team_code
        and e.device_id <> dev.device_id
        -- a removed till's events made BEFORE it was removed still count
        -- (sales history); nothing it sends after removal does
        and (not src.revoked or (src.revoked_at is not null and e.created_at <= src.revoked_at))
        and e.id > p_since_id
        and e.created_at < now() - interval '5 seconds'
      order by e.id asc
      limit least(coalesce(p_limit, 200), 500)
    ) t;
  update sync_devices set last_seen = now() where device_id = dev.device_id;
  return json_build_object('ok', true, 'events', out_rows);
end $$;

-- ------------------------------------------- 3. sign-up and new-till limits
create or replace function public.sync_register_business(p_device_id text, p_secret_hash text,
  p_device_name text, p_app_version text, p_business_name text, p_business_tz text default 'Africa/Nairobi'::text)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare ip text; res jsonb;
begin
  ip := public._client_ip();
  if ip <> '' and not public.signin_dam_allow('bizreg_ip', ip, 'ip', 3, 1440) then
    return json_build_object('ok', false, 'error',
      'too many new businesses from this internet connection today, try again tomorrow');
  end if;
  res := public._v117_sync_register_business(p_device_id, p_secret_hash, p_device_name, p_app_version,
           p_business_name, p_business_tz)::jsonb;
  if coalesce((res->>'ok')::boolean, false) and ip <> '' then
    perform public.signin_dam_fail('bizreg_ip', ip, 'ip', 1440);
  end if;
  return res::json;
end $$;

create or replace function public.sync_register(p_device_id text, p_secret_hash text,
  p_device_name text, p_app_version text, p_lan_addr text default ''::text)
returns json language plpgsql security definer set search_path to 'public' as $$
declare ip text; is_new boolean;
begin
  is_new := not exists (select 1 from sync_devices where device_id = p_device_id);
  ip := public._client_ip();
  if is_new and ip <> '' then
    if not public.signin_dam_allow('devreg_ip', ip, 'ip', 30, 60) then
      return json_build_object('ok', false, 'error', 'too many new tills from this internet connection, try again later');
    end if;
    perform public.signin_dam_fail('devreg_ip', ip, 'ip', 60);
  end if;
  return public._v117_sync_register(p_device_id, p_secret_hash, p_device_name, p_app_version, p_lan_addr);
end $$;

-- the founding shop's "waiting tills" list: recent ones only
create or replace function public.sync_list_pending(p_device_id text, p_secret_hash text)
returns json language plpgsql security definer set search_path to 'public' as $$
declare biz bigint; plat boolean; out_rows jsonb;
begin
  biz := public._device_business(p_device_id, p_secret_hash);
  if biz is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  select is_platform into plat from businesses where id = biz;
  if not coalesce(plat, false) then
    return json_build_object('ok', true, 'devices', '[]'::jsonb);
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'device_id', d.device_id, 'device_name', d.device_name,
      'app_version', d.app_version, 'last_seen', d.last_seen)
      order by d.last_seen desc), '[]'::jsonb) into out_rows
    from sync_devices d
    where d.team_code is null and not d.revoked
      and d.last_seen > now() - interval '7 days'
      and d.app_version <> 'dev';
  return json_build_object('ok', true, 'devices', out_rows);
end $$;

-- ------------------------------------------------------ 5. payment results
create or replace function public.buni_claim_events(p_device_id text, p_secret_hash text, p_checkout_ids text[])
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare dev record; out_rows json; v_batch uuid;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash and approved and not revoked;
  if dev.device_id is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  if dev.team_code is null or dev.team_code = '' then
    return json_build_object('ok', false, 'error', 'device has no store yet');
  end if;
  if p_checkout_ids is null or array_length(p_checkout_ids, 1) is null then
    return json_build_object('ok', true, 'events', '[]'::json);
  end if;
  if array_length(p_checkout_ids, 1) > 100 then
    p_checkout_ids := p_checkout_ids[1:100];
  end if;
  -- a result that arrived before its push was recorded (team '') belongs to
  -- the shop whose push record carries that checkout id
  update buni_callback_events w set team_code = p.team_code
    from buni_pushes p
   where w.team_code = '' and w.checkout_request_id = any(p_checkout_ids)
     and p.checkout_request_id = w.checkout_request_id and p.team_code = dev.team_code
     and w.event_type not like '%.mismatch';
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
    where w.claim_batch = v_batch and w.claimed_by @> array[p_device_id];
  return json_build_object('ok', true, 'events', out_rows);
end $$;

create or replace function public._daily_cleanup()
returns json language plpgsql security definer set search_path to 'public' as $$
declare n_cb int; n_push int; n_dev int; n_ps int; n_dam int; n_dar int;
begin
  delete from buni_callback_events where created_at < now() - interval '30 days';
  get diagnostics n_cb = row_count;
  delete from buni_pushes where created_at < now() - interval '60 days';
  get diagnostics n_push = row_count;
  delete from paystack_webhook_events where created_at < now() - interval '7 days';
  get diagnostics n_ps = row_count;
  delete from rpc_attempt_buckets where window_start < now() - interval '2 days';
  get diagnostics n_dam = row_count;
  delete from portal_signin_fails where window_start < now() - interval '1 day';
  delete from daraja_status_checks where created_at < now() - interval '30 days';
  get diagnostics n_dar = row_count;
  -- tills that registered but never joined a shop, quiet for 7 days
  delete from sync_devices d
   where d.team_code is null and not d.approved and not d.revoked
     and d.last_seen < now() - interval '7 days'
     and not exists (select 1 from sync_events e where e.device_id = d.device_id);
  get diagnostics n_dev = row_count;
  return json_build_object('callbacks', n_cb, 'pushes', n_push, 'paystack', n_ps,
    'rate_buckets', n_dam, 'safaricom_checks', n_dar, 'waiting_tills', n_dev);
end $$;

-- ------------------------------------------------- 7. money settings guard
create or replace function public._sync_events_config_guard()
returns trigger language plpgsql security definer set search_path to 'public' as $$
declare p jsonb; trusted boolean; owner_on boolean; owner_till boolean;
begin
  if new.entity = 'config' then
    begin
      p := new.payload::jsonb;
      if p ? 'values' then
        -- v1.14.1+ tills say whether the author may change money settings
        trusted := case when p ? 'actorCanMoney' then coalesce((p->>'actorCanMoney')::boolean, false)
                        else lower(coalesce(p->>'actorRole', '')) in ('owner', 'admin') end;
        owner_on := exists (select 1 from portal_accounts where team_code = new.team_code);
        owner_till := exists (select 1 from sync_devices where device_id = new.device_id and owner_seen_at is not null);
        if not trusted or (owner_on and not owner_till) then
          p := jsonb_set(p, '{values}', (p->'values') - array[
            'payment_mode','till_number','paybill_number','tax_percent','tax_included',
            'currency_code','vat_off_rate','paystack_enabled','paystack_public_key',
            'paystack_currency','paystack_callback_url','etims_enabled','etims_enabled_at',
            'kra_pin','etims_default_tax','cashup_variance_limit_cents','discount_cap_pct',
            'writeoff_cap_cents','offline_tab_cap_cents']);
          new.payload := p;
        end if;
      end if;
    exception when others then
      raise warning 'sync config guard skipped: %', sqlerrm;
    end;
  end if;
  return new;
end $$;

-- ------------------------------------------------ device_config: no secrets
create or replace function public.device_config(p_device_id text, p_secret_hash text)
returns json language plpgsql security definer set search_path to 'public' as $$
declare dev record;
begin
  if p_device_id is null or length(p_device_id) < 8
     or p_secret_hash is null or length(p_secret_hash) < 32 then
    return json_build_object('ok', false, 'error', 'invalid identity');
  end if;
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash and approved and not revoked;
  if dev.device_id is null then
    return json_build_object('ok', false, 'error', 'device not recognized or not approved');
  end if;
  update sync_devices set last_seen = now() where device_id = dev.device_id;
  return json_build_object('ok', true,
    'config', (select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) from app_config where not is_secret),
    'synced_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'));
end $$;

-- ----------------------------------------------------------- 8. storage
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
      values ('product-images', 'product-images', true, 2097152, array['image/jpeg','image/png','image/webp'])
      on conflict (id) do nothing;
    insert into storage.buckets (id, name, public, file_size_limit)
      values ('till-backups', 'till-backups', false, 47185920)
      on conflict (id) do nothing;
  end if;
end $$;

-- --------------------------------------------------------- 9. tidy-up
drop function if exists public.paystack_claim_events(text, text, text[]);
drop table if exists public.key_hex;
drop table if exists public.next_id;
drop index if exists public.idx_buni_pushes_checkout;
create index if not exists stock_transfers_business_idx on public.stock_transfers (business_id);
create index if not exists sync_events_device_idx on public.sync_events (device_id);

-- who may call what: internal helpers are closed, public RPCs stay open
-- (each checks the till's identity itself)
do $$
declare f text;
begin
  foreach f in array array[
    'public._client_ip()', 'public._device_team_or_null(text, text)',
    'public._owner_gate(text, text, text)', 'public._secret_put(uuid, text)',
    'public._secret_get(uuid)', 'public._secret_drop(uuid)', 'public._daily_cleanup()',
    'public._sync_events_config_guard()', 'public._transfer_lines_ok(jsonb)',
    'public.stk_route_for_team(text)', 'public.daraja_keys_for_team(text)',
    'public.etims_cmc_key_get(text)', 'public.etims_cmc_key_put(text, text)',
    'public.upsert_app_config(text, text, boolean)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
  foreach f in array array[
    'public.sync_create_invite(text, text, text, jsonb, text, integer, text)',
    'public.sync_revoke_invite(text, text, bigint, text)',
    'public.sync_approve_device(text, text, text, text)',
    'public.sync_remove_device(text, text, text, text)',
    'public.sync_assign_device(text, text, text, text, text)',
    'public.sync_create_store(text, text, text, text, text, text)',
    'public.sync_approve_pin_reset(text, text, bigint, text, text)',
    'public.sync_join_team(text, text, text)',
    'public.portal_set_credentials(text, text, text, text, text)',
    'public.owner_mint_capability(text, text, text, text, integer)',
    'public.owner_device_signin(text, text, text, text, text, text)',
    'public.owner_checks_status(text, text)',
    'public.payment_profile_get(text, text)',
    'public.payment_profile_set(text, text, text, text, text, text, text, text, text, text, text)',
    'public.daraja_keys_get(text, text)',
    'public.daraja_keys_set(text, text, text, boolean, text, text, integer, text, text, text, text)',
    'public.sync_pull(text, text, bigint, integer)',
    'public.sync_register_business(text, text, text, text, text, text)',
    'public.sync_register(text, text, text, text, text)',
    'public.sync_list_pending(text, text)',
    'public.buni_claim_events(text, text, text[])',
    'public.device_config(text, text)'] loop
    execute format('grant execute on function %s to anon, authenticated, service_role', f);
  end loop;
end $$;

-- ------------------------------------------------------- daily cleanup job
do $$
begin
  begin
    create extension if not exists pg_cron;
  exception when others then
    raise notice 'pg_cron not available here: run select public._daily_cleanup() daily some other way';
  end;
  if to_regnamespace('cron') is not null then
    perform cron.unschedule(jobid) from cron.job where jobname = 'ledgerpos-daily-cleanup';
    perform cron.schedule('ledgerpos-daily-cleanup', '15 0 * * *', 'select public._daily_cleanup()');
  end if;
end $$;
