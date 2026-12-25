/**
 * Single source of truth for the Meta Graph API version.
 *
 * Override with the server-side `META_API_VERSION` env var (format
 * `vNN.N`). RZ stays on v26.0 unless an operator sets an override.
 */
export const DEFAULT_META_API_VERSION = 'v26.0';

const VERSION_FORMAT = /^v\d{1,3}\.\d$/;

export function metaApiVersion(
  raw: string | undefined = process.env.META_API_VERSION
): string {
  const value = raw?.trim();
  return value && VERSION_FORMAT.test(value) ? value : DEFAULT_META_API_VERSION;
}

export function metaApiBase(version: string = metaApiVersion()): string {
  return `https://graph.facebook.com/${version}`;
}

export const META_API_VERSION = metaApiVersion();
export const META_API_BASE = metaApiBase();
