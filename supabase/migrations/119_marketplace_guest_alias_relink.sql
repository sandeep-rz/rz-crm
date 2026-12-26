-- Equal-version canonical sync may learn a marketplace alias after the stay was
-- stored unresolved. Reuse that verified map and attach the existing contact.
-- Do not apply without the companion PMS guest-identity migration.
BEGIN;

DO $prerequisites$
BEGIN
  IF to_regprocedure('public.crm_sync_canonical_projection_v3(jsonb,bigint,text[],text[],text,text,text)') IS NULL
    OR to_regprocedure('public.crm_register_pms_guest_aliases(uuid,uuid,uuid,text,text[])') IS NULL
  THEN
    RAISE EXCEPTION 'Apply CRM guest identity safeguards before marketplace alias relink';
  END IF;
END
$prerequisites$;

CREATE OR REPLACE FUNCTION public.crm_sync_canonical_projection_v3(
  p_row jsonb,p_source_version bigint,p_child_ids text[],p_retired_guest_ids text[],
  p_name text,p_email text,p_phone text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
AS $function$
DECLARE
  v_row public.pms_reservations%ROWTYPE;
  v_old public.pms_reservations%ROWTYPE;
  v_contact uuid; v_phone_contact uuid; v_email_contact uuid;
  v_email_count integer; v_user uuid; v_created boolean:=false;
  v_mapped boolean:=false; v_saved jsonb; v_constraint text;
BEGIN
  v_row:=jsonb_populate_record(NULL::public.pms_reservations,p_row);
  IF p_source_version IS NULL OR p_source_version<=0 OR v_row.account_id IS NULL
    OR v_row.pms_integration_id IS NULL OR v_row.pms_property_id IS NULL
    OR nullif(btrim(v_row.external_reservation_id),'') IS NULL
    OR coalesce(v_row.metadata->>'source_type','') NOT IN ('pms_reservations','reservations')
    OR v_row.metadata->>'guest_resolution' IS NULL
    OR v_row.metadata->>'guest_resolution' NOT IN ('resolved','unresolved')
    OR p_child_ids IS NULL OR cardinality(p_child_ids)<1
    OR array_position(p_child_ids,NULL) IS NOT NULL
    OR p_retired_guest_ids IS NULL
    OR (p_phone IS NOT NULL AND p_phone !~ '^[+][1-9][0-9]{7,14}$')
  THEN RAISE EXCEPTION 'Invalid canonical projection input'; END IF;
  PERFORM 1 FROM public.pms_integrations i WHERE i.id=v_row.pms_integration_id
    AND i.account_id=v_row.account_id AND i.status='connected' FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.pms_properties p
    WHERE p.id=v_row.pms_property_id AND p.account_id=v_row.account_id
    AND p.pms_integration_id=v_row.pms_integration_id AND p.status='active')
  THEN RAISE EXCEPTION 'Canonical scope mismatch'; END IF;

  SELECT * INTO v_old FROM public.pms_reservations pr
  WHERE pr.pms_integration_id=v_row.pms_integration_id
    AND pr.external_reservation_id=v_row.external_reservation_id FOR UPDATE;
  IF FOUND AND v_row.metadata->>'source_type'='reservations'
     AND v_old.metadata->>'source_type' IS DISTINCT FROM 'reservations'
     AND coalesce(v_old.metadata->>'canonical_identity_pending','false')<>'true'
  THEN RAISE EXCEPTION 'Canonical source mismatch'; END IF;
  IF FOUND THEN
    IF v_old.account_id<>v_row.account_id OR v_old.pms_property_id<>v_row.pms_property_id
      OR v_old.canonical_reservation_id IS NOT NULL
    THEN RAISE EXCEPTION 'Canonical reservation scope or alias mismatch'; END IF;
    IF v_old.canonical_source_version>=p_source_version THEN
      -- Register newly exported aliases for an equal-version *same guest* only.
      IF v_old.canonical_source_version=p_source_version
        AND v_old.external_guest_id IS NOT DISTINCT FROM v_row.external_guest_id
        AND v_row.metadata->>'guest_resolution'='resolved'
        AND v_row.external_guest_id IS NOT NULL THEN
        IF cardinality(p_retired_guest_ids)>0 THEN
          PERFORM public.crm_register_pms_guest_aliases(v_row.account_id,v_row.pms_integration_id,
            v_row.pms_property_id,v_row.external_guest_id,p_retired_guest_ids);
        END IF;
        SELECT i.contact_id INTO v_contact FROM public.pms_contact_external_identities i
        WHERE i.account_id=v_row.account_id AND i.pms_integration_id=v_row.pms_integration_id
          AND i.external_guest_id=v_row.external_guest_id
          AND i.canonical_external_guest_id IS NULL;
        IF v_contact IS NOT NULL THEN
          -- Attach the mapped contact without rewriting stay fields or versions.
          -- skippedStale stays true so historical confirmation automations do not replay.
          v_mapped:=v_old.contact_id IS NULL;
          UPDATE public.pms_reservations pr
          SET contact_id=v_contact,
              metadata=jsonb_set(coalesce(pr.metadata,'{}'::jsonb),'{guest_resolution}','"resolved"',true),
              updated_at=now()
          WHERE pr.account_id=v_row.account_id
            AND pr.pms_integration_id=v_row.pms_integration_id
            AND pr.external_guest_id=v_row.external_guest_id
            AND pr.canonical_reservation_id IS NULL
            AND (pr.contact_id IS NULL OR pr.contact_id=v_contact)
            AND (
              pr.contact_id IS NULL
              OR pr.metadata->>'guest_resolution' IS DISTINCT FROM 'resolved'
            );
          SELECT pr.contact_id INTO v_old.contact_id
          FROM public.pms_reservations pr WHERE pr.id=v_old.id;
          v_mapped:=v_mapped AND v_old.contact_id IS NOT DISTINCT FROM v_contact;
        END IF;
      END IF;
      RETURN jsonb_build_object('id',v_old.id,'contactId',v_old.contact_id,
        'skippedStale',true,'contactCreated',false,'externalGuestMapped',v_mapped);
    END IF;
  END IF;

  IF v_row.metadata->>'source_type'='reservations' THEN
    PERFORM public.crm_reconcile_commercial_reservation_v2(v_row.account_id,v_row.pms_integration_id,
      v_row.pms_property_id,v_row.external_reservation_id,p_child_ids);
  ELSE
  PERFORM public.crm_reconcile_pms_reservation_v2(v_row.account_id,v_row.pms_integration_id,
    v_row.pms_property_id,v_row.external_reservation_id,p_child_ids);
  END IF;
  SELECT * INTO v_old FROM public.pms_reservations pr
    WHERE pr.pms_integration_id=v_row.pms_integration_id
    AND pr.external_reservation_id=v_row.external_reservation_id FOR UPDATE;
  IF v_old.canonical_source_version>=p_source_version THEN
    -- Unexpected newer winner after promotion: abort ALL writes and retry fresh.
    RAISE EXCEPTION 'Canonical version advanced during promotion';
  END IF;

  IF v_row.metadata->>'guest_resolution'='unresolved' THEN
    IF cardinality(p_retired_guest_ids)>0 THEN RAISE EXCEPTION 'Unresolved guest aliases'; END IF;
    v_contact:=v_old.contact_id;
  ELSE
    IF cardinality(p_retired_guest_ids)>0 THEN
      PERFORM public.crm_register_pms_guest_aliases(v_row.account_id,v_row.pms_integration_id,
        v_row.pms_property_id,v_row.external_guest_id,p_retired_guest_ids);
    END IF;
    IF EXISTS(SELECT 1 FROM public.pms_contact_external_identities a
      WHERE a.account_id=v_row.account_id AND a.pms_integration_id=v_row.pms_integration_id
      AND a.external_guest_id=v_row.external_guest_id AND a.canonical_external_guest_id IS NOT NULL)
    THEN RAISE EXCEPTION 'Retired guest snapshot must be refreshed'; END IF;

    SELECT i.contact_id INTO v_contact FROM public.pms_contact_external_identities i
    WHERE i.account_id=v_row.account_id AND i.pms_integration_id=v_row.pms_integration_id
      AND i.external_guest_id=v_row.external_guest_id FOR UPDATE;
    IF v_contact IS NULL THEN
      -- Serialize canonical contact creation within an account, across integrations.
      PERFORM 1 FROM public.accounts a WHERE a.id=v_row.account_id FOR UPDATE;
      IF p_phone IS NOT NULL THEN
        SELECT c.id INTO v_phone_contact FROM public.contacts c
        WHERE c.account_id=v_row.account_id AND c.phone_normalized=substring(p_phone from 2);
      END IF;
      IF p_email IS NOT NULL THEN
        SELECT count(*),(array_agg(c.id ORDER BY c.id))[1] INTO v_email_count,v_email_contact
        FROM public.contacts c WHERE c.account_id=v_row.account_id AND lower(btrim(c.email))=lower(btrim(p_email));
        IF v_email_count<>1 THEN v_email_contact:=NULL; END IF;
      END IF;
      IF v_phone_contact IS NOT NULL OR coalesce(v_email_count,0)>0 THEN
        -- A matching phone/email is not a verified canonical guest identity.
        -- Keep historical contact associations and block recipient eligibility.
        v_saved:=public.crm_save_canonical_projection_v2(
          jsonb_set(p_row,'{metadata,guest_resolution}','"unresolved"') ||
          jsonb_build_object('contact_id',v_old.contact_id),p_source_version);
        RETURN v_saved||jsonb_build_object('contactId',v_old.contact_id,
          'contactCreated',false,'externalGuestMapped',false);
      END IF;
      IF v_contact IS NULL AND (v_row.external_guest_id IS NOT NULL OR p_phone IS NOT NULL OR (p_email IS NOT NULL AND coalesce(v_email_count,0)=0)) THEN
        SELECT w.user_id INTO v_user FROM public.whatsapp_config w
          WHERE w.account_id=v_row.account_id AND w.is_primary LIMIT 1;
        IF v_user IS NULL THEN SELECT a.owner_user_id INTO STRICT v_user FROM public.accounts a WHERE a.id=v_row.account_id; END IF;
        BEGIN
          INSERT INTO public.contacts(account_id,user_id,phone,name,email)
          VALUES(v_row.account_id,v_user,coalesce(p_phone,''),nullif(btrim(p_name),''),
            CASE WHEN coalesce(v_email_count,0)>1 THEN NULL ELSE nullif(lower(btrim(p_email)),'') END)
          RETURNING id INTO v_contact;
          v_created:=true;
        EXCEPTION WHEN unique_violation THEN
          GET STACKED DIAGNOSTICS v_constraint=CONSTRAINT_NAME;
          IF v_constraint IS DISTINCT FROM 'idx_contacts_account_phone_normalized' OR p_phone IS NULL THEN RAISE; END IF;
          -- The concurrent owner is not evidence that the guests match.
          v_saved:=public.crm_save_canonical_projection_v2(
            jsonb_set(p_row,'{metadata,guest_resolution}','"unresolved"') ||
            jsonb_build_object('contact_id',v_old.contact_id),p_source_version);
          RETURN v_saved||jsonb_build_object('contactId',v_old.contact_id,
            'contactCreated',false,'externalGuestMapped',false);
        END;
      END IF;
      IF v_contact IS NOT NULL AND v_row.external_guest_id IS NOT NULL THEN
        INSERT INTO public.pms_contact_external_identities(account_id,pms_integration_id,external_guest_id,contact_id)
        VALUES(v_row.account_id,v_row.pms_integration_id,v_row.external_guest_id,v_contact)
        ON CONFLICT(pms_integration_id,external_guest_id) DO NOTHING;
        IF NOT EXISTS(SELECT 1 FROM public.pms_contact_external_identities i
          WHERE i.account_id=v_row.account_id AND i.pms_integration_id=v_row.pms_integration_id
          AND i.external_guest_id=v_row.external_guest_id AND i.contact_id=v_contact)
        THEN RAISE EXCEPTION 'Concurrent guest mapping changed'; END IF;
      END IF;
    END IF;
    -- Existing mapped CRM contacts are deliberately not enriched from reservation
    -- snapshots. Versioned guest sync owns contact field updates and explicit clears.
    v_mapped:=v_contact IS NOT NULL AND v_row.external_guest_id IS NOT NULL;
    IF v_mapped AND cardinality(p_retired_guest_ids)>0 THEN
      PERFORM public.crm_register_pms_guest_aliases(v_row.account_id,v_row.pms_integration_id,
        v_row.pms_property_id,v_row.external_guest_id,p_retired_guest_ids);
    END IF;
  END IF;
  v_saved:=public.crm_save_canonical_projection_v2(
    p_row||jsonb_build_object('contact_id',v_contact),p_source_version);
  IF v_saved->>'skippedStale' IS DISTINCT FROM 'false' THEN
    RAISE EXCEPTION 'Projection changed concurrently; retry';
  END IF;
  RETURN v_saved||jsonb_build_object('contactId',v_contact,'contactCreated',v_created,'externalGuestMapped',v_mapped);
END;
$function$;

REVOKE ALL ON FUNCTION public.crm_sync_canonical_projection_v3(jsonb,bigint,text[],text[],text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_sync_canonical_projection_v3(jsonb,bigint,text[],text[],text,text,text) TO service_role;

COMMIT;
