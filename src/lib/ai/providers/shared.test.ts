import { describe, expect, it } from 'vitest';
import { providerHttpError } from './shared';

describe('providerHttpError', () => {
  it.each([
    [401, { type: 'authentication_error' }, 'invalid_key'],
    [429, { code: 'rate_limit_exceeded' }, 'rate_limited'],
    [429, { code: 'insufficient_quota' }, 'no_credit'],
    [402, { type: 'billing_error' }, 'no_credit'],
    [
      429,
      {
        type: 'rate_limit_error',
        details: { error_code: 'enforced_spend_limit_reached' },
      },
      'no_credit',
    ],
    [
      400,
      {
        type: 'invalid_request_error',
        message: 'Your credit balance is too low to access the API.',
      },
      'no_credit',
    ],
    [404, { code: 'model_not_found' }, 'model_not_found'],
    [404, { type: 'not_found_error' }, 'model_not_found'],
    [404, {}, 'provider_error'],
    [500, { type: 'api_error' }, 'provider_error'],
  ])('reads %i %j as %s', async (status, error, code) => {
    const response = new Response(JSON.stringify({ error }), { status });
    expect((await providerHttpError('OpenAI', response)).code).toBe(code);
  });

  it('survives a body that is not JSON', async () => {
    const response = new Response('<html>', { status: 502 });
    expect((await providerHttpError('OpenAI', response)).code).toBe(
      'provider_error'
    );
  });
});
