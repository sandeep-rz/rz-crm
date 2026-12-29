import type { SupabaseClient } from '@supabase/supabase-js';
import type { ChatMessage } from './types';
import { aiContextMessageLimit } from './defaults';
import { PAYMENT_BUBBLE_TEXT } from './booking-agent/payment-bubble';

interface DbMessage {
  sender_type: 'customer' | 'agent' | 'bot';
  content_text: string | null;
  created_at: string;
  ai_generated: boolean | null;
}

/** After this much silence, a guest is starting a new chat. */
const NEW_CHAT_AFTER_MS = 24 * 60 * 60_000;

/**
 * Fetch the last N text messages of a conversation and map them to the
 * provider-neutral chat shape. Customer messages become `user`; agent
 * and bot messages become `assistant`. Button messages and taps count, so
 * the AI knows what was offered and chosen. Media and templates are
 * excluded — they carry no text to model.
 *
 * Ordered oldest-first (chronological) so the transcript reads
 * naturally and the most recent customer message lands last.
 */
export async function buildConversationContext(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit()
): Promise<ChatMessage[]> {
  return toChat(await loadMessages(db, conversationId, limit));
}

/**
 * Like above, but only what was said since the last 24 hours of silence, so
 * dates from an old stay cannot confuse the booking agent.
 */
export async function loadCurrentChat(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit()
): Promise<{
  messages: ChatMessage[];
  /** The guest came back after a silence and the AI has not replied since. */
  isNewChat: boolean;
}> {
  const rows = await loadMessages(db, conversationId, limit);
  const start = rows.findLastIndex(
    (row, i) =>
      i > 0 &&
      Date.parse(row.created_at) - Date.parse(rows[i - 1].created_at) >=
        NEW_CHAT_AFTER_MS
  );
  const current = start > 0 ? rows.slice(start) : rows;
  return {
    messages: toChat(current),
    isNewChat: start > 0 && !current.some((row) => row.ai_generated),
  };
}

/** Oldest first. */
async function loadMessages(
  db: SupabaseClient,
  conversationId: string,
  limit: number
): Promise<DbMessage[]> {
  const { data, error } = await db
    .from('messages')
    .select('sender_type, content_text, created_at, ai_generated')
    .eq('conversation_id', conversationId)
    .in('content_type', ['text', 'interactive'])
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) throw error;
  return ((data ?? []) as DbMessage[]).reverse();
}

const toChat = (rows: DbMessage[]): ChatMessage[] =>
  rows
    .filter(
      (m) => m.content_text?.trim() && m.content_text !== PAYMENT_BUBBLE_TEXT
    )
    .map((m) => ({
      role: m.sender_type === 'customer' ? 'user' : 'assistant',
      content: m.content_text!.trim(),
    }));
