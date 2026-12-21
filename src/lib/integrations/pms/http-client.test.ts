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
