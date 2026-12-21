import { describe, expect, it, vi } from 'vitest';
import { PmsHttpClient } from './http-client';

const integration = {
  integrationId: 'i',
  accountId: 'a',
  provider: 'rukiye_zara',
  externalAccountId: 'host',
};
const scope = (externalPropertyId: string) => ({
  integration,
  externalPropertyId,
});

describe('managed PMS credentials', () => {
  it('loads a different key per property on every request', async () => {
    const requests: RequestInit[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      requests.push(init!);
      return Response.json({ ok: true });
    };
    const loadKey = vi.fn(
      async ({ externalPropertyId }) => 'rzi_' + externalPropertyId.repeat(64)
    );
    const client = new PmsHttpClient({
      baseUrl: 'https://pms.example.test',
      loadKey,
      fetchImpl,
    });
    await client.get('/property/a', undefined, scope('a'));
    await client.post('/property/b', {}, scope('b'));
    expect(
      requests.map((r) => new Headers(r.headers).get('authorization'))
    ).toEqual(['Bearer rzi_' + 'a'.repeat(64), 'Bearer rzi_' + 'b'.repeat(64)]);
    expect(
      requests.every(
        (r) =>
          r.redirect === 'error' && !new Headers(r.headers).has('x-rz-key-id')
      )
    ).toBe(true);
    expect(loadKey.mock.calls.map(([s]) => s.externalPropertyId)).toEqual([
      'a',
      'b',
    ]);
  });
  it('fails closed when the key is missing or invalid', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new PmsHttpClient({
      baseUrl: 'https://pms.example.test',
      loadKey: async () => '',
      fetchImpl,
    });
    await expect(
      client.get('/property/a', undefined, scope('a'))
    ).rejects.toMatchObject({ code: 'authentication' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('integration response contract', () => {
  it('preserves safe request correlation and recognized error codes on POST', async () => {
    const requestId = '11111111-2222-4333-8444-555555555555';
    const client = new PmsHttpClient({
      baseUrl: 'https://pms.example.test',
      loadKey: async () => 'rzi_' + 'a'.repeat(64),
      fetchImpl: async () =>
        Response.json(
          {
            error: {
              code: 'access_denied',
              message: 'Do not propagate this raw body',
            },
            meta: { api_version: 'v1', request_id: requestId },
          },
          { status: 403, headers: { 'X-Request-Id': requestId } }
        ),
    });
    await expect(
      client.post('/property/a', {}, scope('a'))
    ).rejects.toMatchObject({
      code: 'access_denied',
      diagnostics: {
        httpStatus: 403,
        providerCode: 'access_denied',
        requestId,
      },
    });
    await expect(
      client.get('/property/a', undefined, scope('a'))
    ).rejects.toMatchObject({
      code: 'access_denied',
      diagnostics: { httpStatus: 403, requestId },
    });
  });
});

describe('integration rate limiting', () => {
  it('treats GET and POST 429 as transient and preserves safe retry metadata', async () => {
    const client = new PmsHttpClient({
      baseUrl: 'https://pms.example.test',
      loadKey: async () => 'rzi_' + 'a'.repeat(64),
      fetchImpl: async () =>
        Response.json(
          {
            error: {
              code: 'rate_limit_exceeded',
              message: 'Too many requests.',
            },
          },
          { status: 429, headers: { 'Retry-After': '17' } }
        ),
    });
    await expect(
      client.get('/property/a', undefined, scope('a'))
    ).rejects.toMatchObject({
      code: 'rate_limited',
      diagnostics: { httpStatus: 429, retryAfterSeconds: 17 },
    });
    await expect(
      client.post('/property/a', {}, scope('a'))
    ).rejects.toMatchObject({
      code: 'rate_limited',
      diagnostics: {
        httpStatus: 429,
        providerCode: 'rate_limit_exceeded',
        retryAfterSeconds: 17,
      },
    });
  });
});
