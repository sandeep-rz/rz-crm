import type { AccountMembership } from '@/types';
import type { AccountRole } from '@/lib/auth/roles';
import {
  clearQueryCache,
  readQueryCache,
  writeQueryCache,
} from '@/lib/query/client-cache';

export interface CachedProfile {
  id: string;
  full_name: string | null;
  email: string;
  avatar_url: string | null;
  role: string | null;
  beta_features: string[];
  account_id: string | null;
  account_role: AccountRole | null;
}

export interface CachedAccountSummary {
  id: string;
  name: string;
  default_currency: string;
  default_timezone: string;
}

export interface AuthWorkspaceSnapshot {
  userId: string;
  profile: CachedProfile | null;
  account: CachedAccountSummary | null;
  accounts: AccountMembership[];
  statusDetail: string | null;
}

function authCacheKey(userId: string): string {
  return `auth:${userId}`;
}

export function readAuthWorkspaceCache(
  userId: string
): AuthWorkspaceSnapshot | null {
  const snapshot = readQueryCache<AuthWorkspaceSnapshot>(authCacheKey(userId));
  if (!snapshot || snapshot.userId !== userId) return null;
  return snapshot;
}

export function writeAuthWorkspaceCache(snapshot: AuthWorkspaceSnapshot): void {
  writeQueryCache(authCacheKey(snapshot.userId), snapshot);
}

export function clearAuthWorkspaceCache(): void {
  clearQueryCache();
}
