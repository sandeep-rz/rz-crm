import { PmsProviderError } from '@/lib/integrations/pms/provider';
import type { AiTool, AiToolCall } from '../providers/tools';
import type { ChatMessage } from '../types';
import type { AgentRoom, BookingPms, Guests, Offer, Quote } from './pms';

const date = { type: 'string', description: 'YYYY-MM-DD' };
const guestFields = {
  adults: { type: 'integer', minimum: 1 },
  children: { type: 'integer', minimum: 0, description: 'Ages 2 to 12' },
  infants: { type: 'integer', minimum: 0, description: 'Under 2' },
  pets: { type: 'integer', minimum: 0 },
};
const quoteFields = {
  type: 'object',
  properties: {
    check_in: date,
    check_out: date,
    rooms: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          room: { type: 'string', description: 'Room label, for example R1' },
          ...guestFields,
          meal_plan: {
            type: 'string',
            description:
              'Exact meal plan name from search_stays. Leave out for room only.',
          },
        },
        required: ['room', 'adults'],
      },
    },
    offer: {
      type: 'string',
      description:
        'Exact offer or coupon name, only if the guest wants it applied.',
    },
    intro: {
      type: 'string',
      description:
        "One short friendly line in the guest's language, placed before the message. No prices, dates or links.",
    },
    closing: {
      type: 'string',
      description:
        "One short line in the guest's language, placed after the message. No prices, dates or links.",
    },
  },
  required: ['check_in', 'check_out', 'rooms', 'intro', 'closing'],
};

export const BOOKING_TOOLS: AiTool[] = [
  {
    name: 'search_stays',
    description:
      'Live availability and total price of every room for one stay. Prices are for one room holding all the guests. Set guests per room if the guest wants several rooms.',
    parameters: {
      type: 'object',
      properties: { check_in: date, check_out: date, ...guestFields },
      required: ['check_in', 'check_out', 'adults'],
    },
  },
  {
    name: 'show_quote',
    description:
      'Sends the guest the full price breakdown for the chosen room. The closing line should ask if they want to book.',
    parameters: quoteFields,
  },
  {
    name: 'send_booking_link',
    description:
      'Sends the payment link. Only after the guest has said yes to a quote. Use the same details as that quote.',
    parameters: quoteFields,
  },
];

/** `reply` ends the turn with a message written by us. `result` goes back to the model. */
export type ToolOutcome =
  { reply: string; handoff?: boolean } | { result: string };

class ToolInputError extends Error {}

const REASONS: Record<string, string> = {
  check_in_in_past: 'Check-in is in the past. Ask for new dates.',
  invalid_dates: 'Check-out must be after check-in.',
  stay_too_long: 'A stay can be at most 90 nights.',
  property_not_found: 'This property cannot be booked online right now.',
  room_not_found: 'This room cannot be booked online right now.',
  rate_not_found: 'This meal plan is no longer available.',
  too_many_guests: 'Too many guests for this room.',
  too_many_pets: 'Too many pets for this room.',
  not_available: 'This room is not available on these dates.',
  not_bookable_online: 'This room cannot be booked online.',
  rooms_cannot_be_combined: 'These rooms cannot be booked together.',
  cannot_quote: 'This stay cannot be priced online.',
};

export async function runBookingTool(
  pms: BookingPms,
  history: ChatMessage[],
  call: AiToolCall
): Promise<ToolOutcome> {
  try {
    if (!call.args) throw new ToolInputError('Arguments must be an object.');
    if (call.name === 'search_stays') return await search(pms, call.args);
    if (call.name === 'show_quote' || call.name === 'send_booking_link')
      return await quote(
        pms,
        history,
        call.args,
        call.name === 'send_booking_link'
      );
    throw new ToolInputError('Unknown tool.');
  } catch (err) {
    if (err instanceof ToolInputError) return failed(err.message);
    if (err instanceof PmsProviderError) {
      const code = err.diagnostics?.providerCode ?? '';
      if (REASONS[code]) return failed(REASONS[code]);
      if (code === 'invalid_request')
        return failed('The dates or guest numbers are not valid.');
    }
    console.error(
      '[booking agent]',
      call.name,
      err instanceof PmsProviderError ? err.code : 'unexpected failure'
    );
    return { reply: '', handoff: true };
  }
}

const failed = (error: string): ToolOutcome => ({
  result: JSON.stringify({ error }),
});

function readDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    throw new ToolInputError(`${field} must be YYYY-MM-DD.`);
  return value;
}
function readGuests(raw: Record<string, unknown>): Guests {
  const count = (key: keyof Guests, min: number) => {
    const value = raw[key] ?? (min === 0 ? 0 : undefined);
    if (!Number.isInteger(value) || (value as number) < min)
      throw new ToolInputError(`${key} must be a whole number.`);
    return value as number;
  };
  return {
    adults: count('adults', 1),
    children: count('children', 0),
    infants: count('infants', 0),
    pets: count('pets', 0),
  };
}
const sameName = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

const offerValue = (offer: Offer) =>
  offer.value_type === 'percentage'
    ? `${offer.value}% off`
    : `${money(offer.value)} off`;

async function search(
  pms: BookingPms,
  args: Record<string, unknown>
): Promise<ToolOutcome> {
  const result = await pms.search({
    check_in: readDate(args.check_in, 'check_in'),
    check_out: readDate(args.check_out, 'check_out'),
    ...readGuests(args),
  });
  const byId = new Map(pms.rooms.map((room) => [room.id, room]));
  return {
    result: JSON.stringify({
      nights: result.nights,
      available: result.available.flatMap((row) => {
        const room = byId.get(row.id);
        if (!room) return [];
        return {
          room: room.ref,
          name: room.name,
          total_including_tax: money(row.total),
          confirmation: row.instant
            ? 'instant after payment'
            : 'host has to accept',
          meal_plans: row.rates.map((rate) => rate.name),
          offers: row.offers.map((offer) => ({
            name: offer.name,
            saves: offerValue(offer),
            ...(offer.extra_nights_needed > 0
              ? { needs_extra_nights: offer.extra_nights_needed }
              : {}),
          })),
        };
      }),
      unavailable: result.unavailable.flatMap((row) => {
        const room = byId.get(row.id);
        return room
          ? {
              room: room.ref,
              name: room.name,
              reason: REASONS[row.reason ?? ''] ?? REASONS.not_available,
            }
          : [];
      }),
    }),
  };
}

async function quote(
  pms: BookingPms,
  history: ChatMessage[],
  args: Record<string, unknown>,
  wantsLink: boolean
): Promise<ToolOutcome> {
  const stay = {
    check_in: readDate(args.check_in, 'check_in'),
    check_out: readDate(args.check_out, 'check_out'),
  };
  if (!Array.isArray(args.rooms) || args.rooms.length === 0)
    throw new ToolInputError('Choose a room first.');
  const chosen = args.rooms.map((raw: unknown) => {
    const row = (raw ?? {}) as Record<string, unknown>;
    const room = pms.rooms.find((r) => r.ref === row.room);
    if (!room) throw new ToolInputError('Unknown room label.');
    return {
      room,
      guests: readGuests(row),
      mealPlan: typeof row.meal_plan === 'string' ? row.meal_plan.trim() : '',
    };
  });
  const propertyId = chosen[0].room.propertyId;
  if (chosen.some((row) => row.room.propertyId !== propertyId))
    throw new ToolInputError(
      'Rooms in different properties need separate quotes.'
    );

  // The model only knows names, so meal plans and offers are matched to IDs here.
  const offerName = typeof args.offer === 'string' ? args.offer.trim() : '';
  let offer: Offer | undefined;
  const rateIds: (string | undefined)[] = chosen.map(() => undefined);
  if (offerName || chosen.some((row) => row.mealPlan)) {
    const results = await Promise.all(
      chosen.map((row) => pms.search({ ...stay, ...row.guests }))
    );
    chosen.forEach((row, i) => {
      const found = results[i].available.find((r) => r.id === row.room.id);
      if (!found) {
        const reason = results[i].unavailable.find(
          (r) => r.id === row.room.id
        )?.reason;
        throw new ToolInputError(
          REASONS[reason ?? ''] ?? REASONS.not_available
        );
      }
      if (row.mealPlan) {
        const rate = found.rates.find((r) => sameName(r.name, row.mealPlan));
        if (!rate)
          throw new ToolInputError(
            `Meal plans for this room: ${found.rates.map((r) => r.name).join(', ') || 'none'}.`
          );
        rateIds[i] = rate.id;
      }
      offer ??= found.offers.find((o) => sameName(o.name, offerName));
    });
    if (offerName && !offer)
      throw new ToolInputError('This offer does not exist for this stay.');
    if (offer && offer.extra_nights_needed > 0)
      throw new ToolInputError(
        `This offer needs ${offer.extra_nights_needed} more night(s).`
      );
  }

  const result = await pms.quote({
    property_id: propertyId,
    ...stay,
    rooms: chosen.map((row, i) => ({
      room_id: row.room.id,
      ...row.guests,
      ...(rateIds[i] ? { rate_id: rateIds[i] } : {}),
    })),
    ...(offer?.id ? { offer_id: offer.id } : {}),
    ...(offer?.coupon ? { coupon: offer.coupon } : {}),
  });
  if (offer && !(offer.coupon ? result.coupon_applied : result.offer_applied))
    throw new ToolInputError(
      'This offer does not apply to this stay. Tell the guest and quote without it.'
    );

  const card = quoteCard(
    result,
    chosen.map((row) => row.room)
  );
  const intro = safeLine(args.intro);
  const closing = safeLine(args.closing);

  // The link goes out only if the guest has seen exactly this quote. A changed price,
  // room, date or guest count shows the new quote instead.
  const seen = history.some(
    (turn) => turn.role === 'assistant' && turn.content.includes(card)
  );
  if (!wantsLink || !seen) {
    const others = result.offers.filter(
      (o) => o.extra_nights_needed === 0 && !offer
    );
    return {
      reply: join(
        wantsLink ? '' : intro,
        card,
        others.length > 0 &&
          `Offers you can use: ${others.map((o) => (o.name.includes(String(o.value)) ? o.name : `${o.name} (${offerValue(o)})`)).join(', ')}`,
        (wantsLink ? '' : closing) || 'Would you like to book this?'
      ),
    };
  }
  if (result.payment !== 'website' || !result.checkout_url)
    return { reply: intro, handoff: true };
  return {
    reply: join(
      intro || 'Here is your booking link:',
      result.checkout_url,
      result.instant
        ? 'Your booking is confirmed once the payment goes through.'
        : 'The host confirms your booking after you complete this step.',
      closing
    ),
  };
}

const join = (...parts: (string | false)[]) =>
  parts.filter(Boolean).join('\n\n');

/** Model text placed around our message must not carry its own prices or links. */
function safeLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  const line = value.trim();
  return line.length > 300 || /\d{3}|₹|\brs\b|\binr\b|https?:|www\./i.test(line)
    ? ''
    : line;
}

export function money(value: number): string {
  return `₹${value.toLocaleString('en-IN', {
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}
const showDate = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(`${iso}T00:00:00Z`));
const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

export function quoteCard(result: Quote, rooms: AgentRoom[]): string {
  const several = result.rooms.length > 1;
  return [
    `${showDate(result.check_in)} to ${showDate(result.check_out)} (${plural(result.nights, 'night', 'nights')})`,
    ...result.rooms.map((room, i) =>
      [
        `*${room.name}*${room.rate ? ` with ${room.rate.name}` : ''}`,
        `${rooms[i].propertyName}`,
        [
          plural(room.adults, 'adult', 'adults'),
          room.children > 0 && plural(room.children, 'child', 'children'),
          room.infants > 0 && plural(room.infants, 'infant', 'infants'),
          room.pets > 0 && plural(room.pets, 'pet', 'pets'),
        ]
          .filter(Boolean)
          .join(', '),
        '',
        ...room.lines.map(
          (line) =>
            `${line.label}: ${line.amount < 0 ? '-' : ''}${money(Math.abs(line.amount))}`
        ),
        several && `Room total: ${money(room.total)}`,
      ]
        .filter((line) => line !== false)
        .join('\n')
    ),
    `*Total: ${money(result.total)}*${
      result.pay_later > 0
        ? `\nPay ${money(result.pay_now)} now and ${money(result.pay_later)} later, or the full amount now.`
        : ''
    }`,
    ...[
      ...new Set(
        result.rooms.flatMap((room) =>
          room.cancellation_policy
            ? `Cancellation (${room.cancellation_policy.name}): ${room.cancellation_policy.description ?? 'see the booking page'}`
            : []
        )
      ),
    ],
  ].join('\n\n');
}
