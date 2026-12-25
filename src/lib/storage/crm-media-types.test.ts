import { describe, expect, it } from 'vitest';

import {
  accountPathFromCrmObjectKey,
  withCrmCdnObjectKey,
} from './crm-media-types';

const ACCOUNT = '11111111-2222-3333-4444-555555555555';
const CHAT_PATH = `account-${ACCOUNT}/1700000000000-photo.png`;

describe('withCrmCdnObjectKey', () => {
  it('leaves chat keys unchanged', () => {
    expect(withCrmCdnObjectKey('crm-chat', CHAT_PATH)).toBe(CHAT_PATH);
  });

  it('prefixes flow keys with flow/ for CloudFront /flow/*', () => {
    expect(withCrmCdnObjectKey('crm-flow', CHAT_PATH)).toBe(
      `flow/${CHAT_PATH}`
    );
  });
});

describe('accountPathFromCrmObjectKey', () => {
  it('accepts chat keys without a flow prefix', () => {
    expect(accountPathFromCrmObjectKey('crm-chat', CHAT_PATH)).toBe(CHAT_PATH);
  });

  it('rejects chat keys that start with flow/', () => {
    expect(accountPathFromCrmObjectKey('crm-chat', `flow/${CHAT_PATH}`)).toBe(
      null
    );
  });

  it('strips the flow prefix for flow keys', () => {
    expect(accountPathFromCrmObjectKey('crm-flow', `flow/${CHAT_PATH}`)).toBe(
      CHAT_PATH
    );
  });

  it('rejects flow keys missing the flow prefix', () => {
    expect(accountPathFromCrmObjectKey('crm-flow', CHAT_PATH)).toBe(null);
  });
});
