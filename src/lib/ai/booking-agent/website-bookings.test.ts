import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { WebsiteBooking } from './pms';

const h = vi.hoisted(() => ({ sendText: vi.fn(), findBooking: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.sendText }));
vi.mock('./pms', () => ({
  loadBookingPms: async () => ({ findBooking: h.findBooking }),
}));

import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { checkDueBookingLinks, rememberBookingLink } from './website-bookings';

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;

/** Just enough of the Supabase client: filters, updates and upsert. */
const db = {
  from(name: string) {
    const filters: ((row: Row) => boolean)[] = [];
    let patch: Row | null = null;
    let newestFirst = false;
    const rows = (tables[name] ??= []);
    const run = () => {
      const found = rows.filter((row) => filters.every((f) => f(row)));
      if (patch) for (const row of found) Object.assign(row, patch);
      const copy = found.map((row) => ({ ...row }));
      return { data: newestFirst ? copy.reverse() : copy, error: null };
    };
    const where = (test: (row: Row) => boolean) => (filters.push(test), chain);
    const chain = {
      select: () => chain,
      update: (row: Row) => ((patch = row), chain),
      upsert: async (row: Row) => {
        const old = rows.find(
          (r) =>
            r.conversation_id === row.conversation_id &&
            r.pms_property_id === row.pms_property_id
        );
        if (old) Object.assign(old, row);
        else
          rows.push({
            confirmed_reservation_id: null,
            next_check_at: null,
            ...row,
          });
        return { error: null };
      },
      eq: (key: string, value: unknown) => where((r) => r[key] === value),
      in: (key: string, values: unknown[]) =>
        where((r) => values.includes(r[key])),
      lte: (key: string, value: string) =>
        where((r) => !!r[key] && (r[key] as string) <= value),
      gte: (key: string, value: string) =>
        where((r) => (r[key] as string) >= value),
      order: (_: string, options?: { ascending: boolean }) => (
        (newestFirst = options?.ascending === false),
        chain
      ),
      limit: () => chain,
      maybeSingle: async () => ({ data: run().data[0] ?? null, error: null }),
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve(run()).then(resolve),
    };
    return chain;
  },
} as unknown as SupabaseClient;

const ago = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();
const chat = {
  accountId: 'a',
  conversationId: 'c',
  contactId: 'g',
  userId: 'u',
};
const LINK =
  'Here is your booking link:\n\nhttps://hill.test/properties/7/checkout?listingId=x';
const booking: WebsiteBooking = {
  reservation_id: 'r1',
  check_in: '2027-01-12',
  check_out: '2027-01-14',
  total: 8000,
  paid: 2000,
  rooms: [{ name: 'Garden Room', adults: 2, children: 1, infants: 0, pets: 0 }],
  booking_url: 'https://hill.test/manage-booking/t',
};
const link = () => tables.booking_links[0];
const check = () => {
  link().next_check_at = ago(0);
  return checkDueBookingLinks(db, Date.now() + 10_000);
};

beforeEach(async () => {
  vi.clearAllMocks();
  h.sendText.mockResolvedValue({ whatsapp_message_id: 'x' });
  h.findBooking.mockResolvedValue(booking);
  tables = {
    booking_links: [],
    contacts: [{ id: 'g', phone: '+91 98765 43210' }],
    pms_properties: [
      {
        id: 'p',
        account_id: 'a',
        external_property_id: '7',
        status: 'active',
      },
    ],
    messages: [
      { conversation_id: 'c', sender_type: 'customer', created_at: ago(20) },
    ],
    pms_webhook_events: [
      {
        account_id: 'a',
        pms_property_id: 'p',
        event_type: 'reservation.confirmed',
        external_resource_id: 'r1',
        status: 'processed',
        created_at: ago(2),
      },
    ],
    pms_reservations: [
      { id: 'local', account_id: 'a', external_reservation_id: 'rz-parent:r1' },
    ],
    automation_trigger_jobs: [],
  };
  await rememberBookingLink(db, chat, LINK);
});
const job = (status: string, retryable = false) => {
  tables.automation_trigger_jobs = [
    {
      account_id: 'a',
      trigger_type: 'reservation_confirmed',
      pms_reservation_id: 'local',
      status,
      retryable,
    },
  ];
};

describe('remembering the chat', () => {
  it('keeps only messages with a checkout link of a known property', async () => {
    expect(tables.booking_links).toHaveLength(1);
    expect(link()).toMatchObject({
      conversation_id: 'c',
      pms_property_id: 'p',
    });
    tables.booking_links.length = 0;
    await rememberBookingLink(db, chat, 'See https://hill.test/properties/7');
    await rememberBookingLink(db, chat, LINK.replace('/7/', '/8/'));
    expect(tables.booking_links).toHaveLength(0);
  });

  it('keeps the time of the first link, until it is old', async () => {
    link().created_at = ago(60);
    await rememberBookingLink(db, chat, LINK);
    expect(Date.parse(link().created_at as string)).toBeLessThan(
      Date.now() - 50 * 60_000
    );
    link().created_at = ago(4 * 24 * 60);
    await rememberBookingLink(db, chat, LINK);
    expect(Date.parse(link().created_at as string)).toBeGreaterThan(
      Date.now() - 60_000
    );
  });
});

describe('confirming a website booking', () => {
  it('sends the stay, what was paid and the balance, only once', async () => {
    await check();
    await check();
    expect(h.findBooking).toHaveBeenCalledWith({
      property_id: 7,
      phone: '919876543210',
      since: link().created_at,
    });
    expect(h.sendText).toHaveBeenCalledOnce();
    expect(h.sendText.mock.calls[0][0]).toMatchObject({
      conversationId: 'c',
      contactId: 'g',
      text: [
        '✅ Your booking is confirmed!',
        '',
        '*Garden Room*',
        'Tue, 12 Jan 2027 to Thu, 14 Jan 2027',
        '2 adults, 1 child',
        'Paid: ₹2,000',
        'Balance: ₹6,000',
        '',
        'See your booking: https://hill.test/manage-booking/t',
      ].join('\n'),
    });
  });

  it('leaves out the balance when all is paid', async () => {
    h.findBooking.mockResolvedValue({ ...booking, paid: 8000 });
    await check();
    expect(h.sendText.mock.calls[0][0].text).not.toContain('Balance');
  });

  it('says nothing for another guest’s booking', async () => {
    h.findBooking.mockResolvedValue(null);
    await check();
    expect(h.sendText).not.toHaveBeenCalled();
    expect(link().next_check_at).toBeNull();
  });

  it('stays quiet when the host’s automation messaged the guest', async () => {
    job('completed');
    tables.messages.push({
      id: 'm',
      conversation_id: 'c',
      sender_type: 'bot',
      ai_generated: false,
      created_at: ago(1),
    });
    await check();
    expect(h.sendText).not.toHaveBeenCalled();
    expect(link()).toMatchObject({
      confirmed_reservation_id: 'r1',
      next_check_at: null,
    });
  });

  it('confirms when the automation sent nothing or failed', async () => {
    job('completed');
    await check();
    expect(h.sendText).toHaveBeenCalledOnce();
    link().confirmed_reservation_id = null;
    job('failed');
    await check();
    expect(h.sendText).toHaveBeenCalledTimes(2);
  });

  it('waits while the booking or the automation is still running', async () => {
    tables.pms_webhook_events[0].status = 'processing';
    await check();
    tables.pms_webhook_events[0].status = 'processed';
    for (const [status, retryable] of [
      ['scheduled', false],
      ['processing', false],
      ['failed', true],
    ] as const) {
      job(status, retryable);
      await check();
      expect(link().next_check_at).not.toBeNull();
    }
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it('gives a failing booking event 10 minutes, then confirms', async () => {
    const [event] = tables.pms_webhook_events;
    Object.assign(event, { status: 'failed', retryable: true });
    await check();
    expect(h.sendText).not.toHaveBeenCalled();
    expect(link().next_check_at).not.toBeNull();
    event.created_at = ago(11);
    await check();
    expect(h.sendText).toHaveBeenCalledOnce();
  });

  it('does not write after 24 hours of silence', async () => {
    tables.messages[0].created_at = ago(25 * 60);
    await check();
    expect(h.sendText).not.toHaveBeenCalled();
    expect(link().next_check_at).toBeNull();
  });

  it('tries again after a problem, but never when it was sent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.findBooking.mockRejectedValueOnce(new Error('down'));
    await check();
    expect(link().next_check_at).not.toBeNull();

    h.sendText.mockRejectedValueOnce(
      Object.assign(Object.create(MetaApiError.prototype), { message: 'no' })
    );
    await check();
    expect(link().next_check_at).not.toBeNull();
    expect(link().confirmed_reservation_id).toBeNull();

    h.sendText.mockRejectedValueOnce(new TypeError('fetch failed'));
    await check();
    expect(link().confirmed_reservation_id).toBeNull();

    h.sendText.mockRejectedValueOnce(new Error('not saved'));
    await check();
    expect(link()).toMatchObject({
      confirmed_reservation_id: 'r1',
      next_check_at: null,
    });
  });
});
