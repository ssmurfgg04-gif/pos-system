-- v1.15.0 — M-Pesa prompts through a shop's own Tuma account (tuma.co.ke).
--
-- A fourth payment route next to shared / own / manual. The shop saves its
-- Tuma email and API key from Settings → Payments; the key goes straight to
-- the cloud and never stays on a till. Like an own short code, the route
-- turns on only after the platform verifies it with a live test:
--     update store_payment_profiles set own_verified = true
--      where team_code = '<TEAM>' and stk_mode = 'tuma';
-- buni-stkpush sends the prompt through Tuma; tuma-callback stores the
-- result in buni_callback_events, so tills claim it with the same
-- buni_claim_events RPC and the same stored-amount guard.
--
-- Order: run this first, then deploy buni-stkpush and tuma-callback
-- (tuma-callback with --no-verify-jwt, like buni-callback), then set the
-- secrets TUMA_CALLBACK_TOKEN (a long random string) and TUMA_CALLBACK_URL
--   https://<ref>.supabase.co/functions/v1/tuma-callback?token=<same token>
-- Safe to run again.

begin;

alter table public.store_payment_profiles drop constraint if exists store_payment_profiles_stk_mode_check;
alter table public.store_payment_profiles add constraint store_payment_profiles_stk_mode_check
  check (stk_mode in ('shared', 'own', 'tuma', 'manual'));
alter table public.store_payment_profiles add column if not exists tuma_email text not null default '';
alter table public.store_payment_profiles add column if not exists tuma_api_key text not null default '';

-- Which provider made each push, so tuma-callback only accepts its own.
alter table public.buni_pushes add column if not exists provider text not null default 'buni';

-- Service-role lookup for buni-stkpush: the platform default from v1.9.1,
-- plus the shop's Tuma account (service role only, never to a till).
create or replace function public.stk_route_for_team(p_team text)
 returns json language sql stable security definer set search_path to 'public'
as $function$
  select json_build_object(
    'stk_mode', coalesce(pr.stk_mode, case when b.is_platform then 'shared' else 'manual' end),
    'own_verified', coalesce(pr.own_verified, false),
    'org_shortcode', coalesce(pr.org_shortcode, ''),
    'org_passkey', coalesce(pr.org_passkey, ''),
    'display_name', coalesce(nullif(pr.display_name, ''), s.name, ''),
    'is_platform', coalesce(b.is_platform, false),
    'tuma_email', coalesce(pr.tuma_email, ''),
    'tuma_api_key', coalesce(pr.tuma_api_key, ''))
  from sync_stores s
  join businesses b on b.id = s.business_id
  left join store_payment_profiles pr on pr.team_code = s.team_code
  where s.team_code = p_team and s.active
$function$;
revoke all on function public.stk_route_for_team(text) from public, anon, authenticated;
grant execute on function public.stk_route_for_team(text) to service_role;

create or replace function public.payment_profile_get(p_device_id text, p_secret_hash text)
 returns json language plpgsql security definer set search_path to 'public'
as $function$
declare dev record; pr record; plat boolean; mode text;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash
      and approved and not revoked;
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
    'has_passkey', coalesce(pr.org_passkey <> '', false),
    'tuma_email', coalesce(pr.tuma_email, ''),
    'has_tuma_key', coalesce(pr.tuma_api_key <> '', false));
end $function$;
revoke all on function public.payment_profile_get(text,text) from public;
grant execute on function public.payment_profile_get(text,text) to anon, authenticated;

-- The v1.9 nine-argument version is replaced by one that also takes the
-- Tuma account. Older tills call it with named arguments and no Tuma ones,
-- which still match through the defaults.
drop function if exists public.payment_profile_set(text,text,text,text,text,text,text,text,text);
create or replace function public.payment_profile_set(p_device_id text, p_secret_hash text,
  p_owner_capability text, p_stk_mode text, p_till_number text, p_paybill_number text,
  p_display_name text, p_org_shortcode text default '', p_org_passkey text default null,
  p_tuma_email text default '', p_tuma_api_key text default null)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare dev record; plat boolean; mode text; prev record;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash
      and approved and not revoked;
  if dev.device_id is null or dev.team_code is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  if exists (select 1 from portal_accounts where team_code = dev.team_code)
     and public.owner_capability_check(p_owner_capability, 'payment_profile_set', dev.team_code) is null then
    return json_build_object('ok', false, 'error',
      'confirm with the owner username and password to change where payments go');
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
  if mode = 'tuma' then
    if p_tuma_email !~ '^[^@\s]{1,64}@[^@\s]{1,190}\.[a-z]{2,}$' then
      return json_build_object('ok', false, 'error', 'enter the email of your Tuma account');
    end if;
    if coalesce(nullif(btrim(p_tuma_api_key), ''), prev.tuma_api_key, '') = '' then
      return json_build_object('ok', false, 'error', 'enter your Tuma API key');
    end if;
  end if;
  if p_tuma_api_key is not null and length(btrim(p_tuma_api_key)) > 200 then
    return json_build_object('ok', false, 'error', 'that Tuma API key is too long');
  end if;
  insert into store_payment_profiles (team_code, stk_mode, till_number, paybill_number,
      display_name, org_shortcode, org_passkey, own_verified, tuma_email, tuma_api_key, updated_at)
    values (dev.team_code, mode, p_till_number, p_paybill_number,
            left(btrim(coalesce(p_display_name, '')), 40), p_org_shortcode,
            coalesce(p_org_passkey, ''), false, p_tuma_email,
            coalesce(btrim(p_tuma_api_key), ''), now())
    on conflict (team_code) do update set
      stk_mode = excluded.stk_mode,
      till_number = excluded.till_number,
      paybill_number = excluded.paybill_number,
      display_name = excluded.display_name,
      org_shortcode = excluded.org_shortcode,
      org_passkey = case when p_org_passkey is null then store_payment_profiles.org_passkey
                         else excluded.org_passkey end,
      -- an older till sends no Tuma email: keep the saved one
      tuma_email = case when excluded.tuma_email = '' then store_payment_profiles.tuma_email
                        else excluded.tuma_email end,
      tuma_api_key = case when p_tuma_api_key is null or btrim(p_tuma_api_key) = ''
                          then store_payment_profiles.tuma_api_key
                          else excluded.tuma_api_key end,
      -- any change to where the money goes needs a new live test
      own_verified = case
        when excluded.stk_mode = 'own' and store_payment_profiles.stk_mode = 'own'
             and store_payment_profiles.org_shortcode = excluded.org_shortcode
             and p_org_passkey is null
          then store_payment_profiles.own_verified
        when excluded.stk_mode = 'tuma' and store_payment_profiles.stk_mode = 'tuma'
             and store_payment_profiles.tuma_email = excluded.tuma_email
             and (p_tuma_api_key is null or btrim(p_tuma_api_key) = '')
          then store_payment_profiles.own_verified
        else false end,
      updated_at = now();
  return public.payment_profile_get(p_device_id, p_secret_hash);
end $$;
revoke all on function public.payment_profile_set(text,text,text,text,text,text,text,text,text,text,text) from public;
grant execute on function public.payment_profile_set(text,text,text,text,text,text,text,text,text,text,text) to anon, authenticated;

commit;

-- Check:
--   select conname, pg_get_constraintdef(oid) from pg_constraint
--    where conrelid = 'public.store_payment_profiles'::regclass and contype = 'c';
--   -- lists stk_mode in ('shared','own','tuma','manual')
--   select column_name from information_schema.columns
--    where table_name = 'buni_pushes' and column_name = 'provider';  -- 1 row
--   select has_column_privilege('anon', 'public.store_payment_profiles', 'tuma_api_key', 'select'); -- false
