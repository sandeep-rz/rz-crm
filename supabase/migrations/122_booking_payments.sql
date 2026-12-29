-- Payments a guest makes inside WhatsApp for a booking-agent quote. The PMS owns the
-- price, the booking and the payment check; this table only links a payment to its chat.
BEGIN;

-- Which WhatsApp payment configuration collects money for this property. Null means the
-- guest gets the website link instead.
ALTER TABLE public.pms_properties
  ADD COLUMN IF NOT EXISTS whatsapp_payment_config TEXT;

CREATE TABLE IF NOT EXISTS public.booking_payments (
  -- The PMS payment id.
  id UUID PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  -- Audit owner for messages sent later by the worker.
  user_id UUID NOT NULL,
  reference TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'replaced', 'expired', 'booked', 'cancelled', 'not_confirmed')),
  -- What the guest chose: room, dates, guests, offer, amount and how much to pay.
  choice JSONB NOT NULL,
  guest JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  -- WhatsApp reported the money as received.
  paid_at TIMESTAMPTZ,
  failure_told_at TIMESTAMPTZ,
  next_check_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One open payment per chat, so a double tap can never be paid twice.
CREATE UNIQUE INDEX IF NOT EXISTS booking_payments_one_open_per_chat
  ON public.booking_payments (conversation_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS booking_payments_chat
  ON public.booking_payments (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS booking_payments_due
  ON public.booking_payments (next_check_at) WHERE next_check_at IS NOT NULL;

ALTER TABLE public.booking_payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.booking_payments FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.booking_payments TO service_role;

-- Same as migration 104, plus payments that are due for a check.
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
