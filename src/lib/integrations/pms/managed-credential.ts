import 'server-only';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { PmsProviderError, type PmsIntegrationContext } from './provider';

export type ManagedCredentialScope = {
  integration: PmsIntegrationContext;
  externalPropertyId: string;
};
export async function loadManagedPmsKey(
  scope: ManagedCredentialScope
): Promise<string> {
  const { integration, externalPropertyId } = scope;
  const { data, error } = await supabaseAdmin().rpc('read_managed_pms_key', {
    p_account_id: integration.accountId,
    p_integration_id: integration.integrationId,
    p_external_account_id: integration.externalAccountId,
    p_external_property_id: externalPropertyId,
  });
  if (error)
    throw new PmsProviderError(
      'upstream_temporary',
      'Managed PMS credential lookup is unavailable.'
    );
  if (typeof data !== 'string' || !/^rzi_[0-9a-f]{64}$/.test(data))
    throw new PmsProviderError(
      'authentication',
      'Managed PMS credential is not provisioned.'
    );
  return data;
}
