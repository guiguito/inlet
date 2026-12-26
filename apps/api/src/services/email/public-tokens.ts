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

export type LinkPurpose = 'unsubscribe' | 'preferences' | 'confirm' | 'web';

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

export function writeLinkToken(database: Pick<EmailDatabaseRow, 'id' | 'signingSecret'>, purpose: Exclude<LinkPurpose, 'web'>, subject: LinkSubject): string {
  return write(database, purpose, [database.id, subject.contactId, subject.addressHash, subject.listId, subject.sendingId, subject.messageId, subject.test ? 1 : 0]);
}

type Payload = [string, string | null, string, string | null, string | null, string | null, 0 | 1];

function write(database: Pick<EmailDatabaseRow, 'signingSecret'>, purpose: LinkPurpose, fields: Payload): string {
  const payload = Buffer.from(JSON.stringify(fields), 'utf8').toString('base64url');
  return `${payload}.${sign(database, purpose, payload).toString('base64url')}`;
}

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

/** The fields of a token, or null when it was not signed for this purpose by this database. */
function read(database: Pick<EmailDatabaseRow, 'id' | 'signingSecret'>, purpose: LinkPurpose, token: string): Payload | null {
  const parsed = parse(token);
  if (!parsed || parsed.fields[0] !== database.id) return null;
  const given = Buffer.from(parsed.signature, 'base64url');
  const expected = sign(database, purpose, parsed.payload);
  return given.length === expected.length && timingSafeEqual(given, expected) ? parsed.fields : null;
}

/** What a link acts on. */
export function readLinkToken(database: Pick<EmailDatabaseRow, 'id' | 'signingSecret'>, purpose: Exclude<LinkPurpose, 'web'>, token: string): LinkSubject | null {
  const fields = read(database, purpose, token);
  if (!fields) return null;
  const [, contactId, addressHash, listId, sendingId, messageId, test] = fields;
  return { contactId, addressHash, listId, sendingId, messageId, test: test === 1 };
}

/**
 * What "view in browser" shows (EM-466): an edition, the same address for everybody who received it, so that a page passed on
 * names nobody and stays when retention has deleted the message. A message whose content is its own, a test, is named itself.
 */
export type WebVersion = { contentVersionId: string; variant: string | null; language: string; listId: string | null } | { messageId: string };

export const writeWebToken = (database: Pick<EmailDatabaseRow, 'id' | 'signingSecret'>, shown: WebVersion): string =>
  write(database, 'web', 'messageId' in shown ? [database.id, shown.messageId, '', null, null, null, 0] : [database.id, null, shown.contentVersionId, shown.listId, shown.variant, shown.language, 0]);

export function readWebToken(database: Pick<EmailDatabaseRow, 'id' | 'signingSecret'>, token: string): WebVersion | null {
  const fields = read(database, 'web', token);
  if (!fields) return null;
  const [, messageId, contentVersionId, listId, variant, language] = fields;
  return messageId !== null ? { messageId } : { contentVersionId, listId, variant, language: language! };
}

const PATHS = { unsubscribe: '/e/u/', preferences: '/e/p/', confirm: '/e/c/', web: '/e/w/' } as const satisfies Record<LinkPurpose, string>;

/**
 * EM-092: words from outside without the links that act for a reader. A filter that refuses a message often
 * quotes the address it dislikes, and the log shows its words to everybody who may read it.
 */
export const withoutLinkTokens = (words: string): string => words.replace(/\/e\/([upclow])\/[\w-]+(?:\.[\w-]+)*/g, '/e/$1/…');

/** The path of a public page of hub 7.1; `emailPublicUrl` puts the host before it. */
export const linkPath = (purpose: LinkPurpose, token: string): string => `${PATHS[purpose]}${token}`;

// --- Confirmations (EM-035) ---------------------------------------------------

/**
 * The secret of one confirmation message, made again each time the message is rendered, so that it is stored
 * nowhere but as its hash and a repeat has the same bytes. It has no `.`, which every other token has.
 */
export const confirmSecret = (database: Pick<EmailDatabaseRow, 'signingSecret'>, messageId: string): string =>
  createHmac('sha256', database.signingSecret).update(`confirm:${messageId}`).digest('base64url');

// --- Tracked links and images (EM-252) ------------------------------------------

/** The hash is cut to 128 bits: it stands in every link of a message. */
const signTracked = (database: Pick<EmailDatabaseRow, 'signingSecret'>, linkId: string, messageId: string): string =>
  createHmac('sha256', database.signingSecret).update(`track:${linkId}:${messageId}`).digest().subarray(0, 16).toString('base64url');

/**
 * The path of a tracked link, or of the image that counts opens. In total it is the link's own ID, the same for
 * everybody; tied to a person, it names the message and is signed. On a test connection it says so (EM-202).
 */
export function trackedPath(database: Pick<EmailDatabaseRow, 'signingSecret'>, kind: 'link' | 'image', linkId: string, by: { messageId: string | null; simulated: boolean }): string {
  const proof = by.messageId !== null ? `.${by.messageId}.${signTracked(database, linkId, by.messageId)}` : by.simulated ? '.test' : '';
  return `/e/${kind === 'link' ? 'l' : 'o'}/${linkId}${proof}`;
}

/** The link a tracked address names. `tail` is for `readTracked`, which needs the link's database. */
export function splitTracked(token: string): { linkId: string; tail: string[] } | null {
  const [linkId, ...tail] = token.split('.');
  return linkId && /^lnk_\w{1,40}$/.test(linkId) && tail.length <= 2 ? { linkId, tail } : null;
}

/** Null for an address that was not written by Inlet. */
export function readTracked(database: Pick<EmailDatabaseRow, 'signingSecret'>, linkId: string, tail: readonly string[]): { messageId: string | null; simulated: boolean } | null {
  if (tail.length === 0) return { messageId: null, simulated: false };
  if (tail.length === 1) return tail[0] === 'test' ? { messageId: null, simulated: true } : null;
  const [messageId, signature] = tail as [string, string];
  const [given, expected] = [Buffer.from(signature), Buffer.from(signTracked(database, linkId, messageId))];
  return given.length === expected.length && timingSafeEqual(given, expected) ? { messageId, simulated: false } : null;
}
