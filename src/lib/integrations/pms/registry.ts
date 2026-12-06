import { PmsProviderError, type PmsProvider } from './provider';
import { RUKIYE_ZARA_PROVIDER } from './types';
import { RukiyeZaraPmsProvider } from './providers/rukiye-zara';
import { PmsHttpClient, type PmsHttpClientOptions } from './http-client';

export function createPmsProvider(
  provider: string,
  options?: PmsHttpClientOptions
): PmsProvider {
  if (provider === RUKIYE_ZARA_PROVIDER)
    return options
      ? new RukiyeZaraPmsProvider(new PmsHttpClient(options))
      : new RukiyeZaraPmsProvider();
  throw new PmsProviderError(
    'configuration',
    `Unsupported PMS provider: ${provider}`
  );
}
