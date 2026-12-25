-- Worker wake-ups POST Vercel only when due work exists. Cron schedules stay
-- at one minute / five minutes so retries and delayed jobs remain on time.
BEGIN;

CREATE OR REPLACE FUNCTION public.wake_pms_webhook_event_worker()
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  worker_url TEXT;
  worker_token TEXT;
  request_id BIGINT;
  p_now TIMESTAMPTZ := clock_timestamp();
  p_stale_before TIMESTAMPTZ := p_now - interval '15 minutes';
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.pms_webhook_events AS candidate
    WHERE candidate.status = 'received'
      OR (
        candidate.status = 'failed'
        AND candidate.retryable = TRUE
        AND candidate.attempt_count < 5
        AND (
          candidate.next_attempt_at IS NULL
          OR candidate.next_attempt_at <= p_now
        )
      )
      OR (
        candidate.status = 'processing'
        AND candidate.attempt_count < 5
        AND (
          candidate.processing_started_at IS NULL
          OR candidate.processing_started_at <= p_stale_before
        )
      )
  ) THEN
    RETURN NULL;
  END IF;

  SELECT decrypted_secret
  INTO worker_url
  FROM vault.decrypted_secrets
  WHERE name = 'pms_webhook_worker_url'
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
    timeout_milliseconds := 5000
  )
  INTO request_id;

  RETURN request_id;
EXCEPTION
  WHEN OTHERS THEN
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.wake_pms_automation_worker()
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  worker_url TEXT;
  worker_token TEXT;
  request_id BIGINT;
  p_now TIMESTAMPTZ := clock_timestamp();
  p_stale_before TIMESTAMPTZ := p_now - interval '15 minutes';
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.automation_trigger_jobs AS candidate
    WHERE candidate.run_at <= p_now
      AND EXISTS (
        SELECT 1
        FROM public.pms_reservations AS r
        WHERE r.id = candidate.pms_reservation_id
          AND r.account_id = candidate.account_id
          AND r.canonical_reservation_id IS NULL
          AND r.metadata->>'canonical_identity_pending' IS DISTINCT FROM 'true'
          AND (
            coalesce(r.metadata->>'source_type', '') NOT IN ('pms_reservations', 'reservations')
            OR r.metadata->>'guest_resolution' = 'resolved'
          )
      )
      AND (
        candidate.status = 'scheduled'
        OR (
          candidate.status = 'failed'
          AND candidate.retryable = TRUE
          AND candidate.attempt_count < 5
          AND (candidate.next_attempt_at IS NULL OR candidate.next_attempt_at <= p_now)
        )
        OR (
          candidate.status = 'processing'
          AND candidate.attempt_count < 5
          AND (
            candidate.processing_started_at IS NULL
            OR candidate.processing_started_at <= p_stale_before
          )
        )
      )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.automation_pending_executions AS pending
    WHERE pending.attempt_count < 5
      AND (
        (
          pending.status = 'pending'
          AND COALESCE(pending.next_attempt_at, pending.run_at) <= p_now
        )
        OR (
          pending.status = 'running'
          AND pending.processing_started_at < p_stale_before
        )
        OR (
          pending.status = 'blocked_contact'
          AND pending.next_attempt_at IS NOT NULL
          AND pending.next_attempt_at <= p_now
        )
      )
  ) THEN
    RETURN NULL;
  END IF;

  SELECT decrypted_secret INTO worker_url
  FROM vault.decrypted_secrets
  WHERE name = 'pms_automation_worker_url'
  LIMIT 1;

  SELECT decrypted_secret INTO worker_token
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
    timeout_milliseconds := 5000
  ) INTO request_id;

  RETURN request_id;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.wake_pms_initial_sync_worker()
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  worker_url TEXT;
  worker_token TEXT;
  request_id BIGINT;
  p_stale_before TIMESTAMPTZ := clock_timestamp() - interval '8 minutes';
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.pms_properties AS property
    WHERE property.initial_sync_status IN ('pending', 'failed')
      OR (
        property.initial_sync_status = 'syncing'
        AND property.initial_sync_started_at IS NOT NULL
        AND property.initial_sync_started_at <= p_stale_before
      )
  ) THEN
    RETURN NULL;
  END IF;

  SELECT decrypted_secret
  INTO worker_url
  FROM vault.decrypted_secrets
  WHERE name = 'pms_sync_worker_url'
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
    timeout_milliseconds := 5000
  )
  INTO request_id;

  RETURN request_id;
EXCEPTION
  WHEN OTHERS THEN
    RETURN NULL;
END;
$$;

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
  p_now TIMESTAMPTZ := clock_timestamp();
  p_due_before TIMESTAMPTZ := p_now - interval '1 hour';
  p_stale_before TIMESTAMPTZ := p_now - interval '15 minutes';
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.pms_properties AS property
    INNER JOIN public.pms_integrations AS integration
      ON integration.id = property.pms_integration_id
     AND integration.account_id = property.account_id
     AND integration.status = 'connected'
    WHERE property.status = 'active'
      AND property.initial_sync_status = 'completed'
      AND (
        (
          property.reconciliation_status = 'processing'
          AND (
            property.reconciliation_started_at IS NULL
            OR property.reconciliation_started_at <= p_stale_before
          )
        )
        OR (
          property.reconciliation_status <> 'processing'
          AND (
            property.reconciliation_next_attempt_at IS NULL
            OR property.reconciliation_next_attempt_at <= p_now
          )
          AND (
            property.reconciliation_checkpoint IS NOT NULL
            OR property.last_reconciled_at IS NULL
            OR property.last_reconciled_at <= p_due_before
          )
        )
      )
  ) THEN
    RETURN NULL;
  END IF;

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
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.wake_whatsapp_worker()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  target text;
  secret text;
  p_now timestamptz := clock_timestamp();
BEGIN
  PERFORM public.process_whatsapp_coexistence_event(5, 1);
  PERFORM public.maintain_whatsapp_runtime();

  IF NOT EXISTS (
    SELECT 1
    FROM public.whatsapp_coexistence_events AS e
    WHERE e.event_kind = 'delivery'
      AND e.processed_at IS NULL
      AND e.attempts < 10
      AND e.retry_at <= p_now
      AND (e.lease_until IS NULL OR e.lease_until < p_now)
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.whatsapp_config AS c
    WHERE c.status = 'connected'
      AND c.onboarding_metadata->>'onboarding_mode' = 'coexistence'
      AND (
        NOT (c.coexistence_state ? 'history')
        OR NOT (c.coexistence_state ? 'smb_app_state_sync')
      )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.conversation_deletions AS d
    WHERE cardinality(d.media_urls) > 0
  ) THEN
    RETURN;
  END IF;

  SELECT decrypted_secret INTO target
  FROM vault.decrypted_secrets
  WHERE name = 'whatsapp_worker_url';

  SELECT decrypted_secret INTO secret
  FROM vault.decrypted_secrets
  WHERE name = 'whatsapp_worker_token';

  IF target IS NOT NULL AND secret IS NOT NULL AND target LIKE 'https://%' THEN
    PERFORM net.http_post(
      url := target,
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-whatsapp-worker-token', secret
      ),
      body := '{}',
      timeout_milliseconds := 120000
    );
  ELSE
    PERFORM public.process_whatsapp_coexistence_event(5);
  END IF;
END;
$$;

DO $$
DECLARE
  existing_id bigint;
BEGIN
  FOR existing_id IN
    SELECT jobid
    FROM cron.job
    WHERE jobname IN (
      'whatsapp-coexistence-import',
      'pms-webhook-event-worker',
      'pms-automation-trigger-worker'
    )
  LOOP
    PERFORM cron.alter_job(existing_id, schedule := '* * * * *', active := true);
  END LOOP;
END;
$$;

COMMENT ON FUNCTION public.wake_pms_webhook_event_worker() IS
  'Queues a pg_net wake-up for the PMS webhook-event worker only when due receipts exist.';

COMMENT ON FUNCTION public.wake_pms_automation_worker() IS
  'Queues a pg_net wake-up for the automation worker only when due trigger jobs or continuations exist.';

COMMENT ON FUNCTION public.wake_pms_initial_sync_worker() IS
  'Queues a pg_net wake-up for initial sync only when a property needs import or stale syncing recovery.';

COMMENT ON FUNCTION public.wake_pms_reconciliation_worker() IS
  'Queues a pg_net wake-up for reconciliation only when a property is due or stale.';

COMMENT ON FUNCTION public.wake_whatsapp_worker() IS
  'Runs SQL coexistence/import maintenance, then POSTs the WhatsApp worker only when deliveries, sync, or cleanup remain.';

COMMIT;