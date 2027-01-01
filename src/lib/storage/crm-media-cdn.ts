/**
 * Public CDN base for CRM media URLs (CloudFront). Safe for client bundles
 * when using `NEXT_PUBLIC_CRM_MEDIA_CDN_URL`.
 */

export function normalizeCdnBase(url: string | undefined): string | null {
  const trimmed = url?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/\/$/, '');
}

/** Browser-visible CDN origin for S3-backed chat/flow media. */
export function getPublicCrmMediaCdnBase(): string | null {
  return normalizeCdnBase(process.env.NEXT_PUBLIC_CRM_MEDIA_CDN_URL);
}

export function isCrmMediaCdnUrl(url: string, cdnBase: string): boolean {
  const base = normalizeCdnBase(cdnBase);
  if (!base) return false;
  return url.startsWith(`${base}/`);
}
