import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import { findOrCreateConversationRow } from './resolve-conversation';
import { templateContentText, templateBodyParams } from './template-body';
import type { SendTimeParams } from './template-send-builder';
import type { MessageTemplate } from '@/types';
import type { SendTemplateMessageArgs } from './meta-api';

export function broadcastTemplateContent(
  template: MessageTemplate | null,
  params: string[],
  messageParams?: SendTimeParams,
  payload?: SendTemplateMessageArgs['templatePayload']
): string | null {
  const body = payload?.components?.find(
    (component) => component.type === 'body'
  );
  return templateContentText(
    template,
    payload
      ? (body?.parameters ?? []).map((parameter) =>
          parameter.type === 'text' ? parameter.text : ''
        )
      : templateBodyParams(params, messageParams)
  );
}

/** Persist an already accepted send. This function must never call Meta. */
export async function persistBroadcastMessage(
  db: SupabaseClient,
  input: {
    accountId: string;
    connectionId: string;
    contactId: string;
    messageId: string;
    templateName: string;
    contentText: string | null;
  }
): Promise<void> {
  const conversationId = await findOrCreateConversationRow(
    db,
    input.accountId,
    input.contactId,
    await resolveAuditUserId(db, input.accountId),
    input.connectionId
  );
  // Direct inserts fail the agent RLS policy (`sender_id = auth.uid()`),
  // and authenticated UPDATE on messages is revoked. Inbox sends already
  // persist through this SECURITY DEFINER recorder.
  const preview = input.contentText || '[template]';
  const { data, error } = await db.rpc('record_whatsapp_outbound', {
    p_account: input.accountId,
    p_conversation: conversationId,
    p_preview: preview,
    p_message: {
      content_type: 'template',
      content_text: input.contentText,
      template_name: input.templateName,
      message_id: input.messageId,
    },
  });
  if (error || typeof data !== 'string')
    throw new Error('Could not save the accepted broadcast message.');
}
