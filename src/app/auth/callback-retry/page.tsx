'use client';

import { Suspense, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import {
  loginFailurePath,
  recoveryFailurePath,
  safeNextPath,
} from '@/lib/auth/callback';

function CallbackRetryInner() {
  const t = useTranslations('AuthCallbackRetryPage');
  const searchParams = useSearchParams();

  useEffect(() => {
    const code = searchParams.get('code')?.trim();
    const next = safeNextPath(searchParams.get('next'));
    if (!code) {
      window.location.replace(loginFailurePath('link_invalid'));
      return;
    }

    const supabase = createClient();
    void supabase.auth.exchangeCodeForSession(code).then(({ error }) => {
      if (error) {
        window.location.replace(recoveryFailurePath(next));
        return;
      }
      window.location.replace(next);
    });
  }, [searchParams]);

  return (
    <div className="bg-background flex min-h-screen items-center justify-center px-4">
      <div className="text-muted-foreground flex items-center gap-2 text-sm">
        <Loader2 className="h-4 w-4 animate-spin" />
        {t('finishing')}
      </div>
    </div>
  );
}

export default function AuthCallbackRetryPage() {
  return (
    <Suspense fallback={null}>
      <CallbackRetryInner />
    </Suspense>
  );
}
