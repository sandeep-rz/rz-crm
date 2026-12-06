-- REVIEW ONLY: after alias registry and atomic projection scripts.
-- Explicit operator review only. Do not delete contacts, logs or automation history.
BEGIN;
CREATE TABLE public.pms_retired_contacts (
 account_id uuid NOT NULL,
 retired_contact_id uuid PRIMARY KEY,
 canonical_contact_id uuid NOT NULL,
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 1000),
 retired_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(retired_contact_id,account_id) REFERENCES public.contacts(id,account_id),
 FOREIGN KEY(canonical_contact_id,account_id) REFERENCES public.contacts(id,account_id),
 CHECK(retired_contact_id<>canonical_contact_id)
);
ALTER TABLE public.pms_retired_contacts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pms_retired_contacts FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT ON public.pms_retired_contacts TO service_role;

CREATE OR REPLACE FUNCTION public.crm_retire_reviewed_contact(
 p_account_id uuid,p_source_id uuid,p_target_id uuid,p_source_updated_at timestamptz,
 p_target_updated_at timestamptz,p_reason text
) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
AS $function$
DECLARE s public.contacts%ROWTYPE; t public.contacts%ROWTYPE; dep text; n bigint;
BEGIN
 IF p_source_id=p_target_id OR p_source_id IS NULL OR p_target_id IS NULL
 OR p_source_updated_at IS NULL OR p_target_updated_at IS NULL
 OR length(btrim(coalesce(p_reason,''))) NOT BETWEEN 1 AND 1000
 THEN RAISE EXCEPTION 'Invalid reviewed retirement'; END IF;
 PERFORM id FROM public.contacts WHERE account_id=p_account_id AND id IN(p_source_id,p_target_id) ORDER BY id FOR UPDATE;
 SELECT * INTO STRICT s FROM public.contacts WHERE id=p_source_id AND account_id=p_account_id;
 SELECT * INTO STRICT t FROM public.contacts WHERE id=p_target_id AND account_id=p_account_id;
 IF s.updated_at IS DISTINCT FROM p_source_updated_at OR t.updated_at IS DISTINCT FROM p_target_updated_at
 OR nullif(btrim(s.phone),'') IS NOT NULL OR nullif(btrim(s.phone_normalized),'') IS NOT NULL
 OR nullif(btrim(s.email),'') IS NOT NULL OR s.company IS NOT NULL OR s.avatar_url IS NOT NULL
 OR s.wa_user_id IS NOT NULL OR s.wa_parent_user_id IS NOT NULL OR s.wa_username IS NOT NULL
 OR s.smb_app_contacts<>'{}'::jsonb OR s.creation_delivery_id IS NOT NULL
 OR nullif(btrim(s.name),'') IS NULL OR lower(btrim(s.name)) IS DISTINCT FROM lower(btrim(t.name))
 OR nullif(btrim(t.phone_normalized),'') IS NULL
 OR EXISTS(SELECT 1 FROM public.pms_retired_contacts WHERE retired_contact_id IN(p_source_id,p_target_id)
 OR canonical_contact_id=p_source_id)
 THEN RAISE EXCEPTION 'Contact changed or contains non-retirable data'; END IF;
 -- A prior automation log is allowed and remains linked to the source.
 FOREACH dep IN ARRAY ARRAY['pms_contact_external_identities','pms_reservations','automation_pending_executions',
  'broadcast_recipients','contact_custom_values','contact_notes','contact_tags','conversation_deletions',
  'conversations','deals','flow_runs','notifications']
 LOOP
  EXECUTE format('SELECT count(*) FROM public.%I WHERE contact_id=$1',dep) INTO n USING p_source_id;
  IF n<>0 THEN RAISE EXCEPTION 'Contact still has dependent records: %',dep; END IF;
 END LOOP;
 INSERT INTO public.pms_retired_contacts(account_id,retired_contact_id,canonical_contact_id,reason)
 VALUES(p_account_id,p_source_id,p_target_id,p_reason);
END;
$function$;
REVOKE ALL ON FUNCTION public.crm_retire_reviewed_contact(uuid,uuid,uuid,timestamptz,timestamptz,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_retire_reviewed_contact(uuid,uuid,uuid,timestamptz,timestamptz,text) TO service_role;

CREATE OR REPLACE FUNCTION public.crm_guard_retired_contact_link()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
AS $function$
BEGIN
 IF NEW.contact_id IS NULL THEN RETURN NEW; END IF;
 PERFORM 1 FROM public.contacts c WHERE c.id=NEW.contact_id AND c.account_id=NEW.account_id FOR SHARE;
 IF EXISTS(SELECT 1 FROM public.pms_retired_contacts c WHERE c.account_id=NEW.account_id
    AND c.retired_contact_id=NEW.contact_id)
 THEN RAISE EXCEPTION 'Cannot associate a retired CRM contact'; END IF;
 RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.crm_guard_retired_contact_link() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_guard_retired_contact_link() TO service_role;
CREATE TRIGGER crm_guard_retired_contact_identity BEFORE INSERT OR UPDATE OF contact_id
 ON public.pms_contact_external_identities FOR EACH ROW EXECUTE FUNCTION public.crm_guard_retired_contact_link();
CREATE TRIGGER crm_guard_retired_contact_reservation BEFORE INSERT OR UPDATE OF contact_id
 ON public.pms_reservations FOR EACH ROW EXECUTE FUNCTION public.crm_guard_retired_contact_link();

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
     OR EXISTS(SELECT 1 FROM public.pms_guest_identity_aliases a
       WHERE a.account_id=job_reservation.account_id AND a.pms_integration_id=job_reservation.pms_integration_id
       AND a.retired_guest_id=job_reservation.external_guest_id)
     OR EXISTS(SELECT 1 FROM public.pms_retired_contacts c
       WHERE c.account_id=job_reservation.account_id AND c.retired_contact_id=p_contact_id)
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
