import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AiConfig } from './types';

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  loadBookingPms: vi.fn(),
  runBookingAgent: vi.fn(),
  answerTap: vi.fn(),
  closeUnpaid: vi.fn(),
  rememberBookingLink: vi.fn(),
  engineSendBookingMessage: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  begin: vi.fn(),
  alertHost: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    isNewChat: false,
    contact: {
      id: 'contact-1',
      blocked_at: null,
      phone: '+919999999999',
    } as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    pausedRows: [{ id: 'conv-1' }] as { id: string }[],
    updatePayload: null as Record<string, unknown> | null,
    updates: [] as { payload: Record<string, unknown>; isNull: string[] }[],
  },
}));

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }));
vi.mock('./context', () => ({
  buildConversationContext: h.buildConversationContext,
  loadCurrentChat: async () => ({
    messages: await h.buildConversationContext(),
    isNewChat: h.state.isNewChat,
  }),
}));
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }));
vi.mock('./generate', () => ({ generateReply: h.generateReply }));
vi.mock('./booking-agent/pms', () => ({ loadBookingPms: h.loadBookingPms }));
vi.mock('./booking-agent/run', () => ({ runBookingAgent: h.runBookingAgent }));
vi.mock('./booking-agent/payments', () => ({
  closeUnpaid: h.closeUnpaid,
  createPaymentDesk: () => ({}),
}));
vi.mock('./booking-agent/website-bookings', () => ({
  rememberBookingLink: h.rememberBookingLink,
}));
vi.mock('./booking-agent/host-alert', () => ({ alertHost: h.alertHost }));
vi.mock('./booking-agent/taps', () => ({ answerTap: h.answerTap }));
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendBookingMessage: h.engineSendBookingMessage,
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}));
vi.mock('@/lib/whatsapp/meta-api', () => ({
  MetaApiError: class MetaApiError extends Error {},
  sendTypingIndicator: h.sendTypingIndicator,
}));
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'contacts') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () =>
            Promise.resolve({
              data: h.state.contact,
              error: null,
            }),
        };
        return chain;
      }
      if (table === 'automations') {
        // .select().eq().eq().in().limit() → active auto-responders
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        };
        return chain;
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayload = { ...h.state.updatePayload, ...payload };
          const record = { payload, isNull: [] as string[] };
          h.state.updates.push(record);
          const result = Promise.resolve({ error: null });
          const filter = Object.assign(result, {
            select: async () => ({ data: h.state.pausedRows, error: null }),
            is: (column: string) => {
              record.isNull.push(column);
              return result;
            },
          });
          // .eq() can be chained and awaited at any point.
          const chain = Object.assign(filter, { eq: () => chain });
          return chain;
        },
      };
    },
  }),
}));

import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { answerGuest, wantsAiReply } from './auto-reply';
import { supabaseAdmin } from './admin-client';

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'wamid.inbound-1',
};

const dispatchInboundToAiReply = (args: Parameters<typeof answerGuest>[0]) =>
  answerGuest(args, h.begin);

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  };
}

beforeEach(() => {
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  };
  h.state.contact = {
    id: 'contact-1',
    blocked_at: null,
    phone: '+919999999999',
  };
  h.state.isNewChat = false;
  h.state.autoResponders = [];
  h.begin.mockReset().mockResolvedValue('send');
  h.state.updatePayload = null;
  h.state.updates = [];
  h.state.pausedRows = [{ id: 'conv-1' }];
  h.alertHost.mockReset();
  h.loadAiConfig.mockResolvedValue(aiConfig());
  h.buildConversationContext.mockResolvedValue([
    { role: 'user', content: 'hi' },
  ]);
  h.retrieveKnowledge.mockResolvedValue([]);
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false });
  h.loadBookingPms.mockResolvedValue(null);
  h.runBookingAgent.mockResolvedValue({
    text: 'Garden Room is available.',
    handoff: false,
  });
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' });
  delete process.env.AI_BOOKING_AGENT_LIVE_PHONES;
  delete process.env.AI_BOOKING_AGENT_LIVE_ACCOUNT_IDS;
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  });
  h.sendTypingIndicator.mockResolvedValue(undefined);
});

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(h.begin).toHaveBeenCalledExactlyOnceWith(3);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' })
    );
  });

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.']);
    await dispatchInboundToAiReply(ARGS);
    expect(h.retrieveKnowledge).toHaveBeenCalled();
    const systemPrompt = h.generateReply.mock.calls[0][0]
      .systemPrompt as string;
    expect(systemPrompt).toContain('Returns accepted within 30 days.');
  });

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }];
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
  });

  it.each(['newer', 'stopped', 'cap'])(
    'does not send when the last check says %s',
    async (answer) => {
      h.begin.mockResolvedValue(answer);
      expect(await dispatchInboundToAiReply(ARGS)).toBe(
        answer === 'cap' ? 'cap' : 'done'
      );
      expect(h.generateReply).toHaveBeenCalledTimes(1);
      expect(h.engineSendText).not.toHaveBeenCalled();
    }
  );

  it('lets the queue retry when the AI or the send fails', async () => {
    h.generateReply.mockRejectedValueOnce(new Error('AI down'));
    await expect(dispatchInboundToAiReply(ARGS)).rejects.toThrow('AI down');
    expect(h.begin).not.toHaveBeenCalled();
    h.engineSendText.mockRejectedValueOnce(new Error('no answer'));
    await expect(dispatchInboundToAiReply(ARGS)).rejects.toThrow('no answer');
  });

  it('ends the chat with the message to answer', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Is breakfast included?' },
      { role: 'assistant', content: 'Your quote' },
    ]);
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply.mock.calls[0][0].messages.at(-1)).toEqual({
      role: 'user',
      content: 'Is breakfast included?',
    });
  });

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null);
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }));
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
  });

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when the per-conversation cap is reached', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    };
    expect(await dispatchInboundToAiReply(ARGS)).toBe('cap');
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([]);
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
  });
});

describe('dispatchInboundToAiReply — typing indicator (#527)', () => {
  it('shows "typing…" on the inbound wamid before calling the LLM', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(h.loadAccountMetaCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'conv-1'
    );
    expect(h.sendTypingIndicator).toHaveBeenCalledTimes(1);
    expect(h.sendTypingIndicator).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      messageId: 'wamid.inbound-1',
    });
    // Ordering: the indicator goes out while the customer waits on the
    // model, not after the reply is already generated.
    const typingOrder = h.sendTypingIndicator.mock.invocationCallOrder[0];
    const llmOrder = h.generateReply.mock.invocationCallOrder[0];
    expect(typingOrder).toBeLessThan(llmOrder);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });

  it('still sends the reply when the indicator request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.sendTypingIndicator.mockRejectedValue(new Error('Meta API error: 400'));
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' })
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('typing indicator failed'),
      expect.any(Error)
    );
    warn.mockRestore();
  });

  it('still sends the reply when the WhatsApp credentials cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.loadAccountMetaCredentials.mockRejectedValue(
      new Error('WhatsApp not configured for this account')
    );
    await dispatchInboundToAiReply(ARGS);
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('skips the indicator when no inbound wamid is supplied', async () => {
    const { inboundMessageId: _omit, ...legacyArgs } = ARGS;
    void _omit;
    await dispatchInboundToAiReply(legacyArgs);
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled();
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });

  it('does not fire when a gate short-circuits before the LLM', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }));
    await dispatchInboundToAiReply(ARGS);
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled();
  });
});

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply, writes a summary, and does not send on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.begin).not.toHaveBeenCalled();
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
    });
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off'
    );
    // No handoff target configured → conversation left unassigned.
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id');
  });

  it('routes to the configured handoff agent on handoff', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }));
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-7',
    });
  });

  it('alerts the host once, unless someone already has the chat', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    expect(h.alertHost).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        kind: 'guest_waiting',
        conversationId: 'conv-1',
        body: expect.stringContaining('“hi”'),
      })
    );
    h.state.pausedRows = [];
    await dispatchInboundToAiReply(ARGS);
    expect(h.alertHost).toHaveBeenCalledOnce();
  });

  it('assigns the handoff agent only while the thread is still unassigned', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }));
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    const pause = h.state.updates.find(
      (u) => 'ai_autoreply_disabled' in u.payload
    );
    const assign = h.state.updates.find(
      (u) => 'assigned_agent_id' in u.payload
    );
    expect(pause?.payload).not.toHaveProperty('assigned_agent_id');
    expect(pause?.isNull).toEqual([]);
    expect(assign?.payload).toEqual({ assigned_agent_id: 'agent-7' });
    expect(assign?.isNull).toEqual(['assigned_agent_id']);
  });
});

describe('dispatchInboundToAiReply — live booking agent allowlist', () => {
  it('uses the booking agent for the allowlisted guest even when account auto-reply is off', async () => {
    process.env.AI_BOOKING_AGENT_LIVE_PHONES = '917073618167';
    process.env.AI_BOOKING_AGENT_LIVE_ACCOUNT_IDS = 'acct-1';
    h.state.contact = {
      id: 'contact-1',
      blocked_at: null,
      phone: '+917073618167',
    };
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }));
    h.loadBookingPms.mockResolvedValue({ rooms: [] });

    await dispatchInboundToAiReply(ARGS);

    expect(h.runBookingAgent).toHaveBeenCalledTimes(1);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: 'Garden Room is available.',
      })
    );
  });

  it('passes a question to the host only after the guest has the reply', async () => {
    process.env.AI_BOOKING_AGENT_LIVE_PHONES = '919999999999';
    h.loadBookingPms.mockResolvedValue({ rooms: [] });
    h.runBookingAgent.mockResolvedValue({
      text: 'I have asked the host.',
      handoff: false,
      hostQuestion: 'Is there parking?',
    });
    h.begin.mockResolvedValueOnce('newer');
    await dispatchInboundToAiReply(ARGS);
    expect(h.alertHost).not.toHaveBeenCalled();
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledOnce();
    expect(h.alertHost).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        body: 'The AI needs your answer: Is there parking?',
      })
    );
    expect(h.state.updates).toEqual([]);
  });

  it('answers a voice note only where the booking agent is live', async () => {
    const wants = () =>
      wantsAiReply(supabaseAdmin(), {
        accountId: 'acct-1',
        contactId: 'contact-1',
        attachmentOnly: true,
      });
    expect(await wants()).toBeNull();
    process.env.AI_BOOKING_AGENT_LIVE_PHONES = '919999999999';
    expect(await wants()).toEqual({ hostFirst: true });
  });

  it('keeps other guests on the generic assistant', async () => {
    process.env.AI_BOOKING_AGENT_LIVE_PHONES = '917073618167';
    h.loadBookingPms.mockResolvedValue({ rooms: [] });

    await dispatchInboundToAiReply(ARGS);

    expect(h.runBookingAgent).not.toHaveBeenCalled();
    expect(h.generateReply).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' })
    );
  });

  it('does not fall back to the generic assistant for the test guest when auto-reply is off and PMS is missing', async () => {
    process.env.AI_BOOKING_AGENT_LIVE_PHONES = '917073618167';
    h.state.contact = {
      id: 'contact-1',
      blocked_at: null,
      phone: '+917073618167',
    };
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }));
    h.loadBookingPms.mockResolvedValue(null);

    await dispatchInboundToAiReply(ARGS);

    expect(h.runBookingAgent).not.toHaveBeenCalled();
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });
});

describe('dispatchInboundToAiReply — booking cards and taps', () => {
  const message = { kind: 'carousel', body: 'Rooms', cards: [] };
  const TAP = 'rzb|choose|room-1|2027-01-12|2027-01-14|2.0.0.0|';

  beforeEach(() => {
    process.env.AI_BOOKING_AGENT_LIVE_PHONES = '919999999999';
    h.loadBookingPms.mockResolvedValue({ rooms: [] });
    h.runBookingAgent.mockResolvedValue({
      text: 'Rooms in words',
      handoff: false,
      message,
    });
    h.answerTap.mockResolvedValue({ text: 'Your quote', handoff: false });
    h.engineSendBookingMessage.mockReset().mockResolvedValue({});
  });

  it('sends cards, and plain text only when WhatsApp refuses them', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendBookingMessage).toHaveBeenCalledWith(
      expect.objectContaining({ payload: message, text: 'Rooms in words' })
    );
    expect(h.engineSendText).not.toHaveBeenCalled();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.engineSendBookingMessage.mockRejectedValue(
      new MetaApiError('refused', { httpStatus: 400 })
    );
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Rooms in words' })
    );
    warn.mockRestore();
  });

  it('uses the fallback when the text only describes what was sent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.answerTap.mockResolvedValue({
      text: 'I sent photos',
      fallback: 'Sorry, no photos',
      handoff: false,
      message,
    });
    h.engineSendBookingMessage.mockRejectedValue(
      new MetaApiError('refused', { httpStatus: 400 })
    );
    await dispatchInboundToAiReply({ ...ARGS, interactiveReplyId: TAP });
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Sorry, no photos' })
    );
    warn.mockRestore();
  });

  it('does not send twice when the cards may have been delivered', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.engineSendBookingMessage.mockRejectedValue(new Error('insert failed'));
    await expect(dispatchInboundToAiReply(ARGS)).rejects.toThrow(
      'insert failed'
    );
    expect(h.engineSendText).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('closes a payment request the guest never received', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.closeUnpaid.mockClear();
    h.runBookingAgent.mockResolvedValue({
      text: 'Pay here',
      message: { kind: 'payment', body: 'Pay', payment: { reference: 'DW-1' } },
      fallback: 'https://stay.test/checkout',
      handoff: false,
    });
    // The guest wrote again before it was sent.
    h.begin.mockResolvedValueOnce('newer');
    await dispatchInboundToAiReply(ARGS);
    expect(h.closeUnpaid).toHaveBeenCalledTimes(1);
    expect(h.engineSendBookingMessage).not.toHaveBeenCalled();
    // WhatsApp refused it: the guest gets the website link.
    h.engineSendBookingMessage.mockRejectedValue(
      new MetaApiError('refused', { httpStatus: 400 })
    );
    await dispatchInboundToAiReply(ARGS);
    expect(h.closeUnpaid).toHaveBeenLastCalledWith(expect.anything(), 'DW-1');
    expect(h.engineSendText).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: 'https://stay.test/checkout' })
    );
    expect(h.rememberBookingLink).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ conversationId: 'conv-1' }),
      'https://stay.test/checkout'
    );
  });

  it('answers a tap without AI, even at the reply cap', async () => {
    h.state.conv = { ...h.state.conv, ai_reply_count: 3 };
    await dispatchInboundToAiReply({ ...ARGS, interactiveReplyId: TAP });
    expect(h.runBookingAgent).not.toHaveBeenCalled();
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Your quote' })
    );
  });

  it('stays quiet on a tap once a person has taken over, or for other guests', async () => {
    h.state.conv = { ...h.state.conv, assigned_agent_id: 'agent-9' };
    await dispatchInboundToAiReply({ ...ARGS, interactiveReplyId: TAP });
    h.state.conv = { ...h.state.conv, assigned_agent_id: null };
    process.env.AI_BOOKING_AGENT_LIVE_PHONES = '911111111111';
    await dispatchInboundToAiReply({ ...ARGS, interactiveReplyId: TAP });
    expect(h.answerTap).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });
});

describe('dispatchInboundToAiReply — quiet and fresh chats', () => {
  beforeEach(() => {
    process.env.AI_BOOKING_AGENT_LIVE_PHONES = '919999999999';
    h.loadBookingPms.mockResolvedValue({ rooms: [] });
  });

  it('does not answer a plain thanks', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'assistant', content: 'Here is your link.' },
      { role: 'user', content: 'Thanks!' },
    ]);
    await dispatchInboundToAiReply(ARGS);
    expect(h.runBookingAgent).not.toHaveBeenCalled();
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
    expect(h.begin).not.toHaveBeenCalled();
  });

  it('gives a returning guest a new reply budget', async () => {
    h.state.conv = { ...h.state.conv, ai_reply_count: 3 };
    await dispatchInboundToAiReply(ARGS);
    expect(h.runBookingAgent).not.toHaveBeenCalled();

    h.state.isNewChat = true;
    await dispatchInboundToAiReply(ARGS);
    expect(h.state.updatePayload).toEqual({ ai_reply_count: 0 });
    expect(h.runBookingAgent).toHaveBeenCalledOnce();
  });

  it('stays off for a returning guest when a person paused it', async () => {
    h.state.isNewChat = true;
    h.state.conv = { ...h.state.conv, ai_autoreply_disabled: true };
    await dispatchInboundToAiReply(ARGS);
    expect(h.runBookingAgent).not.toHaveBeenCalled();
  });
});
