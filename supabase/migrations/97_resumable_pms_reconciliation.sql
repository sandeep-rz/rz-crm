-- Additive checkpoints; do not advance or reset any existing watermark.
BEGIN;
ALTER TABLE public.pms_properties
  ADD COLUMN reconciliation_checkpoint jsonb,
  ADD COLUMN initial_sync_source_watermark timestamptz;
COMMENT ON COLUMN public.pms_properties.reconciliation_checkpoint IS 'Internal resumable cursor and guest progress; cleared only after successful completion.';
COMMENT ON COLUMN public.pms_properties.initial_sync_source_watermark IS 'Provider-issued initial synchronization watermark; NULL for legacy syncs.';
CREATE OR REPLACE FUNCTION public.wake_pms_reconciliation_worker()
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  worker_url TEXT;
  worker_token TEXT;
  request_id BIGINT;
BEGIN
  SELECT decrypted_secret
  INTO worker_url
  FROM vault.decrypted_secrets
  WHERE name = 'pms_reconciliation_worker_url'
  LIMIT 1;

  SELECT decrypted_secret
  INTO worker_token
  FROM vault.decrypted_secrets
  WHERE name = 'pms_sync_worker_token'
  LIMIT 1;

  IF NULLIF(btrim(worker_url), '') IS NULL
     OR NULLIF(btrim(worker_token), '') IS NULL
     OR worker_url !~* '^https://' THEN
    RETURN NULL;
  END IF;

  SELECT net.http_post(
    url := worker_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-pms-sync-worker-token', worker_token
    ),
    body := jsonb_build_object('source', 'supabase'),
    timeout_milliseconds := 60000
  )
  INTO request_id;

  RETURN request_id;
EXCEPTION
  WHEN OTHERS THEN
    -- Wake-up delivery is best effort; the next five-minute cron remains durable.
    RETURN NULL;
END;
$$;

REVOKE ALL
ON FUNCTION public.wake_pms_reconciliation_worker()
FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.wake_pms_reconciliation_worker() IS
  'Queues a best-effort authenticated pg_net wake-up for the application reconciliation worker.';


COMMIT;
