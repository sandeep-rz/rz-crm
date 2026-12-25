'use client';

import { useEffect, useState } from 'react';
import { Bell, Loader2, X } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from '@/components/ui/alert';
import { canEnableWebPush, isIOS } from '@/lib/pwa/platform';
import {
  currentPushSubscription,
  enablePushOnThisDevice,
  readVapidPublicKey,
} from '@/lib/push/device';
import {
  readNotifyBannerDismissed,
  writeNotifyBannerDismissed,
} from '@/lib/notifications/enable-banner';

type BannerState =
  | 'checking'
  | 'hidden'
  | 'prompt'
  | 'denied'
  | 'needsInstall';

export function NotificationEnableBanner() {
  const t = useTranslations('Dashboard.notifyBanner');
  const [state, setState] = useState<BannerState>('checking');
  const [busy, setBusy] = useState(false);
  const publicKey = readVapidPublicKey();

  useEffect(() => {
    let cancelled = false;

    const reconcile = async () => {
      if (readNotifyBannerDismissed()) {
        if (!cancelled) setState('hidden');
        return;
      }
      if (
        !window.isSecureContext ||
        !('serviceWorker' in navigator) ||
        !('PushManager' in window) ||
        !('Notification' in window) ||
        !publicKey
      ) {
        if (!cancelled) setState('hidden');
        return;
      }
      if (!canEnableWebPush()) {
        if (!cancelled) setState(isIOS() ? 'needsInstall' : 'hidden');
        return;
      }
      if (Notification.permission === 'denied') {
        if (!cancelled) setState('denied');
        return;
      }
      try {
        const sub = await currentPushSubscription();
        if (cancelled) return;
        setState(
          sub && Notification.permission === 'granted' ? 'hidden' : 'prompt'
        );
      } catch {
        if (!cancelled) setState('prompt');
      }
    };

    void reconcile();
    return () => {
      cancelled = true;
    };
  }, [publicKey]);

  const dismiss = () => {
    writeNotifyBannerDismissed();
    setState('hidden');
  };

  const allow = async () => {
    if (!publicKey || !canEnableWebPush()) return;
    setBusy(true);
    try {
      const result = await enablePushOnThisDevice(publicKey);
      if (result === 'enabled') {
        setState('hidden');
        toast.success(t('enabled'));
        return;
      }
      if (result === 'denied') {
        setState('denied');
        return;
      }
      if (result === 'error') toast.error(t('enableFailed'));
    } finally {
      setBusy(false);
    }
  };

  if (state === 'checking' || state === 'hidden') return null;

  const description =
    state === 'denied'
      ? t('denied')
      : state === 'needsInstall'
        ? t('needsInstall')
        : t('description');

  return (
    <Alert className="border-primary/20 bg-primary/5">
      <Bell />
      <AlertTitle>{t('title')}</AlertTitle>
      <AlertDescription>
        <p>{description}</p>
        {state === 'prompt' && (
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => void allow()}
            >
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
              {t('allow')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={dismiss}
            >
              {t('cancel')}
            </Button>
          </div>
        )}
      </AlertDescription>
      <AlertAction>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={t('cancel')}
          onClick={dismiss}
        >
          <X />
        </Button>
      </AlertAction>
    </Alert>
  );
}
