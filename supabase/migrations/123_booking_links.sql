-- Which chat got a website booking link, so the booking can be confirmed in that chat.
-- Run after 122_booking_payments.sql.
BEGIN;

CREATE TABLE IF NOT EXISTS public.booking_links (
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  pms_property_id UUID NOT NULL REFERENCES public.pms_properties(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  -- Audit owner for the message sent later by the worker.
  user_id UUID NOT NULL,
  -- Only bookings made after this moment belong to the link.
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The PMS reservation the guest was already told about.
  confirmed_reservation_id TEXT,
  next_check_at TIMESTAMPTZ,
  PRIMARY KEY (conversation_id, pms_property_id)
);
CREATE INDEX IF NOT EXISTS booking_links_property
  ON public.booking_links (pms_property_id, created_at DESC);
CREATE INDEX IF NOT EXISTS booking_links_due
  ON public.booking_links (next_check_at) WHERE next_check_at IS NOT NULL;

ALTER TABLE public.booking_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.booking_links FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.booking_links TO service_role;

-- A new booking at a property: check whether it came from one of our links. The short wait
-- lets the host's own automation go first.
CREATE OR REPLACE FUNCTION public.check_booking_links_on_confirmation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.booking_links
  SET next_check_at = clock_timestamp() + interval '30 seconds'
  WHERE pms_property_id = NEW.pms_property_id
    AND account_id = NEW.account_id
    AND created_at > clock_timestamp() - interval '3 days';
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.check_booking_links_on_confirmation()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS check_booking_links_on_confirmation ON public.pms_webhook_events;
CREATE TRIGGER check_booking_links_on_confirmation
  AFTER INSERT ON public.pms_webhook_events
  FOR EACH ROW WHEN (NEW.event_type = 'reservation.confirmed')
  EXECUTE FUNCTION public.check_booking_links_on_confirmation();

-- Same as migration 122, plus booking links that are due for a check.
CREATE OR REPLACE FUNCTION public.wake_whatsapp_worker()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  target text;
  secret text;
  p_now timestamptz := clock_timestamp();
BEGIN
  PERFORM public.process_whatsapp_coexistence_event(5, 1);
  PERFORM public.maintain_whatsapp_runtime();

  IF NOT EXISTS (
    SELECT 1
    FROM public.whatsapp_coexistence_events AS e
    WHERE e.event_kind = 'delivery'
      AND e.processed_at IS NULL
      AND e.attempts < 10
      AND e.retry_at <= p_now
      AND (e.lease_until IS NULL OR e.lease_until < p_now)
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.whatsapp_config AS c
    WHERE c.status = 'connected'
      AND c.onboarding_metadata->>'onboarding_mode' = 'coexistence'
      AND (
        NOT (c.coexistence_state ? 'history')
        OR NOT (c.coexistence_state ? 'smb_app_state_sync')
      )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.conversation_deletions AS d
    WHERE cardinality(d.media_urls) > 0
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.booking_payments AS p
    WHERE p.next_check_at <= p_now
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.booking_links AS l
    WHERE l.next_check_at <= p_now
  ) THEN
    RETURN;
  END IF;

  SELECT decrypted_secret INTO target
  FROM vault.decrypted_secrets
  WHERE name = 'whatsapp_worker_url';

  SELECT decrypted_secret INTO secret
  FROM vault.decrypted_secrets
  WHERE name = 'whatsapp_worker_token';

  IF target IS NOT NULL AND secret IS NOT NULL AND target LIKE 'https://%' THEN
    PERFORM net.http_post(
      url := target,
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-whatsapp-worker-token', secret
      ),
      body := '{}',
      timeout_milliseconds := 120000
    );
  ELSE
    PERFORM public.process_whatsapp_coexistence_event(5);
  END IF;
END;
$$;

COMMIT;
