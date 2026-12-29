import { PAYMENT_BUBBLE_TEXT } from './booking-agent/payment-bubble';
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
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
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

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *     (an allowlisted booking-agent test phone may still run)
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs
): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
    interactiveReplyId,
  } = args;

  try {
    const db = supabaseAdmin();

    const { data: blockedContact } = await db
      .from('contacts')
      .select('id, blocked_at, phone')
      .eq('id', contactId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (isContactBlocked(blockedContact)) return;

    const liveBooking = isBookingAgentLiveTarget({
      accountId,
      phone: blockedContact?.phone,
    });

    // Taps on our booking buttons are answered by code. Other taps belong to flows.
    const tap = readTap(interactiveReplyId);
    if (interactiveReplyId && (!tap || !liveBooking)) return;

    const config = await loadAiConfig(db, accountId);
    // Allowlisted test guests can use the booking agent while the
    // account auto-reply switch stays off for everyone else.
    if (!config || (!config.autoReplyEnabled && !liveBooking)) return;

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1);
    if (autoResponders && autoResponders.length > 0) return;

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
      .eq('id', conversationId)
      .maybeSingle();
    if (convErr || !conv) return;
    if (conv.assigned_agent_id) return; // a human owns this thread
    if (conv.ai_autoreply_disabled) return; // handed off / turned off here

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

    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound).
    // A tap costs no AI call, so it is never blocked by the cap.
    if (!tap && conv.ai_reply_count >= config.autoReplyMaxPerConversation)
      return;

    const messages =
      chat?.messages ?? (await buildConversationContext(db, conversationId));
    if (messages.length === 0) return;
    if (liveBooking && !tap && needsNoReply(messages)) return;

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = tap
      ? null
      : checkRateLimit(
          `ai-autoreply:${accountId}`,
          RATE_LIMITS.aiAutoReplyAccount
        );
    if (acctLimit && !acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`
      );
      return;
    }

    // Every gate has passed — we're committed to attempting a reply, so
    // show the customer "typing…" (and mark their message read) while the
    // retrieval + LLM round trips run. Meta clears the indicator after
    // 25 s or when our reply lands, whichever is first, so there's
    // nothing to undo on the handoff / no-text path. Strictly
    // best-effort: a failed indicator must never cost us the reply.
    if (inboundMessageId) {
      await showTypingIndicator(
        db,
        accountId,
        inboundMessageId,
        conversationId
      );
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
    if (!generated) return;
    const { text, message, fallback, handoff, usage } = generated;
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
      // and (c) leave a short internal note so whoever picks it up has
      // context. Assigning fires the `on_conversation_assigned` trigger,
      // which notifies the agent.
      const summary = buildHandoffSummary({
        messages,
        replyCount: conv.ai_reply_count ?? 0,
      });
      await db
        .from('conversations')
        .update({ ai_autoreply_disabled: true, ai_handoff_summary: summary })
        .eq('id', conversationId);
      // Only set the assignee when a target is configured AND the thread
      // isn't already owned — never stomp an existing human assignment.
      if (config.handoffAgentId) {
        await db
          .from('conversations')
          .update({ assigned_agent_id: config.handoffAgentId })
          .eq('id', conversationId)
          .is('assigned_agent_id', null);
      }
      return;
    }

    if (
      !tap &&
      inboundMessageId &&
      (await hasNewerInbound(db, conversationId, inboundMessageId))
    ) {
      await discard();
      return;
    }

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = tap
      ? { data: true, error: null }
      : await db.rpc('claim_ai_reply_slot', {
          conversation_id: conversationId,
          max_replies: config.autoReplyMaxPerConversation,
        });
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr);
    }
    if (claimErr || claimed !== true) {
      await discard();
      return;
    }

    const target = {
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text,
    };
    if (message) {
      try {
        await engineSendBookingMessage({ ...target, payload: message });
        return;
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
    if (liveBooking) await rememberBookingLink(db, target, target.text);
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err);
  }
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
    try {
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
    } catch (err) {
      console.error('[ai auto-reply] booking agent failed:', err);
      if (!config.autoReplyEnabled) return null;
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
 * A newer message gets its own answer, so the older run stays quiet. The payment bubble and
 * media without text get none (`neq` skips empty text too), so they must not silence a question.
 */
async function hasNewerInbound(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  inboundMessageId: string
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .neq('content_text', PAYMENT_BUBBLE_TEXT)
    .order('created_at', { ascending: false })
    .limit(1);
  if (error || !data || data.length === 0) return false;
  return data[0].message_id !== inboundMessageId;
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
