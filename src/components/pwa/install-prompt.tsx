'use client';

import { useCallback, useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import {
  PWA_INSTALL_DISMISS_KEY,
  canOfferPwaInstall,
} from '@/lib/pwa/platform';

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

export function PwaInstallPrompt() {
  const t = useTranslations('PwaInstall');
  const [visible, setVisible] = useState(false);
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(
    null
  );

  useEffect(() => {
    const refresh = () => {
      let dismissed = false;
      try {
        dismissed = sessionStorage.getItem(PWA_INSTALL_DISMISS_KEY) === '1';
      } catch {
        dismissed = false;
      }
      setVisible(canOfferPwaInstall() && !dismissed);
    };
    refresh();

    const onPrompt = (event: Event) => {
      event.preventDefault();
      setDeferred(event as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setDeferred(null);
      setVisible(false);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    window.addEventListener('resize', refresh);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
      window.removeEventListener('resize', refresh);
    };
  }, []);

  useEffect(() => {
    document.documentElement.style.setProperty(
      '--pwa-install-offset',
      visible ? '7.5rem' : '0px'
    );
    return () => {
      document.documentElement.style.setProperty('--pwa-install-offset', '0px');
    };
  }, [visible]);

  const dismiss = useCallback(() => {
    setVisible(false);
    try {
      sessionStorage.setItem(PWA_INSTALL_DISMISS_KEY, '1');
    } catch {
      // Ignore storage failures; hiding for this view is enough.
    }
  }, []);

  const install = useCallback(async () => {
    if (!deferred) return;
    await deferred.prompt();
    const choice = await deferred.userChoice;
    setDeferred(null);
    if (choice.outcome === 'accepted') setVisible(false);
  }, [deferred]);

  if (!visible) return null;

  return (
    <aside
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-0 z-50 px-3 pt-2 pb-[max(12px,env(safe-area-inset-bottom))]"
    >
      <div className="border-primary/20 bg-primary text-primary-foreground pointer-events-auto mx-auto max-w-lg rounded-xl border shadow-lg">
        <div className="flex items-start gap-3 p-3 pr-2">
          <Download className="mt-0.5 size-5 shrink-0 opacity-90" />
          <div className="min-w-0 flex-1">
            <p className="text-sm leading-snug font-semibold">{t('title')}</p>
            <p className="mt-1 text-xs leading-relaxed opacity-90">
              {deferred ? t('desktopHint') : t('desktopManualHint')}
            </p>
            {deferred ? (
              <Button
                size="sm"
                variant="secondary"
                className="mt-2"
                onClick={() => void install()}
              >
                {t('install')}
              </Button>
            ) : null}
          </div>
          <button
            type="button"
            aria-label={t('dismiss')}
            onClick={dismiss}
            className="text-primary-foreground/80 hover:text-primary-foreground rounded-md p-1"
          >
            <X className="size-4" />
          </button>
        </div>
      </div>
    </aside>
  );
}
