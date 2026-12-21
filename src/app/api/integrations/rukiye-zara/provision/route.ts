import { supabaseAdmin } from '@/lib/automations/admin-client';
import { NextResponse } from 'next/server';

import {
  authenticateRukiyeZaraProvider,
  ProviderAuthenticationError,
} from '@/lib/integrations/pms/provider-auth';
import { provisionRukiyeZara } from '@/lib/integrations/pms/provisioning';
import {
  ProvisioningError,
  validateProvisionRequest,
} from '@/lib/integrations/pms/types';

export const runtime = 'nodejs';

function errorResponse(error: string, message: string, status: number) {
  return NextResponse.json({ error, message }, { status });
}

export async function POST(request: Request) {
  try {
    await authenticateRukiyeZaraProvider(request);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return errorResponse(
        'invalid_request',
        'Request body must be valid JSON.',
        400
      );
    }

    if (!body || typeof body !== 'object' || Array.isArray(body))
      return errorResponse(
        'invalid_request',
        'Invalid provisioning body.',
        400
      );
    const { credential, ...provisionBody } = body as Record<string, unknown>;
    if (
      !credential ||
      typeof credential !== 'object' ||
      Array.isArray(credential)
    )
      return errorResponse(
        'invalid_request',
        'Managed credential is required.',
        400
      );
    const c = credential as Record<string, unknown>;
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (
      Object.keys(c).some(
        (k) => !['client_id', 'key_id', 'issued_at', 'api_key'].includes(k)
      ) ||
      typeof c.client_id !== 'string' ||
      !uuid.test(c.client_id) ||
      typeof c.key_id !== 'string' ||
      !uuid.test(c.key_id) ||
      typeof c.issued_at !== 'string' ||
      !Number.isFinite(Date.parse(c.issued_at)) ||
      typeof c.api_key !== 'string' ||
      !/^rzi_[0-9a-f]{64}$/.test(c.api_key)
    )
      return errorResponse(
        'invalid_request',
        'Invalid managed credential.',
        400
      );
    const validation = validateProvisionRequest(provisionBody);
    if (!validation.success || !validation.data) {
      return errorResponse(
        'invalid_request',
        validation.message ?? 'Request body is invalid.',
        400
      );
    }

    const result = await provisionRukiyeZara(validation.data);
    const { data, error } = await supabaseAdmin().rpc('store_managed_pms_key', {
      p_property_id: result.crm_property_id,
      p_integration_id: result.integration_id,
      p_account_id: result.workspace_id,
      p_external_account_id: result.external_account_id,
      p_external_property_id: result.external_property_id,
      p_installation_id: validation.data.installation_id,
      p_client_id: c.client_id,
      p_key_id: c.key_id,
      p_issued_at: c.issued_at,
      p_api_key: c.api_key,
    });
    if (error || data !== true)
      return errorResponse(
        'provisioning_failed',
        'Managed credential could not be stored.',
        500
      );
    return NextResponse.json(result, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    if (error instanceof ProviderAuthenticationError) {
      return errorResponse(error.code, error.message, error.status);
    }

    if (error instanceof ProvisioningError) {
      const status = error.code === 'provisioning_failed' ? 500 : 409;
      if (status === 500) {
        console.error(
          '[POST /api/integrations/rukiye-zara/provision] provisioning failed',
          error
        );
      }
      return errorResponse(error.code, error.message, status);
    }

    // Deliberately do not log the request, headers, raw exception, or Supabase
    // payload. Provider secrets and internal database details must stay private.
    console.error(
      '[POST /api/integrations/rukiye-zara/provision] unexpected failure'
    );
    return errorResponse(
      'provisioning_failed',
      'The CRM workspace could not be provisioned.',
      500
    );
  }
}
