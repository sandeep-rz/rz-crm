/* No authenticated HTML, API responses, tokens, or mutation caching. */
const CACHE = 'rz-crm-static-v1';
const STATIC = [
  '/offline.html',
  '/pwa/icon-192.png',
  '/pwa/icon-512.png',
  '/pwa/apple-touch-icon.png',
  '/pwa/maskable-512.png',
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(STATIC)));
});

self.addEventListener('activate', (event) =>
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys())
        if (key.startsWith('rz-crm-static-') && key !== CACHE)
          await caches.delete(key);
    })()
  )
);

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin)
    return;
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(() => caches.match('/offline.html'))
    );
  } else if (STATIC.includes(url.pathname) && !url.search) {
    event.respondWith(
      caches
        .open(CACHE)
        .then(
          async (cache) =>
            (await cache.match(event.request)) || fetch(event.request)
        )
    );
  }
});

function inboxTarget(conversationId) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    conversationId || ''
  )
    ? '/inbox?c=' + conversationId
    : '/inbox';
}

function viewedConversationId(client) {
  try {
    const url = new URL(client.url);
    if (url.pathname.replace(/\/+$/, '') !== '/inbox') return null;
    return url.searchParams.get('c');
  } catch {
    return null;
  }
}

function shouldShowPushNotification(data, windows) {
  // Test alerts must appear even while Settings is focused, otherwise
  // "Send test" looks broken.
  if (data.tag === 'rz-crm-push-test') return true;
  const conversationId =
    typeof data.conversationId === 'string' ? data.conversationId : '';
  if (!conversationId) return true;
  // Stay quiet only when this conversation is already on screen.
  // A focused CRM tab on Dashboard/Settings still needs the banner.
  return !windows.some(
    (client) =>
      client.focused && viewedConversationId(client) === conversationId
  );
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title =
    typeof data.title === 'string' && data.title.trim()
      ? data.title.trim().slice(0, 120)
      : 'RZ-CRM';
  const body =
    typeof data.body === 'string' && data.body.trim()
      ? data.body.trim().slice(0, 500)
      : 'You have a new customer message.';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      if (!shouldShowPushNotification(data, windows)) return;
      await self.registration.showNotification(title, {
        body,
        icon: '/pwa/icon-192.png',
        badge: '/pwa/icon-192.png',
        tag: String(data.tag || data.conversationId || 'rz-crm-message'),
        data: { target: inboxTarget(data.conversationId) },
      });
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const raw = event.notification.data && event.notification.data.target;
  const path =
    typeof raw === 'string' &&
    /^\/inbox(?:\?c=[0-9a-f-]{36})?$/i.test(raw)
      ? raw
      : '/inbox';
  const target = new URL(path, self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      const client = windows.find(
        (item) => new URL(item.url).origin === self.location.origin
      );
      if (client) {
        await client.navigate(target);
        await client.focus();
      } else {
        await self.clients.openWindow(target);
      }
    })()
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    self.clients.matchAll({ type: 'window' }).then((windows) => {
      windows.forEach((client) =>
        client.postMessage({ type: 'PUSH_SUBSCRIPTION_CHANGED' })
      );
    })
  );
});
