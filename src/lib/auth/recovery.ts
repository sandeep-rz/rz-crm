/**
 * Cross-device password recovery.
 *
 * The dashboard login client uses PKCE, which stores a one-time code
 * verifier in the browser that requested the email. Opening that link
 * on a phone then fails. Recovery is started without PKCE so Supabase
 * can return the session in the URL hash, which any browser can use.
 */

export interface RecoverySessionTokens {
  access_token: string;
  refresh_token: string;
}

export function passwordRecoveryRedirect(origin: string): string {
  return `${origin.replace(/\/+$/, '')}/reset-password`;
}

export function parseRecoveryHash(hash: string): RecoverySessionTokens | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  if (params.get('type') !== 'recovery') return null;
  const access_token = params.get('access_token')?.trim();
  const refresh_token = params.get('refresh_token')?.trim();
  if (!access_token || !refresh_token) return null;
  return { access_token, refresh_token };
}

export function recoveryRequestError(body: unknown): string {
  if (!body || typeof body !== 'object') {
    return 'Could not send the reset email.';
  }
  const record = body as Record<string, unknown>;
  for (const key of ['message', 'msg', 'error_description', 'error']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return 'Could not send the reset email.';
}

export async function requestPasswordReset(
  email: string,
  origin: string
): Promise<{ error: string | null }> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) {
    return { error: 'Password reset is not configured.' };
  }

  const endpoint = new URL('/auth/v1/recover', supabaseUrl);
  endpoint.searchParams.set('redirect_to', passwordRecoveryRedirect(origin));

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${anonKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email }),
    });
  } catch {
    return { error: 'Could not send the reset email.' };
  }

  if (response.ok) return { error: null };

  const body = await response.json().catch(() => null);
  return { error: recoveryRequestError(body) };
}
