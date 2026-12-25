-- Hide stored AI and outbound-webhook secrets from member SELECT.
-- WhatsApp token SELECT is already revoked in 106. Writes stay on the
-- existing admin RLS policies so settings can still save new keys.
BEGIN;

REVOKE SELECT ON TABLE public.ai_configs FROM anon, authenticated;
GRANT SELECT (
  id, account_id, created_by, provider, model, system_prompt, is_active,
  auto_reply_enabled, auto_reply_max_per_conversation, created_at, updated_at,
  handoff_agent_id, base_url
) ON TABLE public.ai_configs TO authenticated;

REVOKE SELECT ON TABLE public.webhook_endpoints FROM anon, authenticated;
GRANT SELECT (
  id, account_id, created_by, url, events, is_active, last_delivery_at,
  failure_count, created_at
) ON TABLE public.webhook_endpoints TO authenticated;

REVOKE SELECT ON TABLE public.account_invitations FROM anon, authenticated;
GRANT SELECT (
  id, account_id, role, created_by_user_id, label,
  created_at, expires_at, accepted_at, accepted_by_user_id
) ON TABLE public.account_invitations TO authenticated;

COMMIT;
