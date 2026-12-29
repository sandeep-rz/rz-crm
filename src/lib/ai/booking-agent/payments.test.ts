import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ChatMessage } from '../types';
import type { BookingTap } from './cards';
import type { BookingPms, PaymentState, Quote } from './pms';

const h = vi.hoisted(() => ({
  sendText: vi.fn(),
  sendMessage: vi.fn(),
  configurations: vi.fn(),
  cancel: vi.fn(),
  loadPms: vi.fn(),
  push: vi.fn(),
}));
vi.mock('@/lib/push/send', () => ({ sendWebPushToAccount: h.push }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.sendText,
  engineSendBookingMessage: h.sendMessage,
}));
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()),
  listPaymentConfigurations: h.configurations,
  cancelPaymentRequest: h.cancel,
}));
vi.mock('@/lib/whatsapp/connection-resolver', () => ({
  resolveWhatsAppConnection: async () => ({
    wabaId: 'waba',
    phoneNumberId: 'pn',
    accessToken: 'token',
  }),
}));
vi.mock('../config', () => ({
  loadAiConfig: async () => ({ handoffAgentId: null }),
}));
vi.mock('./pms', async (original) => ({
  ...(await original<typeof import('./pms')>()),
  loadBookingPms: h.loadPms,
}));

import { MetaApiError } from '@/lib/whatsapp/meta-api';
import {
  checkDuePayments,
  createPaymentDesk,
  expectsPaymentBubble,
  handlePaymentStatus,
} from './payments';
import { answerTap } from './taps';
import { runBookingTool } from './tools';

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;

/** Just enough of the Supabase client: filters, one-open-payment rule, updates. */
const db = {
  from(name: string) {
    const filters: ((row: Row) => boolean)[] = [];
    let patch: Row | null = null;
    let inserted: Row | null = null;
    let newestFirst = false;
    const run = () => {
      const rows = (tables[name] ??= []);
      if (inserted) {
        if (
          name === 'booking_payments' &&
          rows.some(
            (r) =>
              r.status === 'pending' &&
              r.conversation_id === inserted!.conversation_id
          )
        )
          return { data: null, error: { code: '23505' } };
        rows.push({
          status: 'pending',
          paid_at: null,
          failure_told_at: null,
          created_at: new Date().toISOString(),
          ...inserted,
        });
        return { data: null, error: null };
      }
      const found = rows.filter((row) => filters.every((f) => f(row)));
      if (patch) for (const row of found) Object.assign(row, patch);
      const copy = found.map((row) => ({ ...row }));
      return { data: newestFirst ? copy.reverse() : copy, error: null };
    };
    const chain = {
      select: () => chain,
      insert: (row: Row | Row[]) => ((inserted = [row].flat()[0]), chain),
      update: (row: Row) => ((patch = row), chain),
      eq: (key: string, value: unknown) => (
        filters.push((row) => row[key] === value),
        chain
      ),
      is: (key: string, value: unknown) => (
        filters.push((row) => (row[key] ?? null) === value),
        chain
      ),
      in: (key: string, values: unknown[]) => (
        filters.push((row) => values.includes(row[key])),
        chain
      ),
      lte: (key: string, value: string) => (
        filters.push((row) => !!row[key] && (row[key] as string) <= value),
        chain
      ),
      gte: (key: string, value: string) => (
        filters.push((row) => (row[key] as string) >= value),
        chain
      ),
      order: (_key: string, options?: { ascending: boolean }) => (
        (newestFirst = options?.ascending === false),
        chain
      ),
      limit: () => chain,
      maybeSingle: async () => {
        const { data, error } = run();
        return { data: data?.[0] ?? null, error };
      },
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve(run()).then(resolve),
    };
    return chain;
  },
} as unknown as SupabaseClient;

const room = {
  ref: 'R1',
  id: 'room-1',
  name: 'Garden Room',
  propertyId: 7,
  propertyName: 'Hill House',
  location: 'Manali',
  image: null,
  photos: [],
  facts: '',
};
const stay = { check_in: '2027-01-12', check_out: '2027-01-14' };
const guests = { adults: 2, children: 0, infants: 0, pets: 0 };
const quote: Quote = {
  property: { id: 7, name: 'Hill House' },
  ...stay,
  nights: 2,
  instant: true,
  rooms: [
    {
      ...guests,
      name: 'Garden Room',
      rate: null,
      lines: [],
      total: 5880,
      cancellation_policy: null,
    },
  ],
  total: 5880,
  pay_now: 2940,
  pay_later: 2940,
  offer_applied: false,
  coupon_applied: false,
  offers: [],
  payment: 'website',
  checkout_url: 'https://stay.test/checkout',
  whatsapp_payment: { provider: 'razorpay', merchant_id: 'acc_1' },
};
let change: Partial<Quote>;
let state: PaymentState;
let started: number;
const pms = {
  rooms: [room],
  search: vi.fn(),
  quote: vi.fn(async () => ({ ...quote, ...change })),
  startPayment: vi.fn(async (input: { amount: number }) => ({
    id: `p${++started}`,
    reference: `DW-${started}`,
    status: 'pending' as const,
    amount_paise: input.amount * 100,
    expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    seller: { name: 'Hill House', city: 'Manali', postal_code: '175131' },
  })),
  readPayment: vi.fn(async () => state),
};
const live = pms as unknown as BookingPms;
const desk = () =>
  createPaymentDesk(db, live, {
    accountId: 'a',
    conversationId: 'c',
    contactId: 'g',
    userId: 'u',
    phone: '+91 98765 43210',
  });

let history: ChatMessage[];
const tap = (action: BookingTap['action']) =>
  answerTap(
    live,
    history,
    { action, roomId: 'room-1', ...stay, ...guests },
    desk()
  );
/** What the AI does once the guest typed their details. */
const pay = (how: string, extra = {}) =>
  runBookingTool(
    live,
    [
      ...history,
      { role: 'user', content: 'Asha Rao, Asha@example.com' } as ChatMessage,
    ],
    {
      id: '1',
      name: 'send_booking_link',
      args: {
        ...stay,
        rooms: [{ room: 'R1', adults: 2 }],
        pay: how,
        guest_name: 'Asha Rao',
        guest_email: 'asha@example.com',
        ...extra,
      },
    },
    desk()
  );
const payments = () => tables.booking_payments;
const update = (status: string, transaction = status) =>
  handlePaymentStatus(db, 'pn', {
    status,
    payment: { reference_id: 'DW-1', transaction: { status: transaction } },
  });

beforeEach(async () => {
  vi.clearAllMocks();
  tables = {
    booking_payments: [],
    messages: [],
    conversations: [{ id: 'c', account_id: 'a' }],
    notifications: [],
    account_members: [
      { account_id: 'a', user_id: 'boss', role: 'owner' },
      { account_id: 'a', user_id: 'staff', role: 'agent' },
      { account_id: 'other', user_id: 'stranger', role: 'owner' },
    ],
    whatsapp_config: [{ phone_number_id: 'pn', account_id: 'a' }],
    pms_properties: [
      {
        account_id: 'a',
        external_property_id: '7',
        status: 'active',
        whatsapp_payment_config: 'RZ_Razorpay',
      },
    ],
  };
  change = {};
  started = 0;
  state = { id: 'p1', status: 'pending', refund_by: null, booking_url: null };
  h.loadPms.mockResolvedValue(live);
  h.cancel.mockResolvedValue({ messageId: 'cancel-1' });
  h.sendText.mockResolvedValue({ whatsapp_message_id: 'x' });
  h.configurations.mockResolvedValue([
    {
      name: 'RZ_Razorpay',
      provider: 'razorpay',
      merchantId: 'acc_1',
      active: true,
    },
  ]);
  history = [];
  history = [{ role: 'assistant', content: (await tap('choose')).text }];
});

describe('asking for the payment', () => {
  const titles = (message: unknown) =>
    (message as { buttons: { title: string }[] }).buttons.map((b) => b.title);

  it('offers advance and full only when the quote allows an advance', async () => {
    expect(titles((await tap('choose')).message)).toEqual([
      'Pay advance',
      'Pay full',
      'Change something',
    ]);
    change = { pay_now: 5880, pay_later: 0 };
    expect(titles((await tap('choose')).message)).toEqual([
      'Pay now',
      'Change something',
    ]);
  });

  it('asks for name and email first, then requests the advance', async () => {
    const asked = await tap('advance');
    expect(asked.text).toContain('₹2,940');
    expect(asked.text).toContain('*email address*');
    expect(pms.startPayment).not.toHaveBeenCalled();

    expect(await pay('advance')).toMatchObject({
      message: {
        kind: 'payment',
        payment: {
          configuration: 'RZ_Razorpay',
          reference: 'DW-1',
          amountPaise: 294000,
        },
      },
      fallback: expect.stringContaining('https://stay.test/checkout'),
    });
    expect(pms.startPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        pay: 'advance',
        amount: 2940,
        total: 5880,
        guest: {
          name: 'Asha Rao',
          email: 'asha@example.com',
          phone: '+919876543210',
        },
      })
    );
  });

  it('does not accept an email the guest never typed', async () => {
    expect(
      await pay('full', { guest_email: 'made-up@example.com' })
    ).toMatchObject({ reply: expect.stringContaining('*email address*') });
    expect(pms.startPayment).not.toHaveBeenCalled();
  });

  it('sends the website link when WhatsApp cannot collect for this property', async () => {
    const link = {
      reply: expect.stringContaining('https://stay.test/checkout'),
    };
    // Linked to another Razorpay account.
    change = {
      whatsapp_payment: { provider: 'razorpay', merchant_id: 'acc_2' },
    };
    expect(await pay('full')).toEqual(link);
    // Not active in WhatsApp.
    change = {};
    h.configurations.mockResolvedValue([]);
    expect(await pay('full')).toEqual(link);
    // Cashfree property.
    change = { whatsapp_payment: null };
    expect(await pay('full')).toEqual(link);
    // The host chose nothing.
    change = {};
    tables.pms_properties[0].whatsapp_payment_config = null;
    expect(await pay('full')).toEqual(link);
    expect(pms.startPayment).not.toHaveBeenCalled();
  });
});

describe('never two open payments', () => {
  it('points to the first request on a second tap', async () => {
    await pay('advance');
    expect((await tap('advance')).text).toContain('already above');
    expect(pms.startPayment).toHaveBeenCalledOnce();
  });

  it('cancels the first request when the guest changes their mind', async () => {
    await pay('advance');
    const second = await tap('full');
    expect(h.cancel).toHaveBeenCalledWith(
      expect.objectContaining({ reference: 'DW-1', to: '919876543210' })
    );
    // Name and email are not asked again.
    expect(second.message).toMatchObject({
      payment: { reference: 'DW-2', amountPaise: 588000 },
    });
    expect(payments().map((p) => p.status)).toEqual(['replaced', 'pending']);
  });

  it('opens nothing new while the first one is being paid', async () => {
    await pay('advance');
    h.cancel.mockRejectedValue(new MetaApiError('paid', { httpStatus: 400 }));
    expect((await tap('full')).text).toContain('still being processed');
    expect(pms.startPayment).toHaveBeenCalledOnce();
  });

  it('checks a payment whose time ran out before opening another', async () => {
    await pay('advance');
    payments()[0].expires_at = new Date(0).toISOString();
    state.status = 'booked';
    expect((await tap('full')).text).toContain('still being processed');
    state.status = 'expired';
    expect((await tap('full')).message).toMatchObject({ kind: 'payment' });
    expect(h.cancel).not.toHaveBeenCalled();
  });
});

describe('after the guest pays', () => {
  beforeEach(async () => {
    await pay('advance');
  });

  it('confirms once, however often WhatsApp repeats itself', async () => {
    state = {
      ...state,
      status: 'booked',
      booking_url: 'https://stay.test/b/1',
    };
    await update('captured', 'success');
    await update('captured', 'success');
    expect(h.sendText).toHaveBeenCalledOnce();
    const { text } = h.sendText.mock.calls[0][0];
    expect(text).toContain('confirmed');
    expect(text).toContain('2 adults\nPaid: ₹2,940\nBalance: ₹2,940');
    expect(text).toContain('https://stay.test/b/1');
  });

  it('never confirms on WhatsApp’s word alone', async () => {
    await update('captured', 'success');
    expect(h.sendText).not.toHaveBeenCalled();
    expect(payments()[0]).toMatchObject({ status: 'pending' });

    // The background check finishes it.
    payments()[0].next_check_at = new Date(0).toISOString();
    state.status = 'booked';
    expect(await checkDuePayments(db, Date.now() + 1000)).toBe(1);
    expect(h.sendText).toHaveBeenCalledOnce();
  });

  it('tells guest and host when the room was gone', async () => {
    state = { ...state, status: 'not_confirmed', refund_by: 'host' };
    await update('captured', 'success');
    expect(h.sendText.mock.calls[0][0].text).toContain(
      'will return your money'
    );
    expect(tables.conversations[0]).toMatchObject({
      ai_autoreply_disabled: true,
      ai_handoff_summary: expect.stringContaining('Refund it'),
    });
  });

  it('calls the host when WhatsApp took money that the gateway does not have', async () => {
    state.status = 'expired';
    await update('captured', 'success');
    expect(h.sendText).not.toHaveBeenCalled();
    Object.assign(payments()[0], {
      paid_at: new Date(Date.now() - 11 * 60_000).toISOString(),
      next_check_at: new Date(0).toISOString(),
    });
    await checkDuePayments(db, Date.now() + 1000);
    expect(h.sendText.mock.calls[0][0].text).toContain('still confirming');
    expect(tables.conversations[0].ai_handoff_summary).toContain('not found');
  });

  const due = (extra = {}) =>
    Object.assign(payments()[0], {
      next_check_at: new Date(0).toISOString(),
      ...extra,
    });
  const work = () => checkDuePayments(db, Date.now() + 1000);
  const said = () => h.sendText.mock.calls.map(([sent]) => sent.text);

  it('alerts the owner once, even when telling the guest takes two tries', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    state = { ...state, status: 'not_confirmed', refund_by: 'host' };
    h.sendText.mockRejectedValueOnce(
      new MetaApiError('busy', { httpStatus: 429 })
    );
    await update('captured', 'success');
    due();
    await work();
    expect(h.sendText).toHaveBeenCalledTimes(2);
    expect(h.push).toHaveBeenCalledOnce();
    expect(tables.notifications).toEqual([
      expect.objectContaining({
        user_id: 'boss',
        type: 'payment_attention',
        conversation_id: 'c',
        body: expect.stringContaining('Refund it'),
      }),
    ]);
  });

  it('corrects itself when a payment that was not found is booked later', async () => {
    state.status = 'expired';
    due({ paid_at: new Date(Date.now() - 11 * 60_000).toISOString() });
    await work();
    expect(said()).toEqual([expect.stringContaining('still confirming')]);
    // Still nothing: keep looking, without repeating the message.
    due();
    await work();
    expect(said()).toHaveLength(1);
    expect(payments()[0].next_check_at).toBeTruthy();

    state.status = 'booked';
    due();
    await work();
    expect(said()[1]).toContain('booking is confirmed');
    expect(tables.conversations[0].ai_handoff_summary).toContain(
      'Do not refund'
    );
    expect(payments()[0]).toMatchObject({
      status: 'booked',
      next_check_at: null,
    });
  });

  it('tells the host to refund when held money was collected after all', async () => {
    state = { ...state, status: 'not_confirmed', refund_by: 'bank' };
    await update('captured', 'success');
    expect(said()[0]).toContain('your bank will release');
    state.refund_by = 'host';
    due();
    await work();
    expect(said()[1]).toContain('will return your money');
    expect(tables.conversations[0].ai_handoff_summary).toContain('Refund it');
    expect(payments()[0].next_check_at).toBeNull();
  });

  it('lets the host decide about a payment found after three hours', async () => {
    const age = (hours: number) => ({
      created_at: new Date(Date.now() - hours * 60 * 60_000).toISOString(),
    });
    const wait = () =>
      (Date.parse(payments()[0].next_check_at as string) - Date.now()) / 60_000;
    state.status = 'expired';
    due({ status: 'not_confirmed', ...age(2) });
    await work();
    expect(wait()).toBeCloseTo(30, 0);
    due(age(4));
    await work();
    expect(wait()).toBeCloseTo(12 * 60, 0);
    expect(h.sendText).not.toHaveBeenCalled();

    state = { ...state, status: 'not_confirmed', refund_by: 'host' };
    due();
    await work();
    expect(said()).toEqual([expect.stringContaining('reached us late')]);
    expect(tables.conversations[0].ai_handoff_summary).toContain(
      'still want the room, or refund'
    );
    expect(payments()[0].next_check_at).toBeNull();
  });

  it('stops looking for a missing payment after three days', async () => {
    state.status = 'expired';
    due({
      status: 'not_confirmed',
      created_at: new Date(Date.now() - 73 * 60 * 60_000).toISOString(),
    });
    await work();
    expect(payments()[0].next_check_at).toBeNull();
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it('confirms again after a broken connection or a crash', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.status = 'booked';
    h.sendText.mockRejectedValueOnce(new TypeError('fetch failed'));
    await update('captured', 'success');
    due();
    await work();
    expect(h.sendText).toHaveBeenCalledTimes(2);
    expect(payments()[0].next_check_at).toBeNull();

    // Saved as booked, but the worker died before it could tell the guest.
    due({ status: 'booked' });
    await work();
    expect(h.sendText).toHaveBeenCalledTimes(3);
    expect(payments()[0].next_check_at).toBeNull();
  });

  it('never repeats a confirmation that was sent but could not be saved', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.status = 'booked';
    h.sendText.mockRejectedValueOnce(new Error('message row not saved'));
    await update('captured', 'success');
    expect(payments()[0]).toMatchObject({
      status: 'booked',
      next_check_at: null,
    });
  });

  it('confirms once when WhatsApp repeats itself before the first answer is out', async () => {
    state.status = 'booked';
    let sent = () => {};
    h.sendText.mockReturnValueOnce(new Promise<void>((done) => (sent = done)));
    const first = update('captured', 'success');
    await vi.waitFor(() => expect(h.sendText).toHaveBeenCalledOnce());
    await update('captured', 'success');
    sent();
    await first;
    expect(h.sendText).toHaveBeenCalledOnce();
  });

  it('stops checking a request that was replaced and never paid', async () => {
    state.status = 'expired';
    due({ status: 'replaced' });
    await work();
    expect(payments()[0].next_check_at).toBeNull();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('offers a new try when the time ran out, and still books a late payment', async () => {
    payments()[0].next_check_at = new Date(0).toISOString();
    state.status = 'expired';
    await checkDuePayments(db, Date.now() + 1000);
    expect(h.sendMessage.mock.calls[0][0].payload.buttons[0].title).toBe(
      'Try again'
    );
    state.status = 'booked';
    await update('captured', 'success');
    expect(h.sendText.mock.calls[0][0].text).toContain('confirmed');
  });

  it('mentions a failed attempt once', async () => {
    await update('pending', 'failed');
    await update('pending', 'failed');
    expect(h.sendText).toHaveBeenCalledOnce();
    expect(h.sendText.mock.calls[0][0].text).toContain('try again');
  });

  it('tries again later when WhatsApp refuses the confirmation', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.status = 'booked';
    h.sendText.mockRejectedValueOnce(
      new MetaApiError('busy', { httpStatus: 429 })
    );
    await update('captured', 'success');
    expect(payments()[0].status).toBe('pending');
    payments()[0].next_check_at = new Date(0).toISOString();
    await checkDuePayments(db, Date.now() + 1000);
    expect(h.sendText).toHaveBeenCalledTimes(2);
    expect(payments()[0].status).toBe('booked');
  });

  it('keeps checking when the PMS is down', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    pms.readPayment.mockRejectedValueOnce(new Error('down'));
    await update('captured', 'success');
    expect(payments()[0].status).toBe('pending');
    expect(payments()[0].next_check_at).toBeTruthy();
  });

  it('ignores payments of another workspace', async () => {
    tables.whatsapp_config[0].account_id = 'other';
    state.status = 'booked';
    await update('captured', 'success');
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it('answers "I have paid" from the gateway', async () => {
    const ask = () =>
      runBookingTool(
        live,
        history,
        { id: '1', name: 'check_payment', args: {} },
        desk()
      );
    expect(await ask()).toMatchObject({
      reply: expect.stringContaining('has not reached us yet'),
    });
    state.status = 'booked';
    expect(await ask()).toMatchObject({
      reply: expect.stringContaining('confirmed'),
    });
    expect(await ask()).toMatchObject({
      reply: expect.stringContaining('is booked'),
    });
  });
});

it('expects a payment bubble only in a chat with a recent payment request', async () => {
  const minutesAgo = (n: number) =>
    new Date(Date.now() - n * 60_000).toISOString();
  tables.booking_payments = [
    { id: 'a', conversation_id: 'paying', created_at: minutesAgo(5) },
    { id: 'b', conversation_id: 'old', created_at: minutesAgo(45) },
  ];
  expect(await expectsPaymentBubble(db, 'paying')).toBe(true);
  expect(await expectsPaymentBubble(db, 'old')).toBe(false);
  expect(await expectsPaymentBubble(db, 'other')).toBe(false);
});
