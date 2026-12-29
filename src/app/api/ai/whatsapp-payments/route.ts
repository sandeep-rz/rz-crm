import { NextResponse } from 'next/server';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { resolveWhatsAppConnection } from '@/lib/whatsapp/connection-resolver';
import { listPaymentConfigurations } from '@/lib/whatsapp/meta-api';

const t = getT('Api');

/** Only Razorpay can be paid inside WhatsApp for now. */
async function loadConfigurations(accountId: string) {
  const { wabaId, accessToken } = await resolveWhatsAppConnection(
    supabaseAdmin(),
    { accountId }
  );
  if (!wabaId) return [];
  return (await listPaymentConfigurations({ wabaId, accessToken })).filter(
    (row) => row.provider === 'razorpay'
  );
}

/** GET /api/ai/whatsapp-payments: what can be chosen, and what is chosen per property. */
export async function GET() {
  try {
    const { accountId } = await getCurrentAccount();
    const [properties, configurations] = await Promise.all([
      supabaseAdmin()
        .from('pms_properties')
        .select('id, name, external_property_id, whatsapp_payment_config')
        .eq('account_id', accountId)
        .eq('status', 'active')
        .order('name'),
      // The saved choices must still show when WhatsApp cannot be reached.
      loadConfigurations(accountId).catch((err) => {
        console.warn('[ai/whatsapp-payments] list failed:', err);
        return null;
      }),
    ]);
    if (properties.error) throw properties.error;
    return NextResponse.json({
      properties: (properties.data ?? []).map((row) => ({
        id: row.id,
        name: row.name || row.external_property_id,
        configuration: row.whatsapp_payment_config ?? null,
      })),
      configurations: configurations?.map(({ name, active }) => ({
        name,
        active,
      })),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/** PATCH /api/ai/whatsapp-payments (admin+): `{ property_id, configuration | null }`. */
export async function PATCH(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(
      `ai-config:${userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => null);
    const configuration = body?.configuration ?? null;
    if (
      typeof body?.property_id !== 'string' ||
      (configuration !== null && typeof configuration !== 'string')
    )
      return NextResponse.json(
        { error: t('ai.whatsappPaymentInvalid') },
        { status: 400 }
      );
    if (configuration !== null) {
      const found = (await loadConfigurations(accountId)).find(
        (row) => row.name === configuration
      );
      if (!found?.active)
        return NextResponse.json(
          { error: t('ai.whatsappPaymentInactive') },
          { status: 400 }
        );
    }
    const { data, error } = await supabaseAdmin()
      .from('pms_properties')
      .update({ whatsapp_payment_config: configuration })
      .eq('id', body.property_id)
      .eq('account_id', accountId)
      .select('id');
    if (error) throw error;
    if (!data?.length)
      return NextResponse.json(
        { error: t('ai.whatsappPaymentInvalid') },
        { status: 404 }
      );
    return NextResponse.json({ success: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
