-- Guest bootstrap on PMS events, safe auto-map, and host manual reservation link.
BEGIN;

ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS pms_auto_map_unique_phone boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN public.accounts.pms_auto_map_unique_phone IS
  'When true, a single CRM contact match on phone (and consistent email) auto-links PMS guest identity.';

CREATE OR REPLACE FUNCTION public.crm_ensure_pms_guest_contact_v1(
  p_account_id uuid,
  p_integration_id uuid,
  p_property_id uuid,
  p_external_guest_id text,
  p_name text,
  p_email text,
  p_phone text,
  p_link_mode text,
  p_manual_contact_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_auto_map boolean;
  v_contact uuid;
  v_phone_contact uuid;
  v_email_contact uuid;
  v_email_count integer;
  v_user uuid;
  v_created boolean := false;
  v_constraint text;
  v_res_ids uuid[];
  v_outcome text;
BEGIN
  IF p_external_guest_id IS NULL OR btrim(p_external_guest_id) = ''
    OR p_link_mode NOT IN ('auto', 'manual')
  THEN
    RAISE EXCEPTION 'Invalid guest link request';
  END IF;

  IF NOT public.is_account_member(p_account_id) AND current_user IN ('authenticated') THEN
    RAISE EXCEPTION 'Account access required';
  END IF;

  PERFORM 1 FROM public.pms_integrations i
    WHERE i.id = p_integration_id AND i.account_id = p_account_id
      AND i.status = 'connected'
    FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM public.pms_properties p
    WHERE p.id = p_property_id AND p.account_id = p_account_id
      AND p.pms_integration_id = p_integration_id AND p.status = 'active'
  ) THEN
    RAISE EXCEPTION 'Guest link scope mismatch';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.pms_contact_external_identities a
    WHERE a.account_id = p_account_id AND a.pms_integration_id = p_integration_id
      AND a.external_guest_id = p_external_guest_id AND a.canonical_external_guest_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Retired PMS guest cannot be linked';
  END IF;

  SELECT array_agg(r.id ORDER BY r.updated_at DESC)
  INTO v_res_ids
  FROM public.pms_reservations r
  WHERE r.account_id = p_account_id AND r.pms_integration_id = p_integration_id
    AND r.pms_property_id = p_property_id AND r.external_guest_id = p_external_guest_id
    AND r.canonical_reservation_id IS NULL;

  IF v_res_ids IS NULL OR cardinality(v_res_ids) = 0 THEN
    RETURN jsonb_build_object('outcome', 'no_reservations');
  END IF;

  PERFORM r.id FROM public.pms_reservations r
    WHERE r.id = ANY (v_res_ids) ORDER BY r.id FOR UPDATE;

  SELECT i.contact_id INTO v_contact
  FROM public.pms_contact_external_identities i
  WHERE i.account_id = p_account_id AND i.pms_integration_id = p_integration_id
    AND i.external_guest_id = p_external_guest_id
  FOR UPDATE;

  IF v_contact IS NOT NULL AND p_link_mode = 'auto' THEN
    RETURN jsonb_build_object(
      'outcome', 'already_mapped',
      'contact_id', v_contact,
      'reservation_ids', to_jsonb(v_res_ids)
    );
  END IF;

  IF p_link_mode = 'manual' THEN
    IF p_manual_contact_id IS NULL THEN
      RAISE EXCEPTION 'Manual guest link requires a CRM contact';
    END IF;
    PERFORM c.id FROM public.contacts c
      WHERE c.id = p_manual_contact_id AND c.account_id = p_account_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Contact not found'; END IF;
    v_contact := p_manual_contact_id;
    IF p_phone IS NOT NULL AND btrim(p_phone) <> '' THEN
      UPDATE public.contacts c
      SET phone = p_phone,
          name = COALESCE(NULLIF(btrim(p_name), ''), c.name),
          email = COALESCE(NULLIF(lower(btrim(p_email)), ''), c.email)
      WHERE c.id = v_contact AND c.account_id = p_account_id;
    ELSIF p_name IS NOT NULL OR p_email IS NOT NULL THEN
      UPDATE public.contacts c
      SET name = COALESCE(NULLIF(btrim(p_name), ''), c.name),
          email = COALESCE(NULLIF(lower(btrim(p_email)), ''), c.email)
      WHERE c.id = v_contact AND c.account_id = p_account_id;
    END IF;
    v_outcome := 'linked';
  ELSE
    SELECT a.pms_auto_map_unique_phone INTO v_auto_map
    FROM public.accounts a WHERE a.id = p_account_id FOR UPDATE;

    IF v_contact IS NULL THEN
      IF p_phone IS NOT NULL AND btrim(p_phone) <> '' THEN
        SELECT c.id INTO v_phone_contact FROM public.contacts c
        WHERE c.account_id = p_account_id
          AND c.phone_normalized = substring(p_phone from 2);
      END IF;
      IF p_email IS NOT NULL AND btrim(p_email) <> '' THEN
        SELECT count(*), (array_agg(c.id ORDER BY c.id))[1]
        INTO v_email_count, v_email_contact
        FROM public.contacts c
        WHERE c.account_id = p_account_id
          AND lower(btrim(c.email)) = lower(btrim(p_email));
        IF v_email_count <> 1 THEN v_email_contact := NULL; END IF;
      END IF;

      IF v_phone_contact IS NOT NULL THEN
        IF NOT v_auto_map
          OR (v_email_contact IS NOT NULL AND v_email_contact IS DISTINCT FROM v_phone_contact)
          OR (p_email IS NOT NULL AND v_email_count > 1)
        THEN
          RETURN jsonb_build_object('outcome', 'unresolved_collision');
        END IF;
        v_contact := v_phone_contact;
      ELSIF coalesce(v_email_count, 0) > 0 THEN
        IF NOT v_auto_map OR coalesce(v_email_count, 0) <> 1 THEN
          RETURN jsonb_build_object('outcome', 'unresolved_collision');
        END IF;
        v_contact := v_email_contact;
      ELSIF p_phone IS NOT NULL OR (p_email IS NOT NULL AND coalesce(v_email_count, 0) = 0)
        OR p_name IS NOT NULL
      THEN
        SELECT w.user_id INTO v_user FROM public.whatsapp_config w
          WHERE w.account_id = p_account_id AND w.is_primary LIMIT 1;
        IF v_user IS NULL THEN
          SELECT a.owner_user_id INTO STRICT v_user FROM public.accounts a WHERE a.id = p_account_id;
        END IF;
        BEGIN
          INSERT INTO public.contacts(account_id, user_id, phone, name, email)
          VALUES (
            p_account_id,
            v_user,
            coalesce(p_phone, ''),
            nullif(btrim(p_name), ''),
            CASE WHEN coalesce(v_email_count, 0) > 1 THEN NULL ELSE nullif(lower(btrim(p_email)), '') END
          )
          RETURNING id INTO v_contact;
          v_created := true;
        EXCEPTION WHEN unique_violation THEN
          GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
          IF v_constraint IS DISTINCT FROM 'idx_contacts_account_phone_normalized'
            OR p_phone IS NULL
          THEN
            RAISE;
          END IF;
          RETURN jsonb_build_object('outcome', 'unresolved_collision');
        END;
      ELSE
        RETURN jsonb_build_object('outcome', 'unresolved_collision');
      END IF;
    END IF;
    v_outcome := CASE WHEN v_created THEN 'bootstrapped' ELSE 'linked' END;
  END IF;

  IF p_link_mode = 'manual' THEN
    INSERT INTO public.pms_contact_external_identities(
      account_id, pms_integration_id, external_guest_id, contact_id
    )
    VALUES (p_account_id, p_integration_id, p_external_guest_id, v_contact)
    ON CONFLICT (pms_integration_id, external_guest_id) DO UPDATE
    SET contact_id = EXCLUDED.contact_id;
  ELSE
    INSERT INTO public.pms_contact_external_identities(
      account_id, pms_integration_id, external_guest_id, contact_id
    )
    VALUES (p_account_id, p_integration_id, p_external_guest_id, v_contact)
    ON CONFLICT (pms_integration_id, external_guest_id) DO NOTHING;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.pms_contact_external_identities i
    WHERE i.account_id = p_account_id AND i.pms_integration_id = p_integration_id
      AND i.external_guest_id = p_external_guest_id AND i.contact_id = v_contact
  ) THEN
    RAISE EXCEPTION 'Guest mapping could not be saved';
  END IF;

  UPDATE public.pms_reservations r
  SET contact_id = v_contact,
      metadata = jsonb_set(
        COALESCE(r.metadata, '{}'::jsonb),
        '{guest_resolution}',
        '"resolved"',
        true
      ) || CASE
        WHEN p_link_mode = 'manual' THEN jsonb_build_object('guest_link_source', 'crm_manual')
        WHEN v_outcome = 'bootstrapped' THEN jsonb_build_object('guest_link_source', 'pms_auto_map')
        ELSE '{}'::jsonb
      END,
      updated_at = timezone('utc', now())
  WHERE r.id = ANY (v_res_ids) AND r.account_id = p_account_id;

  PERFORM public.wake_pms_contact_continuations(clock_timestamp());

  RETURN jsonb_build_object(
    'outcome', v_outcome,
    'contact_id', v_contact,
    'contact_created', v_created,
    'reservation_ids', to_jsonb(v_res_ids)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.crm_ensure_pms_guest_contact_v1(
  uuid, uuid, uuid, text, text, text, text, text, uuid
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_ensure_pms_guest_contact_v1(
  uuid, uuid, uuid, text, text, text, text, text, uuid
) TO authenticated, service_role;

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
  IF NOT public.is_account_member(p_account_id) THEN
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
) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_crm_reservation_guest_context(
  p_account_id uuid,
  p_reservation_id uuid
)
RETURNS TABLE (
  external_guest_id text,
  guest_resolution text,
  guest_link_source text,
  phone_conflict boolean,
  integration_id uuid,
  property_id uuid
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT
    r.external_guest_id,
    r.metadata->>'guest_resolution',
    r.metadata->>'guest_link_source',
    EXISTS (
      SELECT 1 FROM public.pms_contact_external_identities i
      WHERE i.account_id = r.account_id
        AND i.pms_integration_id = r.pms_integration_id
        AND i.external_guest_id = r.external_guest_id
        AND i.phone_conflict_contact_id IS NOT NULL
    ),
    r.pms_integration_id,
    r.pms_property_id
  FROM public.pms_reservations r
  WHERE r.account_id = p_account_id
    AND r.id = p_reservation_id
    AND public.is_account_member(p_account_id);
$$;

REVOKE ALL ON FUNCTION public.get_crm_reservation_guest_context(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_crm_reservation_guest_context(uuid, uuid) TO authenticated;

COMMIT;