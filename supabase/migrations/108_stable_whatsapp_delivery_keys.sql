-- Stable delivery dedupe keys survive JSONB key reordering in stored payloads.
BEGIN;

CREATE OR REPLACE FUNCTION public.capture_whatsapp_delivery(p_key text, p_payload jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  stable_key text;
BEGIN
  IF length(p_key) > 200 OR p_key IS NULL OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object'
     OR octet_length(p_payload::text) > 4000000 THEN
    RAISE EXCEPTION 'Invalid delivery';
  END IF;
  stable_key := 'delivery:' || p_key || ':' || md5(p_payload::text);
  INSERT INTO public.whatsapp_coexistence_events(event_key, event_kind, records, payload, priority)
  VALUES (
    stable_key,
    'delivery',
    '[]',
    p_payload,
    CASE p_payload->'entry'->0->'changes'->0->>'field'
      WHEN 'account_update' THEN 0
      WHEN 'history' THEN 3
      WHEN 'smb_app_state_sync' THEN 2
      ELSE 1
    END
  )
  ON CONFLICT (event_key) DO NOTHING;
END;
$$;

COMMIT;