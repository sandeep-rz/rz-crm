import type { RawConversation } from '@/lib/inbox/conversations';

/** First inbox paint only needs the newest screen of threads. */
export const INBOX_FIRST_PAGE_SIZE = 40;
/** Remaining inbox rows still page at the PostgREST cap. */
export const INBOX_PAGE_SIZE = 1000;

export interface ConversationPageResult {
  data: RawConversation[] | null;
  error: { message: string } | null;
}

/**
 * Load inbox conversations in pages. The first short page is enough to
 * paint the list; later pages fill search/filter without blocking it.
 * A page shorter than the requested size is the last page, so we skip
 * the extra empty request `fetchAllPages` makes after a full 1 000-row
 * response.
 */
export async function fetchInboxConversationPages(
  fetchPage: (from: number, to: number) => PromiseLike<ConversationPageResult>,
  onPage: (rows: RawConversation[], done: boolean) => void,
  options?: {
    firstPageSize?: number;
    pageSize?: number;
    isCancelled?: () => boolean;
  }
): Promise<RawConversation[]> {
  const firstPageSize = options?.firstPageSize ?? INBOX_FIRST_PAGE_SIZE;
  const pageSize = options?.pageSize ?? INBOX_PAGE_SIZE;
  const rows: RawConversation[] = [];

  const load = async (size: number) => {
    const from = rows.length;
    const { data, error } = await fetchPage(from, from + size - 1);
    if (error) throw new Error(error.message);
    const page = data ?? [];
    for (const row of page) rows.push(row);
    return page.length;
  };

  const firstCount = await load(firstPageSize);
  if (options?.isCancelled?.()) return rows;
  const firstDone = firstCount < firstPageSize;
  onPage(rows.slice(), firstDone);
  if (firstDone) return rows;

  for (;;) {
    const count = await load(pageSize);
    if (options?.isCancelled?.()) return rows;
    const done = count < pageSize;
    onPage(rows.slice(), done);
    if (done) return rows;
  }
}
