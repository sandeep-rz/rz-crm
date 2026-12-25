import { describe, expect, it } from 'vitest';
import {
  inboxPathForConversation,
  isSafeWebPushEndpoint,
  parseVapidPublicKey,
  parseWebPushSubscription,
} from './subscription';

const keys = {
  p256dh: 'A'.repeat(87),
  auth: 'B'.repeat(22),
};

describe('web push subscription parsing', () => {
  it('accepts a Chrome FCM endpoint', () => {
    expect(
      isSafeWebPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')
    ).toBe(true);
    expect(
      parseWebPushSubscription({
        endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
        keys,
      })
    ).toEqual({
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      keys,
    });
  });

  it('rejects http and unknown hosts', () => {
    expect(
      isSafeWebPushEndpoint('http://fcm.googleapis.com/fcm/send/abc')
    ).toBe(false);
    expect(isSafeWebPushEndpoint('https://evil.example/push')).toBe(false);
    expect(
      parseWebPushSubscription({
        endpoint: 'https://evil.example/push',
        keys,
      })
    ).toBeNull();
  });

  it('only deep-links a conversation UUID', () => {
    expect(
      inboxPathForConversation('31588fa1-032b-42e8-87db-1436641d971c')
    ).toBe('/inbox?c=31588fa1-032b-42e8-87db-1436641d971c');
    expect(inboxPathForConversation('https://evil.example')).toBe('/inbox');
  });

  it('rejects a malformed VAPID public key', () => {
    expect(parseVapidPublicKey('not-a-key')).toBeNull();
  });
});
