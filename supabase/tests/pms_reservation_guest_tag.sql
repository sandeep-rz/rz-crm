-- Isolated CI database only. Synthetic records; never run against production.
BEGIN;
DO $test$
DECLARE
  u uuid := gen_random_uuid();
  a uuid;
  i uuid := gen_random_uuid();
  p uuid := gen_random_uuid();
  inquiry uuid := gen_random_uuid();
  guest text := gen_random_uuid()::text;
  bootstrap_guest text := gen_random_uuid()::text;
  collision_guest text := gen_random_uuid()::text;
  parent text := gen_random_uuid()::text;
  collision_parent text := gen_random_uuid()::text;
  child text := gen_random_uuid()::text;
  row_data jsonb;
  result jsonb;
  created_contact uuid;
  guest_tag uuid;
BEGIN
  INSERT INTO auth.users(id, email, raw_user_meta_data)
  VALUES (u, 'guest-tag-' || u || '@example.org', '{"full_name":"Synthetic guest tag account"}');
  SELECT id INTO STRICT a FROM public.accounts WHERE owner_user_id = u;
  INSERT INTO public.pms_integrations(id, account_id, provider, external_account_id, status)
  VALUES (i, a, 'rukiye_zara', 'synthetic-' || i, 'connected');
  INSERT INTO public.pms_properties(id, account_id, pms_integration_id, external_property_id, status)
  VALUES (p, a, i, 'synthetic-property', 'active');
  INSERT INTO public.contacts(id, account_id, user_id, phone, name, email)
  VALUES (inquiry, a, u, '+12025550999', 'Inquiry Contact', 'inquiry@example.com');

  row_data := jsonb_build_object(
    'account_id', a,
    'pms_integration_id', i,
    'pms_property_id', p,
    'external_reservation_id', parent,
    'external_guest_id', guest,
    'status', 'confirmed',
    'provider_status', 'confirmed',
    'metadata', jsonb_build_object('source_type', 'pms_reservations', 'guest_resolution', 'resolved')
  );
  result := public.crm_sync_canonical_projection_v3(
    row_data, 2, ARRAY[child], ARRAY[]::text[],
    'Reservation Guest', 'stay@example.com', '+12025550111'
  );
  created_contact := (result->>'contactId')::uuid;
  IF result->>'contactCreated' <> 'true' OR created_contact IS NULL THEN
    RAISE EXCEPTION 'Canonical reservation did not create a contact';
  END IF;
  SELECT t.id INTO guest_tag
  FROM public.tags t
  WHERE t.account_id = a AND lower(btrim(t.name)) = 'guest';
  IF guest_tag IS NULL THEN
    RAISE EXCEPTION 'Guest tag was not created';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.contact_tags ct
    WHERE ct.contact_id = created_contact AND ct.tag_id = guest_tag
  ) THEN
    RAISE EXCEPTION 'Created reservation contact is missing the Guest tag';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.contact_tags ct
    WHERE ct.contact_id = inquiry AND ct.tag_id = guest_tag
  ) THEN
    RAISE EXCEPTION 'Inquiry contact was tagged as Guest';
  END IF;

  result := public.crm_sync_canonical_projection_v3(
    row_data, 3, ARRAY[child], ARRAY[]::text[],
    'Reservation Guest', 'stay@example.com', '+12025550111'
  );
  IF result->>'contactCreated' <> 'false'
    OR (result->>'contactId')::uuid IS DISTINCT FROM created_contact
  THEN
    RAISE EXCEPTION 'Repeat reservation sync created another contact';
  END IF;
  IF (SELECT count(*) FROM public.tags t WHERE t.account_id = a AND lower(btrim(t.name)) = 'guest') <> 1 THEN
    RAISE EXCEPTION 'Repeat reservation sync duplicated the Guest tag';
  END IF;
  IF (SELECT count(*) FROM public.contact_tags ct WHERE ct.contact_id = created_contact AND ct.tag_id = guest_tag) <> 1 THEN
    RAISE EXCEPTION 'Repeat reservation sync duplicated the Guest assignment';
  END IF;

  row_data := jsonb_build_object(
    'account_id', a,
    'pms_integration_id', i,
    'pms_property_id', p,
    'external_reservation_id', collision_parent,
    'external_guest_id', collision_guest,
    'status', 'confirmed',
    'provider_status', 'confirmed',
    'metadata', jsonb_build_object('source_type', 'pms_reservations', 'guest_resolution', 'resolved')
  );
  result := public.crm_sync_canonical_projection_v3(
    row_data, 2, ARRAY[gen_random_uuid()::text], ARRAY[]::text[],
    'Inquiry Contact', 'inquiry@example.com', '+12025550999'
  );
  IF result->>'contactCreated' <> 'false' OR result->>'externalGuestMapped' <> 'false' THEN
    RAISE EXCEPTION 'Phone collision created or linked a contact';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.contact_tags ct
    WHERE ct.contact_id = inquiry AND ct.tag_id = guest_tag
  ) THEN
    RAISE EXCEPTION 'Collision tagged the existing inquiry contact';
  END IF;

  INSERT INTO public.pms_reservations(
    account_id, pms_integration_id, pms_property_id, external_reservation_id,
    external_guest_id, status, provider_status, metadata
  )
  VALUES (
    a, i, p, gen_random_uuid()::text, bootstrap_guest, 'confirmed', 'confirmed',
    '{"source_type":"pms_reservations","guest_resolution":"unresolved"}'
  );
  result := public.crm_ensure_pms_guest_contact_v1(
    a, i, p, bootstrap_guest, 'Bootstrap Guest', 'boot@example.com', '+12025550112', 'auto', NULL
  );
  IF result->>'outcome' <> 'bootstrapped' OR result->>'contact_created' <> 'true' THEN
    RAISE EXCEPTION 'Guest bootstrap did not create a contact';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.contact_tags ct
    WHERE ct.contact_id = (result->>'contact_id')::uuid AND ct.tag_id = guest_tag
  ) THEN
    RAISE EXCEPTION 'Bootstrapped reservation contact is missing the Guest tag';
  END IF;
END;
$test$;
ROLLBACK;
