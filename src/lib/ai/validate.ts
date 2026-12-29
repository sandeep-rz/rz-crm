import type { SupabaseClient } from '@supabase/supabase-js';
import type { AgentRoom } from './booking-agent/pms';
import { changingPrompt, stablePrompt } from './booking-agent/prompt';
import { BOOKING_TOOLS } from './booking-agent/tools';
import { generateReply } from './generate';
import { generateWithTools } from './providers/tools';
import { AiError, type AiConfig } from './types';

/**
 * Cheap liveness + auth check: one tiny generation against the
 * configured provider/model with the caller's key. Throws `AiError`
 * (invalid_key / rate_limited / network / timeout) on failure, resolves
 * on success. Used by the settings "Test key" button and before
 * persisting a config — the same "verify before save" discipline the
 * WhatsApp config uses with Meta.
 */
export async function validateAiCredentials(config: AiConfig): Promise<void> {
  await generateReply({
    config,
    systemPrompt:
      'You are a connectivity check. Reply with the single word: OK.',
    messages: [{ role: 'user', content: 'ping' }],
  });
}

// Without any room, a good model could rightly answer that nothing is available.
const SAMPLE_ROOM: AgentRoom = {
  id: 'sample',
  ref: 'R1',
  name: 'Garden Room',
  propertyId: 0,
  propertyName: 'Sample Homestay',
  location: 'Jaipur',
  image: null,
  photos: [],
  facts: 'Sleeps 2 adults. One queen bed, private bathroom.',
};

/**
 * Asks the booking agent's own opening question and checks that the model looks up rooms.
 * Null when this workspace takes no bookings from Rukiye Zara, or the check itself failed.
 */
export async function canTakeBookings(
  db: SupabaseClient,
  accountId: string,
  config: AiConfig
): Promise<boolean | null> {
  const { data } = await db
    .from('pms_integrations')
    .select('id')
    .eq('account_id', accountId)
    .eq('provider', 'rukiye_zara')
    .eq('status', 'connected')
    .maybeSingle();
  if (!data) return null;
  const day = (offset: number) =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  try {
    const { calls } = await generateWithTools({
      config,
      stablePrompt: stablePrompt([SAMPLE_ROOM], null),
      changingPrompt: changingPrompt([]),
      messages: [
        {
          role: 'user',
          content: `Which rooms are free from ${day(30)} to ${day(32)} for 2 adults?`,
        },
      ],
      rounds: [],
      tools: BOOKING_TOOLS,
    });
    return calls.some((call) => call.name === 'search_stays' && call.args);
  } catch (err) {
    // The plain test already passed, so a refused request means that tools are the problem.
    return err instanceof AiError && err.code === 'provider_error'
      ? false
      : null;
  }
}
