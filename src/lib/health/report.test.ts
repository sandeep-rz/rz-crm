import { describe, expect, it } from 'vitest';
import { buildHealthReport, cacheProbe } from './report';

describe('buildHealthReport', () => {
  it('reports ok when the database probe succeeds', () => {
    expect(buildHealthReport('0.8.0', 'ok')).toEqual({
      status: 'ok',
      version: '0.8.0',
      checks: { database: 'ok' },
    });
  });

  it('reports degraded without leaking error detail', () => {
    expect(buildHealthReport('0.8.0', 'unreachable')).toEqual({
      status: 'degraded',
      version: '0.8.0',
      checks: { database: 'unreachable' },
    });
  });
});

describe('cacheProbe', () => {
  it('reuses a fresh probe result', async () => {
    let calls = 0;
    const probe = cacheProbe(async () => {
      calls += 1;
      return 'ok';
    }, 5_000);
    expect(await probe()).toBe('ok');
    expect(await probe()).toBe('ok');
    expect(calls).toBe(1);
  });
});
