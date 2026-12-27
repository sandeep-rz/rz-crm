import type {
  InteractiveButtonsPayload,
  InteractiveCarouselPayload,
} from '@/lib/whatsapp/interactive';
import { INTERACTIVE_LIMITS } from '@/lib/whatsapp/meta-api';
import type { AgentRoom, Guests } from './pms';

export type BookingMessage =
  InteractiveButtonsPayload | InteractiveCarouselPayload;

/** What a button carries, so a tap needs no AI to understand it. */
export interface StayChoice extends Guests {
  roomId: string;
  check_in: string;
  check_out: string;
  offer?: string;
}
export type TapAction = 'details' | 'choose' | 'book' | 'change';
export interface BookingTap extends StayChoice {
  action: TapAction;
}

const PREFIX = 'rzb';
const TITLES: Record<TapAction, string> = {
  details: 'See details',
  choose: 'Choose this room',
  book: 'Yes, book',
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

const DETAIL_LINES =
  /^(Type|Guest limit|Bedrooms|Bathrooms|Check-in|Check-out|Spaces|Amenities|Standard cancellation policy[^:]*): (?!Not specified|Unclear)(.+)$/;

/** Key facts from the room sheet, for the "See details" button. */
export function roomDetails(room: AgentRoom): string {
  const facts = room.facts
    .split('\nDescription:\n')[0]
    .split('\n')
    .flatMap((line) => {
      const [, label, value] = DETAIL_LINES.exec(line) ?? [];
      if (!label) return [];
      const name = label.startsWith('Standard') ? 'Cancellation' : label;
      const list = value.split(', ');
      return `${name}: ${
        name === 'Amenities' && list.length > 12
          ? `${list.slice(0, 12).join(', ')} and more`
          : clip(value, 300)
      }`;
    });
  return clip(
    [`*${cleanName(room.name)}*`, room.propertyName, '', ...facts].join('\n'),
    INTERACTIVE_LIMITS.bodyMaxLength
  );
}
