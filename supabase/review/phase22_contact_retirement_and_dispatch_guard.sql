-- REVIEW ONLY: retain existing contact rows; no contact-retirement schema.
-- Block automation dispatch against verified retired external guest mappings.
BEGIN;
DO $guard$
BEGIN
 IF md5(pg_get_functiondef('public.begin_pms_automation_execution(uuid,integer,uuid,timestamptz)'::regprocedure)) <> '923f9ca4b830d9412b1bbae163a36e03'
 THEN RAISE EXCEPTION 'Unexpected automation gate baseline'; END IF;
END $guard$;
CREATE OR REPLACE FUNCTION public.begin_pms_automation_execution(p_job_id uuid, p_attempt_count integer, p_contact_id uuid, p_expected_reservation_updated_at timestamp with time zone)
 RETURNS TABLE(automation_log_id uuid, disposition text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  claimed_job public.automation_trigger_jobs%ROWTYPE;
  job_automation public.automations%ROWTYPE;
  job_reservation public.pms_reservations%ROWTYPE;
  existing_log public.automation_logs%ROWTYPE;
  execution_log_id UUID;
BEGIN
  IF p_job_id IS NULL
     OR p_attempt_count IS NULL
     OR p_attempt_count < 1
     OR p_expected_reservation_updated_at IS NULL THEN
    RAISE EXCEPTION 'A claimed PMS automation job, attempt, and validated reservation version are required.';
  END IF;

  SELECT * INTO claimed_job
  FROM public.automation_trigger_jobs AS job
  WHERE job.id = p_job_id
  FOR UPDATE;

  IF NOT FOUND
     OR claimed_job.status <> 'processing'
     OR claimed_job.attempt_count <> p_attempt_count THEN
    RAISE EXCEPTION 'PMS automation job claim is no longer current.';
  END IF;

  SELECT * INTO job_automation
  FROM public.automations AS automation
  WHERE automation.id = claimed_job.automation_id
    AND automation.account_id = claimed_job.account_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PMS automation job automation relationship is invalid.';
  END IF;

  IF NOT job_automation.is_active
     OR job_automation.trigger_type <> claimed_job.trigger_type THEN
    RETURN QUERY SELECT NULL::UUID, 'ineligible'::TEXT;
    RETURN;
  END IF;

  IF p_contact_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.contacts AS contact
    WHERE contact.id = p_contact_id
      AND contact.account_id = claimed_job.account_id
  ) THEN
    RAISE EXCEPTION 'PMS automation job contact relationship is invalid.';
  END IF;

  -- Preserve replay behavior before evaluating the current reservation:
  -- completed/running identities must never be reopened or suppressed by a
  -- later reservation edit.
  SELECT * INTO existing_log
  FROM public.automation_logs AS log
  WHERE log.trigger_job_id = claimed_job.id
    AND log.trigger_job_execution_state = 'completed'
  LIMIT 1;
  IF FOUND THEN
    RETURN QUERY SELECT existing_log.id, 'already_completed'::TEXT;
    RETURN;
  END IF;

  SELECT * INTO existing_log
  FROM public.automation_logs AS log
  WHERE log.trigger_job_id = claimed_job.id
    AND log.trigger_job_attempt_count = p_attempt_count;
  IF FOUND THEN
    RETURN QUERY SELECT existing_log.id, 'already_running'::TEXT;
    RETURN;
  END IF;

  IF public.automation_retry_block_reason(claimed_job.id, claimed_job.account_id) IS NOT NULL THEN
    RETURN QUERY SELECT NULL::UUID, 'unsafe_to_retry'::TEXT;
    RETURN;
  END IF;

  -- Lock only this job's canonical reservation until the RPC transaction
  -- commits. A concurrent PMS sync must therefore finish before this read or
  -- wait until after execution permission/identity has been acquired.
  SELECT * INTO job_reservation
  FROM public.pms_reservations AS reservation
  WHERE reservation.id = claimed_job.pms_reservation_id
    AND reservation.account_id = claimed_job.account_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PMS automation job reservation relationship is invalid.';
  END IF;

  IF job_reservation.canonical_reservation_id IS NOT NULL OR job_reservation.metadata->>'canonical_identity_pending'='true'
     OR (job_reservation.metadata->>'source_type'='pms_reservations'
         AND job_reservation.metadata->>'guest_resolution' IS DISTINCT FROM 'resolved')
     OR EXISTS(SELECT 1 FROM public.pms_contact_external_identities a
       WHERE a.account_id=job_reservation.account_id AND a.pms_integration_id=job_reservation.pms_integration_id
       AND a.external_guest_id=job_reservation.external_guest_id AND a.canonical_external_guest_id IS NOT NULL)
     OR job_reservation.contact_id IS DISTINCT FROM p_contact_id
     OR NOT EXISTS(SELECT 1 FROM public.pms_integrations i WHERE i.id=job_reservation.pms_integration_id AND i.account_id=claimed_job.account_id AND i.status='connected')
     OR NOT EXISTS(SELECT 1 FROM public.pms_properties p WHERE p.id=job_reservation.pms_property_id AND p.account_id=claimed_job.account_id AND p.status='active')
  THEN
    RETURN QUERY SELECT NULL::UUID, 'ineligible'::TEXT;
    RETURN;
  END IF;

  IF claimed_job.pms_webhook_event_id IS NOT NULL AND job_reservation.metadata->>'source_type'='pms_reservations'
     AND NOT EXISTS(SELECT 1 FROM public.pms_webhook_events e WHERE e.id=claimed_job.pms_webhook_event_id
       AND e.account_id=claimed_job.account_id AND e.pms_integration_id=job_reservation.pms_integration_id
       AND e.pms_property_id=job_reservation.pms_property_id
       AND e.payload#>>'{data,source_version}'=job_reservation.canonical_source_version::text) THEN
    RETURN QUERY SELECT NULL::UUID, 'ineligible'::TEXT;
    RETURN;
  END IF;

  IF job_reservation.updated_at IS DISTINCT FROM p_expected_reservation_updated_at THEN
    RETURN QUERY SELECT NULL::UUID, 'reservation_changed'::TEXT;
    RETURN;
  END IF;

  INSERT INTO public.automation_logs (
    automation_id,
    account_id,
    user_id,
    contact_id,
    trigger_event,
    steps_executed,
    status,
    trigger_job_id,
    trigger_job_attempt_count,
    trigger_job_execution_state
  ) VALUES (
    claimed_job.automation_id,
    claimed_job.account_id,
    job_automation.user_id,
    p_contact_id,
    claimed_job.trigger_type,
    '[]'::jsonb,
    'failed',
    claimed_job.id,
    p_attempt_count,
    'processing'
  )
  RETURNING id INTO execution_log_id;

  RETURN QUERY SELECT execution_log_id, 'started'::TEXT;
END;
$function$;
-- Preserve original SECURITY DEFINER, explicit search path and service-only ACL.
REVOKE ALL ON FUNCTION public.begin_pms_automation_execution(uuid,integer,uuid,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.begin_pms_automation_execution(uuid,integer,uuid,timestamptz) TO service_role;
COMMIT;
