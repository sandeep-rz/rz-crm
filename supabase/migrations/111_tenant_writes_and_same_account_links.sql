-- Restrict client message writes and keep conversation/deal/tag links
-- inside one workspace. Forward-only; do not copy upstream numbers.
BEGIN;

DROP POLICY IF EXISTS "Service role can insert messages" ON public.messages;
DROP POLICY IF EXISTS messages_modify ON public.messages;
DROP POLICY IF EXISTS messages_insert_own_agent ON public.messages;

CREATE POLICY messages_insert_own_agent ON public.messages
  FOR INSERT TO authenticated
  WITH CHECK (
    sender_type = 'agent'
    AND sender_id = auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = messages.conversation_id
        AND is_account_member(c.account_id, 'agent')
    )
  );

REVOKE UPDATE, DELETE ON public.messages FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.enforce_deal_pipeline_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.pipeline_stages s
    JOIN public.pipelines pl ON pl.id = s.pipeline_id
    WHERE s.id = NEW.stage_id
      AND pl.id = NEW.pipeline_id
      AND pl.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'deal stage % does not belong to pipeline % in account %',
      NEW.stage_id, NEW.pipeline_id, NEW.account_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_deal_pipeline_account() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.enforce_deal_pipeline_account()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS deals_enforce_pipeline_account ON public.deals;
CREATE TRIGGER deals_enforce_pipeline_account
  BEFORE INSERT OR UPDATE OF account_id, pipeline_id, stage_id ON public.deals
  FOR EACH ROW EXECUTE FUNCTION public.enforce_deal_pipeline_account();

DO $$
DECLARE
  v_mismatched INTEGER;
BEGIN
  SELECT count(*) INTO v_mismatched
  FROM public.conversations c
  JOIN public.contacts ct ON ct.id = c.contact_id
  WHERE ct.account_id <> c.account_id;

  IF v_mismatched > 0 THEN
    RAISE EXCEPTION '% conversation(s) point to a contact of another account, so nothing was changed', v_mismatched
      USING ERRCODE = 'check_violation',
        HINT = 'List them with: SELECT c.id, c.account_id, c.contact_id FROM conversations c JOIN contacts ct ON ct.id = c.contact_id WHERE ct.account_id <> c.account_id; then point each one to a contact of its own account, or delete it together with its messages, and run this migration again.';
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_id_account
  ON public.contacts(id, account_id);

ALTER TABLE public.conversations
  DROP CONSTRAINT IF EXISTS conversations_contact_id_fkey;
ALTER TABLE public.conversations
  ADD CONSTRAINT conversations_contact_id_fkey
  FOREIGN KEY (contact_id, account_id)
  REFERENCES public.contacts(id, account_id) ON DELETE CASCADE;

UPDATE public.deals d
SET contact_id = NULL
FROM public.contacts ct
WHERE d.contact_id = ct.id
  AND ct.account_id <> d.account_id;

ALTER TABLE public.deals
  DROP CONSTRAINT IF EXISTS deals_contact_id_fkey;
ALTER TABLE public.deals
  ADD CONSTRAINT deals_contact_id_fkey
  FOREIGN KEY (contact_id, account_id)
  REFERENCES public.contacts(id, account_id) ON DELETE SET NULL (contact_id);

DELETE FROM public.contact_tags xt
USING public.contacts c, public.tags tg
WHERE xt.contact_id = c.id
  AND xt.tag_id = tg.id
  AND c.account_id <> tg.account_id;

CREATE OR REPLACE FUNCTION public.contact_tags_same_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_contact_account UUID;
  v_tag_account UUID;
BEGIN
  SELECT account_id INTO v_contact_account FROM public.contacts WHERE id = NEW.contact_id;
  SELECT account_id INTO v_tag_account FROM public.tags WHERE id = NEW.tag_id;
  IF v_contact_account IS NULL OR v_tag_account IS NULL OR v_contact_account <> v_tag_account THEN
    RAISE EXCEPTION 'contact % and tag % belong to different accounts', NEW.contact_id, NEW.tag_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.contact_tags_same_account() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS contact_tags_same_account ON public.contact_tags;
CREATE TRIGGER contact_tags_same_account
  BEFORE INSERT OR UPDATE ON public.contact_tags
  FOR EACH ROW
  EXECUTE FUNCTION public.contact_tags_same_account();

DELETE FROM public.contact_custom_values ccv
USING public.contacts c, public.custom_fields cf
WHERE ccv.contact_id = c.id
  AND ccv.custom_field_id = cf.id
  AND c.account_id <> cf.account_id;

CREATE OR REPLACE FUNCTION public.contact_custom_values_same_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_contact_account UUID;
  v_field_account UUID;
BEGIN
  SELECT account_id INTO v_contact_account FROM public.contacts WHERE id = NEW.contact_id;
  SELECT account_id INTO v_field_account FROM public.custom_fields WHERE id = NEW.custom_field_id;
  IF v_contact_account IS NULL OR v_field_account IS NULL OR v_contact_account <> v_field_account THEN
    RAISE EXCEPTION 'contact % and custom field % belong to different accounts', NEW.contact_id, NEW.custom_field_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.contact_custom_values_same_account() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS contact_custom_values_same_account ON public.contact_custom_values;
CREATE TRIGGER contact_custom_values_same_account
  BEFORE INSERT OR UPDATE ON public.contact_custom_values
  FOR EACH ROW
  EXECUTE FUNCTION public.contact_custom_values_same_account();

UPDATE public.messages m
SET reply_to_message_id = NULL
FROM public.messages r
WHERE m.reply_to_message_id = r.id
  AND r.conversation_id <> m.conversation_id;

CREATE OR REPLACE FUNCTION public.messages_reply_same_conversation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_conversation UUID;
BEGIN
  IF NEW.reply_to_message_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT conversation_id INTO v_conversation FROM public.messages WHERE id = NEW.reply_to_message_id;
  IF v_conversation IS NULL OR v_conversation <> NEW.conversation_id THEN
    RAISE EXCEPTION 'reply target % is not in this conversation', NEW.reply_to_message_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.messages_reply_same_conversation() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS messages_reply_same_conversation ON public.messages;
CREATE TRIGGER messages_reply_same_conversation
  BEFORE INSERT OR UPDATE ON public.messages
  FOR EACH ROW
  EXECUTE FUNCTION public.messages_reply_same_conversation();

COMMIT;
