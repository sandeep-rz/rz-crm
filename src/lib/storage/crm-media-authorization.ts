import 'server-only';

import type { AccountContext } from '@/lib/auth/account';

import {
  accountPathFromCrmObjectKey,
  type CrmMediaBucketType,
} from './crm-media-types';
import {
  getCrmCloudfrontBaseUrl,
  parseCrmObjectKeyFromUrl,
} from './crm-s3';

type AuthResult = { ok: true } | { ok: false; status: number; error: string };

function reject(status: number, error: string): AuthResult {
  return { ok: false, status, error };
}

const INBOUND_SEGMENT = 'inbound';

/** First path segment for tenant isolation (matches Supabase RLS shape). */
export function accountMediaPrefix(accountId: string): string {
  return `account-${accountId}`;
}

export function sanitizeClientSubfolder(
  subfolder: string | undefined
): string | undefined {
  const trimmed = subfolder?.trim().replace(/^\/+|\/+$/g, '') ?? '';
  if (!trimmed) return undefined;
  if (trimmed.includes('..') || trimmed === INBOUND_SEGMENT) {
    return undefined;
  }
  return trimmed;
}

function parseKeyOwnership(
  bucketType: CrmMediaBucketType,
  key: string,
  accountId: string
): AuthResult {
  const accountPath = accountPathFromCrmObjectKey(bucketType, key);
  if (!accountPath) {
    return reject(400, 'Invalid object key for this bucket');
  }
  const prefix = `${accountMediaPrefix(accountId)}/`;
  if (!accountPath.startsWith(prefix)) {
    return reject(403, 'Object key is outside your account');
  }
  return { ok: true };
}

export function authorizeCrmMediaUpload(args: {
  accountId: string;
  bucketType: CrmMediaBucketType;
  key: string;
}): AuthResult {
  return parseKeyOwnership(args.bucketType, args.key, args.accountId);
}

export function authorizeCrmMediaDelete(args: {
  ctx: Pick<AccountContext, 'accountId'>;
  bucketType: CrmMediaBucketType;
  imageUrl: string;
}): AuthResult {
  const parsed = parseCrmObjectKeyFromUrl(args.imageUrl);
  if (!parsed) return reject(400, 'Invalid media URL');

  const cdn = getCrmCloudfrontBaseUrl();
  if (cdn && !args.imageUrl.startsWith(`${cdn}/`)) {
    return reject(400, 'Media URL must use the configured CDN origin');
  }

  return parseKeyOwnership(args.bucketType, parsed.key, args.ctx.accountId);
}

/** Server-only inbound mirror under `account-{id}/inbound/...`. */
export function isInboundMirrorKey(args: {
  accountId: string;
  key: string;
}): boolean {
  const prefix = `${accountMediaPrefix(args.accountId)}/${INBOUND_SEGMENT}/`;
  return args.key.startsWith(prefix) && !args.key.includes('..');
}