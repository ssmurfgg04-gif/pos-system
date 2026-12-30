-- =====================================================================
-- LedgerPOS v1.19.0: counting for "add stock from an invoice photo".
--
-- Reading a photo costs the service money, so every read is booked here
-- first: one shop can't use more than its share in a day, and all shops
-- together can't pass a monthly ceiling. Only page counts and token counts
-- are kept, never the photo or what it says.
--
-- Additions only (one table, two functions), closed to the public key.
-- Re-runnable. Undo:
--   drop function if exists public.invoice_scan_begin(text, text, int, int, int);
--   drop function if exists public.invoice_scan_end(bigint, boolean, int, int);
--   drop table if exists public.invoice_scans;
-- =====================================================================
create table if not exists public.invoice_scans (
  id bigint generated always as identity primary key,
  team_code text not null,
  device_id text not null,
  pages int not null check (pages between 1 and 4),
  ok boolean,                       -- null while reading, or if it never finished
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists idx_invoice_scans_team on public.invoice_scans (team_code, created_at);
create index if not exists idx_invoice_scans_time on public.invoice_scans (created_at);
alter table public.invoice_scans enable row level security;
revoke all on public.invoice_scans from public, anon, authenticated;
grant all on public.invoice_scans to service_role;

create or replace function public.invoice_scan_begin(p_device_id text, p_secret_hash text,
  p_pages int, p_shop_day int, p_service_month int)
returns json language plpgsql security definer set search_path to 'public' as $$
declare team text; used bigint; new_id bigint; day_start timestamptz; month_start timestamptz;
begin
  select team_code into team from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash and approved and not revoked;
  if coalesce(team, '') = '' then
    return json_build_object('ok', false, 'reason', 'device');
  end if;
  if p_pages is null or p_pages < 1 or p_pages > 4 then
    return json_build_object('ok', false, 'reason', 'pages');
  end if;
  -- two tills asking at once must not both take the last page
  perform pg_advisory_xact_lock(hashtext('invoice_scans'));
  day_start := date_trunc('day', now() at time zone 'Africa/Nairobi') at time zone 'Africa/Nairobi';
  month_start := date_trunc('month', now() at time zone 'Africa/Nairobi') at time zone 'Africa/Nairobi';
  select coalesce(sum(pages), 0) into used from invoice_scans where team_code = team and created_at >= day_start;
  if used + p_pages > p_shop_day then
    return json_build_object('ok', false, 'reason', 'shop_day');
  end if;
  select coalesce(sum(pages), 0) into used from invoice_scans where created_at >= month_start;
  if used + p_pages > p_service_month then
    return json_build_object('ok', false, 'reason', 'service_month');
  end if;
  delete from invoice_scans where created_at < now() - interval '400 days';
  insert into invoice_scans (team_code, device_id, pages) values (team, p_device_id, p_pages) returning id into new_id;
  return json_build_object('ok', true, 'id', new_id);
end $$;

create or replace function public.invoice_scan_end(p_id bigint, p_ok boolean, p_input int, p_output int)
returns json language plpgsql security definer set search_path to 'public' as $$
begin
  update invoice_scans set ok = p_ok, input_tokens = greatest(coalesce(p_input, 0), 0), output_tokens = greatest(coalesce(p_output, 0), 0)
    where id = p_id and ok is null;
  return json_build_object('ok', found);
end $$;

revoke all on function public.invoice_scan_begin(text, text, int, int, int) from public, anon, authenticated;
revoke all on function public.invoice_scan_end(bigint, boolean, int, int) from public, anon, authenticated;
grant execute on function public.invoice_scan_begin(text, text, int, int, int) to service_role;
grant execute on function public.invoice_scan_end(bigint, boolean, int, int) to service_role;
