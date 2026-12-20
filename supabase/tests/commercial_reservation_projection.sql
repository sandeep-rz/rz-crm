-- Isolated CI database only. Synthetic records and lease checks only.
BEGIN;
DO $$
DECLARE
 a uuid:=gen_random_uuid(); i uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); u uuid:=gen_random_uuid();
 g1 text:=gen_random_uuid()::text; g2 text:=gen_random_uuid()::text; contact uuid:=gen_random_uuid();
 same_uuid text:=gen_random_uuid()::text; old_room text:=gen_random_uuid()::text; auto uuid:=gen_random_uuid();
 rec record; raw_id text; stored_id text; kids text[]; projection jsonb; saved jsonb;
 reservation_id uuid; event_id uuid; schedule jsonb; plan jsonb; outcome text; job record; lease text;
 conflict_guest text:=gen_random_uuid()::text; conflict_parent text:='rz-parent:'||gen_random_uuid()::text;
BEGIN
 INSERT INTO auth.users(id,email,raw_user_meta_data)
 VALUES(u,'commercial-ci-'||u||'@example.org','{"full_name":"Synthetic commercial CRM account"}');
 SELECT id INTO STRICT a FROM accounts WHERE owner_user_id=u;
 INSERT INTO pms_integrations(id,account_id,status,provider,external_account_id) VALUES(i,a,'connected','rukiye_zara','synthetic-'||i);
 INSERT INTO pms_properties(id,account_id,pms_integration_id,status,timezone,external_property_id) VALUES(p,a,i,'active','Asia/Kolkata','synthetic-'||p);
 INSERT INTO contacts(id,account_id,user_id,phone,name) VALUES(contact,a,u,'+911234567890','Synthetic Guest');
 INSERT INTO pms_contact_external_identities(account_id,pms_integration_id,external_guest_id,contact_id)
 VALUES(a,i,g1,contact),(a,i,g2,contact);
 INSERT INTO automations(id,account_id,user_id,name,is_active,trigger_type,updated_at)
 VALUES(auto,a,u,'Local execution gate only',true,'reservation_confirmed',now());
 SELECT jsonb_agg(jsonb_build_object('id',id,'updated_at',updated_at)) INTO plan FROM automations WHERE id=auto;
 INSERT INTO pms_reservations(account_id,pms_integration_id,pms_property_id,external_reservation_id,status,provider_status,metadata)
 VALUES(a,i,p,same_uuid,'confirmed','confirmed','{"source_type":"bookings"}'),
       (a,i,p,old_room,'confirmed','confirmed','{"source_type":"bookings"}');

 FOR rec IN SELECT * FROM (VALUES
  ('pms_reservations','pms_booking',1),('pms_reservations','pms_booking',3),
  ('reservations','rz_booking',1),('reservations','rz_booking',3)) v(internal_source,public_source,room_count)
 LOOP
   raw_id:=CASE WHEN rec.internal_source='reservations' AND rec.room_count=3 THEN same_uuid ELSE gen_random_uuid()::text END;
   stored_id:=CASE WHEN rec.internal_source='reservations' THEN 'rz-parent:'||raw_id ELSE raw_id END;
   SELECT array_agg(gen_random_uuid()::text) INTO kids FROM generate_series(1,rec.room_count);
   IF raw_id=same_uuid THEN kids[1]:=old_room; END IF;
   projection:=jsonb_build_object('account_id',a,'pms_integration_id',i,'pms_property_id',p,
     'external_reservation_id',stored_id,'external_guest_id',g1,
     'status','confirmed','provider_status','confirmed','metadata',jsonb_build_object('source_type',rec.internal_source,'guest_resolution','resolved'));
   saved:=crm_sync_canonical_projection_v3(projection,2,kids,ARRAY[]::text[],NULL,NULL,NULL);
   reservation_id:=(saved->>'id')::uuid;
   ASSERT saved->>'contactId'=contact::text AND saved->>'externalGuestMapped'='true';
   ASSERT (crm_sync_canonical_projection_v3(projection,2,kids,ARRAY[]::text[],NULL,NULL,NULL)->>'skippedStale')::boolean;
   ASSERT (SELECT count(*) FROM pms_reservations WHERE external_reservation_id=stored_id)=1;
   IF raw_id=same_uuid THEN
     ASSERT (SELECT count(*) FROM pms_reservations WHERE external_reservation_id=same_uuid AND canonical_reservation_id IS NULL)=1;
     ASSERT reservation_id=(SELECT id FROM pms_reservations WHERE metadata->>'canonical_previous_external_id'=old_room);
   END IF;

   INSERT INTO pms_webhook_events(account_id,pms_integration_id,pms_property_id,status,event_type,external_resource_id,attempt_count,payload,provider,external_event_id,occurred_at)
   VALUES(a,i,p,'processing','reservation.confirmed',raw_id,1,
     jsonb_build_object('source',jsonb_build_object('type',rec.public_source,'id',raw_id),
       'data',jsonb_build_object('identity_kind','reservation','source_version','2')),'rukiye_zara',gen_random_uuid()::text,now()) RETURNING id INTO event_id;
   schedule:=jsonb_build_array(jsonb_build_object('account_id',a,'automation_id',auto,'pms_reservation_id',reservation_id,
     'pms_webhook_event_id',event_id,'trigger_type','reservation_confirmed','occurrence_key',event_id::text,'run_at',now()));
   outcome:=crm_complete_canonical_event_v2(a,reservation_id,event_id,1,2,schedule,false,
     (SELECT updated_at FROM pms_reservations WHERE id=reservation_id),plan,'Asia/Kolkata');
   ASSERT outcome='processed';
   SELECT * INTO STRICT job FROM claim_automation_trigger_jobs(1,now()-interval '10 minutes',now());
   SELECT disposition INTO lease FROM begin_pms_automation_execution(job.job_id,job.attempt_count,contact,
     (SELECT updated_at FROM pms_reservations WHERE id=reservation_id));
   ASSERT lease='started';
   -- The lease/log boundary is exercised. No automation step or provider runs.
   UPDATE automation_trigger_jobs SET status='completed' WHERE id=job.job_id;

   saved:=crm_sync_canonical_projection_v3(projection||'{"status":"cancelled"}',3,kids,ARRAY[]::text[],NULL,NULL,NULL);
   ASSERT saved->>'id'=reservation_id::text;
   INSERT INTO pms_webhook_events(account_id,pms_integration_id,pms_property_id,status,event_type,external_resource_id,attempt_count,payload,provider,external_event_id,occurred_at)
   VALUES(a,i,p,'processing','reservation.cancelled',raw_id,1,
     jsonb_build_object('source',jsonb_build_object('type',rec.public_source,'id',raw_id),
       'data',jsonb_build_object('identity_kind','reservation','source_version','3')),'rukiye_zara',gen_random_uuid()::text,now()) RETURNING id INTO event_id;
   ASSERT crm_complete_canonical_event_v2(a,reservation_id,event_id,1,3,'[]',true,
     (SELECT updated_at FROM pms_reservations WHERE id=reservation_id),plan,'Asia/Kolkata')='processed';
   ASSERT (crm_sync_canonical_projection_v3(projection,2,kids,ARRAY[]::text[],NULL,NULL,NULL)->>'skippedStale')::boolean;
   ASSERT (SELECT status FROM pms_reservations WHERE id=reservation_id)='cancelled';
   RAISE NOTICE 'PASS % % rooms, canonical write, duplicate, signed envelope shape, cancellation, scheduling and lease',rec.public_source,rec.room_count;
 END LOOP;
 PERFORM crm_register_pms_guest_aliases(a,i,p,g1,ARRAY[g2]);
 ASSERT (SELECT canonical_external_guest_id FROM pms_contact_external_identities WHERE external_guest_id=g2)=g1;
 ASSERT (SELECT count(*) FROM contacts WHERE id=contact)=1;
 ASSERT (SELECT count(*) FROM automation_trigger_jobs WHERE account_id=a)=4;
 ASSERT (SELECT count(*) FROM pms_reservations WHERE account_id=a)=5;
 RAISE NOTICE 'PASS guest reconciliation preserves mapped contact, standalone collision and existing jobs';
 -- A phone collision cannot link the commercial guest to the existing contact.
 projection:=jsonb_build_object('account_id',a,'pms_integration_id',i,'pms_property_id',p,
   'external_reservation_id',conflict_parent,'external_guest_id',conflict_guest,'status','confirmed',
   'provider_status','confirmed','metadata', '{"source_type":"reservations","guest_resolution":"resolved"}'::jsonb);
 saved:=crm_sync_canonical_projection_v3(projection,2,ARRAY[gen_random_uuid()::text],ARRAY[]::text[],
   NULL,NULL,'+911234567890');
 ASSERT saved->>'externalGuestMapped'='false';
 ASSERT NOT EXISTS (SELECT FROM pms_contact_external_identities WHERE external_guest_id=conflict_guest);
 ASSERT (SELECT metadata->>'guest_resolution' FROM pms_reservations WHERE external_reservation_id=conflict_parent)='unresolved';
 RAISE NOTICE 'PASS commercial phone collision stays unresolved without linking or duplicating a contact';
 -- The same rule applies to PMS/OTA and walk-in canonical parents.
 conflict_guest:=gen_random_uuid()::text;
 conflict_parent:=gen_random_uuid()::text;
 projection:=jsonb_build_object('account_id',a,'pms_integration_id',i,'pms_property_id',p,
   'external_reservation_id',conflict_parent,'external_guest_id',conflict_guest,'status','confirmed',
   'provider_status','confirmed','metadata', '{"source_type":"pms_reservations","guest_resolution":"resolved"}'::jsonb);
 saved:=crm_sync_canonical_projection_v3(projection,2,ARRAY[gen_random_uuid()::text],ARRAY[]::text[],
   NULL,NULL,'+911234567890');
 ASSERT saved->>'externalGuestMapped'='false';
 ASSERT NOT EXISTS (SELECT FROM pms_contact_external_identities WHERE external_guest_id=conflict_guest);
 ASSERT (SELECT metadata->>'guest_resolution' FROM pms_reservations WHERE external_reservation_id=conflict_parent)='unresolved';
 ASSERT (SELECT count(*) FROM contacts WHERE account_id=a)=1;
 RAISE NOTICE 'PASS PMS phone collision stays unresolved without linking or duplicating a contact';
END $$;

ROLLBACK;
