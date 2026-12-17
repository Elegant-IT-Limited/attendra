// SPDX-License-Identifier: AGPL-3.0-only
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Application-level encryption for PHI columns.
 *
 * One 32-byte master key (ATTENDRA_DATA_KEY, base64) is expanded with HKDF into an
 * encryption key and a separate MAC key, so the lookup hashes cannot be used to
 * attack the ciphertext. Values are AES-256-GCM with a random 96-bit IV, stored as
 * "v1.<iv>.<tag>.<ciphertext>" in base64url. In Elegant Cloud the master key is a
 * KMS data key; self-hosters keep it in their secret store, never in the database.
 *
 * Every value is bound to where it lives (clinic, table, column) as GCM associated
 * data, so a ciphertext copied into another row or another clinic fails to decrypt
 * instead of quietly showing the wrong patient's details.
 */
export interface PhiCipher {
  encrypt(plain: string, context: string): string;
  decrypt(stored: string, context: string): string;
  /** Deterministic keyed hash for equality lookups. Include the clinic id in the input. */
  hash(value: string): string;
}

/** The associated-data string for one column of one clinic's table. */
export const phiContext = (clinicId: string, column: string) => `${clinicId}:${column}`;

/** The key a text's number is stored under in sms_messages.to_hash: the clinic and the number's last 10 digits. */
export const smsNumberHash = (cipher: Pick<PhiCipher, 'hash'>, clinicId: string, number: string) => cipher.hash(`${clinicId}|${number.replace(/\D/g, '').slice(-10)}`);

/**
 * Key rotation (foundation 2026-12-16 §3: only "v1" decrypted, so a new key meant re-encrypting everything at once).
 * `keyring` is "kid:base64key,kid:base64key": the first entry encrypts new values as "v2.<kid>.<iv>.<tag>.<body>", and
 * every entry decrypts its own. "v1" values keep decrypting with the master key, and the lookup hashes keep using it, so
 * rotating never changes a hash. Without a keyring, values are written as "v1", as before.
 */
export function parseKeyring(keyring: string | undefined): { id: string; key: Buffer }[] {
  if (!keyring?.trim()) return [];
  return keyring.split(',').map((entry) => {
    const [id, key] = entry.trim().split(':');
    if (!id || !/^[a-z0-9_-]{1,32}$/i.test(id) || !key) throw new Error('ATTENDRA_DATA_KEYRING must be "kid:base64key,..."');
    const raw = Buffer.from(key, 'base64');
    if (raw.length !== 32) throw new Error(`ATTENDRA_DATA_KEYRING key ${id} must be 32 bytes, base64 encoded`);
    return { id, key: Buffer.from(hkdfSync('sha256', raw, Buffer.alloc(0), `attendra/phi/enc/v2/${id}`, 32)) };
  });
}

export function createPhiCipher(masterKeyBase64: string, keyring?: string): PhiCipher {
  const master = Buffer.from(masterKeyBase64, 'base64');
  if (master.length !== 32) throw new Error('ATTENDRA_DATA_KEY must be 32 bytes, base64 encoded');
  const encKey = Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), 'attendra/phi/enc/v1', 32));
  const macKey = Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), 'attendra/phi/mac/v1', 32));
  const ring = parseKeyring(keyring);
  const byId = new Map(ring.map((k) => [k.id, k.key]));
  const b64 = (b: Buffer) => b.toString('base64url');
  const seal = (key: Buffer, plain: string, context: string) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(context, 'utf8'));
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return `${b64(iv)}.${b64(cipher.getAuthTag())}.${b64(body)}`;
  };
  const open = (key: Buffer, iv: string, tag: string, body: string, context: string) => {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
  };

  return {
    encrypt(plain, context) {
      const current = ring[0];
      return current ? `v2.${current.id}.${seal(current.key, plain, context)}` : `v1.${seal(encKey, plain, context)}`;
    },
    decrypt(stored, context) {
      const parts = stored.split('.');
      if (parts[0] === 'v1' && parts.length === 4) return open(encKey, parts[1]!, parts[2]!, parts[3]!, context);
      if (parts[0] === 'v2' && parts.length === 5) {
        const key = byId.get(parts[1]!);
        if (!key) throw new Error(`no key "${parts[1]}" in ATTENDRA_DATA_KEYRING for this value`);
        return open(key, parts[2]!, parts[3]!, parts[4]!, context);
      }
      throw new Error('unrecognised ciphertext format');
    },
    hash(value) {
      return createHmac('sha256', macKey).update(value).digest('base64url');
    },
  };
}
