import { describe, expect, it, vi } from 'vitest';

import type { PmsProvider, PmsReservation } from './provider';
import {
  PmsGuestSyncError,
  syncPmsGuestContact,
  applyPmsGuestDelta,
  resolveVerifiedPmsGuestConflict,
  type GuestSyncContext,
  type GuestSyncStore,
  type GuestBootstrapResult,
  type LinkedGuestReservation,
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
    sourceType: 'bookings',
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
  const getCanonicalReservation = vi.fn(async () => reservation);
  const provider = {
    provider: 'rukiye_zara',
    getCanonicalReservation,
  } as unknown as PmsProvider;
  const findLinkedReservation = vi.fn(async () => ({
    externalId: 'reservation-1',
    sourceType: 'pms_reservations',
  }));
  const findAnchorReservation = vi.fn(
    async (): Promise<LinkedGuestReservation | null> => null
  );
  const bootstrapGuestContact = vi.fn(
    async (): Promise<GuestBootstrapResult> => ({
      outcome: 'no_reservations',
    })
  );
  const updateMappedContact = vi.fn(async () => true);
  const store: GuestSyncStore = {
    findLinkedReservation,
    findAnchorReservation,
    bootstrapGuestContact,
    updateMappedContact,
  };
  return {
    provider,
    store,
    getCanonicalReservation,
    findLinkedReservation,
    findAnchorReservation,
    bootstrapGuestContact,
    updateMappedContact,
  };
}

describe('PMS guest.updated contact sync', () => {
  it('rejects the obsolete room-level guest mapping without fallback', async () => {
    const h = harness();
    h.findLinkedReservation.mockResolvedValue({
      externalId: 'room-1',
      sourceType: 'pms_bookings',
    });
    await expect(
      syncPmsGuestContact(ctx, h.provider, h.store)
    ).resolves.toMatchObject({ outcome: 'unmapped' });
    expect(h.getCanonicalReservation).not.toHaveBeenCalled();
    expect(h.updateMappedContact).not.toHaveBeenCalled();
  });
  it('does not fall back to a reservation read for a shared guest', async () => {
    const h = harness();
    await expect(
      syncPmsGuestContact(ctx, h.provider, h.store)
    ).rejects.toMatchObject({ code: 'invalid_guest' });
    expect(h.getCanonicalReservation).not.toHaveBeenCalled();
  });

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
    await expect(
      syncPmsGuestContact(ctx, h.provider, h.store)
    ).resolves.toMatchObject({ outcome: 'updated' });
    expect(h.getCanonicalReservation).not.toHaveBeenCalled();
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
    h.findLinkedReservation.mockResolvedValue({
      externalId: 'reservation-1',
      sourceType: 'bookings',
    });
    await expect(
      syncPmsGuestContact(ctx, h.provider, h.store)
    ).resolves.toMatchObject({ outcome: 'updated' });
    expect(h.getCanonicalReservation).toHaveBeenCalledWith({
      integration: ctx.integration,
      externalPropertyId: ctx.externalPropertyId,
      externalReservationId: 'reservation-1',
      sourceType: 'bookings',
    });
    expect(h.updateMappedContact).toHaveBeenCalledWith({
      ...ctx,
      name: 'Tamal Pal',
      email: 'taman.pal@gmail.com',
      phone: '+919876543210',
    });
  });

  it('accepts a stored marketplace guest id after the native stay moves to the PMS guest', async () => {
    const h = harness();
    h.findLinkedReservation.mockResolvedValue({
      externalId: 'reservation-1',
      sourceType: 'bookings',
    });
    h.getCanonicalReservation.mockResolvedValue({
      ...fixture(),
      guest: { ...fixture().guest, externalId: 'pms-guest' },
      retiredGuestIds: [ctx.externalGuestId],
    });
    await expect(
      syncPmsGuestContact(ctx, h.provider, h.store)
    ).resolves.toMatchObject({ outcome: 'updated' });
    expect(h.updateMappedContact).toHaveBeenCalled();
  });

  it('does not bootstrap when no reservation exists for the guest', async () => {
    const h = harness();
    h.findLinkedReservation.mockResolvedValue(null as never);
    h.findAnchorReservation.mockResolvedValue(null as never);
    h.provider.getGuest = vi.fn(async () => ({
      externalId: ctx.externalGuestId,
      externalPropertyId: ctx.externalPropertyId,
      fullName: 'Example Guest',
      email: null,
      phone: null,
      clearedFields: [],
    }));
    await expect(
      syncPmsGuestContact(ctx, h.provider, h.store)
    ).resolves.toMatchObject({ outcome: 'unmapped' });
    expect(h.getCanonicalReservation).not.toHaveBeenCalled();
    expect(h.bootstrapGuestContact).not.toHaveBeenCalled();
    expect(h.updateMappedContact).not.toHaveBeenCalled();
  });

  it('bootstraps an unmapped guest when a reservation exists', async () => {
    const h = harness();
    h.findLinkedReservation.mockResolvedValue(null as never);
    h.findAnchorReservation.mockResolvedValue({
      externalId: 'reservation-1',
      sourceType: 'pms_reservations',
    });
    h.bootstrapGuestContact.mockResolvedValue({
      outcome: 'bootstrapped',
      reservationIds: ['res-1'],
    });
    h.provider.getGuest = vi.fn(async () => ({
      externalId: ctx.externalGuestId,
      externalPropertyId: ctx.externalPropertyId,
      fullName: 'Example Guest',
      email: null,
      phone: '+919876543210',
      clearedFields: [],
      updatedAt: ctx.occurredAt,
    }));
    await expect(
      syncPmsGuestContact(ctx, h.provider, h.store)
    ).resolves.toMatchObject({
      outcome: 'bootstrapped',
      reservationIds: ['res-1'],
    });
    expect(h.bootstrapGuestContact).toHaveBeenCalled();
    expect(h.updateMappedContact).toHaveBeenCalled();
  });

  it('rejects a reservation that now belongs to a different guest', async () => {
    const h = harness(fixture({ externalId: 'other-guest' }));
    h.findLinkedReservation.mockResolvedValue({
      externalId: 'reservation-1',
      sourceType: 'bookings',
    });
    await expect(
      syncPmsGuestContact(ctx, h.provider, h.store)
    ).rejects.toMatchObject({
      code: 'guest_mismatch',
    } satisfies Partial<PmsGuestSyncError>);
    expect(h.updateMappedContact).not.toHaveBeenCalled();
  });

  it('does not erase an E.164 CRM phone when PMS only has an unqualified local number', async () => {
    const h = harness(fixture({ phone: '9876543210' }));
    h.findLinkedReservation.mockResolvedValue({
      externalId: 'reservation-1',
      sourceType: 'bookings',
    });
    await syncPmsGuestContact(ctx, h.provider, h.store);
    expect(h.updateMappedContact).toHaveBeenCalledWith(
      expect.objectContaining({ phone: null })
    );
  });

  it('passes an explicit phone clear to the version-checked RPC', async () => {
    const h = harness(fixture({ phone: null }));
    h.findLinkedReservation.mockResolvedValue({
      externalId: 'reservation-1',
      sourceType: 'bookings',
    });
    await syncPmsGuestContact(ctx, h.provider, h.store);
    expect(h.updateMappedContact).toHaveBeenCalledWith(
      expect.objectContaining({ phone: '' })
    );
  });
});

describe('incremental PMS guest snapshots', () => {
  const guest = {
    externalId: ctx.externalGuestId,
    externalPropertyId: ctx.externalPropertyId,
    updatedAt: '2026-11-21T13:15:25.123456Z',
    fullName: 'Synthetic guest',
    email: null,
    phone: null,
    clearedFields: ['phone' as const],
  };
  it('uses source version and explicit phone clear without another HTTP fetch', async () => {
    const h = harness();
    expect(await applyPmsGuestDelta(ctx, guest, h.store)).toMatchObject({
      outcome: 'updated',
    });
    expect(h.getCanonicalReservation).not.toHaveBeenCalled();
    expect(h.updateMappedContact).toHaveBeenCalledWith(
      expect.objectContaining({
        occurredAt: guest.updatedAt,
        sourceVersion: true,
        phone: '',
      })
    );
  });
  it('applies commercial parent guest deltas with the canonical source version', async () => {
    const h = harness();
    h.findLinkedReservation.mockResolvedValue({
      externalId: 'rz-parent:reservation-1',
      sourceType: 'reservations',
    });
    expect(await applyPmsGuestDelta(ctx, guest, h.store)).toMatchObject({
      outcome: 'updated',
    });
    expect(h.getCanonicalReservation).not.toHaveBeenCalled();
    expect(h.updateMappedContact).toHaveBeenCalledWith(
      expect.objectContaining({
        occurredAt: guest.updatedAt,
        sourceVersion: true,
        phone: '',
      })
    );
  });
  it('does not mutate an unrelated or unmapped guest', async () => {
    const h = harness();
    await expect(
      applyPmsGuestDelta(
        ctx,
        { ...guest, externalPropertyId: 'wrong' },
        h.store
      )
    ).rejects.toMatchObject({ code: 'guest_mismatch' });
    h.findLinkedReservation.mockResolvedValue(null as never);
    expect(await applyPmsGuestDelta(ctx, guest, h.store)).toMatchObject({
      outcome: 'unmapped',
    });
    expect(h.updateMappedContact).not.toHaveBeenCalled();
  });
  it('does not silently swallow a persisted phone conflict', async () => {
    const h = harness();
    h.updateMappedContact.mockRejectedValue(
      new PmsGuestSyncError('conflict', 'phone_conflict')
    );
    await expect(applyPmsGuestDelta(ctx, guest, h.store)).rejects.toMatchObject(
      { code: 'phone_conflict' }
    );
  });
});

describe('verified guest conflict resolution', () => {
  const input = {
    ...ctx,
    expectedContactId: 'old-contact',
    targetContactId: 'verified-contact',
    expectedSourceAt: '2026-11-21T13:15:25.123456Z',
    verifiedPhone: '+919876543210',
  };
  function setup(sourceType = 'pms_reservations') {
    const h = harness();
    const getGuest = vi.fn(async () => ({
      externalId: ctx.externalGuestId,
      externalPropertyId: ctx.externalPropertyId,
      updatedAt: input.expectedSourceAt,
      fullName: 'Synthetic guest',
      email: null,
      phone: input.verifiedPhone,
      clearedFields: [] as Array<'name' | 'email' | 'phone'>,
    }));
    h.provider.getGuest = getGuest;
    const rpc = vi.fn(async () => ({ data: 1, error: null }));
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({
        data: {
          external_reservation_id: 'r1',
          metadata: { source_type: sourceType },
        },
        error: null,
      })),
    };
    const admin = { rpc, from: vi.fn(() => query) };
    return { provider: h.provider, getGuest, admin, rpc };
  }
  it('rechecks the canonical guest before atomic remapping', async () => {
    const h = setup();
    await expect(
      resolveVerifiedPmsGuestConflict(input, h.provider, h.admin as never)
    ).resolves.toBe(1);
    expect(h.rpc).toHaveBeenCalledWith(
      'resolve_pms_guest_phone_conflict',
      expect.objectContaining({
        p_account_id: ctx.accountId,
        p_integration_id: ctx.integration.integrationId,
        p_expected_contact_id: input.expectedContactId,
        p_target_contact_id: input.targetContactId,
        p_expected_source_at: input.expectedSourceAt,
        p_verified_phone: input.verifiedPhone,
      })
    );
  });
  it('permits a verified commercial-parent guest conflict resolution', async () => {
    const h = setup('reservations');
    await expect(
      resolveVerifiedPmsGuestConflict(input, h.provider, h.admin as never)
    ).resolves.toBe(1);
    expect(h.rpc).toHaveBeenCalledTimes(1);
  });
  it('rejects stale or changed canonical identity without calling SQL', async () => {
    const h = setup();
    const guest = await h.getGuest();
    for (const changed of [
      { ...guest, externalPropertyId: 'other-property' },
      { ...guest, updatedAt: '2026-11-21T13:15:25.123457Z' },
      { ...guest, phone: '+919999999999' },
      { ...guest, clearedFields: ['phone' as const] },
    ]) {
      h.getGuest.mockResolvedValueOnce(changed);
      await expect(
        resolveVerifiedPmsGuestConflict(input, h.provider, h.admin as never)
      ).rejects.toMatchObject({ code: 'guest_mismatch' });
    }
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it('does not report success when the transactional guard refuses the remap', async () => {
    const h = setup();
    h.rpc.mockResolvedValueOnce({ data: 0, error: null });
    await expect(
      resolveVerifiedPmsGuestConflict(input, h.provider, h.admin as never)
    ).rejects.toMatchObject({ code: 'storage_error' });
  });
});
