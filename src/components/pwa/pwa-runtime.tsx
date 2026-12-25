'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';

export function PwaRuntime() {
  const t = useTranslations('PwaRuntime');
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    const update = () => setOffline(!navigator.onLine);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    if ('serviceWorker' in navigator && window.isSecureContext) {
      void navigator.serviceWorker
        .register('/sw.js', { scope: '/', updateViaCache: 'none' })
        .catch(() => {});
    }
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  if (!offline) return null;

  return (
    <div
      role="status"
      className="border-border bg-amber-500/10 text-foreground border-b px-4 py-2 text-center text-sm"
    >
      {t('offline')}
    </div>
  );
}
