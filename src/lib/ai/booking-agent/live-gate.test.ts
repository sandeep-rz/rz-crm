import { afterEach, describe, expect, it } from 'vitest';
import { isBookingAgentLiveTarget } from './live-gate';

const ACCOUNT = '4126c1a2-86ef-45c5-a3f4-4322635e5a46';

afterEach(() => {
  delete process.env.AI_BOOKING_AGENT_LIVE_PHONES;
  delete process.env.AI_BOOKING_AGENT_LIVE_ACCOUNT_IDS;
});

describe('isBookingAgentLiveTarget', () => {
  it('stays off when no phones are listed', () => {
    expect(
      isBookingAgentLiveTarget({
        accountId: ACCOUNT,
        phone: '+917073618167',
      })
    ).toBe(false);
  });

  it('matches the stored E.164 digits and a 10-digit national form', () => {
    process.env.AI_BOOKING_AGENT_LIVE_PHONES = '7073618167';
    expect(
      isBookingAgentLiveTarget({
        accountId: ACCOUNT,
        phone: '+917073618167',
      })
    ).toBe(true);
    expect(
      isBookingAgentLiveTarget({
        accountId: ACCOUNT,
        phone: '917073618167',
      })
    ).toBe(true);
  });

  it('rejects a different guest phone', () => {
    process.env.AI_BOOKING_AGENT_LIVE_PHONES = '917073618167';
    expect(
      isBookingAgentLiveTarget({
        accountId: ACCOUNT,
        phone: '+919716613592',
      })
    ).toBe(false);
  });

  it('honours an optional workspace allowlist', () => {
    process.env.AI_BOOKING_AGENT_LIVE_PHONES = '917073618167';
    process.env.AI_BOOKING_AGENT_LIVE_ACCOUNT_IDS = ACCOUNT;
    expect(
      isBookingAgentLiveTarget({
        accountId: ACCOUNT,
        phone: '+917073618167',
      })
    ).toBe(true);
    expect(
      isBookingAgentLiveTarget({
        accountId: 'a04cafe7-bc3a-4b74-b317-f25c2643e221',
        phone: '917073618167',
      })
    ).toBe(false);
  });
});
