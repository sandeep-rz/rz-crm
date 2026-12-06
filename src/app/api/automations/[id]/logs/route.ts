import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import {
  type ActivityRetryState,
  type ActivityFailureReason,
  type RetryActivityLog,
  validExecutionId,
} from '@/lib/automations/manual-retry';
import type { AutomationLog } from '@/types';
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  let account;
  try {
    account = await getCurrentAccount();
  } catch (error) {
    return toErrorResponse(error);
  }
  const { id } = await params;
  if (!validExecutionId(id))
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  try {
    const db = supabaseAdmin();
    const { data: automation, error: autError } = await db
      .from('automations')
      .select('id,name,trigger_type')
      .eq('id', id)
      .eq('account_id', account.accountId)
      .maybeSingle();
    if (autError) throw new Error('lookup_failed');
    if (!automation)
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const { data: logs, error } = await db
      .from('automation_logs')
      .select(
        `id,status,trigger_event,created_at,trigger_job_id,trigger_job_attempt_count,trigger_job_execution_state,error_message,steps_executed,retry_safety,
        contact:contacts(name,phone),
        trigger_job:automation_trigger_jobs!automation_logs_trigger_job_account_fkey(status,attempt_count,
          reservation:pms_reservations!automation_trigger_jobs_reservation_account_fkey(reservation_code))`
      )
      .eq('automation_id', id)
      .eq('account_id', account.accountId)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw new Error('lookup_failed');
    const rows = (logs ?? []) as unknown as (AutomationLog & {
      retry_safety?: {
        reason?: 'external_action' | 'whatsapp_unknown' | 'whatsapp_accepted';
      } | null;
      trigger_job?: {
        status: string;
        attempt_count: number;
        reservation?: { reservation_code: string | null } | null;
      } | null;
    })[];
    const partialIds = rows
      .filter((log) => log.status === 'partial')
      .map((log) => log.id);
    const activeContinuations = new Set<string>();
    const contactRecovery = new Map<string, 'waiting' | 'expired'>();
    if (partialIds.length) {
      const { data: continuations, error: continuationError } = await db
        .from('automation_pending_executions')
        .select('log_id,status,contact_recovery_expires_at')
        .eq('account_id', account.accountId)
        .eq('automation_id', id)
        .in('log_id', partialIds)
        .in('status', ['pending', 'running', 'blocked_contact']);
      if (continuationError) throw new Error('lookup_failed');
      for (const row of continuations ?? []) {
        if (row.status === 'blocked_contact') {
          const expired =
            !!row.contact_recovery_expires_at &&
            Date.parse(row.contact_recovery_expires_at) <= Date.now();
          if (!contactRecovery.has(row.log_id) || !expired)
            contactRecovery.set(row.log_id, expired ? 'expired' : 'waiting');
          if (expired) continue;
        }
        activeContinuations.add(row.log_id);
      }
    }
    const ids = rows.filter((log) => log.trigger_job_id).map((log) => log.id);
    const eligibility = new Map<string, ActivityRetryState>();
    if (ids.length && hasMinRole(account.role, 'agent')) {
      const { data: states, error: stateError } = await db.rpc(
        'get_pms_automation_retry_states',
        {
          p_account_id: account.accountId,
          p_log_ids: ids,
        }
      );
      if (stateError) throw new Error('lookup_failed');
      for (const row of states ?? []) {
        eligibility.set(
          row.log_id,
          [
            'eligible',
            'already_completed',
            'already_retried',
            'unsafe_to_retry',
          ].includes(row.retry_state)
            ? row.retry_state
            : 'not_eligible'
        );
      }
    }
    // Whitelist the host-facing response. Raw errors and step details stay in the database.
    const activity: RetryActivityLog[] = rows.map((log) => ({
      id: log.id,
      status: log.status,
      trigger_event: log.trigger_event,
      created_at: log.created_at,
      trigger_job_id: log.trigger_job_id,
      trigger_job_attempt_count: log.trigger_job_attempt_count,
      trigger_job_execution_state: log.trigger_job_execution_state,
      contact: log.contact
        ? {
            name: log.contact.name ?? null,
            phone: log.contact.phone ?? null,
          }
        : null,
      reservation_reference:
        log.trigger_job?.reservation?.reservation_code ?? null,
      job_status: log.trigger_job?.status,
      has_active_continuation: activeContinuations.has(log.id),
      job_attempt_count: log.trigger_job?.attempt_count,
      ...(contactRecovery.has(log.id)
        ? { contact_recovery_state: contactRecovery.get(log.id) }
        : {}),
      ...(log.status === 'failed' ||
      (log.status === 'partial' && !activeContinuations.has(log.id))
        ? {
            failure_reason:
              contactRecovery.get(log.id) === 'expired'
                ? ('contactExpired' as const)
                : failureReason(
                    log.error_message,
                    log.steps_executed?.find((step) => step.status === 'failed')
                      ?.step_type
                  ),
          }
        : {}),
      ...(log.retry_safety?.reason &&
      ['external_action', 'whatsapp_unknown', 'whatsapp_accepted'].includes(
        log.retry_safety.reason
      )
        ? { retry_block_reason: log.retry_safety.reason }
        : eligibility.get(log.id) === 'unsafe_to_retry'
          ? { retry_block_reason: 'external_action' as const }
          : {}),
      steps_executed: (log.steps_executed ?? []).map((step) => ({
        step_type: step.step_type,
        status: step.status,
        ...(step.status === 'failed'
          ? { failure_reason: failureReason(step.detail, step.step_type) }
          : {}),
      })),
      ...(log.trigger_job_id
        ? {
            manual_retry_state: contactRecovery.has(log.id)
              ? 'not_eligible'
              : (eligibility.get(log.id) ?? 'not_eligible'),
          }
        : {}),
    }));
    return NextResponse.json({ automation, logs: activity });
  } catch {
    return NextResponse.json(
      { error: 'Unable to load execution history.' },
      { status: 503 }
    );
  }
}

/** Presentation only: these categories never participate in retry eligibility. */
function failureReason(
  error: string | null | undefined,
  stepType?: string
): ActivityFailureReason {
  const code = (error ?? '').split(';')[0].trim();
  if (
    code.startsWith('template_connection_') ||
    code === 'template_connection_invalid'
  )
    return 'connection';
  if (
    [
      'template_not_found',
      'template_not_owned',
      'template_not_sendable',
      'template_not_configured',
      'invalid_semantic_mapping',
      'unsupported_template_component',
      'provider_payload_invalid',
    ].includes(code)
  )
    return 'template';
  if (
    [
      'variable_missing',
      'variable_unsupported',
      'runtime_provider_failure',
      'runtime_resolution_failure',
    ].includes(code)
  )
    return 'variables';
  if (
    code.startsWith('template_target_') ||
    /^(send_template|send_message|send_buttons|send_list) needs a contact$/.test(
      code
    )
  )
    return 'recipient';
  if (
    code === 'contact_recovery_expired' ||
    code === 'contact_recovery_past_checkout'
  )
    return 'contactExpired';
  if (code === 'missing_or_invalid_guest_phone') return 'recipient';
  if (code === 'reservation_context_unavailable') return 'reservation';
  if (
    stepType === 'send_template' ||
    code === 'template_send_failed' ||
    /^meta_send_failed_http_/.test(code)
  )
    return 'templateSend';
  return 'generic';
}
