-- Manual guest link writes reservation projections. Signed-in users can read
-- those rows; the authorized API performs the write with the service role.
BEGIN;

CREATE OR REPLACE FUNCTION public.crm_link_pms_reservation_guest_v1(
  p_account_id uuid,
  p_reservation_id uuid,
  p_contact_id uuid,
  p_name text DEFAULT NULL,
  p_email text DEFAULT NULL,
  p_phone text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_r public.pms_reservations%ROWTYPE;
BEGIN
  IF NOT public.is_account_member(p_account_id)
     AND current_user IN ('authenticated')
  THEN
    RAISE EXCEPTION 'Account access required';
  END IF;

  SELECT * INTO v_r FROM public.pms_reservations r
  WHERE r.id = p_reservation_id AND r.account_id = p_account_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Reservation not found'; END IF;
  IF v_r.external_guest_id IS NULL OR btrim(v_r.external_guest_id) = '' THEN
    RAISE EXCEPTION 'Reservation has no PMS guest identity';
  END IF;
  IF coalesce(v_r.metadata->>'source_type', '') NOT IN ('pms_reservations', 'reservations') THEN
    RAISE EXCEPTION 'Guest link is only supported for shared PMS reservations';
  END IF;

  RETURN public.crm_ensure_pms_guest_contact_v1(
    p_account_id,
    v_r.pms_integration_id,
    v_r.pms_property_id,
    v_r.external_guest_id,
    p_name,
    p_email,
    p_phone,
    'manual',
    p_contact_id
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.crm_link_pms_reservation_guest_v1(
  uuid, uuid, uuid, text, text, text
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_link_pms_reservation_guest_v1(
  uuid, uuid, uuid, text, text, text
) TO authenticated, service_role;

COMMENT ON FUNCTION public.crm_link_pms_reservation_guest_v1(
  uuid, uuid, uuid, text, text, text
) IS
  'Links a shared PMS reservation guest to a CRM contact. Authenticated callers must be account members; service_role callers are used by the authorized guest-link API.';

COMMIT;
