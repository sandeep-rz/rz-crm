import { describe, expect, it } from 'vitest';

import { PmsHttpClient } from '../http-client';
import { PmsProviderError } from '../provider';
import { RukiyeZaraPmsProvider, canonicalReservationFrom } from './rukiye-zara';

const reservation = {
  id: 'res-1',
  source_type: 'rz_booking',
  property_id: 22008,
  listing_id: 'listing-1',
  reservation_code: 'RZ-1',
  status: 'confirmed',
  provider_status: 'confirmed',
  check_in: '2026-10-01',
  check_out: '2026-10-03',
  guest: {
    external_guest_id: 'guest-1',
    full_name: 'Guest',
    email: 'guest@example.com',
    phone: '+919999999999',
  },
  occupancy: { adults: 2, children: 1, infants: 0, pets: 0, total: 3 },
  channel: { code: 'direct', name: 'Direct' },
  financial: {
    total_amount: 100,
    paid_amount: 50,
    balance_due: 50,
    currency: 'INR',
    payment_status: 'partial',
  },
  created_at: '2026-09-01T00:00:00Z',
  updated_at: null,
};

function providerFor(body: unknown, status = 200) {
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(new URL(String(input)).origin).toBe('https://pms.example.test');
    expect((init?.headers as Record<string, string>).authorization).toBe(
      'Bearer rzi_' + 'a'.repeat(64)
    );
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return new RukiyeZaraPmsProvider(
    new PmsHttpClient({
      baseUrl: 'https://pms.example.test',
      loadKey: async () => 'rzi_' + 'a'.repeat(64),
      fetchImpl,
    })
  );
}

describe('Rukiye Zara PMS provider adapter', () => {
  it.each([
    {},
    { has_more: true, next_cursor: null },
    { has_more: false, next_cursor: 'unexpected' },
  ])('rejects non-convergent pagination %s', async (pagination) => {
    await expect(
      providerFor({
        contract_version: 'v2',
        sync_watermark: '2026-11-27T00:00:00Z',
        data: [],
        pagination,
      }).listReservations({
        integration: {} as never,
        externalPropertyId: '22008',
      })
    ).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('fetches and normalizes a property', async () => {
    const property = await providerFor({
      data: {
        id: 22008,
        name: 'Villa',
        status: 'active',
        active: true,
        timezone: 'Asia/Kolkata',
        address: { city: 'Goa' },
        currency: 'INR',
        created_at: null,
      },
    }).getProperty({ integration: {} as never, externalPropertyId: '22008' });
    expect(property.externalId).toBe('22008');
    expect(property.address.city).toBe('Goa');
    expect(property.timezone).toBe('Asia/Kolkata');
    expect(property).not.toHaveProperty('communication');
  });

  it('discards legacy hospitality fields from provider responses', async () => {
    const property = await providerFor({
      data: {
        id: 22008,
        name: 'Villa',
        status: 'active',
        active: true,
        timezone: null,
        address: {},
        currency: 'INR',
        created_at: null,
        communication: {
          map_url: ' https://maps.example/villa ',
          caretaker_phone: null,
        },
      },
    }).getProperty({ integration: {} as never, externalPropertyId: '22008' });

    expect(property).not.toHaveProperty('communication');
    expect(JSON.stringify(property)).not.toContain('maps.example');
  });

  it('normalizes numeric property ids and reservation fields', async () => {
    const result = await providerFor({
      contract_version: 'v2',
      sync_watermark: '2026-09-01T00:00:00.000001Z',
      data: [{ kind: 'native', reservation }],
      pagination: { next_cursor: 'next', has_more: true },
    }).listReservations({
      integration: {} as never,
      externalPropertyId: '22008',
      limit: 50,
    });
    expect(result.items[0].externalPropertyId).toBe('22008');
    expect(result.items[0].guest.externalId).toBe('guest-1');
    expect(result.nextCursor).toBe('next');
  });

  it('uses the canonical reservation detail response', async () => {
    const result = await providerFor({
      contract_version: 'v2',
      data: { kind: 'native', reservation },
    }).getCanonicalReservation({
      integration: {} as never,
      sourceType: 'bookings',
      externalPropertyId: '22008',
      externalReservationId: 'res-1',
    });
    expect(result.externalId).toBe('res-1');
  });

  it('accepts marketplace aliases on a native reservation with a PMS guest id', async () => {
    const guestId = '00000000-0000-4000-8000-000000000004';
    const retired = '00000000-0000-4000-8000-000000000005';
    const result = await providerFor({
      contract_version: 'v2',
      data: {
        kind: 'native',
        reservation: {
          ...reservation,
          guest: { ...reservation.guest, external_guest_id: guestId },
          retired_guest_ids: [retired],
        },
      },
    }).getCanonicalReservation({
      integration: {} as never,
      sourceType: 'bookings',
      externalPropertyId: '22008',
      externalReservationId: 'res-1',
    });
    expect(result.guest.externalId).toBe(guestId);
    expect(result.retiredGuestIds).toEqual([retired]);
  });

  it('does not accept an obsolete room source selector', async () => {
    await expect(
      providerFor({}).getCanonicalReservation({
        integration: {} as never,
        sourceType: 'pms_bookings',
        externalPropertyId: '22008',
        externalReservationId: 'room-1',
      })
    ).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('maps upstream auth, access, rate-limit, not-found, and temporary failures', async () => {
    const failures: Array<[number, string]> = [
      [401, 'authentication'],
      [403, 'access_denied'],
      [404, 'not_found'],
      [429, 'rate_limited'],
      [503, 'upstream_temporary'],
    ];
    for (const [status, code] of failures) {
      await expect(
        providerFor({}, status).getProperty({
          integration: {} as never,
          externalPropertyId: '1',
        })
      ).rejects.toMatchObject({ code });
    }
  });

  it('rejects malformed provider responses and invalid limits', async () => {
    await expect(
      providerFor({ data: [] }).listReservations({
        integration: {} as never,
        externalPropertyId: '1',
        limit: 201,
      })
    ).rejects.toBeInstanceOf(PmsProviderError);
    await expect(
      providerFor({ data: [{}], pagination: {} }).listReservations({
        integration: {} as never,
        externalPropertyId: '1',
      })
    ).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('forwards the cursor, max-safe limit, and updated_since watermark', async () => {
    let requested = '';
    const fetchImpl = async (input: RequestInfo | URL) => {
      requested = String(input);
      return new Response(
        JSON.stringify({
          contract_version: 'v2',
          sync_watermark: '2026-09-01T00:00:00.000001Z',
          data: [],
          pagination: { next_cursor: null, has_more: false },
        }),
        { status: 200 }
      );
    };
    const client = new PmsHttpClient({
      baseUrl: 'https://pms.example.test',
      loadKey: async () => 'rzi_' + 'a'.repeat(64),
      fetchImpl,
    });
    await new RukiyeZaraPmsProvider(client).listReservations({
      integration: {} as never,
      externalPropertyId: '22008',
      limit: 200,
      cursor: 'cursor-1',
      updatedSince: '2026-09-28T10:06:11.328Z',
    });
    expect(requested).toContain('limit=100');
    expect(new URL(requested).pathname).toContain('/reservations');
    expect(requested).toContain('cursor=cursor-1');
    expect(new URL(requested).searchParams.get('updated_since')).toBe(
      '2026-09-28T10:06:11.328Z'
    );
  });

  it('accepts omitted nullable provider fields', async () => {
    const result = await providerFor({
      contract_version: 'v2',
      sync_watermark: '2026-09-01T00:00:00.000001Z',
      data: [
        {
          kind: 'native',
          reservation: {
            ...reservation,
            guest: { external_guest_id: null },
            occupancy: {},
            financial: {},
          },
        },
      ],
      pagination: { next_cursor: null, has_more: false },
    }).listReservations({
      integration: {} as never,
      externalPropertyId: '22008',
    });
    expect(result.items[0].guest.fullName).toBeNull();
    expect(result.items[0].occupancy.adults).toBeNull();
  });

  it('maps an aborted request to a distinct timeout', async () => {
    const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
      await new Promise((resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) return reject(new Error('aborted'));
        signal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
        setTimeout(resolve, 20);
      });
      return new Response('{}', { status: 200 });
    };
    await expect(
      new RukiyeZaraPmsProvider(
        new PmsHttpClient({
          baseUrl: 'https://pms.example.test',
          loadKey: async () => 'rzi_' + 'a'.repeat(64),
          fetchImpl,
          timeoutMs: 1,
        })
      ).getProperty({ integration: {} as never, externalPropertyId: '1' })
    ).rejects.toMatchObject({ code: 'timeout' });
  });
});

describe('canonical parent contract', () => {
  const parent = {
    source_record_id: '00000000-0000-4000-8000-000000000001',
    property_id: 22008,
    reservation_code: 'PARENT',
    canonical_status: 'confirmed',
    cancelled_rooms: 0,
    checkin_date: '2026-12-01',
    checkout_date: '2026-12-03',
    expected_guest_count: 4,
    total_amount: null,
    paid_amount: null,
    balance_due: null,
    payment_status: null,
    source_version: '9007199254740993',
    guest_resolution: 'ambiguous',
    guest: { external_guest_id: 'must-not-be-used', phone: '+919999999999' },
    rooms: [
      {
        booking_id: '00000000-0000-4000-8000-000000000002',
        listing_id: 'listing-a',
      },
      {
        booking_id: '00000000-0000-4000-8000-000000000003',
        listing_id: 'listing-b',
      },
    ],
  };
  it('maps one- and multi-room RZ parent responses under the same public source', () => {
    for (const rooms of [parent.rooms.slice(0, 1), parent.rooms]) {
      const reservation = {
        ...parent,
        source_type: 'rz_booking',
        identity_kind: 'reservation',
        rooms: rooms.map((room) => ({ ...room, status: 'confirmed' })),
      };
      const mapped = canonicalReservationFrom({
        kind: 'commercial',
        reservation,
      });
      expect(mapped.externalId).toBe(parent.source_record_id);
      expect(mapped.sourceType).toBe('reservations');
      expect(mapped.canonicalAliases).toEqual(
        rooms.map((room) => room.booking_id)
      );
      expect(mapped.commercialRooms).toHaveLength(rooms.length);
      expect(() =>
        canonicalReservationFrom({
          kind: 'commercial',
          reservation: { ...reservation, identity_kind: undefined },
        })
      ).toThrow();
    }
  });
  it('retains lossless version and aliases without choosing a guest or listing', () => {
    const mapped = canonicalReservationFrom({
      kind: 'pms',
      reservation: parent,
    });
    expect(mapped.sourceVersion).toBe('9007199254740993');
    expect(mapped.canonicalAliases).toEqual(
      parent.rooms.map((r) => r.booking_id)
    );
    expect(mapped.guest.externalId).toBeNull();
    expect(mapped.guest.phone).toBeNull();
    expect(mapped.externalListingId).toBe('');
    expect(mapped.financial.totalAmount).toBeNull();
  });
  it.each([undefined, 0, '0', '-1', '9223372036854775808', 9007199254740992])(
    'rejects invalid version %s',
    (version) => {
      expect(() =>
        canonicalReservationFrom({
          kind: 'pms',
          reservation: { ...parent, source_version: version },
        })
      ).toThrow(PmsProviderError);
    }
  );
  it('keeps Direct Website as the channel of a booking from the host own domain', () => {
    const mapped = canonicalReservationFrom({
      kind: 'pms',
      reservation: {
        ...parent,
        source_type: 'pms_booking',
        channel_code: 'Direct Website',
        canonical_channel_name: 'Direct Website',
        channel_name: 'Direct Website',
        total_amount: 4200,
        paid_amount: 4200,
        balance_due: 0,
        payment_status: 'paid',
      },
    });
    expect(mapped.channel).toEqual({
      code: 'Direct Website',
      name: 'Direct Website',
    });
    expect(mapped.sourceType).toBe('pms_reservations');
    expect(mapped.financial.paidAmount).toBe(4200);
  });
  it('keeps guest identity resolved when phone is explicitly cleared', () => {
    const mapped = canonicalReservationFrom({
      kind: 'pms',
      reservation: {
        ...parent,
        guest_resolution: 'resolved',
        guest: {
          external_guest_id: 'guest',
          phone: null,
          cleared_fields: ['phone'],
        },
      },
    });
    expect(mapped.guestResolution).toBe('resolved');
  });
  it('accepts only source-verified retired guest IDs for resolved canonical guests', () => {
    const active = '00000000-0000-4000-8000-000000000004';
    const retired = '00000000-0000-4000-8000-000000000005';
    const snapshot = {
      ...parent,
      guest_resolution: 'resolved',
      guest: { external_guest_id: active },
    };
    expect(
      canonicalReservationFrom({
        kind: 'pms',
        reservation: { ...snapshot, retired_guest_ids: [retired] },
      }).retiredGuestIds
    ).toEqual([retired]);
    for (const ids of [[active], [retired, retired], ['not-a-uuid']])
      expect(() =>
        canonicalReservationFrom({
          kind: 'pms',
          reservation: { ...snapshot, retired_guest_ids: ids },
        })
      ).toThrow(PmsProviderError);
    expect(() =>
      canonicalReservationFrom({
        kind: 'pms',
        reservation: { ...parent, retired_guest_ids: [retired] },
      })
    ).toThrow(PmsProviderError);
  });
  it('rejects duplicate aliases and malformed parent identities', () => {
    expect(() =>
      canonicalReservationFrom({
        kind: 'pms',
        reservation: { ...parent, rooms: [parent.rooms[0], parent.rooms[0]] },
      })
    ).toThrow(PmsProviderError);
    expect(() =>
      canonicalReservationFrom({
        kind: 'pms',
        reservation: { ...parent, source_record_id: 'wrong' },
      })
    ).toThrow(PmsProviderError);
  });
});

describe('guest delta adapter', () => {
  const updatedAt = '2026-12-06T06:00:00.123456Z';
  const guest = {
    external_guest_id: '00000000-0000-4000-8000-000000000001',
    property_id: 22008,
    full_name: 'Synthetic guest',
    email: null,
    phone: null,
    cleared_fields: ['phone'],
    updated_at: updatedAt,
  };
  const page = {
    contract_version: 'v1',
    sync_watermark: updatedAt,
    data: [guest],
    pagination: { has_more: false, next_cursor: null },
  };
  const input = {
    integration: {} as never,
    externalPropertyId: '22008',
    updatedSince: null,
    cursor: null,
    limit: 10,
  };
  it('preserves source version and cleared fields', async () => {
    const result = await providerFor(page).listGuests(input);
    expect(result.syncWatermark).toBe(updatedAt);
    expect(result.items[0]).toMatchObject({
      updatedAt,
      clearedFields: ['phone'],
      phone: null,
    });
  });
  it('rejects cross-property rows and invalid versions', async () => {
    for (const bad of [
      { ...guest, property_id: 7 },
      { ...guest, updated_at: 'not-a-date' },
    ]) {
      await expect(
        providerFor({ ...page, data: [bad] }).listGuests(input)
      ).rejects.toMatchObject({ code: 'invalid_response' });
    }
  });
});
