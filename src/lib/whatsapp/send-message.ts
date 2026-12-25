import { buildTemplateMessageSnapshot } from './template-message-view';
import type { SendTimeParams } from './template-send-builder';
// ============================================================
// Outbound message send — the core that both the dashboard's
// `/api/whatsapp/send` route and the public `/api/v1/messages`
// endpoint call.
//
// Given a conversation and message params, this:
//   1. validates the params for the message type,
//   2. loads the conversation + contact + WhatsApp config,
//   3. sends to Meta (with phone-variant retry + contact auto-fix),
//   4. persists the message + updates the conversation,
//   5. pauses any active Flow run for the contact (agent stepped in).
//
// It is transport-agnostic: it takes a `SupabaseClient` and an
// `accountId` and throws `SendMessageError` on failure. The callers
// own auth, rate-limiting, body parsing, and mapping the error to
// their respective response shapes (internal `{ error }` vs the v1
// envelope). Behaviour is identical to the original inline route —
// this is a straight extraction so the public endpoint can reuse it
// without duplicating ~250 lines of Meta plumbing.
// ============================================================

import { SendTiming } from './send-timing';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  sendTextMessage,
  sendTemplateMessage,
  sendMediaMessage,
  sendInteractiveButtons,
  sendInteractiveList,
  type MediaKind,
  MetaApiError,
  MetaSendPolicyError,
} from '@/lib/whatsapp/meta-api';
import {
  validateInteractivePayload,
  interactivePayloadPreviewText,
  type InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive';
import { encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import { resolveWhatsAppConnection } from '@/lib/whatsapp/connection-resolver';
import {
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import type { PreparedTemplateMessage } from '@/lib/message-preparation/types';
import type { buildMetaTemplateMessagePayload } from '@/lib/whatsapp/meta-template-payload';
import type { MessageTemplate } from '@/types';
import {
  resolveTemplateRow,
  renderTemplateBody,
  templateBodyParams,
  templateContentText,
} from '@/lib/whatsapp/template-body';
import {
  CONTACT_BLOCKED_CODE,
  CONTACT_BLOCKED_MESSAGE,
  isContactBlocked,
} from '@/lib/contacts/block';

export const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const;
export const VALID_MESSAGE_TYPES = [
  'text',
  'template',
  'interactive',
  ...MEDIA_KINDS,
] as const;

/**
 * Typed failure with a machine `code` and a suggested HTTP `status`.
 * Callers map it to their own response shape (`toErrorResponse` for
 * the dashboard route, the v1 envelope for the public endpoint).
 */
export class SendMessageError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(
    code: string,
    message: string,
    status: number,
    readonly acceptedMessageId?: string,
    readonly failedBeforeMetaRequest = false
  ) {
    super(message);
    this.name = 'SendMessageError';
    this.code = code;
    this.status = status;
  }
}

export interface SendMessageParams {
  /** Trusted request-local instrumentation; never taken from request JSON. */
  timing?: SendTiming;
  conversationId: string;
  whatsappConfigId?: string | null;
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  filename?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  /** Legacy positional body params (only used if messageParams.body unset). */
  templateParams?: string[];
  /** Structured template params (header/body/buttons). */
  templateMessageParams?: unknown;
  /** Structured payload for `messageType === 'interactive'`. */
  interactivePayload?: InteractiveMessagePayload | null;
  replyToMessageId?: string | null;
}

export interface SendMessageResult {
  /** Our `messages.id` (the persisted row). */
  messageId: string;
  /** Meta's `wamid` for the delivered message. */
  whatsappMessageId: string;
  contentText?: string | null;
  templateSnapshot?:
    import('./template-message-view').TemplateMessageSnapshot | null;
}

/**
 * Send a message in an existing conversation and persist it.
 *
 * `db` may be an RLS-scoped user client (dashboard) or the service-
 * role client (public API) — every query is filtered by `accountId`
 * either way, so tenancy holds regardless of which client is passed.
 */
/**
 * Validate the message-shape params (type, required content, caption
 * cap) independently of any DB state, throwing `SendMessageError` on a
 * bad payload. Exported so a caller can reject a malformed request
 * *before* it finds-or-creates a contact/conversation — otherwise an
 * invalid payload leaves an orphan empty conversation behind. The send
 * core calls this too, so validation can't be skipped.
 */
export function validateSendMessageParams(params: {
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  templateName?: string | null;
  templateId?: string;
  interactivePayload?: InteractiveMessagePayload | null;
}): void {
  const {
    messageType,
    contentText,
    mediaUrl,
    templateName,
    interactivePayload,
  } = params;

  if (!messageType) {
    throw new SendMessageError('bad_request', 'message_type is required', 400);
  }

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  if (!(VALID_MESSAGE_TYPES as readonly string[]).includes(messageType)) {
    throw new SendMessageError(
      'bad_request',
      `Unsupported message_type "${messageType}"`,
      400
    );
  }

  if (messageType === 'text' && !contentText) {
    throw new SendMessageError(
      'bad_request',
      'content_text is required for text messages',
      400
    );
  }

  if (messageType === 'template' && !templateName && !params.templateId) {
    throw new SendMessageError(
      'bad_request',
      'template_name is required for template messages',
      400
    );
  }

  // Interactive: validate the full structured payload against Meta's
  // limits up front so a bad payload 400s before we touch Meta.
  if (messageType === 'interactive') {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      throw new SendMessageError('bad_request', result.error, 400);
    }
  }

  if (isMediaKind && !mediaUrl) {
    throw new SendMessageError(
      'bad_request',
      `media_url is required for ${messageType} messages`,
      400
    );
  }

  // Meta caps media captions at 1024 chars (audio carries none).
  if (
    isMediaKind &&
    messageType !== 'audio' &&
    typeof contentText === 'string' &&
    contentText.length > 1024
  ) {
    throw new SendMessageError(
      'bad_request',
      'Caption exceeds the 1024-character limit',
      400
    );
  }
}

export async function sendMessageToConversation(
  db: SupabaseClient,
  accountId: string,
  params: SendMessageParams,
  manualTemplate?: { templateId?: string; reservationId?: string }
): Promise<SendMessageResult> {
  const {
    conversationId,
    whatsappConfigId,
    messageType,
    contentText,
    mediaUrl,
    filename,
    templateName,
    templateLanguage,
    templateParams,
    templateMessageParams,
    interactivePayload,
    replyToMessageId,
  } = params;

  if (!conversationId) {
    throw new SendMessageError(
      'bad_request',
      'conversation_id is required',
      400
    );
  }

  validateSendMessageParams({
    messageType,
    contentText,
    mediaUrl,
    templateName,
    templateId: manualTemplate?.templateId,
    interactivePayload,
  });

  const timing = params.timing ?? new SendTiming();
  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  // Conversation + contact, account-scoped.
  const { data: conversation, error: convError } = await timing.measure(
    'conversation',
    async () =>
      await db
        .from('conversations')
        .select('*, contact:contacts(*)')
        .eq('id', conversationId)
        .eq('account_id', accountId)
        .single()
  );

  if (convError || !conversation) {
    throw new SendMessageError('not_found', 'Conversation not found', 404);
  }

  const contact = conversation.contact;
  if (isContactBlocked(contact)) {
    throw new SendMessageError(
      CONTACT_BLOCKED_CODE,
      CONTACT_BLOCKED_MESSAGE,
      403
    );
  }

  // A contact is addressable by phone number OR by business-scoped user
  // ID. Meta withholds the phone number for a customer who has adopted
  // a WhatsApp username, so those contacts carry only a BSUID and are
  // reached through Meta's `recipient` field instead of `to` (issue
  // #519). Phone stays preferred when we have one: only it supports the
  // trunk-prefix variant retry below.
  const resolvedTarget = resolveContactSendTarget(contact);
  if (!resolvedTarget) {
    throw new SendMessageError(
      'bad_request',
      contact?.phone
        ? 'Invalid phone number format'
        : 'Contact has no phone number or WhatsApp user ID',
      400
    );
  }
  const sendTarget = resolvedTarget.target;
  const hasValidPhone = resolvedTarget.isPhone;
  const sanitizedPhone = hasValidPhone ? sendTarget : '';

  const config = await timing
    .measure('connection', () =>
      resolveWhatsAppConnection(db, {
        accountId,
        connectionId: whatsappConfigId || conversation.whatsapp_config_id,
      })
    )
    .catch((error: unknown) => {
      const message =
        error instanceof Error ? error.message : 'WhatsApp not configured';
      throw new SendMessageError('whatsapp_not_configured', message, 400);
    });
  const accessToken = config.accessToken;

  // Self-heal legacy CBC ciphertexts. Fire-and-forget; idempotent.
  if (isLegacyFormat(config.encryptedAccessToken)) {
    void db
      .from('whatsapp_config')
      .update({ access_token: encrypt(accessToken) })
      .eq('id', config.id)
      .then(({ error }: { error: { message: string } | null }) => {
        if (error) {
          console.warn(
            '[send-message] access_token GCM upgrade failed:',
            error.message
          );
        }
      });
  }

  const preparationStarted = performance.now();

  // Resolve the reply target to its Meta message_id. The parent must
  // belong to this same conversation — otherwise a caller could quote
  // messages they can't see by guessing UUIDs.
  let contextMessageId: string | undefined;
  if (replyToMessageId) {
    const { data: parent, error: parentError } = await db
      .from('messages')
      .select('message_id, conversation_id')
      .eq('id', replyToMessageId)
      .eq('conversation_id', conversationId)
      .maybeSingle();

    if (parentError || !parent) {
      throw new SendMessageError(
        'bad_request',
        'reply_to_message_id not found in this conversation',
        400
      );
    }
    if (!parent.message_id) {
      console.warn(
        '[send-message] reply target has no Meta message_id; sending without context'
      );
    } else {
      contextMessageId = parent.message_id;
    }
  }

  // Template row — needed for the send-builder's header + button
  // components AND for the body we persist. The lookup tolerates the
  // en / en_US split so a caller that omits the language still resolves
  // a row (see resolveTemplateRow).
  let templateRow: MessageTemplate | null = null;
  let sendLanguage = templateLanguage || 'en_US';
  let sendTemplateName = templateName;
  let prepared: PreparedTemplateMessage | undefined;
  let templatePayload:
    ReturnType<typeof buildMetaTemplateMessagePayload> | undefined;
  if (messageType === 'template' && manualTemplate?.templateId) {
    const { data, error } = await db
      .from('message_templates')
      .select('*')
      .eq('id', manualTemplate.templateId)
      .eq('account_id', accountId)
      .eq('whatsapp_config_id', config.id)
      .maybeSingle();
    if (error || !data)
      throw new SendMessageError(
        'template_not_found',
        'This template is not available for this conversation.',
        404
      );
    templateRow = data as MessageTemplate;
    sendTemplateName = templateRow.name;
    sendLanguage = templateRow.language || 'en_US';
  } else if (messageType === 'template' && templateName) {
    const resolved = await resolveTemplateRow(
      db,
      accountId,
      templateName,
      templateLanguage,
      config.id
    );
    if (resolved.malformed) {
      throw new SendMessageError(
        'template_malformed',
        'Template row is malformed locally — run "Sync from Meta" in Settings to repair it.',
        500
      );
    }
    templateRow = resolved.row;
    sendLanguage = resolved.language;
  }

  if (
    messageType === 'template' &&
    manualTemplate &&
    templateRow?.variable_configuration_status === 'configured'
  ) {
    if (
      contact.account_id !== accountId ||
      contact.id !== conversation.contact_id
    )
      throw new SendMessageError(
        'not_found',
        'Conversation contact is unavailable for this workspace.',
        404
      );
    const { prepareTemplateMessage } =
      await import('@/lib/message-preparation/prepare-template-message');
    const { buildMetaTemplateMessagePayload } =
      await import('@/lib/whatsapp/meta-template-payload');
    prepared = await prepareTemplateMessage({
      accountId,
      templateId: templateRow.id,
      context: {
        contactId: conversation.contact.id,
        reservationId: manualTemplate.reservationId,
      },
    });
    if (prepared.template.connectionId !== config.id)
      throw new SendMessageError(
        'template_connection_invalid',
        'This template belongs to a different WhatsApp connection.',
        400
      );
    templatePayload = buildMetaTemplateMessagePayload(prepared);
    sendTemplateName = prepared.template.name;
    sendLanguage = prepared.template.language;
  }

  const templateSnapshot =
    messageType === 'template' && (prepared || templateRow)
      ? buildTemplateMessageSnapshot(
          prepared?.template ?? templateRow!,
          templatePayload?.components,
          templateMessageParams as SendTimeParams | undefined
        )
      : null;
  timing.record('preparation', performance.now() - preparationStarted);
  const attempt = async (phone: string): Promise<string> => {
    if (messageType === 'template') {
      const result = await sendTemplateMessage({
        phoneNumberId: config.phoneNumberId,
        accessToken,
        to: phone,
        templateName: sendTemplateName!,
        language: sendLanguage,
        template: prepared ? undefined : (templateRow ?? undefined),
        messageParams: prepared
          ? undefined
          : (templateMessageParams ?? undefined),
        params: prepared ? undefined : templateParams || [],
        contextMessageId,
        templatePayload,
      });
      return result.messageId;
    }
    if (isMediaKind) {
      const result = await sendMediaMessage({
        phoneNumberId: config.phoneNumberId,
        accessToken,
        to: phone,
        kind: messageType as MediaKind,
        link: mediaUrl!,
        caption: contentText || undefined,
        filename: filename || undefined,
        contextMessageId,
      });
      return result.messageId;
    }
    if (messageType === 'interactive') {
      const p = interactivePayload!;
      if (p.kind === 'buttons') {
        const result = await sendInteractiveButtons({
          phoneNumberId: config.phoneNumberId,
          accessToken,
          to: phone,
          bodyText: p.body,
          headerText: p.header || undefined,
          footerText: p.footer || undefined,
          buttons: p.buttons,
          contextMessageId,
        });
        return result.messageId;
      }
      const result = await sendInteractiveList({
        phoneNumberId: config.phoneNumberId,
        accessToken,
        to: phone,
        bodyText: p.body,
        buttonLabel: p.button_label,
        headerText: p.header || undefined,
        footerText: p.footer || undefined,
        sections: p.sections,
        contextMessageId,
      });
      return result.messageId;
    }
    const result = await sendTextMessage({
      phoneNumberId: config.phoneNumberId,
      accessToken,
      to: phone,
      text: contentText!,
      contextMessageId,
      ...(params.timing ? { timing } : {}),
    });
    return result.messageId;
  };

  // Send via Meta — retry across phone-number variants if Meta rejects
  // with "recipient not in allowed list"; persist a working variant
  // back to the contact so the next send goes straight through.
  let waMessageId = '';
  let workingPhone = sendTarget;
  try {
    // Variants only make sense for a phone number — a BSUID is opaque
    // and has exactly one correct form, so it gets a single attempt.
    const variants =
      hasValidPhone && !prepared ? phoneVariants(sanitizedPhone) : [sendTarget];
    let lastError: unknown = null;

    for (const variant of variants) {
      try {
        waMessageId = await timing.measure('provider', () => attempt(variant));
        workingPhone = variant;
        lastError = null;
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!isRecipientNotAllowedError(message)) {
          throw err;
        }
        lastError = err;
        console.warn('[send-message] Recipient variant rejected by Meta.');
      }
    }

    if (lastError) throw lastError;
  } catch (err) {
    if (err instanceof MetaSendPolicyError)
      throw new SendMessageError(
        err.reason === 'disconnected'
          ? 'whatsapp_disconnected'
          : 'rate_limited',
        err.message,
        err.httpStatus,
        undefined,
        Boolean(prepared)
      );
    const message =
      err instanceof Error ? err.message : 'Unknown Meta API error';
    if (
      prepared &&
      (!(err instanceof MetaApiError) ||
        err.httpStatus >= 500 ||
        err.httpStatus === 408)
    )
      throw new SendMessageError(
        'meta_outcome_unknown',
        'WhatsApp delivery could not be confirmed. Check the conversation before sending again.',
        502
      );
    console.error('[send-message] Meta send failed.', {
      code: err instanceof MetaApiError ? err.code : null,
    });
    throw new SendMessageError('meta_error', `Meta API error: ${message}`, 502);
  }

  if (hasValidPhone && workingPhone !== sanitizedPhone) {
    await db
      .from('contacts')
      .update({ phone: workingPhone })
      .eq('id', contact.id);
  }

  // Persist the sent message. Field names MUST match the messages
  // schema (see 001_initial_schema.sql).
  // Interactive messages persist the body as content_text (so the
  // conversation-list preview reads sensibly) plus the full structured
  // payload so the thread can re-render the buttons / rows.
  //
  // Templates persist the *substituted* body. The composer pre-renders
  // and posts it as contentText; every other caller (the public API,
  // most importantly) sends none, and storing null there left the
  // Inbox rendering an empty bubble — issue #483.
  const persistedText =
    messageType === 'interactive'
      ? interactivePayload!.body
      : messageType === 'template'
        ? prepared && templatePayload
          ? renderTemplateBody(
              prepared.template.body_text,
              (
                templatePayload.components?.find(
                  (component) => component.type === 'body'
                )?.parameters ?? []
              ).map((parameter) =>
                parameter.type === 'text' ? parameter.text : ''
              )
            )
          : templateContentText(
              templateRow,
              templateBodyParams(templateParams, templateMessageParams),
              contentText
            )
        : (contentText ?? null);

  const acceptedPersistenceFailure = () =>
    new SendMessageError(
      messageType === 'template'
        ? 'meta_accepted_persistence_failed'
        : 'db_error',
      'WhatsApp accepted this message, but it could not be saved. Check the conversation before sending again.',
      500,
      waMessageId
    );
  const lastMessageText =
    messageType === 'interactive'
      ? interactivePayloadPreviewText(interactivePayload!)
      : persistedText || `[${messageType}]`;
  let messageId: string;
  try {
    const { data, error } = await timing.measure(
      'persist',
      async () =>
        await db.rpc('record_whatsapp_outbound', {
          p_account: accountId,
          p_conversation: conversationId,
          p_preview: lastMessageText,
          p_message: {
            content_type: messageType,
            content_text: persistedText,
            media_url:
              templateSnapshot?.header &&
              templateSnapshot.header.type !== 'text'
                ? templateSnapshot.header.url
                : mediaUrl || null,
            template_snapshot: templateSnapshot,
            template_name: sendTemplateName || null,
            interactive_payload:
              messageType === 'interactive' ? interactivePayload : null,
            message_id: waMessageId,
            reply_to_message_id: replyToMessageId || null,
          },
        })
    );
    if (error || typeof data !== 'string') throw acceptedPersistenceFailure();
    messageId = data;
  } catch {
    console.error('[send-message] Could not save accepted message.');
    throw acceptedPersistenceFailure();
  }

  return {
    messageId,
    whatsappMessageId: waMessageId,
    contentText: persistedText,
    templateSnapshot,
  };
}
