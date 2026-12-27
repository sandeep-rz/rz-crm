import { describe, expect, it } from 'vitest';
import { fetchInboxConversationPages } from './conversation-pages';
import type { RawConversation } from './conversations';

function row(id: string): RawConversation {
  return {
    id,
    user_id: 'u1',
    contact_id: 'c1',
    status: 'open',
    unread_count: 0,
    created_at: '',
    updated_at: '',
  };
}

describe('fetchInboxConversationPages', () => {
  it('paints the first page before loading the rest and stops on a short page', async () => {
    const source = Array.from({ length: 45 }, (_, i) => row(`c${i}`));
    const calls: [number, number][] = [];
    const paints: Array<{ count: number; done: boolean }> = [];

    const rows = await fetchInboxConversationPages(
      async (from, to) => {
        calls.push([from, to]);
        return { data: source.slice(from, to + 1), error: null };
      },
      (pageRows, done) => {
        paints.push({ count: pageRows.length, done });
      },
      { firstPageSize: 40, pageSize: 1000 }
    );

    expect(rows).toHaveLength(45);
    expect(calls).toEqual([
      [0, 39],
      [40, 1039],
    ]);
    expect(paints).toEqual([
      { count: 40, done: false },
      { count: 45, done: true },
    ]);
  });

  it('does not request a second page when the first page is short', async () => {
    const calls: number[] = [];
    const rows = await fetchInboxConversationPages(
      async (from, to) => {
        calls.push(from);
        return {
          data: [row('only')].slice(from, to + 1),
          error: null,
        };
      },
      () => {},
      { firstPageSize: 40, pageSize: 1000 }
    );
    expect(rows).toHaveLength(1);
    expect(calls).toEqual([0]);
  });
});
