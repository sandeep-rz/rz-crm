import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

import { POST } from './route';

function contactDb(row: { id: string; blocked_at: string | null } | null) {
  const updates: Record<string, unknown>[] = [];
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: () => builder,
    update: (patch: Record<string, unknown>) => {
      updates.push(patch);
      return builder;
    },
    maybeSingle: async () => ({
      data: row
        ? {
            ...row,
            blocked_at:
              updates.length > 0
                ? ((updates[updates.length - 1].blocked_at as string | null) ??
                  null)
                : row.blocked_at,
          }
        : null,
      error: null,
    }),
  };
  return {
    updates,
    supabase: {
      from: () => builder,
    },
  };
}

describe('POST /api/contacts/[id]/block', () => {
  beforeEach(() => {
    mocks.requireRole.mockReset();
  });

  it('blocks a contact in the current workspace', async () => {
    const db = contactDb({ id: 'c1', blocked_at: null });
    mocks.requireRole.mockResolvedValue({
      supabase: db.supabase,
      accountId: 'acct-1',
      userId: 'user-1',
    });

    const res = await POST(
      new Request('https://app.test/api/contacts/c1/block', {
        method: 'POST',
        body: JSON.stringify({ blocked: true }),
      }),
      { params: Promise.resolve({ id: 'c1' }) }
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.blocked).toBe(true);
    expect(db.updates[0]).toMatchObject({ blocked_by: 'user-1' });
  });

  it('rejects a missing contact', async () => {
    const db = contactDb(null);
    mocks.requireRole.mockResolvedValue({
      supabase: db.supabase,
      accountId: 'acct-1',
      userId: 'user-1',
    });

    const res = await POST(
      new Request('https://app.test/api/contacts/missing/block', {
        method: 'POST',
        body: JSON.stringify({ blocked: true }),
      }),
      { params: Promise.resolve({ id: 'missing' }) }
    );
    expect(res.status).toBe(404);
  });
});
