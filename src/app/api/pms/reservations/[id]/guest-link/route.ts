import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/automations/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { schedulePmsAutomationsAfterGuestResolved } from '@/lib/integrations/pms/guest-link-scheduler';
import { assignPmsReservationGuestTag } from '@/lib/integrations/pms/guest-tag';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';

interface GuestLinkBody {
  contact_id?: string;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  create_contact?: boolean;
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, supabase, userId } = await requireRole('agent');
    const { id: reservationId } = await context.params;
    const body = (await request.json()) as GuestLinkBody;

    let contactId = body.contact_id?.trim() || null;
    const phoneRaw = body.phone?.trim() || '';
    const normalized = phoneRaw ? parseInternationalPhone(phoneRaw) : null;
    const phone = normalized ? `+${normalized}` : phoneRaw || null;

    const { data: reservation, error: reservationError } = await supabase
      .from('pms_reservations')
      .select('id')
      .eq('id', reservationId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (reservationError) {
      return NextResponse.json(
        { error: 'Could not load reservation.' },
        { status: 500 }
      );
    }
    if (!reservation) {
      return NextResponse.json(
        { error: 'Reservation not found' },
        { status: 404 }
      );
    }

    if (!contactId && body.create_contact) {
      const { data: created, error: createError } = await supabase
        .from('contacts')
        .insert({
          account_id: accountId,
          user_id: userId,
          name: body.name?.trim() || null,
          email: body.email?.trim() || null,
          phone: phone ?? '',
        })
        .select('id')
        .single();
      if (createError || !created?.id) {
        return NextResponse.json(
          { error: 'Could not create CRM contact for this guest.' },
          { status: 400 }
        );
      }
      contactId = created.id as string;
      try {
        await assignPmsReservationGuestTag(supabaseAdmin(), {
          accountId,
          contactId,
        });
      } catch {
        return NextResponse.json(
          { error: 'Could not tag the new reservation contact as Guest.' },
          { status: 500 }
        );
      }
    }

    if (!contactId) {
      return NextResponse.json(
        { error: 'Choose an existing contact or create a new one.' },
        { status: 400 }
      );
    }

    const { data: contact, error: contactError } = await supabase
      .from('contacts')
      .select('id')
      .eq('id', contactId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (contactError) {
      return NextResponse.json(
        { error: 'Could not load contact.' },
        { status: 500 }
      );
    }
    if (!contact) {
      return NextResponse.json({ error: 'Contact not found' }, { status: 404 });
    }

    // Reservation rows are SELECT-only for authenticated users. The link RPC
    // locks and updates those rows, so the authorized route uses service role.
    const { data, error } = await supabaseAdmin().rpc(
      'crm_link_pms_reservation_guest_v1',
      {
        p_account_id: accountId,
        p_reservation_id: reservationId,
        p_contact_id: contactId,
        p_name: body.name ?? null,
        p_email: body.email ?? null,
        p_phone: phone,
      }
    );
    if (error) {
      return NextResponse.json(
        { error: error.message || 'Guest link failed.' },
        { status: 400 }
      );
    }

    const result = data as {
      reservation_ids?: string[];
      contact_id?: string;
      outcome?: string;
    } | null;
    const reservationIds = Array.isArray(result?.reservation_ids)
      ? (result.reservation_ids as string[])
      : [reservationId];

    await schedulePmsAutomationsAfterGuestResolved({
      accountId,
      reservationIds,
    });

    return NextResponse.json({
      outcome: result?.outcome ?? 'linked',
      contact_id: result?.contact_id ?? contactId,
      reservation_ids: reservationIds,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
