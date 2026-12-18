-- v1.15.0 — check typed M-Pesa codes with Safaricom (item 2).
--
-- A shop with its own Daraja app (Transaction Status API turned on by
-- Safaricom) saves its keys from Settings → Payments. The keys go straight
-- to the cloud and never stay on a till. When a cashier types an M-Pesa code
-- by hand, the till asks mpesa-code-check, which asks Safaricom; the answer
-- arrives at daraja-result and the till compares it with the sale, the same
-- way it compares a statement line. Nothing here can complete a sale.
--
-- Order: run this, then deploy mpesa-code-check and daraja-result
-- (daraja-result with --no-verify-jwt, like buni-callback), then set the
-- secrets DARAJA_RESULT_TOKEN (a long random string) and DARAJA_RESULT_URL
--   https://<ref>.supabase.co/functions/v1/daraja-result?token=<same token>
-- Safe to run again.

begin;

create table if not exists public.store_daraja_keys (
  team_code text primary key,
  enabled boolean not null default true,
  environment text not null default 'production' check (environment in ('production', 'sandbox')),
  shortcode text not null default '',
  identifier_type smallint not null default 4 check (identifier_type in (2, 4)),
  initiator text not null default '',
  consumer_key text not null default '',
  consumer_secret text not null default '',
  security_credential text not null default '',
  updated_at timestamptz not null default now()
);
alter table public.store_daraja_keys enable row level security;
revoke all on public.store_daraja_keys from anon, authenticated;

create table if not exists public.daraja_status_checks (
  id bigserial primary key,
  team_code text not null,
  receipt text not null,
  originator_conversation_id text not null,
  conversation_id text not null default '',
  state text not null default 'pending' check (state in ('pending', 'done', 'not_found', 'failed')),
  result_code integer not null default -1,
  result_desc text not null default '',
  amount_cents bigint not null default 0,
  txn_status text not null default '',
  finalised_at text not null default '',
  debit_party text not null default '',
  credit_party text not null default '',
  created_at timestamptz not null default now(),
  answered_at timestamptz
);
create unique index if not exists daraja_status_checks_orig on public.daraja_status_checks (originator_conversation_id);
create index if not exists daraja_status_checks_team on public.daraja_status_checks (team_code, created_at desc);
alter table public.daraja_status_checks enable row level security;
revoke all on public.daraja_status_checks from anon, authenticated;

-- What a till may see: whether checks are on, and the non-secret parts.
create or replace function public.daraja_keys_get(p_device_id text, p_secret_hash text)
 returns json language plpgsql security definer set search_path to 'public'
as $function$
declare dev record; k record;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash and approved and not revoked;
  if dev.device_id is null or dev.team_code is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  select * into k from store_daraja_keys where team_code = dev.team_code;
  return json_build_object('ok', true,
    'enabled', coalesce(k.enabled, false) and coalesce(k.consumer_key <> '' and k.consumer_secret <> ''
                 and k.initiator <> '' and k.security_credential <> '' and k.shortcode <> '', false),
    'environment', coalesce(k.environment, 'production'),
    'shortcode', coalesce(k.shortcode, ''),
    'identifier_type', coalesce(k.identifier_type, 4),
    'initiator', coalesce(k.initiator, ''),
    'has_keys', coalesce(k.consumer_key <> '' and k.consumer_secret <> '', false),
    'has_credential', coalesce(k.security_credential <> '', false));
end $function$;
revoke all on function public.daraja_keys_get(text,text) from public;
grant execute on function public.daraja_keys_get(text,text) to anon, authenticated;

-- Owner saves or turns off the check. Secret fields: null or '' keeps the
-- stored value. p_enabled false turns checks off and wipes the secrets.
create or replace function public.daraja_keys_set(p_device_id text, p_secret_hash text,
  p_owner_capability text, p_enabled boolean, p_environment text, p_shortcode text,
  p_identifier_type integer, p_initiator text, p_consumer_key text default null,
  p_consumer_secret text default null, p_security_credential text default null)
returns json language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare dev record; prev record;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash and approved and not revoked;
  if dev.device_id is null or dev.team_code is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  if exists (select 1 from portal_accounts where team_code = dev.team_code)
     and public.owner_capability_check(p_owner_capability, 'payment_profile_set', dev.team_code) is null then
    return json_build_object('ok', false, 'error',
      'confirm with the owner username and password to change the Safaricom keys');
  end if;
  if not coalesce(p_enabled, false) then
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
  select * into prev from store_daraja_keys where team_code = dev.team_code;
  if coalesce(nullif(btrim(p_consumer_key), ''), prev.consumer_key, '') = ''
     or coalesce(nullif(btrim(p_consumer_secret), ''), prev.consumer_secret, '') = ''
     or coalesce(nullif(btrim(p_security_credential), ''), prev.security_credential, '') = '' then
    return json_build_object('ok', false, 'error', 'enter the consumer key, consumer secret and security credential');
  end if;
  insert into store_daraja_keys (team_code, enabled, environment, shortcode, identifier_type, initiator,
      consumer_key, consumer_secret, security_credential, updated_at)
    values (dev.team_code, true, coalesce(p_environment, 'production'), p_shortcode, coalesce(p_identifier_type, 4),
      p_initiator, btrim(coalesce(p_consumer_key, '')), btrim(coalesce(p_consumer_secret, '')),
      btrim(coalesce(p_security_credential, '')), now())
    on conflict (team_code) do update set
      enabled = true,
      environment = excluded.environment,
      shortcode = excluded.shortcode,
      identifier_type = excluded.identifier_type,
      initiator = excluded.initiator,
      consumer_key = coalesce(nullif(excluded.consumer_key, ''), store_daraja_keys.consumer_key),
      consumer_secret = coalesce(nullif(excluded.consumer_secret, ''), store_daraja_keys.consumer_secret),
      security_credential = coalesce(nullif(excluded.security_credential, ''), store_daraja_keys.security_credential),
      updated_at = now();
  return public.daraja_keys_get(p_device_id, p_secret_hash);
end $$;
revoke all on function public.daraja_keys_set(text,text,text,boolean,text,text,integer,text,text,text,text) from public;
grant execute on function public.daraja_keys_set(text,text,text,boolean,text,text,integer,text,text,text,text) to anon, authenticated;

commit;

-- Check:
--   select has_table_privilege('anon', 'public.store_daraja_keys', 'select');     -- false
--   select has_table_privilege('anon', 'public.daraja_status_checks', 'select');  -- false
--   select count(*) from pg_proc where proname in ('daraja_keys_get', 'daraja_keys_set'); -- 2
