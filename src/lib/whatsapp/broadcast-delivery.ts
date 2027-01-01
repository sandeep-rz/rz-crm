import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { MetaApiError } from './meta-api';

import {
  BROADCAST_DELIVERY_UNCONFIRMED,
  broadcastRetryEligibility,
  type ConfirmedBroadcastRetry,
} from '@/lib/broadcast-retry-eligibility';
export { BROADCAST_DELIVERY_UNCONFIRMED };

export interface BroadcastRecipientIdentity {
  broadcastId: string;
  recipientId: string;
  contactId: string;
}

export async function claimBroadcastRecipient(
  db: SupabaseClient,
  identity: BroadcastRecipientIdentity,
  retry?: ConfirmedBroadcastRetry
): Promise<boolean> {
  if (retry) {
    // Recheck eligibility at the point of sending; the snapshot must still
    // match the same confirmed failed attempt. Archive the failed ID and
    // atomically install the ordinary ambiguous-send guard before Meta.
    if (
      broadcastRetryEligibility({
        status: 'failed',
        whatsapp_message_id: retry.messageId,
        error_message: retry.error,
        delivery_failed_at: retry.failedAt,
      }) !== 'eligible'
    )
      return false;
    const { data, error } = await db
      .from('broadcast_recipients')
      .update({
        status: 'failed',
        whatsapp_message_id: null,
        error_message: BROADCAST_DELIVERY_UNCONFIRMED,
        retry_previous_message_id: retry.messageId,
        retry_previous_error: retry.error,
        retry_previous_failed_at: retry.failedAt,
      })
      .eq('id', identity.recipientId)
      .eq('broadcast_id', identity.broadcastId)
      .eq('contact_id', identity.contactId)
      .eq('status', 'failed')
      .eq('whatsapp_message_id', retry.messageId)
      .eq('error_message', retry.error)
      .eq('delivery_failed_at', retry.failedAt)
      .is('retry_previous_message_id', null)
      .is('delivered_at', null)
      .is('read_at', null)
      .is('replied_at', null)
      .select('id');
    if (error) throw new Error('Could not claim confirmed broadcast retry.');
    return Boolean(data?.length);
  }

  const { data, error } = await db
    .from('broadcast_recipients')
    .update({ status: 'failed', error_message: BROADCAST_DELIVERY_UNCONFIRMED })
    .eq('id', identity.recipientId)
    .eq('broadcast_id', identity.broadcastId)
    .eq('contact_id', identity.contactId)
    .in('status', ['pending', 'failed'])
    .is('whatsapp_message_id', null)
    .or(
      `error_message.is.null,error_message.neq.${BROADCAST_DELIVERY_UNCONFIRMED}`
    )
    .select('id');
  if (error) throw new Error('Could not claim broadcast recipient.');
  return Boolean(data?.length);
}

/** Only a typed 4xx rejection proves a send was rejected, rather than lost. */
export function broadcastSendFailure(error: unknown): string {
  return error instanceof MetaApiError &&
    error.httpStatus >= 400 &&
    error.httpStatus < 500 &&
    error.httpStatus !== 408
    ? 'WhatsApp rejected this template. Check the template and connection.'
    : BROADCAST_DELIVERY_UNCONFIRMED;
}

export async function recordBroadcastRecipientFailure(
  db: SupabaseClient,
  identity: BroadcastRecipientIdentity,
  reason: string,
  claimed = false
): Promise<void> {
  let query = db
    .from('broadcast_recipients')
    .update({ status: 'failed', error_message: reason })
    .eq('id', identity.recipientId)
    .eq('broadcast_id', identity.broadcastId)
    .eq('contact_id', identity.contactId)
    .in('status', ['pending', 'failed'])
    .is('whatsapp_message_id', null);
  query = claimed
    ? query.eq('error_message', BROADCAST_DELIVERY_UNCONFIRMED)
    : query.or(
        `error_message.is.null,error_message.neq.${BROADCAST_DELIVERY_UNCONFIRMED}`
      );
  const { error } = await query;
  if (error) throw new Error('Could not record broadcast recipient failure.');
}
