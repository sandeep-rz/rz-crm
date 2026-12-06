import { describe, expect, it, vi } from 'vitest';

import type { PmsProvider, PmsReservation } from './provider';
import {
  PmsGuestSyncError,
  syncPmsGuestContact,
  applyPmsGuestDelta,
  type GuestSyncContext,
  type GuestSyncStore,
} from './guest-sync';

const ctx: GuestSyncContext = {
  accountId: 'account-1',
  integration: {
    integrationId: 'integration-1',
    accountId: 'account-1',
    provider: 'rukiye_zara',
    externalAccountId: 'host-1',
  },
  propertyId: 'property-1',
  externalPropertyId: '83628',
  externalGuestId: 'guest-1',
  occurredAt: '2026-11-21T13:15:25.050Z',
};

function fixture(input?: Partial<PmsReservation['guest']>): PmsReservation {
  return {
    externalId: 'reservation-1',
    externalPropertyId: '83628',
    externalListingId: 'listing-1',
    sourceType: 'pms_bookings',
    reservationCode: 'ABC',
    status: 'confirmed',
    providerStatus: 'new',
    checkIn: '2026-11-22',
    checkOut: '2026-11-24',
    guest: {
      externalId: 'guest-1',
      fullName: 'Tamal Pal',
      email: 'taman.pal@gmail.com',
      phone: '+919876543210',
      ...input,
    },
    occupancy: { adults: 1, children: 0, infants: 0, pets: 0, total: 1 },
    channel: { code: 'ABB', name: 'Airbnb' },
    financial: {
      totalAmount: 100,
      paidAmount: null,
      balanceDue: null,
      currency: 'INR',
      paymentStatus: null,
    },
    createdAt: null,
    updatedAt: ctx.occurredAt,
  };
}

function harness(reservation: PmsReservation = fixture()) {
  const getReservation = vi.fn(async () => reservation);
  const provider = {
    provider: 'rukiye_zara',
    getReservation,
  } as unknown as PmsProvider;
  const findLinkedReservation = vi.fn(async () => ({
    externalId: 'reservation-1',
    sourceType: 'pms_reservations',
  }));
  const updateMappedContact = vi.fn(async () => true);
  const store: GuestSyncStore = { findLinkedReservation, updateMappedContact };
  return {
    provider,
    store,
    getReservation,
    findLinkedReservation,
    updateMappedContact,
  };
}

describe('PMS guest.updated contact sync', () => {
  it('fetches a shared guest directly without retrieving the parent reservation', async () => {
    const h = harness();
    h.provider.getGuest = vi.fn(async () => ({
      externalId: ctx.externalGuestId,
      externalPropertyId: ctx.externalPropertyId,
      fullName: 'Example Guest',
      email: null,
      phone: null,
      clearedFields: [],
    }));
    await expect(syncPmsGuestContact(ctx, h.provider, h.store)).resolves.toBe(
      'updated'
    );
    expect(h.getReservation).not.toHaveBeenCalled();
    expect(h.updateMappedContact).toHaveBeenCalledWith(
      expect.objectContaining({ phone: null })
    );
  });

  it('propagates an explicit shared guest phone clear', async () => {
    const h = harness();
    h.provider.getGuest = vi.fn(async () => ({
      externalId: ctx.externalGuestId,
      externalPropertyId: ctx.externalPropertyId,
      fullName: null,
      email: null,
      phone: null,
      clearedFields: ['phone' as const],
    }));
    await syncPmsGuestContact(ctx, h.provider, h.store);
    expect(h.updateMappedContact).toHaveBeenCalledWith(
      expect.objectContaining({ phone: '' })
    );
  });

  it('rejects a guest profile returned for another property', async () => {
    const h = harness();
    h.provider.getGuest = vi.fn(async () => ({
      externalId: ctx.externalGuestId,
      externalPropertyId: 'other-property',
      fullName: null,
      email: null,
      phone: null,
      clearedFields: [],
    }));
    await expect(
      syncPmsGuestContact(ctx, h.provider, h.store)
    ).rejects.toMatchObject({ code: 'guest_mismatch' });
    expect(h.updateMappedContact).not.toHaveBeenCalled();
  });

  it('updates only a mapped contact from a canonical reservation; no automations', async () => {
    const h = harness();
    await expect(syncPmsGuestContact(ctx, h.provider, h.store)).resolves.toBe(
      'updated'
    );
    expect(h.getReservation).toHaveBeenCalledWith({
      integration: ctx.integration,
      externalPropertyId: ctx.externalPropertyId,
      externalReservationId: 'reservation-1',
    });
    expect(h.updateMappedContact).toHaveBeenCalledWith({
      ...ctx,
      name: 'Tamal Pal',
      email: 'taman.pal@gmail.com',
      phone: '+919876543210',
    });
  });

  it('does not create contacts when no reservation mapping exists', async () => {
    const h = harness();
    h.findLinkedReservation.mockResolvedValue(null as never);
    await expect(syncPmsGuestContact(ctx, h.provider, h.store)).resolves.toBe(
      'unmapped'
    );
    expect(h.getReservation).not.toHaveBeenCalled();
    expect(h.updateMappedContact).not.toHaveBeenCalled();
  });

  it('rejects a reservation that now belongs to a different guest', async () => {
    const h = harness(fixture({ externalId: 'other-guest' }));
    await expect(
      syncPmsGuestContact(ctx, h.provider, h.store)
    ).rejects.toMatchObject({
      code: 'guest_mismatch',
    } satisfies Partial<PmsGuestSyncError>);
    expect(h.updateMappedContact).not.toHaveBeenCalled();
  });

  it('does not erase an E.164 CRM phone when PMS only has an unqualified local number', async () => {
    const h = harness(fixture({ phone: '9876543210' }));
    await syncPmsGuestContact(ctx, h.provider, h.store);
    expect(h.updateMappedContact).toHaveBeenCalledWith(
      expect.objectContaining({ phone: null })
    );
  });

  it('passes an explicit phone clear to the version-checked RPC', async () => {
    const h = harness(fixture({ phone: null }));
    await syncPmsGuestContact(ctx, h.provider, h.store);
    expect(h.updateMappedContact).toHaveBeenCalledWith(
      expect.objectContaining({ phone: '' })
    );
  });
});

describe('incremental PMS guest snapshots', () => {
  const guest = { externalId: ctx.externalGuestId, externalPropertyId: ctx.externalPropertyId,
    updatedAt: '2026-11-21T13:15:25.123456Z', fullName: 'Synthetic guest',
    email: null, phone: null, clearedFields: ['phone' as const] };
  it('uses source version and explicit phone clear without another HTTP fetch', async () => {
    const h = harness();
    expect(await applyPmsGuestDelta(ctx, guest, h.store)).toBe('updated');
    expect(h.getReservation).not.toHaveBeenCalled();
    expect(h.updateMappedContact).toHaveBeenCalledWith(expect.objectContaining({
      occurredAt: guest.updatedAt, sourceVersion: true, phone: '',
    }));
  });
  it('does not mutate an unrelated or unmapped guest', async () => {
    const h = harness();
    await expect(applyPmsGuestDelta(ctx, {...guest, externalPropertyId: 'wrong'}, h.store)).rejects.toMatchObject({code: 'guest_mismatch'});
    h.findLinkedReservation.mockResolvedValue(null as never);
    expect(await applyPmsGuestDelta(ctx, guest, h.store)).toBe('unmapped');
    expect(h.updateMappedContact).not.toHaveBeenCalled();
  });
  it('does not silently swallow a persisted phone conflict', async () => {
    const h = harness();
    h.updateMappedContact.mockRejectedValue(new PmsGuestSyncError('conflict', 'phone_conflict'));
    await expect(applyPmsGuestDelta(ctx, guest, h.store)).rejects.toMatchObject({code:'phone_conflict'});
  });
});
