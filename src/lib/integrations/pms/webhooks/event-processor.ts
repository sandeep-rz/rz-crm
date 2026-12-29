import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/automations/admin-client';

import {
  PmsProviderError,
  type PmsIntegrationContext,
  type PmsProvider,
} from '../provider';
import { createPmsProvider } from '../registry';
import {
  PmsReservationSyncError,
  SupabasePmsReservationSyncStore,
  syncPmsReservation,
  type PmsReservationSyncStore,
} from '../reservation-sync';
import { canonicalReservationSource, isSupportedRzPmsEvent } from './envelope';
import {
  PmsGuestSyncError,
  linkReservationGuest,
  syncPmsGuestContact,
  type GuestSyncResult,
} from '../guest-sync';
import { schedulePmsAutomationsAfterGuestResolved } from '../guest-link-scheduler';
import {
  schedulePmsAutomationsAfterSync,
  completeCanonicalPmsEvent,
} from '@/lib/automations/pms-scheduler';

export const PMS_WEBHOOK_EVENT_BATCH_SIZE = 10;
export const PMS_WEBHOOK_EVENT_STALE_MS = 15 * 60 * 1000;
export const PMS_WEBHOOK_EVENT_MAX_ATTEMPTS = 5;

const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

export interface PmsWebhookEventClaim {
  id: string;
  provider: string;
  externalEventId: string;
  accountId: string;
  integrationId: string;
  propertyId: string;
  eventType: string;
  externalResourceId: string | null;
  occurredAt: string | null;
  sourceType?: string;
  sourceVersion?: string;
  processingStartedAt: string;
  attemptCount: number;
}

export interface PmsWebhookEventContext {
  integration: PmsIntegrationContext;
  property: {
    id: string;
    accountId: string;
    integrationId: string;
    externalPropertyId: string;
  };
}

export interface PmsWebhookEventStore {
  claimEvents(input: {
    limit: number;
    now: string;
    staleBefore: string;
  }): Promise<PmsWebhookEventClaim[]>;
  loadContext(
    event: PmsWebhookEventClaim
  ): Promise<PmsWebhookEventContext | null>;
  markProcessed(
    event: PmsWebhookEventClaim,
    processedAt: string
  ): Promise<void>;
  markIgnored(
    event: PmsWebhookEventClaim,
    processedAt: string,
    reason: string
  ): Promise<void>;
  markFailed(
    event: PmsWebhookEventClaim,
    input: {
      error: string;
      retryable: boolean;
      nextAttemptAt: string | null;
    }
  ): Promise<void>;
}

export class PmsWebhookEventProcessingError extends Error {
  constructor(
    public readonly code:
      'invalid_mapping' | 'invalid_resource' | 'reservation_mismatch',
    message: string
  ) {
    super(message);
    this.name = 'PmsWebhookEventProcessingError';
  }
}

class PmsWebhookEventStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PmsWebhookEventStoreError';
  }
}

export interface PmsWebhookEventDependencies {
  store?: PmsWebhookEventStore;
  reservationStore?: PmsReservationSyncStore;
  createProvider?: (provider: string) => PmsProvider;
  now?: () => Date;
  scheduleAutomations?: typeof schedulePmsAutomationsAfterSync;
  completeCanonicalEvent?: typeof completeCanonicalPmsEvent;
  syncGuest?: typeof syncPmsGuestContact;
  linkGuest?: typeof linkReservationGuest;
}

export interface PmsWebhookEventResult {
  eventId: string;
  status: 'processed' | 'failed' | 'ignored';
  retryable?: boolean;
}

export interface PmsWebhookEventWorkerResult {
  claimed: number;
  processed: number;
  failed: number;
  ignored: number;
}

function safeFailure(error: unknown): {
  message: string;
  retryable: boolean;
} {
  if (error instanceof PmsWebhookEventProcessingError) {
    return {
      message: `${error.code}: ${error.message}`.slice(0, 500),
      retryable: false,
    };
  }

  if (error instanceof PmsGuestSyncError) {
    return {
      message: `guest_${error.code}: CRM guest sync failed.`,
      retryable: error.code === 'storage_error',
    };
  }

  if (error instanceof PmsProviderError) {
    const retryable = [
      'rate_limited',
      'upstream_temporary',
      'timeout',
    ].includes(error.code);

    return {
      message: `provider_${error.code}: PMS canonical reservation fetch failed.`,
      retryable,
    };
  }

  if (
    error instanceof PmsReservationSyncError ||
    error instanceof PmsWebhookEventStoreError
  ) {
    return {
      message: 'CRM reservation synchronization failed.',
      retryable: true,
    };
  }

  return {
    message: 'PMS webhook event processing failed.',
    retryable: true,
  };
}

function nextAttemptAt(attemptCount: number, now: Date): string | null {
  if (attemptCount >= PMS_WEBHOOK_EVENT_MAX_ATTEMPTS) return null;

  const delay =
    RETRY_DELAYS_MS[Math.min(attemptCount - 1, RETRY_DELAYS_MS.length - 1)];

  return new Date(now.getTime() + delay).toISOString();
}

export async function processPmsWebhookEvent(
  event: PmsWebhookEventClaim,
  dependencies: PmsWebhookEventDependencies = {}
): Promise<PmsWebhookEventResult> {
  const store = dependencies.store ?? new SupabasePmsWebhookEventStore();

  const now = dependencies.now ?? (() => new Date());

  if (!isSupportedRzPmsEvent(event.eventType)) {
    await store.markIgnored(
      event,
      now().toISOString(),
      'Unsupported PMS webhook event type.'
    );

    return {
      eventId: event.id,
      status: 'ignored',
    };
  }

  try {
    if (!event.externalResourceId?.trim()) {
      throw new PmsWebhookEventProcessingError(
        'invalid_resource',
        'Webhook resource id is missing.'
      );
    }

    const context = await store.loadContext(event);

    if (
      !context ||
      context.integration.integrationId !== event.integrationId ||
      context.integration.accountId !== event.accountId ||
      context.integration.provider !== event.provider ||
      context.property.id !== event.propertyId ||
      context.property.integrationId !== event.integrationId ||
      context.property.accountId !== event.accountId
    ) {
      throw new PmsWebhookEventProcessingError(
        'invalid_mapping',
        'Event integration, account, or property mapping is invalid.'
      );
    }

    const provider = (dependencies.createProvider ?? createPmsProvider)(
      context.integration.provider
    );

    if (event.eventType === 'guest.updated') {
      const guestCtx = {
        accountId: event.accountId,
        integration: context.integration,
        propertyId: context.property.id,
        externalPropertyId: context.property.externalPropertyId,
        externalGuestId: event.externalResourceId,
        occurredAt: event.occurredAt ?? now().toISOString(),
      };
      const result: GuestSyncResult = await (
        dependencies.syncGuest ?? syncPmsGuestContact
      )(guestCtx, provider);
      if (result.outcome === 'unmapped') {
        await store.markIgnored(
          event,
          now().toISOString(),
          'PMS guest has no CRM reservation on this property.'
        );
        return { eventId: event.id, status: 'ignored' };
      }
      if (result.outcome === 'unresolved') {
        await store.markIgnored(
          event,
          now().toISOString(),
          'PMS guest matches an existing CRM contact; link the guest manually.'
        );
        return { eventId: event.id, status: 'ignored' };
      }
      if (result.reservationIds.length > 0) {
        await schedulePmsAutomationsAfterGuestResolved({
          accountId: event.accountId,
          reservationIds: result.reservationIds,
        });
      }
      await store.markProcessed(event, now().toISOString());
      return { eventId: event.id, status: 'processed' };
    }

    const sourceType = event.sourceType;
    if (
      sourceType !== 'bookings' &&
      sourceType !== 'pms_reservations' &&
      sourceType !== 'reservations'
    ) {
      await store.markIgnored(
        event,
        now().toISOString(),
        'Unsupported canonical reservation identity.'
      );
      return { eventId: event.id, status: 'ignored' };
    }
    const canonicalParent = sourceType !== 'bookings';
    // Do not fetch or project old/unversioned parent events.
    if (canonicalParent && !event.sourceVersion) {
      await store.markIgnored(
        event,
        now().toISOString(),
        'Missing canonical parent source version.'
      );
      return { eventId: event.id, status: 'ignored' };
    }
    const reservation = await provider.getCanonicalReservation({
      integration: context.integration,
      externalPropertyId: context.property.externalPropertyId,
      externalReservationId: event.externalResourceId,
      sourceType,
    });
    if (
      reservation.externalId !== event.externalResourceId ||
      reservation.externalPropertyId !== context.property.externalPropertyId ||
      reservation.sourceType !== sourceType
    ) {
      throw new PmsWebhookEventProcessingError(
        'reservation_mismatch',
        'Canonical reservation does not match the webhook resource or property.'
      );
    }

    const syncResult = await syncPmsReservation(
      {
        accountId: event.accountId,

        integration: context.integration,

        property: {
          id: context.property.id,
          externalPropertyId: context.property.externalPropertyId,
        },

        reservation,
      },

      dependencies.reservationStore ?? new SupabasePmsReservationSyncStore()
    );

    /**
     * PMS automations are scheduled only after the canonical
     * reservation has been successfully fetched and projected
     * into CRM.
     *
     * Initial sync and reconciliation do not call this webhook
     * processor, so they continue to avoid emitting historical
     * guest-facing automation occurrences.
     *
     * Tests may inject scheduleAutomations when they need to
     * observe or stub scheduling behavior.
     */
    const scheduleAutomations =
      dependencies.scheduleAutomations ?? schedulePmsAutomationsAfterSync;

    // A stale cancellation must not cancel the schedules of a reinstated stay.
    // A stale confirmation must not send confirmation for a cancelled stay.
    // Keep same-status retries eligible for occurrence-key deduplication.
    if (
      canonicalParent &&
      ((event.eventType === 'reservation.cancelled' &&
        reservation.status !== 'cancelled') ||
        (event.eventType === 'reservation.confirmed' &&
          reservation.status !== 'confirmed'))
    ) {
      await store.markIgnored(
        event,
        now().toISOString(),
        'Reservation lifecycle has advanced.'
      );
      return { eventId: event.id, status: 'ignored' };
    }
    if (canonicalParent && event.sourceVersion) {
      if (!reservation.sourceVersion)
        throw new PmsReservationSyncError(
          'Canonical snapshot version missing.'
        );
      if (BigInt(reservation.sourceVersion) < BigInt(event.sourceVersion))
        throw new PmsReservationSyncError(
          'Canonical snapshot not yet available.'
        );
      if (BigInt(reservation.sourceVersion) > BigInt(event.sourceVersion)) {
        await store.markIgnored(
          event,
          now().toISOString(),
          'Canonical event superseded.'
        );
        return { eventId: event.id, status: 'ignored' };
      }
      // Never schedule guest-facing actions from an unresolved parent guest.
      // Keep the event retryable until an authoritative guest is available.
      if (canonicalParent && reservation.guestResolution !== 'resolved') {
        throw new PmsReservationSyncError('Canonical guest is unresolved.');
      }
      const complete = () =>
        (dependencies.completeCanonicalEvent ?? completeCanonicalPmsEvent)({
          accountId: event.accountId,
          reservationId: syncResult.reservationId,
          webhookEventId: event.id,
          eventType: event.eventType as
            | 'reservation.confirmed'
            | 'reservation.updated'
            | 'reservation.cancelled',
          canonicalParent: true,
          sourceVersion: event.sourceVersion!,
          attemptCount: event.attemptCount,
        });
      let outcome = await complete();
      // The guest chatted before booking, so a contact with this phone already exists.
      // Link it now, or the host's automations would wait for a later guest update.
      if (
        outcome === 'guest_unresolved' &&
        (await (dependencies.linkGuest ?? linkReservationGuest)({
          accountId: event.accountId,
          integration: context.integration,
          propertyId: context.property.id,
          reservation,
        }))
      )
        outcome = await complete();
      if (outcome === 'processed')
        return { eventId: event.id, status: 'processed' };
      if (outcome === 'superseded') {
        await store.markIgnored(
          event,
          now().toISOString(),
          'Canonical event superseded.'
        );
        return { eventId: event.id, status: 'ignored' };
      }
      throw new PmsReservationSyncError('Canonical event must retry.');
    }
    await scheduleAutomations({
      accountId: event.accountId,
      reservationId: syncResult.reservationId,
      webhookEventId: event.id,
      eventType: event.eventType as
        | 'reservation.confirmed'
        | 'reservation.updated'
        | 'reservation.cancelled',
    });

    await store.markProcessed(event, now().toISOString());

    return {
      eventId: event.id,
      status: 'processed',
    };
  } catch (error) {
    const failure = safeFailure(error);

    const retryAt = failure.retryable
      ? nextAttemptAt(event.attemptCount, now())
      : null;

    const retryable = failure.retryable && retryAt !== null;

    try {
      await store.markFailed(event, {
        error: failure.message,
        retryable,
        nextAttemptAt: retryAt,
      });
    } catch {
      // The lease will be recovered as stale.
      // Never leak the original error or credentials
      // through worker logs or responses.
    }

    return {
      eventId: event.id,
      status: 'failed',
      retryable,
    };
  }
}

export async function runPmsWebhookEventWorker(
  dependencies: PmsWebhookEventDependencies & {
    limit?: number;
  } = {}
): Promise<PmsWebhookEventWorkerResult> {
  const store = dependencies.store ?? new SupabasePmsWebhookEventStore();

  const now = dependencies.now ?? (() => new Date());

  const claimTime = now();

  const claims = await store.claimEvents({
    limit: dependencies.limit ?? PMS_WEBHOOK_EVENT_BATCH_SIZE,

    now: claimTime.toISOString(),

    staleBefore: new Date(
      claimTime.getTime() - PMS_WEBHOOK_EVENT_STALE_MS
    ).toISOString(),
  });

  const reservationStore =
    dependencies.reservationStore ?? new SupabasePmsReservationSyncStore();

  const summary: PmsWebhookEventWorkerResult = {
    claimed: claims.length,
    processed: 0,
    failed: 0,
    ignored: 0,
  };

  for (const claim of claims) {
    try {
      const result = await processPmsWebhookEvent(claim, {
        ...dependencies,
        store,
        reservationStore,
        now,
      });

      summary[result.status]++;
    } catch {
      // A claim/store failure for one event must not prevent
      // later claims from being attempted.
      //
      // Its processing lease will be recovered when stale.
      summary.failed++;
    }
  }

  return summary;
}

export class SupabasePmsWebhookEventStore implements PmsWebhookEventStore {
  constructor(private readonly admin: SupabaseClient = supabaseAdmin()) {}

  async claimEvents(input: {
    limit: number;
    now: string;
    staleBefore: string;
  }): Promise<PmsWebhookEventClaim[]> {
    const { data, error } = await this.admin.rpc('claim_pms_webhook_events', {
      p_limit: input.limit,
      p_now: input.now,
      p_stale_before: input.staleBefore,
    });

    if (error) {
      throw new PmsWebhookEventStoreError('Event claim failed.');
    }

    const rows = (data ?? []) as Array<Record<string, unknown>>;
    // Claim RPC does not project the envelope; load its persisted source from the same scoped event.
    const claims = await Promise.all(
      rows.map(
        async (
          row
        ): Promise<
          Record<string, unknown> & {
            sourceVersion?: string;
            sourceType?: string;
          }
        > => {
          const { data: persisted, error: payloadError } = await this.admin
            .from('pms_webhook_events')
            .select('payload')
            .eq('id', row.event_id)
            .eq('account_id', row.account_id)
            .eq('pms_integration_id', row.pms_integration_id)
            .eq('pms_property_id', row.pms_property_id)
            .maybeSingle();
          if (payloadError || !persisted)
            throw new PmsWebhookEventStoreError('Event source lookup failed.');
          const payload = persisted.payload as {
            source?: { type?: unknown; id?: unknown };
            data?: { source_version?: unknown; identity_kind?: unknown };
          } | null;
          const version = payload?.data?.source_version;
          const sourceVersion =
            typeof version === 'string' && /^[1-9]\d{0,18}$/.test(version)
              ? version
              : undefined;
          const source =
            payload?.source?.id === row.external_resource_id
              ? payload?.source?.type
              : undefined;
          const kind = payload?.data?.identity_kind;
          const sourceType = canonicalReservationSource(source, kind);
          return { ...row, sourceVersion, sourceType };
        }
      )
    );
    return claims.map((row) => ({
      id: row.event_id as string,
      provider: row.provider as string,
      externalEventId: row.external_event_id as string,
      accountId: row.account_id as string,
      integrationId: row.pms_integration_id as string,
      propertyId: row.pms_property_id as string,
      eventType: row.event_type as string,
      externalResourceId: row.external_resource_id as string | null,
      occurredAt: row.occurred_at as string | null,
      sourceType: row.sourceType,
      sourceVersion: row.sourceVersion,
      processingStartedAt: row.processing_started_at as string,
      attemptCount: row.attempt_count as number,
    }));
  }

  async loadContext(
    event: PmsWebhookEventClaim
  ): Promise<PmsWebhookEventContext | null> {
    const { data: integration, error: integrationError } = await this.admin
      .from('pms_integrations')
      .select('id, account_id, provider, external_account_id, status')
      .eq('id', event.integrationId)
      .eq('account_id', event.accountId)
      .maybeSingle();

    if (integrationError) {
      throw new PmsWebhookEventStoreError('Integration lookup failed.');
    }

    if (
      !integration ||
      integration.provider !== event.provider ||
      integration.status !== 'connected'
    ) {
      return null;
    }

    const { data: property, error: propertyError } = await this.admin
      .from('pms_properties')
      .select(
        'id, account_id, pms_integration_id, external_property_id, status'
      )
      .eq('id', event.propertyId)
      .eq('account_id', event.accountId)
      .eq('pms_integration_id', event.integrationId)
      .maybeSingle();

    if (propertyError) {
      throw new PmsWebhookEventStoreError('Property lookup failed.');
    }

    if (!property || property.status !== 'active') {
      return null;
    }

    return {
      integration: {
        integrationId: integration.id,
        accountId: integration.account_id,
        provider: integration.provider,
        externalAccountId: integration.external_account_id,
      },

      property: {
        id: property.id,
        accountId: property.account_id,
        integrationId: property.pms_integration_id,
        externalPropertyId: property.external_property_id,
      },
    };
  }

  async markProcessed(event: PmsWebhookEventClaim, processedAt: string) {
    const { error } = await this.admin
      .from('pms_webhook_events')
      .update({
        status: 'processed',
        processing_started_at: null,
        processed_at: processedAt,
        error_message: null,
        retryable: false,
        next_attempt_at: null,
      })
      .eq('id', event.id)
      .eq('status', 'processing')
      .eq('attempt_count', event.attemptCount);

    if (error) {
      throw new PmsWebhookEventStoreError('Completion update failed.');
    }
  }

  async markIgnored(
    event: PmsWebhookEventClaim,
    processedAt: string,
    reason: string
  ) {
    const { error } = await this.admin
      .from('pms_webhook_events')
      .update({
        status: 'ignored',
        processing_started_at: null,
        processed_at: processedAt,
        error_message: reason.slice(0, 500),
        retryable: false,
        next_attempt_at: null,
      })
      .eq('id', event.id)
      .eq('status', 'processing')
      .eq('attempt_count', event.attemptCount);

    if (error) {
      throw new PmsWebhookEventStoreError('Ignored update failed.');
    }
  }

  async markFailed(
    event: PmsWebhookEventClaim,
    input: {
      error: string;
      retryable: boolean;
      nextAttemptAt: string | null;
    }
  ) {
    const { error } = await this.admin
      .from('pms_webhook_events')
      .update({
        status: 'failed',
        processing_started_at: null,
        error_message: input.error.slice(0, 500),
        retryable: input.retryable,
        next_attempt_at: input.nextAttemptAt,
      })
      .eq('id', event.id)
      .eq('status', 'processing')
      .eq('attempt_count', event.attemptCount);

    if (error) {
      throw new PmsWebhookEventStoreError('Failure update failed.');
    }
  }
}
