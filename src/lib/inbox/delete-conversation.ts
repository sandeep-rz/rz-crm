import type { SupabaseClient } from '@supabase/supabase-js';

import {
  getPublicCrmMediaCdnBase,
  isCrmMediaCdnUrl,
  normalizeCdnBase,
} from '@/lib/storage/crm-media-cdn';
import {
  deleteCrmObjectByKey,
  isCrmS3Configured,
} from '@/lib/storage/crm-s3';

function validateAccountScopedPath(
  path: string,
  accountId: string
): string | null {
  if (
    decodeURIComponent(path)
      .split('/')
      .some((part) => part === '..' || part === '.')
  ) {
    return null;
  }
  if (!/^[a-zA-Z0-9_./-]+$/.test(path)) return null;
  if (
    !path.startsWith(`account-${accountId}/`) ||
    path.split('/').some((part) => part === '..' || part === '.')
  ) {
    return null;
  }
  return path;
}

/** Only local, account-owned chat uploads can be removed. Never touch Meta or external URLs. */
export function ownedChatMediaPath(
  url: string,
  accountId: string,
  supabaseUrl: string,
  cdnBase?: string | null
): string | null {
  try {
    if (
      decodeURIComponent(url)
        .split(/[/?#]/)
        .some((part) => part === '..' || part === '.')
    ) {
      return null;
    }

    const cdn =
      normalizeCdnBase(cdnBase ?? undefined) ?? getPublicCrmMediaCdnBase();
    if (cdn && isCrmMediaCdnUrl(url, cdn)) {
      const path = decodeURIComponent(url.slice(cdn.length + 1).split('?')[0]);
      return validateAccountScopedPath(path, accountId);
    }

    const parsed = new URL(url);
    const base = new URL(supabaseUrl);
    const prefix = '/storage/v1/object/public/chat-media/';
    if (parsed.origin !== base.origin || !parsed.pathname.startsWith(prefix)) {
      return null;
    }
    const path = decodeURIComponent(parsed.pathname.slice(prefix.length));
    return validateAccountScopedPath(path, accountId);
  } catch {
    return null;
  }
}

export async function cleanupConversationMedia(
  db: SupabaseClient,
  accountId: string,
  urls: string[],
  supabaseUrl: string
): Promise<string[]> {
  const failed: string[] = [];
  const cdn = getPublicCrmMediaCdnBase();
  const useS3 = isCrmS3Configured() && Boolean(cdn);

  for (const url of new Set(urls)) {
    const path = ownedChatMediaPath(url, accountId, supabaseUrl, cdn);
    if (!path) continue;
    const { data: referenced, error } = await db.rpc(
      'conversation_media_is_referenced',
      { p_url: url, p_path: path }
    );
    if (error || typeof referenced !== 'boolean') {
      failed.push(url);
      continue;
    }
    if (referenced) continue;

    if (useS3 && isCrmMediaCdnUrl(url, cdn!)) {
      try {
        await deleteCrmObjectByKey({ bucketType: 'crm-chat', key: path });
      } catch {
        failed.push(url);
      }
      continue;
    }

    const { error: removeError } = await db.storage
      .from('chat-media')
      .remove([path]);
    if (removeError) failed.push(url);
  }
  return failed;
}

/** Reuse the existing authenticated WhatsApp worker for bounded Storage retries. */
export async function cleanupDeletedConversationUploads(
  db: SupabaseClient,
  supabaseUrl: string,
  deadline: number
): Promise<void> {
  if (Date.now() >= deadline) return;
  const { data, error } = await db
    .from('conversation_deletions')
    .select('conversation_id,account_id,media_urls')
    .neq('media_urls', '{}')
    .order('deleted_at', { ascending: true })
    .limit(3);
  if (error) throw new Error('conversation_media_cleanup_discovery_failed');
  for (const row of data ?? []) {
    if (Date.now() >= deadline) break;
    const failed = await cleanupConversationMedia(
      db,
      row.account_id,
      row.media_urls.slice(0, 5),
      supabaseUrl
    );
    const pending = [...row.media_urls.slice(5), ...failed];
    const { error: saveError } = await db
      .from('conversation_deletions')
      .update({ media_urls: pending })
      .eq('conversation_id', row.conversation_id)
      .eq('account_id', row.account_id);
    if (saveError) throw new Error('conversation_media_cleanup_save_failed');
  }
}