import { asc, eq, inArray } from 'drizzle-orm';
import { utf8Bytes } from '@inlet/shared';
import { MERGE_TAGS, RENDERER_VERSION, renderTemplate, resolveLanguage, type CompiledTemplate, type Sender, type TemplateValues } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailAttachments, emailContentVersions, type EmailBatchRequest, type EmailContentVersionRow, type EmailDatabaseRow, type EmailMessageRow } from '../../db/schema.js';
import { sha256 } from '../../lib/crypto.js';
import { Lru } from '../../lib/lru.js';
import type { OutgoingMessage } from './providers/contract.js';
import { linkPath, writeLinkToken, type LinkPurpose } from './public-tokens.js';
import { addressHash, grouped } from './suppressions.js';

/**
 * From a message's row to what is handed to a provider (EM-222), and to what the log shows of it. The
 * same row, content version, renderer and `BatchRequest` give the same bytes: that is what allows a batch
 * to be repeated under its key, and `requestHash` is how it is known.
 */

// --- Content ----------------------------------------------------------------

type Version = Pick<EmailContentVersionRow, 'compiled' | 'defaultLanguage' | 'sender'>;
/** Immutable, so never stale. A handful: a compiled content may be a megabyte. */
const versions = new Lru<string, Version>(32);

async function contentVersion(db: Db, id: string): Promise<Version | null> {
  const known = versions.get(id);
  if (known) return known;
  const [row] = await db.select({ compiled: emailContentVersions.compiled, defaultLanguage: emailContentVersions.defaultLanguage, sender: emailContentVersions.sender }).from(emailContentVersions).where(eq(emailContentVersions.id, id));
  if (row) versions.set(id, row);
  return row ?? null;
}

export type MessageContent = { template: CompiledTemplate; sender: Sender };
type ContentOf = Pick<EmailMessageRow, 'contentVersionId' | 'inlineContent' | 'variant' | 'language'>;

/** The edition a message is rendered from (EM-451), or null when its content was deleted. */
export async function messageContent(db: Db, message: ContentOf): Promise<MessageContent | null> {
  if (message.inlineContent) return message.inlineContent;
  const version = message.contentVersionId ? await contentVersion(db, message.contentVersionId) : null;
  const editions = version?.compiled[message.variant ?? ''];
  if (!version || !editions) return null;
  const template = editions[resolveLanguage(message.language ?? version.defaultLanguage, Object.keys(editions), version.defaultLanguage)];
  return template ? { template, sender: version.sender } : null;
}

// --- Links -------------------------------------------------------------------

/** EM-092: where the links that act for a reader lead when a person reads the message. `.invalid` never exists (RFC 2606). */
export const inertLinks = (): Record<string, string> =>
  Object.fromEntries(Object.entries(MERGE_TAGS).filter(([, tag]) => tag.link).map(([name]) => [name, `https://preview.invalid/${name.replace(/_url$/, '')}`]));

/** A text written with real links, with those that act for the reader made inert: a subject may hold one. */
const withoutActing = (text: string, values: TemplateValues): string =>
  Object.entries(inertLinks()).reduce((shown, [tag, inert]) => (typeof values[tag] === 'string' && values[tag] !== '' ? shown.replaceAll(values[tag], inert) : shown), text);

type Addressed = Pick<EmailMessageRow, 'id' | 'contactId' | 'addressNormalized' | 'listId' | 'sendingId' | 'sendingKind' | 'values'>;

/**
 * Inlet's own links in one message. An unsubscribe and a preference link act on their own (EM-042), and in
 * a test they work and change nothing (EM-442). The link of a confirmation holds a secret: piece 10 puts it
 * in `values.confirm_url` when the message leaves (EM-035).
 */
function ownLinks(database: EmailDatabaseRow, message: Addressed, base: string): Record<string, string> {
  const test = message.sendingKind === 'test';
  const subject = { contactId: message.contactId, addressHash: addressHash(database, { key: message.addressNormalized! }), listId: message.listId, sendingId: message.sendingId, messageId: message.id, test };
  const link = (purpose: LinkPurpose) => `${base}${linkPath(purpose, writeLinkToken(database, purpose, subject))}`;
  return {
    unsubscribe_url: link('unsubscribe'),
    preferences_url: link('preferences'),
    ...(test ? { confirm_url: link('confirm'), web_version_url: 'https://preview.invalid/web_version' } : {}),
  };
}

// --- Rendering ----------------------------------------------------------------

export type Counting = EmailBatchRequest['messages'][number];
export type LoadedAttachment = OutgoingMessage['attachments'][number];
export type Outgoing = { message: OutgoingMessage; /** For the log, which holds no link that acts (EM-092). */ shownSubject: string; request: Counting; language: string; bytes: number };

/**
 * One message as it leaves. `counting` is given for a batch that is rebuilt, which must come out as it
 * was. The refusal is in words for the message's page.
 *
 * Piece 10 decides `clicks` and `opens` here for a message that is new, from its version and the contact's
 * choice (EM-250, EM-251), and passes the tracked addresses to `renderTemplate`. Until then nothing is counted.
 */
export function renderOutgoing(database: EmailDatabaseRow, message: EmailMessageRow, content: MessageContent, attachments: LoadedAttachment[], linkBase: string, counting?: Counting): { ok: true; outgoing: Outgoing } | { ok: false; diagnostic: string } {
  if (message.address === null || message.addressNormalized === null) return { ok: false, diagnostic: 'The address was deleted.' };
  const { template, sender } = content;
  const links = ownLinks(database, message, linkBase);
  const values: TemplateValues = { ...links, ...message.values, email: message.address };
  const rendered = renderTemplate(template, values);
  if (!rendered.ok) return { ok: false, diagnostic: rendered.problems.map((problem) => problem.message).join(' ').slice(0, 2_000) };
  const { subject, html, text } = rendered.message;
  // EM-041, and EM-077: a marketing message carries them, and no other does.
  const headers = template.kind === 'marketing' ? [{ name: 'List-Unsubscribe', value: `<${links.unsubscribe_url}>` }, { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' }] : [];
  const outgoing: OutgoingMessage = {
    reference: message.id,
    from: { name: sender.name, address: sender.address },
    to: { name: message.recipientName, address: message.address },
    replyTo: message.replyTo ?? sender.replyTo,
    subject: message.sendingKind === 'test' ? `[Test] ${subject}` : subject,
    html,
    text,
    headers,
    attachments,
  };
  return {
    ok: true,
    outgoing: { message: outgoing, shownSubject: withoutActing(outgoing.subject, values), request: counting ?? { headers: headers.map(({ name }) => name), clicks: 'off', opens: 'off' }, language: template.language, bytes: wireBytes(outgoing) },
  };
}

/** About what the message weighs once encoded, a little more rather than less. */
const wireBytes = ({ subject, html, text, headers, attachments }: OutgoingMessage): number =>
  2_000 + utf8Bytes(subject) + Math.ceil((utf8Bytes(html ?? '') + utf8Bytes(text)) * 1.1) + headers.reduce((sum, { value }) => sum + value.length, 0) + attachments.reduce((sum, { content }) => sum + Math.ceil(content.length * 1.4), 0);

/** EM-222: everything the provider is given, and what made it. An attachment stands for itself by its own hash. */
export const requestHash = (messages: readonly OutgoingMessage[]): string =>
  sha256(JSON.stringify([RENDERER_VERSION, messages.map(({ attachments, ...message }) => [message, attachments.map(({ content, ...rest }) => [rest, sha256(content.toString('base64'))])])]));

// --- Attachments --------------------------------------------------------------

export type LoadedFiles = {
  files: Map<string, LoadedAttachment[]>;
  /** By message, the name of a file that is not there any more: it can never leave whole. */
  missing: Map<string, string>;
  /** Messages whose files could not be read now. */
  unread: string[];
  /** Messages there was no room, or no time, for: they may be claimed again at once. */
  crowded: string[];
};

/** For one file, and after it for beginning another: storage that hangs holds back the messages claimed with them no longer. */
const READ_LIMIT_MS = 10_000;
async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('Object storage did not answer in ten seconds.')), READ_LIMIT_MS)));
  // Cleared, or it holds the file it was read for until it rings.
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The files of messages, from object storage, for as many as `room` takes, in their order. One message without its files is no matter of the others. */
export async function loadAttachments(ctx: AppContext, messageIds: readonly string[], room: (bytes: number) => boolean = () => true): Promise<LoadedFiles> {
  const loaded: LoadedFiles = { files: new Map(), missing: new Map(), unread: [], crowded: [] };
  if (messageIds.length === 0) return loaded;
  const rows = grouped(await ctx.db.select().from(emailAttachments).where(inArray(emailAttachments.messageId, [...messageIds])).orderBy(asc(emailAttachments.messageId), asc(emailAttachments.position)), (row) => row.messageId);
  const taken = messageIds.filter((id) => {
    const own = rows.get(id);
    if (!own) return false;
    if (room(own.reduce((sum, { bytes }) => sum + bytes, 0))) return true;
    loaded.crowded.push(id);
    return false;
  });
  const began = Date.now();
  for (const id of taken) {
    if (Date.now() - began > READ_LIMIT_MS) {
      loaded.crowded.push(id);
      continue;
    }
    const files: LoadedAttachment[] = [];
    try {
      for (const { storageKey, filename, contentType } of rows.get(id)!) {
        const content = await inTime(readObject(ctx, storageKey));
        if (content) files.push({ filename, contentType, content });
        else loaded.missing.set(id, filename);
      }
      loaded.files.set(id, files);
    } catch (error) {
      ctx.log.error({ err: error }, 'attachments could not be read, their message waits');
      loaded.unread.push(id);
    }
  }
  return loaded;
}

export async function readObject(ctx: AppContext, key: string): Promise<Buffer | null> {
  const object = await ctx.storage.get(key);
  if (!object) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of object.stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}
