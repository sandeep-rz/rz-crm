import { describe, expect, it } from 'vitest';

import {
  BODY_MAX_CHARS,
  DEFAULT_NOTIFICATION_LABELS,
  buildNotificationContent,
  pickContactDisplayName,
  truncateBody,
  type NotifiableMessage,
} from './message-notify';

function customerMsg(over: Partial<NotifiableMessage> = {}): NotifiableMessage {
  return {
    id: 'm1',
    conversation_id: 'c1',
    sender_type: 'customer',
    content_type: 'text',
    content_text: 'Hi, is the blue one still in stock?',
    ...over,
  };
}

describe('buildNotificationContent', () => {
  it('uses the contact name as title and the text as body', () => {
    expect(buildNotificationContent(customerMsg(), 'Ada Lovelace')).toEqual({
      title: 'Ada Lovelace',
      body: 'Hi, is the blue one still in stock?',
    });
  });

  it('falls back to a generic title without a contact name', () => {
    expect(buildNotificationContent(customerMsg(), null).title).toBe(
      DEFAULT_NOTIFICATION_LABELS.fallbackTitle
    );
    expect(buildNotificationContent(customerMsg(), '   ').title).toBe(
      DEFAULT_NOTIFICATION_LABELS.fallbackTitle
    );
  });

  it('describes media types in plain words', () => {
    const cases: [NotifiableMessage['content_type'], string][] = [
      ['image', '📷 Photo'],
      ['audio', '🎤 Voice message'],
      ['video', '🎬 Video'],
      ['document', '📄 Document'],
      ['location', '📍 Location'],
      ['template', '📋 Template'],
    ];
    for (const [content_type, label] of cases) {
      expect(
        buildNotificationContent(
          customerMsg({ content_type, content_text: null }),
          'Ada'
        ).body
      ).toBe(label);
    }
  });

  it('appends a media caption after the descriptor', () => {
    expect(
      buildNotificationContent(
        customerMsg({ content_type: 'image', content_text: 'the receipt' }),
        'Ada'
      ).body
    ).toBe('📷 Photo · the receipt');
  });

  it('uses the tapped option text for interactive replies', () => {
    expect(
      buildNotificationContent(
        customerMsg({
          content_type: 'interactive',
          content_text: 'Yes, book it',
        }),
        'Ada'
      ).body
    ).toBe('Yes, book it');
  });

  it('accepts caller-supplied (translated) labels', () => {
    const labels = {
      ...DEFAULT_NOTIFICATION_LABELS,
      fallbackTitle: '새 메시지',
      audio: '🎤 음성 메시지',
    };
    const out = buildNotificationContent(
      customerMsg({ content_type: 'audio', content_text: null }),
      null,
      labels
    );
    expect(out).toEqual({ title: '새 메시지', body: '🎤 음성 메시지' });
  });

  it('truncates long bodies to roughly the limit', () => {
    const long = 'word '.repeat(60).trim();
    const { body } = buildNotificationContent(
      customerMsg({ content_text: long }),
      'Ada'
    );
    expect(body.length).toBeLessThanOrEqual(BODY_MAX_CHARS + 1);
    expect(body.endsWith('…')).toBe(true);
  });
});

describe('truncateBody', () => {
  it('returns short text untouched apart from whitespace collapsing', () => {
    expect(truncateBody('  hello\n\nworld  ')).toBe('hello world');
  });

  it('cuts on a word boundary when one is near the limit', () => {
    const text = `${'a'.repeat(100)} ${'b'.repeat(50)}`;
    expect(truncateBody(text)).toBe(`${'a'.repeat(100)}…`);
  });

  it('hard-cuts a single giant token', () => {
    const text = 'x'.repeat(400);
    expect(truncateBody(text)).toBe(`${'x'.repeat(BODY_MAX_CHARS)}…`);
  });
});

describe('pickContactDisplayName', () => {
  it('prefers name, then @username, then phone', () => {
    expect(
      pickContactDisplayName({ name: 'Ada', wa_username: 'ada', phone: '+1' })
    ).toBe('Ada');
    expect(
      pickContactDisplayName({ name: '', wa_username: 'ada', phone: '+1' })
    ).toBe('@ada');
    expect(
      pickContactDisplayName({ name: null, wa_username: null, phone: '+1' })
    ).toBe('+1');
  });

  it('returns null when nothing is usable', () => {
    expect(pickContactDisplayName(null)).toBeNull();
    expect(
      pickContactDisplayName({ name: ' ', wa_username: '', phone: '' })
    ).toBeNull();
  });
});
