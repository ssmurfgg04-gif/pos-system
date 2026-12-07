-- Live definitions of the sync RPCs on project ixxiqrobcwkvyjtxdkvh, as
-- returned by pg_get_functiondef on 2026-12-07 (before v1.13.1).
-- Versioned here so later changes can be diffed against what is deployed.
-- Grants (live): EXECUTE to postgres, anon, authenticated, service_role.
-- v1.13.1 (deploy-v1131-restore-recovery.sql) replaces sync_pull with the
-- settled-row filter and adds sync_pull_own.

CREATE OR REPLACE FUNCTION public.sync_pull(p_device_id text, p_secret_hash text, p_since_id bigint, p_limit integer DEFAULT 200)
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
  select coalesce(jsonb_agg(row_to_json(t) order by t.id), '[]'::jsonb) into out_rows
    from (
      select id, device_id, entity, op, client_uuid, payload
      from sync_events
      where team_code = dev.team_code
        and device_id <> dev.device_id
        and device_id in (select device_id from sync_devices
                          where team_code = dev.team_code and approved and not revoked)
        and id > p_since_id
      order by id asc
      limit least(coalesce(p_limit, 200), 500)
    ) t;
  update sync_devices set last_seen = now() where device_id = dev.device_id;
  return json_build_object('ok', true, 'events', out_rows);
end $function$;

CREATE OR REPLACE FUNCTION public.sync_push(p_device_id text, p_secret_hash text, p_events jsonb)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare dev record; ins int := 0; ev jsonb;
begin
  select * into dev from sync_devices
    where device_id = p_device_id and secret_hash = p_secret_hash and approved and not revoked;
  if dev.device_id is null then
    return json_build_object('ok', false, 'error', 'device not recognized');
  end if;
  for ev in select * from jsonb_array_elements(p_events) loop
    begin
      insert into sync_events (team_code, device_id, entity, op, client_uuid, payload)
        values (dev.team_code, dev.device_id, ev->>'entity', coalesce(ev->>'op','upsert'),
                ev->>'client_uuid', ev->'payload');
      ins := ins + 1;
    exception when unique_violation then
      -- duplicate client_uuid: already pushed by this or another device; skip
      null;
    end;
  end loop;
  update sync_devices set last_seen = now() where device_id = dev.device_id;
  return json_build_object('ok', true, 'pushed', ins);
end $function$;
