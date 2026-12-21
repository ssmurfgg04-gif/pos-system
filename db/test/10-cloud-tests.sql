-- LedgerPOS cloud tests: shop isolation + the v1.18 backend fixes.
-- Run on a scratch Postgres after: 00-supabase-stand-ins.sql,
-- db/bootstrap/00-tables.sql, db/bootstrap/10-functions.sql,
-- db/deploy-v1180-backend-fixes.sql. Any failed check stops the run.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
set search_path = public, extensions;

create or replace function pg_temp.ok(cond boolean, what text) returns void language plpgsql as $$
begin
  if cond is distinct from true then
    raise exception 'FAIL: %', what;
  end if;
  raise notice 'PASS: %', what;
end $$;
create or replace function pg_temp.j(x json) returns jsonb language sql as $$ select x::jsonb $$;
create or replace function pg_temp.as_ip(ip text) returns void language sql as $$
  select set_config('request.headers', json_build_object('cf-connecting-ip', ip)::text, false) $$;

-- identities (secret hashes are 64 hex characters)
\set HA1 '''a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1'''
\set HA2 '''a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2'''
\set HA3 '''a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3'''
\set HB1 '''b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1'''

select pg_temp.as_ip('10.0.0.1');
-- two unrelated shops sign up
select pg_temp.ok((pg_temp.j(sync_register_business('till-A1-owner', :HA1, 'A owner', '1.18.0', 'Shop A', null))->>'ok')::boolean, 'shop A signs up');
select pg_temp.as_ip('10.0.0.2');
select pg_temp.ok((pg_temp.j(sync_register_business('till-B1-owner', :HB1, 'B owner', '1.18.0', 'Shop B', null))->>'ok')::boolean, 'shop B signs up');
select set_config('t.a', (select team_code from sync_devices where device_id = 'till-A1-owner'), false);
select set_config('t.b', (select team_code from sync_devices where device_id = 'till-B1-owner'), false);
select pg_temp.ok(current_setting('t.a') <> current_setting('t.b'), 'each shop gets its own team code');

-- ===================================================== 1. owner checks
select pg_temp.ok(pg_temp.j(sync_create_invite('till-A1-owner', :HA1, 'Cashier', '["pos.sell"]', '', 7, null))->>'error'
  like 'owner approval required: set the owner cloud password first%', 'no owner login yet: invites are refused with the setup message');
select pg_temp.ok((pg_temp.j(owner_checks_status('till-A1-owner', :HA1))->>'on')::boolean = false, 'owner checks start off');
select pg_temp.ok((pg_temp.j(portal_set_credentials('till-A1-owner', :HA1, 'ownerA', crypt('pass-A', gen_salt('bf')), null))->>'ok')::boolean, 'shop A owner sets the cloud password');
select pg_temp.ok((pg_temp.j(portal_set_credentials('till-B1-owner', :HB1, 'ownerB', crypt('pass-B', gen_salt('bf')), null))->>'ok')::boolean, 'shop B owner sets the cloud password');
select pg_temp.ok((pg_temp.j(owner_checks_status('till-A1-owner', :HA1))->>'on')::boolean, 'owner checks are on for shop A');
select set_config('t.capA', pg_temp.j(owner_mint_capability('till-A1-owner', :HA1, 'ownerA', 'pass-A', 15))->>'capability', false);
select set_config('t.capB', pg_temp.j(owner_mint_capability('till-B1-owner', :HB1, 'ownerB', 'pass-B', 15))->>'capability', false);
select pg_temp.ok(current_setting('t.capA') <> '' and current_setting('t.capB') <> '', 'owners get an owner pass with their password');
select pg_temp.ok((pg_temp.j(owner_mint_capability('till-A1-owner', :HA1, 'ownerA', 'wrong', 15))->>'ok')::boolean = false, 'a wrong owner password gets no pass');
select pg_temp.ok(pg_temp.j(sync_create_invite('till-A1-owner', :HA1, 'Cashier', '["pos.sell"]', '', 7, null))->>'error'
  like 'owner approval required%', 'no owner pass: invite refused');
select set_config('t.inv', pg_temp.j(sync_create_invite('till-A1-owner', :HA1, 'Cashier', '["pos.sell"]', '', 7, current_setting('t.capA')))->>'token', false);
select pg_temp.ok(current_setting('t.inv') ~ '^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$', 'with the owner pass the invite is made');
select pg_temp.ok(not exists (select 1 from sync_invites where token_hash = current_setting('t.inv')), 'invite code is not stored as typed');
select pg_temp.ok(exists (select 1 from sync_invites where token_hash = encode(digest(current_setting('t.inv'), 'sha256'), 'hex')), 'invite code is stored as a hash');
select pg_temp.as_ip('10.0.0.3');
select pg_temp.ok((pg_temp.j(sync_join_team('till-A2-cashier', :HA2, current_setting('t.inv')))->>'ok')::boolean, 'cashier till joins shop A with the code');
select pg_temp.ok((pg_temp.j(sync_join_team('till-A3-new', :HA3, current_setting('t.inv')))->>'ok')::boolean = false, 'an invite code works only once');
-- legacy invite rows (made before v1.18) still work as typed
insert into sync_invites (team_code, token_hash, role_name, expires_at) values (current_setting('t.a'), 'LEGACY01-LEGACY02-LEGACY03', 'Cashier', now() + interval '1 day');
select pg_temp.ok((pg_temp.j(sync_join_team('till-A3-new', :HA3, 'LEGACY01-LEGACY02-LEGACY03'))->>'ok')::boolean, 'an older invite code still works');

-- the cashier's till can no longer act as owner
select pg_temp.ok(pg_temp.j(sync_create_invite('till-A2-cashier', :HA2, 'Owner', '["users.manage","settings.money"]', '', 90, null))->>'error' like 'owner approval required%', 'cashier till cannot make an Owner invite');
select pg_temp.ok(pg_temp.j(payment_profile_set('till-A2-cashier', :HA2, null, 'manual', '5555555', '', 'Shop A', '', null, '', null))->>'error' like 'owner approval required%', 'cashier till cannot change the till number customers pay to');
select pg_temp.ok(pg_temp.j(sync_remove_device('till-A2-cashier', :HA2, 'till-A1-owner', null))->>'error' like 'owner approval required%', 'cashier till cannot remove the owner till');
select pg_temp.ok(pg_temp.j(sync_approve_device('till-A2-cashier', :HA2, 'till-A1-owner', null))->>'error' like 'owner approval required%', 'cashier till cannot approve tills');
select pg_temp.ok(pg_temp.j(sync_create_store('till-A2-cashier', :HA2, 'Branch 2', '', null, null))->>'error' like 'owner approval required%', 'cashier till cannot add a branch');
select pg_temp.ok(pg_temp.j(daraja_keys_set('till-A2-cashier', :HA2, null, true, 'sandbox', '123456', 4, 'x', 'k', 's', 'c'))->>'error' like 'owner approval required%', 'cashier till cannot set Safaricom keys');
select pg_temp.ok(pg_temp.j(portal_set_credentials('till-A2-cashier', :HA2, 'thief', crypt('x', gen_salt('bf')), null))->>'ok' = 'false', 'cashier till cannot replace the owner login');
select pg_temp.ok((pg_temp.j(payment_profile_set('till-A1-owner', :HA1, current_setting('t.capA'), 'manual', '1234567', '', 'Shop A', '', null, '', null))->>'ok')::boolean, 'owner with the pass changes the till number');
select pg_temp.ok((select till_number from store_payment_profiles where team_code = current_setting('t.a')) = '1234567', 'till number saved');

-- ===================================================== shop isolation
-- shop A records a sale; shop B tries every way to see or touch it
select sync_push('till-A1-owner', :HA1, '[{"entity":"order","client_uuid":"sale-1","payload":{"total":500,"shop":"A"}}]');
select sync_push('till-B1-owner', :HB1, '[{"entity":"order","client_uuid":"sale-1","payload":{"total":999,"shop":"B"}}]');
update sync_events set created_at = now() - interval '1 minute';
select pg_temp.ok((select count(*) from sync_events where client_uuid = 'sale-1') = 2, 'same sale id in two shops is stored twice, once per shop');
select pg_temp.ok(not exists (select 1 from json_array_elements(sync_pull('till-B1-owner', :HB1, 0, 500)->'events') e where e->'payload'->>'shop' = 'A'), 'shop B never receives shop A''s sales');
select pg_temp.ok(not exists (select 1 from json_array_elements(sync_pull('till-A2-cashier', :HA2, 0, 500)->'events') e where e->'payload'->>'shop' = 'B'), 'shop A never receives shop B''s sales');
select pg_temp.ok(exists (select 1 from json_array_elements(sync_pull('till-A2-cashier', :HA2, 0, 500)->'events') e where e->'payload'->>'shop' = 'A'), 'shop A''s other tills do receive shop A''s sales');
select pg_temp.ok((select payload->>'shop' from sync_events where team_code = current_setting('t.a') and client_uuid = 'sale-1') = 'A', 'shop B''s push did not overwrite shop A''s sale');
select pg_temp.ok(json_array_length(sync_pull_own('till-B1-owner', :HB1, 0, 500)->'events') = 1, 'own-history pull returns only the till''s own events');
select pg_temp.ok(not exists (select 1 from json_array_elements(sync_roster('till-B1-owner', :HB1)->'devices') d where d->>'device_id' like 'till-A%'), 'shop B''s till list shows none of shop A''s tills');
select pg_temp.ok(json_array_length(sync_list_invites('till-B1-owner', :HB1)->'invites') = 0, 'shop B sees none of shop A''s invites');
select pg_temp.ok((pg_temp.j(payment_profile_get('till-B1-owner', :HB1))->>'till_number') = '', 'shop B sees its own payment settings, not shop A''s');
select pg_temp.ok(pg_temp.j(sync_remove_device('till-B1-owner', :HB1, 'till-A2-cashier', current_setting('t.capB')))->>'ok' = 'false', 'shop B''s owner cannot remove shop A''s till');
select pg_temp.ok(pg_temp.j(sync_approve_device('till-B1-owner', :HB1, 'till-A2-cashier', current_setting('t.capB')))->>'ok' = 'false', 'shop B''s owner cannot approve shop A''s till');
select pg_temp.ok(pg_temp.j(sync_assign_device('till-B1-owner', :HB1, 'till-A2-cashier', current_setting('t.b'), current_setting('t.capB')))->>'ok' = 'false', 'shop B''s owner cannot pull shop A''s till into shop B');
select pg_temp.ok(pg_temp.j(sync_create_invite('till-B1-owner', :HB1, 'Owner', '[]', '', 7, current_setting('t.capA')))->>'ok' = 'false', 'shop A''s owner pass does not work in shop B');
select pg_temp.ok((pg_temp.j(owner_mint_capability('till-B1-owner', :HB1, 'ownerA', 'pass-A', 15))->>'ok')::boolean = false, 'shop A''s owner password gives no pass on shop B''s till');
select pg_temp.ok(pg_temp.j(transfer_send('till-B1-owner', :HB1, 'xfer-0001', current_setting('t.a'), '[{"sku":"x","qty":1}]', '', 'b'))->>'ok' = 'false', 'shop B cannot send stock into shop A');
-- payment results stay with the shop that asked for them
insert into buni_pushes (checkout_request_id, team_code, device_id, amount_cents) values ('ws_CO_A1', current_setting('t.a'), 'till-A1-owner', 50000);
insert into buni_callback_events (event_type, checkout_request_id, team_code, result_code, payload) values ('stk.result', 'ws_CO_A1', current_setting('t.a'), 0, '{"Body":{}}');
select pg_temp.ok(json_array_length(buni_claim_events('till-B1-owner', :HB1, array['ws_CO_A1'])->'events') = 0, 'shop B cannot claim shop A''s M-Pesa result');
select pg_temp.ok(json_array_length(buni_claim_events('till-A1-owner', :HA1, array['ws_CO_A1'])->'events') = 1, 'shop A claims its own M-Pesa result');
-- PIN resets
insert into sync_pin_resets (team_code, device_id, username) values (current_setting('t.a'), 'till-A2-cashier', 'mary');
select pg_temp.ok(pg_temp.j(sync_approve_pin_reset('till-B1-owner', :HB1, (select max(id) from sync_pin_resets), current_setting('t.capB'), '4826'))->>'ok' = 'false', 'shop B cannot approve a PIN reset for shop A''s staff');
-- the database itself is closed to the public key
set role anon;
do $$ begin
  begin perform 1 from public.sync_events limit 1; raise exception 'FAIL: anon read sync_events';
  exception when insufficient_privilege then raise notice 'PASS: the public key cannot read sales directly'; end;
  begin perform 1 from public.sync_devices limit 1; raise exception 'FAIL: anon read sync_devices';
  exception when insufficient_privilege then raise notice 'PASS: the public key cannot read tills directly'; end;
  begin perform 1 from public.store_payment_profiles limit 1; raise exception 'FAIL: anon read payment profiles';
  exception when insufficient_privilege then raise notice 'PASS: the public key cannot read payment settings directly'; end;
  begin perform public.stk_route_for_team('x'); raise exception 'FAIL: anon ran stk_route_for_team';
  exception when insufficient_privilege then raise notice 'PASS: the public key cannot read payment keys'; end;
  begin perform public._daily_cleanup(); raise exception 'FAIL: anon ran cleanup';
  exception when insufficient_privilege then raise notice 'PASS: the public key cannot run internal jobs'; end;
end $$;
reset role;

-- ===================================================== 2. removed tills
select sync_push('till-A2-cashier', :HA2, '[{"entity":"order","client_uuid":"sale-2","payload":{"total":700,"shop":"A","by":"cashier"}}]');
update sync_events set created_at = now() - interval '1 minute' where client_uuid = 'sale-2';
select pg_temp.ok((pg_temp.j(sync_remove_device('till-A1-owner', :HA1, 'till-A2-cashier', current_setting('t.capA')))->>'ok')::boolean, 'owner removes the cashier till');
select pg_temp.ok(exists (select 1 from json_array_elements(sync_pull('till-A3-new', :HA3, 0, 500)->'events') e where e->>'client_uuid' = 'sale-2'), 'the removed till''s earlier sale still reaches the other tills');
-- an event stored after removal (forged straight into the table) stays hidden
insert into sync_events (team_code, device_id, entity, client_uuid, payload, created_at)
  values (current_setting('t.a'), 'till-A2-cashier', 'order', 'sale-after', '{"x":1}', now() - interval '10 seconds');
update sync_devices set revoked_at = now() - interval '1 minute' where device_id = 'till-A2-cashier';
select pg_temp.ok(not exists (select 1 from json_array_elements(sync_pull('till-A3-new', :HA3, 0, 500)->'events') e where e->>'client_uuid' = 'sale-after'), 'nothing a till sends after its removal is passed on');
select pg_temp.ok((pg_temp.j(sync_push('till-A2-cashier', :HA2, '[]'))->>'ok')::boolean = false, 'a removed till cannot send anything');

-- ===================================================== 3. sign-up limits
select pg_temp.as_ip('203.0.113.9');
select pg_temp.ok((select count(*) from generate_series(1, 4) g where (pg_temp.j(sync_register_business('spam-dev-' || g, repeat('e', 64), 'x', '1', 'Spam ' || g, null))->>'ok')::boolean) = 3, 'one internet connection can sign up 3 shops a day, not more');
select pg_temp.as_ip('203.0.113.77');
select pg_temp.ok((pg_temp.j(sync_register_business('real-shop-1', repeat('f', 64), 'Real', '1.18.0', 'Real Hardware', null))->>'ok')::boolean, 'a real shop on another connection still signs up');
select pg_temp.as_ip('198.51.100.5');
select pg_temp.ok((select count(*) from generate_series(1, 31) g where (pg_temp.j(sync_register('junk-till-' || g, repeat('d', 64), 'x', '1', ''))->>'ok')::boolean) = 30, 'one connection can add 30 new tills an hour, not more');
update sync_devices set last_seen = now() - interval '8 days' where device_id like 'junk-till-%';
select pg_temp.ok((pg_temp.j(_daily_cleanup())->>'waiting_tills')::int >= 30, 'the daily clean-up deletes tills that never joined a shop');

-- ===================================================== 4. keys in the vault
select pg_temp.ok((pg_temp.j(payment_profile_set('till-B1-owner', :HB1, current_setting('t.capB'), 'tuma', '', '', 'Shop B', '', null, 'b@shop.co.ke', 'tuma-secret-key'))->>'has_tuma_key')::boolean, 'Tuma key saved');
select pg_temp.ok((select tuma_api_key from store_payment_profiles where team_code = current_setting('t.b')) = '', 'the Tuma key is not stored in plain text');
select pg_temp.ok((stk_route_for_team(current_setting('t.b'))::jsonb->>'tuma_api_key') = 'tuma-secret-key', 'the payment function still gets the real key');
select pg_temp.ok((pg_temp.j(payment_profile_set('till-B1-owner', :HB1, current_setting('t.capB'), 'tuma', '', '', 'Shop B', '', null, 'b@shop.co.ke', null))->>'ok')::boolean, 'saving again without retyping the key works');
select pg_temp.ok((stk_route_for_team(current_setting('t.b'))::jsonb->>'tuma_api_key') = 'tuma-secret-key', 'the key is kept');
select pg_temp.ok((pg_temp.j(daraja_keys_set('till-B1-owner', :HB1, current_setting('t.capB'), true, 'sandbox', '123456', 4, 'api', 'ck', 'cs', 'cred'))->>'has_keys')::boolean, 'Safaricom keys saved');
select pg_temp.ok((select consumer_secret from store_daraja_keys where team_code = current_setting('t.b')) = '', 'Safaricom secret not stored in plain text');
select pg_temp.ok((daraja_keys_for_team(current_setting('t.b'))::jsonb->>'consumer_secret') = 'cs', 'the code-check function still gets the real secret');

-- ===================================================== 5. payment results
insert into buni_callback_events (event_type, checkout_request_id, team_code, result_code, payload) values ('stk.result', 'ws_CO_A2', '', 0, '{"Body":{}}');
insert into buni_pushes (checkout_request_id, team_code, device_id, amount_cents) values ('ws_CO_A2', current_setting('t.a'), 'till-A1-owner', 20000);
select pg_temp.ok(json_array_length(buni_claim_events('till-B1-owner', :HB1, array['ws_CO_A2'])->'events') = 0, 'an early result is not handed to another shop');
select pg_temp.ok(json_array_length(buni_claim_events('till-A1-owner', :HA1, array['ws_CO_A2'])->'events') = 1, 'a result that arrived before its push was recorded is still claimed by its shop');

-- ===================================================== 7. money settings
select sync_push('till-A3-new', :HA3, '[{"entity":"config","client_uuid":"cfg-1","payload":{"actorCanMoney":true,"values":{"till_number":"9999999","store_name":"A"}}}]');
select pg_temp.ok((select payload->'values' ? 'till_number' from sync_events where client_uuid = 'cfg-1') = false, 'a non-owner till cannot spread a new till number, even claiming owner rights');
select pg_temp.ok((select payload->'values' ? 'store_name' from sync_events where client_uuid = 'cfg-1'), 'ordinary settings from that till still spread');
select sync_push('till-A1-owner', :HA1, '[{"entity":"config","client_uuid":"cfg-2","payload":{"actorCanMoney":true,"values":{"till_number":"1234567"}}}]');
select pg_temp.ok((select payload->'values' ? 'till_number' from sync_events where client_uuid = 'cfg-2'), 'the owner''s till can spread a new till number');

-- ===================================================== small fixes
insert into app_config (key, value, is_secret) values ('test_secret', 'hidden', true);
select pg_temp.ok(not (pg_temp.j(device_config('till-A1-owner', :HA1))->'config' ? 'test_secret'), 'tills are never handed secret settings');
select pg_temp.ok(to_regprocedure('public.paystack_claim_events(text,text,text[])') is null, 'retired Paystack claim function is gone');
select pg_temp.ok(to_regclass('public.key_hex') is null, 'stray copy of the owner-pass key is gone');
select pg_temp.ok(not has_function_privilege('anon', '_sync_events_config_guard()', 'execute'), 'internal trigger function is closed to the public key');

\echo ALL CLOUD TESTS PASSED
