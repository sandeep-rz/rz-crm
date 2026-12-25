import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canEnableWebPush,
  canOfferPwaInstall,
  isAndroid,
  isIOS,
  isStandalone,
} from './platform';

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubWindow(opts: {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  standaloneDisplay?: boolean;
  iosStandalone?: boolean;
  maxWidthMobile?: boolean;
}) {
  vi.stubGlobal('navigator', {
    userAgent: opts.userAgent ?? 'Mozilla/5.0',
    platform: opts.platform ?? 'MacIntel',
    maxTouchPoints: opts.maxTouchPoints ?? 0,
    standalone: opts.iosStandalone ?? false,
  });
  vi.stubGlobal('window', {
    matchMedia: (query: string) => ({
      matches:
        query === '(display-mode: standalone)'
          ? Boolean(opts.standaloneDisplay)
          : query === '(max-width: 1023px)'
            ? Boolean(opts.maxWidthMobile)
            : false,
    }),
  });
}

describe('PWA platform helpers', () => {
  it('detects iPhone Safari', () => {
    stubWindow({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' });
    expect(isIOS()).toBe(true);
    expect(isAndroid()).toBe(false);
  });

  it('treats standalone display mode as installed', () => {
    stubWindow({
      standaloneDisplay: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
    });
    expect(isStandalone()).toBe(true);
    expect(canOfferPwaInstall()).toBe(false);
  });

  it('does not offer the install prompt on a mobile Android browser', () => {
    stubWindow({
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
      maxWidthMobile: true,
    });
    expect(canOfferPwaInstall()).toBe(false);
  });

  it('offers install on a desktop browser', () => {
    stubWindow({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      maxWidthMobile: false,
    });
    expect(canOfferPwaInstall()).toBe(true);
  });

  it('requires an installed iPhone app before web push can be enabled', () => {
    stubWindow({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' });
    expect(canEnableWebPush()).toBe(false);
    stubWindow({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)',
      iosStandalone: true,
    });
    expect(canEnableWebPush()).toBe(true);
  });
});
