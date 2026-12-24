-- Initial sync owns historical import and may resume across worker slices.
-- Reconciliation starts only after that import completes, then catches missed
-- webhooks from the initial-sync watermark. The due interval lives in the
-- application worker (one hour).
BEGIN;

ALTER TABLE public.pms_properties
  ADD COLUMN IF NOT EXISTS initial_sync_checkpoint jsonb;

COMMENT ON COLUMN public.pms_properties.initial_sync_checkpoint IS
  'Resumable initial-sync cursor; cleared when the historical import completes.';

CREATE OR REPLACE FUNCTION public.guard_pms_reconciliation_internal_state() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF current_user IN ('anon','authenticated') THEN
    IF TG_OP='INSERT' THEN
      IF NEW.last_guest_reconciled_at IS NOT NULL
         OR NEW.reconciliation_checkpoint IS NOT NULL
         OR NEW.initial_sync_source_watermark IS NOT NULL
         OR NEW.initial_sync_checkpoint IS NOT NULL THEN
        RAISE EXCEPTION 'Internal reconciliation state is server managed';
      END IF;
    ELSIF ROW(
            NEW.last_guest_reconciled_at,
            NEW.reconciliation_checkpoint,
            NEW.initial_sync_source_watermark,
            NEW.initial_sync_checkpoint
          )
      IS DISTINCT FROM ROW(
            OLD.last_guest_reconciled_at,
            OLD.reconciliation_checkpoint,
            OLD.initial_sync_source_watermark,
            OLD.initial_sync_checkpoint
          ) THEN
        RAISE EXCEPTION 'Internal reconciliation state is server managed';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_pms_reconciliation_properties(
  p_limit INTEGER,
  p_due_before TIMESTAMPTZ,
  p_stale_before TIMESTAMPTZ,
  p_now TIMESTAMPTZ
)
RETURNS TABLE (
  property_id UUID,
  account_id UUID,
  pms_integration_id UUID,
  external_property_id TEXT,
  provider TEXT,
  external_account_id TEXT,
  reconciliation_started_at TIMESTAMPTZ,
  reconciliation_attempt_count INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 50 THEN
    RAISE EXCEPTION 'PMS reconciliation claim limit must be between 1 and 50.';
  END IF;
  IF p_due_before IS NULL OR p_stale_before IS NULL OR p_now IS NULL THEN
    RAISE EXCEPTION 'PMS reconciliation claim timestamps are required.';
  END IF;

  RETURN QUERY
  WITH candidates AS (
    SELECT property.id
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
    ORDER BY property.reconciliation_started_at ASC NULLS FIRST, property.updated_at ASC, property.id
    FOR UPDATE OF property SKIP LOCKED
    LIMIT p_limit
  ), claimed AS (
    UPDATE public.pms_properties AS property
    SET
      reconciliation_status = 'processing',
      reconciliation_started_at = p_now,
      last_reconciliation_error = NULL,
      reconciliation_next_attempt_at = NULL,
      reconciliation_attempt_count = property.reconciliation_attempt_count + 1
    FROM candidates
    WHERE property.id = candidates.id
    RETURNING
      property.id,
      property.account_id,
      property.pms_integration_id,
      property.external_property_id,
      property.reconciliation_started_at,
      property.reconciliation_attempt_count
  )
  SELECT
    claimed.id,
    claimed.account_id,
    claimed.pms_integration_id,
    claimed.external_property_id,
    integration.provider,
    integration.external_account_id,
    claimed.reconciliation_started_at,
    claimed.reconciliation_attempt_count
  FROM claimed
  INNER JOIN public.pms_integrations AS integration
    ON integration.id = claimed.pms_integration_id
   AND integration.account_id = claimed.account_id
   AND integration.status = 'connected';
END;
$$;

COMMENT ON FUNCTION public.claim_pms_reconciliation_properties(
  INTEGER, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ
) IS
  'Leases due or stale connected properties whose initial historical sync has completed.';

-- Stop accidental full-history reconciliation on properties that already
-- finished initial sync. Keep the canonical v2 one-time full pass.
UPDATE public.pms_properties AS property
SET
  last_reconciled_at = COALESCE(
    property.last_reconciled_at,
    property.initial_sync_source_watermark
  ),
  last_guest_reconciled_at = COALESCE(
    property.last_guest_reconciled_at,
    property.initial_sync_source_watermark
  ),
  reconciliation_checkpoint = NULL,
  reconciliation_status = CASE
    WHEN property.reconciliation_status = 'processing' THEN 'pending'
    ELSE property.reconciliation_status
  END,
  reconciliation_started_at = NULL,
  last_reconciliation_error = NULL
WHERE property.initial_sync_status = 'completed'
  AND property.initial_sync_source_watermark IS NOT NULL
  AND NOT (property.metadata ? 'canonical_v2_previous_watermark')
  AND (
    property.last_reconciled_at IS NULL
    OR (
      property.reconciliation_checkpoint IS NOT NULL
      AND NULLIF(property.reconciliation_checkpoint->>'updatedSince', '') IS NULL
    )
  );

COMMIT;
