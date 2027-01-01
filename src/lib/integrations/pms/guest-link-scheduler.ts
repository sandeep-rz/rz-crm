import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/automations/admin-client';
import {
  PmsAutomationScheduleError,
  schedulePmsAutomationsAfterSync,
} from '@/lib/automations/pms-scheduler';

export class PmsGuestLinkScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PmsGuestLinkScheduleError';
  }
}

async function latestConfirmationWebhookEvent(
  input: {
    accountId: string;
    integrationId: string;
    propertyId: string;
    externalReservationId: string;
    sourceType: string | null | undefined;
  },
  db: SupabaseClient
): Promise<string | null> {
  let resourceId = input.externalReservationId;
  if (
    input.sourceType === 'reservations' &&
    !resourceId.startsWith('rz-parent:')
  ) {
    resourceId = `rz-parent:${resourceId}`;
  }
  const { data, error } = await db
    .from('pms_webhook_events')
    .select('id')
    .eq('account_id', input.accountId)
    .eq('pms_integration_id', input.integrationId)
    .eq('pms_property_id', input.propertyId)
    .eq('external_resource_id', resourceId)
    .eq('event_type', 'reservation.confirmed')
    .order('occurred_at', { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();
  if (error)
    throw new PmsGuestLinkScheduleError('Confirmation event lookup failed.');
  return (data?.id as string | undefined) ?? null;
}

/** Schedule guest-facing automations after identity link / bootstrap. */
export async function schedulePmsAutomationsAfterGuestResolved(
  input: {
    accountId: string;
    reservationIds: string[];
  },
  db: SupabaseClient = supabaseAdmin()
): Promise<void> {
  const unique = [...new Set(input.reservationIds)];
  for (const reservationId of unique) {
    const { data: row, error } = await db
      .from('pms_reservations')
      .select(
        'id, account_id, external_reservation_id, metadata, pms_integration_id, pms_property_id'
      )
      .eq('id', reservationId)
      .eq('account_id', input.accountId)
      .maybeSingle();
    if (error || !row) continue;
    const metadata = row.metadata as Record<string, unknown> | null;
    if (metadata?.guest_resolution !== 'resolved') continue;

    const sourceType =
      typeof metadata?.source_type === 'string' ? metadata.source_type : null;
    const canonicalParent =
      sourceType === 'pms_reservations' || sourceType === 'reservations';

    try {
      const webhookEventId = await latestConfirmationWebhookEvent(
        {
          accountId: input.accountId,
          integrationId: row.pms_integration_id as string,
          propertyId: row.pms_property_id as string,
          externalReservationId: row.external_reservation_id as string,
          sourceType,
        },
        db
      );

      if (webhookEventId) {
        await schedulePmsAutomationsAfterSync({
          accountId: input.accountId,
          reservationId,
          webhookEventId,
          eventType: 'reservation.confirmed',
          canonicalParent,
        });
      } else {
        await schedulePmsAutomationsAfterSync({
          accountId: input.accountId,
          reservationId,
        });
      }
    } catch (error) {
      if (error instanceof PmsAutomationScheduleError) {
        throw new PmsGuestLinkScheduleError(error.message);
      }
      throw error;
    }
  }

  await db.rpc('wake_pms_contact_continuations', {
    p_now: new Date().toISOString(),
  });
}
