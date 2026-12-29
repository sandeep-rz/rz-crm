import type { SupabaseClient } from '@supabase/supabase-js';
import { sendWebPushToAccount } from '@/lib/push/send';

const TITLES = {
  payment_attention: 'Guest payment needs your attention',
  guest_waiting: 'A guest is waiting for you',
};

/** Tells the owners and admins about a chat that needs them. Never throws. */
export async function alertHost(
  db: SupabaseClient,
  alert: {
    kind: keyof typeof TITLES;
    accountId: string;
    conversationId: string;
    contactId: string;
    body: string;
  }
): Promise<void> {
  const title = TITLES[alert.kind];
  const inApp = async () => {
    const { data, error } = await db
      .from('account_members')
      .select('user_id')
      .eq('account_id', alert.accountId)
      .in('role', ['owner', 'admin']);
    if (error) throw error;
    if (!data?.length) return;
    const { error: saveError } = await db.from('notifications').insert(
      data.map(({ user_id }) => ({
        account_id: alert.accountId,
        user_id,
        type: alert.kind,
        conversation_id: alert.conversationId,
        contact_id: alert.contactId,
        title,
        body: alert.body,
      }))
    );
    if (saveError) throw saveError;
  };
  const results = await Promise.allSettled([
    inApp(),
    sendWebPushToAccount(alert.accountId, {
      title,
      body: alert.body,
      conversationId: alert.conversationId,
      // Its own tag, so a new guest message does not replace it.
      tag: `${alert.kind}:${alert.conversationId}`,
    }),
  ]);
  for (const result of results)
    if (result.status === 'rejected')
      console.error('[host alert] failed:', result.reason);
}
