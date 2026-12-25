/** Device-scoped dismiss for the dashboard notification prompt. */
export const NOTIFY_BANNER_DISMISS_KEY = 'rz-crm-notify-banner-dismissed';

export function readNotifyBannerDismissed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(NOTIFY_BANNER_DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeNotifyBannerDismissed(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(NOTIFY_BANNER_DISMISS_KEY, '1');
  } catch {
    // Best-effort; the banner still hides for this page visit.
  }
}
