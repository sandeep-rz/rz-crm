import { schedulePmsAutomationsAfterSync } from '@/lib/automations/pms-scheduler';
import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/automations/admin-client';

import {
  PmsProviderError,
  type PmsIntegrationContext,
  type PmsProvider,
} from './provider';
import { createPmsProvider } from './registry';
import {
  syncPmsGuestContact,
  applyPmsGuestDelta,
  PmsGuestSyncError,
} from './guest-sync';
import {
  PmsReservationSyncError,
  SupabasePmsReservationSyncStore,
  syncPmsReservation,
  type PmsReservationSyncStore,
} from './reservation-sync';

export const PMS_RECONCILIATION_BATCH_SIZE = 1;
export const PMS_RECONCILIATION_PAGE_SIZE = 10;

// The reconciliation route declares maxDuration=60 seconds. Reserve time
// for checkpoint/lease persistence after a bounded upstream read.
export const PMS_RECONCILIATION_READ_TIMEOUT_MS = 25_000;
export const PMS_RECONCILIATION_SLICE_BUDGET_MS = 45_000;
const CHECKPOINT_RESERVE_MS = 5_000;
const GUEST_SLICE_SIZE = 5;

export interface ReconciliationCheckpoint {
  cursor: string | null;
  updatedSince: string | null;
  seenCursors: string[];
  watermark?: string;
  reservationsDone: boolean;
  guestIds?: string[];
  guestDelta?: {
    cursor: string | null;
    since: string | null;
    watermark?: string;
    done: boolean;
    seen: string[];
  };
  transientFailures?: number;
  guestOffset: number;
  startedAt: string;
  reservationsProcessed: number;
}

export const PMS_RECONCILIATION_INTERVAL_MS = 6 * 60 * 60 * 1000;

export const PMS_RECONCILIATION_STALE_MS = 15 * 60 * 1000;

export const PMS_GUEST_RECOVERY_BATCH_SIZE = 100;

export interface PmsReconciliationClaim {
  propertyId: string;
  accountId: string;
  externalPropertyId: string;
  lastReconciledAt: string | null;
  lastGuestReconciledAt?: string | null;
  integration: PmsIntegrationContext;
  processingStartedAt: string;
  attemptCount: number;
  checkpoint?: ReconciliationCheckpoint | null;
}

export interface PmsReconciliationStore {
  claimProperties(input: {
    limit: number;
    now: string;
    dueBefore: string;
    staleBefore: string;
  }): Promise<PmsReconciliationClaim[]>;

  saveCheckpoint(
    claim: PmsReconciliationClaim,
    checkpoint: ReconciliationCheckpoint,
    release: boolean
  ): Promise<void>;

  markCompleted(
    claim: PmsReconciliationClaim,
    completedAt: string,
    syncWatermark?: string,
    guestWatermark?: string
  ): Promise<void>;

  markFailed(
    claim: PmsReconciliationClaim,
    input: {
      error: string;
      nextAttemptAt: string;
    }
  ): Promise<void>;
}

export interface PmsGuestRecoveryCandidate {
  externalGuestId: string;
}

export interface PmsGuestRecoveryStore {
  listCandidates(
    claim: PmsReconciliationClaim,
    limit: number
  ): Promise<PmsGuestRecoveryCandidate[]>;
}

export class SupabasePmsGuestRecoveryStore implements PmsGuestRecoveryStore {
  constructor(private readonly admin: SupabaseClient = supabaseAdmin()) {}

  async listCandidates(
    claim: PmsReconciliationClaim,
    limit: number
  ): Promise<PmsGuestRecoveryCandidate[]> {
    const { data, error } = await this.admin.rpc(
      'list_pms_reconciliation_guest_candidates',
      {
        p_account_id: claim.accountId,
        p_integration_id: claim.integration.integrationId,
        p_property_id: claim.propertyId,
        p_limit: limit,
      }
    );

    if (error) {
      throw new PmsGuestSyncError(
        'Guest reconciliation candidates query failed.'
      );
    }

    return (data ?? []).map((row: { external_guest_id: string }) => ({
      externalGuestId: row.external_guest_id,
    }));
  }
}

export interface PmsReconciliationDependencies {
  guestRecoveryStore?: PmsGuestRecoveryStore;
  syncGuest?: typeof syncPmsGuestContact;
  applyGuestDelta?: typeof applyPmsGuestDelta;
  store?: PmsReconciliationStore;
  reservationStore?: PmsReservationSyncStore;
  createProvider?: (provider: string) => PmsProvider;
  now?: () => Date;
  sliceBudgetMs?: number;
  maxPages?: number;
}

export interface PmsPropertyReconciliationResult {
  propertyId: string;
  status: 'completed' | 'failed' | 'yielded';
  reservationsProcessed: number;
  guestsChecked: number;
}

export interface PmsReconciliationWorkerResult {
  claimed: number;
  yielded: number;
  completed: number;
  failed: number;
  reservationsProcessed: number;
  guestsChecked: number;
}

class PmsReconciliationStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PmsReconciliationStoreError';
  }
}

function safeFailure(error: unknown): string {
  if (error instanceof PmsProviderError) {
    return `provider_${error.code}${
      error.diagnostics?.httpStatus
        ? `_http_${error.diagnostics.httpStatus}`
        : ''
    }: PMS reservation listing failed.`;
  }

  if (error instanceof PmsGuestSyncError) {
    return 'CRM mapped guest reconciliation failed.';
  }

  if (error instanceof PmsReservationSyncError) {
    return 'CRM reservation synchronization failed.';
  }

  if (error instanceof PmsReconciliationStoreError) {
    return 'PMS reconciliation state update failed.';
  }

  if (error instanceof Error && /pagination/i.test(error.message)) {
    return 'PMS reservation pagination did not advance safely.';
  }

  return 'PMS reservation reconciliation failed.';
}

export async function reconcilePmsProperty(
  claim: PmsReconciliationClaim,
  dependencies: PmsReconciliationDependencies = {}
): Promise<PmsPropertyReconciliationResult> {
  const store = dependencies.store ?? new SupabasePmsReconciliationStore();

  const reservationStore =
    dependencies.reservationStore ?? new SupabasePmsReservationSyncStore();

  const now = dependencies.now ?? (() => new Date());

  let reservationsProcessed = 0;
  let guestsChecked = 0;

  const checkpoint: ReconciliationCheckpoint = claim.checkpoint
    ? structuredClone(claim.checkpoint)
    : {
        cursor: null,
        updatedSince: claim.lastReconciledAt,
        seenCursors: [],
        reservationsDone: false,
        guestOffset: 0,
        startedAt: claim.processingStartedAt,
        reservationsProcessed: 0,
      };

  const deadline =
    Date.now() +
    (dependencies.sliceBudgetMs ?? PMS_RECONCILIATION_SLICE_BUDGET_MS);

  const yieldSlice = async (): Promise<PmsPropertyReconciliationResult> => {
    await store.saveCheckpoint(claim, checkpoint, true);

    return {
      propertyId: claim.propertyId,
      status: 'yielded',
      reservationsProcessed,
      guestsChecked,
    };
  };

  try {
    const provider = dependencies.createProvider
      ? dependencies.createProvider(claim.integration.provider)
      : createPmsProvider(claim.integration.provider, {
          timeoutMs: PMS_RECONCILIATION_READ_TIMEOUT_MS,
        });

    const seenCursors = new Set(checkpoint.seenCursors);

    let pages = 0;

    const shouldYieldBeforeRead = () =>
      (pages > 0 || guestsChecked > 0) &&
      deadline - Date.now() <
        PMS_RECONCILIATION_READ_TIMEOUT_MS + CHECKPOINT_RESERVE_MS;

    while (!checkpoint.reservationsDone) {
      if (shouldYieldBeforeRead()) return await yieldSlice();
      const page = await provider.listReservations({
        integration: claim.integration,
        externalPropertyId: claim.externalPropertyId,
        limit: PMS_RECONCILIATION_PAGE_SIZE,
        cursor: checkpoint.cursor,

        // The PMS contract is inclusive (>=).
        // Re-reading the boundary row is intentional
        // and safe because syncPmsReservation is
        // idempotent.
        updatedSince: checkpoint.updatedSince,
      });

      // Reject malformed/repeated cursors before any contact, reservation,
      // or automation side effects from this page.
      if (
        (page.hasMore &&
          (!page.nextCursor || seenCursors.has(page.nextCursor))) ||
        (!page.hasMore && page.nextCursor !== null)
      ) {
        throw new Error('PMS pagination did not advance safely.');
      }

      if (page.syncWatermark) {
        // Rounding down is conservative; JS must not
        // round a PG microsecond up.
        const pageMs = Date.parse(page.syncWatermark);

        if (!Number.isFinite(pageMs)) {
          throw new Error('Invalid PMS watermark');
        }

        checkpoint.watermark = new Date(
          Math.min(
            pageMs,
            checkpoint.watermark ? Date.parse(checkpoint.watermark) : pageMs
          )
        ).toISOString();
      }

      for (const reservation of page.items) {
        const synced = await syncPmsReservation(
          {
            accountId: claim.accountId,
            integration: claim.integration,
            property: {
              id: claim.propertyId,
              externalPropertyId: claim.externalPropertyId,
            },
            reservation,
          },
          reservationStore
        );

        if ((reservation.sourceType === 'pms_reservations' || reservation.sourceType === 'reservations')) {
          await schedulePmsAutomationsAfterSync({
            accountId: claim.accountId,
            reservationId: synced.reservationId,
          });
        }

        reservationsProcessed++;
      }

      if (page.hasMore && page.nextCursor) {
        seenCursors.add(page.nextCursor);

        checkpoint.seenCursors = [...seenCursors];

        checkpoint.cursor = page.nextCursor;
      } else {
        checkpoint.reservationsDone = true;
      }

      checkpoint.reservationsProcessed += page.items.length;

      checkpoint.transientFailures = 0;
      await store.saveCheckpoint(claim, checkpoint, false);
      pages++;

      if (
        Date.now() >= deadline ||
        (page.hasMore && pages >= (dependencies.maxPages ?? 2))
      ) {
        return await yieldSlice();
      }
    }

    if (provider.listGuests) {
      if (
        shouldYieldBeforeRead() ||
        (Date.now() >= deadline && reservationsProcessed > 0)
      )
        return await yieldSlice();
      const delta = (checkpoint.guestDelta ??= {
        cursor: null,
        since: claim.lastGuestReconciledAt ?? null,
        done: false,
        seen: [],
      });
      if (!delta.done) {
        const page = await provider.listGuests({
          integration: claim.integration,
          externalPropertyId: claim.externalPropertyId,
          updatedSince: delta.since,
          cursor: delta.cursor,
          limit: 10,
        });
        if (
          !Number.isFinite(Date.parse(page.syncWatermark)) ||
          (delta.watermark && delta.watermark !== page.syncWatermark) ||
          (delta.since &&
            Date.parse(page.syncWatermark) < Date.parse(delta.since)) ||
          (page.hasMore &&
            (!page.nextCursor || delta.seen.includes(page.nextCursor))) ||
          (!page.hasMore && page.nextCursor !== null)
        )
          throw new Error('Guest pagination did not advance safely.');
        for (const guest of page.items) {
          try {
            await (dependencies.applyGuestDelta ?? applyPmsGuestDelta)(
              {
                accountId: claim.accountId,
                integration: claim.integration,
                propertyId: claim.propertyId,
                externalPropertyId: claim.externalPropertyId,
                externalGuestId: guest.externalId,
                occurredAt: guest.updatedAt,
              },
              guest
            );
          } catch (error) {
            // The RPC persists the conflict before returning it; leave the contact blocked.
            if (!(
              error instanceof PmsGuestSyncError &&
              error.code === 'phone_conflict'
            ))
              throw error;
          }
          guestsChecked++;
        }
        delta.watermark = page.syncWatermark;
        delta.done = !page.hasMore;
        delta.cursor = page.nextCursor;
        if (page.nextCursor) delta.seen.push(page.nextCursor);
        checkpoint.transientFailures = 0;
        await store.saveCheckpoint(claim, checkpoint, false);
        if (!delta.done) return await yieldSlice();
      }
    } else {
      // Rotate through existing mapped PMS guests;
      // no directory-only guests.
      // Use the start-of-run timestamp as a conservative
      // checkpoint. A webhook emitted after the run starts
      // has a newer source timestamp and still wins.
      const recoveryStore: PmsGuestRecoveryStore =
        dependencies.guestRecoveryStore ?? new SupabasePmsGuestRecoveryStore();

      if (!checkpoint.guestIds) {
        const candidates: PmsGuestRecoveryCandidate[] =
          await recoveryStore.listCandidates(
            claim,
            PMS_GUEST_RECOVERY_BATCH_SIZE
          );

        checkpoint.guestIds = candidates.map(
          (candidate) => candidate.externalGuestId
        );

        await store.saveCheckpoint(claim, checkpoint, false);
      }

      // Use a stable, non-optional local variable so
      // TypeScript retains the correct type across awaits.
      const guestIds: string[] = checkpoint.guestIds ?? [];

      const reconcileAt = checkpoint.startedAt;

      while (checkpoint.guestOffset < guestIds.length) {
        if (shouldYieldBeforeRead()) return await yieldSlice();
        const externalGuestId = guestIds[checkpoint.guestOffset];

        const outcome = await (dependencies.syncGuest ?? syncPmsGuestContact)(
          {
            accountId: claim.accountId,
            integration: claim.integration,
            propertyId: claim.propertyId,
            externalPropertyId: claim.externalPropertyId,
            externalGuestId,
            occurredAt: reconcileAt,
          },
          provider
        );

        if (outcome !== 'updated') {
          // Do not advance the property watermark if
          // an expected mapping vanished.
          throw new PmsGuestSyncError(
            'Mapped reconciliation guest became unavailable.'
          );
        }

        guestsChecked++;
        checkpoint.guestOffset++;

        await store.saveCheckpoint(claim, checkpoint, false);

        if (
          checkpoint.guestOffset < guestIds.length &&
          (guestsChecked >= GUEST_SLICE_SIZE || Date.now() >= deadline)
        ) {
          return await yieldSlice();
        }
      }
    }

    await store.markCompleted(
      claim,
      now().toISOString(),
      checkpoint.watermark,
      checkpoint.guestDelta?.watermark
    );

    return {
      propertyId: claim.propertyId,
      status: 'completed',
      reservationsProcessed,
      guestsChecked,
    };
  } catch (error) {
    const failedAt = now();

    try {
      const transient =
        error instanceof PmsProviderError &&
        ['timeout', 'upstream_temporary', 'rate_limited'].includes(error.code);
      if (transient) {
        checkpoint.transientFailures = (checkpoint.transientFailures ?? 0) + 1;
        await store.saveCheckpoint(claim, checkpoint, false);
      }
      await store.markFailed(claim, {
        error: safeFailure(error),
        nextAttemptAt: new Date(
          failedAt.getTime() +
            (transient
              ? Math.min(
                  60,
                  5 * 2 ** Math.min(4, (checkpoint.transientFailures ?? 1) - 1)
                ) * 60_000
              : PMS_RECONCILIATION_INTERVAL_MS)
        ).toISOString(),
      });
    } catch {
      // A lost state-update response leaves the lease
      // recoverable after the stale threshold.
      // Never leak provider credentials through the route.
    }

    return {
      propertyId: claim.propertyId,
      status: 'failed',
      reservationsProcessed,
      guestsChecked,
    };
  }
}

export async function runPmsReservationReconciliationWorker(
  dependencies: PmsReconciliationDependencies & {
    limit?: number;
  } = {}
): Promise<PmsReconciliationWorkerResult> {
  const store = dependencies.store ?? new SupabasePmsReconciliationStore();

  const reservationStore =
    dependencies.reservationStore ?? new SupabasePmsReservationSyncStore();

  const now = dependencies.now ?? (() => new Date());
  const claimTime = now();

  const claims = await store.claimProperties({
    limit: dependencies.limit ?? PMS_RECONCILIATION_BATCH_SIZE,

    now: claimTime.toISOString(),

    dueBefore: new Date(
      claimTime.getTime() - PMS_RECONCILIATION_INTERVAL_MS
    ).toISOString(),

    staleBefore: new Date(
      claimTime.getTime() - PMS_RECONCILIATION_STALE_MS
    ).toISOString(),
  });

  const summary: PmsReconciliationWorkerResult = {
    claimed: claims.length,
    yielded: 0,
    completed: 0,
    failed: 0,
    reservationsProcessed: 0,
    guestsChecked: 0,
  };

  for (const claim of claims) {
    try {
      const result = await reconcilePmsProperty(claim, {
        ...dependencies,
        store,
        reservationStore,
        now,
      });

      summary[result.status]++;

      summary.reservationsProcessed += result.reservationsProcessed;

      summary.guestsChecked += result.guestsChecked;
    } catch {
      // A single claim must not prevent later
      // properties in the bounded batch from running.
      // Its processing lease remains recoverable
      // when stale.
      summary.failed++;
    }
  }

  return summary;
}

export class SupabasePmsReconciliationStore implements PmsReconciliationStore {
  constructor(private readonly admin: SupabaseClient = supabaseAdmin()) {}

  async claimProperties(input: {
    limit: number;
    now: string;
    dueBefore: string;
    staleBefore: string;
  }): Promise<PmsReconciliationClaim[]> {
    const { data, error } = await this.admin.rpc(
      'claim_pms_reconciliation_properties',
      {
        p_limit: input.limit,
        p_now: input.now,
        p_due_before: input.dueBefore,
        p_stale_before: input.staleBefore,
      }
    );

    if (error) {
      throw new PmsReconciliationStoreError('PMS reconciliation claim failed.');
    }

    const claimedRows = (data ?? []) as Array<Record<string, unknown>>;

    if (claimedRows.length === 0) {
      return [];
    }

    const { data: properties, error: propertyError } = await this.admin
      .from('pms_properties')
      .select(
        'id, last_reconciled_at, reconciliation_checkpoint, initial_sync_source_watermark, last_guest_reconciled_at, metadata'
      )
      .in(
        'id',
        claimedRows.map((row) => row.property_id as string)
      );

    if (propertyError || properties?.length !== claimedRows.length) {
      throw new PmsReconciliationStoreError(
        'PMS reconciliation watermark lookup failed.'
      );
    }

    const watermarks = new Map(
      properties.map((property) => [property.id as string, property])
    );

    return claimedRows.map((row) => ({
      propertyId: row.property_id as string,
      accountId: row.account_id as string,
      externalPropertyId: row.external_property_id as string,

      lastReconciledAt:
        watermarks.get(row.property_id as string)?.last_reconciled_at ??
        (watermarks.get(row.property_id as string)?.metadata &&
        Object.prototype.hasOwnProperty.call(
          watermarks.get(row.property_id as string)!.metadata,
          'canonical_v2_previous_watermark'
        )
          ? null
          : (watermarks.get(row.property_id as string)
              ?.initial_sync_source_watermark ?? null)),

      lastGuestReconciledAt:
        watermarks.get(row.property_id as string)?.last_guest_reconciled_at ??
        null,
      checkpoint: watermarks.get(row.property_id as string)
        ?.reconciliation_checkpoint as ReconciliationCheckpoint | null,

      integration: {
        integrationId: row.pms_integration_id as string,

        accountId: row.account_id as string,
        provider: row.provider as string,

        externalAccountId: row.external_account_id as string,
      },

      processingStartedAt: row.reconciliation_started_at as string,

      attemptCount: row.reconciliation_attempt_count as number,
    }));
  }

  async saveCheckpoint(
    claim: PmsReconciliationClaim,
    checkpoint: ReconciliationCheckpoint,
    release: boolean
  ): Promise<void> {
    const { data, error } = await this.admin
      .from('pms_properties')
      .update({
        reconciliation_checkpoint: checkpoint,

        ...(release
          ? {
              reconciliation_status: 'pending',
              reconciliation_started_at: null,
              reconciliation_next_attempt_at: null,
            }
          : {}),
      })
      .eq('id', claim.propertyId)
      .eq('account_id', claim.accountId)
      .eq('pms_integration_id', claim.integration.integrationId)
      .eq('status', 'active')
      .eq('reconciliation_status', 'processing')
      .eq('reconciliation_attempt_count', claim.attemptCount)
      .select('id')
      .maybeSingle();

    if (error || !data) {
      throw new PmsReconciliationStoreError(
        'PMS reconciliation checkpoint update failed.'
      );
    }
  }

  async markCompleted(
    claim: PmsReconciliationClaim,
    completedAt: string,
    syncWatermark?: string,
    guestWatermark?: string
  ): Promise<void> {
    const { data, error } = await this.admin
      .from('pms_properties')
      .update({
        reconciliation_status: 'completed',
        reconciliation_checkpoint: null,
        ...(guestWatermark ? { last_guest_reconciled_at: guestWatermark } : {}),
        reconciliation_started_at: null,

        last_reconciled_at:
          syncWatermark ??
          claim.checkpoint?.updatedSince ??
          claim.lastReconciledAt,

        last_reconciliation_error: null,
        reconciliation_next_attempt_at: null,
      })
      .eq('id', claim.propertyId)
      .eq('account_id', claim.accountId)
      .eq('pms_integration_id', claim.integration.integrationId)
      .eq('status', 'active')
      .eq('reconciliation_status', 'processing')
      .eq('reconciliation_attempt_count', claim.attemptCount)
      .select('id')
      .maybeSingle();

    if (error || !data) {
      throw new PmsReconciliationStoreError(
        'PMS reconciliation completion update failed.'
      );
    }
  }

  async markFailed(
    claim: PmsReconciliationClaim,
    input: {
      error: string;
      nextAttemptAt: string;
    }
  ): Promise<void> {
    const { data, error } = await this.admin
      .from('pms_properties')
      .update({
        reconciliation_status: 'failed',
        reconciliation_started_at: null,

        last_reconciliation_error: input.error.slice(0, 500),

        reconciliation_next_attempt_at: input.nextAttemptAt,
      })
      .eq('id', claim.propertyId)
      .eq('account_id', claim.accountId)
      .eq('pms_integration_id', claim.integration.integrationId)
      .eq('reconciliation_status', 'processing')
      .eq('reconciliation_attempt_count', claim.attemptCount)
      .select('id')
      .maybeSingle();

    if (error || !data) {
      throw new PmsReconciliationStoreError(
        'PMS reconciliation failure update failed.'
      );
    }
  }
}
