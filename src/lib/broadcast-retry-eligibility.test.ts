import { describe, expect, it } from 'vitest';
import {
  BROADCAST_DELIVERY_UNCONFIRMED,
  BROADCAST_MARKETING_COOLDOWN_MS,
  broadcastRetryEligibility,
  confirmedBroadcastRetry,
} from './broadcast-retry-eligibility';

const now = Date.parse('2027-01-03T00:00:00Z');
const failed = {
  status: 'failed',
  whatsapp_message_id: 'wamid-1',
  error_message: '[131049] Marketing limit',
  delivery_failed_at: new Date(
    now - BROADCAST_MARKETING_COOLDOWN_MS
  ).toISOString(),
};

describe('broadcast retry eligibility', () => {
  it('allows existing pre-acceptance failures but never unknown outcomes', () => {
    expect(broadcastRetryEligibility({ status: 'failed' }, now)).toBe(
      'eligible'
    );
    expect(
      broadcastRetryEligibility(
        {
          status: 'failed',
          error_message: BROADCAST_DELIVERY_UNCONFIRMED,
        },
        now
      )
    ).toBe('review');
  });
  it('requires the full marketing cooldown', () => {
    expect(broadcastRetryEligibility(failed, now - 1)).toBe('cooldown');
    expect(broadcastRetryEligibility(failed, now)).toBe('eligible');
    expect(confirmedBroadcastRetry(failed, now)?.messageId).toBe('wamid-1');
  });
  it.each([
    ['131026', 'verify_contact'],
    ['130472', 'meta_restricted'],
    ['131050', 'meta_restricted'],
    ['999999', 'review'],
    ['131016', 'eligible'],
    ['131000', 'eligible'],
  ])('classifies Meta code %s as %s', (code, result) => {
    expect(
      broadcastRetryEligibility(
        {
          ...failed,
          error_message: '[' + code + '] failure',
        },
        now
      )
    ).toBe(result);
  });
  it('fails closed on missing timestamps, previous retries and delivered rows', () => {
    expect(
      broadcastRetryEligibility({ ...failed, delivery_failed_at: null }, now)
    ).toBe('review');
    expect(
      broadcastRetryEligibility(
        { ...failed, retry_previous_message_id: 'old' },
        now
      )
    ).toBe('review');
    expect(
      broadcastRetryEligibility({ ...failed, delivered_at: '2027-01-01' }, now)
    ).toBe('review');
    for (const status of ['pending', 'sent', 'delivered', 'read', 'replied'])
      expect(broadcastRetryEligibility({ ...failed, status }, now)).toBe(
        'not_failed'
      );
  });
});
