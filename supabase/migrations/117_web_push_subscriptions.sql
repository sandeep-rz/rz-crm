-- Device web-push subscriptions for inbound customer messages.
-- One browser endpoint belongs to one user. Recipients opt in per device.
BEGIN;

CREATE TABLE IF NOT EXISTS public.web_push_subscriptions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  device_name TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT web_push_subscriptions_endpoint_key UNIQUE (endpoint),
  CONSTRAINT web_push_subscriptions_endpoint_len CHECK (char_length(endpoint) BETWEEN 12 AND 2048),
  CONSTRAINT web_push_subscriptions_p256dh_len CHECK (char_length(p256dh) = 87),
  CONSTRAINT web_push_subscriptions_auth_len CHECK (char_length(auth) = 22)
);

CREATE INDEX IF NOT EXISTS idx_web_push_subscriptions_account_active
  ON public.web_push_subscriptions (account_id)
  WHERE active;

CREATE INDEX IF NOT EXISTS idx_web_push_subscriptions_user
  ON public.web_push_subscriptions (user_id);

ALTER TABLE public.web_push_subscriptions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.web_push_subscriptions FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.web_push_subscriptions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.web_push_subscriptions TO service_role;

DROP POLICY IF EXISTS web_push_subscriptions_select ON public.web_push_subscriptions;
DROP POLICY IF EXISTS web_push_subscriptions_insert ON public.web_push_subscriptions;
DROP POLICY IF EXISTS web_push_subscriptions_update ON public.web_push_subscriptions;
DROP POLICY IF EXISTS web_push_subscriptions_delete ON public.web_push_subscriptions;

CREATE POLICY web_push_subscriptions_select ON public.web_push_subscriptions
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

CREATE POLICY web_push_subscriptions_insert ON public.web_push_subscriptions
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT auth.uid()) = user_id
    AND public.is_account_member(account_id, 'viewer')
  );

CREATE POLICY web_push_subscriptions_update ON public.web_push_subscriptions
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK (
    (SELECT auth.uid()) = user_id
    AND public.is_account_member(account_id, 'viewer')
  );

CREATE POLICY web_push_subscriptions_delete ON public.web_push_subscriptions
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

COMMIT;
