import { createHmac, timingSafeEqual } from 'node:crypto';
import type { EmailDatabaseRow } from '../../db/schema.js';

/**
 * The tokens of public links (EM-042, plan "Public pages"): what a link acts on, signed under the
 * database's secret with its purpose in the signed text, so that a token for one act never performs
 * another. Nothing is stored, so a link works as long as its email database, whatever retention has
 * deleted. A confirmation is the exception: its secret is single-use and stored hashed (EM-035).
 *
 * `<payload>.<signature>` in base64url, where the payload is a JSON array: the database first, which
 * says whose secret to check with.
 */

export type LinkPurpose = 'unsubscribe' | 'preferences' | 'confirm';

export type LinkSubject = {
  /** Null for an address that is no contact. */
  contactId: string | null;
  /** `addressHash` of the address it was sent to (EM-057). */
  addressHash: string;
  /** The list an unsubscribe leaves. */
  listId: string | null;
  sendingId: string | null;
  /** The message that carried it, which may be gone: what an unsubscribe counts against (EM-045). */
  messageId: string | null;
  /** EM-442: the link of a test. Its page is shown and changes nothing. */
  test: boolean;
};

const sign = (database: Pick<EmailDatabaseRow, 'signingSecret'>, purpose: LinkPurpose, payload: string): Buffer =>
  createHmac('sha256', database.signingSecret).update(`link:${purpose}:${payload}`).digest();

export function writeLinkToken(database: Pick<EmailDatabaseRow, 'id' | 'signingSecret'>, purpose: LinkPurpose, subject: LinkSubject): string {
  const payload = Buffer.from(JSON.stringify([database.id, subject.contactId, subject.addressHash, subject.listId, subject.sendingId, subject.messageId, subject.test ? 1 : 0]), 'utf8').toString('base64url');
  return `${payload}.${sign(database, purpose, payload).toString('base64url')}`;
}

type Payload = [string, string | null, string, string | null, string | null, string | null, 0 | 1];

function parse(token: string): { payload: string; signature: string; fields: Payload } | null {
  const [payload, signature, ...rest] = token.split('.');
  if (!payload || !signature || rest.length > 0 || token.length > 2_000) return null;
  try {
    const fields = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(fields) || fields.length !== 7 || typeof fields[0] !== 'string' || typeof fields[2] !== 'string' || !fields.slice(1, 6).every((field) => field === null || typeof field === 'string')) return null;
    return { payload, signature, fields: fields as Payload };
  } catch {
    return null;
  }
}

/** The database a token names, to read its secret with. Nothing of it is believed before `readLinkToken`. */
export const databaseOfLinkToken = (token: string): string | null => parse(token)?.fields[0] ?? null;

/** What a link acts on, or null when it was not signed for this purpose by this database. */
export function readLinkToken(database: Pick<EmailDatabaseRow, 'id' | 'signingSecret'>, purpose: LinkPurpose, token: string): LinkSubject | null {
  const parsed = parse(token);
  if (!parsed || parsed.fields[0] !== database.id) return null;
  const given = Buffer.from(parsed.signature, 'base64url');
  const expected = sign(database, purpose, parsed.payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const [, contactId, addressHash, listId, sendingId, messageId, test] = parsed.fields;
  return { contactId, addressHash, listId, sendingId, messageId, test: test === 1 };
}

const PATHS = { unsubscribe: '/e/u/', preferences: '/e/p/', confirm: '/e/c/' } as const satisfies Record<LinkPurpose, string>;

/**
 * EM-092: words from outside without the links that act for a reader. A filter that refuses a message often
 * quotes the address it dislikes, and the log shows its words to everybody who may read it.
 */
export const withoutLinkTokens = (words: string): string => words.replace(/\/e\/([upc])\/[\w-]+(?:\.[\w-]+)*/g, '/e/$1/…');

/** The path of a public page of hub 7.1; `emailPublicUrl` puts the host before it. */
export const linkPath = (purpose: LinkPurpose, token: string): string => `${PATHS[purpose]}${token}`;
