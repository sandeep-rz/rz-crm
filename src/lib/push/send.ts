import { sendNotification, setVapidDetails } from 'web-push';
import { supabaseAdmin } from '@/lib/automations/admin-client';

export interface WebPushPayload {
  title: string;
  body: string;
  conversationId?: string;
  tag?: string;
}

interface StoredSubscription {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

function vapidConfigured(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY &&
    process.env.VAPID_PRIVATE_KEY &&
    process.env.VAPID_SUBJECT
  );
}

function configureVapid(): boolean {
  if (!vapidConfigured()) return false;
  setVapidDetails(
    process.env.VAPID_SUBJECT!,
    process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY!,
    process.env.VAPID_PRIVATE_KEY!
  );
  return true;
}

async function deactivate(id: string): Promise<void> {
  await supabaseAdmin()
    .from('web_push_subscriptions')
    .update({ active: false, updated_at: new Date().toISOString() })
    .eq('id', id);
}

export async function sendWebPushToSubscriptions(
  subscriptions: StoredSubscription[],
  payload: WebPushPayload
): Promise<boolean> {
  if (!configureVapid() || subscriptions.length === 0) return false;
  const body = JSON.stringify(payload);
  const results = await Promise.allSettled(
    subscriptions.map(async (subscription) => {
      try {
        await sendNotification(
          {
            endpoint: subscription.endpoint,
            keys: { p256dh: subscription.p256dh, auth: subscription.auth },
          },
          body,
          { TTL: 3600, urgency: 'high', timeout: 10_000 }
        );
        return true;
      } catch (err) {
        const status =
          err && typeof err === 'object' && 'statusCode' in err
            ? Number((err as { statusCode?: number }).statusCode)
            : 0;
        if (status === 404 || status === 410) {
          await deactivate(subscription.id);
          return false;
        }
        console.error('[web-push] send failed:', status || err);
        return false;
      }
    })
  );
  return results.some(
    (result) => result.status === 'fulfilled' && result.value === true
  );
}

export async function sendWebPushToAccount(
  accountId: string,
  payload: WebPushPayload
): Promise<void> {
  if (!vapidConfigured()) return;
  const { data, error } = await supabaseAdmin()
    .from('web_push_subscriptions')
    .select('id, endpoint, p256dh, auth')
    .eq('account_id', accountId)
    .eq('active', true);
  if (error) {
    console.error('[web-push] subscription lookup failed:', error);
    return;
  }
  await sendWebPushToSubscriptions(
    (data ?? []) as StoredSubscription[],
    payload
  );
}

export async function sendWebPushToEndpoint(
  userId: string,
  endpoint: string,
  payload: WebPushPayload
): Promise<boolean> {
  const { data, error } = await supabaseAdmin()
    .from('web_push_subscriptions')
    .select('id, endpoint, p256dh, auth')
    .eq('user_id', userId)
    .eq('endpoint', endpoint)
    .eq('active', true)
    .maybeSingle();
  if (error || !data) return false;
  return sendWebPushToSubscriptions([data as StoredSubscription], payload);
}
