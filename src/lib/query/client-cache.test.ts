import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_STALE_MS,
  clearQueryCache,
  readQueryCache,
  writeQueryCache,
} from './client-cache';

afterEach(() => {
  clearQueryCache();
  vi.useRealTimers();
});

describe('client query cache', () => {
  it('returns a fresh value and drops it after the stale window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T00:00:00.000Z'));
    writeQueryCache('auth:user-1', { accountId: 'a1' });
    expect(readQueryCache<{ accountId: string }>('auth:user-1')).toEqual({
      accountId: 'a1',
    });

    vi.setSystemTime(Date.now() + WORKSPACE_STALE_MS + 1);
    expect(readQueryCache('auth:user-1')).toBeNull();
  });

  it('clears one key or the whole workspace cache', () => {
    writeQueryCache('auth:user-1', { ok: true });
    writeQueryCache('members:a1', [{ id: 'm1' }]);
    clearQueryCache('auth:user-1');
    expect(readQueryCache('auth:user-1')).toBeNull();
    expect(readQueryCache('members:a1')).toEqual([{ id: 'm1' }]);
    clearQueryCache();
    expect(readQueryCache('members:a1')).toBeNull();
  });
});
