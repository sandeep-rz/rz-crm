import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { PmsProviderError } from '@/lib/integrations/pms/provider';
import { generateWithTools, type ToolReply } from '../providers/tools';
import type { AiConfig, ChatMessage } from '../types';
import { connect, type BookingPms, type Quote } from './pms';
import { changingPrompt } from './prompt';
import { runBookingAgent, unsupportedClaims } from './run';

const config: AiConfig = {
  provider: 'openai',
  model: 'test-model',
  baseUrl: null,
  apiKey: 'test',
  systemPrompt: null,
  isActive: true,
  autoReplyEnabled: false,
  autoReplyMaxPerConversation: 5,
  handoffAgentId: null,
  embeddingsApiKey: null,
};
const room = {
  ref: 'R1',
  id: 'room-1',
  name: 'Garden Room',
  propertyId: 7,
  propertyName: 'Hill House',
  location: 'Manali',
  image: 'https://stay.example.com/1.jpg' as string | null,
  photos: [],
  facts: 'Extra guest without notice: 2000 per person',
};
const offer = {
  id: 'offer-1',
  coupon: null,
  name: '22% off for 2+ nights',
  value: 22,
  value_type: 'percentage' as const,
  extra_nights_needed: 0,
};
const quoted: Quote = {
  property: { id: 7, name: 'Hill House' },
  check_in: '2027-01-12',
  check_out: '2027-01-14',
  nights: 2,
  instant: true,
  rooms: [
    {
      name: 'Garden Room',
      rate: null,
      adults: 2,
      children: 1,
      infants: 0,
      pets: 0,
      lines: [
        { label: 'Room for 2 nights', amount: 5600 },
        { label: 'GST', amount: 280 },
      ],
      total: 5880,
      cancellation_policy: {
        name: 'Moderate',
        description: 'Free until 5 days before.',
      },
    },
  ],
  total: 5880,
  pay_now: 2940,
  pay_later: 2940,
  offer_applied: false,
  coupon_applied: false,
  offers: [offer],
  payment: 'website',
  checkout_url: 'https://stay.example.com/checkout?x=1',
};
function fakePms(change: Partial<Quote> = {}) {
  return {
    rooms: [room],
    search: vi.fn<BookingPms['search']>().mockResolvedValue({
      nights: 2,
      available: [
        {
          id: 'room-1',
          instant: true,
          max_guests: 3,
          total: 5880,
          rates: [{ id: 'rate-1', name: 'Breakfast' }],
          offers: [offer],
        },
      ],
      unavailable: [],
    }),
    quote: vi
      .fn<BookingPms['quote']>()
      .mockResolvedValue({ ...quoted, ...change }),
    startPayment: vi.fn<BookingPms['startPayment']>(),
    findBooking: vi.fn<BookingPms['findBooking']>(),
    readPayment: vi.fn<BookingPms['readPayment']>(),
  };
}
const details = {
  check_in: '2027-01-12',
  check_out: '2027-01-14',
  rooms: [{ room: 'R1', adults: 2, children: 1 }],
  intro: 'Great choice!',
  closing: 'Shall we book it?',
};
const says = (text: string): ToolReply => ({ text, calls: [], usage: null });
const calls = (name: string, args: Record<string, unknown> | null) => ({
  text: '',
  calls: [{ id: 'c1', name, args }],
  usage: null,
});
function run(
  pms: BookingPms,
  steps: ToolReply[],
  messages: ChatMessage[] = [{ role: 'user', content: 'hi' }]
) {
  const generate = vi.fn<typeof generateWithTools>();
  for (const step of steps) generate.mockResolvedValueOnce(step);
  return {
    generate,
    result: runBookingAgent({ config, pms, messages, knowledge: [], generate }),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('booking agent', () => {
  it('searches once and lets the model suggest rooms with those prices', async () => {
    const pms = fakePms();
    const { result, generate } = run(pms, [
      calls('search_stays', {
        check_in: '2027-01-12',
        check_out: '2027-01-14',
        adults: 2,
      }),
      says('*Garden Room* is ₹5,880 in total.'),
    ]);
    expect(await result).toMatchObject({
      text: '*Garden Room* is ₹5,880 in total.',
      handoff: false,
    });
    expect(pms.search).toHaveBeenCalledOnce();
    const given = generate.mock.calls[1][0].rounds[0].results[0];
    expect(given).toContain('₹5,880');
    expect(given).not.toContain('room-1');
  });

  it('writes the quote itself, without asking the model again', async () => {
    const pms = fakePms();
    const { result, generate } = run(pms, [calls('show_quote', details)]);
    const { text } = await result;
    expect(generate).toHaveBeenCalledOnce();
    expect(text).toMatch(/^Great choice!/);
    expect(text).toContain('Room for 2 nights: ₹5,600\nGST: ₹280');
    expect(text).toContain('*Total: ₹5,880*\nPay ₹2,940 now and ₹2,940 later');
    expect(text).toContain('2 adults, 1 child');
    expect(text).toContain('Offers you can use: 22% off for 2+ nights');
    expect(text).not.toContain('https://');
  });

  it('sends the link only for the exact quote the guest saw', async () => {
    const pms = fakePms();
    const shown = (await run(pms, [calls('show_quote', details)]).result).text;
    const after = (content: string): ChatMessage[] => [
      { role: 'user', content: 'the garden room' },
      { role: 'assistant', content },
      { role: 'user', content: 'yes' },
    ];
    const link = await run(
      pms,
      [calls('send_booking_link', details)],
      after(shown)
    ).result;
    expect(link.text).toContain('https://stay.example.com/checkout?x=1');

    const never = await run(pms, [calls('send_booking_link', details)]).result;
    expect(never.text).not.toContain('https://');
    expect(never.text).toContain('*Total: ₹5,880*');

    const dearer = await run(
      fakePms({ total: 6000 }),
      [calls('send_booking_link', details)],
      after(shown)
    ).result;
    expect(dearer.text).not.toContain('https://');
    expect(dearer.text).toContain('*Total: ₹6,000*');
  });

  it('hands over when payment is not on the website', async () => {
    const own = { payment: 'host_gateway' as const, checkout_url: null };
    const shown = (
      await run(fakePms(own), [calls('show_quote', details)]).result
    ).text;
    const { result } = run(
      fakePms(own),
      [calls('send_booking_link', details)],
      [
        { role: 'assistant', content: shown },
        { role: 'user', content: 'yes' },
      ]
    );
    expect(await result).toMatchObject({ handoff: true });
  });

  it('turns meal plan and offer names into IDs, and checks the offer was applied', async () => {
    const pms = fakePms({ offer_applied: true });
    const args = {
      ...details,
      offer: offer.name,
      rooms: [{ room: 'R1', adults: 2, meal_plan: 'breakfast' }],
    };
    await run(pms, [calls('show_quote', args)]).result;
    expect(pms.quote.mock.calls[0][0]).toMatchObject({
      offer_id: 'offer-1',
      rooms: [{ room_id: 'room-1', rate_id: 'rate-1' }],
    });

    const { result, generate } = run(fakePms(), [
      calls('show_quote', args),
      says('That offer does not fit.'),
    ]);
    await result;
    expect(generate.mock.calls[1][0].rounds[0].results[0]).toContain(
      'does not apply'
    );
  });

  it('never sends an amount or link that no tool returned', async () => {
    const good = run(fakePms(), [says('Only ₹4,000!'), says('Which dates?')]);
    expect(await good.result).toMatchObject({
      text: 'Which dates?',
      handoff: false,
    });
    expect(good.generate.mock.calls[1][0].changingPrompt).toContain('₹4,000');

    const bad = run(fakePms(), [
      says('Only ₹4,000!'),
      says('Pay at https://evil.example'),
    ]);
    expect(await bad.result).toMatchObject({ text: '', handoff: true });
  });

  it('drops old thinking when a correction changes the prompt', async () => {
    const raw = [{ type: 'thinking', thinking: '', signature: 's' }];
    const { result, generate } = run(fakePms(), [
      { ...calls('search_stays', null), raw },
      says('Only ₹4,000!'),
      says('Which dates?'),
    ]);
    await result;
    expect(generate.mock.calls[2][0].rounds[0]).not.toHaveProperty('raw');
  });

  it('drops a price the model hides in the line around a quote', async () => {
    const { result } = run(fakePms(), [
      calls('show_quote', {
        ...details,
        intro: 'Special price 4000!',
        closing: 'www.x.com',
      }),
    ]);
    const { text } = await result;
    expect(text).not.toMatch(/4000|www/);
    expect(text).toContain('Would you like to book this?');
  });

  it('explains known problems to the model and hands over on unknown ones', async () => {
    const soldOut = fakePms();
    soldOut.quote.mockRejectedValue(
      new PmsProviderError('access_denied', 'x', undefined, {
        httpStatus: 409,
        providerCode: 'not_available',
      })
    );
    const told = run(soldOut, [
      calls('show_quote', details),
      says('Sorry, it is taken.'),
    ]);
    expect(await told.result).toMatchObject({ handoff: false });
    expect(told.generate.mock.calls[1][0].rounds[0].results[0]).toContain(
      'not available'
    );

    vi.spyOn(console, 'error').mockImplementation(() => {});
    const down = fakePms();
    down.search.mockRejectedValue(new PmsProviderError('timeout', 'x'));
    const failed = run(down, [
      calls('search_stays', {
        check_in: '2027-01-12',
        check_out: '2027-01-14',
        adults: 2,
      }),
    ]);
    expect(await failed.result).toMatchObject({ text: '', handoff: true });
  });

  it('rejects bad arguments and stops a model that keeps failing', async () => {
    const pms = fakePms();
    const bad = [
      calls('search_stays', null),
      calls('search_stays', {
        check_in: 'tomorrow',
        check_out: '2027-01-14',
        adults: 2,
      }),
      calls('show_quote', { ...details, rooms: [{ room: 'R9', adults: 2 }] }),
      calls('show_quote', { ...details, rooms: [{ room: 'R1', adults: 0 }] }),
      calls('delete_everything', {}),
    ];
    const { result, generate } = run(pms, bad);
    expect(await result).toMatchObject({ handoff: true });
    expect(generate).toHaveBeenCalledTimes(5);
    expect(pms.search).not.toHaveBeenCalled();
    expect(pms.quote).not.toHaveBeenCalled();
  });

  it('collects questions for the host and still answers the guest', async () => {
    const { result, generate } = run(fakePms(), [
      calls('ask_host', { question: ' Is there parking? ' }),
      says('I have asked the host about parking.'),
    ]);
    expect(await result).toMatchObject({
      text: 'I have asked the host about parking.',
      handoff: false,
      hostQuestion: 'Is there parking?',
    });
    expect(generate.mock.calls[1][0].rounds[0].results[0]).toContain(
      'asked the host'
    );
    // A question asked next to a quote is not lost.
    const both = run(fakePms(), [
      {
        ...calls('show_quote', details),
        calls: [
          { id: 'a', name: 'ask_host', args: { question: 'Early check-in?' } },
          { id: 'b', name: 'show_quote', args: details },
        ],
      },
    ]);
    expect(await both.result).toMatchObject({
      hostQuestion: 'Early check-in?',
      handoff: false,
    });
  });

  it('hands over when the model asks to', async () => {
    expect(await run(fakePms(), [says('[[HANDOFF]]')]).result).toMatchObject({
      text: '',
      handoff: true,
    });
  });
});

describe('unsupportedClaims', () => {
  it('reads Indian amounts in different styles', () => {
    const sources = ['total ₹1,05,000 and fee 2000', 'https://a.example/x'];
    expect(
      unsupportedClaims(
        '₹1,05,000, Rs. 2000, 2,000/- at https://a.example/x.',
        sources
      )
    ).toEqual([]);
    expect(
      unsupportedClaims(
        'Rs 1500 or 1500 rupees for 2 nights, 3 guests',
        sources
      )
    ).toHaveLength(2);
  });
});

it('gives the India date even when it is still yesterday in UTC', () => {
  const text = changingPrompt([], new Date('2026-12-31T20:00:00Z'));
  expect(text).toContain(
    'TODAY in India is Fri 2027-01-01. Next days: Sat 2027-01-02'
  );
});

describe('connect', () => {
  const db = (integration: unknown, properties: unknown[]) => {
    const chain = (data: unknown) => {
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'eq']) q[m] = () => q;
      q.maybeSingle = q.order = async () => ({ data, error: null });
      return q;
    };
    return {
      from: (table: string) =>
        chain(table === 'pms_integrations' ? integration : properties),
    } as unknown as Parameters<typeof connect>[0];
  };
  const integration = {
    id: 'i1',
    provider: 'rukiye_zara',
    external_account_id: '42',
  };
  const facts = {
    data: {
      properties: [
        {
          id: 7,
          name: 'Hill House',
          location: 'Manali',
          rooms: [{ id: 'room-1', name: 'Garden Room', text: 'Wifi' }],
        },
      ],
    },
  };

  it('returns null without a connection', async () => {
    expect(await connect(db(null, []), 'a')).toBeNull();
  });

  it('uses another property key when the first was switched off', async () => {
    const get = vi
      .fn()
      .mockRejectedValueOnce(new PmsProviderError('authentication', 'x'))
      .mockResolvedValueOnce(facts);
    const pms = await connect(
      db(integration, [
        { external_property_id: '7' },
        { external_property_id: '8' },
      ]),
      'a',
      () => ({ get, post: vi.fn() })
    );
    expect(pms?.rooms[0]).toMatchObject({ ref: 'R1', name: 'Garden Room' });
    expect(get.mock.calls[1][2].externalPropertyId).toBe('8');
  });
});

describe('generateWithTools', () => {
  const args = {
    stablePrompt: 'stable',
    changingPrompt: 'today',
    messages: [{ role: 'user' as const, content: 'hi' }],
    rounds: [
      {
        text: '',
        calls: [{ id: 'c1', name: 'search_stays', args: { adults: 2 } }],
        results: ['{"ok":1}'],
      },
    ],
    tools: [
      {
        name: 'search_stays',
        description: 'd',
        parameters: { type: 'object' },
      },
    ],
  };
  const answer = (body: unknown) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify(body)));
    vi.stubGlobal('fetch', fetchMock);
    return () => JSON.parse(fetchMock.mock.calls[0][1].body);
  };

  it('speaks the OpenAI format', async () => {
    const sent = answer({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              {
                id: 'c2',
                function: { name: 'show_quote', arguments: '{"a":1}' },
              },
            ],
          },
        },
      ],
    });
    const reply = await generateWithTools({ ...args, config });
    expect(reply.calls).toEqual([
      { id: 'c2', name: 'show_quote', args: { a: 1 } },
    ]);
    expect(sent().messages.slice(2)).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'search_stays', arguments: '{"adults":2}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: '{"ok":1}' },
    ]);
  });

  it('speaks the Anthropic format and caches the stable prompt', async () => {
    const sent = answer({
      content: [
        { type: 'tool_use', id: 'c2', name: 'show_quote', input: { a: 1 } },
      ],
    });
    const reply = await generateWithTools({
      ...args,
      config: { ...config, provider: 'anthropic' },
    });
    expect(reply.calls).toEqual([
      { id: 'c2', name: 'show_quote', args: { a: 1 } },
    ]);
    expect(sent().system[0]).toMatchObject({
      text: 'stable',
      cache_control: { type: 'ephemeral', ttl: '1h' },
    });
    expect(sent().messages.at(-1).content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'c1',
    });
  });

  it('tunes models that think, and leaves older ones alone', async () => {
    const send = async (provider: AiConfig['provider'], model: string) => {
      const sent = answer({
        content: [{ type: 'text', text: 'ok' }],
        choices: [{ message: { content: 'ok' } }],
      });
      await generateWithTools({
        ...args,
        config: { ...config, provider, model },
      });
      return sent();
    };
    expect(await send('anthropic', 'claude-haiku-5-5')).toMatchObject({
      max_tokens: 4096,
      output_config: { effort: 'low' },
    });
    const oldClaude = await send('anthropic', 'claude-haiku-4-5-20251001');
    expect(oldClaude.max_tokens).toBe(1024);
    expect(oldClaude).not.toHaveProperty('output_config');
    expect((await send('openai', 'gpt-6-luna')).reasoning_effort).toBe('none');
    expect(await send('openai', 'gpt-4.1-mini')).not.toHaveProperty(
      'reasoning_effort'
    );
  });

  it('returns Claude its thinking unchanged with the tool results', async () => {
    const raw = [
      { type: 'thinking', thinking: '', signature: 's' },
      {
        type: 'tool_use',
        id: 'c1',
        name: 'search_stays',
        input: { adults: 2 },
      },
    ];
    const claude = { ...config, provider: 'anthropic' as const };
    answer({ content: raw });
    const reply = await generateWithTools({ ...args, config: claude });
    expect(reply.raw).toEqual(raw);

    const sent = answer({ content: [{ type: 'text', text: 'ok' }] });
    await generateWithTools({
      ...args,
      rounds: [{ ...args.rounds[0], raw: reply.raw }],
      config: claude,
    });
    expect(sent().messages.at(-2)).toEqual({ role: 'assistant', content: raw });
  });

  it('treats broken arguments as unusable instead of guessing', async () => {
    answer({
      choices: [
        {
          message: {
            tool_calls: [
              {
                id: 'c2',
                function: { name: 'show_quote', arguments: '{"a":' },
              },
            ],
          },
        },
      ],
    });
    expect(
      (await generateWithTools({ ...args, config })).calls[0].args
    ).toBeNull();
  });
});
