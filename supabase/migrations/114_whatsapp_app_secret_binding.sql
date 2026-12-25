-- Bind each WhatsApp connection to the Meta app that signed for its token
-- when META_APP_SECRET lists more than one app. Single-app installs stay
-- unchanged because the webhook skips the ownership check.
BEGIN;

ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS app_secret_binding TEXT;

COMMIT;
