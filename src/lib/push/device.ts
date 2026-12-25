import { parseVapidPublicKey } from '@/lib/push/subscription';

export async function currentPushSubscription(): Promise<PushSubscription | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  const registration = await navigator.serviceWorker.getRegistration('/');
  return registration?.pushManager
    ? registration.pushManager.getSubscription()
    : null;
}

export function readVapidPublicKey(): Uint8Array<ArrayBuffer> | null {
  return parseVapidPublicKey(process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY);
}

export async function enablePushOnThisDevice(
  publicKey: Uint8Array<ArrayBuffer>
): Promise<'enabled' | 'denied' | 'default' | 'error'> {
  try {
    const permission = await Notification.requestPermission();
    if (permission === 'denied') return 'denied';
    if (permission !== 'granted') return 'default';

    await navigator.serviceWorker.register('/sw.js', {
      scope: '/',
      updateViaCache: 'none',
    });
    const registration = await navigator.serviceWorker.ready;
    const sub =
      (await registration.pushManager.getSubscription()) ||
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: publicKey,
      }));
    const res = await fetch('/api/push/subscription', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sub.toJSON()),
    });
    return res.ok ? 'enabled' : 'error';
  } catch (err) {
    console.error('[push] enable failed:', err);
    return 'error';
  }
}
