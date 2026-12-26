import type { SupabaseClient } from '@supabase/supabase-js';

export class PmsGuestTagError extends Error {
  constructor(message = 'Could not assign Guest tag to reservation contact.') {
    super(message);
    this.name = 'PmsGuestTagError';
  }
}

/**
 * Ensure the workspace Guest tag exists and attach it to a contact that
 * was just created from a PMS reservation.
 */
export async function assignPmsReservationGuestTag(
  db: SupabaseClient,
  input: { accountId: string; contactId: string }
): Promise<void> {
  const { error } = await db.rpc('crm_assign_pms_guest_tag_v1', {
    p_account_id: input.accountId,
    p_contact_id: input.contactId,
  });
  if (error) throw new PmsGuestTagError();
}
