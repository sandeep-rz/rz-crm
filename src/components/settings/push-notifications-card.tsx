'use client';

import { useCallback, useEffect, useState } from 'react';
import { Bell, BellRing, CircleAlert, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { canEnableWebPush, isIOS } from '@/lib/pwa/platform';
import {
  currentPushSubscription,
  enablePushOnThisDevice,
  readVapidPublicKey,
} from '@/lib/push/device';

type PushState =
  | 'checking'
  | 'unavailable'
  | 'needsInstall'
  | 'unconfigured'
  | 'off'
  | 'denied'
  | 'enabled'
  | 'error';

export function PushNotificationsCard({ className }: { className?: string }) {
  const t = useTranslations('Settings.pushNotifications');
  const [state, setState] = useState<PushState>('checking');
  const [busy, setBusy] = useState(false);
  const publicKey = readVapidPublicKey();

  const reconcile = useCallback(async () => {
    if (typeof window === 'undefined') return;
    if (
      !window.isSecureContext ||
      !('serviceWorker' in navigator) ||
      !('PushManager' in window) ||
      !('Notification' in window)
    ) {
      setState('unavailable');
      return;
    }
    if (!canEnableWebPush()) {
      setState(isIOS() ? 'needsInstall' : 'unavailable');
      return;
    }
    if (!publicKey) {
      setState('unconfigured');
      return;
    }
    if (Notification.permission === 'denied') {
      setState('denied');
      return;
    }
    try {
      const sub = await currentPushSubscription();
      if (sub && Notification.permission === 'granted') {
        const res = await fetch('/api/push/subscription', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(sub.toJSON()),
        });
        setState(res.ok ? 'enabled' : 'error');
        return;
      }
      setState('off');
    } catch {
      setState('error');
    }
  }, [publicKey]);

  useEffect(() => {
    void reconcile();
  }, [reconcile]);

  const enable = async () => {
    if (!publicKey || !canEnableWebPush()) return;
    setBusy(true);
    try {
      const result = await enablePushOnThisDevice(publicKey);
      if (result === 'enabled') {
        setState('enabled');
        return;
      }
      if (result === 'denied' || result === 'default') {
        setState(result === 'denied' ? 'denied' : 'off');
        return;
      }
      toast.error(t('enableFailed'));
      setState('error');
    } catch (err) {
      console.error('[push] enable failed:', err);
      toast.error(t('enableFailed'));
      setState('error');
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    try {
      const sub = await currentPushSubscription();
      if (sub) {
        await fetch('/api/push/subscription', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        });
        await sub.unsubscribe();
      }
      setState(publicKey ? 'off' : 'unconfigured');
    } catch {
      toast.error(t('disableFailed'));
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    setBusy(true);
    try {
      const sub = await currentPushSubscription();
      if (!sub) {
        setState('off');
        return;
      }
      const res = await fetch('/api/push/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: sub.endpoint }),
      });
      if (!res.ok) throw new Error('test failed');
      toast.success(t('testQueued'));
    } catch {
      toast.error(t('testFailed'));
    } finally {
      setBusy(false);
    }
  };

  const statusKey =
    state === 'enabled'
      ? 'statusEnabled'
      : state === 'denied'
        ? 'statusDenied'
        : state === 'needsInstall'
          ? 'statusNeedsInstall'
          : state === 'unconfigured'
            ? 'statusUnconfigured'
            : state === 'unavailable'
              ? 'unsupported'
              : state === 'error'
                ? 'statusError'
                : 'statusOff';

  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle className="text-foreground flex items-center gap-2">
          <Bell className="text-muted-foreground size-4" />
          {t('title')}
        </CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {state === 'checking' ? (
          <p className="text-muted-foreground flex items-center gap-2 text-sm">
            <Loader2 className="size-4 animate-spin" />
            {t('checking')}
          </p>
        ) : (
          <>
            <p className="text-muted-foreground text-sm">{t(statusKey)}</p>
            {state === 'denied' && (
              <p className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
                <span>{t('deniedHint')}</span>
              </p>
            )}
            {(state === 'off' || state === 'error') && (
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() => void enable()}
              >
                {busy ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <BellRing className="size-4" />
                )}
                {t('enable')}
              </Button>
            )}
            {state === 'enabled' && (
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void sendTest()}
                >
                  {t('sendTest')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void disable()}
                >
                  {t('disable')}
                </Button>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
