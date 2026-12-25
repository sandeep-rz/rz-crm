import { beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  full: false,
  denied: false,
  limited: false,
  mode: 'coexistence',
  method: 'embedded_signup' as string | undefined,
  phone: '456',
  waba: '123',
  write: vi.fn(),
  verify: vi.fn(),
  register: vi.fn(),
  subscribe: vi.fn(),
}));
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { whatsappAdmin: { limit: 30, windowMs: 60000 } },
  checkRateLimit: () => ({ success: !h.limited }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));
vi.mock('@/lib/auth/account', async (original) => {
  const actual = await original<typeof import('@/lib/auth/account')>();
  return {
    ...actual,
    requireRole: async () => {
      if (h.denied) throw new actual.ForbiddenError();
      const { createClient } = await import('@/lib/supabase/server');
      return {
        supabase: await createClient(),
        accountId: 'account',
        userId: 'user',
        role: 'owner',
      };
    },
  };
});
vi.mock('@/lib/whatsapp/encryption', () => ({ encrypt: () => 'encrypted' }));
vi.mock('@/lib/whatsapp/meta-api', () => ({
  verifyPhoneNumber: h.verify,
  listWabaPhoneNumbers: async () => [{ id: h.phone }],
  registerPhoneNumber: h.register,
  subscribeWabaToApp: h.subscribe,
  unsubscribeWabaFromApp: vi.fn(),
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    rpc: async () => ({ error: h.full ? { code: '23514' } : null }),
    from: () => {
      const b = {
        select: () => b,
        eq: () => b,
        neq: () => b,
        insert: h.write,
        update: h.write,
        single: async () => ({ data: { id: 'connection' }, error: null }),
        maybeSingle: async () => ({ data: null, error: null }),
      };
      (b as { head?: boolean }).head = false;
      return b;
    },
  }),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: 'user' } }, error: null }),
    },
    from: (table: string) => {
      const b = {
        select: () => b,
        eq: () => b,
        update: h.write,
        insert: h.write,
        maybeSingle: async () => ({
          data:
            table === 'profiles'
              ? { account_id: 'account' }
              : {
                  id: 'connection',
                  phone_number_id: '456',
                  waba_id: '123',
                  registered_at: 'past',
                  verify_token: null,
                  onboarding_metadata: {
                    onboarding_mode: h.mode,
                    ...(h.method ? { method: h.method } : {}),
                  },
                },
          error: null,
        }),
        single: async () => ({ data: { id: 'connection' }, error: null }),
      };
      if (table === 'whatsapp_config') {
        (b as { select: () => typeof b }).select = () => ({
          ...b,
          eq: () => ({
            ...b,
            maybeSingle: b.maybeSingle,
            head: true,
            count: 0,
          }),
        });
      }
      return b;
    },
  }),
}));
import { POST } from './route';
const request = () =>
  new Request('http://localhost/api/whatsapp/config', {
    method: 'POST',
    body: JSON.stringify({
      id: 'connection',
      phone_number_id: h.phone,
      waba_id: h.waba,
      access_token: 'token',
      pin: '123456',
    }),
  });
beforeEach(() => {
  vi.clearAllMocks();
  h.full = false;
  h.denied = false;
  h.limited = false;
  h.mode = 'coexistence';
  h.method = 'embedded_signup';
  h.phone = '456';
  h.waba = '123';
  h.verify.mockResolvedValue({ display_phone_number: '15551234567' });
  h.write.mockImplementation(() => {
    const b = {
      eq: () => b,
      then: (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ error: null }).then(resolve),
    };
    return b;
  });
});
it('rejects manual credential updates on Embedded Signup connections before Meta or persistence', async () => {
  for (const [mode, phone, waba] of [
    ['coexistence', '456', '123'],
    ['coexistence', '789', '123'],
    ['coexistence', '456', '999'],
    ['cloud_api', '456', '123'],
  ] as const) {
    h.mode = mode;
    h.method = 'embedded_signup';
    h.phone = phone;
    h.waba = waba;
    const response = await POST(request());
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error:
        'This WhatsApp connection was created with Embedded Signup. Reconnect it with Facebook instead of saving API credentials.',
    });
  }
  expect(h.verify).not.toHaveBeenCalled();
  expect(h.register).not.toHaveBeenCalled();
  expect(h.subscribe).not.toHaveBeenCalled();
  expect(h.write).not.toHaveBeenCalled();
});
it('preserves standard Cloud API manual replacement and PIN registration', async () => {
  h.mode = 'cloud_api';
  h.method = undefined;
  h.phone = '789';
  expect((await POST(request())).status).toBe(200);
  expect(h.register).toHaveBeenCalledOnce();
  expect(h.write).toHaveBeenCalledOnce();
});

it('rejects manual addition when the workspace slot is occupied before registration or persistence', async () => {
  h.full = true;
  h.phone = '999';
  expect((await POST(request())).status).toBe(409);
  expect(h.register).not.toHaveBeenCalled();
  expect(h.subscribe).not.toHaveBeenCalled();
  expect(h.write).not.toHaveBeenCalled();
});

it('refuses a non-admin before making Meta calls or writing connection state', async () => {
  h.denied = true;
  expect((await POST(request())).status).toBe(403);
  expect(h.register).not.toHaveBeenCalled();
  expect(h.subscribe).not.toHaveBeenCalled();
  expect(h.write).not.toHaveBeenCalled();
});

it('rate-limits setup before Meta calls and local writes', async () => {
  h.limited = true;
  expect((await POST(request())).status).toBe(429);
  expect(h.register).not.toHaveBeenCalled();
  expect(h.subscribe).not.toHaveBeenCalled();
  expect(h.write).not.toHaveBeenCalled();
});
