import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeTables } from './fake-db.test-helper';

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  sendText: vi.fn(async (message: { text: string }) => ({
    whatsapp_message_id: `wamid.${message.text.length}`,
  })),
  sendButtons: vi.fn(async () => ({ whatsapp_message_id: 'wamid.buttons' })),
}));
vi.mock('./admin-client', async () => {
  const { createFakeDb } = await import('./fake-db.test-helper');
  return { supabaseAdmin: () => createFakeDb(h.tables as FakeTables) };
});
vi.mock('./meta-send', () => ({
  engineSendText: h.sendText,
  engineSendMedia: vi.fn(),
  engineSendInteractiveButtons: h.sendButtons,
  engineSendInteractiveList: vi.fn(),
}));

import { dispatchInboundToFlows, matchesKeywordTrigger } from './engine';
import { getFlowTemplate } from './templates';
import type { KeywordTriggerConfig, ParsedInbound } from './types';
import { validateFlowForActivation } from './validate';

const template = getFlowTemplate('booking_welcome')!;
const trigger = template.trigger_config as KeywordTriggerConfig;
let sent = 0;

const dispatch = (message: ParsedInbound) =>
  dispatchInboundToFlows({
    accountId: 'acct-1',
    userId: 'u-1',
    contactId: 'ct-1',
    conversationId: 'cv-1',
    message,
    isFirstInboundMessage: false,
  });
const type = (text: string) =>
  dispatch({ kind: 'text', text, meta_message_id: `m-${++sent}` });
const press = (reply_id: string, reply_title: string) =>
  dispatch({
    kind: 'interactive_reply',
    reply_id,
    reply_title,
    meta_message_id: `m-${++sent}`,
  });
const conversation = () => h.tables.conversations[0];

beforeEach(() => {
  vi.clearAllMocks();
  h.tables = {
    contacts: [{ id: 'ct-1', account_id: 'acct-1', blocked_at: null }],
    conversations: [
      { id: 'cv-1', assigned_agent_id: null, ai_autoreply_disabled: false },
    ],
    flows: [
      {
        id: 'flow-1',
        account_id: 'acct-1',
        user_id: 'u-1',
        status: 'active',
        created_at: '2026-01-01T00:00:00Z',
        trigger_type: template.trigger_type,
        trigger_config: template.trigger_config,
        entry_node_id: template.entry_node_id,
        fallback_policy: template.fallback_policy,
      },
    ],
    flow_nodes: template.nodes.map((node) => ({ flow_id: 'flow-1', ...node })),
    flow_runs: [],
    flow_run_events: [],
    messages: [],
  };
});

describe('Booking welcome flow', () => {
  it('can be switched on as it is', () => {
    const issues = validateFlowForActivation(
      {
        name: template.name,
        trigger_type: template.trigger_type,
        trigger_config: template.trigger_config as Record<string, unknown>,
        entry_node_id: template.entry_node_id,
      },
      template.nodes.map((node) => ({
        ...node,
        config: node.config as Record<string, unknown>,
      }))
    );
    expect(issues).toEqual([]);
  });

  it('starts on greetings only', () => {
    for (const text of [
      'hi',
      'Hiii!! 👋',
      'Hello sir',
      'नमस्ते',
      'Hey, good morning',
    ])
      expect(matchesKeywordTrigger(text, trigger), text).toBe(true);
    for (const text of ['Delhi', 'this', 'hi, is a room free?', '👋', 'h', ''])
      expect(matchesKeywordTrigger(text, trigger), text).toBe(false);
  });

  it('Book a stay asks for dates and leaves the next message to the AI', async () => {
    expect(await type('Hi!')).toMatchObject({ consumed: true });
    expect(h.sendButtons).toHaveBeenCalledOnce();
    expect(await press('book_stay', 'Book a stay')).toMatchObject({
      consumed: true,
    });
    expect(h.sendText.mock.lastCall![0].text).toContain('check-in');
    expect(conversation().ai_autoreply_disabled).toBe(false);
    expect(await type('12 to 14 Jan, 2 people')).toMatchObject({
      consumed: false,
    });
  });

  it('lets a guest type instead of tapping', async () => {
    await type('hi');
    expect(await type('room for 2 tomorrow')).toMatchObject({
      consumed: false,
    });
    expect(h.sendButtons).toHaveBeenCalledOnce();
    // The menu they skipped still works.
    expect(await press('talk_to_host', 'Talk to host')).toMatchObject({
      consumed: true,
    });
  });

  it.each([
    ['my_booking', 'My booking'],
    ['talk_to_host', 'Talk to host'],
  ])('%s goes to the host and stops the AI', async (id, title) => {
    await type('hi');
    await press(id, title);
    expect(h.sendText).toHaveBeenCalledOnce();
    expect(conversation()).toMatchObject({
      status: 'pending',
      ai_autoreply_disabled: true,
      ai_handoff_summary: expect.stringContaining('Guest asked'),
    });
    // "Hello?" while waiting for the host must not bring the menu back.
    expect(await type('hello?')).toMatchObject({ consumed: false });
    expect(h.sendButtons).toHaveBeenCalledOnce();
  });

  it('brings the menu back when an old button is tapped', async () => {
    expect(await press('talk_to_host', 'Talk to host')).toMatchObject({
      consumed: true,
    });
    expect(h.sendButtons).toHaveBeenCalledOnce();
  });
});
