import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/automations/admin-client';

import { createPmsProvider } from './registry';
import { PmsProviderError, type PmsIntegrationContext } from './provider';
import {
  syncPmsReservation,
  SupabasePmsReservationSyncStore,
  type PmsReservationSyncStore,
} from './reservation-sync';
import { type InitialSyncStatus } from './types';

// PMS Connect listReservations max is 100; requesting 200 is clamped.
export const PMS_INITIAL_SYNC_PAGE_SIZE = 100;
// Shorter than a Vercel kill + buffer: a dead syncing lease is reclaimed
// without waiting a quarter hour, but still longer than one healthy slice.
export const PMS_INITIAL_SYNC_STALE_MS = 8 * 60 * 1000;
export const PMS_INITIAL_SYNC_SLICE_BUDGET_MS = 180_000;
const CHECKPOINT_RESERVE_MS = 5_000;
const PMS_INITIAL_SYNC_READ_TIMEOUT_MS = 15_000;
// One page is 100 serial reservation upserts. Leave time to finish it or yield.
const PMS_INITIAL_SYNC_PAGE_HEADROOM_MS = 60_000;

export interface InitialSyncCheckpoint {
  cursor: string | null;
  seenCursors: string[];
  watermark?: string;
  reservationsProcessed: number;
  contactsCreated: number;
  contactsReused: number;
}

export interface InitialSyncClaim {
  propertyId: string;
  accountId: string;
  integration: PmsIntegrationContext;
  externalPropertyId: string;
  checkpoint?: InitialSyncCheckpoint | null;
}

export interface InitialSyncStore {
  claimProperty(input: {
    propertyId: string;
    now: string;
    staleBefore: string;
    force: boolean;
  }): Promise<InitialSyncClaim | null>;
  saveCheckpoint(input: {
    propertyId: string;
    checkpoint: InitialSyncCheckpoint;
    release: boolean;
  }): Promise<void>;
  markCompleted(input: {
    propertyId: string;
    completedAt: string;
    lastSyncedAt: string;
    sourceWatermark?: string;
  }): Promise<void>;
  markFailed(input: {
    propertyId: string;
    failedAt: string;
    error: string;
  }): Promise<void>;
}

export interface InitialSyncDependencies {
  store?: InitialSyncStore;
  reservationStore?: PmsReservationSyncStore;
  now?: () => Date;
  createProvider?: typeof createPmsProvider;
  force?: boolean;
  sliceBudgetMs?: number;
  maxPages?: number;
}

export interface InitialSyncResult {
  propertyId: string;
  status: 'completed' | 'already_running' | 'failed' | 'yielded';
  reservationsProcessed: number;
  contactsCreated: number;
  contactsReused: number;
}

function safeFailure(error: unknown): string {
  if (error instanceof PmsProviderError)
    return `${error.code}: ${error.message}`.slice(0, 500);
  if (error instanceof Error)
    return error.message.replace(/\s+/g, ' ').slice(0, 500);
  return 'Initial PMS reservation sync failed.';
}

function emptyCheckpoint(): InitialSyncCheckpoint {
  return {
    cursor: null,
    seenCursors: [],
    reservationsProcessed: 0,
    contactsCreated: 0,
    contactsReused: 0,
  };
}

export async function runInitialPmsPropertySync(
  propertyId: string,
  options: InitialSyncDependencies = {}
): Promise<InitialSyncResult> {
  const now = options.now ?? (() => new Date());
  const store = options.store ?? new SupabaseInitialSyncStore();
  const startedAt = now();
  const claim = await store.claimProperty({
    propertyId,
    now: startedAt.toISOString(),
    staleBefore: new Date(
      startedAt.getTime() - PMS_INITIAL_SYNC_STALE_MS
    ).toISOString(),
    force: options.force === true,
  });
  if (!claim) {
    return {
      propertyId,
      status: 'already_running',
      reservationsProcessed: 0,
      contactsCreated: 0,
      contactsReused: 0,
    };
  }

  const checkpoint: InitialSyncCheckpoint =
    options.force === true || !claim.checkpoint
      ? emptyCheckpoint()
      : structuredClone(claim.checkpoint);

  let reservationsProcessed = checkpoint.reservationsProcessed;
  let contactsCreated = checkpoint.contactsCreated;
  let contactsReused = checkpoint.contactsReused;
  try {
    const provider = (options.createProvider ?? createPmsProvider)(
      claim.integration.provider,
      { timeoutMs: PMS_INITIAL_SYNC_READ_TIMEOUT_MS }
    );
    const reservationStore =
      options.reservationStore ?? new SupabasePmsReservationSyncStore();
    const seenCursors = new Set(checkpoint.seenCursors);
    const deadline =
      Date.now() +
      (options.sliceBudgetMs ?? PMS_INITIAL_SYNC_SLICE_BUDGET_MS);
    let pages = 0;

    const yieldSlice = async (): Promise<InitialSyncResult> => {
      await store.saveCheckpoint({
        propertyId,
        checkpoint,
        release: true,
      });
      return {
        propertyId,
        status: 'yielded',
        reservationsProcessed,
        contactsCreated,
        contactsReused,
      };
    };

    const shouldYieldBeforeRead = () =>
      pages > 0 &&
      deadline - Date.now() <
        PMS_INITIAL_SYNC_PAGE_HEADROOM_MS + CHECKPOINT_RESERVE_MS;

    while (true) {
      if (shouldYieldBeforeRead()) return await yieldSlice();
      const page = await provider.listReservations({
        integration: claim.integration,
        externalPropertyId: claim.externalPropertyId,
        limit: PMS_INITIAL_SYNC_PAGE_SIZE,
        cursor: checkpoint.cursor,
      });
      if (
        (page.hasMore &&
          (!page.nextCursor || seenCursors.has(page.nextCursor))) ||
        (!page.hasMore && page.nextCursor !== null)
      ) {
        throw new Error('PMS pagination did not advance safely.');
      }
      if (page.syncWatermark) {
        const ms = Date.parse(page.syncWatermark);
        if (!Number.isFinite(ms)) throw new Error('Invalid PMS watermark');
        checkpoint.watermark = new Date(
          Math.min(
            ms,
            checkpoint.watermark ? Date.parse(checkpoint.watermark) : ms
          )
        ).toISOString();
      }
      for (const reservation of page.items) {
        const result = await syncPmsReservation(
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
        reservationsProcessed++;
        if (result.contactCreated) contactsCreated++;
        else if (result.contactId) contactsReused++;
      }
      checkpoint.reservationsProcessed = reservationsProcessed;
      checkpoint.contactsCreated = contactsCreated;
      checkpoint.contactsReused = contactsReused;
      if (page.hasMore && page.nextCursor) {
        seenCursors.add(page.nextCursor);
        checkpoint.seenCursors = [...seenCursors];
        checkpoint.cursor = page.nextCursor;
      } else {
        break;
      }
      await store.saveCheckpoint({
        propertyId,
        checkpoint,
        release: false,
      });
      pages++;
      if (
        Date.now() >= deadline ||
        pages >= (options.maxPages ?? Number.POSITIVE_INFINITY)
      ) {
        return await yieldSlice();
      }
    }

    const completedAt = now().toISOString();
    await store.markCompleted({
      propertyId,
      completedAt,
      lastSyncedAt: completedAt,
      sourceWatermark: checkpoint.watermark,
    });
    return {
      propertyId,
      status: 'completed',
      reservationsProcessed,
      contactsCreated,
      contactsReused,
    };
  } catch (error) {
    try {
      if (
        checkpoint.cursor ||
        checkpoint.reservationsProcessed > 0 ||
        checkpoint.watermark
      ) {
        await store.saveCheckpoint({
          propertyId,
          checkpoint,
          release: false,
        });
      }
    } catch {
      // Still mark failed so the minute worker retries from the last
      // durable cursor.
    }
    await store.markFailed({
      propertyId,
      failedAt: now().toISOString(),
      error: safeFailure(error),
    });
    return {
      propertyId,
      status: 'failed',
      reservationsProcessed,
      contactsCreated,
      contactsReused,
    };
  }
}

export class SupabaseInitialSyncStore implements InitialSyncStore {
  constructor(private readonly admin: SupabaseClient = supabaseAdmin()) {}

  async claimProperty(input: {
    propertyId: string;
    now: string;
    staleBefore: string;
    force: boolean;
  }): Promise<InitialSyncClaim | null> {
    const { data: property, error: propertyError } = await this.admin
      .from('pms_properties')
      .select(
        'id, account_id, pms_integration_id, external_property_id, initial_sync_status, initial_sync_started_at, initial_sync_checkpoint'
      )
      .eq('id', input.propertyId)
      .eq('status', 'active')
      .maybeSingle();
    if (propertyError) throw new Error('PMS property claim lookup failed.');
    if (!property) return null;

    const status = property.initial_sync_status as InitialSyncStatus;
    const stale =
      status === 'syncing' &&
      !!property.initial_sync_started_at &&
      property.initial_sync_started_at < input.staleBefore;
    const claimable =
      input.force || status === 'pending' || status === 'failed' || stale;
    if (!claimable) return null;

    let claimQuery = this.admin
      .from('pms_properties')
      .update({
        initial_sync_status: 'syncing',
        initial_sync_started_at: input.now,
        last_sync_error: null,
        ...(input.force ? { initial_sync_checkpoint: null } : {}),
      })
      .eq('id', input.propertyId);
    if (!input.force) {
      if (stale) {
        claimQuery = claimQuery
          .eq('initial_sync_status', 'syncing')
          .lt('initial_sync_started_at', input.staleBefore);
      } else {
        claimQuery = claimQuery.eq('initial_sync_status', status);
      }
    }
    const { data: claimed, error: claimError } = await claimQuery
      .select('id, account_id, pms_integration_id, external_property_id')
      .maybeSingle();
    if (claimError) throw new Error('PMS property claim failed.');
    if (!claimed) return null;

    const { data: integration, error: integrationError } = await this.admin
      .from('pms_integrations')
      .select('id, account_id, provider, external_account_id, status')
      .eq('id', claimed.pms_integration_id)
      .eq('account_id', claimed.account_id)
      .maybeSingle();
    if (
      integrationError ||
      !integration ||
      integration.status !== 'connected'
    ) {
      await this.markFailed({
        propertyId: input.propertyId,
        failedAt: input.now,
        error: 'PMS integration is not connected.',
      });
      return null;
    }
    return {
      propertyId: claimed.id,
      accountId: claimed.account_id,
      externalPropertyId: claimed.external_property_id,
      checkpoint: input.force
        ? null
        : (property.initial_sync_checkpoint as InitialSyncCheckpoint | null),
      integration: {
        integrationId: integration.id,
        accountId: integration.account_id,
        provider: integration.provider,
        externalAccountId: integration.external_account_id,
      },
    };
  }

  async saveCheckpoint(input: {
    propertyId: string;
    checkpoint: InitialSyncCheckpoint;
    release: boolean;
  }) {
    const { data, error } = await this.admin
      .from('pms_properties')
      .update({
        initial_sync_checkpoint: input.checkpoint,
        ...(input.release
          ? {
              initial_sync_status: 'pending',
              initial_sync_started_at: null,
            }
          : {}),
      })
      .eq('id', input.propertyId)
      .eq('initial_sync_status', 'syncing')
      .select('id')
      .maybeSingle();
    if (error || !data)
      throw new Error('PMS property checkpoint update failed.');
  }

  async markCompleted(input: {
    propertyId: string;
    completedAt: string;
    lastSyncedAt: string;
    sourceWatermark?: string;
  }) {
    const watermark = input.sourceWatermark ?? input.completedAt;
    const { error } = await this.admin
      .from('pms_properties')
      .update({
        initial_sync_status: 'completed',
        initial_sync_completed_at: input.completedAt,
        last_synced_at: input.lastSyncedAt,
        initial_sync_source_watermark: input.sourceWatermark ?? null,
        initial_sync_checkpoint: null,
        last_sync_error: null,
        last_reconciled_at: watermark,
        last_guest_reconciled_at: watermark,
        reconciliation_checkpoint: null,
      })
      .eq('id', input.propertyId)
      .eq('initial_sync_status', 'syncing');
    if (error) throw new Error('PMS property completion update failed.');
  }

  async markFailed(input: {
    propertyId: string;
    failedAt: string;
    error: string;
  }) {
    const { error } = await this.admin
      .from('pms_properties')
      .update({
        initial_sync_status: 'failed',
        last_sync_error: input.error,
      })
      .eq('id', input.propertyId)
      .eq('initial_sync_status', 'syncing');
    if (error) throw new Error('PMS property failure update failed.');
  }
}
