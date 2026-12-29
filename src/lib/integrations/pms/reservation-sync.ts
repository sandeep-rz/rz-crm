import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/automations/admin-client';
import { resolveAuditUserId } from '@/lib/api/v1/contacts';
import {
  normalizePhone,
  parseInternationalPhone,
} from '@/lib/whatsapp/phone-utils';

import { assignPmsReservationGuestTag } from './guest-tag';
import type { PmsIntegrationContext, PmsReservation } from './provider';

// Native and PMS keys stay byte-for-byte compatible. A commercial parent
// occupies its own storage namespace even if its UUID is also a booking ID.
function projectionKey(reservation: PmsReservation): string {
  return reservation.sourceType === 'reservations'
    ? 'rz-parent:' + reservation.externalId
    : reservation.externalId;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_NAME_LENGTH = 255;

export interface PmsReservationSyncProperty {
  id: string;
  externalPropertyId: string;
}

export interface PmsReservationSyncInput {
  accountId: string;
  integration: PmsIntegrationContext;
  property: PmsReservationSyncProperty;
  reservation: PmsReservation;
}

export interface PmsContactRecord {
  id: string;
  phone: string;
  name: string | null;
  email: string | null;
}

export interface PmsReservationRecord {
  id: string;
  externalUpdatedAt: string | null;
  contactId?: string | null;
  canonicalSourceVersion?: string | null;
  canonicalReservationId?: string | null;
  externalGuestId?: string | null;
}

export interface PmsReservationSyncStore {
  reconcileCanonicalIdentity?(input: PmsReservationSyncInput): Promise<void>;
  registerGuestAliases?(input: PmsReservationSyncInput): Promise<void>;
  syncCanonicalReservation?(
    input: PmsReservationSyncInput
  ): Promise<PmsReservationSyncResult>;
  findGuestMapping(input: {
    integrationId: string;
    externalGuestId: string;
  }): Promise<{ contactId: string } | null>;
  findContactsByPhone(
    accountId: string,
    normalizedPhone: string
  ): Promise<PmsContactRecord[]>;
  findContactsByEmail(
    accountId: string,
    normalizedEmail: string
  ): Promise<PmsContactRecord[]>;
  findContactById(
    accountId: string,
    contactId: string
  ): Promise<PmsContactRecord | null>;
  createContact(input: {
    accountId: string;
    phone: string;
    name: string | null;
    email: string | null;
  }): Promise<{ contact: PmsContactRecord; created: boolean }>;
  assignPmsGuestTag(input: {
    accountId: string;
    contactId: string;
  }): Promise<void>;
  enrichContact(input: {
    accountId: string;
    contact: PmsContactRecord;
    phone: string | null;
    name: string | null;
    email: string | null;
  }): Promise<PmsContactRecord>;
  createGuestMapping(input: {
    accountId: string;
    integrationId: string;
    contactId: string;
    externalGuestId: string;
  }): Promise<{ contactId: string }>;
  findReservation(input: {
    accountId: string;
    integrationId: string;
    externalReservationId: string;
  }): Promise<PmsReservationRecord | null>;
  saveReservation(input: {
    accountId: string;
    integrationId: string;
    propertyId: string;
    contactId: string | null;
    reservation: PmsReservation;
    syncedAt: string;
    existing: PmsReservationRecord | null;
  }): Promise<{ id: string; skippedStale: boolean }>;
}

export interface PmsReservationSyncResult {
  reservationId: string;
  contactId: string | null;
  contactCreated: boolean;
  externalGuestMapped: boolean;
  skippedStale: boolean;
}

export class PmsReservationSyncError extends Error {
  constructor(
    message: string,
    public readonly code = 'reservation_sync_failed'
  ) {
    super(message);
    this.name = 'PmsReservationSyncError';
  }
}

export function normalizedEmail(value: string | null): string | null {
  if (!value) return null;
  const result = value.trim().toLowerCase();
  return EMAIL_PATTERN.test(result) ? result : null;
}

function isQuestionableEmail(value: string): boolean {
  const [local, domain] = value.split('@');
  const normalizedDomain = domain?.toLowerCase() ?? '';
  if (
    [
      'privaterelay.appleid.com',
      'guest.booking.com',
      'relay.booking.com',
      'guest.airbnb.com',
      'm.expedia.com',
    ].includes(normalizedDomain)
  ) {
    return true;
  }
  return /(^|[._-])(no[-_]?reply|relay|noreply)([._-]|$)/i.test(local ?? '');
}

export function safeName(value: string | null): string | null {
  if (!value) return null;
  const result = value.trim();
  return result ? result.slice(0, MAX_NAME_LENGTH) : null;
}

function incomingTimestamp(value: string | null): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function canonicalVersion(value: string | null | undefined): bigint | null {
  if (!value || !/^[1-9][0-9]{0,18}$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= BigInt('9223372036854775807') ? parsed : null;
}

/** Read-side fast rejection; database CAS is still the commit-time authority. */
export function isStaleReservationSnapshot(
  reservation: PmsReservation,
  existing: PmsReservationRecord | null
): boolean {
  const isCanonical =
    reservation.sourceType === 'pms_reservations' ||
    reservation.sourceType === 'reservations';
  const incomingVersion = isCanonical
    ? canonicalVersion(reservation.sourceVersion)
    : null;
  if (isCanonical && incomingVersion === null)
    throw new PmsReservationSyncError(
      'Canonical source version missing or invalid.'
    );
  if (!existing) return false;
  if (existing.canonicalReservationId) return true;
  const storedVersion = canonicalVersion(existing.canonicalSourceVersion);
  if (existing.canonicalSourceVersion != null && storedVersion === null)
    throw new PmsReservationSyncError(
      'Invalid stored canonical source version.'
    );
  if (storedVersion !== null)
    return !isCanonical || incomingVersion! <= storedVersion;
  if (isCanonical) return false;
  const incoming = incomingTimestamp(reservation.updatedAt);
  const stored = incomingTimestamp(existing.externalUpdatedAt);
  return stored !== null && (incoming === null || stored > incoming);
}

export function shouldEnrichEmail(email: string | null): email is string {
  return email !== null && !isQuestionableEmail(email);
}

async function resolveContact(
  input: PmsReservationSyncInput,
  store: PmsReservationSyncStore
): Promise<{ contactId: string | null; created: boolean; mapped: boolean }> {
  const externalGuestId = input.reservation.guest.externalId?.trim() || null;
  const validPhone = parseInternationalPhone(input.reservation.guest.phone);
  const email = normalizedEmail(input.reservation.guest.email);
  const safeEmail = shouldEnrichEmail(email) ? email : null;
  if (externalGuestId) {
    const mapped = await store.findGuestMapping({
      integrationId: input.integration.integrationId,
      externalGuestId,
    });
    if (mapped) {
      const mappedContact = await store.findContactById(
        input.accountId,
        mapped.contactId
      );
      if (mappedContact) {
        await store.enrichContact({
          accountId: input.accountId,
          contact: mappedContact,
          phone: validPhone ? `+${validPhone}` : null,
          name: safeName(input.reservation.guest.fullName),
          email: safeEmail,
        });
      }
      return { contactId: mapped.contactId, created: false, mapped: true };
    }
  }

  let contact: PmsContactRecord | null = null;
  let phoneAmbiguous = false;
  let emailAmbiguous = false;

  if (validPhone) {
    const phoneMatches = await store.findContactsByPhone(
      input.accountId,
      validPhone
    );
    if (phoneMatches.length === 1) contact = phoneMatches[0];
    else if (phoneMatches.length > 1) phoneAmbiguous = true;
  }
  if (!contact && safeEmail) {
    const emailMatches = await store.findContactsByEmail(
      input.accountId,
      safeEmail
    );
    if (emailMatches.length === 1) contact = emailMatches[0];
    else if (emailMatches.length > 1) emailAmbiguous = true;
  }

  let created = false;
  const canCreateWithPhone = validPhone !== null && !phoneAmbiguous;
  const canCreateForStableGuest = externalGuestId !== null;
  const canCreateForSafeEmail =
    !validPhone && safeEmail !== null && !emailAmbiguous;
  if (
    !contact &&
    (canCreateWithPhone || canCreateForStableGuest || canCreateForSafeEmail)
  ) {
    const result = await store.createContact({
      accountId: input.accountId,
      // contacts.phone deliberately uses '' for a missing phone. This is the
      // existing BSUID-only contact convention from migration 040; the
      // normalized-phone unique index excludes the empty value.
      phone: canCreateWithPhone ? `+${validPhone}` : '',
      name: safeName(input.reservation.guest.fullName),
      email: emailAmbiguous ? null : safeEmail,
    });
    contact = result.contact;
    created = result.created;
    if (created) {
      await store.assignPmsGuestTag({
        accountId: input.accountId,
        contactId: contact.id,
      });
    }
  }

  if (contact) {
    contact = await store.enrichContact({
      accountId: input.accountId,
      contact,
      phone: validPhone ? `+${validPhone}` : null,
      name: safeName(input.reservation.guest.fullName),
      email: safeEmail,
    });
  }

  let mapped = false;
  if (contact && externalGuestId) {
    const mapping = await store.createGuestMapping({
      accountId: input.accountId,
      integrationId: input.integration.integrationId,
      contactId: contact.id,
      externalGuestId,
    });
    mapped = true;
    if (mapping.contactId !== contact.id)
      contact = await store.findContactById(input.accountId, mapping.contactId);
  }

  return { contactId: contact?.id ?? null, created, mapped };
}

export async function syncPmsReservation(
  input: PmsReservationSyncInput,
  store: PmsReservationSyncStore = new SupabasePmsReservationSyncStore()
): Promise<PmsReservationSyncResult> {
  if (input.integration.accountId !== input.accountId) {
    throw new PmsReservationSyncError('Integration/account context mismatch.');
  }
  if (
    input.reservation.externalPropertyId !== input.property.externalPropertyId
  ) {
    throw new PmsReservationSyncError(
      'Reservation belongs to a different PMS property.'
    );
  }
  if (input.integration.provider.trim() === '') {
    throw new PmsReservationSyncError('PMS provider is required.');
  }

  // Production canonical writes use a single RPC transaction for alias registration,
  // contact selection and versioned projection. The split path remains only for
  // legacy providers and injected stores.
  if (
    (input.reservation.sourceType === 'pms_reservations' ||
      input.reservation.sourceType === 'reservations') &&
    store.syncCanonicalReservation
  )
    return store.syncCanonicalReservation(input);

  const lookup = () =>
    store.findReservation({
      accountId: input.accountId,
      integrationId: input.integration.integrationId,
      externalReservationId: projectionKey(input.reservation),
    });
  let existing = await lookup();
  const registerAliases = async () => {
    const canonicalGuest =
      input.reservation.sourceType === 'pms_reservations' ||
      input.reservation.sourceType === 'reservations';
    const nativeGuest = input.reservation.sourceType === 'bookings';
    if (
      (!canonicalGuest && !nativeGuest) ||
      !input.reservation.retiredGuestIds?.length
    )
      return;
    if (
      (canonicalGuest && input.reservation.guestResolution !== 'resolved') ||
      !input.reservation.guest.externalId ||
      !store.registerGuestAliases
    )
      throw new PmsReservationSyncError(
        'Verified guest alias reconciliation unavailable.'
      );
    await store.registerGuestAliases(input);
  };
  const registerEqualVersionAliases = async (record: PmsReservationRecord) => {
    // An equal-version projection may predate the alias-export deployment.
    // Never register aliases using an older snapshot or a changed guest.
    if (
      !record.canonicalReservationId &&
      record.canonicalSourceVersion &&
      (input.reservation.sourceType === 'pms_reservations' ||
        input.reservation.sourceType === 'reservations') &&
      record.canonicalSourceVersion === input.reservation.sourceVersion &&
      record.externalGuestId === input.reservation.guest.externalId
    )
      await registerAliases();
  };
  const staleResult = (
    record: PmsReservationRecord
  ): PmsReservationSyncResult => ({
    reservationId: record.canonicalReservationId ?? record.id,
    contactId: record.contactId ?? null,
    contactCreated: false,
    externalGuestMapped: false,
    skippedStale: true,
  });
  if (isStaleReservationSnapshot(input.reservation, existing) && existing) {
    await registerEqualVersionAliases(existing);
    return staleResult(existing);
  }
  if (
    input.reservation.sourceType === 'pms_reservations' ||
    input.reservation.sourceType === 'reservations'
  ) {
    if (!store.reconcileCanonicalIdentity)
      throw new PmsReservationSyncError(
        'Canonical identity reconciliation unavailable.'
      );
    await store.reconcileCanonicalIdentity(input);
    // Alias promotion may have created a new parent lookup or another writer
    // may have advanced the source version. Recheck before contact resolution.
    existing = await lookup();
    if (isStaleReservationSnapshot(input.reservation, existing) && existing) {
      await registerEqualVersionAliases(existing);
      return staleResult(existing);
    }
    await registerAliases();
  } else {
    await registerAliases();
  }
  const contact =
    (input.reservation.sourceType === 'pms_reservations' ||
      input.reservation.sourceType === 'reservations') &&
    input.reservation.guestResolution !== 'resolved'
      ? {
          contactId: existing?.contactId ?? null,
          created: false,
          mapped: false,
        }
      : await resolveContact(input, store);
  const saved = await store.saveReservation({
    accountId: input.accountId,
    integrationId: input.integration.integrationId,
    propertyId: input.property.id,
    contactId: contact.contactId,
    reservation: input.reservation,
    syncedAt: new Date().toISOString(),
    existing,
  });

  return {
    reservationId: saved.id,
    contactId: contact.contactId,
    contactCreated: contact.created,
    externalGuestMapped: contact.mapped,
    skippedStale: saved.skippedStale,
  };
}

function buildProjectionRow(
  input: Parameters<PmsReservationSyncStore['saveReservation']>[0]
) {
  return {
    account_id: input.accountId,
    pms_integration_id: input.integrationId,
    pms_property_id: input.propertyId,
    contact_id: input.contactId,
    external_reservation_id: projectionKey(input.reservation),
    external_guest_id: input.reservation.guest.externalId,
    external_listing_id: input.reservation.externalListingId || null,
    reservation_code: input.reservation.reservationCode,
    status: input.reservation.status,
    provider_status: input.reservation.providerStatus,
    check_in: input.reservation.checkIn,
    check_out: input.reservation.checkOut,
    adults: input.reservation.occupancy.adults,
    children: input.reservation.occupancy.children,
    infants: input.reservation.occupancy.infants,
    pets: input.reservation.occupancy.pets,
    occupancy_total: input.reservation.occupancy.total,
    channel_code: input.reservation.channel.code,
    channel_name: input.reservation.channel.name,
    total_amount: input.reservation.financial.totalAmount,
    paid_amount: input.reservation.financial.paidAmount,
    balance_due: input.reservation.financial.balanceDue,
    currency: input.reservation.financial.currency,
    payment_status: input.reservation.financial.paymentStatus,
    external_created_at: input.reservation.createdAt,
    external_updated_at: input.reservation.updatedAt,
    last_synced_at: input.syncedAt,
    metadata: {
      source_type: input.reservation.sourceType,
      ...(input.reservation.commercialRooms
        ? { rooms: input.reservation.commercialRooms }
        : {}),
      ...(input.reservation.sourceType === 'pms_reservations' ||
      input.reservation.sourceType === 'reservations'
        ? {
            guest_resolution: input.reservation.guestResolution ?? 'unresolved',
          }
        : {}),
    },
  };
}

function isUniqueViolation(error: { code?: string } | null): boolean {
  return error?.code === '23505';
}

export class SupabasePmsReservationSyncStore implements PmsReservationSyncStore {
  constructor(private readonly admin: SupabaseClient = supabaseAdmin()) {}

  async syncCanonicalReservation(
    input: PmsReservationSyncInput
  ): Promise<PmsReservationSyncResult> {
    const reservation = input.reservation;
    if (
      !reservation.canonicalAliases?.length ||
      canonicalVersion(reservation.sourceVersion) === null
    )
      throw new PmsReservationSyncError(
        'Canonical identity or source version missing.'
      );
    const email = normalizedEmail(reservation.guest.email);
    const phone = parseInternationalPhone(reservation.guest.phone);
    const row = buildProjectionRow({
      accountId: input.accountId,
      integrationId: input.integration.integrationId,
      propertyId: input.property.id,
      reservation,
      contactId: null,
      syncedAt: new Date().toISOString(),
      existing: null,
    });
    const { data, error } = await this.admin.rpc(
      'crm_sync_canonical_projection_v3',
      {
        p_row: row,
        p_source_version: reservation.sourceVersion,
        p_child_ids: reservation.canonicalAliases,
        p_retired_guest_ids: reservation.retiredGuestIds ?? [],
        p_name: safeName(reservation.guest.fullName),
        p_email: shouldEnrichEmail(email) ? email : null,
        p_phone: phone ? '+' + phone : null,
      }
    );
    if (
      error ||
      typeof data?.id !== 'string' ||
      typeof data?.skippedStale !== 'boolean' ||
      typeof data?.contactCreated !== 'boolean' ||
      typeof data?.externalGuestMapped !== 'boolean' ||
      !(data.contactId === null || typeof data.contactId === 'string')
    )
      throw new PmsReservationSyncError('Atomic canonical projection failed.');
    return {
      reservationId: data.id,
      contactId: data.contactId,
      contactCreated: data.contactCreated,
      externalGuestMapped: data.externalGuestMapped,
      skippedStale: data.skippedStale,
    };
  }

  async reconcileCanonicalIdentity(input: PmsReservationSyncInput) {
    const aliases = input.reservation.canonicalAliases;
    if (!aliases?.length)
      throw new PmsReservationSyncError('Canonical aliases missing.');
    const result = await this.admin.rpc(
      input.reservation.sourceType === 'reservations'
        ? 'crm_reconcile_commercial_reservation_v2'
        : 'crm_reconcile_pms_reservation_v2',
      {
        p_account_id: input.accountId,
        p_integration_id: input.integration.integrationId,
        p_property_id: input.property.id,
        p_parent_id: projectionKey(input.reservation),
        p_verified_child_ids: aliases,
      }
    );
    if (result.error || !['insert', 'reconciled'].includes(result.data?.status))
      throw new PmsReservationSyncError(
        'Canonical identity reconciliation failed.'
      );
  }

  async registerGuestAliases(input: PmsReservationSyncInput) {
    const { error } = await this.admin.rpc('crm_register_pms_guest_aliases', {
      p_account_id: input.accountId,
      p_integration_id: input.integration.integrationId,
      p_property_id: input.property.id,
      p_canonical_guest_id: input.reservation.guest.externalId,
      p_retired_guest_ids: input.reservation.retiredGuestIds,
    });
    if (error)
      throw new PmsReservationSyncError(
        'Verified guest aliases require reconciliation.'
      );
  }

  async findGuestMapping(input: {
    integrationId: string;
    externalGuestId: string;
  }) {
    const { data, error } = await this.admin
      .from('pms_contact_external_identities')
      .select('contact_id, canonical_external_guest_id')
      .eq('pms_integration_id', input.integrationId)
      .eq('external_guest_id', input.externalGuestId)
      .maybeSingle();
    if (error)
      throw new PmsReservationSyncError('Guest identity lookup failed.');
    if (data?.canonical_external_guest_id)
      throw new PmsReservationSyncError(
        'Retired guest snapshot must be refreshed.'
      );
    return data ? { contactId: data.contact_id as string } : null;
  }

  async findContactsByPhone(accountId: string, normalizedPhone: string) {
    const { data, error } = await this.admin
      .from('contacts')
      .select('id, phone, name, email')
      .eq('account_id', accountId)
      .eq('phone_normalized', normalizedPhone);
    if (error)
      throw new PmsReservationSyncError('Phone contact lookup failed.');
    return (data ?? []) as PmsContactRecord[];
  }

  async findContactsByEmail(accountId: string, email: string) {
    const { data, error } = await this.admin
      .from('contacts')
      .select('id, phone, name, email')
      .eq('account_id', accountId)
      .ilike('email', email);
    if (error)
      throw new PmsReservationSyncError('Email contact lookup failed.');
    return (data ?? []) as PmsContactRecord[];
  }

  async findContactById(accountId: string, contactId: string) {
    const { data, error } = await this.admin
      .from('contacts')
      .select('id, phone, name, email')
      .eq('account_id', accountId)
      .eq('id', contactId)
      .maybeSingle();
    if (error) throw new PmsReservationSyncError('Contact lookup failed.');
    return data ? (data as PmsContactRecord) : null;
  }

  async createContact(input: {
    accountId: string;
    phone: string;
    name: string | null;
    email: string | null;
  }) {
    const userId = await resolveAuditUserId(this.admin, input.accountId);
    const { data, error } = await this.admin
      .from('contacts')
      .insert({
        account_id: input.accountId,
        user_id: userId,
        phone: input.phone,
        name: input.name,
        email: input.email,
      })
      .select('id, phone, name, email')
      .single();
    if (error) {
      if (isUniqueViolation(error)) {
        const normalized = normalizePhone(input.phone);
        const matches = await this.findContactsByPhone(
          input.accountId,
          normalized
        );
        if (matches.length === 1)
          return { contact: matches[0], created: false };
      }
      throw new PmsReservationSyncError('Contact creation failed.');
    }
    return { contact: data as PmsContactRecord, created: true };
  }

  async assignPmsGuestTag(input: { accountId: string; contactId: string }) {
    try {
      await assignPmsReservationGuestTag(this.admin, input);
    } catch {
      throw new PmsReservationSyncError('Guest tag assignment failed.');
    }
  }

  async enrichContact(input: {
    accountId: string;
    contact: PmsContactRecord;
    phone: string | null;
    name: string | null;
    email: string | null;
  }) {
    const patch: Record<string, string> = {};
    if (!input.contact.phone && input.phone) patch.phone = input.phone;
    if (!input.contact.name && input.name) patch.name = input.name;
    if (!input.contact.email && input.email) patch.email = input.email;
    if (Object.keys(patch).length === 0) return input.contact;
    const apply = (fields: Record<string, string>) =>
      this.admin
        .from('contacts')
        .update(fields)
        .eq('id', input.contact.id)
        .eq('account_id', input.accountId)
        .select('id, phone, name, email')
        .single();

    const first = await apply(patch);
    if (!first.error && first.data) return first.data as PmsContactRecord;

    // A different CRM contact already owns the phone. Never merge identities
    // or change their reservations; preserve the conflicting phone ownership.
    // Retry only the non-phone fields, so one guest cannot block the entire
    // hourly reservation reconciliation run.
    const phoneConflict =
      !!patch.phone &&
      first.error?.code === '23505' &&
      first.error.message?.includes('idx_contacts_account_phone_normalized');
    if (!phoneConflict) {
      throw new PmsReservationSyncError('Contact enrichment failed.');
    }

    console.warn('[PMS reservation sync] contact phone conflict skipped', {
      accountId: input.accountId,
      contactId: input.contact.id,
    });
    const safePatch = { ...patch };
    delete safePatch.phone;
    if (Object.keys(safePatch).length === 0) return input.contact;

    const retry = await apply(safePatch);
    if (retry.error || !retry.data) {
      throw new PmsReservationSyncError('Contact enrichment failed.');
    }
    return retry.data as PmsContactRecord;
  }

  async createGuestMapping(input: {
    accountId: string;
    integrationId: string;
    contactId: string;
    externalGuestId: string;
  }) {
    const { data, error } = await this.admin
      .from('pms_contact_external_identities')
      .insert({
        account_id: input.accountId,
        pms_integration_id: input.integrationId,
        contact_id: input.contactId,
        external_guest_id: input.externalGuestId,
      })
      .select('contact_id')
      .single();
    if (!error && data) return { contactId: data.contact_id as string };
    if (isUniqueViolation(error)) {
      const winner = await this.findGuestMapping({
        integrationId: input.integrationId,
        externalGuestId: input.externalGuestId,
      });
      if (winner) return winner;
    }
    throw new PmsReservationSyncError('Guest identity mapping failed.');
  }

  async findReservation(input: {
    accountId: string;
    integrationId: string;
    externalReservationId: string;
  }) {
    const { data, error } = await this.admin
      .from('pms_reservations')
      .select(
        'id, external_updated_at, contact_id, canonical_version_text:canonical_source_version::text, canonical_reservation_id, external_guest_id'
      )
      .eq('account_id', input.accountId)
      .eq('pms_integration_id', input.integrationId)
      .eq('external_reservation_id', input.externalReservationId)
      .maybeSingle();
    if (error) throw new PmsReservationSyncError('Reservation lookup failed.');
    return data
      ? ({
          id: data.id as string,
          externalUpdatedAt: data.external_updated_at as string | null,
          contactId: data.contact_id as string | null,
          canonicalSourceVersion: data.canonical_version_text as string | null,
          canonicalReservationId: data.canonical_reservation_id as
            string | null,
          externalGuestId: data.external_guest_id as string | null,
        } satisfies PmsReservationRecord)
      : null;
  }

  async saveReservation(input: {
    accountId: string;
    integrationId: string;
    propertyId: string;
    contactId: string | null;
    reservation: PmsReservation;
    syncedAt: string;
    existing: PmsReservationRecord | null;
  }): Promise<{ id: string; skippedStale: boolean }> {
    if (
      isStaleReservationSnapshot(input.reservation, input.existing) &&
      input.existing
    ) {
      return {
        id: input.existing.canonicalReservationId ?? input.existing.id,
        skippedStale: true,
      };
    }
    const row = buildProjectionRow(input);
    if (
      input.reservation.sourceType === 'pms_reservations' ||
      input.reservation.sourceType === 'reservations'
    ) {
      if (!input.reservation.sourceVersion)
        throw new PmsReservationSyncError('Canonical source version missing.');
      const result = await this.admin.rpc('crm_save_canonical_projection_v2', {
        p_row: row,
        p_source_version: input.reservation.sourceVersion,
      });
      if (
        result.error ||
        typeof result.data?.id !== 'string' ||
        typeof result.data?.skippedStale !== 'boolean'
      )
        throw new PmsReservationSyncError('Canonical projection failed.');
      return result.data as { id: string; skippedStale: boolean };
    }
    if (input.existing) {
      let updateQuery = this.admin
        .from('pms_reservations')
        .update(row)
        .eq('id', input.existing.id)
        .eq('account_id', input.accountId)
        .eq('pms_integration_id', input.integrationId)
        .is('canonical_reservation_id', null)
        .is('canonical_source_version', null);
      if (input.existing.externalUpdatedAt === null) {
        updateQuery = updateQuery.is('external_updated_at', null);
      } else {
        updateQuery = updateQuery.eq(
          'external_updated_at',
          input.existing.externalUpdatedAt
        );
      }
      const { data: updated, error } = await updateQuery
        .select('id')
        .maybeSingle();
      if (error)
        throw new PmsReservationSyncError('Reservation update failed.');
      if (!updated) return { id: input.existing.id, skippedStale: true };
      return { id: input.existing.id, skippedStale: false };
    }
    const { data, error } = await this.admin
      .from('pms_reservations')
      .insert(row)
      .select('id')
      .single();
    if (!error && data) return { id: data.id as string, skippedStale: false };
    if (isUniqueViolation(error)) {
      const raced = await this.findReservation({
        accountId: input.accountId,
        integrationId: input.integrationId,
        externalReservationId: projectionKey(input.reservation),
      });
      if (raced) return this.saveReservation({ ...input, existing: raced });
    }
    throw new PmsReservationSyncError('Reservation insert failed.');
  }
}
