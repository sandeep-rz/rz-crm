import { describe, expect, it } from 'vitest';
import { isContactBlocked } from './block';

describe('isContactBlocked', () => {
  it('treats a missing or empty blocked_at as unblocked', () => {
    expect(isContactBlocked(null)).toBe(false);
    expect(isContactBlocked(undefined)).toBe(false);
    expect(isContactBlocked({})).toBe(false);
    expect(isContactBlocked({ blocked_at: null })).toBe(false);
  });

  it('treats a timestamp as blocked', () => {
    expect(isContactBlocked({ blocked_at: '2026-12-25T00:00:00.000Z' })).toBe(
      true
    );
  });
});
