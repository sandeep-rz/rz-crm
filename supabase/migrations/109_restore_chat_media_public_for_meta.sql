-- Outbound/template media still needs Meta-readable object URLs; mirrored inbound
-- continues to use signed URLs in application code.
BEGIN;

UPDATE storage.buckets
SET public = true
WHERE id = 'chat-media';

COMMIT;