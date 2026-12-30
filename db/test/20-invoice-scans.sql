-- v1.19 invoice photo counting. Runs after 10-cloud-tests.sql, on its shops.
\set ON_ERROR_STOP 1
set client_min_messages = notice;
set search_path = public, extensions;
create or replace function pg_temp.ok(cond boolean, what text) returns void language plpgsql as $$
begin
  if cond is distinct from true then raise exception 'FAIL: %', what; end if;
  raise notice 'PASS: %', what;
end $$;
\set HA1 '''a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1'''
\set HB1 '''b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1'''

select pg_temp.ok(invoice_scan_begin('till-A1-owner', :HB1, 1, 5, 8)->>'reason' = 'device', 'a wrong till secret books nothing');
select pg_temp.ok(invoice_scan_begin('till-A2-cashier', repeat('a2', 32), 1, 5, 8)->>'reason' = 'device', 'a removed till books nothing');
select pg_temp.ok(invoice_scan_begin('till-A1-owner', :HA1, 5, 50, 80)->>'reason' = 'pages', 'five pages at once are refused');
select set_config('t.scan', invoice_scan_begin('till-A1-owner', :HA1, 4, 5, 8)->>'id', false);
select pg_temp.ok(current_setting('t.scan') <> '', 'an approved till books its pages');
select pg_temp.ok(invoice_scan_begin('till-A1-owner', :HA1, 2, 5, 8)->>'reason' = 'shop_day', 'a shop stops at its daily share');
select pg_temp.ok((invoice_scan_begin('till-B1-owner', :HB1, 4, 5, 8)->>'ok')::boolean, 'another shop still has its own share');
select pg_temp.ok(invoice_scan_begin('till-B1-owner', :HB1, 1, 5, 8)->>'reason' = 'service_month', 'all shops together stop at the monthly ceiling');
update invoice_scans set created_at = now() - interval '2 days' where team_code = (select team_code from sync_devices where device_id = 'till-A1-owner');
select pg_temp.ok((invoice_scan_begin('till-A1-owner', :HA1, 4, 5, 80)->>'ok')::boolean, 'the daily share is back the next day');
select pg_temp.ok((invoice_scan_end(current_setting('t.scan')::bigint, true, 5000, 900)->>'ok')::boolean, 'a finished read is recorded');
select pg_temp.ok(not (invoice_scan_end(current_setting('t.scan')::bigint, false, 0, 0)->>'ok')::boolean, 'a read is recorded only once');
select pg_temp.ok(not has_function_privilege('anon', 'invoice_scan_begin(text,text,int,int,int)', 'execute')
  and not has_function_privilege('authenticated', 'invoice_scan_end(bigint,boolean,int,int)', 'execute')
  and not has_table_privilege('anon', 'invoice_scans', 'select'), 'the public key cannot count, book or read scans');
\echo ALL INVOICE SCAN TESTS PASSED
