// Shared by the dashboard, resume planner and recipient claim. A Meta
// acceptance ID is not proof of delivery, but without a confirmed failure
// it must never be replayed.
export const BROADCAST_DELIVERY_UNCONFIRMED =
  'WhatsApp delivery is unconfirmed. Retry is blocked to prevent duplicates.';

export const BROADCAST_MARKETING_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export interface RetryRecipient {
  status: string;
  whatsapp_message_id?: string | null;
  error_message?: string | null;
  delivery_failed_at?: string | null;
  retry_previous_message_id?: string | null;
  delivered_at?: string | null;
  read_at?: string | null;
  replied_at?: string | null;
}

export type RetryEligibility =
  | 'eligible'
  | 'cooldown'
  | 'verify_contact'
  | 'meta_restricted'
  | 'review'
  | 'not_failed';

export function broadcastRetryEligibility(
  recipient: RetryRecipient,
  now = Date.now()
): RetryEligibility {
  if (recipient.status !== 'failed') return 'not_failed';
  if (
    recipient.error_message === BROADCAST_DELIVERY_UNCONFIRMED ||
    recipient.delivered_at ||
    recipient.read_at ||
    recipient.replied_at
  )
    return 'review';
  if (!recipient.whatsapp_message_id) return 'eligible';
  const code = recipient.error_message?.match(/^\[(\d+)\]/)?.[1];
  if (code === '131026') return 'verify_contact';
  if (code === '130472' || code === '131050') return 'meta_restricted';
  if (recipient.retry_previous_message_id) return 'review';
  // Only explicitly allow listed, confirmed delivery failure codes.
  // All unknown/other accepted failures require operator review.
  if (code !== '131049' && code !== '131016' && code !== '131000')
    return 'review';
  const failedAt = Date.parse(recipient.delivery_failed_at ?? '');
  if (!Number.isFinite(failedAt) || failedAt > now) return 'review';
  const wait = code === '131049' ? BROADCAST_MARKETING_COOLDOWN_MS : 0;
  return now - failedAt >= wait ? 'eligible' : 'cooldown';
}

export interface ConfirmedBroadcastRetry {
  messageId: string;
  error: string;
  failedAt: string;
}

export function confirmedBroadcastRetry(
  recipient: RetryRecipient,
  now = Date.now()
): ConfirmedBroadcastRetry | undefined {
  if (
    !recipient.whatsapp_message_id ||
    !recipient.error_message ||
    !recipient.delivery_failed_at ||
    broadcastRetryEligibility(recipient, now) !== 'eligible'
  )
    return undefined;
  return {
    messageId: recipient.whatsapp_message_id,
    error: recipient.error_message,
    failedAt: recipient.delivery_failed_at,
  };
}
