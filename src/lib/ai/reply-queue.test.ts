import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({
  answer: vi.fn(),
  wants: vi.fn(),
  alert: vi.fn(),
}));
vi.mock('./auto-reply', () => ({
  answerGuest: h.answer,
  wantsAiReply: h.wants,
}));
vi.mock('./booking-agent/host-alert', () => ({ alertHost: h.alert }));

import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { AiError } from './types';
import { queueAiReply, runDueReplies } from './reply-queue';

const JOB = {
  conversation_id: 'cv-1',
  account_id: 'acct-1',
  contact_id: 'ct-1',
  user_id: 'u-1',
  inbound_message_id: 'wamid.1',
  interactive_reply_id: null as string | null,
  version: 2,
  attempts: 1,
  sending_at: null as string | null,
};
const calls: { name: string; args: Record<string, unknown> }[] = [];
let batches: (typeof JOB)[][] = [];
let nextDue: string[] = [];
let paused: { id: string }[] = [];
let queueError: unknown = null;

const db = {
  rpc: async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (name === 'claim_ai_replies')
      return { data: batches.shift() ?? [], error: null };
    if (name === 'begin_ai_reply') return { data: 'send', error: null };
    return { data: null, error: name === 'queue_ai_reply' ? queueError : null };
  },
  from: (table: string) => {
    const chain = {
      select: () => (table === 'conversations' ? saved : chain),
      update: () => chain,
      eq: () => chain,
      is: () => chain,
      order: () => chain,
      limit: async () => ({
        data: nextDue.splice(0, 1).map((due_at) => ({ due_at })),
        error: null,
      }),
    };
    const saved = Promise.resolve({ data: paused, error: null });
    return chain;
  },
} as unknown as SupabaseClient;

const run = (waitMs = 0) =>
  runDueReplies(db, { until: Date.now() + 60_000, waitMs });
const finished = () =>
  calls.filter((c) => c.name === 'finish_ai_reply').map((c) => c.args.p_result);

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  calls.length = 0;
  batches = [[JOB]];
  nextDue = [];
  paused = [{ id: 'cv-1' }];
  queueError = null;
  h.answer.mockReset().mockResolvedValue('done');
  h.wants.mockReset().mockResolvedValue({ hostFirst: true });
  h.alert.mockReset();
});

describe('queueAiReply', () => {
  const message = {
    accountId: 'acct-1',
    conversationId: 'cv-1',
    contactId: 'ct-1',
    configOwnerUserId: 'u-1',
    inboundMessageId: 'wamid.1',
  };
  it('queues with the delivery, and only where the AI may answer', async () => {
    await queueAiReply(db, message, { id: 7, lease: 'l' });
    expect(calls[0].args).toMatchObject({
      p_message: 'wamid.1',
      p_host_first: true,
      p_delivery: 7,
    });
    h.wants.mockResolvedValue(null);
    await queueAiReply(db, message);
    expect(calls).toHaveLength(1);
  });
  it('fails loudly so the delivery is tried again', async () => {
    queueError = { message: 'down' };
    await expect(queueAiReply(db, message)).rejects.toThrow(
      'ai_reply_queue_failed'
    );
  });
});

describe('runDueReplies', () => {
  it('closes an answered chat', async () => {
    await run();
    expect(finished()).toEqual(['done']);
    expect(h.alert).not.toHaveBeenCalled();
  });

  it('retries a failure, then calls the host after the third', async () => {
    h.answer.mockRejectedValue(new Error('AI down'));
    batches = [[JOB], [{ ...JOB, attempts: 3 }]];
    await run();
    expect(finished()).toEqual(['retry', 'drop']);
    expect(h.alert).toHaveBeenCalledExactlyOnceWith(
      db,
      expect.objectContaining({
        kind: 'guest_waiting',
        body: expect.stringContaining('could not answer'),
      })
    );
  });

  it.each([
    ['invalid_key', 'key no longer works'],
    ['no_credit', 'no credit left'],
    ['model_not_found', 'recommended model'],
  ])('tells the host at once about %s', async (code, words) => {
    h.answer.mockRejectedValue(new AiError('refused', { code }));
    await run();
    expect(finished()).toEqual(['drop']);
    expect(h.alert.mock.calls[0][1].body).toContain(words);
  });

  it('repeats a refused send, but never an unclear one', async () => {
    const failing = (err: Error) =>
      h.answer.mockImplementationOnce(async (_args, begin) => {
        await begin(5);
        throw err;
      });
    failing(new MetaApiError('refused', { httpStatus: 400 }));
    failing(new Error('timed out'));
    batches = [[JOB], [JOB]];
    await run();
    expect(finished()).toEqual(['retry', 'drop']);
    expect(h.alert.mock.calls[0][1].body).toContain('may not have reached');
  });

  it('does not run again when the server stopped while sending', async () => {
    batches = [[{ ...JOB, sending_at: '2027-01-01T00:00:00Z' }]];
    await run();
    expect(h.answer).not.toHaveBeenCalled();
    expect(finished()).toEqual(['drop']);
    expect(h.alert).toHaveBeenCalledOnce();
  });

  it('calls the host at the reply limit, unless the chat is already theirs', async () => {
    h.answer.mockResolvedValue('cap');
    await run();
    expect(h.alert.mock.calls[0][1].body).toContain('reply limit');
    paused = [];
    batches = [[JOB]];
    await run();
    expect(h.alert).toHaveBeenCalledOnce();
    expect(finished()).toEqual(['drop', 'drop']);
  });

  it('stays for a reply that is nearly due, not for the host wait', async () => {
    batches = [[], [JOB]];
    nextDue = [new Date(Date.now() + 300).toISOString()];
    await run(20_000);
    expect(h.answer).toHaveBeenCalledOnce();
    nextDue = [new Date(Date.now() + 110_000).toISOString()];
    await run(20_000);
    expect(h.answer).toHaveBeenCalledOnce();
  });
});
