/** Logical CRM media buckets (maps to `APP_AWS_S3_BUCKET_*` env vars). */
export type CrmMediaBucketType = 'crm-chat' | 'crm-flow';

/** Supabase bucket ids still used when S3 is not configured. */
export type LegacyMediaBucket = 'chat-media' | 'flow-media';

export const CRM_CHAT_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'video/mp4',
  'video/3gpp',
  'application/pdf',
  'application/vnd.ms-powerpoint',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'audio/ogg',
  'audio/mpeg',
  'audio/aac',
  'audio/mp4',
  'audio/amr',
] as const;

export const CRM_FLOW_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'video/mp4',
  'video/3gpp',
  'application/pdf',
  'application/vnd.ms-powerpoint',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
] as const;

export function legacyBucketToCrmType(
  bucket: LegacyMediaBucket
): CrmMediaBucketType {
  return bucket === 'chat-media' ? 'crm-chat' : 'crm-flow';
}

export function crmTypeToLegacyBucket(
  bucketType: CrmMediaBucketType
): LegacyMediaBucket {
  return bucketType === 'crm-chat' ? 'chat-media' : 'flow-media';
}

/** CloudFront path prefix that routes `/flow/*` to the flow S3 bucket. */
export const CRM_FLOW_CDN_PREFIX = 'flow';

/**
 * S3/CloudFront object key for a bucket. Chat keys stay `account-…`;
 * flow keys are `flow/account-…` so one distribution can send `/flow/*`
 * to `rz-crm-flow-media`. Supabase paths must NOT use this prefix.
 */
export function withCrmCdnObjectKey(
  bucketType: CrmMediaBucketType,
  accountScopedPath: string
): string {
  const path = accountScopedPath.replace(/^\//, '');
  if (bucketType !== 'crm-flow') return path;
  return path.startsWith(`${CRM_FLOW_CDN_PREFIX}/`)
    ? path
    : `${CRM_FLOW_CDN_PREFIX}/${path}`;
}

/** Strip the flow CDN prefix and return the account-scoped remainder. */
export function accountPathFromCrmObjectKey(
  bucketType: CrmMediaBucketType,
  key: string
): string | null {
  const path = key.replace(/^\//, '');
  if (!path || path.includes('..')) return null;
  if (bucketType === 'crm-flow') {
    const prefix = `${CRM_FLOW_CDN_PREFIX}/`;
    if (!path.startsWith(prefix)) return null;
    const rest = path.slice(prefix.length);
    return rest || null;
  }
  if (path.startsWith(`${CRM_FLOW_CDN_PREFIX}/`)) return null;
  return path;
}

export function allowedMimeTypesForBucket(
  bucketType: CrmMediaBucketType
): readonly string[] {
  return bucketType === 'crm-chat'
    ? CRM_CHAT_MIME_TYPES
    : CRM_FLOW_MIME_TYPES;
}