-- Post-migration assertions for the CI job in
-- `.github/workflows/migrations.yml`.
--
-- `supabase db reset` already fails on any statement Postgres rejects,
-- so this is not about syntax. It's about the quieter failure: a
-- migration that applies cleanly and does nothing. Every DDL statement
-- in this repo is guarded with IF NOT EXISTS / ON CONFLICT so the files
-- can be re-run safely, and that same guard turns a typo'd object name
-- into a silent no-op with a green checkmark.
--
-- Keep this thin. It is a smoke test for "did the migrations actually
-- build the schema", not a spec of it — asserting every column here
-- would just be the migrations restated in a second place, drifting.
DO $$
BEGIN
  -- The core tables, from 001.
  IF to_regclass('public.messages') IS NULL THEN
    RAISE EXCEPTION 'public.messages is missing — migrations did not apply';
  END IF;
  IF to_regclass('public.whatsapp_config') IS NULL THEN
    RAISE EXCEPTION 'public.whatsapp_config is missing — migrations did not apply';
  END IF;

  -- Supabase provides the storage schema; migrations 016/020/023 write
  -- to it. If it is absent the bucket migrations silently accomplish
  -- nothing, which is precisely the case a plain "no errors" run hides.
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE EXCEPTION
      'storage.buckets is missing — the storage schema was not available when the bucket migrations ran';
  END IF;

  -- Buckets are UPSERTed, so their absence means the INSERT never ran.
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'chat-media') THEN
    RAISE EXCEPTION 'the chat-media bucket row was not created (migration 023)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'flow-media') THEN
    RAISE EXCEPTION 'the flow-media bucket row was not created (migration 016)';
  END IF;

  -- Account scoping (017) is load-bearing for every RLS policy.
  IF to_regclass('public.accounts') IS NULL THEN
    RAISE EXCEPTION 'public.accounts is missing — migration 017 did not apply';
  END IF;

  -- The BSUID index (040) is the only thing stopping a username-only
  -- WhatsApp sender from forking a new contact per inbound message. A
  -- typo in its name would apply cleanly and guarantee nothing.
  IF to_regclass('public.idx_contacts_account_wa_user_id') IS NULL THEN
    RAISE EXCEPTION
      'idx_contacts_account_wa_user_id is missing — migration 040 did not apply';
  END IF;

  -- 041 repairs create_broadcast_with_recipients, which 037/038 shipped
  -- with an ambiguous bare `RETURNING id, contact_id` (SQLSTATE 42702 on
  -- first call — plpgsql resolves names at execution, not CREATE, so a
  -- plain replay can't catch it). Assert the qualified form is what's
  -- actually installed.
  IF pg_get_functiondef(
       'public.create_broadcast_with_recipients(uuid,uuid,text,text,text,integer,uuid[],jsonb)'::regprocedure
     ) NOT LIKE '%RETURNING id, broadcast_recipients.contact_id%' THEN
    RAISE EXCEPTION
      'create_broadcast_with_recipients still has the ambiguous RETURNING — migration 041 did not apply';
  END IF;

  -- 86: the JSONB-array overload must be replaced rather than overloaded;
  -- PostgREST otherwise resolves nested recipient params ambiguously.
  IF to_regprocedure('public.create_broadcast_with_recipients(uuid,uuid,text,text,text,integer,uuid[],jsonb[])') IS NOT NULL OR
     has_function_privilege('authenticated','public.claim_ai_reply_slot(uuid,integer)','EXECUTE') OR
     NOT has_function_privilege('service_role','public.claim_ai_reply_slot(uuid,integer)','EXECUTE') OR
     NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='flow_runs' AND column_name='transition_seq') OR
     NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='automation_pending_executions' AND column_name='parked_step_id') THEN
    RAISE EXCEPTION 'Upstream integrity contracts or service-only privileges are missing (migration 86)';
  END IF;

  -- The failure-reason columns (042) are only ever written by the
  -- status webhook, which uses an untyped update — a missing column
  -- there is a runtime PostgREST error on every failed send, not a
  -- compile error.
  IF (
    SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'messages'
      AND column_name IN ('error_code', 'error_title', 'error_details')
  ) <> 3 THEN
    RAISE EXCEPTION
      'messages.error_code/error_title/error_details are missing — migration 042 did not apply';
  END IF;

  -- 79: private durable intake and shared allowance must be available to the
  -- worker while remaining inaccessible through public client credentials.
  IF has_function_privilege('anon','public.inspect_whatsapp_coexistence_failures(uuid)','EXECUTE') OR
     has_function_privilege('authenticated','public.retry_whatsapp_coexistence_event(uuid,bigint)','EXECUTE') OR
     NOT has_function_privilege('service_role','public.process_whatsapp_coexistence_event(integer,integer)','EXECUTE') OR
     to_regclass('public.whatsapp_send_budgets') IS NULL OR
     NOT has_function_privilege('service_role','public.capture_whatsapp_deliveries(jsonb)','EXECUTE') OR
     has_function_privilege('anon','public.acquire_whatsapp_send(text)','EXECUTE') OR
     has_function_privilege('authenticated','public.begin_whatsapp_authorization(uuid,uuid,uuid,text,uuid)','EXECUTE') THEN
    RAISE EXCEPTION 'WhatsApp worker security boundary is missing (migration 79)';
  END IF;

  -- Scoped Storage metadata access must not expose object listings to anon.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND cmd IN ('SELECT', 'ALL')
      AND roles && ARRAY['public', 'anon']::name[]
      AND (qual LIKE '%avatars%' OR qual LIKE '%flow-media%' OR qual LIKE '%chat-media%')
  ) OR (SELECT COUNT(*) FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd = 'SELECT'
      AND roles = ARRAY['authenticated']::name[]
      AND policyname IN ('Users can read their own avatar', 'Members can read flow media', 'Members can read chat media')
  ) <> 3 THEN
    RAISE EXCEPTION 'scoped storage SELECT policies are missing or exposed to anon';
  END IF;

  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY[
      'public._bcast_bump(uuid,text,integer)',
      'public.recompute_broadcast_counts(uuid)',
      'public.claim_ai_reply_slot(uuid,integer)',
      'public.record_webhook_failure(uuid,integer)'
    ]::regprocedure[]) AS f(fn)
    WHERE has_function_privilege('anon', f.fn, 'EXECUTE')
      OR has_function_privilege('authenticated', f.fn, 'EXECUTE')
      OR NOT has_function_privilege('service_role', f.fn, 'EXECUTE')
  ) OR EXISTS (
    SELECT 1 FROM unnest(ARRAY[
      'public.merge_duplicate_contacts()',
      'public.merge_duplicate_conversations()'
    ]::regprocedure[]) AS f(fn)
    WHERE has_function_privilege('anon', f.fn, 'EXECUTE')
      OR has_function_privilege('authenticated', f.fn, 'EXECUTE')
      OR has_function_privilege('service_role', f.fn, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION 'internal function grants do not preserve the RZ runtime/dedupe boundary';
  END IF;

  IF has_function_privilege('authenticated','public.clear_unfinished_whatsapp_signup(uuid,uuid,uuid)','EXECUTE') OR
     NOT has_function_privilege('service_role','public.assert_whatsapp_connection_slot(uuid,uuid,text)','EXECUTE') OR
     NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.whatsapp_config'::regclass AND tgname='enforce_one_whatsapp_connection' AND tgenabled='O') THEN
    RAISE EXCEPTION 'WhatsApp single-connection policy is missing (migration 84)';
  END IF;

  IF has_function_privilege('anon','public.record_whatsapp_outbound(uuid,uuid,jsonb,text)','EXECUTE') OR
     NOT has_function_privilege('authenticated','public.record_whatsapp_outbound(uuid,uuid,jsonb,text)','EXECUTE') OR
     NOT has_function_privilege('service_role','public.record_whatsapp_outbound(uuid,uuid,jsonb,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Outbound persistence permission boundary is missing (migration 85)';
  END IF;

  IF has_function_privilege('anon','public.dashboard_response_metrics(uuid)','EXECUTE') OR
     NOT has_function_privilege('authenticated','public.dashboard_response_metrics(uuid)','EXECUTE') OR
     has_function_privilege('service_role','public.dashboard_response_metrics(uuid)','EXECUTE') OR
     (SELECT prosecdef FROM pg_proc WHERE oid='public.dashboard_response_metrics(uuid)'::regprocedure) THEN
    RAISE EXCEPTION 'Response metrics must be authenticated and RLS scoped (migration 88)';
  END IF;

  -- Verify the two timestamped migrations were really recorded by the CLI.
  IF (SELECT count(*) FROM supabase_migrations.schema_migrations
      WHERE version IN ('20261220175608', '20261221120000')) <> 2 THEN
    RAISE EXCEPTION 'CRM timestamped migration history is incomplete';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid = to_regclass('public.pms_property_credentials') AND relrowsecurity
  ) OR EXISTS (
    SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS r(role_name)
    WHERE has_table_privilege(r.role_name, 'public.pms_property_credentials',
      'SELECT, INSERT, UPDATE, DELETE')
  ) OR EXISTS (
    SELECT 1 FROM unnest(ARRAY[
      'public.store_managed_pms_key(uuid,uuid,uuid,text,text,uuid,uuid,uuid,timestamptz,text)',
      'public.read_managed_pms_key(uuid,uuid,text,text)'
    ]::regprocedure[]) AS f(fn)
    WHERE has_function_privilege('anon', f.fn, 'EXECUTE')
      OR has_function_privilege('authenticated', f.fn, 'EXECUTE')
      OR NOT has_function_privilege('service_role', f.fn, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION 'Managed PMS credential security boundary is missing';
  END IF;

  RAISE NOTICE 'schema verification passed';
END
$$;

-- Two things this file has already been burned by, both verified in CI
-- rather than assumed:
--
-- 1. It must contain EXACTLY ONE statement. `supabase db query --file`
--    sends the whole file as a prepared statement, and a second
--    top-level statement fails with the distinctly unhelpful "cannot
--    insert multiple commands into a prepared statement" (commit
--    f91a6c8). Add assertions INSIDE the DO block above; do not append
--    a second one.
--
-- 2. A RAISE in here really does fail the job. A deliberately false
--    assertion (commit 42c7db0, run 31579334056) surfaced as
--    `failed to execute query: error: ...` and exited 1. This is not a
--    decorative green tick.
