import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isContactBlocked } from '@/lib/contacts/block';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('agent');
    const { id: contactId } = await params;
    const body = (await request.json().catch(() => null)) as {
      blocked?: unknown;
    } | null;
    if (typeof body?.blocked !== 'boolean') {
      return NextResponse.json(
        { error: 'blocked must be a boolean' },
        { status: 400 }
      );
    }

    const { data: contact, error: loadError } = await ctx.supabase
      .from('contacts')
      .select('id, blocked_at')
      .eq('id', contactId)
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    if (loadError) {
      console.error('[contacts/block] load error:', loadError);
      return NextResponse.json(
        { error: 'Failed to load contact' },
        { status: 500 }
      );
    }
    if (!contact) {
      return NextResponse.json({ error: 'Contact not found' }, { status: 404 });
    }

    const nextBlocked = body.blocked;
    if (isContactBlocked(contact) === nextBlocked) {
      return NextResponse.json({
        id: contact.id,
        blocked: nextBlocked,
        blocked_at: contact.blocked_at,
      });
    }

    const patch = nextBlocked
      ? { blocked_at: new Date().toISOString(), blocked_by: ctx.userId }
      : { blocked_at: null, blocked_by: null };

    const { data: updated, error: updateError } = await ctx.supabase
      .from('contacts')
      .update(patch)
      .eq('id', contactId)
      .eq('account_id', ctx.accountId)
      .select('id, blocked_at, blocked_by')
      .maybeSingle();
    if (updateError || !updated) {
      console.error('[contacts/block] update error:', updateError);
      return NextResponse.json(
        { error: 'Failed to update contact' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      id: updated.id,
      blocked: isContactBlocked(updated),
      blocked_at: updated.blocked_at,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
