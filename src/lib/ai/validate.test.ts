import { beforeEach, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const generate = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('./providers/tools', () => ({ generateWithTools: generate }));

import { AiError, type AiConfig } from './types';
import { canTakeBookings } from './validate';

let connected: { id: string } | null;
const chain = {
  select: () => chain,
  eq: () => chain,
  maybeSingle: async () => ({ data: connected, error: null }),
};
const check = () =>
  canTakeBookings(
    { from: () => chain } as unknown as SupabaseClient,
    'acc-1',
    {} as AiConfig
  );
const reply = (name: string, args: object | null) => ({
  text: '',
  calls: [{ id: '1', name, args }],
  usage: null,
});

beforeEach(() => {
  connected = { id: 'pms-1' };
  generate.mockReset();
});

it('passes a model that looks up rooms', async () => {
  generate.mockResolvedValue(reply('search_stays', { adults: 2 }));
  expect(await check()).toBe(true);
});

it('warns when the model ignores or cannot use the tools', async () => {
  generate.mockResolvedValueOnce({ text: 'Sure!', calls: [], usage: null });
  expect(await check()).toBe(false);
  generate.mockRejectedValueOnce(new AiError('x', { code: 'provider_error' }));
  expect(await check()).toBe(false);
});

it('says nothing without the PMS or when the provider is busy', async () => {
  generate.mockRejectedValueOnce(new AiError('x', { code: 'rate_limited' }));
  expect(await check()).toBeNull();
  connected = null;
  generate.mockClear();
  expect(await check()).toBeNull();
  expect(generate).not.toHaveBeenCalled();
});
