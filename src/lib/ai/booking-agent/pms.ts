import type { SupabaseClient } from '@supabase/supabase-js';
import { PmsHttpClient } from '@/lib/integrations/pms/http-client';
import {
  PmsProviderError,
  type PmsIntegrationContext,
} from '@/lib/integrations/pms/provider';

const BASE = '/v1/integrations/rz-crm';
/** Room facts change rarely. Prices and availability are never cached. */
const FACTS_TTL_MS = 5 * 60_000;

export interface AgentRoom {
  /** Short label the model uses instead of a long ID. */
  ref: string;
  id: string;
  name: string;
  propertyId: number;
  propertyName: string;
  location: string;
  /** Cover photo link, already at a size WhatsApp accepts. */
  image: string | null;
  /** Up to 10 photos in the host's order. */
  photos: { image: string; space: string }[];
  facts: string;
}
export interface Guests {
  adults: number;
  children: number;
  infants: number;
  pets: number;
}
export interface Offer {
  id: string | null;
  coupon: string | null;
  name: string;
  value: number;
  value_type: 'percentage' | 'fixed';
  extra_nights_needed: number;
}
export interface SearchResult {
  nights: number;
  available: {
    id: string;
    instant: boolean;
    max_guests: number | null;
    total: number;
    rates: { id: string; name: string }[];
    offers: Offer[];
  }[];
  unavailable: { id: string; reason: string | null }[];
}
export interface Quote {
  property: { id: number; name: string };
  check_in: string;
  check_out: string;
  nights: number;
  instant: boolean;
  rooms: (Guests & {
    name: string;
    rate: { name: string } | null;
    lines: { label: string; amount: number }[];
    total: number;
    cancellation_policy: { name: string; description: string | null } | null;
  })[];
  total: number;
  pay_now: number;
  pay_later: number;
  offer_applied: boolean;
  coupon_applied: boolean;
  offers: Offer[];
  payment: 'website' | 'host_gateway';
  checkout_url: string | null;
  /** Set when this stay can be paid inside WhatsApp. */
  whatsapp_payment?: {
    provider: 'razorpay';
    merchant_id: string | null;
  } | null;
}
export interface QuoteInput {
  property_id: number;
  check_in: string;
  check_out: string;
  rooms: (Guests & { room_id: string; rate_id?: string })[];
  offer_id?: string;
  coupon?: string;
}

export interface PaymentInput extends QuoteInput {
  request_id: string;
  pay: 'advance' | 'full';
  total: number;
  amount: number;
  guest: { name: string; phone: string; email: string };
}
export interface StartedPayment {
  id: string;
  reference: string;
  status: 'pending' | 'paid';
  amount_paise: number;
  expires_at: string;
  seller: { name: string; city: string | null; postal_code: string | null };
}
export interface PaymentState {
  id: string;
  status: 'pending' | 'booked' | 'cancelled' | 'expired' | 'not_confirmed';
  refund_by: 'host' | 'bank' | null;
  booking_url: string | null;
}

/** A confirmed booking made on the website. Amounts are in rupees. */
export interface WebsiteBooking {
  reservation_id: string;
  check_in: string;
  check_out: string;
  total: number;
  paid: number;
  rooms: (Guests & { name: string })[];
  booking_url: string;
}

/** Everything the agent may use from the PMS for one CRM workspace. */
export interface BookingPms {
  rooms: AgentRoom[];
  search(
    input: { check_in: string; check_out: string } & Guests
  ): Promise<SearchResult>;
  quote(input: QuoteInput): Promise<Quote>;
  startPayment(input: PaymentInput): Promise<StartedPayment>;
  /** Read back from the host's Razorpay account while the answer is still open. */
  readPayment(id: string): Promise<PaymentState>;
  /** The newest confirmed website booking made with this phone number. */
  findBooking(input: {
    property_id: number;
    phone: string;
    since: string;
  }): Promise<WebsiteBooking | null>;
}

const cache = new Map<
  string,
  { at: number; value: Promise<BookingPms | null> }
>();

/** Null when the workspace has no connected PMS or no room on its website. */
export function loadBookingPms(
  db: SupabaseClient,
  accountId: string
): Promise<BookingPms | null> {
  const hit = cache.get(accountId);
  if (hit && Date.now() - hit.at < FACTS_TTL_MS) return hit.value;
  const value = connect(db, accountId);
  cache.set(accountId, { at: Date.now(), value });
  value.catch(() => {
    if (cache.get(accountId)?.value === value) cache.delete(accountId);
  });
  return value;
}

export async function connect(
  db: SupabaseClient,
  accountId: string,
  makeClient: () => Pick<PmsHttpClient, 'get' | 'post'> = () =>
    new PmsHttpClient()
): Promise<BookingPms | null> {
  const { data: integration, error } = await db
    .from('pms_integrations')
    .select('id,provider,external_account_id')
    .eq('account_id', accountId)
    .eq('provider', 'rukiye_zara')
    .eq('status', 'connected')
    .maybeSingle();
  if (error) throw error;
  if (!integration) return null;

  const { data: properties, error: propertyError } = await db
    .from('pms_properties')
    .select('external_property_id')
    .eq('account_id', accountId)
    .eq('pms_integration_id', integration.id)
    .eq('status', 'active')
    .order('external_property_id');
  if (propertyError) throw propertyError;
  if (!properties?.length) return null;

  const client = makeClient();
  const context: PmsIntegrationContext = {
    integrationId: integration.id,
    accountId,
    provider: integration.provider,
    externalAccountId: integration.external_account_id,
  };

  // Each property has its own key, and any valid one covers the whole host. Move on when
  // the CRM was just switched off for a property.
  let lastError: unknown;
  for (const property of properties) {
    const scope = {
      integration: context,
      externalPropertyId: String(property.external_property_id),
    };
    let facts: {
      data: {
        properties: {
          id: number;
          name: string;
          location: string;
          rooms: {
            id: string;
            name: string;
            image?: string | null;
            photos?: AgentRoom['photos'];
            text: string;
          }[];
        }[];
      };
    };
    try {
      facts = await client.get(`${BASE}/rooms`, undefined, scope);
    } catch (err) {
      if (
        err instanceof PmsProviderError &&
        (err.code === 'authentication' || err.code === 'access_denied')
      ) {
        lastError = err;
        continue;
      }
      throw err;
    }
    const rooms = facts.data.properties
      .flatMap((p) =>
        p.rooms.map((room) => ({
          id: room.id,
          name: room.name,
          propertyId: p.id,
          propertyName: p.name,
          location: p.location,
          image: room.image ?? null,
          photos: room.photos ?? [],
          facts: room.text,
        }))
      )
      .map((room, i) => ({ ref: `R${i + 1}`, ...room }));
    if (rooms.length === 0) return null;
    return {
      rooms,
      search: async (input) =>
        (
          await client.post<{ data: SearchResult }>(
            `${BASE}/search`,
            input,
            scope
          )
        ).data,
      quote: async (input) =>
        (await client.post<{ data: Quote }>(`${BASE}/quote`, input, scope))
          .data,
      startPayment: async (input) =>
        (
          await client.post<{ data: StartedPayment }>(
            `${BASE}/payments`,
            input,
            scope
          )
        ).data,
      readPayment: async (id) =>
        (
          await client.get<{ data: PaymentState }>(
            `${BASE}/payments/${id}`,
            undefined,
            scope
          )
        ).data,
      findBooking: async (input) =>
        (
          await client.post<{ data: { booking: WebsiteBooking | null } }>(
            `${BASE}/bookings/find`,
            input,
            scope
          )
        ).data.booking,
    };
  }
  throw lastError;
}
