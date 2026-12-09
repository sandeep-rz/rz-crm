-- Apply after the complete Supabase baseline (including migrations 57, 95 and 99).
-- Keep this post-baseline SQL outside the legacy lexically ordered migration directory.
BEGIN;

DO $prerequisites$
BEGIN
  IF to_regclass('public.automation_trigger_jobs') IS NULL
    OR to_regprocedure('public.crm_reconcile_pms_reservation_v2(uuid,uuid,uuid,text,text[])') IS NULL
    OR to_regprocedure('public.crm_register_pms_guest_aliases(uuid,uuid,uuid,text,text[])') IS NULL
    OR to_regprocedure('public.crm_sync_canonical_projection_v3(jsonb,bigint,text[],text[],text,text,text)') IS NULL
    OR to_regprocedure('public.automation_retry_block_reason(uuid,uuid)') IS NULL
  THEN
    RAISE EXCEPTION 'Apply the CRM baseline through migration 99 before commercial parity';
  END IF;
END
$prerequisites$;

CREATE OR REPLACE FUNCTION public.crm_reconcile_commercial_reservation_v2(
 p_account_id uuid,p_integration_id uuid,p_property_id uuid,p_parent_id text,p_verified_child_ids text[]
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO 'public', 'pg_temp' AS $$
DECLARE winner uuid; ids uuid[];
BEGIN
 IF p_parent_id IS NULL OR p_parent_id !~ '^rz-parent:[0-9a-f-]{36}$' OR cardinality(p_verified_child_ids)<1
 OR p_parent_id=ANY(p_verified_child_ids) OR p_verified_child_ids IS NULL OR array_position(p_verified_child_ids,NULL) IS NOT NULL THEN RAISE EXCEPTION 'Invalid aliases'; END IF;
 PERFORM 1 FROM public.pms_integrations WHERE id=p_integration_id AND account_id=p_account_id AND status='connected' FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.pms_properties WHERE id=p_property_id AND account_id=p_account_id
 AND pms_integration_id=p_integration_id AND status='active') THEN RAISE EXCEPTION 'Invalid integration/property'; END IF;
 PERFORM id FROM public.pms_reservations WHERE pms_integration_id=p_integration_id
 AND (external_reservation_id=p_parent_id OR external_reservation_id=ANY(p_verified_child_ids)) ORDER BY id FOR UPDATE;
 IF EXISTS(SELECT 1 FROM public.pms_reservations WHERE pms_integration_id=p_integration_id
 AND (external_reservation_id=p_parent_id OR external_reservation_id=ANY(p_verified_child_ids))
 AND (account_id<>p_account_id OR pms_property_id<>p_property_id)) THEN RAISE EXCEPTION 'Alias scope mismatch'; END IF;
 IF EXISTS(SELECT 1 FROM public.pms_reservations WHERE id IN (
   SELECT id FROM public.pms_reservations WHERE pms_integration_id=p_integration_id
   AND (external_reservation_id=p_parent_id OR external_reservation_id=ANY(p_verified_child_ids)))
   AND ((external_reservation_id=p_parent_id AND metadata->>'source_type' IS DISTINCT FROM 'reservations'
         AND coalesce(metadata->>'canonical_identity_pending','false') <> 'true')
     OR (external_reservation_id<>p_parent_id AND metadata->>'source_type' IS DISTINCT FROM 'bookings'))) THEN RAISE EXCEPTION 'Alias source mismatch'; END IF;

 SELECT id INTO winner FROM public.pms_reservations WHERE pms_integration_id=p_integration_id
 AND (external_reservation_id=p_parent_id OR external_reservation_id=ANY(p_verified_child_ids))
 ORDER BY (external_reservation_id=p_parent_id) DESC,created_at,id LIMIT 1;
 IF winner IS NULL THEN RETURN jsonb_build_object('status','insert'); END IF;
 SELECT array_agg(id ORDER BY id) INTO ids FROM public.pms_reservations WHERE pms_integration_id=p_integration_id
 AND (external_reservation_id=p_parent_id OR external_reservation_id=ANY(p_verified_child_ids));
 IF EXISTS(SELECT 1 FROM public.pms_reservations WHERE id=ANY(ids) AND canonical_reservation_id IS NOT NULL AND canonical_reservation_id<>winner)
 THEN RAISE EXCEPTION 'Alias already assigned to another parent'; END IF;
 -- No reservation/contact/job/log is removed or reassigned. Save original external identity once.
 UPDATE public.pms_reservations SET metadata=jsonb_build_object('canonical_previous_external_id',external_reservation_id)||metadata,
 external_reservation_id=p_parent_id WHERE id=winner AND external_reservation_id<>p_parent_id;
 UPDATE public.pms_reservations SET canonical_reservation_id=winner
 WHERE id=ANY(ids) AND id<>winner AND canonical_reservation_id IS NULL;
 UPDATE public.pms_reservations SET metadata=metadata||jsonb_build_object('canonical_identity_pending',true)
 WHERE id=winner AND metadata->>'source_type' IS DISTINCT FROM 'reservations';
 -- Preserve every legacy job column, including status, lease, attempts and error.
 -- Claims and dispatch reject aliases via canonical_reservation_id. This also
 -- protects records first encountered by a later incremental reconciliation.
 RETURN jsonb_build_object('status','reconciled','id',winner,'preserved_ids',ids);
END;
$$;

CREATE OR REPLACE FUNCTION public.crm_save_canonical_projection_v2(
 p_row jsonb,p_source_version bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO 'public', 'pg_temp' AS $$
DECLARE r public.pms_reservations%ROWTYPE; old public.pms_reservations%ROWTYPE;
BEGIN
 r:=jsonb_populate_record(NULL::public.pms_reservations,p_row);
 IF p_source_version IS NULL OR p_source_version<=0 OR r.account_id IS NULL
 OR r.pms_integration_id IS NULL OR r.pms_property_id IS NULL OR r.external_reservation_id IS NULL
 OR coalesce(r.metadata->>'source_type','') NOT IN ('pms_reservations','reservations')
 OR ((r.metadata->>'source_type'='reservations') IS DISTINCT FROM (r.external_reservation_id LIKE 'rz-parent:%'))
 THEN RAISE EXCEPTION 'Invalid canonical projection'; END IF;
 PERFORM 1 FROM public.pms_integrations WHERE id=r.pms_integration_id AND account_id=r.account_id
 AND status='connected' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Integration mismatch'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.pms_properties WHERE id=r.pms_property_id AND account_id=r.account_id
 AND pms_integration_id=r.pms_integration_id AND status='active') THEN RAISE EXCEPTION 'Property mismatch'; END IF;
 IF r.contact_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.contacts WHERE id=r.contact_id AND account_id=r.account_id)
 THEN RAISE EXCEPTION 'Contact mismatch'; END IF;
 SELECT * INTO old FROM public.pms_reservations WHERE pms_integration_id=r.pms_integration_id
 AND external_reservation_id=r.external_reservation_id FOR UPDATE;
 IF FOUND THEN
 IF old.canonical_reservation_id IS NOT NULL THEN RAISE EXCEPTION 'Historical alias is immutable'; END IF;
 IF old.account_id<>r.account_id OR old.pms_property_id<>r.pms_property_id THEN RAISE EXCEPTION 'Reservation scope mismatch'; END IF;
 IF old.canonical_source_version IS NOT NULL AND old.canonical_source_version>=p_source_version
 THEN RETURN jsonb_build_object('id',old.id,'skippedStale',true); END IF;
 UPDATE public.pms_reservations SET contact_id=CASE WHEN r.metadata->>'guest_resolution'='unresolved' THEN old.contact_id ELSE r.contact_id END,
 external_guest_id=r.external_guest_id,external_listing_id=r.external_listing_id,reservation_code=r.reservation_code,
 status=r.status,provider_status=r.provider_status,check_in=r.check_in,check_out=r.check_out,
 adults=r.adults,children=r.children,infants=r.infants,pets=r.pets,occupancy_total=r.occupancy_total,
 channel_code=r.channel_code,channel_name=r.channel_name,total_amount=r.total_amount,paid_amount=r.paid_amount,
 balance_due=r.balance_due,currency=r.currency,payment_status=r.payment_status,
 external_created_at=r.external_created_at,external_updated_at=r.external_updated_at,last_synced_at=r.last_synced_at,
 metadata=(old.metadata-'canonical_identity_pending')||r.metadata,canonical_source_version=p_source_version,
 updated_at=greatest(clock_timestamp(),old.updated_at+interval '1 microsecond') WHERE id=old.id;
 RETURN jsonb_build_object('id',old.id,'skippedStale',false);
 END IF;
 INSERT INTO public.pms_reservations(account_id,pms_integration_id,pms_property_id,contact_id,external_reservation_id,
 external_guest_id,external_listing_id,reservation_code,status,provider_status,check_in,check_out,adults,children,infants,pets,occupancy_total,
 channel_code,channel_name,total_amount,paid_amount,balance_due,currency,payment_status,external_created_at,external_updated_at,last_synced_at,metadata,canonical_source_version)
 VALUES(r.account_id,r.pms_integration_id,r.pms_property_id,r.contact_id,r.external_reservation_id,
 r.external_guest_id,r.external_listing_id,r.reservation_code,r.status,r.provider_status,r.check_in,r.check_out,r.adults,r.children,r.infants,r.pets,r.occupancy_total,
 r.channel_code,r.channel_name,r.total_amount,r.paid_amount,r.balance_due,r.currency,r.payment_status,r.external_created_at,r.external_updated_at,r.last_synced_at,r.metadata,p_source_version)
 RETURNING id INTO r.id;
 RETURN jsonb_build_object('id',r.id,'skippedStale',false);
END;
$$;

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
        AND cardinality(p_retired_guest_ids)>0 THEN
        PERFORM public.crm_register_pms_guest_aliases(v_row.account_id,v_row.pms_integration_id,
          v_row.pms_property_id,v_row.external_guest_id,p_retired_guest_ids);
      END IF;
      RETURN jsonb_build_object('id',v_old.id,'contactId',v_old.contact_id,
        'skippedStale',true,'contactCreated',false,'externalGuestMapped',false);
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
      IF v_row.metadata->>'source_type'='reservations'
        AND (v_phone_contact IS NOT NULL OR coalesce(v_email_count,0)>0) THEN
        -- A matching address is not a verified commercial guest identity.
        -- Keep historical contact associations and block recipient eligibility.
        v_saved:=public.crm_save_canonical_projection_v2(
          jsonb_set(p_row,'{metadata,guest_resolution}','"unresolved"') ||
          jsonb_build_object('contact_id',v_old.contact_id),p_source_version);
        RETURN v_saved||jsonb_build_object('contactId',v_old.contact_id,
          'contactCreated',false,'externalGuestMapped',false);
      END IF;
      IF v_phone_contact IS NOT NULL AND v_email_contact IS NOT NULL
        AND v_phone_contact<>v_email_contact THEN
        RAISE EXCEPTION 'Phone/email contact ownership differs; review required';
      END IF;
      v_contact:=coalesce(v_phone_contact,v_email_contact);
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
          IF v_row.metadata->>'source_type'='reservations' THEN
            v_saved:=public.crm_save_canonical_projection_v2(
              jsonb_set(p_row,'{metadata,guest_resolution}','"unresolved"') ||
              jsonb_build_object('contact_id',v_old.contact_id),p_source_version);
            RETURN v_saved||jsonb_build_object('contactId',v_old.contact_id,
              'contactCreated',false,'externalGuestMapped',false);
          END IF;
          SELECT c.id INTO STRICT v_contact FROM public.contacts c
            WHERE c.account_id=v_row.account_id AND c.phone_normalized=substring(p_phone from 2);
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

CREATE OR REPLACE FUNCTION public.crm_complete_canonical_event_v2(
 p_account_id uuid,p_reservation_id uuid,p_event_id uuid,p_attempt integer,
 p_source_version bigint,p_jobs jsonb,p_cancel_timing boolean,p_plan_updated_at timestamptz,p_plan_automations jsonb,p_plan_timezone text
) RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path TO 'public', 'pg_temp' AS $$
DECLARE r public.pms_reservations%ROWTYPE; e public.pms_webhook_events%ROWTYPE; j public.automation_trigger_jobs%ROWTYPE; item jsonb;
BEGIN
 IF p_source_version IS NULL OR p_source_version<=0 OR jsonb_typeof(p_jobs) IS DISTINCT FROM 'array' OR p_cancel_timing IS NULL THEN RAISE EXCEPTION 'Invalid event completion'; END IF;
 SELECT * INTO r FROM public.pms_reservations WHERE id=p_reservation_id AND account_id=p_account_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Reservation scope mismatch'; END IF;
 SELECT * INTO e FROM public.pms_webhook_events WHERE id=p_event_id AND account_id=p_account_id
 AND pms_integration_id=r.pms_integration_id AND pms_property_id=r.pms_property_id FOR UPDATE;
 IF NOT FOUND OR e.status<>'processing' OR e.attempt_count<>p_attempt THEN RAISE EXCEPTION 'Event lease mismatch'; END IF;
 IF r.canonical_source_version IS DISTINCT FROM p_source_version OR r.updated_at IS DISTINCT FROM p_plan_updated_at THEN RETURN 'version_changed'; END IF;
 -- Serialize configuration edits while validating the plan generated by the existing scheduler.
 PERFORM 1 FROM public.pms_properties WHERE id=r.pms_property_id AND account_id=p_account_id
 AND pms_integration_id=r.pms_integration_id AND status='active' AND timezone IS NOT DISTINCT FROM p_plan_timezone FOR SHARE;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.pms_integrations WHERE id=r.pms_integration_id AND account_id=p_account_id AND status='connected') THEN RETURN 'version_changed'; END IF;
 PERFORM id FROM public.automations WHERE account_id=p_account_id ORDER BY id FOR SHARE;
 IF jsonb_typeof(p_plan_automations) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Invalid automation plan'; END IF;
 IF EXISTS(SELECT 1 FROM public.automations a FULL JOIN
   jsonb_to_recordset(p_plan_automations) AS expected(id uuid,updated_at timestamptz)
   ON expected.id=a.id AND a.account_id=p_account_id
   AND a.is_active AND a.trigger_type IN ('reservation_confirmed','reservation_updated','reservation_cancelled','before_checkin','checkin_day','after_checkout')
   WHERE ((a.account_id=p_account_id AND a.is_active AND a.trigger_type IN ('reservation_confirmed','reservation_updated','reservation_cancelled','before_checkin','checkin_day','after_checkout')) OR expected.id IS NOT NULL)
   AND (expected.id IS NULL OR a.id IS NULL OR a.updated_at IS DISTINCT FROM expected.updated_at)) THEN RETURN 'version_changed'; END IF;
 IF r.metadata->>'guest_resolution' IS DISTINCT FROM 'resolved' THEN RETURN 'guest_unresolved'; END IF;
 IF e.payload#>>'{data,source_version}' IS DISTINCT FROM p_source_version::text
 OR (CASE r.metadata->>'source_type'
   WHEN 'reservations' THEN
     (e.payload#>>'{source,type}' IS DISTINCT FROM 'rz_booking'
      OR e.payload#>>'{data,identity_kind}' IS DISTINCT FROM 'reservation'
      OR ('rz-parent:'||e.external_resource_id) IS DISTINCT FROM r.external_reservation_id)
   WHEN 'pms_reservations' THEN
     (NOT coalesce((e.payload#>>'{source,type}')='pms_reservations'
       OR ((e.payload#>>'{source,type}')='pms_booking' AND (e.payload#>>'{data,identity_kind}')='reservation'),false)
      OR e.external_resource_id IS DISTINCT FROM r.external_reservation_id)
   ELSE true END) THEN RETURN 'superseded'; END IF;
 IF (e.event_type='reservation.cancelled') IS DISTINCT FROM (r.status='cancelled') THEN RETURN 'superseded'; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(p_jobs) LOOP
 j:=jsonb_populate_record(NULL::public.automation_trigger_jobs,item);
 IF j.account_id IS DISTINCT FROM p_account_id OR j.pms_reservation_id IS DISTINCT FROM r.id
 OR NOT EXISTS(SELECT 1 FROM public.automations a WHERE a.id=j.automation_id AND a.account_id=p_account_id AND a.is_active AND a.trigger_type=j.trigger_type)
 THEN RAISE EXCEPTION 'Invalid job scope'; END IF;
 IF j.trigger_type IN ('reservation_confirmed','reservation_updated','reservation_cancelled') THEN
 IF j.pms_webhook_event_id IS DISTINCT FROM e.id OR j.trigger_type IS DISTINCT FROM replace(e.event_type,'.','_') THEN RAISE EXCEPTION 'Invalid event job'; END IF;
 IF j.trigger_type='reservation_confirmed' AND EXISTS(SELECT 1 FROM public.automation_trigger_jobs q WHERE q.account_id=p_account_id AND (q.pms_reservation_id=r.id OR q.pms_reservation_id IN (SELECT id FROM public.pms_reservations WHERE canonical_reservation_id=r.id)) AND q.automation_id=j.automation_id AND q.trigger_type=j.trigger_type) THEN CONTINUE; END IF;
 INSERT INTO public.automation_trigger_jobs(account_id,automation_id,pms_reservation_id,pms_webhook_event_id,trigger_type,occurrence_key,run_at,source_updated_at)
 VALUES(j.account_id,j.automation_id,j.pms_reservation_id,e.id,j.trigger_type,j.occurrence_key,j.run_at,r.updated_at)
 ON CONFLICT(occurrence_key) DO NOTHING;
 ELSIF j.trigger_type IN ('before_checkin','checkin_day','after_checkout') AND j.pms_webhook_event_id IS NULL AND NOT p_cancel_timing THEN
 PERFORM public.upsert_pms_automation_schedule_jobs(jsonb_build_array(item||jsonb_build_object('source_updated_at',r.updated_at)));
 ELSE RAISE EXCEPTION 'Invalid scheduled job'; END IF;
 END LOOP;
 IF p_cancel_timing THEN
 UPDATE public.automation_trigger_jobs SET status='cancelled',retryable=false,next_attempt_at=NULL,processing_started_at=NULL,completed_at=now(),last_error='Reservation cancelled.',source_updated_at=r.updated_at
 WHERE account_id=p_account_id AND pms_reservation_id=r.id AND trigger_type IN ('before_checkin','checkin_day','after_checkout') AND status IN ('scheduled','failed');
 END IF;
 UPDATE public.pms_webhook_events SET status='processed',processing_started_at=NULL,processed_at=now(),retryable=false,next_attempt_at=NULL,error_message=NULL WHERE id=e.id;
 RETURN 'processed';
END;
$$;

CREATE OR REPLACE FUNCTION public.begin_pms_automation_execution(p_job_id uuid, p_attempt_count integer, p_contact_id uuid, p_expected_reservation_updated_at timestamp with time zone)
 RETURNS TABLE(automation_log_id uuid, disposition text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  claimed_job public.automation_trigger_jobs%ROWTYPE;
  job_automation public.automations%ROWTYPE;
  job_reservation public.pms_reservations%ROWTYPE;
  existing_log public.automation_logs%ROWTYPE;
  execution_log_id UUID;
BEGIN
  IF p_job_id IS NULL
     OR p_attempt_count IS NULL
     OR p_attempt_count < 1
     OR p_expected_reservation_updated_at IS NULL THEN
    RAISE EXCEPTION 'A claimed PMS automation job, attempt, and validated reservation version are required.';
  END IF;

  SELECT * INTO claimed_job
  FROM public.automation_trigger_jobs AS job
  WHERE job.id = p_job_id
  FOR UPDATE;

  IF NOT FOUND
     OR claimed_job.status <> 'processing'
     OR claimed_job.attempt_count <> p_attempt_count THEN
    RAISE EXCEPTION 'PMS automation job claim is no longer current.';
  END IF;

  SELECT * INTO job_automation
  FROM public.automations AS automation
  WHERE automation.id = claimed_job.automation_id
    AND automation.account_id = claimed_job.account_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PMS automation job automation relationship is invalid.';
  END IF;

  IF NOT job_automation.is_active
     OR job_automation.trigger_type <> claimed_job.trigger_type THEN
    RETURN QUERY SELECT NULL::UUID, 'ineligible'::TEXT;
    RETURN;
  END IF;

  IF p_contact_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.contacts AS contact
    WHERE contact.id = p_contact_id
      AND contact.account_id = claimed_job.account_id
  ) THEN
    RAISE EXCEPTION 'PMS automation job contact relationship is invalid.';
  END IF;

  -- Preserve replay behavior before evaluating the current reservation:
  -- completed/running identities must never be reopened or suppressed by a
  -- later reservation edit.
  SELECT * INTO existing_log
  FROM public.automation_logs AS log
  WHERE log.trigger_job_id = claimed_job.id
    AND log.trigger_job_execution_state = 'completed'
  LIMIT 1;
  IF FOUND THEN
    RETURN QUERY SELECT existing_log.id, 'already_completed'::TEXT;
    RETURN;
  END IF;

  SELECT * INTO existing_log
  FROM public.automation_logs AS log
  WHERE log.trigger_job_id = claimed_job.id
    AND log.trigger_job_attempt_count = p_attempt_count;
  IF FOUND THEN
    RETURN QUERY SELECT existing_log.id, 'already_running'::TEXT;
    RETURN;
  END IF;

  IF public.automation_retry_block_reason(claimed_job.id, claimed_job.account_id) IS NOT NULL THEN
    RETURN QUERY SELECT NULL::UUID, 'unsafe_to_retry'::TEXT;
    RETURN;
  END IF;

  -- Lock only this job's canonical reservation until the RPC transaction
  -- commits. A concurrent PMS sync must therefore finish before this read or
  -- wait until after execution permission/identity has been acquired.
  SELECT * INTO job_reservation
  FROM public.pms_reservations AS reservation
  WHERE reservation.id = claimed_job.pms_reservation_id
    AND reservation.account_id = claimed_job.account_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PMS automation job reservation relationship is invalid.';
  END IF;

  IF job_reservation.canonical_reservation_id IS NOT NULL OR job_reservation.metadata->>'canonical_identity_pending'='true'
     OR (job_reservation.metadata->>'source_type' IN ('pms_reservations','reservations')
         AND job_reservation.metadata->>'guest_resolution' IS DISTINCT FROM 'resolved')
     OR EXISTS(SELECT 1 FROM public.pms_contact_external_identities a
       WHERE a.account_id=job_reservation.account_id AND a.pms_integration_id=job_reservation.pms_integration_id
       AND a.external_guest_id=job_reservation.external_guest_id AND a.canonical_external_guest_id IS NOT NULL)
     OR job_reservation.contact_id IS DISTINCT FROM p_contact_id
     OR NOT EXISTS(SELECT 1 FROM public.pms_integrations i WHERE i.id=job_reservation.pms_integration_id AND i.account_id=claimed_job.account_id AND i.status='connected')
     OR NOT EXISTS(SELECT 1 FROM public.pms_properties p WHERE p.id=job_reservation.pms_property_id AND p.account_id=claimed_job.account_id AND p.status='active')
  THEN
    RETURN QUERY SELECT NULL::UUID, 'ineligible'::TEXT;
    RETURN;
  END IF;

  IF claimed_job.pms_webhook_event_id IS NOT NULL AND job_reservation.metadata->>'source_type' IN ('pms_reservations','reservations')
     AND NOT EXISTS(SELECT 1 FROM public.pms_webhook_events e WHERE e.id=claimed_job.pms_webhook_event_id
       AND e.account_id=claimed_job.account_id AND e.pms_integration_id=job_reservation.pms_integration_id
       AND e.pms_property_id=job_reservation.pms_property_id
       AND e.payload#>>'{data,source_version}'=job_reservation.canonical_source_version::text) THEN
    RETURN QUERY SELECT NULL::UUID, 'ineligible'::TEXT;
    RETURN;
  END IF;

  IF job_reservation.updated_at IS DISTINCT FROM p_expected_reservation_updated_at THEN
    RETURN QUERY SELECT NULL::UUID, 'reservation_changed'::TEXT;
    RETURN;
  END IF;

  INSERT INTO public.automation_logs (
    automation_id,
    account_id,
    user_id,
    contact_id,
    trigger_event,
    steps_executed,
    status,
    trigger_job_id,
    trigger_job_attempt_count,
    trigger_job_execution_state
  ) VALUES (
    claimed_job.automation_id,
    claimed_job.account_id,
    job_automation.user_id,
    p_contact_id,
    claimed_job.trigger_type,
    '[]'::jsonb,
    'failed',
    claimed_job.id,
    p_attempt_count,
    'processing'
  )
  RETURNING id INTO execution_log_id;

  RETURN QUERY SELECT execution_log_id, 'started'::TEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_automation_trigger_jobs(p_limit integer, p_stale_before timestamp with time zone, p_now timestamp with time zone)
 RETURNS TABLE(job_id uuid, account_id uuid, automation_id uuid, pms_reservation_id uuid, pms_webhook_event_id uuid, trigger_type text, run_at timestamp with time zone, processing_started_at timestamp with time zone, attempt_count integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 50 THEN
    RAISE EXCEPTION 'Automation trigger job claim limit must be between 1 and 50.';
  END IF;
  IF p_stale_before IS NULL OR p_now IS NULL THEN
    RAISE EXCEPTION 'Automation trigger job claim timestamps are required.';
  END IF;

  UPDATE public.automation_trigger_jobs AS expired
  SET
    status = 'failed',
    processing_started_at = NULL,
    retryable = FALSE,
    next_attempt_at = NULL,
    completed_at = p_now,
    last_error = 'Automation trigger job attempt limit reached.'
  WHERE expired.status = 'processing'
    AND expired.attempt_count >= 5
    AND (
      expired.processing_started_at IS NULL
      OR expired.processing_started_at <= p_stale_before
    );

  RETURN QUERY
  WITH candidates AS (
    SELECT candidate.id
    FROM public.automation_trigger_jobs AS candidate
    WHERE EXISTS (SELECT 1 FROM public.pms_reservations r WHERE r.id=candidate.pms_reservation_id
      AND r.account_id=candidate.account_id AND r.canonical_reservation_id IS NULL
      AND r.metadata->>'canonical_identity_pending' IS DISTINCT FROM 'true'
      AND (coalesce(r.metadata->>'source_type','') NOT IN ('pms_reservations','reservations') OR r.metadata->>'guest_resolution'='resolved'))
      AND candidate.run_at <= p_now
      AND (
        candidate.status = 'scheduled'
        OR (
          candidate.status = 'failed'
          AND candidate.retryable = TRUE
          AND candidate.attempt_count < 5
          AND (candidate.next_attempt_at IS NULL OR candidate.next_attempt_at <= p_now)
        )
        OR (
          candidate.status = 'processing'
          AND candidate.attempt_count < 5
          AND (
            candidate.processing_started_at IS NULL
            OR candidate.processing_started_at <= p_stale_before
          )
        )
      )
    ORDER BY candidate.run_at ASC, candidate.created_at ASC
    FOR UPDATE SKIP LOCKED
    LIMIT p_limit
  )
  UPDATE public.automation_trigger_jobs AS job
  SET
    status = 'processing',
    processing_started_at = p_now,
    attempt_count = job.attempt_count + 1,
    retryable = FALSE,
    next_attempt_at = NULL,
    last_error = NULL,
    completed_at = NULL
  FROM candidates
  WHERE job.id = candidates.id
  RETURNING
    job.id,
    job.account_id,
    job.automation_id,
    job.pms_reservation_id,
    job.pms_webhook_event_id,
    job.trigger_type,
    job.run_at,
    job.processing_started_at,
    job.attempt_count;
END;
$function$;
REVOKE ALL ON FUNCTION public.crm_reconcile_commercial_reservation_v2(uuid,uuid,uuid,text,text[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_reconcile_commercial_reservation_v2(uuid,uuid,uuid,text,text[]) TO service_role;
COMMIT;
