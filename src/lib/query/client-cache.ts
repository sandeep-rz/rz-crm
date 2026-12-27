/** Shared client query cache TTL, matching the PMS 5-minute quiet window. */
export const WORKSPACE_STALE_MS = 5 * 60 * 1000;

const STORAGE_PREFIX = 'wacrm:query:';

interface CacheEntry<T> {
  updatedAt: number;
  data: T;
}

const memory = new Map<string, CacheEntry<unknown>>();

function storageKey(key: string): string {
  return `${STORAGE_PREFIX}${key}`;
}

export function isQueryFresh(
  updatedAt: number,
  staleMs = WORKSPACE_STALE_MS
): boolean {
  return Date.now() - updatedAt < staleMs;
}

export function readQueryCache<T>(
  key: string,
  staleMs = WORKSPACE_STALE_MS
): T | null {
  const memoryEntry = memory.get(key) as CacheEntry<T> | undefined;
  if (memoryEntry && isQueryFresh(memoryEntry.updatedAt, staleMs)) {
    return memoryEntry.data;
  }

  if (typeof sessionStorage === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(storageKey(key));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CacheEntry<T>;
    if (
      !parsed ||
      typeof parsed.updatedAt !== 'number' ||
      !isQueryFresh(parsed.updatedAt, staleMs)
    ) {
      return null;
    }
    memory.set(key, parsed);
    return parsed.data;
  } catch {
    return null;
  }
}

export function writeQueryCache<T>(key: string, data: T): void {
  const entry: CacheEntry<T> = { updatedAt: Date.now(), data };
  memory.set(key, entry);
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.setItem(storageKey(key), JSON.stringify(entry));
  } catch {
    // Private mode / quota failures should not break the dashboard.
  }
}

export function clearQueryCache(key?: string): void {
  if (key) {
    memory.delete(key);
    if (typeof sessionStorage === 'undefined') return;
    try {
      sessionStorage.removeItem(storageKey(key));
    } catch {
      // Ignore storage failures on sign-out.
    }
    return;
  }

  memory.clear();
  if (typeof sessionStorage === 'undefined') return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const itemKey = sessionStorage.key(i);
      if (itemKey?.startsWith(STORAGE_PREFIX)) toRemove.push(itemKey);
    }
    for (const itemKey of toRemove) sessionStorage.removeItem(itemKey);
  } catch {
    // Ignore storage failures on sign-out.
  }
}
