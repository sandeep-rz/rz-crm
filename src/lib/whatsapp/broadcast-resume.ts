import { chunk } from '@/lib/supabase/paged-query';
// ============================================================
// Broadcast resume / retry (issue #472).
//
// The dashboard wizard drives its own send loop from the browser tab
// that started the campaign, so closing the tab abandons the campaign
// mid-flight: the remaining recipients stay 'pending' and the
// broadcast sits in 'sending' forever. This module is the recovery —
// and the same machinery answers the reporter's other two asks,
// "reprocess pending" and "reprocess failed".
//
// It deliberately reuses `deliverBroadcast` rather than growing a
// second fan-out loop: same recipient guard, same per-recipient
// stamping, same trigger-owned counts.
//
// What it does NOT do is move the *initial* send server-side. The
// wizard still owns that; this makes an abandoned one recoverable.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  BroadcastError,
  type BroadcastPlan,
} from '@/lib/whatsapp/broadcast-core';
import {
  BROADCAST_DELIVERY_UNCONFIRMED,
  broadcastRetryEligibility,
  confirmedBroadcastRetry,
  type RetryRecipient,
} from '@/lib/broadcast-retry-eligibility';
import { resolveWhatsAppConnection } from '@/lib/whatsapp/connection-resolver';
import { DELIVERY_LOCK_STALE_MS } from '@/lib/whatsapp/broadcast-delivery-lease';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { sanitizePhoneForMeta, isValidE164 } from '@/lib/whatsapp/phone-utils';
import { listMessageVariableDefinitions } from '@/lib/message-variables/catalog';
import { semanticBroadcastTemplateIssue } from '@/lib/broadcast-message-variables';
import { frozenTemplateParams } from '@/lib/broadcast-message-variables';

/** Which recipients a resume pass picks up. */
export type ResumeScope = 'pending' | 'failed' | 'all';

export const RESUME_SCOPES: readonly ResumeScope[] = [
  'pending',
  'failed',
  'all',
];

/**
 * Recipients delivered per resume request. One pass runs inside
 * `after()`, so it is bounded by the host's function timeout — the cap
 * keeps a 5 000-recipient backlog from being one un-completable unit
 * of work. Whatever is left stays 'pending' and the caller is told how
 * many, so the UI can offer Resume again. Matches the public API's
 * per-request recipient cap.
 */
export const RESUME_MAX_PER_REQUEST = 1000;

export { DELIVERY_LOCK_STALE_MS } from '@/lib/whatsapp/broadcast-delivery-lease';

function scopeStatuses(scope: ResumeScope): string[] {
  if (scope === 'pending') return ['pending'];
  if (scope === 'failed') return ['failed'];
  return ['pending', 'failed'];
}

/**
 * Take the delivery lock for a broadcast.
 *
 * One conditional UPDATE, so the claim is atomic: a concurrent caller's
 * WHERE no longer matches and it gets `false`. Returns false when the
 * broadcast doesn't exist on this account, too — the caller treats both
 * as "not yours to run".
 */
export async function claimBroadcastDelivery(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  now: Date = new Date()
): Promise<boolean> {
  const staleCutoff = new Date(
    now.getTime() - DELIVERY_LOCK_STALE_MS
  ).toISOString();

  const { data, error } = await db
    .from('broadcasts')
    .update({
      delivery_locked_at: now.toISOString(),
      delivery_lease_until: null,
    })
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .or(
      `and(or(delivery_locked_at.is.null,delivery_locked_at.lt.${staleCutoff}),or(delivery_lease_until.is.null,delivery_lease_until.lt.${now.toISOString()}))`
    )
    .select('id');

  if (error) {
    console.error('[broadcast-resume] claim failed.', { code: error.code });
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

/** Release the delivery lock. Best-effort; a stale lock self-expires. */
export async function releaseBroadcastDelivery(
  db: SupabaseClient,
  broadcastId: string
): Promise<void> {
  const { error } = await db
    .from('broadcasts')
    .update({ delivery_locked_at: null })
    .eq('id', broadcastId);
  if (error) {
    console.error('[broadcast-resume] release failed.', { code: error.code });
  }
}

export interface ResumePlan {
  plan: BroadcastPlan;
  /** In-scope recipients left over after the per-request cap. */
  remaining: number;
  /**
   * In-scope rows that can never send because their contact has no
   * usable phone. Stamped 'failed' by {@link planBroadcastResume} so
   * they stop blocking the broadcast's terminal status.
   */
  unsendable: number;
}

interface RecipientRow extends RetryRecipient {
  id: string;
  template_params: unknown;
  contact_id?: string | null;
  contact: { phone?: string | null } | { phone?: string | null }[] | null;
}

/** Supabase renders an embedded to-one join as an object or a 1-array. */
function contactPhone(row: RecipientRow): string | null {
  const c = Array.isArray(row.contact) ? row.contact[0] : row.contact;
  return c?.phone ?? null;
}

/**
 * Build a {@link BroadcastPlan} for the recipients of an existing
 * broadcast that still need sending.
 *
 * Legacy params come off the recipient rows (frozen at plan time by migration
 * 038) rather than being re-resolved from contact data, so a resume
 * sends what the original pass would have sent even if the contact has
 * been edited since. Configured semantic templates instead resolve from each
 * contact at send time through shared preparation.
 *
 * Throws {@link BroadcastError}; the route maps it.
 */
export async function planBroadcastResume(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  scope: ResumeScope
): Promise<ResumePlan> {
  const { data: broadcast, error: bcError } = await db
    .from('broadcasts')
    .select(
      'id, template_name, template_language, whatsapp_config_id, template_variables'
    )
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();

  if (bcError || !broadcast) {
    throw new BroadcastError('not_found', 'Broadcast not found', 404);
  }

  const statuses = scopeStatuses(scope);
  const sendable: RecipientRow[] = [];
  const unsendable: string[] = [];
  let loaded = 0;
  let eligibleCount = 0;
  let inScopeCount: number | null = null;

  // Scan all pages for an accurate eligible backlog, retaining only one
  // bounded batch. Delay writes so offset pages cannot shift during the
  // scan. Confirmed failures are re-checked atomically at the send claim.
  while (true) {
    const {
      data: rawRows,
      count,
      error: recError,
    } = await db
      .from('broadcast_recipients')
      .select(
        'id, status, contact_id, template_params, whatsapp_message_id, error_message, delivery_failed_at, retry_previous_message_id, delivered_at, read_at, replied_at, contact:contacts(phone)',
        {
          count: 'exact',
        }
      )
      .eq('broadcast_id', broadcastId)
      .in('status', statuses)
      .or(
        `error_message.is.null,error_message.neq.${BROADCAST_DELIVERY_UNCONFIRMED}`
      )
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(loaded, loaded + RESUME_MAX_PER_REQUEST - 1);

    if (recError) {
      console.error('[broadcast-resume] recipient load failed.', {
        code: recError.code,
      });
      throw new BroadcastError('internal', 'Failed to load recipients', 500);
    }
    if (inScopeCount === null) inScopeCount = count;
    const page = (rawRows ?? []) as RecipientRow[];
    if (page.length === 0) break;
    loaded += page.length;
    for (const row of page) {
      if (
        row.status === 'failed' &&
        broadcastRetryEligibility(row) !== 'eligible'
      )
        continue;
      if (
        row.status !== 'failed' &&
        (row.status !== 'pending' || row.whatsapp_message_id)
      )
        continue;
      const sanitized = sanitizePhoneForMeta(contactPhone(row) ?? '');
      if (isValidE164(sanitized)) {
        eligibleCount++;
        if (sendable.length < RESUME_MAX_PER_REQUEST) sendable.push(row);
      } else if (!row.whatsapp_message_id) unsendable.push(row.id);
    }
    if (inScopeCount !== null && loaded >= inScopeCount) break;
  }
  for (const ids of chunk(unsendable)) {
    await db
      .from('broadcast_recipients')
      .update({
        status: 'failed',
        error_message: 'No valid phone number on contact',
      })
      .in('id', ids)
      .eq('broadcast_id', broadcastId)
      .in('status', statuses)
      .is('whatsapp_message_id', null)
      .or(
        `error_message.is.null,error_message.neq.${BROADCAST_DELIVERY_UNCONFIRMED}`
      );
  }

  const slice = sendable;
  const remaining = eligibleCount - slice.length;

  if (slice.length === 0) {
    throw new BroadcastError(
      'nothing_to_resume',
      scope === 'failed'
        ? 'No failed recipients are currently eligible for a safe retry. Check the failure reasons and cooldown.'
        : 'This broadcast has no recipients left to send',
      400
    );
  }

  const config = await resolveWhatsAppConnection(db, {
    accountId,
    connectionId: broadcast.whatsapp_config_id,
    entity: { type: 'broadcast', id: broadcastId },
  }).catch(() => null);
  if (!config) {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }

  const resolvedTemplate = await resolveTemplateRow(
    db,
    accountId,
    broadcast.template_name,
    broadcast.template_language,
    config.id
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before resuming.',
      500
    );
  }

  if (
    broadcast.template_variables?.template_id &&
    broadcast.template_variables.template_id !== resolvedTemplate.row?.id
  )
    throw new BroadcastError(
      'template_not_found',
      'The selected broadcast template is unavailable.',
      400
    );
  if (
    broadcast.template_variables?.template_id &&
    resolvedTemplate.row?.variable_configuration_status !== 'configured'
  )
    throw new BroadcastError(
      'template_not_configured',
      'This template is not ready to send.',
      400
    );
  if (resolvedTemplate.row?.variable_configuration_status === 'configured') {
    const issue = semanticBroadcastTemplateIssue(
      resolvedTemplate.row,
      await listMessageVariableDefinitions({ db })
    );
    if (issue)
      throw new BroadcastError('template_context_required', issue, 400);
  }

  const plan: BroadcastPlan = {
    broadcastId,
    accountId,
    connectionId: config.id,
    templateName: broadcast.template_name,
    templateLanguage: resolvedTemplate.language,
    phoneNumberId: config.phoneNumberId,
    accessToken: config.accessToken,
    templateRow: resolvedTemplate.row,
    planned: slice.map((row) => {
      const frozen = frozenTemplateParams(row.template_params);
      const retry = confirmedBroadcastRetry(row);
      return {
        recipientRowId: row.id,
        contactId: row.contact_id ?? undefined,
        phone: sanitizePhoneForMeta(contactPhone(row) ?? ''),
        params: frozen.params ?? frozen.messageParams?.body ?? [],
        ...(retry ? { confirmedRetry: retry } : {}),
        ...(frozen.messageParams
          ? { messageParams: frozen.messageParams }
          : {}),
      };
    }),
    rejected: 0,
  };

  return { plan, remaining, unsendable: unsendable.length };
}

/**
 * Put the broadcast back into `sending` for the duration of the pass,
 * so the detail page reads as in-flight rather than as a finished
 * campaign that is quietly still working.
 */
export async function markBroadcastSending(
  db: SupabaseClient,
  broadcastId: string
): Promise<void> {
  await db
    .from('broadcasts')
    .update({ status: 'sending', updated_at: new Date().toISOString() })
    .eq('id', broadcastId);
}
