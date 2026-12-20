-- Apply after deploying the canonical guest delta-only CRM worker.
-- Do not rewrite historical migrations or delete historical guest/contact/event rows.
BEGIN;
DROP FUNCTION IF EXISTS public.list_pms_reconciliation_guest_candidates(uuid,uuid,uuid,integer) RESTRICT;
COMMIT;
