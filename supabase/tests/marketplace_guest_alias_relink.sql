-- Isolated CI database only. Synthetic records; never run against production.
BEGIN;
DO $test$
DECLARE
  u uuid:=gen_random_uuid(); a uuid; i uuid:=gen_random_uuid(); p uuid:=gen_random_uuid();
  marketplace_guest text:=gen_random_uuid()::text; pms_guest text:=gen_random_uuid()::text;
  parent text:='rz-parent:'||gen_random_uuid()::text; sibling text:='rz-parent:'||gen_random_uuid()::text;
  child text:=gen_random_uuid()::text;
  contact uuid:=gen_random_uuid(); other_contact uuid:=gen_random_uuid();
  row_data jsonb; result jsonb; reservation_id uuid;
BEGIN
  INSERT INTO auth.users(id,email,raw_user_meta_data)
  VALUES(u,'alias-relink-'||u||'@example.org','{"full_name":"Synthetic alias account"}');
  SELECT id INTO STRICT a FROM public.accounts WHERE owner_user_id=u;
  INSERT INTO public.pms_integrations(id,account_id,provider,external_account_id,status)
  VALUES(i,a,'rukiye_zara','synthetic-'||i,'connected');
  INSERT INTO public.pms_properties(id,account_id,pms_integration_id,external_property_id,status)
  VALUES(p,a,i,'synthetic-property','active');
  INSERT INTO public.contacts(id,account_id,user_id,phone,name,email)
  VALUES(contact,a,u,'+919654978861','Mapped Guest',NULL),
        (other_contact,a,u,'+919654978862','Other Guest',NULL);
  INSERT INTO public.pms_contact_external_identities(account_id,pms_integration_id,contact_id,external_guest_id)
  VALUES(a,i,contact,marketplace_guest);

  row_data:=jsonb_build_object('account_id',a,'pms_integration_id',i,'pms_property_id',p,
    'external_reservation_id',parent,'external_guest_id',pms_guest,'status','confirmed',
    'provider_status','confirmed','metadata',jsonb_build_object('source_type','reservations','guest_resolution','resolved'));
  result:=public.crm_sync_canonical_projection_v3(row_data,2,ARRAY[child],ARRAY[]::text[],
    'Mapped Guest',NULL,'+919654978861');
  reservation_id:=(result->>'id')::uuid;
  IF result->>'externalGuestMapped'<>'false'
    OR (SELECT contact_id FROM public.pms_reservations WHERE id=reservation_id) IS NOT NULL
    OR (SELECT metadata->>'guest_resolution' FROM public.pms_reservations WHERE id=reservation_id)<>'unresolved'
  THEN RAISE EXCEPTION 'Phone match incorrectly linked the canonical guest'; END IF;

  INSERT INTO public.pms_reservations(
    account_id,pms_integration_id,pms_property_id,external_reservation_id,external_guest_id,
    contact_id,status,provider_status,metadata,canonical_source_version)
  VALUES(a,i,p,sibling,pms_guest,NULL,'confirmed','confirmed',
    '{"source_type":"reservations","guest_resolution":"unresolved"}',2);

  result:=public.crm_sync_canonical_projection_v3(row_data,2,ARRAY[child],ARRAY[marketplace_guest],
    'Mapped Guest',NULL,'+919654978861');
  IF result->>'skippedStale'<>'true' OR result->>'contactId' IS DISTINCT FROM contact::text
    OR result->>'externalGuestMapped'<>'true'
  THEN RAISE EXCEPTION 'Equal-version alias relink failed'; END IF;
  IF (SELECT contact_id FROM public.pms_reservations WHERE id=reservation_id) IS DISTINCT FROM contact
    OR (SELECT metadata->>'guest_resolution' FROM public.pms_reservations WHERE id=reservation_id)<>'resolved'
    OR (SELECT contact_id FROM public.pms_reservations WHERE external_reservation_id=sibling) IS DISTINCT FROM contact
    OR (SELECT canonical_external_guest_id FROM public.pms_contact_external_identities
        WHERE pms_integration_id=i AND external_guest_id=marketplace_guest) IS DISTINCT FROM pms_guest
    OR (SELECT contact_id FROM public.pms_contact_external_identities
        WHERE pms_integration_id=i AND external_guest_id=pms_guest) IS DISTINCT FROM contact
  THEN RAISE EXCEPTION 'Marketplace alias did not reuse the mapped contact'; END IF;
  IF EXISTS(SELECT 1 FROM public.automation_trigger_jobs WHERE account_id=a)
  THEN RAISE EXCEPTION 'Alias relink created an automation job'; END IF;

  UPDATE public.pms_reservations SET contact_id=other_contact WHERE external_reservation_id=sibling;
  result:=public.crm_sync_canonical_projection_v3(row_data,2,ARRAY[child],ARRAY[marketplace_guest],
    'Mapped Guest',NULL,'+919654978861');
  IF (SELECT contact_id FROM public.pms_reservations WHERE external_reservation_id=sibling) IS DISTINCT FROM other_contact
  THEN RAISE EXCEPTION 'Alias relink overwrote a different contact'; END IF;
END;
$test$;
ROLLBACK;
