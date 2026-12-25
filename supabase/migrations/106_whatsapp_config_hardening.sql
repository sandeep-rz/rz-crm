-- Tighten WhatsApp config writes and signup tombstone cleanup.
BEGIN;

CREATE OR REPLACE FUNCTION public.delete_whatsapp_registration_tombstone(p_attempt uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.whatsapp_signup_attempts AS a
  WHERE a.id = p_attempt
    AND a.state <> 'complete'
    AND a.registration_requested_at IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
      FROM public.whatsapp_config AS c
      WHERE c.id = a.connection_id
        AND c.status = 'connected'
        AND c.connected_at IS NOT NULL
    );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_whatsapp_registration_tombstone(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_whatsapp_registration_tombstone(uuid)
  TO service_role;

ALTER TABLE public.whatsapp_config
  ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE public.whatsapp_config
  DROP CONSTRAINT IF EXISTS whatsapp_config_user_id_fkey;

ALTER TABLE public.whatsapp_config
  ADD CONSTRAINT whatsapp_config_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;

DROP POLICY IF EXISTS whatsapp_config_insert ON public.whatsapp_config;
DROP POLICY IF EXISTS whatsapp_config_update ON public.whatsapp_config;

REVOKE INSERT, UPDATE, DELETE ON TABLE public.whatsapp_config
  FROM anon, authenticated;

REVOKE SELECT (access_token, verify_token) ON TABLE public.whatsapp_config
  FROM anon, authenticated;

COMMENT ON COLUMN public.whatsapp_config.user_id IS
  'Connecting user; SET NULL if the Auth user is removed without deleting the workspace connection.';

COMMIT;