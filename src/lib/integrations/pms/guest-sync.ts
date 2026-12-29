import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/automations/admin-client';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import type {
  PmsIntegrationContext,
  PmsProvider,
  PmsGuestDelta,
  PmsReservation,
} from './provider';
import {
  normalizedEmail,
  safeName,
  shouldEnrichEmail,
} from './reservation-sync';

export interface GuestSyncContext {
  accountId: string;
  integration: PmsIntegrationContext;
  propertyId: string;
  externalPropertyId: string;
  externalGuestId: string;
  occurredAt: string;
  sourceVersion?: boolean;
}

export interface LinkedGuestReservation {
  externalId: string;
  sourceType: string;
}

export type GuestSyncOutcome =
  'updated' | 'bootstrapped' | 'unmapped' | 'unresolved';

export interface GuestSyncResult {
  outcome: GuestSyncOutcome;
  reservationIds: string[];
}

export interface GuestBootstrapResult {
  outcome:
    | 'linked'
    | 'bootstrapped'
    | 'already_mapped'
    | 'unresolved_collision'
    | 'no_reservations';
  contactId?: string;
  reservationIds?: string[];
}

export interface GuestSyncStore {
  findLinkedReservation(
    input: GuestSyncContext
  ): Promise<LinkedGuestReservation | null>;
  findAnchorReservation(
    input: GuestSyncContext
  ): Promise<LinkedGuestReservation | null>;
  bootstrapGuestContact(
    input: GuestSyncContext & {
      name: string | null;
      email: string | null;
      phone: string | null;
    }
  ): Promise<GuestBootstrapResult>;
  updateMappedContact(
    input: GuestSyncContext & {
      name: string | null;
      email: string | null;
      phone: string | null;
    }
  ): Promise<boolean>;
}

export class PmsGuestSyncError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'invalid_guest'
      | 'guest_mismatch'
      | 'storage_error'
      | 'phone_conflict' = 'storage_error'
  ) {
    super(message);
    this.name = 'PmsGuestSyncError';
  }
}

interface GuestFieldSnapshot {
  occurredAt: string;
  sourceVersion: boolean;
  name: string | null;
  email: string | null;
  phone: string | null;
}

async function readSharedGuestFields(
  input: GuestSyncContext,
  provider: PmsProvider
): Promise<GuestFieldSnapshot> {
  if (!provider.getGuest)
    throw new PmsGuestSyncError(
      'Canonical guest endpoint unavailable.',
      'invalid_guest'
    );
  const guest = await provider.getGuest({
    integration: input.integration,
    externalPropertyId: input.externalPropertyId,
    externalGuestId: input.externalGuestId,
  });
  if (
    guest.externalPropertyId !== input.externalPropertyId ||
    guest.externalId !== input.externalGuestId
  ) {
    throw new PmsGuestSyncError('Guest/property mismatch.', 'guest_mismatch');
  }
  let occurredAt = input.occurredAt;
  let sourceVersion = false;
  if (guest.updatedAt && Number.isFinite(Date.parse(guest.updatedAt))) {
    occurredAt = guest.updatedAt;
    sourceVersion = true;
  }
  const explicitlyCleared = guest.clearedFields.includes('phone');
  const rawPhone = explicitlyCleared ? null : guest.phone;
  const normalized = rawPhone ? parseInternationalPhone(rawPhone) : null;
  return {
    occurredAt,
    sourceVersion,
    name: guest.clearedFields.includes('name') ? null : guest.fullName,
    email: guest.clearedFields.includes('email') ? null : guest.email,
    phone: explicitlyCleared ? '' : normalized ? '+' + normalized : null,
  };
}

async function readNativeGuestFields(
  input: GuestSyncContext,
  provider: PmsProvider,
  linked: LinkedGuestReservation
): Promise<GuestFieldSnapshot> {
  const reservation = await provider.getCanonicalReservation({
    integration: input.integration,
    externalPropertyId: input.externalPropertyId,
    externalReservationId: linked.externalId,
    sourceType: 'bookings',
  });
  if (
    reservation.externalPropertyId !== input.externalPropertyId ||
    reservation.externalId !== linked.externalId ||
    reservation.sourceType !== 'bookings' ||
    (reservation.guest.externalId !== input.externalGuestId &&
      !reservation.retiredGuestIds?.includes(input.externalGuestId))
  ) {
    throw new PmsGuestSyncError(
      'Canonical guest/reservation/property mismatch.',
      'guest_mismatch'
    );
  }
  const rawPhone = reservation.guest.phone;
  const normalized = rawPhone ? parseInternationalPhone(rawPhone) : null;
  return {
    occurredAt: input.occurredAt,
    sourceVersion: false,
    name: reservation.guest.fullName,
    email: reservation.guest.email,
    phone: !rawPhone ? '' : normalized ? '+' + normalized : null,
  };
}

function guestDeltaToFields(
  input: GuestSyncContext,
  guest: PmsGuestDelta
): GuestFieldSnapshot {
  const normalized = parseInternationalPhone(guest.phone);
  return {
    occurredAt: guest.updatedAt,
    sourceVersion: true,
    name: guest.clearedFields.includes('name') ? null : guest.fullName,
    email: guest.clearedFields.includes('email') ? null : guest.email,
    phone: guest.clearedFields.includes('phone')
      ? ''
      : normalized
        ? '+' + normalized
        : null,
  };
}

async function applyMappedGuestUpdate(
  input: GuestSyncContext,
  store: GuestSyncStore,
  fields: GuestFieldSnapshot
): Promise<'updated' | 'unmapped'> {
  const updated = await store.updateMappedContact({
    ...input,
    occurredAt: fields.occurredAt,
    ...(fields.sourceVersion ? { sourceVersion: true } : {}),
    name: fields.name,
    email: fields.email,
    phone: fields.phone,
  });
  return updated ? 'updated' : 'unmapped';
}

async function syncGuestWithFields(
  input: GuestSyncContext,
  store: GuestSyncStore,
  linked: LinkedGuestReservation | null,
  fields: GuestFieldSnapshot
): Promise<GuestSyncResult> {
  if (linked) {
    const sharedPms =
      linked.sourceType === 'pms_reservations' ||
      linked.sourceType === 'reservations';
    if (!sharedPms && linked.sourceType !== 'bookings') {
      return { outcome: 'unmapped', reservationIds: [] };
    }
    const mapped = await applyMappedGuestUpdate(input, store, fields);
    return {
      outcome: mapped === 'updated' ? 'updated' : 'unmapped',
      reservationIds: [],
    };
  }

  const anchor = await store.findAnchorReservation(input);
  if (!anchor) return { outcome: 'unmapped', reservationIds: [] };
  const sharedAnchor =
    anchor.sourceType === 'pms_reservations' ||
    anchor.sourceType === 'reservations';
  if (!sharedAnchor) return { outcome: 'unmapped', reservationIds: [] };

  const bootstrap = await store.bootstrapGuestContact({
    ...input,
    name: fields.name,
    email: fields.email,
    phone: fields.phone,
  });
  const reservationIds = bootstrap.reservationIds ?? [];
  if (bootstrap.outcome === 'unresolved_collision') {
    return { outcome: 'unresolved', reservationIds };
  }
  if (bootstrap.outcome === 'no_reservations') {
    return { outcome: 'unmapped', reservationIds };
  }

  const mapped = await applyMappedGuestUpdate(input, store, fields);
  const firstLink =
    bootstrap.outcome === 'bootstrapped' || bootstrap.outcome === 'linked';
  if (mapped === 'updated') {
    return {
      outcome: firstLink ? 'bootstrapped' : 'updated',
      reservationIds: firstLink ? reservationIds : [],
    };
  }
  if (
    bootstrap.outcome === 'linked' ||
    bootstrap.outcome === 'bootstrapped' ||
    bootstrap.outcome === 'already_mapped'
  ) {
    return {
      outcome: firstLink ? 'bootstrapped' : 'updated',
      reservationIds: firstLink ? reservationIds : [],
    };
  }
  return { outcome: 'unmapped', reservationIds: [] };
}

/**
 * Apply PMS guest profile updates and bootstrap unmapped guests when a stay exists.
 */
export async function syncPmsGuestContact(
  input: GuestSyncContext,
  provider: PmsProvider,
  store: GuestSyncStore = new SupabaseGuestSyncStore()
): Promise<GuestSyncResult> {
  if (
    !input.externalGuestId ||
    !Number.isFinite(Date.parse(input.occurredAt))
  ) {
    throw new PmsGuestSyncError(
      'Invalid guest ID or event time.',
      'invalid_guest'
    );
  }
  if (input.accountId !== input.integration.accountId) {
    throw new PmsGuestSyncError(
      'Integration account mismatch.',
      'invalid_guest'
    );
  }

  const linked = await store.findLinkedReservation(input);
  if (linked) {
    const sharedPms =
      linked.sourceType === 'pms_reservations' ||
      linked.sourceType === 'reservations';
    if (!sharedPms && linked.sourceType !== 'bookings') {
      return { outcome: 'unmapped', reservationIds: [] };
    }
  }
  let fields: GuestFieldSnapshot;
  if (linked) {
    const sharedPms =
      linked.sourceType === 'pms_reservations' ||
      linked.sourceType === 'reservations';
    fields = sharedPms
      ? await readSharedGuestFields(input, provider)
      : await readNativeGuestFields(input, provider, linked);
  } else {
    fields = await readSharedGuestFields(input, provider);
  }

  return syncGuestWithFields(input, store, linked, fields);
}

/**
 * Link the guest of a booking to the contact that already has their phone number, for
 * example someone who chatted before their first booking. The database allows only a single
 * clear match, and only while the workspace has automatic matching on.
 */
export async function linkReservationGuest(
  input: {
    accountId: string;
    integration: PmsIntegrationContext;
    propertyId: string;
    reservation: PmsReservation;
  },
  store: Pick<
    GuestSyncStore,
    'bootstrapGuestContact'
  > = new SupabaseGuestSyncStore()
): Promise<boolean> {
  const { guest, externalPropertyId } = input.reservation;
  if (!guest.externalId) return false;
  const phone = parseInternationalPhone(guest.phone);
  const email = normalizedEmail(guest.email);
  const { outcome } = await store.bootstrapGuestContact({
    accountId: input.accountId,
    integration: input.integration,
    propertyId: input.propertyId,
    externalPropertyId,
    externalGuestId: guest.externalId,
    occurredAt: new Date().toISOString(),
    name: safeName(guest.fullName),
    email: shouldEnrichEmail(email) ? email : null,
    phone: phone ? `+${phone}` : null,
  });
  return ['linked', 'bootstrapped', 'already_mapped'].includes(outcome);
}

export async function applyPmsGuestDelta(
  input: GuestSyncContext,
  guest: PmsGuestDelta,
  store: GuestSyncStore = new SupabaseGuestSyncStore()
): Promise<GuestSyncResult> {
  if (
    input.accountId !== input.integration.accountId ||
    guest.externalId !== input.externalGuestId ||
    guest.externalPropertyId !== input.externalPropertyId ||
    !Number.isFinite(Date.parse(guest.updatedAt))
  ) {
    throw new PmsGuestSyncError(
      'Guest delta scope mismatch.',
      'guest_mismatch'
    );
  }
  const linked = await store.findLinkedReservation(input);
  const fields = guestDeltaToFields(input, guest);
  return syncGuestWithFields(input, store, linked, fields);
}

export class SupabaseGuestSyncStore implements GuestSyncStore {
  constructor(private readonly admin: SupabaseClient = supabaseAdmin()) {}

  async findLinkedReservation(
    input: GuestSyncContext
  ): Promise<LinkedGuestReservation | null> {
    return this.loadGuestReservation(input, true);
  }

  async findAnchorReservation(
    input: GuestSyncContext
  ): Promise<LinkedGuestReservation | null> {
    return this.loadGuestReservation(input, false);
  }

  private async loadGuestReservation(
    input: GuestSyncContext,
    linkedOnly: boolean
  ): Promise<LinkedGuestReservation | null> {
    let query = this.admin
      .from('pms_reservations')
      .select('external_reservation_id, metadata')
      .eq('account_id', input.accountId)
      .eq('pms_integration_id', input.integration.integrationId)
      .eq('pms_property_id', input.propertyId)
      .eq('external_guest_id', input.externalGuestId)
      .is('canonical_reservation_id', null)
      .order('updated_at', { ascending: false })
      .limit(1);
    if (linkedOnly) query = query.not('contact_id', 'is', null);
    const { data, error } = await query.maybeSingle();
    if (error)
      throw new PmsGuestSyncError('Guest reservation mapping lookup failed.');
    if (!data?.external_reservation_id) return null;
    const sourceType =
      typeof data.metadata?.source_type === 'string'
        ? data.metadata.source_type
        : '';
    return { externalId: data.external_reservation_id, sourceType };
  }

  async bootstrapGuestContact(
    input: GuestSyncContext & {
      name: string | null;
      email: string | null;
      phone: string | null;
    }
  ): Promise<GuestBootstrapResult> {
    const { data, error } = await this.admin.rpc(
      'crm_ensure_pms_guest_contact_v1',
      {
        p_account_id: input.accountId,
        p_integration_id: input.integration.integrationId,
        p_property_id: input.propertyId,
        p_external_guest_id: input.externalGuestId,
        p_name: input.name,
        p_email: input.email,
        p_phone: input.phone,
        p_link_mode: 'auto',
        p_manual_contact_id: null,
      }
    );
    if (error) throw new PmsGuestSyncError('PMS guest bootstrap failed.');
    const row = data as Record<string, unknown> | null;
    const outcome =
      typeof row?.outcome === 'string' ? row.outcome : 'no_reservations';
    return {
      outcome: outcome as GuestBootstrapResult['outcome'],
      contactId:
        typeof row?.contact_id === 'string' ? row.contact_id : undefined,
      reservationIds: Array.isArray(row?.reservation_ids)
        ? (row.reservation_ids as string[])
        : undefined,
    };
  }

  async updateMappedContact(
    input: GuestSyncContext & {
      name: string | null;
      email: string | null;
      phone: string | null;
    }
  ): Promise<boolean> {
    const { data, error } = await this.admin.rpc(
      'sync_mapped_pms_guest_contact_v2',
      {
        p_account_id: input.accountId,
        p_integration_id: input.integration.integrationId,
        p_property_id: input.propertyId,
        p_external_guest_id: input.externalGuestId,
        p_event_at: input.occurredAt,
        p_name: input.name,
        p_email: input.email,
        p_phone: input.phone,
        p_source_version: input.sourceVersion === true,
      }
    );
    if (!error && data === 'phone_conflict')
      throw new PmsGuestSyncError(
        'Phone belongs to another CRM contact.',
        'phone_conflict'
      );
    if (error) throw new PmsGuestSyncError('Mapped CRM contact update failed.');
    if (data !== 'updated' && data !== 'unmapped')
      throw new PmsGuestSyncError('Unexpected guest sync outcome.');
    return data === 'updated';
  }
}

/**
 * Trusted operator workflow only. The caller must independently verify that
 * both CRM contacts represent the same person and authorize the remap.
 * Re-fetch the canonical PMS snapshot before calling the atomic SQL guard.
 * Never expose this helper directly as a public route.
 */
export async function resolveVerifiedPmsGuestConflict(
  input: GuestSyncContext & {
    expectedContactId: string;
    targetContactId: string;
    expectedSourceAt: string;
    verifiedPhone: string;
  },
  provider: PmsProvider,
  admin: SupabaseClient = supabaseAdmin()
): Promise<number> {
  if (
    input.accountId !== input.integration.accountId ||
    !input.expectedContactId ||
    !input.targetContactId ||
    input.expectedContactId === input.targetContactId ||
    !Number.isFinite(Date.parse(input.expectedSourceAt)) ||
    !/^\+[1-9][0-9]{7,14}$/.test(input.verifiedPhone) ||
    !provider.getGuest
  ) {
    throw new PmsGuestSyncError(
      'Invalid verified conflict resolution.',
      'invalid_guest'
    );
  }
  const linked = await new SupabaseGuestSyncStore(admin).findLinkedReservation(
    input
  );
  if (
    !linked ||
    !['pms_reservations', 'reservations'].includes(linked.sourceType)
  )
    throw new PmsGuestSyncError('Guest mapping unavailable.', 'guest_mismatch');
  const guest = await provider.getGuest({
    integration: input.integration,
    externalPropertyId: input.externalPropertyId,
    externalGuestId: input.externalGuestId,
  });
  const normalized = parseInternationalPhone(guest.phone);
  if (
    guest.externalId !== input.externalGuestId ||
    guest.externalPropertyId !== input.externalPropertyId ||
    !guest.updatedAt ||
    guest.updatedAt !== input.expectedSourceAt ||
    guest.clearedFields.includes('phone') ||
    !normalized ||
    '+' + normalized !== input.verifiedPhone
  )
    throw new PmsGuestSyncError(
      'Canonical guest conflict changed.',
      'guest_mismatch'
    );
  const { data, error } = await admin.rpc('resolve_pms_guest_phone_conflict', {
    p_account_id: input.accountId,
    p_integration_id: input.integration.integrationId,
    p_external_guest_id: input.externalGuestId,
    p_expected_contact_id: input.expectedContactId,
    p_target_contact_id: input.targetContactId,
    p_expected_source_at: input.expectedSourceAt,
    p_verified_phone: input.verifiedPhone,
  });
  if (error || typeof data !== 'number' || !Number.isInteger(data) || data < 1)
    throw new PmsGuestSyncError('Verified guest conflict resolution failed.');
  return data;
}
