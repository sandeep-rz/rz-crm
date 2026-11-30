-- Additive wake-up only: do not modify existing jobs or replay history.
BEGIN;
CREATE OR REPLACE FUNCTION public.wake_due_pms_automation_on_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM new_jobs WHERE status = 'scheduled'
      AND run_at <= now() AND (next_attempt_at IS NULL OR next_attempt_at <= now())) THEN
    PERFORM public.wake_pms_automation_worker();
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- The existing minute cron remains the durable fallback.
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.wake_due_pms_automation_on_insert() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS wake_due_pms_automation_on_insert ON public.automation_trigger_jobs;
CREATE TRIGGER wake_due_pms_automation_on_insert
AFTER INSERT ON public.automation_trigger_jobs
REFERENCING NEW TABLE AS new_jobs
FOR EACH STATEMENT EXECUTE FUNCTION public.wake_due_pms_automation_on_insert();

-- Poll eligibility more often; existing claim logic retains the six-hour interval.
-- Preserve an intentionally disabled cron.
DO $$
DECLARE existing_id bigint; existing_active boolean;
BEGIN
  SELECT jobid, active INTO existing_id, existing_active
  FROM cron.job WHERE jobname = 'pms-reservation-reconciliation';
  IF existing_id IS NULL THEN
    RAISE EXCEPTION 'Expected reconciliation cron missing; configure migration 56 first';
  END IF;
  PERFORM cron.alter_job(existing_id, schedule := '*/5 * * * *', active := existing_active);
END;
$$;
COMMIT;
