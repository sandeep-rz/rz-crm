-- Let workspace members block a contact. Blocked contacts stay visible
-- in the CRM, but outbound messages, broadcasts, automations, flows,
-- and AI replies must not reach them.
BEGIN;

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS blocked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS blocked_by UUID REFERENCES auth.users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_contacts_account_blocked
  ON public.contacts (account_id)
  WHERE blocked_at IS NOT NULL;

COMMIT;
