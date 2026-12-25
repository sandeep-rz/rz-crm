-- One-off: link 36 unlinked PMS guests (property 83628) to existing CRM contacts
-- by phone match, then queue reconciliation for that property.
-- Account: 4126c1a2-86ef-45c5-a3f4-4322635e5a46
-- Integration: b21c4085-f5d4-4031-9cbe-b105af5fb895
-- Property: a1f2036c-581f-4d90-9772-39fa54dfe4ae

BEGIN;

WITH constants AS (
  SELECT
    '4126c1a2-86ef-45c5-a3f4-4322635e5a46'::uuid AS account_id,
    'b21c4085-f5d4-4031-9cbe-b105af5fb895'::uuid AS integration_id,
    'a1f2036c-581f-4d90-9772-39fa54dfe4ae'::uuid AS property_id
),
pms_guests(external_guest_id, phone_digits) AS (
  VALUES
    ('00e7a159-80a2-4e2b-ae7d-ec095d91b831', '919911900189'),
    ('09a889b2-12f5-45ef-997a-5c08c5fd78a8', '919829011868'),
    ('15c8676f-6ba6-4a45-a7ba-332959b707e4', '919650507736'),
    ('15ef183e-e0ea-4860-a169-b61e099d4732', '917070704638'),
    ('1b02eddb-e911-463e-a751-a01ff05ae850', '919058153928'),
    ('1d4db03c-e2ca-4ac9-b9d6-9675f38c929a', '917428811460'),
    ('25a06bc7-96a2-468e-a97b-e1aa4ea91c54', '918450944609'),
    ('260b21f1-a26a-42ed-bf2d-cfd9d348ee80', '919999668137'),
    ('2ac292e0-7739-4534-90e2-3b01ba910fb5', '919809803366'),
    ('315a4191-d63d-41f0-b944-1327f58ba0fe', '919650278979'),
    ('31bbcc2d-df75-415e-9cbe-212a4b31760d', '919896871450'),
    ('383b423b-f95f-4f6a-a8d8-79aac91d3180', '919452692452'),
    ('5229c74e-d07d-47de-a111-9156d3ad3a6e', '919691585348'),
    ('5aca2407-c061-492b-9e63-e9b9851dce12', '916201363320'),
    ('5e3eb597-52e7-4422-8250-422bf24e7dd5', '919625421900'),
    ('6a712ca0-ea53-461f-a09a-2e0761419c7c', '917742422603'),
    ('7f98f383-ddd0-401a-8638-1a25cd3b4ff3', '919773392181'),
    ('80513b20-c9e9-4ac2-82bb-11b259629f0f', '919560782977'),
    ('864d7815-efd6-4c09-a04a-bf9cd355d6e6', '919310063048'),
    ('9ab1c59b-b28d-472a-9941-3d87b7867021', '917838285338'),
    ('9caed9d9-da12-41eb-a10e-500e47c257fe', '918130203285'),
    ('9ebe9d02-0d46-4932-8471-e9b41f5049d5', '393206561373'),
    ('a37afd7d-e6b4-4c73-8cc6-004703ef38e0', '919999060689'),
    ('b4e9452b-00e8-41dc-a340-a76c14060817', '918016243987'),
    ('b77b1633-fd24-4ece-a7db-e86e7266771d', '919997172871'),
    ('c4ce1009-fdc6-4f6f-9aa3-7860a34a79e2', '916391485088'),
    ('d6c16a02-0086-4c16-874d-ecff54d66a57', '918527446447'),
    ('d8b9778c-6747-49ef-8f92-991e7cc98bf2', '919354298459'),
    ('dd1bb7ca-ef5d-4996-950b-5dbf28bb1e71', '919910250165'),
    ('df5f19c3-b394-4714-85a6-6157b6f4db3a', '919868422369'),
    ('f6bfe063-b4cc-4061-bba6-35a7769ff3f2', '919999499936'),
    ('f747169e-35b9-4fd7-acaa-1313cf4e8bb4', '919871151663'),
    ('fc190b34-e7de-44bf-8b9b-672825e5d676', '917987392058'),
    ('fcba165f-6dfe-4d5e-92dd-583986033253', '918699601481'),
    ('fce40e1d-2416-4e06-9af4-320e40adad47', '919801067120'),
    ('ff3148b1-2cf6-4b63-88d6-d5f41d23ff94', '919414412668')
),
matched AS (
  SELECT
    g.external_guest_id,
    c.id AS contact_id,
    count(*) OVER (PARTITION BY g.external_guest_id) AS phone_matches
  FROM pms_guests g
  JOIN constants k ON true
  JOIN public.contacts c
    ON c.account_id = k.account_id
   AND c.phone_normalized = g.phone_digits
),
to_insert AS (
  SELECT external_guest_id, contact_id
  FROM matched
  WHERE phone_matches = 1
),
inserted AS (
  INSERT INTO public.pms_contact_external_identities (
    account_id,
    pms_integration_id,
    external_guest_id,
    contact_id
  )
  SELECT k.account_id, k.integration_id, t.external_guest_id, t.contact_id
  FROM to_insert t
  CROSS JOIN constants k
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.pms_contact_external_identities i
    WHERE i.pms_integration_id = k.integration_id
      AND i.external_guest_id = t.external_guest_id
  )
  RETURNING external_guest_id
)
SELECT
  (SELECT count(*) FROM pms_guests) AS guests_expected,
  (SELECT count(*) FROM to_insert) AS guests_matched_uniquely,
  (SELECT count(*) FROM inserted) AS guests_inserted;

-- Queue reconciliation for Sector 30 Gurgaon (property 83628).
UPDATE public.pms_properties
SET
  reconciliation_status = 'pending',
  reconciliation_started_at = NULL,
  reconciliation_next_attempt_at = timezone('utc', now()),
  last_reconciliation_error = NULL
WHERE id = 'a1f2036c-581f-4d90-9772-39fa54dfe4ae'::uuid
  AND account_id = '4126c1a2-86ef-45c5-a3f4-4322635e5a46'::uuid;

-- Wake may return NULL if last_reconciled_at is within the 1-hour due window; backdate if needed.
SELECT public.wake_pms_reconciliation_worker() AS reconciliation_wake_request_id;

-- Reconciliation watermarks may skip unchanged rows; attach contacts after identity backfill.
WITH updated AS (
  UPDATE public.pms_reservations r
  SET
    contact_id = i.contact_id,
    metadata = jsonb_set(r.metadata, '{guest_resolution}', '"resolved"', true),
    updated_at = timezone('utc', now())
  FROM public.pms_contact_external_identities i
  WHERE r.pms_integration_id = i.pms_integration_id
    AND r.external_guest_id = i.external_guest_id
    AND r.pms_property_id = 'a1f2036c-581f-4d90-9772-39fa54dfe4ae'::uuid
    AND r.account_id = i.account_id
    AND r.contact_id IS NULL
    AND r.metadata->>'guest_resolution' = 'unresolved'
  RETURNING r.id
)
SELECT count(*) AS reservations_linked FROM updated;

COMMIT;