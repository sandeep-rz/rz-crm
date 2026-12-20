import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/automations/admin-client';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import type {
  PmsIntegrationContext,
  PmsProvider,
  PmsGuestDelta,
} from './provider';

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

export interface GuestSyncStore {
  findLinkedReservation(
    input: GuestSyncContext
  ): Promise<LinkedGuestReservation | null>;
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

/**
 * Updates only an existing mapped contact. Shared PMS guests use their own
 * property-scoped endpoint; native bookers retain their legacy identity path.
 */
export async function syncPmsGuestContact(
  input: GuestSyncContext,
  provider: PmsProvider,
  store: GuestSyncStore = new SupabaseGuestSyncStore()
): Promise<'updated' | 'unmapped'> {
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
  if (!linked) return 'unmapped';

  const sharedPms =
    linked.sourceType === 'pms_reservations' ||
    linked.sourceType === 'reservations' ||
    linked.sourceType === 'pms_bookings';
  let occurredAt = input.occurredAt;
  let sourceVersion = false;
  let name: string | null;
  let email: string | null;
  let rawPhone: string | null;
  let explicitlyCleared: boolean;
  if (sharedPms && provider.getGuest) {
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
    if (guest.updatedAt && Number.isFinite(Date.parse(guest.updatedAt))) {
      occurredAt = guest.updatedAt;
      sourceVersion = true;
    }
    name = guest.clearedFields.includes('name') ? null : guest.fullName;
    email = guest.clearedFields.includes('email') ? null : guest.email;
    explicitlyCleared = guest.clearedFields.includes('phone');
    rawPhone = explicitlyCleared ? null : guest.phone;
  } else {
    // Existing providers and native booker mappings retain the legacy lookup.
    const reservation = await (
      provider.getCanonicalReservation?.bind(provider) ??
      provider.getReservation.bind(provider)
    )({
      integration: input.integration,
      externalPropertyId: input.externalPropertyId,
      externalReservationId: linked.externalId,
      ...(provider.getCanonicalReservation
        ? { sourceType: linked.sourceType }
        : {}),
    });
    if (
      reservation.externalPropertyId !== input.externalPropertyId ||
      reservation.externalId !== linked.externalId ||
      reservation.guest.externalId !== input.externalGuestId
    ) {
      throw new PmsGuestSyncError(
        'Canonical guest/reservation/property mismatch.',
        'guest_mismatch'
      );
    }
    name = reservation.guest.fullName;
    email = reservation.guest.email;
    rawPhone = reservation.guest.phone;
    explicitlyCleared = !rawPhone; // preserve the existing legacy contract
  }
  const normalized = rawPhone ? parseInternationalPhone(rawPhone) : null;
  const phone = explicitlyCleared ? '' : normalized ? '+' + normalized : null;
  const updated = await store.updateMappedContact({
    ...input,
    occurredAt,
    ...(sourceVersion ? { sourceVersion: true } : {}),
    name,
    email,
    phone,
  });
  return updated ? 'updated' : 'unmapped';
}

// Apply an already fetched, property-scoped source snapshot without a second HTTP request.
export async function applyPmsGuestDelta(
  input: GuestSyncContext,
  guest: PmsGuestDelta,
  store: GuestSyncStore = new SupabaseGuestSyncStore()
): Promise<'updated' | 'unmapped'> {
  if (
    input.accountId !== input.integration.accountId ||
    guest.externalId !== input.externalGuestId ||
    guest.externalPropertyId !== input.externalPropertyId ||
    !Number.isFinite(Date.parse(guest.updatedAt))
  )
    throw new PmsGuestSyncError(
      'Guest delta scope mismatch.',
      'guest_mismatch'
    );
  const linked = await store.findLinkedReservation(input);
  if (
    !linked ||
    !['pms_reservations', 'reservations', 'pms_bookings'].includes(linked.sourceType)
  )
    return 'unmapped';
  const normalized = parseInternationalPhone(guest.phone);
  const updated = await store.updateMappedContact({
    ...input,
    occurredAt: guest.updatedAt,
    sourceVersion: true,
    name: guest.clearedFields.includes('name') ? null : guest.fullName,
    email: guest.clearedFields.includes('email') ? null : guest.email,
    phone: guest.clearedFields.includes('phone')
      ? ''
      : normalized
        ? '+' + normalized
        : null,
  });
  return updated ? 'updated' : 'unmapped';
}

export class SupabaseGuestSyncStore implements GuestSyncStore {
  constructor(private readonly admin: SupabaseClient = supabaseAdmin()) {}

  async findLinkedReservation(
    input: GuestSyncContext
  ): Promise<LinkedGuestReservation | null> {
    const { data, error } = await this.admin
      .from('pms_reservations')
      .select('external_reservation_id, metadata')
      .eq('account_id', input.accountId)
      .eq('pms_integration_id', input.integration.integrationId)
      .eq('pms_property_id', input.propertyId)
      .eq('external_guest_id', input.externalGuestId)
      .is('canonical_reservation_id', null)
      .not('contact_id', 'is', null)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error)
      throw new PmsGuestSyncError('Guest reservation mapping lookup failed.');
    if (!data?.external_reservation_id) return null;
    return {
      externalId: data.external_reservation_id,
      sourceType:
        typeof data.metadata?.source_type === 'string'
          ? data.metadata.source_type
          : '',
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
    !['pms_reservations', 'reservations', 'pms_bookings'].includes(linked.sourceType)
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
