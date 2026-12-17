import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createPhiCipher, parseKeyring } from '../src/crypto';

// FND-1216-8 (foundation 2026-12-16 §3): only "v1" values decrypted, so a new data key meant re-encrypting every
// value at once. With a keyring, new values carry their key id and every listed key still opens its own.
const key = () => randomBytes(32).toString('base64');
const master = key();
const ctx = 'clinic_a:patients.phone';

describe('FND-1216-8: data keys with an id', () => {
  it('FND-1216-8: without a keyring values stay v1; with one, new values are v2.<kid> and old v1 values still open', () => {
    const before = createPhiCipher(master);
    const old = before.encrypt('+13035550147', ctx);
    expect(old.startsWith('v1.')).toBe(true);
    const k1 = key();
    const rotated = createPhiCipher(master, `k2026:${k1}`);
    const fresh = rotated.encrypt('+13035550147', ctx);
    expect(fresh.startsWith('v2.k2026.')).toBe(true);
    expect(rotated.decrypt(old, ctx)).toBe('+13035550147');
    expect(rotated.decrypt(fresh, ctx)).toBe('+13035550147');
    // the lookup hash never changes with rotation
    expect(rotated.hash('x')).toBe(before.hash('x'));
  });

  it('FND-1216-8: a later key writes, an earlier key listed after it still reads, a value from an unlisted key is refused by name', () => {
    const k1 = key(); const k2 = key();
    const first = createPhiCipher(master, `k1:${k1}`).encrypt('Biscuit', ctx);
    const next = createPhiCipher(master, `k2:${k2},k1:${k1}`);
    expect(next.encrypt('Biscuit', ctx).startsWith('v2.k2.')).toBe(true);
    expect(next.decrypt(first, ctx)).toBe('Biscuit');
    expect(() => createPhiCipher(master, `k2:${k2}`).decrypt(first, ctx)).toThrow(/no key "k1"/);
    // still bound to where it lives
    expect(() => next.decrypt(first, 'clinic_b:patients.phone')).toThrow();
  });

  it('FND-1216-8: a malformed keyring is refused at start, not at the first value', () => {
    expect(() => parseKeyring('nokey')).toThrow(/kid:base64key/);
    expect(() => parseKeyring(`k1:${Buffer.alloc(8).toString('base64')}`)).toThrow(/32 bytes/);
    expect(parseKeyring('')).toEqual([]);
  });
});
