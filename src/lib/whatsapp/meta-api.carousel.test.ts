import { afterEach, expect, it, vi } from 'vitest';
import { sendInteractiveButtons, sendInteractiveCarousel } from './meta-api';

afterEach(() => vi.unstubAllGlobals());

const target = {
  phoneNumberId: 'phone',
  accessToken: 'secret',
  to: '919876543210',
  bodyText: 'Rooms',
};
const buttons = [{ id: 'choose', title: 'Choose this room' }];
const card = { image: 'https://x.test/1', body: 'Room 1', buttons };

function stubMeta() {
  const fetch = vi.fn(
    async (_url: string, _init: { body: string }) =>
      new Response(JSON.stringify({ messages: [{ id: 'm1' }] }))
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

it("sends photo cards in the shape of Meta's own example", async () => {
  const fetch = stubMeta();
  await sendInteractiveCarousel({
    ...target,
    cards: [card, { ...card, image: 'https://x.test/2' }],
  });
  const sent = JSON.parse(fetch.mock.calls[0][1].body);
  expect(sent.interactive).toMatchObject({
    type: 'carousel',
    body: { text: 'Rooms' },
  });
  expect(sent.interactive.action.cards).toHaveLength(2);
  expect(sent.interactive.action.cards[1]).toEqual({
    card_index: 1,
    type: 'cta_url',
    header: { type: 'image', image: { link: 'https://x.test/2' } },
    body: { text: 'Room 1' },
    action: {
      buttons: [
        {
          type: 'quick_reply',
          quick_reply: { id: 'choose', title: 'Choose this room' },
        },
      ],
    },
  });
});

it('refuses cards WhatsApp would reject', async () => {
  const fetch = stubMeta();
  for (const cards of [
    [card],
    [card, { ...card, body: 'x'.repeat(161) }],
    [card, { ...card, buttons: [...buttons, { id: 'b', title: 'B' }] }],
  ])
    await expect(
      sendInteractiveCarousel({ ...target, cards })
    ).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it('puts a photo above reply buttons', async () => {
  const fetch = stubMeta();
  await sendInteractiveButtons({
    ...target,
    buttons,
    headerImageUrl: 'https://x.test/1',
  });
  expect(JSON.parse(fetch.mock.calls[0][1].body).interactive.header).toEqual({
    type: 'image',
    image: { link: 'https://x.test/1' },
  });
});
