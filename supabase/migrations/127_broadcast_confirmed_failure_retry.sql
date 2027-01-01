-- Keep the original acceptance identifier until an explicit, guarded retry.
-- One post-acceptance retry per recipient; preserve the old attempt even if
-- the next send crashes or its Inbox message is missing.
ALTER TABLE public.broadcast_recipients
  ADD COLUMN IF NOT EXISTS delivery_failed_at timestamptz,
  ADD COLUMN IF NOT EXISTS retry_previous_message_id text,
  ADD COLUMN IF NOT EXISTS retry_previous_error text,
  ADD COLUMN IF NOT EXISTS retry_previous_failed_at timestamptz;

-- For existing failures the last broadcast update is a conservative upper
-- bound on the failure time (the recipient aggregate trigger updates it).
UPDATE public.broadcast_recipients r
SET delivery_failed_at = GREATEST(b.updated_at, r.sent_at)
FROM public.broadcasts b
WHERE r.broadcast_id = b.id
  AND r.status = 'failed'
  AND r.whatsapp_message_id IS NOT NULL
  AND r.delivery_failed_at IS NULL;

CREATE OR REPLACE FUNCTION public.stamp_broadcast_delivery_failure()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.status = 'failed' AND NEW.whatsapp_message_id IS NOT NULL THEN
    IF OLD.status IS DISTINCT FROM NEW.status
       OR OLD.whatsapp_message_id IS DISTINCT FROM NEW.whatsapp_message_id THEN
      NEW.delivery_failed_at := clock_timestamp();
    END IF;
  ELSE
    NEW.delivery_failed_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS stamp_broadcast_delivery_failure ON public.broadcast_recipients;
CREATE TRIGGER stamp_broadcast_delivery_failure
BEFORE UPDATE OF status, whatsapp_message_id ON public.broadcast_recipients
FOR EACH ROW EXECUTE FUNCTION public.stamp_broadcast_delivery_failure();
