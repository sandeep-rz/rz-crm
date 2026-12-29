import type {
  InteractiveButtonsPayload,
  InteractiveCarouselPayload,
  InteractivePaymentPayload,
} from '@/lib/whatsapp/interactive';
import { INTERACTIVE_LIMITS } from '@/lib/whatsapp/meta-api';
import type { AgentRoom, Guests } from './pms';

export type BookingMessage =
  | InteractiveButtonsPayload
  | InteractiveCarouselPayload
  | InteractivePaymentPayload;

/** What a button carries, so a tap needs no AI to understand it. */
export interface StayChoice extends Guests {
  roomId: string;
  check_in: string;
  check_out: string;
  offer?: string;
}
export type TapAction =
  | 'details'
  | 'photos'
  | 'rules'
  | 'choose'
  | 'book'
  | 'advance'
  | 'full'
  | 'change';
export interface BookingTap extends StayChoice {
  action: TapAction;
}

const PREFIX = 'rzb';
const TITLES: Record<TapAction, string> = {
  details: 'See details',
  photos: 'See photos',
  rules: 'House rules',
  choose: 'Choose this room',
  book: 'Yes, book',
  advance: 'Pay advance',
  full: 'Pay full',
  change: 'Change something',
};

/** Null when an unusually long offer name does not fit in a button. */
export function stayButton(
  action: TapAction,
  stay: StayChoice,
  title = TITLES[action]
): { id: string; title: string } | null {
  const id = [
    PREFIX,
    action,
    stay.roomId,
    stay.check_in,
    stay.check_out,
    [stay.adults, stay.children, stay.infants, stay.pets].join('.'),
    stay.offer ?? '',
  ].join('|');
  return id.length <= INTERACTIVE_LIMITS.buttonIdMaxLength &&
    title.length <= INTERACTIVE_LIMITS.buttonTitleMaxLength
    ? { id, title }
    : null;
}

export function readTap(id: string | null | undefined): BookingTap | null {
  const [prefix, action, roomId, check_in, check_out, guests, ...offer] = (
    id ?? ''
  ).split('|');
  if (prefix !== PREFIX || !(action in TITLES) || !guests) return null;
  const [adults, children, infants, pets] = guests.split('.').map(Number);
  return {
    action: action as TapAction,
    roomId,
    check_in,
    check_out,
    adults,
    children,
    infants,
    pets,
    ...(offer.join('|') ? { offer: offer.join('|') } : {}),
  };
}

/** A message with buttons, or nothing when WhatsApp would refuse it. */
export function withButtons(
  body: string,
  buttons: ({ id: string; title: string } | null)[],
  image?: string | null
): BookingMessage | undefined {
  const usable = buttons.filter((button) => button !== null);
  return usable.length > 0 && body.length <= INTERACTIVE_LIMITS.bodyMaxLength
    ? {
        kind: 'buttons',
        body,
        buttons: usable,
        ...(image ? { header_image: image } : {}),
      }
    : undefined;
}

export interface RoomOption {
  room: AgentRoom;
  /** One or two facts picked for this guest. */
  detail: string;
  /** Guest limit, price and offer, written by our code. */
  limit: string;
  price: string;
  stay: StayChoice;
}

/** Photo cards need 2 to 10 rooms that all have a photo. One room becomes a photo with buttons. */
export function roomsMessage(
  body: string,
  options: RoomOption[]
): BookingMessage | undefined {
  const buttons = (stay: StayChoice) => [
    stayButton('details', stay),
    stayButton('choose', stay),
  ];
  if (options.length === 1) {
    const [only] = options;
    return withButtons(
      `${body}\n\n${cardText(only)}`,
      buttons(only.stay),
      only.room.image
    );
  }
  if (
    options.length > INTERACTIVE_LIMITS.maxCards ||
    body.length > INTERACTIVE_LIMITS.bodyMaxLength
  )
    return undefined;
  const cards = options.flatMap((option) => {
    const usable = buttons(option.stay).filter((button) => button !== null);
    return option.room.image && usable.length === 2
      ? { image: option.room.image, body: cardText(option), buttons: usable }
      : [];
  });
  return cards.length === options.length
    ? { kind: 'carousel', body, cards }
    : undefined;
}

/** Three short lines. The price always survives; the extra facts are cut first. */
export function cardText({ room, detail, limit, price }: RoomOption): string {
  const name = `*${clip(cleanName(room.name), 45)}*`;
  const left =
    INTERACTIVE_LIMITS.cardBodyMaxLength - name.length - price.length - 2;
  const facts = [detail, limit].filter(Boolean).join(' · ');
  const line =
    facts.length <= left
      ? facts
      : [clip(detail, left - limit.length - 3), limit]
          .filter(Boolean)
          .join(' · ');
  return [name, clip(line, left), price].filter(Boolean).join('\n');
}

/** Hosts add hashtags to listing names for search. They waste space on a card. */
const cleanName = (name: string) =>
  name
    .replace(/#\S+|\*/g, '')
    .replace(/\s+/g, ' ')
    .trim() || 'Room';

export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return max < 8 ? '' : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** One slider: the host's first photos, each named after its space. */
export function photosMessage(
  room: AgentRoom,
  stay: StayChoice
): BookingMessage | undefined {
  const choose = stayButton('choose', stay);
  const photos = room.photos.slice(0, INTERACTIVE_LIMITS.maxCards);
  if (!choose || photos.length < INTERACTIVE_LIMITS.minCards) return undefined;
  return {
    kind: 'carousel',
    body: `Photos of *${cleanName(room.name)}*`,
    cards: photos.map(({ image, space }) => ({
      image,
      body: clip(space.replace(/\s+/g, ' '), 60),
      buttons: [choose],
    })),
  };
}

const SECTIONS =
  /\n(?=(?:Description|Host's written house rules|Guest access|Paid extras|Other details|Before booking):\n|Not specified, ask the host: )/;

/** Our own one-line facts, kept apart from the text the host typed. */
function readFacts(room: AgentRoom) {
  const [head, ...notes] = room.facts.split(SECTIONS);
  const lines = new Map(
    head.split('\n').map((line) => {
      const at = line.indexOf(': ');
      return [line.slice(0, at), line.slice(at + 2)] as const;
    })
  );
  const written = "Host's written house rules:\n";
  return {
    /** Empty when the host has not set it. */
    get: (label: string) => {
      const value = lines.get(label) ?? '';
      return value === 'Not specified' ? '' : value;
    },
    labels: [...lines.keys()],
    houseRules:
      notes.find((note) => note.startsWith(written))?.slice(written.length) ??
      '',
  };
}
type Facts = ReturnType<typeof readFacts>;

const count = (value: string, one: string, many: string) =>
  value && `${value} ${value === '1' ? one : many}`;
const row = (icon: string, ...parts: string[]) => {
  const text = parts.filter(Boolean).join(' · ');
  return text && `${icon} ${text}`;
};
const block = (...lines: string[]) => lines.filter(Boolean).join('\n');

const times = (facts: Facts) =>
  (['Check-in', 'Check-out'] as const).map((label) => {
    const value = facts.get(label);
    return row(
      label === 'Check-in' ? '🕑' : '🕚',
      value &&
        `${label}: ${value.startsWith('Unclear') ? 'Ask the host' : value}`
    );
  });

/** What guests look for first. Everything else is only counted. */
const AMENITY_ROWS: [string, RegExp][] = [
  ['❄️', /^(air conditioning|heating)$/i],
  ['📶', /^(wifi|workdesk|tv)$/i],
  ['🍳', /^(fridge|mini fridge|microwave|kettle|cooking basics)$/i],
  ['🚿', /^(hot water|washing machine)$/i],
  ['🛗', /^lift$/i],
  ['🅿️', /parking/i],
  ['🏊', /^(pool|jacuzzi|gym)$/i],
  ['🥐', /^free breakfast$/i],
];

/** A short summary for the "See details" button. */
export function roomDetails(room: AgentRoom): string {
  const facts = readFacts(room);
  const amenities = facts.get('Amenities').split(', ').filter(Boolean);
  const rows = AMENITY_ROWS.map(([icon, wanted]) =>
    row(icon, ...amenities.filter((name) => wanted.test(name)))
  ).filter(Boolean);
  const more = amenities.filter(
    (name) => !AMENITY_ROWS.some(([, wanted]) => wanted.test(name))
  ).length;
  // Bedrooms and bathrooms are counted above, but a guest must know when one is shared.
  const spaces = facts
    .get('Spaces')
    .split(', ')
    .filter(
      (space) =>
        /\(shared\)$/.test(space) ||
        !/bedroom|washroom|bathroom|^\d*( \(private\))?$/i.test(space)
    )
    .map((space) => space.replace(/ \(private\)$/, ''));
  const policy = facts.labels.find((label) =>
    label.startsWith('Standard cancellation policy')
  );
  return clip(
    [
      block(`*${cleanName(room.name)}*`, row('📍', room.propertyName)),
      block(
        row(
          '🏠',
          facts.get('Type'),
          facts.get('Guest limit').split(', ')[0].replace(/^up/, 'Up')
        ),
        row(
          '🛏️',
          count(facts.get('Bedrooms'), 'bedroom', 'bedrooms'),
          count(facts.get('Bathrooms'), 'bathroom', 'bathrooms')
        ),
        row('🛋️', clip(spaces.join(', '), 150))
      ),
      rows.length > 0
        ? block(
            '*What you get*',
            ...rows,
            more > 0
              ? `✨ ${more} more ${more === 1 ? 'amenity' : 'amenities'}`
              : ''
          )
        : '',
      block(...times(facts)),
      policy ? `*Cancellation*\n${facts.get(policy)}` : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    INTERACTIVE_LIMITS.bodyMaxLength
  );
}

/** Switches the host set, then the rules the host wrote. Unset switches are left out. */
export function roomRules(room: AgentRoom): string {
  const facts = readFacts(room);
  const switches = facts.labels
    .filter((label) => / allowed( indoors| outdoors)?$/.test(label))
    .map((label) => {
      const value = facts.get(label);
      const name = label.replace(' allowed', '');
      if (!value) return '';
      if (value.startsWith('Unclear')) return `❔ ${name}: ask the host`;
      return value === 'No'
        ? `❌ ${name}: not allowed`
        : `✅ ${name}: allowed${value.replace(/^Yes/, '')}`;
    });
  const quiet = facts.get('Quiet hours');
  const known = [
    `*House rules: ${cleanName(room.name)}*`,
    block(...times(facts)),
    block(
      ...switches,
      quiet && quiet !== 'None set'
        ? `🌙 Quiet hours: ${quiet.replace(/^Yes, /, '')}`
        : ''
    ),
  ]
    .filter(Boolean)
    .join('\n\n');
  if (!facts.houseRules) return known;
  const title = '\n\n*From the host*\n';
  const ending = '\n\nThis list is longer. Ask me about anything else.';
  const left = INTERACTIVE_LIMITS.bodyMaxLength - known.length - title.length;
  return (
    known +
    title +
    (facts.houseRules.length <= left
      ? facts.houseRules
      : clip(facts.houseRules, left - ending.length) + ending)
  );
}
