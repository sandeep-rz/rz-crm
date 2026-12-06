-- REVIEW ONLY: install before deploying the updated CRM provider.
-- No automatic contact merges, deletion, historical replay or automation requeue.
BEGIN;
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
COMMIT;
