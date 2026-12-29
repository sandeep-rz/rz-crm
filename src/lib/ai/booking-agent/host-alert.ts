import type { SupabaseClient } from '@supabase/supabase-js';
import { sendWebPushToAccount } from '@/lib/push/send';

const TITLE = 'Guest payment needs your attention';

/** Tells the owners and admins about a guest's payment. Never throws. */
export async function alertHost(
  db: SupabaseClient,
  alert: {
    accountId: string;
    conversationId: string;
    contactId: string;
    body: string;
  }
): Promise<void> {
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
        type: 'payment_attention',
        conversation_id: alert.conversationId,
        contact_id: alert.contactId,
        title: TITLE,
        body: alert.body,
      }))
    );
    if (saveError) throw saveError;
  };
  const results = await Promise.allSettled([
    inApp(),
    sendWebPushToAccount(alert.accountId, {
      title: TITLE,
      body: alert.body,
      conversationId: alert.conversationId,
      // Its own tag, so a new guest message does not replace it.
      tag: `payment:${alert.conversationId}`,
    }),
  ]);
  for (const result of results)
    if (result.status === 'rejected')
      console.error('[booking payment] host alert failed:', result.reason);
}
