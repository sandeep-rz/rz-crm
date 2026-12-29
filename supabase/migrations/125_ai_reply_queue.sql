-- One waiting AI reply per chat, so a reply is never lost, never doubled and never talks
-- over the host. Run after 124_payment_attention_notifications.sql and before the deploy.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'payment_attention', 'guest_waiting'));

-- Set while the AI is paused only for the current chat. It answers again once the guest
-- writes after 24 hours of silence. NULL with ai_autoreply_disabled = paused until resumed.
ALTER TABLE public.conversations ADD COLUMN IF NOT EXISTS ai_quiet_since TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.ai_reply_jobs (
  conversation_id UUID PRIMARY KEY REFERENCES public.conversations(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  -- Audit owner for the message sent later by the worker.
  user_id UUID NOT NULL,
  -- The latest guest message, and its button when it was a tap.
  inbound_message_id TEXT NOT NULL,
  interactive_reply_id TEXT,
  -- Grows with every guest message, so a run can see that its draft is outdated.
  version INTEGER NOT NULL DEFAULT 1,
  -- End of the host's time to answer first.
  not_before TIMESTAMPTZ NOT NULL,
  due_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_id UUID,
  lease_until TIMESTAMPTZ,
  -- Set just before WhatsApp is called. If it is still set later, nobody knows the outcome.
  sending_at TIMESTAMPTZ,
  sending_version INTEGER,
  slot_taken BOOLEAN NOT NULL DEFAULT FALSE,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ai_reply_jobs_due ON public.ai_reply_jobs (due_at);

-- AI replies started per account in the current minute, shared by all servers.
CREATE TABLE IF NOT EXISTS public.ai_reply_budgets (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  minute TIMESTAMPTZ NOT NULL,
  used INTEGER NOT NULL
);

ALTER TABLE public.ai_reply_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_reply_budgets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ai_reply_jobs, public.ai_reply_budgets
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ai_reply_jobs, public.ai_reply_budgets
  TO service_role;

-- A person answered, from the CRM or the WhatsApp Business app: the AI stays quiet in this
-- chat. Templates are left out because broadcasts are saved the same way.
CREATE OR REPLACE FUNCTION public.quiet_ai_after_host_reply()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.conversations AS c
  SET ai_autoreply_disabled = TRUE, ai_quiet_since = clock_timestamp()
  WHERE c.id = NEW.conversation_id
    AND (NOT c.ai_autoreply_disabled OR c.ai_quiet_since IS NOT NULL)
    AND EXISTS (
      SELECT 1 FROM public.ai_configs AS a
      WHERE a.account_id = c.account_id AND a.is_active
    );
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.quiet_ai_after_host_reply() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS quiet_ai_after_host_reply ON public.messages;
CREATE TRIGGER quiet_ai_after_host_reply
  AFTER INSERT ON public.messages
  FOR EACH ROW WHEN (
    NEW.sender_type = 'agent'
    AND NEW.content_type <> 'template'
    AND (
      NEW.sender_id IS NOT NULL
      OR (
        NEW.coexistence_metadata IS NOT NULL
        AND NEW.coexistence_metadata->>'history' IS DISTINCT FROM 'true'
      )
    )
  )
  EXECUTE FUNCTION public.quiet_ai_after_host_reply();

-- Adds a guest message to the waiting reply of its chat. The delivery is marked in the same
-- transaction, so a repeated delivery cannot ask for a second answer.
CREATE OR REPLACE FUNCTION public.queue_ai_reply(
  p_account UUID,
  p_conversation UUID,
  p_contact UUID,
  p_user UUID,
  p_message TEXT,
  p_tap TEXT,
  p_host_first BOOLEAN,
  p_delivery BIGINT DEFAULT NULL,
  p_lease UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_chat public.conversations;
  v_started TIMESTAMPTZ;
  v_not_before TIMESTAMPTZ := v_now;
BEGIN
  SELECT * INTO v_chat FROM public.conversations
  WHERE id = p_conversation AND account_id = p_account AND contact_id = p_contact
  FOR UPDATE;
  IF NOT FOUND THEN RETURN FALSE; END IF;

  IF p_delivery IS NOT NULL THEN
    UPDATE public.whatsapp_coexistence_events
    SET stages = jsonb_set(stages, '{ai}', '{"state":"done","result":{}}')
    WHERE id = p_delivery AND lease_id = p_lease AND NOT stages ? 'ai';
    IF NOT FOUND THEN RETURN FALSE; END IF;
  END IF;

  -- The current chat starts after the last 24 hours of silence.
  SELECT max(at) FILTER (WHERE previous IS NULL OR at - previous >= interval '24 hours')
  INTO v_started
  FROM (
    SELECT created_at AS at, lag(created_at) OVER (ORDER BY created_at, id) AS previous
    FROM (
      SELECT id, created_at FROM public.messages
      WHERE conversation_id = p_conversation
      ORDER BY created_at DESC, id DESC
      LIMIT 200
    ) AS recent
  ) AS gaps;

  IF v_chat.ai_autoreply_disabled AND v_chat.ai_quiet_since < v_started THEN
    UPDATE public.conversations
    SET ai_autoreply_disabled = FALSE, ai_quiet_since = NULL,
        ai_handoff_summary = NULL, ai_reply_count = 0
    WHERE id = p_conversation;
  ELSIF v_chat.ai_autoreply_disabled THEN
    RETURN FALSE;
  END IF;
  IF v_chat.assigned_agent_id IS NOT NULL THEN RETURN FALSE; END IF;

  IF p_host_first AND p_tap IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.messages
      WHERE conversation_id = p_conversation AND created_at >= v_started AND ai_generated
    )
    -- A guest who used the welcome menu is already being served.
    AND NOT EXISTS (
      SELECT 1 FROM public.flow_runs
      WHERE conversation_id = p_conversation AND started_at >= v_started
    )
  THEN
    v_not_before := v_now + interval '2 minutes';
  END IF;

  INSERT INTO public.ai_reply_jobs AS j (
    conversation_id, account_id, contact_id, user_id,
    inbound_message_id, interactive_reply_id, not_before, due_at
  ) VALUES (
    p_conversation, p_account, p_contact, p_user, p_message, p_tap, v_not_before,
    CASE WHEN p_tap IS NOT NULL THEN v_now
      ELSE greatest(v_not_before, v_now + interval '6 seconds') END
  )
  ON CONFLICT (conversation_id) DO UPDATE SET
    user_id = excluded.user_id,
    inbound_message_id = excluded.inbound_message_id,
    interactive_reply_id = excluded.interactive_reply_id,
    version = j.version + 1,
    -- While a reply is being written, this message starts the next turn.
    not_before = CASE WHEN j.lease_until > v_now THEN v_now ELSE j.not_before END,
    due_at = CASE
      WHEN p_tap IS NOT NULL THEN v_now
      WHEN j.lease_until > v_now THEN v_now + interval '6 seconds'
      ELSE least(
        greatest(j.not_before, v_now + interval '6 seconds'),
        j.not_before + interval '20 seconds'
      ) END;
  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_ai_replies(p_limit INTEGER, p_lease UUID)
RETURNS SETOF public.ai_reply_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_minute TIMESTAMPTZ := date_trunc('minute', v_now);
  v_job public.ai_reply_jobs;
  v_claimed INTEGER := 0;
BEGIN
  IF p_limit NOT BETWEEN 1 AND 20 OR p_lease IS NULL THEN
    RAISE EXCEPTION 'Invalid claim' USING ERRCODE = '22023';
  END IF;
  FOR v_job IN
    SELECT * FROM public.ai_reply_jobs
    WHERE due_at <= v_now AND (lease_until IS NULL OR lease_until < v_now)
    ORDER BY due_at
    LIMIT 200
    FOR UPDATE SKIP LOCKED
  LOOP
    EXIT WHEN v_claimed >= p_limit;

    -- The server stopped while sending. A saved message proves that it was sent.
    IF v_job.sending_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.messages
      WHERE conversation_id = v_job.conversation_id
        AND created_at >= v_job.sending_at AND ai_generated
    ) THEN
      IF v_job.version = v_job.sending_version THEN
        DELETE FROM public.ai_reply_jobs WHERE conversation_id = v_job.conversation_id;
        CONTINUE;
      END IF;
      v_job.sending_at := NULL;
      v_job.attempts := 0;
    END IF;

    -- A busy account waits for the next minute. Taps need no AI.
    IF v_job.interactive_reply_id IS NULL AND v_job.sending_at IS NULL THEN
      INSERT INTO public.ai_reply_budgets AS b (account_id, minute, used)
      VALUES (v_job.account_id, v_minute, 1)
      ON CONFLICT (account_id) DO UPDATE SET
        minute = excluded.minute,
        used = CASE WHEN b.minute = excluded.minute THEN b.used + 1 ELSE 1 END
      WHERE b.minute <> excluded.minute OR b.used < 30;
      IF NOT FOUND THEN
        UPDATE public.ai_reply_jobs
        SET due_at = v_minute + interval '1 minute'
        WHERE conversation_id = v_job.conversation_id;
        CONTINUE;
      END IF;
    END IF;

    -- Longer than the server may run, so two servers never answer the same chat.
    UPDATE public.ai_reply_jobs
    SET lease_id = p_lease, lease_until = v_now + interval '3 minutes',
        attempts = v_job.attempts + 1, sending_at = v_job.sending_at,
        slot_taken = slot_taken AND v_job.sending_at IS NOT NULL
    WHERE conversation_id = v_job.conversation_id
    RETURNING * INTO v_job;
    v_claimed := v_claimed + 1;
    RETURN NEXT v_job;
  END LOOP;
END;
$$;

-- Last check before WhatsApp is called: 'send', or why not.
CREATE OR REPLACE FUNCTION public.begin_ai_reply(
  p_conversation UUID,
  p_lease UUID,
  p_version INTEGER,
  p_tap BOOLEAN,
  p_max_replies INTEGER
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_chat public.conversations;
  v_version INTEGER;
BEGIN
  -- Same lock as a host reply, so whichever comes first wins.
  SELECT * INTO v_chat FROM public.conversations WHERE id = p_conversation FOR UPDATE;
  SELECT version INTO v_version FROM public.ai_reply_jobs
  WHERE conversation_id = p_conversation
    AND lease_id = p_lease AND lease_until > clock_timestamp()
  FOR UPDATE;
  IF NOT FOUND OR v_chat.ai_autoreply_disabled OR v_chat.assigned_agent_id IS NOT NULL THEN
    RETURN 'stopped';
  END IF;
  -- A tap has its own answer. A draft must also cover what the guest wrote since.
  IF NOT p_tap AND v_version <> p_version THEN RETURN 'newer'; END IF;
  IF NOT p_tap THEN
    IF v_chat.ai_reply_count >= p_max_replies THEN RETURN 'cap'; END IF;
    UPDATE public.conversations SET ai_reply_count = ai_reply_count + 1
    WHERE id = p_conversation;
  END IF;
  UPDATE public.ai_reply_jobs
  SET sending_at = clock_timestamp(), sending_version = p_version, slot_taken = NOT p_tap
  WHERE conversation_id = p_conversation;
  RETURN 'send';
END;
$$;

-- 'done' keeps the job when the guest wrote meanwhile, 'drop' never does.
CREATE OR REPLACE FUNCTION public.finish_ai_reply(
  p_conversation UUID,
  p_lease UUID,
  p_version INTEGER,
  p_result TEXT,
  p_error TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.ai_reply_jobs;
BEGIN
  PERFORM 1 FROM public.conversations WHERE id = p_conversation FOR UPDATE;
  SELECT * INTO v_job FROM public.ai_reply_jobs
  WHERE conversation_id = p_conversation AND lease_id = p_lease FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF p_result = 'drop' OR (p_result = 'done' AND v_job.version = p_version) THEN
    DELETE FROM public.ai_reply_jobs WHERE conversation_id = p_conversation;
    RETURN;
  END IF;
  -- WhatsApp refused the message, so it does not count as a reply.
  IF p_result = 'retry' AND v_job.slot_taken THEN
    UPDATE public.conversations SET ai_reply_count = greatest(ai_reply_count - 1, 0)
    WHERE id = p_conversation;
  END IF;
  UPDATE public.ai_reply_jobs
  SET lease_id = NULL, lease_until = NULL, sending_at = NULL, sending_version = NULL,
      slot_taken = FALSE,
      attempts = CASE WHEN p_result = 'done' THEN 0 ELSE attempts END,
      last_error = left(p_error, 200),
      due_at = CASE
        WHEN version <> p_version THEN due_at
        WHEN attempts <= 1 THEN clock_timestamp() + interval '30 seconds'
        ELSE clock_timestamp() + interval '2 minutes' END
  WHERE conversation_id = p_conversation;
END;
$$;

REVOKE ALL ON FUNCTION
  public.queue_ai_reply(UUID, UUID, UUID, UUID, TEXT, TEXT, BOOLEAN, BIGINT, UUID),
  public.claim_ai_replies(INTEGER, UUID),
  public.begin_ai_reply(UUID, UUID, INTEGER, BOOLEAN, INTEGER),
  public.finish_ai_reply(UUID, UUID, INTEGER, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.queue_ai_reply(UUID, UUID, UUID, UUID, TEXT, TEXT, BOOLEAN, BIGINT, UUID),
  public.claim_ai_replies(INTEGER, UUID),
  public.begin_ai_reply(UUID, UUID, INTEGER, BOOLEAN, INTEGER),
  public.finish_ai_reply(UUID, UUID, INTEGER, TEXT, TEXT)
  TO service_role;

-- Same as migration 123, plus AI replies that are due.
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
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.ai_reply_jobs AS j
    WHERE j.due_at <= p_now
      AND (j.lease_until IS NULL OR j.lease_until < p_now)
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
