-- Isolated CI database only. Synthetic records; never run against production.
BEGIN;
DO $test$
DECLARE
  u uuid:=gen_random_uuid(); a uuid; i uuid:=gen_random_uuid(); p uuid:=gen_random_uuid();
  old_guest text:=gen_random_uuid()::text; new_guest text:=gen_random_uuid()::text;
  second_guest text:=gen_random_uuid()::text; child text:=gen_random_uuid()::text;
  parent text:=gen_random_uuid()::text; parent2 text:=gen_random_uuid()::text;
  old_contact uuid:=gen_random_uuid(); blank_contact uuid:=gen_random_uuid();
  row_data jsonb; result jsonb; n integer; before_count integer; caught boolean;
  source_at timestamptz; target_at timestamptz;
BEGIN
  INSERT INTO auth.users(id,email,raw_user_meta_data)
  VALUES(u,'phase22-'||u||'@example.org','{"full_name":"Synthetic CI account"}');
  SELECT id INTO STRICT a FROM public.accounts WHERE owner_user_id=u;
  INSERT INTO public.pms_integrations(id,account_id,provider,external_account_id,status)
  VALUES(i,a,'rukiye_zara','synthetic-'||i,'connected');
  INSERT INTO public.pms_properties(id,account_id,pms_integration_id,external_property_id,status)
  VALUES(p,a,i,'synthetic-property','active');
  INSERT INTO public.contacts(id,account_id,user_id,phone,name,email)
  VALUES(old_contact,a,u,'+12025550123','Synthetic Guest',NULL),
        (blank_contact,a,u,'','Synthetic Guest',NULL);
  INSERT INTO public.pms_contact_external_identities(account_id,pms_integration_id,contact_id,external_guest_id)
  VALUES(a,i,old_contact,old_guest);
  INSERT INTO public.pms_reservations(account_id,pms_integration_id,pms_property_id,external_reservation_id,external_guest_id,contact_id,status,provider_status,metadata)
  VALUES(a,i,p,child,old_guest,old_contact,'confirmed','new','{"source_type":"pms_bookings"}');

  row_data:=jsonb_build_object('account_id',a,'pms_integration_id',i,'pms_property_id',p,
    'external_reservation_id',parent,'external_guest_id',new_guest,'status','confirmed',
    'provider_status','confirmed','metadata',jsonb_build_object('source_type','pms_reservations','guest_resolution','resolved'));
  result:=public.crm_sync_canonical_projection_v3(row_data,9007199254740994,ARRAY[child],ARRAY[old_guest],
    'Synthetic Guest',NULL,'+12025550123');
  IF result->>'contactId' IS DISTINCT FROM old_contact::text OR result->>'contactCreated'<>'false'
    OR result->>'skippedStale'<>'false' THEN RAISE EXCEPTION 'Canonical alias reuse failed'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.pms_guest_identity_aliases WHERE pms_integration_id=i
    AND retired_guest_id=old_guest AND canonical_guest_id=new_guest) THEN RAISE EXCEPTION 'Alias not registered'; END IF;

  SELECT count(*) INTO before_count FROM public.contacts WHERE account_id=a;
  result:=public.crm_sync_canonical_projection_v3(row_data||jsonb_build_object('external_guest_id',gen_random_uuid()::text),
    9007199254740993,ARRAY[child],ARRAY[]::text[],'Stale',NULL,'+12025550124');
  IF result->>'skippedStale'<>'true' OR (SELECT count(*) FROM public.contacts WHERE account_id=a)<>before_count
    OR EXISTS(SELECT 1 FROM public.contacts WHERE account_id=a AND phone_normalized='12025550124')
  THEN RAISE EXCEPTION 'Stale snapshot caused side effects'; END IF;

  caught:=false;
  BEGIN
    INSERT INTO public.pms_reservations(account_id,pms_integration_id,pms_property_id,external_reservation_id,external_guest_id,contact_id,status,provider_status,metadata)
    VALUES(a,i,p,gen_random_uuid()::text,old_guest,old_contact,'confirmed','new','{"source_type":"pms_bookings"}');
  EXCEPTION WHEN raise_exception THEN caught:=true;
  END;
  IF NOT caught THEN RAISE EXCEPTION 'Retired guest replay accepted'; END IF;

  INSERT INTO public.pms_contact_external_identities(account_id,pms_integration_id,contact_id,external_guest_id)
  VALUES(a,i,old_contact,second_guest);
  INSERT INTO public.pms_reservations(account_id,pms_integration_id,pms_property_id,external_reservation_id,external_guest_id,contact_id,status,provider_status,metadata)
  VALUES(a,i,p,parent2,second_guest,old_contact,'confirmed','new','{"source_type":"pms_bookings"}');
  IF public.sync_mapped_pms_guest_contact_v2(a,i,p,new_guest,'2026-12-06 12:00:00+00','Latest',NULL,'+12025550123',true)<>'updated'
  THEN RAISE EXCEPTION 'Versioned guest update failed'; END IF;
  PERFORM public.sync_mapped_pms_guest_contact_v2(a,i,p,second_guest,'2026-12-06 11:59:00+00','Older',NULL,'+12025550124',true);
  IF (SELECT name FROM public.contacts WHERE id=old_contact)<>'Latest'
     OR (SELECT phone FROM public.contacts WHERE id=old_contact)<>'+12025550123'
  THEN RAISE EXCEPTION 'Older shared-contact event overwrote latest data'; END IF;

  UPDATE public.contacts SET name='Latest' WHERE id=blank_contact;
  SELECT updated_at INTO source_at FROM public.contacts WHERE id=blank_contact;
  SELECT updated_at INTO target_at FROM public.contacts WHERE id=old_contact;
  PERFORM public.crm_retire_reviewed_contact(a,blank_contact,old_contact,source_at,target_at,'Synthetic reviewed duplicate');
  IF NOT EXISTS(SELECT 1 FROM public.contacts WHERE id=blank_contact)
    OR NOT EXISTS(SELECT 1 FROM public.pms_retired_contacts WHERE retired_contact_id=blank_contact AND canonical_contact_id=old_contact)
  THEN RAISE EXCEPTION 'Retirement history not preserved'; END IF;
  caught:=false;
  BEGIN
    INSERT INTO public.pms_contact_external_identities(account_id,pms_integration_id,contact_id,external_guest_id)
    VALUES(a,i,blank_contact,gen_random_uuid()::text);
  EXCEPTION WHEN raise_exception THEN caught:=true;
  END;
  IF NOT caught THEN RAISE EXCEPTION 'Retired contact relink accepted'; END IF;
  IF EXISTS(SELECT 1 FROM public.automation_trigger_jobs WHERE account_id=a)
  THEN RAISE EXCEPTION 'Identity repair created an automation job'; END IF;
  IF has_function_privilege('authenticated','public.crm_sync_canonical_projection_v3(jsonb,bigint,text[],text[],text,text,text)','EXECUTE')
    OR has_table_privilege('anon','public.pms_guest_identity_aliases','SELECT') THEN RAISE EXCEPTION 'Service boundary failed'; END IF;
END;
$test$;
ROLLBACK;
