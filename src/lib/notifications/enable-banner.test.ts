import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  NOTIFY_BANNER_DISMISS_KEY,
  readNotifyBannerDismissed,
  writeNotifyBannerDismissed,
} from './enable-banner';

describe('notify banner dismiss helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stay dismissed-safe during SSR', () => {
    expect(typeof window).toBe('undefined');
    expect(readNotifyBannerDismissed()).toBe(false);
    expect(() => writeNotifyBannerDismissed()).not.toThrow();
  });

  it('round-trip the dismiss flag through localStorage', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
      },
    });

    expect(readNotifyBannerDismissed()).toBe(false);
    writeNotifyBannerDismissed();
    expect(store.get(NOTIFY_BANNER_DISMISS_KEY)).toBe('1');
    expect(readNotifyBannerDismissed()).toBe(true);
  });
});
