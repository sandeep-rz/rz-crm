import { RUKIYE_ZARA_PROVIDER } from '../types';
import { PmsHttpClient } from '../http-client';
import {
  PmsProviderError,
  type PmsProperty,
  type PmsGuestProfile,
  type PmsGuestPage,
  type PmsProvider,
  type PmsIntegrationContext,
  type PmsReservation,
  type PmsReservationPage,
} from '../provider';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new PmsProviderError(
      'invalid_response',
      'RZ PMS API returned an invalid object.'
    );
  return value as RecordValue;
};
const stringValue = (
  value: unknown,
  label: string,
  nullable = false
): string | null => {
  if (value === null && nullable) return null;
  if (typeof value !== 'string' || !value.trim())
    throw new PmsProviderError(
      'invalid_response',
      `RZ PMS response is missing ${label}.`
    );
  return value.trim();
};
const nullableString = (value: unknown) =>
  value === null || value === undefined
    ? null
    : stringValue(value, 'a string', true);
const identifier = (value: unknown, label: string): string => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
    return String(value);
  return stringValue(value, label)!;
};
const guestUuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function retiredGuestIdsFrom(
  value: unknown,
  guestId: string | null,
  resolved: boolean
): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > 1000 ||
    value.some(
      (id) => typeof id !== 'string' || !guestUuid.test(id) || id === guestId
    ) ||
    new Set(value).size !== value.length ||
    (value.length > 0 && (!resolved || !guestId || !guestUuid.test(guestId)))
  )
    throw new PmsProviderError(
      'invalid_response',
      'Invalid retired guest identities.'
    );
  return value as string[];
}
const numberValue = (
  value: unknown,
  label: string,
  nullable = true
): number | null => {
  if ((value === null || value === undefined) && nullable) return null;
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new PmsProviderError(
      'invalid_response',
      `RZ PMS response has an invalid ${label}.`
    );
  return value;
};

function propertyFrom(value: unknown): PmsProperty {
  const item = record(value);
  const address = record(item.address);
  return {
    externalId: identifier(item.id, 'property id'),
    name: stringValue(item.name, 'property name')!,
    status: stringValue(item.status, 'property status')!,
    active: item.active === true,
    timezone: nullableString(item.timezone),
    address: Object.fromEntries(
      Object.entries(address).map(([key, v]) => [
        key,
        v === null ? null : stringValue(v, `address.${key}`),
      ])
    ),
    currency: nullableString(item.currency),
    createdAt: nullableString(item.created_at),
  };
}

const reservationStatus = (value: unknown): PmsReservation['status'] => {
  if (value === 'pending' || value === 'confirmed' || value === 'cancelled') {
    return value;
  }

  throw new PmsProviderError(
    'invalid_response',
    `RZ PMS response has an invalid canonical reservation status: ${String(value)}.`
  );
};

function reservationFrom(value: unknown): PmsReservation {
  const item = record(value);
  if (item.source_type !== 'rz_booking')
    throw new PmsProviderError(
      'invalid_response',
      'Invalid native reservation source.'
    );
  const guest = record(item.guest);
  const occupancy = record(item.occupancy);
  const channel = record(item.channel);
  const financial = record(item.financial);
  const guestId = nullableString(guest.external_guest_id);
  const retired = retiredGuestIdsFrom(
    item.retired_guest_ids,
    guestId,
    guestId !== null
  );
  return {
    externalId: stringValue(item.id, 'reservation id')!,
    sourceType: 'bookings',
    externalPropertyId: identifier(item.property_id, 'property_id'),
    externalListingId: stringValue(item.listing_id, 'listing_id')!,
    reservationCode: stringValue(item.reservation_code, 'reservation_code')!,
    status: reservationStatus(item.status),
    providerStatus: stringValue(item.provider_status, 'provider_status')!,
    checkIn: nullableString(item.check_in),
    checkOut: nullableString(item.check_out),
    guest: {
      externalId: guestId,
      fullName: nullableString(guest.full_name),
      email: nullableString(guest.email),
      phone: nullableString(guest.phone),
    },
    occupancy: {
      adults: numberValue(occupancy.adults, 'adults'),
      children: numberValue(occupancy.children, 'children'),
      infants: numberValue(occupancy.infants, 'infants'),
      pets: numberValue(occupancy.pets, 'pets'),
      total: numberValue(occupancy.total, 'occupancy total'),
    },
    channel: {
      code: nullableString(channel.code),
      name: nullableString(channel.name),
    },
    financial: {
      totalAmount: numberValue(financial.total_amount, 'total_amount'),
      paidAmount: numberValue(financial.paid_amount, 'paid_amount'),
      balanceDue: numberValue(financial.balance_due, 'balance_due'),
      currency: nullableString(financial.currency),
      paymentStatus: nullableString(financial.payment_status),
    },
    createdAt: nullableString(item.created_at),
    updatedAt: nullableString(item.updated_at),
    ...(retired !== undefined ? { retiredGuestIds: retired } : {}),
  };
}

// Canonical parent contract. A multi-room stay has no single listing identity.
export function canonicalReservationFrom(value: unknown): PmsReservation {
  const wrapper = record(value);
  if (wrapper.kind === 'native') return reservationFrom(wrapper.reservation);
  const commercial = wrapper.kind === 'commercial';
  if (wrapper.kind !== 'pms' && !commercial)
    throw new PmsProviderError('invalid_response', 'Invalid reservation kind.');
  const r = record(wrapper.reservation);
  if (
    commercial &&
    (r.source_type !== 'rz_booking' || r.identity_kind !== 'reservation')
  )
    throw new PmsProviderError(
      'invalid_response',
      'Invalid commercial reservation source.'
    );
  const rooms = Array.isArray(r.rooms) ? r.rooms.map(record) : [];
  if (!rooms.length)
    throw new PmsProviderError(
      'invalid_response',
      'Missing reservation rooms.'
    );
  const aliases = rooms.map((room) =>
    identifier(room.booking_id, 'room booking')
  );
  if (
    !guestUuid.test(String(r.source_record_id)) ||
    aliases.some((id) => !guestUuid.test(id)) ||
    new Set(aliases).size !== aliases.length ||
    typeof r.source_version !== 'string' ||
    !/^[1-9]\d{0,18}$/.test(r.source_version) ||
    BigInt(r.source_version) > BigInt('9223372036854775807')
  )
    throw new PmsProviderError(
      'invalid_response',
      'Invalid canonical identity or source version.'
    );
  const listings = [
    ...new Set(
      rooms.map((room) => identifier(room.listing_id, 'room listing'))
    ),
  ];
  const guest = r.guest_resolution === 'resolved' ? record(r.guest) : {};
  const retired = retiredGuestIdsFrom(
    r.retired_guest_ids,
    typeof guest.external_guest_id === 'string'
      ? guest.external_guest_id
      : null,
    r.guest_resolution === 'resolved'
  );
  return {
    externalId: identifier(r.source_record_id, 'parent reservation'),
    sourceType: commercial ? 'reservations' : 'pms_reservations',
    externalPropertyId: identifier(r.property_id, 'property'),
    externalListingId: listings.length === 1 ? listings[0] : '',
    reservationCode: stringValue(r.reservation_code, 'reservation code')!,
    status: reservationStatus(r.canonical_status),
    providerStatus:
      r.canonical_status === 'confirmed' && Number(r.cancelled_rooms) > 0
        ? 'partially_cancelled'
        : String(r.canonical_status),
    checkIn: nullableString(r.checkin_date),
    checkOut: nullableString(r.checkout_date),
    guest: {
      externalId: nullableString(guest.external_guest_id),
      fullName: nullableString(guest.full_name),
      email: nullableString(guest.email),
      phone: nullableString(guest.phone),
    },
    occupancy: {
      adults: commercial ? numberValue(r.adults, 'adults') : null,
      children: commercial ? numberValue(r.children, 'children') : null,
      infants: commercial ? numberValue(r.infants, 'infants') : null,
      pets: commercial ? numberValue(r.pets, 'pets') : null,
      total: numberValue(r.expected_guest_count, 'occupancy'),
    },
    channel: {
      code: nullableString(r.channel_code),
      name: nullableString(r.canonical_channel_name ?? r.channel_name),
    },
    financial: {
      totalAmount: numberValue(r.total_amount, 'total amount'),
      paidAmount: numberValue(r.paid_amount, 'paid amount'),
      balanceDue: numberValue(r.balance_due, 'balance due'),
      currency: nullableString(r.currency),
      paymentStatus: nullableString(r.payment_status),
    },
    createdAt: nullableString(r.reservation_created_at),
    updatedAt: nullableString(r.reservation_updated_at),
    sourceVersion: r.source_version as string,
    canonicalAliases: aliases,
    ...(commercial
      ? {
          commercialRooms: rooms.map((room, index) => ({
            bookingId: aliases[index],
            listingId: identifier(room.listing_id, 'room listing'),
            status: stringValue(room.status, 'room status')!,
            checkIn: nullableString(room.checkin_date),
            checkOut: nullableString(room.checkout_date),
            assignedUnitId: nullableString(room.assigned_unit_id),
            rateAddonId: nullableString(room.rate_addon_id),
            adults: numberValue(room.adults, 'room adults'),
            children: numberValue(room.children, 'room children'),
            infants: numberValue(room.infants, 'room infants'),
            pets: numberValue(room.pets, 'room pets'),
            totalAmount: numberValue(room.total_amount, 'room total'),
            paidAmount: numberValue(room.paid_amount, 'room paid amount'),
            balanceDue: numberValue(
              room.balance_due,
              'room outstanding amount'
            ),
            refundAmount: numberValue(room.refund_amount, 'room refund amount'),
          })),
        }
      : {}),
    ...(retired !== undefined ? { retiredGuestIds: retired as string[] } : {}),
    // Identity resolution is independent of phone deliverability.
    // The automation recipient guard verifies the current guest phone.
    guestResolution:
      r.guest_resolution === 'resolved' ? 'resolved' : 'unresolved',
  };
}

export class RukiyeZaraPmsProvider implements PmsProvider {
  readonly provider = RUKIYE_ZARA_PROVIDER;
  constructor(private readonly client = new PmsHttpClient()) {}
  async listGuests(
    input: Parameters<NonNullable<PmsProvider['listGuests']>>[0]
  ): Promise<PmsGuestPage> {
    const response = record(
      await this.client.get(
        `/v1/public/properties/${encodeURIComponent(input.externalPropertyId)}/guests`,
        {
          limit: input.limit,
          cursor: input.cursor ?? undefined,
          updated_since: input.updatedSince ?? undefined,
        },
        {
          integration: input.integration,
          externalPropertyId: input.externalPropertyId,
        }
      )
    );
    const validTime = (v: unknown): v is string =>
      typeof v === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(v) &&
      Number.isFinite(Date.parse(v));
    const pagination = record(response.pagination);
    if (
      response.contract_version !== 'v1' ||
      !validTime(response.sync_watermark) ||
      !Array.isArray(response.data) ||
      response.data.length > input.limit ||
      typeof pagination.has_more !== 'boolean' ||
      (pagination.has_more
        ? typeof pagination.next_cursor !== 'string' || !pagination.next_cursor
        : pagination.next_cursor !== null)
    )
      throw new PmsProviderError(
        'invalid_response',
        'Invalid guest delta page.'
      );
    const items = response.data.map((value) => {
      const guest = record(value);
      const id = identifier(guest.external_guest_id, 'guest id');
      if (
        identifier(guest.property_id, 'property id') !==
          input.externalPropertyId ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id
        ) ||
        !validTime(guest.updated_at) ||
        !Array.isArray(guest.cleared_fields) ||
        !guest.cleared_fields.every(
          (field) => field === 'name' || field === 'email' || field === 'phone'
        ) ||
        !['full_name', 'email', 'phone'].every(
          (key) => guest[key] === null || typeof guest[key] === 'string'
        )
      )
        throw new PmsProviderError(
          'invalid_response',
          'Invalid scoped guest delta.'
        );
      const clearedFields =
        guest.cleared_fields as PmsGuestProfile['clearedFields'];
      return {
        externalId: id,
        externalPropertyId: input.externalPropertyId,
        updatedAt: guest.updated_at,
        clearedFields,
        fullName: clearedFields.includes('name')
          ? null
          : nullableString(guest.full_name),
        email: clearedFields.includes('email')
          ? null
          : nullableString(guest.email),
        phone: clearedFields.includes('phone')
          ? null
          : nullableString(guest.phone),
      };
    });
    return {
      items,
      syncWatermark: response.sync_watermark,
      hasMore: pagination.has_more,
      nextCursor: nullableString(pagination.next_cursor),
    };
  }
  async getGuest({
    integration,
    externalPropertyId,
    externalGuestId,
  }: {
    integration: PmsIntegrationContext;
    externalPropertyId: string;
    externalGuestId: string;
  }): Promise<PmsGuestProfile> {
    const response = record(
      await this.client.get(
        `/v1/public/properties/${encodeURIComponent(externalPropertyId)}/guests/${encodeURIComponent(externalGuestId)}`,
        undefined,
        { integration, externalPropertyId }
      )
    );
    const guest = record(response.data);
    const id = identifier(guest.external_guest_id, 'guest id');
    const property = identifier(guest.property_id, 'property id');
    if (
      response.contract_version !== 'v1' ||
      id !== externalGuestId ||
      property !== externalPropertyId ||
      !Array.isArray(guest.cleared_fields) ||
      !guest.cleared_fields.every(
        (field) => field === 'name' || field === 'email' || field === 'phone'
      ) ||
      !['full_name', 'email', 'phone'].every(
        (key) => guest[key] === null || typeof guest[key] === 'string'
      )
    ) {
      throw new PmsProviderError(
        'invalid_response',
        'Invalid scoped guest profile.'
      );
    }
    const clearedFields =
      guest.cleared_fields as PmsGuestProfile['clearedFields'];
    return {
      externalId: id,
      externalPropertyId: property,
      fullName: clearedFields.includes('name')
        ? null
        : nullableString(guest.full_name),
      email: clearedFields.includes('email')
        ? null
        : nullableString(guest.email),
      phone: clearedFields.includes('phone')
        ? null
        : nullableString(guest.phone),
      clearedFields,
      ...(typeof guest.updated_at === 'string' &&
      Number.isFinite(Date.parse(guest.updated_at))
        ? { updatedAt: guest.updated_at }
        : {}),
    };
  }
  async getProperty({
    integration,
    externalPropertyId,
  }: {
    integration: PmsIntegrationContext;
    externalPropertyId: string;
  }) {
    const response = await this.client.get<{ data: unknown }>(
      `/v1/public/properties/${encodeURIComponent(externalPropertyId)}`,
      undefined,
      { integration, externalPropertyId }
    );
    return propertyFrom(record(response).data);
  }
  async listReservations({
    integration,
    externalPropertyId,
    limit,
    cursor,
    updatedSince,
  }: {
    integration: PmsIntegrationContext;
    externalPropertyId: string;
    limit?: number;
    cursor?: string | null;
    updatedSince?: string | null;
  }): Promise<PmsReservationPage> {
    if (
      limit !== undefined &&
      (!Number.isInteger(limit) || limit < 1 || limit > 200)
    )
      throw new PmsProviderError(
        'configuration',
        'Reservation limit must be between 1 and 200.'
      );
    const response = record(
      await this.client.get(
        `/v1/public/properties/${encodeURIComponent(externalPropertyId)}/reservations`,
        {
          limit: Math.min(limit ?? 100, 100),
          cursor: cursor ?? undefined,
          updated_since: updatedSince ?? undefined,
        },
        { integration, externalPropertyId }
      )
    );
    const data = response.data;
    if (response.contract_version !== 'v2' || !Array.isArray(data))
      throw new PmsProviderError(
        'invalid_response',
        'RZ PMS reservations response is invalid.'
      );
    if (
      typeof response.sync_watermark !== 'string' ||
      !Number.isFinite(Date.parse(response.sync_watermark))
    )
      throw new PmsProviderError(
        'invalid_response',
        'Invalid synchronization watermark.'
      );
    const pagination = record(response.pagination);
    if (
      typeof pagination.has_more !== 'boolean' ||
      (pagination.has_more
        ? typeof pagination.next_cursor !== 'string' ||
          !pagination.next_cursor.trim()
        : pagination.next_cursor !== null)
    )
      throw new PmsProviderError(
        'invalid_response',
        'Invalid reservation pagination.'
      );
    return {
      syncWatermark: response.sync_watermark,
      items: data.map((item) => {
        const reservation = canonicalReservationFrom(item);
        if (reservation.externalPropertyId !== externalPropertyId)
          throw new PmsProviderError(
            'invalid_response',
            'Reservation property mismatch.'
          );
        return reservation;
      }),
      nextCursor: nullableString(pagination.next_cursor),
      hasMore: pagination.has_more === true,
    };
  }
  async getCanonicalReservation({
    integration,
    externalPropertyId,
    externalReservationId,
    sourceType,
  }: {
    integration: PmsIntegrationContext;
    externalPropertyId: string;
    externalReservationId: string;
    sourceType: string;
  }): Promise<PmsReservation> {
    const selector =
      sourceType === 'reservations'
        ? { source_type: 'rz_booking', identity_kind: 'reservation' }
        : sourceType === 'bookings'
          ? { source_type: 'rz_booking' }
          : sourceType === 'pms_reservations'
            ? { source_type: 'pms_booking' }
            : null;
    if (!selector)
      throw new PmsProviderError(
        'invalid_response',
        'Reservation source is required.'
      );
    const response = record(
      await this.client.get(
        `/v1/public/properties/${encodeURIComponent(externalPropertyId)}/reservations/${encodeURIComponent(externalReservationId)}`,
        selector,
        { integration, externalPropertyId }
      )
    );
    if (response.contract_version !== 'v2')
      throw new PmsProviderError(
        'invalid_response',
        'Invalid canonical contract.'
      );
    const reservation = canonicalReservationFrom(response.data);
    if (
      reservation.externalPropertyId !== externalPropertyId ||
      reservation.sourceType !== sourceType ||
      reservation.externalId !== externalReservationId
    )
      throw new PmsProviderError(
        'invalid_response',
        'Canonical reservation scope mismatch.'
      );
    return reservation;
  }
}
