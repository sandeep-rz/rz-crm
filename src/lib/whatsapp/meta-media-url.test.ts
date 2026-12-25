import { describe, expect, it } from 'vitest';
import {
  isMetaMediaHost,
  isMetaMediaId,
  parseMetaMediaUrl,
} from './meta-media-url';

describe('isMetaMediaId', () => {
  it('accepts numeric Meta media ids', () => {
    expect(isMetaMediaId('1234567890')).toBe(true);
  });

  it('rejects empty, oversized, and non-numeric ids', () => {
    expect(isMetaMediaId('')).toBe(false);
    expect(isMetaMediaId('abc')).toBe(false);
    expect(isMetaMediaId('12/../etc')).toBe(false);
    expect(isMetaMediaId('1'.repeat(33))).toBe(false);
  });
});

describe('parseMetaMediaUrl', () => {
  it('accepts https Meta media hosts', () => {
    expect(
      parseMetaMediaUrl('https://lookaside.fbsbx.com/whatsapp/abc').hostname
    ).toBe('lookaside.fbsbx.com');
    expect(isMetaMediaHost('mmg.whatsapp.net')).toBe(true);
  });

  it('rejects non-https, credentialed, and non-Meta hosts', () => {
    expect(() => parseMetaMediaUrl('http://lookaside.fbsbx.com/x')).toThrow(
      /plain https/
    );
    expect(() =>
      parseMetaMediaUrl('https://user:pass@lookaside.fbsbx.com/x')
    ).toThrow(/plain https/);
    expect(() => parseMetaMediaUrl('https://evil.example/x')).toThrow(
      /not a Meta media host/
    );
  });
});
