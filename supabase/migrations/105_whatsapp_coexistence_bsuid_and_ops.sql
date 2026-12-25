-- Coexistence history import accepts phone or BSUID peers, plus queue recovery.
BEGIN;

CREATE OR REPLACE FUNCTION public.finish_whatsapp_delivery(
  p_id bigint,
  p_lease uuid,
  p_error text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.whatsapp_coexistence_events
  SET
    processed_at = CASE
      WHEN p_error IS NULL OR p_error = 'connection_orphaned' THEN clock_timestamp()
      ELSE NULL
    END,
    payload = CASE
      WHEN p_error IS NULL OR p_error = 'connection_orphaned' THEN NULL
      ELSE payload
    END,
    lease_id = NULL,
    lease_until = NULL,
    last_error = left(p_error, 80),
    attempts = CASE
      WHEN p_error = 'connection_orphaned' THEN GREATEST(attempts, 10)
      ELSE attempts
    END,
    retry_at = CASE
      WHEN p_error IS NULL OR p_error = 'connection_orphaned' THEN retry_at
      ELSE clock_timestamp() + least(
        interval '30 minutes',
        interval '30 seconds' * power(2, attempts)
      )
    END
  WHERE id = p_id
    AND lease_id = p_lease
    AND lease_until > clock_timestamp();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Delivery lease changed' USING ERRCODE = '42501';
  END IF;
END;
$$;

UPDATE public.whatsapp_coexistence_events AS e
SET
  processed_at = clock_timestamp(),
  payload = NULL,
  lease_id = NULL,
  lease_until = NULL,
  last_error = 'orphan_no_connection',
  attempts = 10
WHERE e.event_kind = 'delivery'
  AND e.processed_at IS NULL
  AND coalesce(
    e.payload #>> '{entry,0,changes,0,value,metadata,phone_number_id}',
  ''
  ) <> ''
  AND NOT EXISTS (
    SELECT 1
    FROM public.whatsapp_config AS c
    WHERE c.phone_number_id = e.payload #>> '{entry,0,changes,0,value,metadata,phone_number_id}'
  );

UPDATE public.pms_webhook_events
SET
  status = 'received',
  retryable = false,
  processing_started_at = NULL,
  next_attempt_at = NULL,
  attempt_count = 0,
  error_message = NULL
WHERE status = 'failed'
  AND retryable = true
  AND event_type = 'reservation.confirmed'
  AND attempt_count < 5;

CREATE OR REPLACE FUNCTION public.ensure_coexistence_person(
  p_account uuid,
  p_user uuid,
  p_peer text,
  p_name text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  person uuid;
BEGIN
  IF p_peer ~ '^[1-9][0-9]{6,14}$' THEN
    INSERT INTO public.contacts (account_id, user_id, phone, name)
    VALUES (
      p_account,
      p_user,
      p_peer,
      coalesce(nullif(btrim(p_name), ''), p_peer)
    )
    ON CONFLICT (account_id, phone_normalized)
    WHERE phone_normalized <> ''
    DO NOTHING;
    SELECT c.id
    INTO person
    FROM public.contacts AS c
    WHERE c.account_id = p_account
      AND c.phone_normalized = p_peer
    FOR UPDATE;
  ELSIF p_peer ~ '^[A-Za-z]{2}\.(?:ENT\.)?[A-Za-z0-9]{4,}$' THEN
    INSERT INTO public.contacts (account_id, user_id, phone, name, wa_user_id)
    VALUES (
      p_account,
      p_user,
      '',
      coalesce(nullif(btrim(p_name), ''), p_peer),
      p_peer
    )
    ON CONFLICT (account_id, wa_user_id)
    WHERE wa_user_id IS NOT NULL
    DO NOTHING;
    SELECT c.id
    INTO person
    FROM public.contacts AS c
    WHERE c.account_id = p_account
      AND c.wa_user_id = p_peer
    FOR UPDATE;
  ELSE
    RAISE EXCEPTION 'Invalid identity';
  END IF;
  IF person IS NULL THEN
    RAISE EXCEPTION 'Contact unavailable';
  END IF;
  RETURN person;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_coexistence_person(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_coexistence_person(uuid, uuid, text, text)
  TO service_role;


CREATE OR REPLACE FUNCTION public.process_whatsapp_coexistence_event(p_limit integer DEFAULT 1,p_max_priority integer DEFAULT 3)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE e public.whatsapp_coexistence_events; c public.whatsapp_config; r jsonb; person uuid; conv uuid; msg uuid;
  peer text; at_time timestamptz; source jsonb; old_source jsonb; progress integer; row_count integer; processed boolean := false; batch integer;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 25 OR p_max_priority IS NULL OR p_max_priority NOT BETWEEN 0 AND 3 THEN RAISE EXCEPTION 'Invalid batch limit'; END IF;
  FOR batch IN 1..p_limit LOOP
    SELECT * INTO e FROM public.whatsapp_coexistence_events WHERE event_kind='coexistence' AND processed_at IS NULL AND retry_at<=clock_timestamp()
      AND attempts<10 AND priority<=p_max_priority ORDER BY priority,retry_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
    IF NOT FOUND THEN RETURN processed; END IF;
    -- All data writes AND receipt completion are one transaction. SKIP LOCKED
    -- allows overlapping wake-ups. Subtransaction rolls back a failed batch.
    BEGIN
      -- Do not wait on another worker holding a different connection: a bounded
      -- multi-receipt transaction must not build a cycle of connection locks.
      SELECT * INTO c FROM public.whatsapp_config WHERE id=e.connection_id AND account_id=e.account_id FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        UPDATE public.whatsapp_coexistence_events SET retry_at=clock_timestamp()+interval '1 second' WHERE id=e.id;
        CONTINUE;
      END IF;
      IF c.onboarding_metadata->>'onboarding_mode' IS DISTINCT FROM 'coexistence' OR
        (e.onboarding_epoch IS NOT NULL AND e.onboarding_epoch IS DISTINCT FROM c.coexistence_state->>'onboarded_at') THEN
        UPDATE public.whatsapp_coexistence_events SET processed_at=clock_timestamp(),records='[]',last_error='stale_onboarding' WHERE id=e.id;
        processed := true; CONTINUE;
      END IF;
      FOR r IN SELECT value FROM jsonb_array_elements(e.records) LOOP
        IF r->>'kind'='lifecycle' THEN
          at_time := (r->>'at')::timestamptz;
          IF at_time < coalesce((c.coexistence_state->>'onboarded_at')::timestamptz,'-infinity') THEN CONTINUE; END IF;
          IF nullif(r->>'phone','') IS NOT NULL AND regexp_replace(coalesce(c.onboarding_metadata->>'display_phone_number',''),'\D','','g') IS DISTINCT FROM r->>'phone' THEN CONTINUE; END IF;
          IF at_time<=coalesce((c.coexistence_state->>'lifecycle_at')::timestamptz,'-infinity') THEN CONTINUE; END IF;
          UPDATE public.whatsapp_config SET status=CASE WHEN r->>'event'='ACCOUNT_RECONNECTED' THEN 'connected' ELSE 'disconnected' END,
            coexistence_state=coexistence_state || jsonb_build_object('lifecycle_at',at_time,'lifecycle_event',r->>'event','disconnection',r->'disconnection'),
            last_registration_error=CASE WHEN r->>'event'='ACCOUNT_RECONNECTED' THEN NULL ELSE 'WhatsApp Business app connection is offboarded. Check Business Platform settings in the app.' END
            WHERE id=c.id;
          SELECT * INTO c FROM public.whatsapp_config WHERE id=c.id;
          CONTINUE;
        END IF;
        IF r->>'kind'='progress' THEN
          progress := greatest(coalesce((c.coexistence_state->'history'->>'progress')::integer,0),coalesce((r->>'progress')::integer,0));
          source := coalesce(c.coexistence_state->'history','{}') || jsonb_build_object('progress',progress,
            'state',CASE WHEN c.coexistence_state->'history'->>'state' IN ('declined','failed') THEN c.coexistence_state->'history'->>'state'
              WHEN (r->>'denied')::boolean THEN 'declined' WHEN (r->>'error')::boolean THEN 'partial' ELSE 'syncing' END);
          -- Keep chunk identities without depending on delivery ordering.
          IF r ? 'phase' AND r ? 'chunk_order' THEN source := source || jsonb_build_object('chunks',coalesce(source->'chunks','{}') || jsonb_build_object((r->>'phase') || ':' || (r->>'chunk_order'),true)); END IF;
          UPDATE public.whatsapp_config SET coexistence_state=jsonb_set(coexistence_state,'{history}',source) WHERE id=c.id;
          SELECT * INTO c FROM public.whatsapp_config WHERE id=c.id;
          CONTINUE;
        END IF;
        peer := r->>'peer'; at_time := (r->>'at')::timestamptz;
        IF at_time IS NULL OR peer IS NULL OR (peer !~ '^[1-9]\d{6,14}$' AND peer !~ '^[A-Za-z]{2}\.(?:ENT\.)?[A-Za-z0-9]{4,}$') THEN RAISE EXCEPTION 'Invalid identity'; END IF;
        IF r->>'kind'='message_update' THEN
          SELECT m.id,m.coexistence_metadata INTO msg,old_source FROM public.messages m JOIN public.conversations v ON v.id=m.conversation_id
            JOIN public.contacts p ON p.id=v.contact_id
            WHERE v.account_id=c.account_id AND v.whatsapp_config_id=c.id
              AND (p.phone_normalized = peer OR p.wa_user_id = peer)
              AND m.message_id=r->>'original_id';
          IF msg IS NULL THEN RAISE EXCEPTION 'App update awaiting original'; END IF;
          IF at_time<=coalesce((old_source->>'app_updated_at')::timestamptz,'-infinity') OR old_source->>'revoked'='true' THEN CONTINUE; END IF;
          UPDATE public.messages SET content_type=CASE WHEN (r->>'revoked')::boolean THEN 'text' ELSE content_type END,
            content_text=CASE WHEN (r->>'revoked')::boolean THEN '[Message deleted in WhatsApp]' ELSE coalesce(r->>'text',content_text) END,
            media_url=CASE WHEN (r->>'revoked')::boolean THEN NULL ELSE media_url END,
            coexistence_metadata=coalesce(coexistence_metadata,'{}')||jsonb_build_object('app_updated_at',at_time,'revoked',r->'revoked','edited',NOT (r->>'revoked')::boolean,'placeholder',false) WHERE id=msg;
          UPDATE public.conversations v SET last_message_text=m.content_text FROM public.messages m
            WHERE m.id=msg AND v.id=m.conversation_id AND v.last_message_at=m.created_at;
          CONTINUE;
        END IF;
        IF (r->>'media_only')::boolean THEN
          -- Look up through the canonical connection and workspace. A media update
          -- may precede its placeholder; retry later rather than creating a wrong thread.
          SELECT m.id INTO msg FROM public.messages m JOIN public.conversations v ON v.id=m.conversation_id
            WHERE v.account_id=c.account_id AND v.whatsapp_config_id=c.id AND m.message_id=r->>'id';
          IF msg IS NULL THEN RAISE EXCEPTION 'History media awaiting message'; END IF;
          UPDATE public.messages SET content_type=r->>'type',content_text=r->>'text',media_url=CASE WHEN nullif(r->>'media_id','') IS NOT NULL THEN '/api/whatsapp/media/' || (r->>'media_id') || '?whatsapp_config_id=' || c.id::text ELSE media_url END,media_type=r->>'mime_type',
            coexistence_metadata=coalesce(coexistence_metadata,'{}') || jsonb_build_object('placeholder',false,'media_id',r->'media_id','filename',coalesce(nullif(r->'filename','null'),coexistence_metadata->'filename')) WHERE id=msg AND coexistence_metadata->>'revoked' IS DISTINCT FROM 'true';
          CONTINUE;
        END IF;
        person := public.ensure_coexistence_person(
          c.account_id,
          c.user_id,
          peer,
          coalesce(nullif(r->>'name',''), peer)
        );
        SELECT smb_app_contacts->c.id::text INTO old_source FROM public.contacts WHERE id=person FOR UPDATE;
        IF r->>'kind'='contact' THEN
          IF at_time<=coalesce((old_source->>'at')::timestamptz,'-infinity') THEN CONTINUE; END IF;
          -- Preserve CRM contacts and their history when the phone address book removes
          -- a contact; only the app-origin relationship is removed.
          source := jsonb_build_object('at',at_time,'removed',r->'removed','name',r->'name');
          UPDATE public.contacts SET smb_app_contacts=jsonb_set(smb_app_contacts,ARRAY[c.id::text],source),
            name=CASE WHEN coalesce(name,'') IN ('',peer,coalesce(old_source->>'name','')) AND NOT (r->>'removed')::boolean THEN coalesce(nullif(r->>'name',''),name) ELSE name END
            WHERE id=person AND account_id=c.account_id;
          UPDATE public.whatsapp_config SET coexistence_state=jsonb_set(coexistence_state,'{smb_app_state_sync}',
            coalesce(coexistence_state->'smb_app_state_sync','{}') || jsonb_build_object('data_received',true,
              'state',CASE WHEN coexistence_state->'smb_app_state_sync'->>'state' IN ('complete','declined','failed') THEN coexistence_state->'smb_app_state_sync'->>'state' ELSE 'received' END)) WHERE id=c.id;
          CONTINUE;
        END IF;
        INSERT INTO public.conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES(c.account_id,c.user_id,person,c.id)
          ON CONFLICT (account_id,contact_id,whatsapp_config_id) WHERE whatsapp_config_id IS NOT NULL DO NOTHING;
        SELECT id INTO conv FROM public.conversations WHERE account_id=c.account_id AND contact_id=person AND whatsapp_config_id=c.id;
        INSERT INTO public.messages(conversation_id,sender_type,content_type,content_text,media_url,media_type,message_id,status,created_at,coexistence_metadata,interactive_reply_id,reply_to_message_id)
          VALUES(conv,CASE WHEN (r->>'outbound')::boolean THEN 'agent' ELSE 'customer' END,r->>'type',r->>'text',CASE WHEN nullif(r->>'media_id','') IS NOT NULL THEN '/api/whatsapp/media/' || (r->>'media_id') || '?whatsapp_config_id=' || c.id::text ELSE NULL END,r->>'mime_type',r->>'id',r->>'status',at_time,
            jsonb_build_object('history',r->'history','placeholder',r->'placeholder','media_id',r->'media_id','context',r->'context','location',r->'location','interactive',r->'interactive','filename',r->'filename'),r->>'interactive_reply_id',(SELECT id FROM public.messages WHERE conversation_id=conv AND message_id=r->'context'->>'id'))
          ON CONFLICT (conversation_id,message_id) DO UPDATE SET content_type=excluded.content_type,content_text=excluded.content_text,media_type=excluded.media_type,media_url=excluded.media_url,coexistence_metadata=excluded.coexistence_metadata
            WHERE messages.coexistence_metadata->>'revoked' IS DISTINCT FROM 'true' AND messages.coexistence_metadata->>'placeholder'='true' AND excluded.coexistence_metadata->>'placeholder'='false';
        GET DIAGNOSTICS row_count = ROW_COUNT;
        UPDATE public.messages child SET reply_to_message_id=parent.id FROM public.messages parent
          WHERE child.conversation_id=conv AND parent.conversation_id=conv AND parent.message_id=child.coexistence_metadata->'context'->>'id'
          AND child.reply_to_message_id IS NULL AND child.coexistence_metadata->'context'->>'id' IS NOT NULL AND parent.message_id=r->>'id';
        IF row_count>0 THEN
          -- Imported old chunks never replace a newer live inbox summary or bump unread.
          UPDATE public.conversations SET last_message_at=at_time,last_message_text=r->>'text'
            WHERE id=conv AND (last_message_at IS NULL OR last_message_at<at_time);
        END IF;
      END LOOP;
      UPDATE public.whatsapp_coexistence_events SET processed_at=clock_timestamp(),records='[]',last_error=NULL WHERE id=e.id;
      IF c.coexistence_state->'history'->>'progress'='100' AND c.coexistence_state->'history'->>'state' NOT IN ('declined','failed')
        AND NOT EXISTS(SELECT 1 FROM public.whatsapp_coexistence_events WHERE connection_id=c.id AND event_kind='coexistence'
          AND priority=3 AND processed_at IS NULL AND onboarding_epoch IS NOT DISTINCT FROM c.coexistence_state->>'onboarded_at') THEN
        UPDATE public.whatsapp_config SET coexistence_state=jsonb_set(coexistence_state,'{history,state}','"complete"') WHERE id=c.id;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- Store only a bounded SQLSTATE, never contact/message contents or credentials.
      UPDATE public.whatsapp_coexistence_events SET attempts=attempts+1,last_error=SQLSTATE,
        retry_at=clock_timestamp()+least(interval '30 minutes',interval '30 seconds'*power(2,attempts)) WHERE id=e.id;
    END;
    processed := true;
  END LOOP;
  RETURN processed;
END $$;
COMMIT;
