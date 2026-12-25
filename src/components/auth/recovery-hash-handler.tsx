'use client';

import { useEffect } from 'react';
import { createClient } from '@/lib/supabase/client';
import { parseRecoveryHash } from '@/lib/auth/recovery';

/**
 * Completes a password-reset email that landed with session tokens in
 * the URL hash. Hashes never reach the server, so this runs in the
 * browser on whatever path Supabase redirected to.
 */
export function RecoveryHashHandler() {
  useEffect(() => {
    // /reset-password consumes the hash itself so the form can wait
    // for the session instead of racing this handler.
    if (window.location.pathname === '/reset-password') return;

    const tokens = parseRecoveryHash(window.location.hash);
    if (!tokens) return;

    const supabase = createClient();
    void supabase.auth.setSession(tokens).then(({ error }) => {
      if (error) return;
      window.history.replaceState(
        null,
        '',
        window.location.pathname + window.location.search
      );
      window.location.replace('/reset-password');
    });
  }, []);

  return null;
}
