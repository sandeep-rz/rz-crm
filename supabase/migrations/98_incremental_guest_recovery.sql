-- Additive, review before applying. Existing RPC remains available for old deployments.
BEGIN;
ALTER TABLE public.pms_properties ADD COLUMN last_guest_reconciled_at timestamptz;
ALTER TABLE public.pms_contact_external_identities ADD COLUMN phone_conflict_contact_id uuid;
-- Protect internal state even when the account admin has table UPDATE via RLS.
CREATE FUNCTION public.guard_pms_reconciliation_internal_state() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF current_user IN ('anon','authenticated') THEN
    IF TG_OP='INSERT' THEN
      IF NEW.last_guest_reconciled_at IS NOT NULL OR NEW.reconciliation_checkpoint IS NOT NULL
         OR NEW.initial_sync_source_watermark IS NOT NULL THEN
        RAISE EXCEPTION 'Internal reconciliation state is server managed';
      END IF;
    ELSIF ROW(NEW.last_guest_reconciled_at,NEW.reconciliation_checkpoint,NEW.initial_sync_source_watermark)
      IS DISTINCT FROM ROW(OLD.last_guest_reconciled_at,OLD.reconciliation_checkpoint,OLD.initial_sync_source_watermark) THEN
        RAISE EXCEPTION 'Internal reconciliation state is server managed';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_pms_reconciliation_internal_state() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER guard_pms_reconciliation_internal_state BEFORE INSERT OR UPDATE ON public.pms_properties
FOR EACH ROW EXECUTE FUNCTION public.guard_pms_reconciliation_internal_state();

CREATE OR REPLACE FUNCTION public.sync_mapped_pms_guest_contact_v2(
  p_account_id uuid,
  p_integration_id uuid,
  p_property_id uuid,
  p_external_guest_id text,
  p_event_at timestamptz,
  p_name text,
  p_email text,
  p_phone text
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_identity public.pms_contact_external_identities%ROWTYPE;
  v_contact_id uuid;
  v_constraint text;
  v_owner uuid;
  v_conflict boolean := false;
BEGIN
  IF p_event_at IS NULL OR p_external_guest_id IS NULL OR btrim(p_external_guest_id) = '' THEN
    RAISE EXCEPTION 'guest event version and id required';
  END IF;

  -- A guest event can only affect an already linked contact, never a CRM-only contact.
  -- Lock the identity row to serialize concurrent out-of-order events.
  SELECT i.* INTO v_identity
  FROM public.pms_contact_external_identities i
  JOIN public.pms_integrations pi
    ON pi.id=i.pms_integration_id AND pi.account_id=i.account_id
   AND pi.status='connected'
  JOIN public.pms_properties pp
    ON pp.id=p_property_id AND pp.pms_integration_id=pi.id
   AND pp.account_id=pi.account_id AND pp.status='active'
  WHERE i.account_id=p_account_id
    AND i.pms_integration_id=p_integration_id
    AND i.external_guest_id=p_external_guest_id
    AND EXISTS (
      SELECT 1 FROM public.pms_reservations pr
      WHERE pr.account_id=p_account_id AND pr.pms_integration_id=p_integration_id
        AND pr.pms_property_id=p_property_id
        AND pr.external_guest_id=p_external_guest_id
        AND pr.contact_id=i.contact_id
    )
  FOR UPDATE OF i;

  IF NOT FOUND THEN RETURN 'unmapped'; END IF;
  IF v_identity.last_guest_event_at IS NOT NULL
     AND v_identity.last_guest_event_at > p_event_at THEN RETURN 'updated'; END IF;

  -- Keep the contact mapping stable even if another CRM contact owns this phone.
  -- Isolate the conflicting update in a subtransaction; apply name/email only.
  BEGIN
    UPDATE public.contacts c
    SET name=NULLIF(btrim(p_name),''),
        email=NULLIF(lower(btrim(p_email)),''),
        phone=CASE WHEN p_phone IS NULL THEN c.phone ELSE p_phone END
    WHERE c.id=v_identity.contact_id AND c.account_id=p_account_id
    RETURNING c.id INTO v_contact_id;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint IS DISTINCT FROM 'idx_contacts_account_phone_normalized' THEN
      RAISE;
    END IF;
    SELECT c.id INTO v_owner FROM public.contacts c
      WHERE c.account_id=p_account_id AND c.phone_normalized=regexp_replace(p_phone,'[^0-9]','','g')
        AND c.id<>v_identity.contact_id;
    IF v_owner IS NULL THEN RAISE; END IF;
    v_conflict := true;
    UPDATE public.contacts c SET name=NULLIF(btrim(p_name),''),email=NULLIF(lower(btrim(p_email)),'')
      WHERE c.id=v_identity.contact_id AND c.account_id=p_account_id RETURNING c.id INTO v_contact_id;
  END;
  IF v_contact_id IS NULL THEN RETURN 'unmapped'; END IF;

  UPDATE public.pms_contact_external_identities
  SET last_guest_event_at=p_event_at,
      phone_conflict_contact_id=CASE WHEN v_conflict THEN v_owner ELSE NULL END
  WHERE id=v_identity.id;
  RETURN CASE WHEN v_conflict THEN 'phone_conflict' ELSE 'updated' END;
END;
$$;


REVOKE ALL ON FUNCTION public.sync_mapped_pms_guest_contact_v2(uuid,uuid,uuid,text,timestamptz,text,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_mapped_pms_guest_contact_v2(uuid,uuid,uuid,text,timestamptz,text,text,text)
  TO service_role;


COMMIT;
