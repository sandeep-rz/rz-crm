import { expect, it } from 'vitest';
import type { ChatMessage } from '../types';
import { needsNoReply } from './acknowledgement';

const chat = (...lines: string[]): ChatMessage[] =>
  lines.map((line) => ({
    role: line.startsWith('us: ') ? 'assistant' : 'user',
    content: line.replace(/^us: /, ''),
  }));
const STATEMENT = 'us: Here is your payment link.';
const QUESTION = 'us: Would you like to book this?';

it.each([
  'ok',
  'Okkk!!',
  'Thanks 🙏',
  'thank you so much sir',
  'ok thanks',
  'theek hai ji',
  'ठीक है',
  'धन्यवाद',
  '👍',
  '😊😊',
])('stays quiet on %j', (text) => {
  expect(needsNoReply(chat(STATEMENT, text))).toBe(true);
});

it.each([
  'yes',
  'no thanks',
  'ok book it',
  'ok?',
  '??',
  '👋',
  'sir',
  'thanks, what about parking',
  'haan',
  '2',
])('answers %j', (text) => {
  expect(needsNoReply(chat(STATEMENT, text))).toBe(false);
});

it('treats ok and 👍 as an answer after a question, but not thanks', () => {
  for (const text of ['ok', '👍', 'perfect', 'ok thanks'])
    expect(needsNoReply(chat(QUESTION, text)), text).toBe(false);
  for (const text of ['thanks', '🙏'])
    expect(needsNoReply(chat(QUESTION, text)), text).toBe(true);
});

it('still answers a question sent just before the thanks', () => {
  expect(needsNoReply(chat(STATEMENT, 'is parking free', 'thanks'))).toBe(
    false
  );
  expect(needsNoReply(chat(STATEMENT, 'ok', 'thanks'))).toBe(true);
});
