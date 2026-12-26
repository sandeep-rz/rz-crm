import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rpc: vi.fn(),
  schedule: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: (error: unknown) => {
    const message = error instanceof Error ? error.message : 'auth failed';
    const status = message.includes('role') ? 403 : 401;
    return Response.json({ error: message }, { status });
  },
}));

vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({ rpc: mocks.rpc }),
}));

vi.mock('@/lib/integrations/pms/guest-link-scheduler', () => ({
  schedulePmsAutomationsAfterGuestResolved: mocks.schedule,
}));

import { POST } from './route';

function queryDb(rows: {
  reservation?: { id: string } | null;
  contact?: { id: string } | null;
}) {
  return {
    from: (table: string) => {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        insert: () => builder,
        maybeSingle: async () => ({
          data:
            table === 'pms_reservations'
              ? (rows.reservation ?? null)
              : (rows.contact ?? null),
          error: null,
        }),
        single: async () => ({
          data: rows.contact ?? null,
          error: rows.contact ? null : { message: 'missing' },
        }),
      };
      return builder;
    },
    rpc: vi.fn(),
  };
}

describe('POST /api/pms/reservations/[id]/guest-link', () => {
  beforeEach(() => {
    mocks.requireRole.mockReset();
    mocks.rpc.mockReset();
    mocks.schedule.mockReset();
    mocks.schedule.mockResolvedValue(undefined);
  });

  it('links an existing contact through the service-role RPC', async () => {
    const db = queryDb({
      reservation: { id: 'res-1' },
      contact: { id: 'contact-1' },
    });
    mocks.requireRole.mockResolvedValue({
      supabase: db,
      accountId: 'acct-1',
      userId: 'user-1',
    });
    mocks.rpc.mockResolvedValue({
      data: {
        outcome: 'linked',
        contact_id: 'contact-1',
        reservation_ids: ['res-1', 'res-2'],
      },
      error: null,
    });

    const res = await POST(
      new Request('https://app.test/api/pms/reservations/res-1/guest-link', {
        method: 'POST',
        body: JSON.stringify({ contact_id: 'contact-1' }),
      }),
      { params: Promise.resolve({ id: 'res-1' }) }
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json).toMatchObject({
      outcome: 'linked',
      contact_id: 'contact-1',
      reservation_ids: ['res-1', 'res-2'],
    });
    expect(db.rpc).not.toHaveBeenCalled();
    expect(mocks.rpc).toHaveBeenCalledWith(
      'crm_link_pms_reservation_guest_v1',
      expect.objectContaining({
        p_account_id: 'acct-1',
        p_reservation_id: 'res-1',
        p_contact_id: 'contact-1',
      })
    );
    expect(mocks.schedule).toHaveBeenCalledWith({
      accountId: 'acct-1',
      reservationIds: ['res-1', 'res-2'],
    });
    expect(mocks.rpc).not.toHaveBeenCalledWith(
      'crm_assign_pms_guest_tag_v1',
      expect.anything()
    );
  });

  it('assigns a Guest tag when creating a contact for the reservation', async () => {
    const db = queryDb({
      reservation: { id: 'res-1' },
      contact: { id: 'contact-new' },
    });
    mocks.requireRole.mockResolvedValue({
      supabase: db,
      accountId: 'acct-1',
      userId: 'user-1',
    });
    mocks.rpc
      .mockResolvedValueOnce({ data: 'tag-guest', error: null })
      .mockResolvedValueOnce({
        data: {
          outcome: 'linked',
          contact_id: 'contact-new',
          reservation_ids: ['res-1'],
        },
        error: null,
      });

    const res = await POST(
      new Request('https://app.test/api/pms/reservations/res-1/guest-link', {
        method: 'POST',
        body: JSON.stringify({
          create_contact: true,
          name: 'New Guest',
          phone: '+14155550123',
        }),
      }),
      { params: Promise.resolve({ id: 'res-1' }) }
    );

    expect(res.status).toBe(200);
    expect(mocks.rpc).toHaveBeenNthCalledWith(
      1,
      'crm_assign_pms_guest_tag_v1',
      {
        p_account_id: 'acct-1',
        p_contact_id: 'contact-new',
      }
    );
    expect(mocks.rpc).toHaveBeenNthCalledWith(
      2,
      'crm_link_pms_reservation_guest_v1',
      expect.objectContaining({
        p_contact_id: 'contact-new',
      })
    );
  });

  it('rejects a reservation outside the current workspace', async () => {
    const db = queryDb({ reservation: null, contact: { id: 'contact-1' } });
    mocks.requireRole.mockResolvedValue({
      supabase: db,
      accountId: 'acct-1',
      userId: 'user-1',
    });

    const res = await POST(
      new Request('https://app.test/api/pms/reservations/missing/guest-link', {
        method: 'POST',
        body: JSON.stringify({ contact_id: 'contact-1' }),
      }),
      { params: Promise.resolve({ id: 'missing' }) }
    );

    expect(res.status).toBe(404);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
