-- Allow CRM contact deletion when PMS reservations still point at the contact.
-- The original reservation FK used ON DELETE SET NULL, but the later
-- account-scoped key had no delete action and blocked the contact delete.
BEGIN;

ALTER TABLE public.pms_reservations
  DROP CONSTRAINT IF EXISTS pms_reservations_contact_account_fkey;

ALTER TABLE public.pms_reservations
  ADD CONSTRAINT pms_reservations_contact_account_fkey
  FOREIGN KEY (contact_id, account_id)
  REFERENCES public.contacts(id, account_id)
  ON DELETE SET NULL (contact_id);

CREATE OR REPLACE FUNCTION public.unlink_pms_reservations_before_contact_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  -- Reservation writes are service-managed. Clear the stay link and mark
  -- shared PMS guests unresolved so automations do not treat a deleted
  -- contact as a still-resolved recipient.
  UPDATE public.pms_reservations r
  SET contact_id = NULL,
      metadata = CASE
        WHEN coalesce(r.metadata->>'source_type', '') IN ('pms_reservations', 'reservations')
        THEN jsonb_set(
          coalesce(r.metadata, '{}'::jsonb),
          '{guest_resolution}',
          '"unresolved"',
          true
        )
        ELSE r.metadata
      END,
      updated_at = timezone('utc', now())
  WHERE r.contact_id = OLD.id
    AND r.account_id = OLD.account_id;

  UPDATE public.pms_contact_external_identities i
  SET phone_conflict_contact_id = NULL,
      phone_conflict_normalized = NULL
  WHERE i.phone_conflict_contact_id = OLD.id
    AND i.account_id = OLD.account_id;

  RETURN OLD;
END;
$function$;

ALTER FUNCTION public.unlink_pms_reservations_before_contact_delete() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.unlink_pms_reservations_before_contact_delete() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS unlink_pms_reservations_before_contact_delete ON public.contacts;
CREATE TRIGGER unlink_pms_reservations_before_contact_delete
  BEFORE DELETE ON public.contacts
  FOR EACH ROW
  EXECUTE FUNCTION public.unlink_pms_reservations_before_contact_delete();

COMMENT ON FUNCTION public.unlink_pms_reservations_before_contact_delete() IS
  'Unlinks PMS reservations and phone-conflict pointers before a CRM contact is deleted.';

COMMIT;
