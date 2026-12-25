export const PWA_INSTALL_DISMISS_KEY = 'rz-crm-pwa-install-dismissed';

export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function isIOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

export function isAndroid(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android/i.test(navigator.userAgent);
}

export function isMobileBrowser(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined')
    return false;
  return (
    isIOS() || isAndroid() || window.matchMedia('(max-width: 1023px)').matches
  );
}

/** Desktop browsers that are not already running as an installed PWA. */
export function canOfferPwaInstall(): boolean {
  return !isMobileBrowser() && !isStandalone();
}

/** iPhone/iPad web push only works after Add to Home Screen. */
export function canEnableWebPush(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined')
    return false;
  if (isIOS() && !isStandalone()) return false;
  return true;
}
