-- Lets the booking agent notify owners and admins about a payment that needs them.
-- Safe to run before or after the deploy. Without it only the browser push is sent.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'payment_attention'));
COMMIT;
