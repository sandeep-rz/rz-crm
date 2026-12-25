import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { schedulePmsAutomationsAfterGuestResolved } from '@/lib/integrations/pms/guest-link-scheduler';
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
    }

    if (!contactId) {
      return NextResponse.json(
        { error: 'Choose an existing contact or create a new one.' },
        { status: 400 }
      );
    }

    const { data, error } = await supabase.rpc(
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
    const message =
      error instanceof Error ? error.message : 'Guest link failed.';
    const status = message.includes('role') ? 403 : 401;
    return NextResponse.json({ error: message }, { status });
  }
}