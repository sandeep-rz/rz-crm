import { describe, expect, it } from 'vitest';
import {
  parseRecoveryHash,
  passwordRecoveryRedirect,
  recoveryRequestError,
} from './recovery';

describe('passwordRecoveryRedirect', () => {
  it('lands on the reset form for this origin', () => {
    expect(passwordRecoveryRedirect('https://crm.rukiyezara.com')).toBe(
      'https://crm.rukiyezara.com/reset-password'
    );
    expect(passwordRecoveryRedirect('https://crm.rukiyezara.com/')).toBe(
      'https://crm.rukiyezara.com/reset-password'
    );
  });
});

describe('parseRecoveryHash', () => {
  it('reads recovery tokens from the URL hash', () => {
    expect(
      parseRecoveryHash('#access_token=tok&refresh_token=ref&type=recovery')
    ).toEqual({ access_token: 'tok', refresh_token: 'ref' });
  });

  it('ignores hashes that are not a password recovery', () => {
    expect(parseRecoveryHash('')).toBeNull();
    expect(
      parseRecoveryHash('#access_token=tok&refresh_token=ref&type=signup')
    ).toBeNull();
    expect(parseRecoveryHash('#type=recovery')).toBeNull();
  });
});

describe('recoveryRequestError', () => {
  it('reads the current Auth error message', () => {
    expect(
      recoveryRequestError({
        code: 'over_email_send_rate_limit',
        message: 'email rate limit exceeded',
      })
    ).toBe('email rate limit exceeded');
  });

  it('falls back when the body has no usable message', () => {
    expect(recoveryRequestError(null)).toBe('Could not send the reset email.');
    expect(recoveryRequestError({})).toBe('Could not send the reset email.');
  });
});
