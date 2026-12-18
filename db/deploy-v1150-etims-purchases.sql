-- v1.15.0 — eTIMS supplier purchases (insertTrnsPurchase).
--
-- A VAT-registered shop confirms (or rejects) each supplier invoice that
-- KRA lists against its PIN, so the input VAT can be claimed. KRA wants a
-- purchase number from the buyer, one sequence per branch: like invoices,
-- it comes from ONE place so several tills never reuse a number, and a
-- retry of the same supplier invoice reuses its number.
--
-- Run once in the Supabase SQL editor, then redeploy the `etims` edge
-- function. Safe to run again.

alter table public.etims_devices add column if not exists next_pchs_no bigint not null default 1;

create table if not exists public.etims_purchases (
  id          bigserial primary key,
  team_code   text not null references public.sync_stores(team_code) on delete cascade,
  client_ref  text not null,
  pchs_no     bigint not null,
  status      text not null default 'pending' check (status in ('pending', 'done', 'rejected')),
  request     jsonb,
  response    jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (team_code, client_ref),
  unique (team_code, pchs_no)
);

alter table public.etims_purchases enable row level security;
revoke all on public.etims_purchases from anon, authenticated;

-- Reserve (or return the already reserved) purchase number for one
-- supplier invoice decision.
create or replace function public.etims_reserve_purchase(p_team text, p_client_ref text)
returns json language plpgsql security definer set search_path to 'public'
as $$
declare pr record; n bigint;
begin
  if coalesce(p_client_ref, '') = '' then
    return json_build_object('ok', false, 'error', 'bad purchase reference');
  end if;
  select * into pr from etims_purchases where team_code = p_team and client_ref = p_client_ref;
  if found then
    return json_build_object('ok', true, 'pchs_no', pr.pchs_no, 'status', pr.status, 'existing', true);
  end if;
  update etims_devices set next_pchs_no = next_pchs_no + 1, updated_at = now()
   where team_code = p_team and active and cmc_key <> ''
   returning next_pchs_no - 1 into n;
  if n is null then
    return json_build_object('ok', false, 'error', 'eTIMS is not connected for this shop');
  end if;
  insert into etims_purchases (team_code, client_ref, pchs_no) values (p_team, p_client_ref, n);
  return json_build_object('ok', true, 'pchs_no', n, 'status', 'pending', 'existing', false);
end $$;

-- Hand the newest purchase number back after KRA refused it outright
-- (never one KRA accepted, never one that is not the newest).
create or replace function public.etims_release_purchase(p_team text, p_client_ref text)
returns boolean language plpgsql security definer set search_path to 'public'
as $$
declare pr record; nxt bigint;
begin
  select * into pr from etims_purchases where team_code = p_team and client_ref = p_client_ref for update;
  if not found or pr.status = 'done' then return false; end if;
  select next_pchs_no into nxt from etims_devices where team_code = p_team for update;
  if nxt is distinct from pr.pchs_no + 1 then return false; end if;
  delete from etims_purchases where id = pr.id;
  update etims_devices set next_pchs_no = pr.pchs_no, updated_at = now() where team_code = p_team;
  return true;
end $$;

revoke all on function public.etims_reserve_purchase(text, text) from public, anon, authenticated;
revoke all on function public.etims_release_purchase(text, text) from public, anon, authenticated;
grant execute on function public.etims_reserve_purchase(text, text) to service_role;
grant execute on function public.etims_release_purchase(text, text) to service_role;
