import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/env.js';
import { decryptSecret, encryptSecret, isUnderCurrentKey, parseEncryptionKeys, secretHint, SecretUnreadableError } from '../../src/lib/secrets.js';
import { TEST_ENCRYPTION_KEYS, TEST_ENV } from '../setup/config.js';

/** Foundations FD-035: the operator's key, and the secrets stored under it. */
const [CURRENT, FORMER] = TEST_ENCRYPTION_KEYS;
const PLACE = { table: 'email_connections', column: 'credential_encrypted', id: 'ecn_1' };
const SECRET = 're_live_0123456789abcdef';
const base64 = (bytes: number[]) => Buffer.from(bytes).toString('base64');

describe('INLET_ENCRYPTION_KEY', () => {
  it('may be missing: Inlet starts, and refuses to store a secret with encryption_key_missing', () => {
    const env = loadEnv({ ...TEST_ENV });
    expect(env.encryptionKeys).toEqual([]);
    expect(() => encryptSecret(env.encryptionKeys, SECRET, PLACE)).toThrow(expect.objectContaining({ code: 'encryption_key_missing', status: 409 }) as Error);
  });

  it.each([
    ['too short', Buffer.alloc(16, 7).toString('base64').replace('Bw', 'Zx'), /16 bytes long once decoded, and must be 32/],
    ['a hexadecimal key', 'ab'.repeat(32), /48 bytes long/],
    ['not base64', '<your key here>', /not base64/],
    ['all zeros', base64(Array(32).fill(0)), /an example or a passphrase/],
    ['counting from 0', base64(Array.from({ length: 32 }, (_, i) => i)), /an example or a passphrase/],
    ['a passphrase', Buffer.from('change-me-to-32-random-bytes-now').toString('base64'), /an example or a passphrase/],
    ['a passphrase encoded with its line break', Buffer.from('change-me-to-31-random-bytes-ok\n').toString('base64'), /an example or a passphrase/],
    ['a passphrase with accents', Buffer.from('une-phrase-secr\u00e8te-de-32-octets').subarray(0, 32).toString('base64'), /an example or a passphrase/],
    ['three keys', `${CURRENT},${FORMER},${CURRENT}`, /more than two keys/],
    ['the same key twice', `${CURRENT},${CURRENT}`, /the same key twice/],
    ['an empty second key', `${CURRENT},`, /key 2, is not base64/],
  ])('refuses at start a key that is %s, without repeating it', (_, value, message) => {
    let thrown: Error | undefined;
    try {
      loadEnv({ ...TEST_ENV, INLET_ENCRYPTION_KEY: value });
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown?.message).toMatch(message);
    expect(thrown?.message).toMatch(/^Invalid Inlet configuration/);
    expect(thrown?.message).not.toContain(value.slice(0, 12));
  });

  it('takes base64 in either alphabet, padded or not, and never shows it when the configuration is printed', () => {
    const urlSafe = CURRENT.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    expect(parseEncryptionKeys(urlSafe)[0]!.fingerprint).toBe(parseEncryptionKeys(CURRENT)[0]!.fingerprint);
    const env = loadEnv({ ...TEST_ENV, INLET_ENCRYPTION_KEY: CURRENT });
    const hex = Buffer.from(CURRENT, 'base64').toString('hex');
    for (const printed of [inspect(env, { depth: 10 }), JSON.stringify(env)]) {
      expect(printed).not.toContain(CURRENT);
      expect(printed.replace(/\s/g, '')).not.toContain(hex);
    }
  });
});

describe('a stored secret', () => {
  const keys = parseEncryptionKeys(CURRENT);

  it('opens in its own place, is never the same twice, and holds nothing of the secret', () => {
    const stored = encryptSecret(keys, SECRET, PLACE);
    expect(stored).toMatch(/^v1\.[\w-]{11}\.[\w-]{16}\.[\w-]+$/);
    expect(stored).not.toContain(SECRET);
    expect(encryptSecret(keys, SECRET, PLACE)).not.toBe(stored);
    expect(decryptSecret(keys, stored, PLACE)).toBe(SECRET);
  });

  it('does not open in another row, column or table, nor altered, nor under another key', () => {
    const stored = encryptSecret(keys, SECRET, PLACE);
    for (const place of [{ ...PLACE, id: 'ecn_2' }, { ...PLACE, column: 'signing_secret_encrypted' }, { ...PLACE, table: 'other' }]) {
      expect(() => decryptSecret(keys, stored, place)).toThrow(SecretUnreadableError);
    }
    const parts = stored.split('.');
    const flipped = Buffer.from(parts[3]!, 'base64url');
    flipped[0]! ^= 1;
    for (const altered of [[...parts.slice(0, 3), flipped.toString('base64url')].join('.'), [...parts.slice(0, 3), 'AAAA'].join('.'), 'plain', '']) {
      expect(() => decryptSecret(keys, altered, PLACE)).toThrow(SecretUnreadableError);
    }
    expect(() => decryptSecret(parseEncryptionKeys(FORMER), stored, PLACE)).toThrow(/cannot be read with the key in INLET_ENCRYPTION_KEY/);
  });

  it('opens under either key while rotating, and is written under the first', () => {
    const old = encryptSecret(parseEncryptionKeys(FORMER), SECRET, PLACE);
    const both = parseEncryptionKeys(`${CURRENT}, ${FORMER}`);
    expect(decryptSecret(both, old, PLACE)).toBe(SECRET);
    expect(isUnderCurrentKey(both, old)).toBe(false);
    expect(isUnderCurrentKey(both, encryptSecret(both, SECRET, PLACE))).toBe(true);
  });

  it('is hinted at by its last four characters, and not at all when it is short', () => {
    expect(secretHint(SECRET)).toBe('…cdef');
    expect(secretHint('hunter2')).toBe('…');
  });
});
