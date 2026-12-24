import { isUtf8 } from 'node:buffer';
import { createCipheriv, createDecipheriv, createHash, createSecretKey, randomBytes, type KeyObject } from 'node:crypto';
import { apiError } from './errors.js';

/**
 * Secrets Inlet must present again (Foundations FD-035): a mail provider's credential, a webhook's
 * secret. AES-256-GCM under the operator's INLET_ENCRYPTION_KEY, so that a copy of the database
 * alone does not give them away.
 *
 * A stored secret is `v1.<fingerprint>.<iv>.<ciphertext and tag>`: the version of this format, the
 * first 8 bytes of the key's SHA-256, which says which key opens it, and the rest in base64url.
 * The place it is stored (table, column and row) is authenticated with it, so a ciphertext copied
 * to another row or column does not open there.
 *
 * What never happens here: a key or a secret in an error. Every message names the variable.
 */

const VERSION = 'v1';
const KEY_BYTES = 32;

export type EncryptionKey = { fingerprint: string; key: KeyObject };

/** Newest first: the first encrypts, all decrypt. Empty when the operator set none. */
export type EncryptionKeys = readonly EncryptionKey[];

/**
 * INLET_ENCRYPTION_KEY: one base64 key of 32 random bytes, or two separated by a comma while
 * rotating, the new one first. Unset is allowed (FD-035: the rest of Inlet runs). Throws on
 * anything that would only look like protection.
 */
export function parseEncryptionKeys(raw: string): EncryptionKeys {
  if (raw.trim() === '') return [];
  const parts = raw.split(',').map((part) => part.trim());
  if (parts.length > 2) throw new Error('INLET_ENCRYPTION_KEY holds more than two keys. Give the new one, a comma, and the one it replaces.');
  const keys = parts.map((part, index) => parseKey(part, parts.length === 1 ? 'INLET_ENCRYPTION_KEY' : `INLET_ENCRYPTION_KEY, key ${index + 1},`));
  if (keys.length === 2 && keys[0]!.fingerprint === keys[1]!.fingerprint) throw new Error('INLET_ENCRYPTION_KEY holds the same key twice. Put the new key first, then the one it replaces.');
  return keys;
}

function parseKey(encoded: string, name: string): EncryptionKey {
  const generate = 'Generate one with: openssl rand -base64 32';
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded)) throw new Error(`${name} is not base64. ${generate}`);
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== KEY_BYTES) throw new Error(`${name} is ${bytes.length} bytes long once decoded, and must be ${KEY_BYTES}. ${generate}`);
  // Examples and passphrases: all one character, a counting sequence, or text, accents and the
  // line break `echo` adds included. 32 random bytes are none of these but once in 10^10.
  const step = (bytes[1]! - bytes[0]!) & 0xff;
  const sequence = bytes.every((byte, index) => index === 0 || ((byte - bytes[index - 1]!) & 0xff) === step);
  const readable = isUtf8(bytes) && !/[\x00-\x08\x0e-\x1f\x7f]/.test(bytes.toString('utf8'));
  if (sequence || readable) throw new Error(`${name} is an example or a passphrase and not 32 random bytes. ${generate}`);
  return { fingerprint: createHash('sha256').update(bytes).digest('base64url').slice(0, 11), key: createSecretKey(bytes) };
}

/** Where a secret is stored: authenticated with it. */
export type SecretPlace = { table: string; column: string; id: string };

const authenticated = (place: SecretPlace) => Buffer.from(JSON.stringify([VERSION, place.table, place.column, place.id]), 'utf8');

/** Encrypts under the first key. Without one, `encryption_key_missing`, saying what the operator does. */
export function encryptSecret(keys: EncryptionKeys, secret: string, place: SecretPlace): string {
  const current = keys[0];
  if (!current) {
    throw apiError(
      'encryption_key_missing',
      'This deployment has no key to encrypt this secret with, so it was not stored. Ask the operator to set INLET_ENCRYPTION_KEY and restart Inlet.',
    );
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', current.key, iv);
  cipher.setAAD(authenticated(place));
  const sealed = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return [VERSION, current.fingerprint, iv.toString('base64url'), sealed.toString('base64url')].join('.');
}

/** A stored secret no configured key opens: the operator removed its key, or the value was moved or altered. */
export class SecretUnreadableError extends Error {
  constructor(readonly place: SecretPlace) {
    super(`The secret in ${place.table}.${place.column} of ${place.id} cannot be read with the key in INLET_ENCRYPTION_KEY.`);
    this.name = 'SecretUnreadableError';
  }
}

export function decryptSecret(keys: EncryptionKeys, stored: string, place: SecretPlace): string {
  const [version, fingerprint, iv, sealed] = stored.split('.');
  const key = keys.find((candidate) => candidate.fingerprint === fingerprint)?.key;
  if (version !== VERSION || !key || !iv || !sealed) throw new SecretUnreadableError(place);
  try {
    const bytes = Buffer.from(sealed, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'), { authTagLength: 16 });
    decipher.setAAD(authenticated(place));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString('utf8');
  } catch {
    throw new SecretUnreadableError(place);
  }
}

/** Whether a stored secret is under the key that encrypts today. */
export function isUnderCurrentKey(keys: EncryptionKeys, stored: string): boolean {
  return keys[0] !== undefined && stored.startsWith(`${VERSION}.${keys[0].fingerprint}.`);
}

/** All an answer may carry of a secret (FD-035): enough to tell two apart, nothing of a short one. */
export function secretHint(secret: string): string {
  return secret.length >= 16 ? `…${secret.slice(-4)}` : '…';
}
