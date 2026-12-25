-- One pending time-wait per contact/step, scoped so two WhatsApp numbers
-- or two PMS reservations cannot collapse. Also reject automation parent
-- cycles at write time. Keep RZ pending statuses used by PMS recovery.
BEGIN;

ALTER TABLE public.automation_pending_executions
  ADD COLUMN IF NOT EXISTS wait_scope_key TEXT;

ALTER TABLE public.automation_pending_executions
  DROP CONSTRAINT IF EXISTS automation_pending_executions_status_check;
ALTER TABLE public.automation_pending_executions
  ADD CONSTRAINT automation_pending_executions_status_check
  CHECK (status IN (
    'pending', 'running', 'done', 'failed', 'blocked_contact', 'superseded'
  ));

UPDATE public.automation_pending_executions p
SET wait_scope_key = concat_ws(
  '|',
  COALESCE(p.context->>'conversation_id', ''),
  COALESCE(a.whatsapp_config_id::text, ''),
  COALESCE(p.pms_reservation_id::text, p.context->'reservation'->>'reservation_id', '')
)
FROM public.automations a
WHERE a.id = p.automation_id
  AND p.parked_step_id IS NOT NULL
  AND p.wait_scope_key IS NULL;

WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY automation_id, contact_id, parked_step_id, COALESCE(wait_scope_key, '')
           ORDER BY created_at DESC, id DESC
         ) AS newest_first
  FROM public.automation_pending_executions
  WHERE status = 'pending'
    AND contact_id IS NOT NULL
    AND parked_step_id IS NOT NULL
),
retired AS (
  UPDATE public.automation_pending_executions p
  SET status = 'superseded'
  FROM ranked
  WHERE p.id = ranked.id
    AND ranked.newest_first > 1
  RETURNING p.log_id
)
UPDATE public.automation_logs
SET error_message = 'superseded by a newer run of this automation for the same contact'
WHERE id IN (SELECT log_id FROM retired WHERE log_id IS NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS uq_automation_pending_wait_per_scope
  ON public.automation_pending_executions (
    automation_id,
    contact_id,
    parked_step_id,
    COALESCE(wait_scope_key, '')
  )
  WHERE status = 'pending'
    AND contact_id IS NOT NULL
    AND parked_step_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.automation_steps_check_parent()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_parent_automation UUID;
  v_cursor UUID;
  v_steps INTEGER := 0;
BEGIN
  IF NEW.parent_step_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.parent_step_id = NEW.id THEN
    RAISE EXCEPTION 'automation step % cannot be its own parent', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT automation_id INTO v_parent_automation
  FROM public.automation_steps
  WHERE id = NEW.parent_step_id;

  IF v_parent_automation IS NULL THEN
    RAISE EXCEPTION 'parent step % does not exist', NEW.parent_step_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_parent_automation <> NEW.automation_id THEN
    RAISE EXCEPTION 'parent step % belongs to a different automation', NEW.parent_step_id
      USING ERRCODE = 'check_violation';
  END IF;

  v_cursor := NEW.parent_step_id;
  WHILE v_cursor IS NOT NULL LOOP
    IF v_cursor = NEW.id THEN
      RAISE EXCEPTION 'automation step % would create a parent cycle', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
    v_steps := v_steps + 1;
    IF v_steps > 10000 THEN
      RAISE EXCEPTION 'automation step parent chain is too deep'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT parent_step_id INTO v_cursor
    FROM public.automation_steps
    WHERE id = v_cursor;
  END LOOP;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.automation_steps_check_parent() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS automation_steps_check_parent ON public.automation_steps;
CREATE TRIGGER automation_steps_check_parent
  BEFORE INSERT OR UPDATE ON public.automation_steps
  FOR EACH ROW
  EXECUTE FUNCTION public.automation_steps_check_parent();

COMMIT;
