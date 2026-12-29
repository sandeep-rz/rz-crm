import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { answerGuest, wantsAiReply } from './auto-reply';
import { alertHost } from './booking-agent/host-alert';
import { AiError } from './types';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

/**
 * One waiting AI reply per chat (migration 125). Messages sent close together get one answer,
 * a new chat leaves the host two minutes to answer first, and a failed reply is tried again.
 */

const MAX_ATTEMPTS = 3;
const AT_ONCE = 5;

interface ReplyJob {
  conversation_id: string;
  account_id: string;
  contact_id: string;
  user_id: string;
  inbound_message_id: string;
  interactive_reply_id: string | null;
  version: number;
  attempts: number;
  sending_at: string | null;
}

export async function queueAiReply(
  db: SupabaseClient,
  message: {
    accountId: string;
    conversationId: string;
    contactId: string;
    configOwnerUserId: string;
    inboundMessageId: string;
    interactiveReplyId?: string;
    attachmentOnly?: boolean;
  },
  delivery?: { id: number; lease: string }
): Promise<void> {
  const wanted = await wantsAiReply(db, message);
  if (!wanted) return;
  const { error } = await db.rpc('queue_ai_reply', {
    p_account: message.accountId,
    p_conversation: message.conversationId,
    p_contact: message.contactId,
    p_user: message.configOwnerUserId,
    p_message: message.inboundMessageId,
    p_tap: message.interactiveReplyId ?? null,
    p_host_first: wanted.hostFirst,
    p_delivery: delivery?.id ?? null,
    p_lease: delivery?.lease ?? null,
  });
  // The delivery is tried again, and is only marked once the reply is queued.
  if (error) throw new Error('ai_reply_queue_failed');
}

/** Answers due chats until `until`, staying up to `waitMs` for the next one. */
export async function runDueReplies(
  db: SupabaseClient,
  { until, waitMs }: { until: number; waitMs: number }
): Promise<void> {
  while (Date.now() < until) {
    const lease = randomUUID();
    const { data, error } = await db.rpc('claim_ai_replies', {
      p_limit: AT_ONCE,
      p_lease: lease,
    });
    if (error) throw error;
    const jobs = (data ?? []) as ReplyJob[];
    if (jobs.length > 0) {
      await Promise.all(jobs.map((job) => runJob(db, job, lease)));
      continue;
    }
    const { data: next, error: nextError } = await db
      .from('ai_reply_jobs')
      .select('due_at')
      .is('lease_id', null)
      .order('due_at')
      .limit(1);
    if (nextError) throw nextError;
    if (!next?.length) return;
    const wait = Math.max(Date.parse(next[0].due_at) - Date.now(), 250);
    if (wait > waitMs || Date.now() + wait >= until) return;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

async function runJob(db: SupabaseClient, job: ReplyJob, lease: string) {
  let sending = false;
  try {
    if (job.sending_at) {
      await giveUp(db, job, lease, MAYBE_LOST);
      return;
    }
    // Only when the server stopped during the earlier attempts.
    if (job.attempts > MAX_ATTEMPTS) {
      await giveUp(db, job, lease, FAILED);
      return;
    }
    const outcome = await answerGuest(
      {
        accountId: job.account_id,
        conversationId: job.conversation_id,
        contactId: job.contact_id,
        configOwnerUserId: job.user_id,
        inboundMessageId: job.inbound_message_id,
        ...(job.interactive_reply_id
          ? { interactiveReplyId: job.interactive_reply_id }
          : {}),
      },
      async (maxReplies) => {
        const { data, error } = await db.rpc('begin_ai_reply', {
          p_conversation: job.conversation_id,
          p_lease: lease,
          p_version: job.version,
          p_tap: job.interactive_reply_id !== null,
          p_max_replies: maxReplies,
        });
        if (error) throw error;
        sending = data === 'send';
        return data;
      }
    );
    if (outcome === 'cap') await giveUp(db, job, lease, CAP_REACHED);
    else await finish(db, job, lease, 'done');
  } catch (err) {
    console.error('[ai reply] failed:', job.conversation_id, err);
    try {
      // Only a clear refusal is repeated: otherwise the guest could get two payment requests.
      if (sending && !(err instanceof MetaApiError))
        await giveUp(db, job, lease, MAYBE_LOST);
      // Trying again cannot help until the host changes something.
      else if (err instanceof AiError && SETUP_PROBLEMS[err.code])
        await giveUp(db, job, lease, SETUP_PROBLEMS[err.code]);
      else if (job.attempts >= MAX_ATTEMPTS)
        await giveUp(db, job, lease, FAILED);
      else await finish(db, job, lease, 'retry', String(err));
    } catch (finishError) {
      // The job comes back when its lease ends.
      console.error('[ai reply] was not closed:', finishError);
    }
  }
}

async function finish(
  db: SupabaseClient,
  job: ReplyJob,
  lease: string,
  result: 'done' | 'drop' | 'retry',
  failure?: string
) {
  const { error } = await db.rpc('finish_ai_reply', {
    p_conversation: job.conversation_id,
    p_lease: lease,
    p_version: job.version,
    p_result: result,
    p_error: failure ?? null,
  });
  if (error) throw error;
}

const FAILED =
  'The AI could not answer this guest after several tries. Please reply yourself.';
const SETUP_PROBLEMS: Record<string, string> = {
  invalid_key:
    'Your AI key no longer works, so the AI cannot answer guests. Please reply yourself and add a new key in Agent setup.',
  no_credit:
    'Your AI account has no credit left, so the AI cannot answer guests. Please reply yourself and add credit with your AI provider.',
  model_not_found:
    'The AI model you chose is not available, so the AI cannot answer guests. Please reply yourself and choose the recommended model in Agent setup.',
};
const MAYBE_LOST =
  'The last AI reply may not have reached this guest. Please check the chat and reply if it is missing.';
const CAP_REACHED =
  'The AI reached its reply limit in this chat. Please continue with the guest.';

/** Leaves this chat to the host. The AI answers again once a new chat starts. */
async function giveUp(
  db: SupabaseClient,
  job: ReplyJob,
  lease: string,
  note: string
) {
  // Never replaces a pause or note that someone else set meanwhile.
  const { data, error } = await db
    .from('conversations')
    .update({
      ai_autoreply_disabled: true,
      ai_quiet_since: new Date().toISOString(),
      ai_handoff_summary: `⚠️ ${note}`,
    })
    .eq('id', job.conversation_id)
    .eq('account_id', job.account_id)
    .eq('ai_autoreply_disabled', false)
    .select('id');
  if (error) throw error;
  if (data?.length)
    await alertHost(db, {
      kind: 'guest_waiting',
      accountId: job.account_id,
      conversationId: job.conversation_id,
      contactId: job.contact_id,
      body: note,
    });
  await finish(db, job, lease, 'drop');
}
