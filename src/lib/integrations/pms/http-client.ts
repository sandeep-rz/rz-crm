import { PmsProviderError } from './provider';
import type { ManagedCredentialScope } from './managed-credential';

// Correlation identifiers are safe to retain; never retain response body or credentials.
function providerRequestId(response: Response): string | undefined {
  const id = response.headers.get('x-request-id');
  return id &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    ? id
    : undefined;
}

function rateLimitDiagnostics(response: Response): {
  retryAfterSeconds?: number;
} {
  if (response.status !== 429) return {};
  const value = response.headers.get('retry-after');
  if (!value || !/^\d{1,2}$/.test(value)) return {};
  const seconds = Number(value);
  return seconds >= 1 && seconds <= 60 ? { retryAfterSeconds: seconds } : {};
}

export interface PmsHttpClientOptions {
  baseUrl?: string;
  loadKey?: (scope: ManagedCredentialScope) => Promise<string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class PmsHttpClient {
  private readonly baseUrl: string;
  private readonly loadKey: (scope: ManagedCredentialScope) => Promise<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: PmsHttpClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.RZ_PMS_API_BASE_URL ?? '')
      .trim()
      .replace(/\/$/, '');
    this.loadKey =
      options.loadKey ??
      (async (scope) =>
        (await import('./managed-credential')).loadManagedPmsKey(scope));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    if (!this.baseUrl) {
      throw new PmsProviderError(
        'configuration',
        'RZ PMS API URL is not configured.'
      );
    }
    try {
      const url = new URL(this.baseUrl);
      if (url.protocol !== 'https:' || url.username || url.password)
        throw new Error('protocol');
    } catch {
      throw new PmsProviderError(
        'configuration',
        'RZ_PMS_API_BASE_URL is invalid.'
      );
    }
  }

  async get<T>(
    path: string,
    params: Record<string, string | number | undefined> | undefined,
    scope: ManagedCredentialScope
  ): Promise<T> {
    const url = new URL(
      `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`
    );
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value !== undefined && value !== '')
        url.searchParams.set(key, String(value));
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new PmsProviderError('timeout', 'RZ PMS API request timed out.')
        );
      }, this.timeoutMs);
    });
    const request = async () => {
      const key = await this.loadKey(scope);
      if (!/^rzi_[0-9a-f]{64}$/.test(key))
        throw new PmsProviderError(
          'authentication',
          'Invalid managed PMS key.'
        );
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${key}`,
          },
          signal: controller.signal,
          cache: 'no-store',
          redirect: 'error',
        });
      } catch {
        if (controller.signal.aborted)
          throw new PmsProviderError(
            'timeout',
            'RZ PMS API request timed out.'
          );
        throw new PmsProviderError(
          'upstream_temporary',
          'RZ PMS API request failed.'
        );
      }
      try {
        this.checkStatus(response);
      } catch (error) {
        if (error instanceof PmsProviderError)
          throw new PmsProviderError(error.code, error.message, undefined, {
            httpStatus: response.status,
            requestId: providerRequestId(response),
            ...rateLimitDiagnostics(response),
          });
        throw error;
      }
      try {
        return (await response.json()) as T;
      } catch {
        throw new PmsProviderError(
          'invalid_response',
          'RZ PMS API returned invalid JSON.'
        );
      }
    };
    try {
      return await Promise.race([deadline, request()]);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private checkStatus(response: Response): void {
    if (response.status === 401)
      throw new PmsProviderError(
        'authentication',
        'RZ PMS API authentication failed.'
      );
    if (response.status === 403)
      throw new PmsProviderError(
        'access_denied',
        'RZ PMS API access was denied.'
      );
    if (response.status === 404)
      throw new PmsProviderError('not_found', 'RZ PMS resource was not found.');
    if (response.status === 429)
      throw new PmsProviderError(
        'rate_limited',
        'RZ PMS API rate limit reached.'
      );
    if (response.status >= 500)
      throw new PmsProviderError(
        'upstream_temporary',
        'RZ PMS API is temporarily unavailable.'
      );
    if (!response.ok)
      throw new PmsProviderError(
        'access_denied',
        'RZ PMS API rejected the request.'
      );
  }

  /** Preserve only recognized non-sensitive codes, never upstream messages/bodies. */
  private async postStatus(response: Response): Promise<void> {
    if (response.ok) return;
    let failure: PmsProviderError;
    try {
      if (response.status === 400 || response.status === 413)
        throw new PmsProviderError(
          'invalid_request',
          'RZ PMS API rejected the request format or size.'
        );
      this.checkStatus(response);
      return;
    } catch (error) {
      failure = error as PmsProviderError;
    }
    const data = await response.json().catch(() => null);
    const knownCodes = [
      'invalid_request',
      'invalid_api_key',
      'access_denied',
      'integration_authorization_unavailable',
      'integration_unavailable',
      'integration_rate_limit_unavailable',
      'rate_limit_exceeded',
      'reservation_not_found',
      'guest_not_found',
      'INVALID_SOURCE_TYPE',
      'SOURCE_RECORD_ID_REQUIRED',
      'unsupported_contract_version',
      'invalid_service_credential',
      'missing_scope',
      'property_not_connected',
      'RZ_BOOKING_NOT_FOUND',
      'PMS_BOOKING_NOT_FOUND',
      'body_too_large',
      'internal_error',
      // Booking agent: reasons a stay cannot be searched or quoted.
      'check_in_in_past',
      'invalid_dates',
      'stay_too_long',
      'property_not_found',
      'room_not_found',
      'rate_not_found',
      'too_many_guests',
      'too_many_pets',
      'not_available',
      'rooms_cannot_be_combined',
      'cannot_quote',
      // Booking agent: reasons a payment cannot be opened.
      'price_changed',
      'payment_expired',
      'too_many_attempts',
      'booking_paused',
      'cannot_pay',
      'invalid_guest_name',
      'invalid_guest_phone',
      'invalid_guest_email',
    ];
    const providerCode =
      typeof data?.error?.code === 'string' &&
      knownCodes.includes(data.error.code)
        ? data.error.code
        : undefined;
    throw new PmsProviderError(failure.code, failure.message, undefined, {
      httpStatus: response.status,
      requestId: providerRequestId(response),
      ...rateLimitDiagnostics(response),
      ...(providerCode ? { providerCode } : {}),
    });
  }

  /** Runtime POST deadline covers response headers AND body consumption, without retries. */
  async post<T>(
    path: string,
    body: unknown,
    scope: ManagedCredentialScope
  ): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new PmsProviderError('timeout', 'RZ PMS API request timed out.')
        );
      }, this.timeoutMs);
    });
    const request = async () => {
      const key = await this.loadKey(scope);
      if (!/^rzi_[0-9a-f]{64}$/.test(key))
        throw new PmsProviderError(
          'authentication',
          'Invalid managed PMS key.'
        );
      let response: Response;
      try {
        response = await this.fetchImpl(
          `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`,
          {
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/json',
              authorization: `Bearer ${key}`,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
            cache: 'no-store',
            redirect: 'error',
          }
        );
      } catch {
        if (controller.signal.aborted)
          throw new PmsProviderError(
            'timeout',
            'RZ PMS API request timed out.'
          );
        throw new PmsProviderError(
          'upstream_temporary',
          'RZ PMS API request failed.'
        );
      }
      await this.postStatus(response);
      try {
        return (await response.json()) as T;
      } catch {
        throw new PmsProviderError(
          'invalid_response',
          'RZ PMS API returned invalid JSON.'
        );
      }
    };
    try {
      return await Promise.race([deadline, request()]);
    } finally {
      clearTimeout(timer);
      // Release unread error bodies too; deadlines already abort in flight.
      controller.abort();
    }
  }
}
