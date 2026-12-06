-- 99: PMS guest identity and canonical reservation synchronization safeguards.
-- No new tables. PMS remains authoritative; reuse the existing CRM identity mapping.
-- Install after migration 98 and before deploying the companion application changes.
-- Preserve contacts, reservation history and automation logs. No historical DML or sends.
BEGIN;

-- 1. Verified retired guest mappings and source event ordering.
SET LOCAL lock_timeout='5s';

-- PMS remains authoritative. Store only verified retired IDs on the existing
-- contact mapping; no separate identity registry or guest directory in CRM.
ALTER TABLE public.pms_contact_external_identities
 ADD COLUMN canonical_external_guest_id text,
 ADD CONSTRAINT pms_identity_canonical_not_self CHECK (
   canonical_external_guest_id IS NULL OR
   (length(btrim(canonical_external_guest_id))>0 AND canonical_external_guest_id<>external_guest_id)
 );

CREATE OR REPLACE FUNCTION public.crm_register_pms_guest_aliases(
  p_account_id uuid,p_integration_id uuid,p_property_id uuid,
  p_canonical_guest_id text,p_retired_guest_ids text[]
) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
AS $function$
DECLARE v_ids text[]; v_contact uuid; v_count integer;
BEGIN
 IF p_canonical_guest_id IS NULL OR p_canonical_guest_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
 OR p_retired_guest_ids IS NULL OR cardinality(p_retired_guest_ids) NOT BETWEEN 1 AND 1000
 OR array_position(p_retired_guest_ids,NULL) IS NOT NULL
 OR p_canonical_guest_id=ANY(p_retired_guest_ids)
 OR EXISTS(SELECT 1 FROM unnest(p_retired_guest_ids) a(id) WHERE id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
 OR (SELECT count(DISTINCT id) FROM unnest(p_retired_guest_ids) a(id))<>cardinality(p_retired_guest_ids)
 THEN RAISE EXCEPTION 'Invalid verified guest aliases'; END IF;

 PERFORM 1 FROM public.pms_integrations i WHERE i.id=p_integration_id AND i.account_id=p_account_id
 AND i.status='connected' FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.pms_properties p
   WHERE p.id=p_property_id AND p.account_id=p_account_id
   AND p.pms_integration_id=p_integration_id AND p.status='active')
 THEN RAISE EXCEPTION 'Guest alias scope mismatch'; END IF;
 IF EXISTS(SELECT 1 FROM public.pms_contact_external_identities a
   WHERE a.pms_integration_id=p_integration_id AND a.external_guest_id=p_canonical_guest_id AND a.canonical_external_guest_id IS NOT NULL)
 THEN RAISE EXCEPTION 'Canonical guest is already retired'; END IF;
 IF EXISTS(SELECT 1 FROM public.pms_contact_external_identities a
   WHERE a.pms_integration_id=p_integration_id AND a.external_guest_id=ANY(p_retired_guest_ids)
   AND a.canonical_external_guest_id<>p_canonical_guest_id AND NOT a.canonical_external_guest_id=ANY(p_retired_guest_ids))
 THEN RAISE EXCEPTION 'Guest alias conflicts with previously verified canonical identity'; END IF;

 v_ids:=array_append(p_retired_guest_ids,p_canonical_guest_id);
 PERFORM i.id FROM public.pms_contact_external_identities i
 WHERE i.account_id=p_account_id AND i.pms_integration_id=p_integration_id
 AND i.external_guest_id=ANY(v_ids) ORDER BY i.id FOR UPDATE;
 SELECT count(DISTINCT i.contact_id),(array_agg(DISTINCT i.contact_id))[1]
 INTO v_count,v_contact FROM public.pms_contact_external_identities i
 WHERE i.account_id=p_account_id AND i.pms_integration_id=p_integration_id
 AND i.external_guest_id=ANY(v_ids);
 IF v_count>1 OR EXISTS(SELECT 1 FROM public.pms_contact_external_identities i
   WHERE i.pms_integration_id=p_integration_id AND i.external_guest_id=ANY(v_ids)
   AND i.phone_conflict_contact_id IS NOT NULL)
 THEN RAISE EXCEPTION 'Guest aliases require reviewed contact reconciliation'; END IF;
 IF v_contact IS NOT NULL THEN
   INSERT INTO public.pms_contact_external_identities(account_id,pms_integration_id,contact_id,external_guest_id)
   VALUES(p_account_id,p_integration_id,v_contact,p_canonical_guest_id)
   ON CONFLICT(pms_integration_id,external_guest_id) DO NOTHING;
   IF NOT EXISTS(SELECT 1 FROM public.pms_contact_external_identities i
     WHERE i.account_id=p_account_id AND i.pms_integration_id=p_integration_id
       AND i.external_guest_id=p_canonical_guest_id AND i.contact_id=v_contact)
   THEN RAISE EXCEPTION 'Canonical mapping changed'; END IF;
 END IF;

 -- If neither ID has a contact yet, there is nothing to map. The atomic
 -- projection calls this again after creating/selecting the canonical contact.
 IF v_contact IS NULL THEN RETURN; END IF;
 INSERT INTO public.pms_contact_external_identities(account_id,pms_integration_id,contact_id,external_guest_id,canonical_external_guest_id)
 SELECT p_account_id,p_integration_id,v_contact,id,p_canonical_guest_id FROM unnest(p_retired_guest_ids) a(id)
 ON CONFLICT(pms_integration_id,external_guest_id) DO UPDATE
 SET canonical_external_guest_id=excluded.canonical_external_guest_id
 WHERE public.pms_contact_external_identities.account_id=excluded.account_id
   AND public.pms_contact_external_identities.contact_id=excluded.contact_id
   AND public.pms_contact_external_identities.canonical_external_guest_id IS DISTINCT FROM excluded.canonical_external_guest_id;
 IF (SELECT count(*) FROM public.pms_contact_external_identities i
     WHERE i.account_id=p_account_id AND i.pms_integration_id=p_integration_id
       AND i.external_guest_id=ANY(p_retired_guest_ids) AND i.contact_id=v_contact
       AND i.canonical_external_guest_id=p_canonical_guest_id)<>cardinality(p_retired_guest_ids)
 THEN RAISE EXCEPTION 'Retired guest mapping changed'; END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.crm_register_pms_guest_aliases(uuid,uuid,uuid,text,text[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_register_pms_guest_aliases(uuid,uuid,uuid,text,text[]) TO service_role;

-- Reject new links to known retired IDs. Retain old alias rows and immutable history.
CREATE OR REPLACE FUNCTION public.crm_guard_retired_guest_links()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
AS $function$
BEGIN
 -- Synchronize with registry updates. An explicit replay of the same
 -- retired external_guest_id is still a forbidden write.
 IF NEW.external_guest_id IS NULL THEN RETURN NEW; END IF;
 PERFORM 1 FROM public.pms_integrations i
   WHERE i.id=NEW.pms_integration_id AND i.account_id=NEW.account_id FOR UPDATE;
 IF EXISTS(SELECT 1 FROM public.pms_contact_external_identities a
   WHERE a.pms_integration_id=NEW.pms_integration_id AND a.account_id=NEW.account_id
     AND a.external_guest_id=NEW.external_guest_id AND a.canonical_external_guest_id IS NOT NULL)
 THEN RAISE EXCEPTION 'Cannot create a new link to a retired PMS guest'; END IF;
 RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.crm_guard_retired_guest_links() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_guard_retired_guest_links() TO service_role;
CREATE OR REPLACE FUNCTION public.crm_guard_retired_identity_mapping()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
AS $function$
BEGIN
 IF TG_OP='UPDATE' AND OLD.canonical_external_guest_id IS NOT NULL THEN
   IF NEW.canonical_external_guest_id IS NULL OR NEW.external_guest_id IS DISTINCT FROM OLD.external_guest_id
      OR NEW.pms_integration_id IS DISTINCT FROM OLD.pms_integration_id
      OR NEW.account_id IS DISTINCT FROM OLD.account_id OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
   THEN RAISE EXCEPTION 'Retired guest mapping cannot be reactivated or reassigned'; END IF;
 END IF;
 RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.crm_guard_retired_identity_mapping() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_guard_retired_identity_mapping() TO service_role;
CREATE TRIGGER crm_guard_retired_identity_mapping BEFORE UPDATE ON public.pms_contact_external_identities
 FOR EACH ROW EXECUTE FUNCTION public.crm_guard_retired_identity_mapping();
CREATE TRIGGER crm_guard_retired_guest_reservation
 BEFORE INSERT OR UPDATE OF external_guest_id,pms_integration_id ON public.pms_reservations
 FOR EACH ROW EXECUTE FUNCTION public.crm_guard_retired_guest_links();

DO $guard$
BEGIN
 IF md5(pg_get_functiondef('public.sync_mapped_pms_guest_contact_v2(uuid,uuid,uuid,text,timestamptz,text,text,text,boolean)'::regprocedure)) <> '162e7a3046786278fee167adc736abf2'
 THEN RAISE EXCEPTION 'Unexpected guest sync baseline'; END IF;
END $guard$;
CREATE OR REPLACE FUNCTION public.sync_mapped_pms_guest_contact_v2(p_account_id uuid, p_integration_id uuid, p_property_id uuid, p_external_guest_id text, p_event_at timestamp with time zone, p_name text, p_email text, p_phone text, p_source_version boolean DEFAULT false)
 RETURNS text
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
  -- Identity lock first (existing lock order), then serialize all guest events
  -- affecting this CRM contact. Re-read versions after acquiring the contact lock.
  PERFORM 1 FROM public.contacts c WHERE c.id=v_identity.contact_id AND c.account_id=p_account_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unmapped'; END IF;
  IF EXISTS(SELECT 1 FROM public.pms_contact_external_identities a
    WHERE a.account_id=p_account_id AND a.pms_integration_id=p_integration_id
    AND a.external_guest_id=p_external_guest_id AND a.canonical_external_guest_id IS NOT NULL) THEN RETURN 'unmapped'; END IF;

  -- Source timestamps from this integration are comparable. Legacy local/event
  -- clocks must not override a versioned canonical guest snapshot.
  IF EXISTS(SELECT 1 FROM public.pms_contact_external_identities i
    WHERE i.account_id=p_account_id AND i.pms_integration_id=p_integration_id
      AND i.contact_id=v_identity.contact_id AND i.id<>v_identity.id
      AND i.last_guest_source_at IS NOT NULL
      AND (NOT p_source_version OR i.last_guest_source_at >= p_event_at)
      AND NOT EXISTS(SELECT 1 FROM public.pms_contact_external_identities a
        WHERE a.pms_integration_id=i.pms_integration_id AND a.external_guest_id=i.external_guest_id AND a.canonical_external_guest_id IS NOT NULL))
  THEN RETURN CASE WHEN v_identity.phone_conflict_contact_id IS NULL THEN 'updated' ELSE 'phone_conflict' END; END IF;
  -- Legacy reconciliation used a synthetic local timestamp. Do not treat it
  -- as a source version. All new shared PMS snapshots use provider versions.
  IF p_source_version AND v_identity.last_guest_source_at >= p_event_at THEN
    RETURN CASE WHEN v_identity.phone_conflict_contact_id IS NULL THEN 'updated' ELSE 'phone_conflict' END;
  END IF;
  IF NOT p_source_version AND (v_identity.last_guest_source_at IS NOT NULL OR v_identity.last_guest_event_at > p_event_at) THEN
    RETURN CASE WHEN v_identity.phone_conflict_contact_id IS NULL THEN 'updated' ELSE 'phone_conflict' END;
  END IF;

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
  SET last_guest_event_at=greatest(last_guest_event_at,p_event_at),
      last_guest_source_at=CASE WHEN p_source_version THEN p_event_at ELSE last_guest_source_at END,
      phone_conflict_normalized=CASE WHEN v_conflict THEN regexp_replace(p_phone,'[^0-9]','','g') ELSE NULL END,
      phone_conflict_contact_id=CASE WHEN v_conflict THEN v_owner ELSE NULL END
  WHERE id=v_identity.id;
  RETURN CASE WHEN v_conflict THEN 'phone_conflict' ELSE 'updated' END;
END;
$function$;
REVOKE ALL ON FUNCTION public.sync_mapped_pms_guest_contact_v2(uuid,uuid,uuid,text,timestamptz,text,text,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.sync_mapped_pms_guest_contact_v2(uuid,uuid,uuid,text,timestamptz,text,text,text,boolean) TO service_role;

-- 2. Atomic canonical reservation projection.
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
    OR v_row.metadata->>'source_type' IS DISTINCT FROM 'pms_reservations'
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

  PERFORM public.crm_reconcile_pms_reservation_v2(v_row.account_id,v_row.pms_integration_id,
    v_row.pms_property_id,v_row.external_reservation_id,p_child_ids);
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
REVOKE ALL ON FUNCTION public.crm_sync_canonical_projection_v3(jsonb,bigint,text[],text[],text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.crm_sync_canonical_projection_v3(jsonb,bigint,text[],text[],text,text,text) TO service_role;

-- 3. Automation eligibility guard for retired external guest IDs.
DO $guard$
BEGIN
 IF md5(pg_get_functiondef('public.begin_pms_automation_execution(uuid,integer,uuid,timestamptz)'::regprocedure)) <> '923f9ca4b830d9412b1bbae163a36e03'
 THEN RAISE EXCEPTION 'Unexpected automation gate baseline'; END IF;
END $guard$;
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
     OR (job_reservation.metadata->>'source_type'='pms_reservations'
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

  IF claimed_job.pms_webhook_event_id IS NOT NULL AND job_reservation.metadata->>'source_type'='pms_reservations'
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
-- Preserve original SECURITY DEFINER, explicit search path and service-only ACL.
REVOKE ALL ON FUNCTION public.begin_pms_automation_execution(uuid,integer,uuid,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.begin_pms_automation_execution(uuid,integer,uuid,timestamptz) TO service_role;

COMMIT;
