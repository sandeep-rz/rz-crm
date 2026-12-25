const ENDPOINT_MAX = 2048;
const P256DH = /^[A-Za-z0-9_-]{87}$/;
const AUTH = /^[A-Za-z0-9_-]{22}$/;

export interface WebPushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export function isSafeWebPushEndpoint(endpoint: string): boolean {
  if (endpoint.length < 12 || endpoint.length > ENDPOINT_MAX) return false;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return (
      host === 'fcm.googleapis.com' ||
      host === 'updates.push.services.mozilla.com' ||
      host.endsWith('.push.services.mozilla.com') ||
      host.endsWith('.notify.windows.com') ||
      host === 'web.push.apple.com' ||
      host.endsWith('.push.apple.com')
    );
  } catch {
    return false;
  }
}

export function parseWebPushSubscription(
  raw: unknown
): WebPushSubscriptionInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as {
    endpoint?: unknown;
    keys?: { p256dh?: unknown; auth?: unknown };
  };
  if (typeof value.endpoint !== 'string') return null;
  if (!isSafeWebPushEndpoint(value.endpoint)) return null;
  const p256dh = value.keys?.p256dh;
  const auth = value.keys?.auth;
  if (typeof p256dh !== 'string' || !P256DH.test(p256dh)) return null;
  if (typeof auth !== 'string' || !AUTH.test(auth)) return null;
  return { endpoint: value.endpoint, keys: { p256dh, auth } };
}

export function parseVapidPublicKey(
  raw: string | undefined
): Uint8Array<ArrayBuffer> | null {
  if (!raw || !/^[A-Za-z0-9_-]{87}$/.test(raw)) return null;
  try {
    const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '=';
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
    return bytes.length === 65 && bytes[0] === 4 ? bytes : null;
  } catch {
    return null;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function inboxPathForConversation(conversationId: unknown): string {
  return typeof conversationId === 'string' && UUID.test(conversationId)
    ? `/inbox?c=${conversationId}`
    : '/inbox';
}
