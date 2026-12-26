-- Isolated CI database only. Synthetic records; never run against production.
BEGIN;
DO $test$
DECLARE
  u uuid := gen_random_uuid();
  a uuid;
  i uuid := gen_random_uuid();
  p uuid := gen_random_uuid();
  contact uuid := gen_random_uuid();
  other uuid := gen_random_uuid();
  guest text := gen_random_uuid()::text;
  reservation uuid;
BEGIN
  INSERT INTO auth.users(id, email, raw_user_meta_data)
  VALUES (u, 'contact-delete-' || u || '@example.org', '{"full_name":"Synthetic contact delete account"}');
  SELECT id INTO STRICT a FROM public.accounts WHERE owner_user_id = u;
  INSERT INTO public.pms_integrations(id, account_id, provider, external_account_id, status)
  VALUES (i, a, 'rukiye_zara', 'synthetic-' || i, 'connected');
  INSERT INTO public.pms_properties(id, account_id, pms_integration_id, external_property_id, status)
  VALUES (p, a, i, 'synthetic-property', 'active');
  INSERT INTO public.contacts(id, account_id, user_id, phone, name)
  VALUES
    (contact, a, u, '+12025550131', 'Reservation Guest'),
    (other, a, u, '+12025550132', 'Phone Owner');
  INSERT INTO public.pms_contact_external_identities(
    account_id, pms_integration_id, contact_id, external_guest_id, phone_conflict_contact_id
  )
  VALUES (a, i, other, guest || '-other', contact);
  INSERT INTO public.pms_reservations(
    account_id, pms_integration_id, pms_property_id, contact_id, external_reservation_id,
    external_guest_id, status, provider_status, metadata
  )
  VALUES (
    a, i, p, contact, gen_random_uuid()::text, guest, 'confirmed', 'confirmed',
    '{"source_type":"pms_reservations","guest_resolution":"resolved"}'
  )
  RETURNING id INTO reservation;
  INSERT INTO public.pms_contact_external_identities(
    account_id, pms_integration_id, contact_id, external_guest_id
  )
  VALUES (a, i, contact, guest);

  DELETE FROM public.contacts WHERE id = contact AND account_id = a;

  IF EXISTS (SELECT 1 FROM public.contacts WHERE id = contact) THEN
    RAISE EXCEPTION 'Reservation-linked contact was not deleted';
  END IF;
  IF (SELECT contact_id FROM public.pms_reservations WHERE id = reservation) IS NOT NULL THEN
    RAISE EXCEPTION 'Reservation still points at the deleted contact';
  END IF;
  IF (SELECT metadata->>'guest_resolution' FROM public.pms_reservations WHERE id = reservation) <> 'unresolved' THEN
    RAISE EXCEPTION 'Deleted guest reservation stayed resolved';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.pms_contact_external_identities
    WHERE contact_id = contact OR phone_conflict_contact_id = contact
  ) THEN
    RAISE EXCEPTION 'Deleted contact mapping or phone-conflict pointer remained';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pms_reservations WHERE id = reservation) THEN
    RAISE EXCEPTION 'Reservation was deleted with the contact';
  END IF;
END;
$test$;
ROLLBACK;
