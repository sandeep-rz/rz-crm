import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { sendWebPushToEndpoint } from '@/lib/push/send';

export async function POST(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const body = (await request.json().catch(() => null)) as {
      endpoint?: unknown;
    } | null;
    if (typeof body?.endpoint !== 'string' || body.endpoint.length > 2048) {
      return NextResponse.json({ error: 'Invalid endpoint' }, { status: 400 });
    }
    const sent = await sendWebPushToEndpoint(ctx.userId, body.endpoint, {
      title: 'RZ-CRM',
      body: 'Notifications are working. New customer messages will show up like this.',
      tag: 'rz-crm-push-test',
    });
    if (!sent) {
      return NextResponse.json(
        { error: 'This device is not enabled for notifications' },
        { status: 404 }
      );
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
