import { createClient } from '@/lib/supabase/client';

import { getPublicCrmMediaCdnBase } from './crm-media-cdn';
import {
  legacyBucketToCrmType,
  type LegacyMediaBucket,
} from './crm-media-types';

/**
 * Shared media-upload helper for account-scoped chat/flow media:
 *
 *   account-<account_id>/<timestamp>-<basename>.<ext>
 *
 * When `NEXT_PUBLIC_CRM_MEDIA_CDN_URL` is set, uploads use S3 presigned
 * PUT via `/api/media/presigned-urls` (same flow as rz-api). Otherwise
 * objects go to Supabase Storage (`chat-media` / `flow-media`).
 */

/** 16 MB — matches the `file_size_limit` on both buckets (migrations 016/020/023). */
export const MEDIA_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Per-kind upload ceilings that mirror Meta's WhatsApp Cloud API caps so
 * a file that the bucket would accept (≤16 MB) but Meta would reject is
 * caught client-side BEFORE upload — otherwise it lands in storage as an
 * orphan and the send fails with a confusing 400. Images are Meta's
 * tightest cap at 5 MB; documents are held at the 16 MB bucket limit
 * (Meta allows 100 MB, but the bucket — and shared-hosting upload UX —
 * caps lower).
 */
export const MEDIA_MAX_BYTES_BY_KIND = {
  image: 5 * 1024 * 1024,
  video: 16 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  document: 16 * 1024 * 1024,
} as const;

export function isClientCrmS3MediaEnabled(): boolean {
  return Boolean(getPublicCrmMediaCdnBase());
}

function assertLegacyBucket(bucket: string): LegacyMediaBucket {
  if (bucket === 'chat-media' || bucket === 'flow-media') return bucket;
  throw new Error(`Unsupported media bucket: ${bucket}`);
}

/**
 * Build the account-scoped object path for an upload. Pure + exported so
 * it can be unit-tested without a Supabase client.
 */
export function buildMediaPath(
  accountId: string,
  fileName: string,
  now: number | null = Date.now(),
  subfolder?: string
): string {
  const hasExt = /\.[^.]+$/.test(fileName);
  const ext = hasExt ? fileName.split('.').pop()!.toLowerCase() : 'bin';
  const safeBase =
    fileName
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 40) || 'file';
  const dir = subfolder
    ? `account-${accountId}/${subfolder}`
    : `account-${accountId}`;
  const stamp = now === null ? '' : `${now}-`;
  return `${dir}/${stamp}${safeBase}.${ext}`;
}

export interface UploadAccountMediaResult {
  /** Public URL Meta can fetch at send time. */
  publicUrl: string;
  /** Storage object path (account-scoped S3 key or Supabase path). */
  path: string;
}

async function uploadAccountMediaViaS3(
  bucket: LegacyMediaBucket,
  file: File
): Promise<UploadAccountMediaResult> {
  const bucketType = legacyBucketToCrmType(bucket);
  const res = await fetch('/api/media/presigned-urls', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bucketType,
      fileType: file.type,
      fileName: file.name,
    }),
  });
  const payload = (await res.json()) as {
    signedUrl?: string;
    fileUrl?: string;
    path?: string;
    error?: string;
  };
  if (!res.ok || !payload.signedUrl || !payload.fileUrl || !payload.path) {
    throw new Error(payload.error || 'Could not start media upload.');
  }

  const uploadRes = await fetch(payload.signedUrl, {
    method: 'PUT',
    headers: { 'Content-Type': file.type },
    body: file,
  });
  if (!uploadRes.ok) {
    throw new Error('Upload to storage failed.');
  }

  return { publicUrl: payload.fileUrl, path: payload.path };
}

async function uploadAccountMediaViaSupabase(
  bucket: LegacyMediaBucket,
  file: File
): Promise<UploadAccountMediaResult> {
  const supabase = createClient();

  const {
    data: { user },
    error: userErr,
  } = await supabase.auth.getUser();
  if (userErr || !user) {
    throw new Error('Not signed in.');
  }

  const { data: profile, error: profileErr } = await supabase
    .from('profiles')
    .select('account_id')
    .eq('user_id', user.id)
    .maybeSingle();
  if (profileErr || !profile?.account_id) {
    throw new Error('Could not resolve your account.');
  }

  const path = buildMediaPath(profile.account_id as string, file.name);
  const { error: upErr } = await supabase.storage
    .from(bucket)
    .upload(path, file, {
      cacheControl: '3600',
      upsert: false,
      contentType: file.type,
    });
  if (upErr) throw new Error(upErr.message);

  const {
    data: { publicUrl },
  } = supabase.storage.from(bucket).getPublicUrl(path);

  return { publicUrl, path };
}

/**
 * Upload a file to chat/flow media storage and return its public URL.
 */
export async function uploadAccountMedia(
  bucket: string,
  file: File
): Promise<UploadAccountMediaResult> {
  const legacyBucket = assertLegacyBucket(bucket);
  if (isClientCrmS3MediaEnabled()) {
    return uploadAccountMediaViaS3(legacyBucket, file);
  }
  return uploadAccountMediaViaSupabase(legacyBucket, file);
}

/**
 * Delete a previously-uploaded object (staged draft GC).
 */
export async function deleteAccountMedia(
  bucket: string,
  path: string,
  publicUrl?: string
): Promise<void> {
  const legacyBucket = assertLegacyBucket(bucket);
  if (isClientCrmS3MediaEnabled()) {
    const cdn = getPublicCrmMediaCdnBase();
    const fileUrl =
      publicUrl?.trim() ||
      (cdn ? `${cdn}/${path.replace(/^\//, '')}` : '');
    if (!fileUrl) {
      throw new Error('Could not resolve media URL for delete.');
    }
    const res = await fetch('/api/media', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageUrl: fileUrl,
        bucketType: legacyBucketToCrmType(legacyBucket),
      }),
    });
    const payload = (await res.json()) as { error?: string };
    if (!res.ok) throw new Error(payload.error || 'Delete failed.');
    return;
  }

  const supabase = createClient();
  const { error } = await supabase.storage.from(legacyBucket).remove([path]);
  if (error) throw new Error(error.message);
}