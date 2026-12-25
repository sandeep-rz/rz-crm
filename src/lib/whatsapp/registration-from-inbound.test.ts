import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  isCoexistenceConnection,
  markRegisteredFromInbound,
} from './registration-from-inbound';

function fakeDb(result: { error: { message: string } | null } | Error) {
  const calls: { table: string; patch: unknown; filters: unknown[][] }[] = [];
  const db = {
    from(table: string) {
      return {
        update(patch: unknown) {
          const call = { table, patch, filters: [] as unknown[][] };
          calls.push(call);
          const chain = {
            eq: (...args: unknown[]) => (
              call.filters.push(['eq', ...args]),
              chain
            ),
            is: (...args: unknown[]) => (
              call.filters.push(['is', ...args]),
              chain
            ),
            then: (
              resolve: (r: unknown) => unknown,
              reject: (e: unknown) => unknown
            ) => (result instanceof Error ? reject(result) : resolve(result)),
          };
          return chain;
        },
      };
    },
  };
  return { db: db as unknown as SupabaseClient, calls };
}

describe('markRegisteredFromInbound', () => {
  it('sets registered_at only on a Cloud API config that has none', async () => {
    const { db, calls } = fakeDb({ error: null });
    const at = new Date('2026-12-09T10:00:00Z');

    await markRegisteredFromInbound(
      db,
      { id: 'cfg-1', registered_at: null },
      at
    );

    expect(calls).toEqual([
      {
        table: 'whatsapp_config',
        patch: {
          registered_at: '2026-12-09T10:00:00.000Z',
          status: 'connected',
          last_registration_error: null,
        },
        filters: [
          ['eq', 'id', 'cfg-1'],
          ['is', 'registered_at', null],
        ],
      },
    ]);
  });

  it('never registers a Coexistence connection from inbound delivery', async () => {
    const { db, calls } = fakeDb({ error: null });
    await markRegisteredFromInbound(db, {
      id: 'cfg-1',
      registered_at: null,
      onboarding_metadata: { onboarding_mode: 'coexistence' },
    });
    expect(calls).toEqual([]);
    expect(
      isCoexistenceConnection({
        coexistence_state: { status: 'active' },
      })
    ).toBe(true);
  });

  it('never throws, so a failed update cannot drop the inbound message', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      markRegisteredFromInbound(fakeDb({ error: { message: 'denied' } }).db, {
        id: 'cfg-1',
      })
    ).resolves.toBeUndefined();
    await expect(
      markRegisteredFromInbound(fakeDb(new Error('network')).db, {
        id: 'cfg-1',
      })
    ).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });
});
