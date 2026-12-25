-- When a workspace admin/owner membership ends or is demoted, revoke that
-- user's invitations, webhook endpoints, and API keys for that workspace.
-- Hook account_members, not profiles: RZ users can belong to several
-- workspaces and profiles only tracks the active one.
BEGIN;

CREATE OR REPLACE FUNCTION public.stop_access_of_former_admin()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account_id UUID;
  v_user_id UUID;
BEGIN
  v_account_id := OLD.account_id;
  v_user_id := OLD.user_id;

  DELETE FROM public.account_invitations
  WHERE account_id = v_account_id
    AND created_by_user_id = v_user_id
    AND accepted_at IS NULL;

  UPDATE public.webhook_endpoints
  SET is_active = false
  WHERE account_id = v_account_id
    AND created_by = v_user_id
    AND is_active;

  UPDATE public.api_keys
  SET revoked_at = NOW()
  WHERE account_id = v_account_id
    AND created_by = v_user_id
    AND revoked_at IS NULL;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.stop_access_of_former_admin() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS stop_access_of_former_admin ON public.account_members;
DROP TRIGGER IF EXISTS stop_access_of_former_admin_delete ON public.account_members;
DROP TRIGGER IF EXISTS stop_access_of_former_admin_demote ON public.account_members;

CREATE TRIGGER stop_access_of_former_admin_delete
  AFTER DELETE ON public.account_members
  FOR EACH ROW
  WHEN (OLD.role IN ('owner', 'admin'))
  EXECUTE FUNCTION public.stop_access_of_former_admin();

CREATE TRIGGER stop_access_of_former_admin_demote
  AFTER UPDATE OF role ON public.account_members
  FOR EACH ROW
  WHEN (
    OLD.role IN ('owner', 'admin')
    AND NEW.role NOT IN ('owner', 'admin')
  )
  EXECUTE FUNCTION public.stop_access_of_former_admin();

CREATE OR REPLACE FUNCTION public.require_invitation_maker()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF (SELECT auth.role()) = 'authenticated'
     AND NEW.created_by_user_id IS DISTINCT FROM (SELECT auth.uid())
  THEN
    RAISE EXCEPTION 'an invitation can only be created in your own name'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.accepted_at IS NOT NULL OR NEW.accepted_by_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'a new invitation cannot start out accepted'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.expires_at > NOW() + INTERVAL '366 days' THEN
    RAISE EXCEPTION 'an invitation cannot last longer than a year'
      USING ERRCODE = 'check_violation';
  END IF;

  PERFORM 1
  FROM public.account_members
  WHERE user_id = NEW.created_by_user_id
    AND account_id = NEW.account_id
    AND role IN ('owner', 'admin')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'an invitation must be created by an owner or admin of the account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.require_invitation_maker() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS require_invitation_maker ON public.account_invitations;
CREATE TRIGGER require_invitation_maker
  BEFORE INSERT ON public.account_invitations
  FOR EACH ROW
  EXECUTE FUNCTION public.require_invitation_maker();

CREATE OR REPLACE FUNCTION public.require_api_key_maker()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF (SELECT auth.role()) = 'authenticated'
     AND NEW.created_by IS DISTINCT FROM (SELECT auth.uid())
  THEN
    RAISE EXCEPTION 'an API key can only be created in your own name'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  PERFORM 1
  FROM public.account_members
  WHERE user_id = NEW.created_by
    AND account_id = NEW.account_id
    AND role IN ('owner', 'admin')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'an API key must be created by an owner or admin of the account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.require_api_key_maker() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS require_api_key_maker ON public.api_keys;
CREATE TRIGGER require_api_key_maker
  BEFORE INSERT ON public.api_keys
  FOR EACH ROW
  EXECUTE FUNCTION public.require_api_key_maker();

CREATE OR REPLACE FUNCTION public.keep_api_key_stopped()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL THEN
    RAISE EXCEPTION 'a stopped API key cannot be used again; create a new one'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.created_by IS NULL AND OLD.created_by IS NOT NULL AND NEW.revoked_at IS NULL THEN
    NEW.revoked_at := NOW();
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.keep_api_key_stopped() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS keep_api_key_stopped ON public.api_keys;
CREATE TRIGGER keep_api_key_stopped
  BEFORE UPDATE ON public.api_keys
  FOR EACH ROW
  EXECUTE FUNCTION public.keep_api_key_stopped();

REVOKE UPDATE ON TABLE public.account_invitations FROM anon, authenticated;
REVOKE UPDATE ON TABLE public.api_keys FROM anon, authenticated;
GRANT UPDATE (revoked_at) ON TABLE public.api_keys TO authenticated;

DELETE FROM public.account_invitations inv
WHERE inv.accepted_at IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.account_members m
    WHERE m.user_id = inv.created_by_user_id
      AND m.account_id = inv.account_id
      AND m.role IN ('owner', 'admin')
  );

UPDATE public.webhook_endpoints w
SET is_active = false
WHERE w.is_active
  AND w.created_by IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.account_members m
    WHERE m.user_id = w.created_by
      AND m.account_id = w.account_id
      AND m.role IN ('owner', 'admin')
  );

COMMIT;
