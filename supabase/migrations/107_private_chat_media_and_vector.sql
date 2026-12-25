-- Stop serving mirrored inbound media as permanent public object URLs.
BEGIN;

UPDATE storage.buckets
SET public = false
WHERE id = 'chat-media';

REVOKE TRUNCATE ON TABLE public.whatsapp_config FROM anon, authenticated;
REVOKE TRUNCATE ON TABLE public.messages FROM anon, authenticated;
REVOKE TRUNCATE ON TABLE public.contacts FROM anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector' AND extnamespace = 'public'::regnamespace) THEN
  /* Extension moves are environment-specific; keep vector in public for now. */
    NULL;
  END IF;
END;
$$;

COMMIT;