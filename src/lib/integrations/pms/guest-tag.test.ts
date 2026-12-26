import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  assignPmsReservationGuestTag,
  PmsGuestTagError,
} from './guest-tag';

describe('assignPmsReservationGuestTag', () => {
  it('calls the Guest tag assignment RPC', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 'tag-1', error: null });
    await assignPmsReservationGuestTag(
      { rpc } as unknown as SupabaseClient,
      { accountId: 'acct-1', contactId: 'contact-1' }
    );
    expect(rpc).toHaveBeenCalledWith('crm_assign_pms_guest_tag_v1', {
      p_account_id: 'acct-1',
      p_contact_id: 'contact-1',
    });
  });

  it('throws when assignment fails', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { message: 'failed' },
    });
    await expect(
      assignPmsReservationGuestTag({ rpc } as unknown as SupabaseClient, {
        accountId: 'acct-1',
        contactId: 'contact-1',
      })
    ).rejects.toBeInstanceOf(PmsGuestTagError);
  });
});
