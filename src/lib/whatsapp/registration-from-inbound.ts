import type { SupabaseClient } from '@supabase/supabase-js';

export function isCoexistenceConnection(config: {
  coexistence_state?: unknown;
  onboarding_metadata?: { onboarding_mode?: string } | null;
}): boolean {
  if (config.coexistence_state) return true;
  return config.onboarding_metadata?.onboarding_mode === 'coexistence';
}

export async function markRegisteredFromInbound(
  db: SupabaseClient,
  config: {
    id: string;
    registered_at?: string | null;
    coexistence_state?: unknown;
    onboarding_metadata?: { onboarding_mode?: string } | null;
  },
  receivedAt: Date = new Date()
): Promise<void> {
  if (config.registered_at) return;
  if (isCoexistenceConnection(config)) return;
  try {
    const { error } = await db
      .from('whatsapp_config')
      .update({
        registered_at: receivedAt.toISOString(),
        status: 'connected',
        last_registration_error: null,
      })
      .eq('id', config.id)
      .is('registered_at', null);
    if (error) {
      console.error(
        '[whatsapp] could not mark the number registered from an inbound message:',
        error.message
      );
    }
  } catch (err) {
    console.error(
      '[whatsapp] could not mark the number registered from an inbound message:',
      err
    );
  }
}
