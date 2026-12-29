import { describe, expect, it, vi } from 'vitest';
import type { generateWithTools } from '../providers/tools';
import type { AiConfig, ChatMessage } from '../types';
import { cardText, readTap, stayButton, type BookingTap } from './cards';
import type { AgentRoom, BookingPms, Offer, Quote } from './pms';
import { runBookingAgent } from './run';
import { answerTap } from './taps';

const stay = { check_in: '2027-01-12', check_out: '2027-01-14' };
const guests = { adults: 2, children: 0, infants: 0, pets: 0 };
const offer: Offer = {
  id: 'offer-1',
  coupon: null,
  name: '22% off for 2+ nights',
  value: 22,
  value_type: 'percentage',
  extra_nights_needed: 0,
};
const makeRoom = (n: number, image: string | null = `https://x.test/${n}`) => ({
  ref: `R${n}`,
  id: `b6b6b97f-994c-4e18-a133-3b448be65b5${n}`,
  name: `Room ${n} #balcony`,
  propertyId: 7,
  propertyName: 'Hill House',
  location: 'Manali',
  image,
  photos: Array.from({ length: 12 }, (_, i) => ({
    image: `https://x.test/photo-${i + 1}`,
    space: i < 2 ? 'Living area' : 'Bedroom 1',
  })),
  facts: [
    `Room: Room ${n}`,
    'Type: An Entire Place',
    'Guest limit: up to 3 guests, up to 2 adults',
    'Bedrooms: 1',
    'Bathrooms: 2',
    'Check-in: From 2:00 pm',
    'Check-out: Not specified',
    'Unmarried couples allowed: Yes',
    'Events and parties allowed: No',
    'Pets allowed: Unclear, ask the host',
    'Smoking allowed indoors: Not specified',
    'Quiet hours: 10:00 pm to 7:00 am',
    'Amenities: Wifi, Lift, Hammock, Fridge, Microwave',
    'Spaces: Bedroom 1 (private), Washroom (shared), Kitchen (private), 1 (private)',
    'Standard cancellation policy (a chosen rate can have its own): Moderate. Free until 5 days before.',
    'Description:',
    'Type: long text from the host',
    "Host's written house rules:",
    'No outside visitors',
    'Pets allowed: Yes',
    'Not specified, ask the host: Parking',
  ].join('\n'),
});

function fakePms(rooms: AgentRoom[]) {
  const quote = vi.fn<BookingPms['quote']>(async (input) => {
    const total = input.offer_id ? 4586 : 5880;
    return {
      property: { id: 7, name: 'Hill House' },
      ...stay,
      nights: 2,
      instant: true,
      rooms: [
        {
          ...guests,
          name: 'Room 1',
          rate: null,
          lines: [{ label: 'Room for 2 nights', amount: total }],
          total,
          cancellation_policy: null,
        },
      ],
      total,
      pay_now: total,
      pay_later: 0,
      offer_applied: !!input.offer_id,
      coupon_applied: false,
      offers: [offer],
      payment: 'website',
      checkout_url: 'https://x.test/checkout',
    } satisfies Quote;
  });
  return {
    rooms,
    search: vi.fn<BookingPms['search']>(async () => ({
      nights: 2,
      available: rooms.map((room) => ({
        id: room.id,
        instant: true,
        max_guests: 3,
        total: 5880,
        rates: [],
        offers: [offer],
      })),
      unavailable: [],
    })),
    quote,
    startPayment: vi.fn<BookingPms['startPayment']>(),
    findBooking: vi.fn<BookingPms['findBooking']>(),
    readPayment: vi.fn<BookingPms['readPayment']>(),
  };
}

const showRooms = (pms: BookingPms, refs: string[]) => {
  const call = (name: string, args: Record<string, unknown>) => ({
    text: '',
    calls: [{ id: name, name, args: { ...stay, adults: 2, ...args } }],
    usage: null,
  });
  return runBookingAgent({
    config: { systemPrompt: null } as AiConfig,
    pms,
    messages: [{ role: 'user', content: '12 to 14 Jan, 2 people' }],
    knowledge: [],
    generate: vi
      .fn<typeof generateWithTools>()
      .mockResolvedValueOnce(call('search_stays', {}))
      .mockResolvedValueOnce(
        call('show_rooms', {
          intro: 'Yeh rooms available hain!',
          rooms: refs.map((room) => ({ room, detail: 'Private balcony' })),
        })
      ),
  });
};
const tap = (
  pms: BookingPms,
  change: Partial<BookingTap>,
  history: ChatMessage[] = []
) =>
  answerTap(pms, history, {
    action: 'choose',
    roomId: pms.rooms[0].id,
    ...stay,
    ...guests,
    ...change,
  });

describe('room cards', () => {
  it('sends the chosen rooms as photo cards after one search', async () => {
    const pms = fakePms([makeRoom(1), makeRoom(2), makeRoom(3)]);
    const { text, message } = await showRooms(pms, ['R2', 'R1']);
    expect(pms.search).toHaveBeenCalledOnce();
    if (message?.kind !== 'carousel') throw new Error('expected cards');
    expect(message.body).toBe(
      'Yeh rooms available hain!\n\nTue, 12 Jan 2027 to Thu, 14 Jan 2027, 2 adults'
    );
    expect(message.cards.map((card) => card.image)).toEqual([
      'https://x.test/2',
      'https://x.test/1',
    ]);
    expect(message.cards[0].body).toBe(
      '*Room 2*\nPrivate balcony · Up to 3 guests\n₹5,880 for 2 nights, tax included · 22% off available'
    );
    expect(message.cards[0].buttons.map((b) => b.title)).toEqual([
      'See details',
      'Choose this room',
    ]);
    // The same facts in words: what the AI remembers, and the fallback.
    expect(text).toContain('*Room 1*');
    expect(text).toContain('₹5,880');
  });

  it('uses one photo with buttons for one room, and text when a photo is missing', async () => {
    const one = await showRooms(fakePms([makeRoom(1)]), ['R1']);
    expect(one.message).toMatchObject({
      kind: 'buttons',
      header_image: 'https://x.test/1',
    });
    const missing = fakePms([makeRoom(1), makeRoom(2, null)]);
    const both = await showRooms(missing, ['R1', 'R2']);
    expect(both.message).toBeUndefined();
    expect(both.text).toContain('*Room 2*');
  });

  it('keeps the price when the text is too long for a card', () => {
    const price = '₹5,880 for 2 nights, tax included · 22% off available';
    const text = cardText({
      room: { ...makeRoom(1), name: 'Very long room name '.repeat(9) },
      detail: 'A long detail about the room '.repeat(9),
      limit: 'Up to 3 guests',
      price,
      stay: { roomId: 'x', ...stay, ...guests },
    });
    expect(text.length).toBeLessThanOrEqual(160);
    expect(text.split('\n')).toHaveLength(3);
    expect(text).toContain('Up to 3 guests');
    expect(text.endsWith(price)).toBe(true);
  });
});

describe('button taps', () => {
  it('round-trips the stay and ignores buttons that are not ours', () => {
    const choice = { roomId: 'r1', ...stay, ...guests, offer: 'A|B 20% छूट' };
    expect(readTap(stayButton('book', choice)!.id)).toEqual({
      action: 'book',
      ...choice,
    });
    expect(readTap('flow_button_1')).toBeNull();
    expect(readTap(undefined)).toBeNull();
    expect(
      stayButton('book', { ...choice, offer: 'x'.repeat(250) })
    ).toBeNull();
  });

  it('goes from choosing, to the offer, to the payment link without AI', async () => {
    const pms = fakePms([makeRoom(1)]);
    const history: ChatMessage[] = [];
    const press = async (
      message: Awaited<ReturnType<typeof tap>>,
      title: string
    ) => {
      history.push({ role: 'assistant', content: message.text });
      if (message.message?.kind !== 'buttons') throw new Error('no buttons');
      const button = message.message.buttons.find((b) => b.title === title)!;
      return answerTap(pms, history, readTap(button.id)!);
    };

    const quoted = await tap(pms, {});
    expect(quoted.text).toContain('*Total: ₹5,880*');
    const cheaper = await press(quoted, 'Apply 22% off');
    expect(cheaper.text).toContain('*Total: ₹4,586*');
    const link = await press(cheaper, 'Yes, book');
    expect(link.text).toContain('https://x.test/checkout');
    expect(pms.quote.mock.lastCall![0]).toMatchObject({ offer_id: 'offer-1' });
  });

  it('shows the quote again when the guest has not seen this price', async () => {
    const { text } = await tap(fakePms([makeRoom(1)]), { action: 'book' });
    expect(text).toContain('*Total: ₹5,880*');
    expect(text).not.toContain('https://');
  });

  it('shows known facts only', async () => {
    const { text, message } = await tap(fakePms([makeRoom(1)]), {
      action: 'details',
    });
    expect(text).toBe(
      [
        '*Room 1*\n📍 Hill House',
        '🏠 An Entire Place · Up to 3 guests\n🛏️ 1 bedroom · 2 bathrooms\n🛋️ Washroom (shared), Kitchen',
        '*What you get*\n📶 Wifi\n🍳 Fridge · Microwave\n🛗 Lift\n✨ 1 more amenity',
        '🕑 Check-in: From 2:00 pm',
        '*Cancellation*\nModerate. Free until 5 days before.',
      ].join('\n\n')
    );
    expect(message).toMatchObject({
      header_image: 'https://x.test/1',
      buttons: [
        { title: 'Choose this room' },
        { title: 'See photos' },
        { title: 'House rules' },
      ],
    });
  });

  it('sends the first 10 photos in order, named after their space', async () => {
    const { message, fallback } = await tap(fakePms([makeRoom(1)]), {
      action: 'photos',
    });
    if (message?.kind !== 'carousel') throw new Error('expected photos');
    expect(message.cards).toHaveLength(10);
    expect(message.cards[0]).toMatchObject({
      image: 'https://x.test/photo-1',
      body: 'Living area',
      buttons: [{ title: 'Choose this room' }],
    });
    expect(message.cards[9].image).toBe('https://x.test/photo-10');
    expect(readTap(message.cards[2].buttons[0].id)?.action).toBe('choose');
    expect(fallback).toContain("can't show more photos");
  });

  it('offers photos only when there are enough for a slider', async () => {
    const room = { ...makeRoom(1), photos: makeRoom(1).photos.slice(0, 1) };
    const { message } = await tap(fakePms([room]), { action: 'details' });
    if (message?.kind !== 'buttons') throw new Error('expected buttons');
    expect(message.buttons.map((b) => b.title)).not.toContain('See photos');
    const stale = await tap(fakePms([room]), { action: 'photos' });
    expect(stale.message).toBeUndefined();
    expect(stale.text).toContain("can't show more photos");
  });

  it('shows the rules the host set, then the ones the host wrote', async () => {
    const { text } = await tap(fakePms([makeRoom(1)]), { action: 'rules' });
    expect(text).toBe(
      [
        '*House rules: Room 1*',
        '🕑 Check-in: From 2:00 pm',
        '✅ Unmarried couples: allowed\n❌ Events and parties: not allowed\n❔ Pets: ask the host\n🌙 Quiet hours: 10:00 pm to 7:00 am',
        '*From the host*\nNo outside visitors\nPets allowed: Yes',
      ].join('\n\n')
    );
  });

  it('keeps long house rules within one WhatsApp message', async () => {
    const room = makeRoom(1);
    room.facts = room.facts.replace(
      'No outside visitors',
      'Be kind. '.repeat(300)
    );
    const { text, message } = await tap(fakePms([room]), { action: 'rules' });
    expect(text.length).toBeLessThanOrEqual(1024);
    expect(text).toContain('This list is longer');
    expect(message?.kind).toBe('buttons');
  });

  it('answers when the room was taken or removed', async () => {
    const gone = await tap(fakePms([makeRoom(1)]), { roomId: 'other' });
    expect(gone).toMatchObject({ handoff: false });
    expect(gone.text).toContain('cannot be booked online');
  });
});
