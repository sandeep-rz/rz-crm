import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { parseWebPushSubscription } from '@/lib/push/subscription';

const MAX_DEVICES = 10;

export async function POST(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const parsed = parseWebPushSubscription(
      await request.json().catch(() => null)
    );
    if (!parsed) {
      return NextResponse.json(
        { error: 'Invalid push subscription' },
        { status: 400 }
      );
    }

    // Endpoint uniqueness is global. RLS hides another user's row, so
    // the ownership check uses the service role after the session check.
    const { data: existing, error: existingError } = await supabaseAdmin()
      .from('web_push_subscriptions')
      .select('id, user_id')
      .eq('endpoint', parsed.endpoint)
      .maybeSingle();
    if (existingError) {
      console.error('[push/subscription] lookup failed:', existingError);
      return NextResponse.json(
        { error: 'Failed to save subscription' },
        { status: 500 }
      );
    }
    if (existing && existing.user_id !== ctx.userId) {
      return NextResponse.json(
        { error: 'This device is registered to another account' },
        { status: 409 }
      );
    }

    if (!existing) {
      const { count, error: countError } = await ctx.supabase
        .from('web_push_subscriptions')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', ctx.userId)
        .eq('active', true);
      if (countError) {
        console.error('[push/subscription] count failed:', countError);
        return NextResponse.json(
          { error: 'Failed to save subscription' },
          { status: 500 }
        );
      }
      if ((count ?? 0) >= MAX_DEVICES) {
        return NextResponse.json(
          { error: 'Too many notification devices' },
          { status: 429 }
        );
      }
    }

    const row = {
      account_id: ctx.accountId,
      user_id: ctx.userId,
      endpoint: parsed.endpoint,
      p256dh: parsed.keys.p256dh,
      auth: parsed.keys.auth,
      device_name: request.headers.get('user-agent')?.slice(0, 160) ?? null,
      active: true,
      updated_at: new Date().toISOString(),
    };

    const query = existing
      ? ctx.supabase
          .from('web_push_subscriptions')
          .update(row)
          .eq('id', existing.id)
          .eq('user_id', ctx.userId)
      : ctx.supabase.from('web_push_subscriptions').insert(row);

    const { error } = await query;
    if (error) {
      console.error('[push/subscription] write failed:', error);
      return NextResponse.json(
        { error: 'Failed to save subscription' },
        { status: 500 }
      );
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const body = (await request.json().catch(() => null)) as {
      endpoint?: unknown;
    } | null;
    if (typeof body?.endpoint !== 'string' || body.endpoint.length > 2048) {
      return NextResponse.json({ error: 'Invalid endpoint' }, { status: 400 });
    }
    const { error } = await ctx.supabase
      .from('web_push_subscriptions')
      .update({ active: false, updated_at: new Date().toISOString() })
      .eq('user_id', ctx.userId)
      .eq('endpoint', body.endpoint);
    if (error) {
      console.error('[push/subscription] disable failed:', error);
      return NextResponse.json(
        { error: 'Failed to disable subscription' },
        { status: 500 }
      );
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
