-- LedgerPOS v1.13.1: restore recovery (M7) + settled-row pull filter (H2).
-- Additive only: replaces sync_pull (same signature, same grants) and adds
-- sync_pull_own. No table is created, dropped or altered.
-- Previous live definitions: db/live-sync-functions.sql.

-- H2: only hand out rows committed a few seconds ago. Sequence ids are
-- allocated before commit, so two tills pushing at once can make id 151
-- visible before 150; a cursor that jumps past 150 never sees it. The
-- till's gap rescan covers anything that still slips through.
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
      select e.id, e.device_id, e.entity, e.op, e.client_uuid, e.payload
      from sync_events e
      where e.team_code = dev.team_code
        and e.device_id <> dev.device_id
        and e.device_id in (select device_id from sync_devices
                            where team_code = dev.team_code and approved and not revoked)
        and e.id > p_since_id
        and e.created_at < now() - interval '5 seconds'
      order by e.id asc
      limit least(coalesce(p_limit, 200), 500)
    ) t;
  update sync_devices set last_seen = now() where device_id = dev.device_id;
  return json_build_object('ok', true, 'events', out_rows);
end $function$;

-- M7: a till restored from an older backup re-imports the events it made
-- itself after that backup. Same identity checks as sync_pull; returns only
-- the caller's OWN events in its current team, oldest first, with
-- created_at so the till can fall back to a time boundary.
CREATE OR REPLACE FUNCTION public.sync_pull_own(p_device_id text, p_secret_hash text, p_since_id bigint, p_limit integer DEFAULT 200)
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
      select e.id, e.device_id, e.entity, e.op, e.client_uuid, e.payload, e.created_at
      from sync_events e
      where e.team_code = dev.team_code
        and e.device_id = dev.device_id
        and e.id > coalesce(p_since_id, 0)
        and e.created_at < now() - interval '5 seconds'
      order by e.id asc
      limit least(greatest(coalesce(p_limit, 200), 1), 500)
    ) t;
  update sync_devices set last_seen = now() where device_id = dev.device_id;
  return json_build_object('ok', true, 'events', out_rows);
end $function$;

REVOKE ALL ON FUNCTION public.sync_pull_own(text, text, bigint, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sync_pull_own(text, text, bigint, integer) TO anon, authenticated, service_role;
