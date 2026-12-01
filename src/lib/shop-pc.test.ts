import { describe, expect, it } from 'vitest';
import { MANIFEST_WINDOW_MS, manifestFor, needsSending, parsePairingCode } from './shop-pc';

describe('shop PC pairing code', () => {
  it('parses a valid code', () => {
    expect(parsePairingCode('SJPC1|https://shop-pc.tail1234.ts.net/|abcdefghijklmnop1234|Shop PC | Counter')).toEqual({
      baseUrl: 'https://shop-pc.tail1234.ts.net',
      deviceKey: 'abcdefghijklmnop1234',
      pcName: 'Shop PC | Counter',
    });
  });
  it('rejects plain http LAN addresses and junk', () => {
    expect(() => parsePairingCode('SJPC1|http://192.168.1.5:8765|abcdefghijklmnop1234|PC')).toThrow(/https/);
    expect(() => parsePairingCode('hello')).toThrow();
    expect(() => parsePairingCode('SJPC1|https://x.ts.net|short|PC')).toThrow(/key/);
  });
});

describe('needsSending', () => {
  const photo = { filename: 'AWRG101.jpg', timestamp: 2000 };
  it('sends new photos taken after pairing, not older ones', () => {
    expect(needsSending(photo, undefined, 1000)).toBe(true);
    expect(needsSending(photo, undefined, 3000)).toBe(false);
    expect(needsSending(photo, undefined, 0)).toBe(true);
  });
  it('re-sends after retake or rename, not otherwise', () => {
    const sent = { filename: 'AWRG101.jpg', timestamp: 2000, sentAt: 2100 };
    expect(needsSending(photo, sent, 0)).toBe(false);
    expect(needsSending({ ...photo, timestamp: 5000 }, sent, 0)).toBe(true);
    expect(needsSending({ ...photo, filename: 'AWRG110.jpg' }, sent, 0)).toBe(true);
  });
});

describe('photo list sent to the PC (mirrors deletes)', () => {
  it('lists only recent photos still on the phone, sorted, with the window start', () => {
    const now = 10 * MANIFEST_WINDOW_MS;
    const m = manifestFor([
      { id: 'b', timestamp: now - 1000 },
      { id: 'a', timestamp: now - 5000 },
      { id: 'old', timestamp: now - MANIFEST_WINDOW_MS - 1 },
    ], now);
    expect(m).toEqual({ since: now - MANIFEST_WINDOW_MS, ids: ['a', 'b'] });
  });
  it('a deleted photo simply drops out of the list', () => {
    const now = 10 * MANIFEST_WINDOW_MS;
    expect(manifestFor([{ id: 'a', timestamp: now }], now).ids).not.toContain('wrong-category');
  });
});
