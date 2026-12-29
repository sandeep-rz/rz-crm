import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { buildConversationContext, loadCurrentChat } from './context';

/** Minimal fake matching the query chain in buildConversationContext:
 *  from().select().eq().or().order().limit() → { data, error }. */
function fakeDb(rows: unknown[]): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    or: () => chain,
    order: () => chain,
    limit: () => Promise.resolve({ data: [...rows], error: null }),
  };
  return chain as unknown as SupabaseClient;
}

describe('buildConversationContext', () => {
  it('maps sender_type to role and returns chronological order', async () => {
    // DB returns newest-first (created_at DESC); the fn reverses it.
    const rows = [
      { sender_type: 'customer', content_text: 'third' },
      { sender_type: 'agent', content_text: 'second' },
      { sender_type: 'customer', content_text: 'first' },
    ];
    const out = await buildConversationContext(fakeDb(rows), 'conv-1');
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ]);
  });

  it('treats bot messages as assistant', async () => {
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'bot', content_text: 'auto reply' }]),
      'conv-1'
    );
    expect(out).toEqual([{ role: 'assistant', content: 'auto reply' }]);
  });

  it('drops empty / whitespace-only messages', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_text: '   ' },
        { sender_type: 'customer', content_text: null },
        { sender_type: 'customer', content_text: 'real' },
      ]),
      'conv-1'
    );
    expect(out).toEqual([{ role: 'user', content: 'real' }]);
  });
});

describe('guest attachments', () => {
  const sent = (content_type: string, rest = {}) => ({
    sender_type: 'customer',
    content_type,
    content_text: null,
    media_type: null,
    ...rest,
  });
  it('names what the AI cannot open, keeps captions and skips stickers', async () => {
    const out = await buildConversationContext(
      fakeDb([
        sent('image', { media_type: 'image/webp' }),
        sent('image', {
          media_type: 'image/jpeg',
          content_text: 'Is this the pool?',
        }),
        sent('audio'),
      ]),
      'conv-1'
    );
    expect(out.map((m) => m.content)).toEqual([
      '[Voice note]',
      '[Photo] Is this the pool?',
    ]);
  });
});

describe('loadCurrentChat', () => {
  const at = (iso: string, content_text: string, rest = {}) => ({
    sender_type: 'customer',
    content_text,
    created_at: iso,
    ai_generated: false,
    ...rest,
  });
  const old = [
    at('2026-06-02T10:00:00Z', 'See you soon', {
      sender_type: 'bot',
      ai_generated: true,
    }),
    at('2026-06-01T12:00:00Z', '5 to 7 June please'),
  ];
  const load = (rows: unknown[]) => loadCurrentChat(fakeDb(rows), 'conv-1');

  it('drops everything before the last day of silence', async () => {
    expect(await load([at('2026-12-28T10:00:00Z', 'hi'), ...old])).toEqual({
      messages: [{ role: 'user', content: 'hi' }],
      isNewChat: true,
    });
  });

  it('is no longer a new chat once the AI has replied', async () => {
    const reply = at('2026-12-28T10:01:00Z', 'Which dates?', {
      sender_type: 'bot',
      ai_generated: true,
    });
    const rows = [
      at('2026-12-28T10:02:00Z', '12 to 14'),
      reply,
      at('2026-12-28T10:00:00Z', 'hi'),
      ...old,
    ];
    const chat = await load(rows);
    expect(chat.messages).toHaveLength(3);
    expect(chat.isNewChat).toBe(false);
    // A welcome menu is not an AI reply.
    rows[1] = { ...reply, ai_generated: false };
    expect((await load(rows)).isNewChat).toBe(true);
  });

  it('keeps a chat that never paused for a day', async () => {
    const chat = await load([at('2026-06-03T09:59:00Z', 'ok'), ...old]);
    expect(chat.messages).toHaveLength(3);
    expect(chat.isNewChat).toBe(false);
  });
});
