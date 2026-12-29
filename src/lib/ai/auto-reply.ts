import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseAdmin } from './admin-client';
import { loadAiConfig } from './config';
import { buildConversationContext, loadCurrentChat } from './context';
import { retrieveKnowledge } from './knowledge';
import { generateReply } from './generate';
import { buildSystemPrompt } from './defaults';
import { buildHandoffSummary } from './handoff';
import { logAiUsage } from './usage';
import { latestUserMessage } from './query';
import { isBookingAgentLiveTarget } from './booking-agent/live-gate';
import { needsNoReply } from './booking-agent/acknowledgement';
import { readTap, type BookingTap } from './booking-agent/cards';
import { alertHost } from './booking-agent/host-alert';
import { closeUnpaid, createPaymentDesk } from './booking-agent/payments';
import { loadBookingPms, type BookingPms } from './booking-agent/pms';
import { rememberBookingLink } from './booking-agent/website-bookings';
import { runBookingAgent } from './booking-agent/run';
import { answerTap } from './booking-agent/taps';
import type { AiConfig, ChatMessage, GenerateResult } from './types';
import {
  engineSendBookingMessage,
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send';
import { MetaApiError, sendTypingIndicator } from '@/lib/whatsapp/meta-api';
import { isContactBlocked } from '@/lib/contacts/block';

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string;
  conversationId: string;
  contactId: string;
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string;
  /** Meta's wamid of the customer message we're replying to. When set,
   *  a typing indicator (which also marks it read) is shown while the
   *  reply is generated. Optional so older callers keep working. */
  inboundMessageId?: string;
  /** Set when the guest tapped a button instead of typing. */
  interactiveReplyId?: string;
}

/** The queue's last check before WhatsApp is called: 'send', or why not. */
type BeginSend = (
  maxReplies: number
) => Promise<'send' | 'newer' | 'stopped' | 'cap'>;

/** Cheap check before a reply is queued, so chats without AI cost nothing more. */
export async function wantsAiReply(
  db: SupabaseClient,
  args: Pick<DispatchArgs, 'accountId' | 'contactId' | 'interactiveReplyId'> & {
    /** A voice note, photo or file without any words. */
    attachmentOnly?: boolean;
  }
): Promise<{ hostFirst: boolean } | null> {
  const { data: contact, error } = await db
    .from('contacts')
    .select('id, phone')
    .eq('id', args.contactId)
    .eq('account_id', args.accountId)
    .maybeSingle();
  if (error) throw error;
  const liveBooking = isBookingAgentLiveTarget({
    accountId: args.accountId,
    phone: contact?.phone,
  });
  // Taps on our booking buttons are answered by code. Other taps belong to flows.
  if (
    args.interactiveReplyId &&
    (!liveBooking || !readTap(args.interactiveReplyId))
  )
    return null;
  if (liveBooking) return { hostFirst: true };
  if (args.attachmentOnly) return null;
  const { data: config, error: configError } = await db
    .from('ai_configs')
    .select('auto_reply_enabled')
    .eq('account_id', args.accountId)
    .eq('is_active', true)
    .maybeSingle();
  if (configError) throw configError;
  return config?.auto_reply_enabled ? { hostFirst: false } : null;
}

/**
 * Writes and sends the AI reply for one chat. Called by the reply queue, which retries when
 * this throws. Returns 'cap' when the reply limit leaves a guest without an answer.
 *
 * It stays quiet ('done') when:
 *   - AI off / auto-reply disabled for the account
 *     (an allowlisted booking-agent test phone may still run)
 *   - a human agent is assigned or replied, or the AI was paused in this chat
 *   - a message-level automation answers for the account
 *   - there's nothing to reply to
 */
export async function answerGuest(
  args: DispatchArgs,
  beginSend: BeginSend
): Promise<'done' | 'cap'> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
    interactiveReplyId,
  } = args;

  const db = supabaseAdmin();

  const { data: blockedContact, error: contactErr } = await db
    .from('contacts')
    .select('id, blocked_at, phone')
    .eq('id', contactId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (contactErr) throw contactErr;
  if (!blockedContact || isContactBlocked(blockedContact)) return 'done';

  const liveBooking = isBookingAgentLiveTarget({
    accountId,
    phone: blockedContact?.phone,
  });

  // Taps on our booking buttons are answered by code. Other taps belong to flows.
  const tap = readTap(interactiveReplyId);
  if (interactiveReplyId && (!tap || !liveBooking)) return 'done';

  const config = await loadAiConfig(db, accountId);
  // Allowlisted test guests can use the booking agent while the
  // account auto-reply switch stays off for everyone else.
  if (!config || (!config.autoReplyEnabled && !liveBooking)) return 'done';

  // Deterministic, user-configured responders win over the LLM — the
  // caller already excludes messages a Flow consumed. Message-level
  // automations (`new_message_received` / `keyword_match`) are
  // dispatched independently for this same inbound and may send their
  // own reply, so if the account has any active one we stand down to
  // avoid double-texting the customer. (Relationship triggers like
  // `first_inbound_message` don't count — they're not per-message
  // auto-responders.)
  const { data: autoResponders, error: automationErr } = await db
    .from('automations')
    .select('id')
    .eq('account_id', accountId)
    .eq('is_active', true)
    .in('trigger_type', ['new_message_received', 'keyword_match'])
    .limit(1);
  if (automationErr) throw automationErr;
  if (autoResponders.length > 0) return 'done';

  const { data: conv, error: convErr } = await db
    .from('conversations')
    .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
    .eq('id', conversationId)
    .maybeSingle();
  if (convErr) throw convErr;
  if (!conv) return 'done';
  if (conv.assigned_agent_id) return 'done'; // a human owns this thread
  if (conv.ai_autoreply_disabled) return 'done'; // handed off / turned off here

  // The booking agent sees only the current chat, and a guest who returns
  // after a day of silence gets a new reply budget.
  const chat = liveBooking ? await loadCurrentChat(db, conversationId) : null;
  if (chat?.isNewChat && conv.ai_reply_count > 0) {
    const { error: resetErr } = await db
      .from('conversations')
      .update({ ai_reply_count: 0 })
      .eq('id', conversationId)
      // Leave it alone if another message changed it meanwhile.
      .eq('ai_reply_count', conv.ai_reply_count);
    if (resetErr) throw resetErr;
    conv.ai_reply_count = 0;
  }

  const messages = withGuestLast(
    chat?.messages ?? (await buildConversationContext(db, conversationId))
  );
  if (messages.length === 0) return 'done';
  if (liveBooking && !tap && needsNoReply(messages)) return 'done';

  // Checked again when the reply is sent. A tap costs no AI call, so it has no limit.
  if (!tap && conv.ai_reply_count >= config.autoReplyMaxPerConversation)
    return 'cap';

  // Every gate has passed — we're committed to attempting a reply, so
  // show the customer "typing…" (and mark their message read) while the
  // retrieval + LLM round trips run. Meta clears the indicator after
  // 25 s or when our reply lands, whichever is first, so there's
  // nothing to undo on the handoff / no-text path. Strictly
  // best-effort: a failed indicator must never cost us the reply.
  if (inboundMessageId) {
    await showTypingIndicator(db, accountId, inboundMessageId, conversationId);
  }

  const guestPhone = blockedContact?.phone;
  const openDesk = (pms: BookingPms) =>
    guestPhone
      ? createPaymentDesk(db, pms, {
          accountId,
          conversationId,
          contactId,
          userId: configOwnerUserId,
          phone: guestPhone,
        })
      : undefined;
  const generated = tap
    ? await generateTapReply(db, accountId, messages, tap, openDesk)
    : await generateAutoReply({
        db,
        accountId,
        config,
        messages,
        // Ground the reply in the account's knowledge base (best-effort).
        knowledge: await retrieveKnowledge(
          db,
          accountId,
          config,
          latestUserMessage(messages)
        ),
        liveBooking,
        openDesk,
      });
  if (!generated) return 'done';
  const { text, message, fallback, handoff, usage, hostQuestion } = generated;
  // A payment request the guest never receives must not block the next one.
  const discard = async () => {
    if (message?.kind === 'payment')
      await closeUnpaid(db, message.payment.reference);
  };

  // Record token spend on the account's BYO key. Fire-and-forget so it
  // never adds latency to the customer-facing send: `logAiUsage`
  // swallows its own errors, so the floating promise can't reject.
  // Logged regardless of handoff — the provider call happened either
  // way.
  if (!tap)
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    });

  if (handoff || !text) {
    // The model can't (or shouldn't) answer — stop auto-replying on
    // this thread and hand it to a human. We (a) pause the bot here
    // (sticky until re-enabled), (b) route the conversation to the
    // configured handoff agent — null leaves it in the shared queue —
    // (c) leave a short internal note so whoever picks it up has
    // context, and (d) alert the owners and admins. Assigning fires the `on_conversation_assigned` trigger,
    // which notifies the agent.
    const summary = buildHandoffSummary({
      messages,
      replyCount: conv.ai_reply_count ?? 0,
    });
    const { data: paused, error: pauseErr } = await db
      .from('conversations')
      .update({
        ai_autoreply_disabled: true,
        ai_quiet_since: null,
        ai_handoff_summary: summary,
      })
      .eq('id', conversationId)
      // The host may have answered while the model was thinking.
      .eq('ai_autoreply_disabled', false)
      .select('id');
    if (pauseErr) throw pauseErr;
    // Only set the assignee when a target is configured AND the thread
    // isn't already owned — never stomp an existing human assignment.
    if (config.handoffAgentId) {
      await db
        .from('conversations')
        .update({ assigned_agent_id: config.handoffAgentId })
        .eq('id', conversationId)
        .is('assigned_agent_id', null);
    }
    if (paused?.length)
      await alertHost(db, {
        kind: 'guest_waiting',
        accountId,
        conversationId,
        contactId,
        body: summary,
      });
    return 'done';
  }

  let begin: Awaited<ReturnType<BeginSend>>;
  try {
    begin = await beginSend(config.autoReplyMaxPerConversation);
  } catch (err) {
    await discard();
    throw err;
  }
  if (begin !== 'send') {
    await discard();
    return begin === 'cap' ? 'cap' : 'done';
  }

  const target = {
    accountId,
    userId: configOwnerUserId,
    conversationId,
    contactId,
    text,
  };
  // Only after the guest has the reply, so a repeated attempt cannot alert twice.
  const tellHost = async () => {
    if (hostQuestion)
      await alertHost(db, {
        kind: 'guest_waiting',
        accountId,
        conversationId,
        contactId,
        body: `The AI needs your answer: ${hostQuestion}`,
      });
  };
  if (message) {
    try {
      await engineSendBookingMessage({ ...target, payload: message });
      await tellHost();
      return 'done';
    } catch (err) {
      // Only when WhatsApp refused it. Any other error may mean it was delivered.
      if (!(err instanceof MetaApiError)) throw err;
      console.warn(
        `[ai auto-reply] WhatsApp refused the ${message.kind} message, sending text:`,
        err.message
      );
      await discard();
      target.text = fallback ?? text;
    }
  }
  await engineSendText({ ...target, aiGenerated: true });
  await tellHost();
  if (liveBooking)
    try {
      await rememberBookingLink(db, target, target.text);
    } catch (err) {
      // The guest has the reply, so this must not count as a failed one.
      console.error('[ai auto-reply] booking link was not saved:', err);
    }
  return 'done';
}

type OpenDesk = (
  pms: BookingPms
) => ReturnType<typeof createPaymentDesk> | undefined;

async function generateTapReply(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  messages: ChatMessage[],
  tap: BookingTap,
  openDesk: OpenDesk
): Promise<GenerateResult | null> {
  const pms = await loadBookingPms(db, accountId);
  return pms && answerTap(pms, messages, tap, openDesk(pms));
}

async function generateAutoReply(args: {
  db: ReturnType<typeof supabaseAdmin>;
  accountId: string;
  config: AiConfig;
  messages: ChatMessage[];
  knowledge: string[];
  liveBooking: boolean;
  openDesk: OpenDesk;
}): Promise<GenerateResult | null> {
  const { db, accountId, config, messages, knowledge, liveBooking, openDesk } =
    args;

  if (liveBooking) {
    const pms = await loadBookingPms(db, accountId);
    if (pms) {
      return await runBookingAgent({
        config,
        pms,
        messages,
        knowledge,
        desk: openDesk(pms),
      });
    }
    // Test phone, but this workspace has no bookable PMS rooms.
    // Keep the account auto-reply switch in charge of the generic bot.
    if (!config.autoReplyEnabled) return null;
  }

  const systemPrompt = buildSystemPrompt({
    userPrompt: config.systemPrompt,
    mode: 'auto_reply',
    knowledge,
  });
  return generateReply({
    config,
    systemPrompt,
    messages,
  });
}

/**
 * The guest wrote while an earlier answer was on its way: that message is still the one to
 * answer, and AI providers refuse a chat that ends with our own words.
 */
function withGuestLast(messages: ChatMessage[]): ChatMessage[] {
  const last = messages.findLastIndex((m) => m.role === 'user');
  if (last < 0 || last === messages.length - 1) return messages;
  return [...messages.filter((_, i) => i !== last), messages[last]];
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  inboundMessageId: string,
  conversationId: string
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      db,
      accountId,
      conversationId
    );
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    });
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', err);
  }
}
