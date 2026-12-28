import { asc, eq, getTableColumns, inArray } from 'drizzle-orm';
import { utf8Bytes } from '@inlet/shared';
import { escapeHtml, MERGE_TAGS, RENDERER_VERSION, renderTemplate, resolveLanguage, type CompiledTemplate, type Sender, type TemplateValues } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailAttachments, emailContentVersions, emailLinks, type EmailBatchRequest, type EmailContentVersionRow, type EmailDatabaseRow, type EmailMessageRow } from '../../db/schema.js';
import { sha256 } from '../../lib/crypto.js';
import { Lru } from '../../lib/lru.js';
import { IMAGE_POSITION } from './content.js';
import type { OutgoingMessage } from './providers/contract.js';
import { confirmSecret, linkPath, trackedPath, writeLinkToken, writeWebToken, type LinkPurpose } from './public-tokens.js';
import { addressHash, grouped } from './suppressions.js';

/**
 * From a message's row to what is handed to a provider (EM-222), and to what the log shows of it. The
 * same row, content version, renderer and `BatchRequest` give the same bytes: that is what allows a batch
 * to be repeated under its key, and `requestHash` is how it is known.
 */

// --- Content ----------------------------------------------------------------

type Version = Pick<EmailContentVersionRow, 'compiled' | 'defaultLanguage' | 'sender' | 'senderNames' | 'trackClicks' | 'trackOpens'> & { /** IDs by variant, language and position (`placeOf`). */ links: Map<string, string> };
const placeOf = (variant: string | null, language: string, position: number): string => `${variant ?? ''} ${language} ${position}`;
/** Never written again but by an erasure (EM-146), which empties it. A handful: a compiled content may be a megabyte. */
const versions = new Lru<string, Version>(32);
/** Raised with it, so that what was being read then is not kept. */
let rewritten = 0;

/** Called once an erasure that wrote one again has committed. ponytail: of this process alone; another server on the database follows at its restart. */
export function forgetContentVersions(): void {
  rewritten += 1;
  versions.clear();
}

async function contentVersion(db: Db, id: string): Promise<Version | null> {
  const known = versions.get(id);
  if (known) return known;
  const seen = rewritten;
  const { compiled, defaultLanguage, sender, senderNames, trackClicks, trackOpens } = getTableColumns(emailContentVersions);
  const [row] = await db.select({ compiled, defaultLanguage, sender, senderNames, trackClicks, trackOpens }).from(emailContentVersions).where(eq(emailContentVersions.id, id));
  if (!row) return null;
  const counted = row.trackClicks === 'off' && row.trackOpens === 'off' ? [] : await db.select().from(emailLinks).where(eq(emailLinks.contentVersionId, id));
  const version = { ...row, links: new Map(counted.map((link) => [placeOf(link.variant, link.language, link.position), link.id])) };
  if (seen === rewritten) versions.set(id, version);
  return version;
}

export type MessageContent = {
  template: CompiledTemplate;
  sender: Sender;
  /** Of a content version that may be counted: the most it allows (EM-250), and its tracked links and image by position. */
  counted?: { clicks: Counting['clicks']; opens: Counting['opens']; linkAt: (position: number) => string | undefined };
};
type ContentOf = Pick<EmailMessageRow, 'contentVersionId' | 'inlineContent' | 'variant' | 'language'>;

/**
 * The edition a reader of this language gets (EM-451) in this version of a test. One that only the other version has is
 * theirs, whatever wins (EM-617), so the answer names the version it is of.
 */
export function editionFor({ compiled, defaultLanguage }: Pick<EmailContentVersionRow, 'compiled' | 'defaultLanguage'>, variant: string | null, language: string | null): { variant: string; template: CompiledTemplate } | null {
  const wanted = variant ?? '';
  if (!Object.hasOwn(compiled, wanted)) return null;
  const found = resolveLanguage(language ?? defaultLanguage, Object.values(compiled).flatMap((editions) => Object.keys(editions)), defaultLanguage);
  const of = [wanted, ...Object.keys(compiled)].find((one) => Object.hasOwn(compiled[one]!, found));
  return of === undefined ? null : { variant: of, template: compiled[of]![found]! };
}

/** The edition a message is rendered from, or null when its content was deleted. */
export async function messageContent(db: Db, message: ContentOf): Promise<MessageContent | null> {
  if (message.inlineContent) return message.inlineContent;
  const version = message.contentVersionId ? await contentVersion(db, message.contentVersionId) : null;
  const edition = version && editionFor(version, message.variant, message.language);
  if (!edition) return null;
  const { template, variant } = edition;
  return { template, sender: { ...version.sender, name: version.senderNames?.[variant] ?? version.sender.name }, ...(version.links.size > 0 ? { counted: { clicks: version.trackClicks, opens: version.trackOpens, linkAt: (position) => version.links.get(placeOf(variant, template.language, position)) } } : {}) };
}

// --- Content that another capability holds -------------------------------------

/** All that a message says, but for whom it is to: nothing is filled in, counted or added to it. */
export type SourcedContent = {
  from: Sender; replyTo: string; subject: string; headers: { name: string; value: string }[]; html: string; text: string;
  files: { storageKey: string; filename: string; contentType: string; bytes: number }[];
};
/**
 * Who holds what the messages of a kind say, which are here without a word of it (EM-095). Registered when the process starts, so
 * that nothing here imports it. `read` gives the same for the same message once it was attempted, or a batch in doubt could not go again (EM-224).
 */
export type ContentSource = {
  /** By message. One that is missing is gone, and never leaves. */
  read(db: Db, messageIds: string[]): Promise<Map<string, SourcedContent>>;
  /** What the log shows in place of the content, by message. */
  link(db: Db, messageIds: string[]): Promise<Map<string, { supportDatabaseId: string; conversationId: string }>>;
  /** Of what a provider says: without what only the message itself may hold. */
  clean(words: string): string;
};
const sources = new Map<EmailMessageRow['sendingKind'], ContentSource>();
export const registerContentSource = (kind: EmailMessageRow['sendingKind'], source: ContentSource): void => void sources.set(kind, source);
/** Known without its source: one that nobody registered for waits, and does not fail. */
const isSourced = ({ sendingKind }: Pick<EmailMessageRow, 'sendingKind'>): boolean => sendingKind === 'support';

export const cleanedOfSources = (words: string): string => [...sources.values()].reduce((said, source) => source.clean(said), words);

export async function linksOfSources(db: Db, messages: readonly Pick<EmailMessageRow, 'id' | 'sendingKind'>[]): ReturnType<ContentSource['link']> {
  const own = messages.filter(isSourced);
  return (own.length > 0 && (await sources.get('support')?.link(db, own.map(({ id }) => id)))) || new Map();
}

export type Sourced = {
  said: Map<string, SourcedContent | null>;
  /** Could not be read now. */
  unread: string[];
};
/** Before their files are loaded, and in the time that a file has: past it these wait, and whatever was claimed with them goes. */
export async function readSources(ctx: AppContext, messages: readonly Pick<EmailMessageRow, 'id' | 'sendingKind'>[]): Promise<Sourced> {
  const ids = messages.filter(isSourced).map(({ id }) => id);
  if (ids.length === 0) return { said: new Map(), unread: [] };
  try {
    const source = sources.get('support');
    if (!source) throw new Error('Nothing is registered for the content of the messages of support.');
    const read = await inTime(source.read(ctx.db, ids), 'What the messages of support say was not read in ten seconds.');
    return { said: new Map(ids.map((id) => [id, read.get(id) ?? null])), unread: [] };
  } catch (error) {
    ctx.log.error({ err: error, messages: ids.length }, 'what messages say could not be read, they wait');
    return { said: new Map(), unread: ids };
  }
}

/** The counterpart of `renderOutgoing`. */
export function sourcedOutgoing(message: EmailMessageRow, { from, replyTo, subject, headers, html, text }: SourcedContent, attachments: LoadedAttachment[]): ReturnType<typeof renderOutgoing> {
  if (message.address === null) return { ok: false, diagnostic: 'The address was deleted.' };
  const outgoing: OutgoingMessage = { reference: message.id, from: { name: from.name, address: from.address }, to: { name: message.recipientName, address: message.address }, replyTo, subject, html, text, headers, attachments };
  return { ok: true, outgoing: { message: outgoing, shownSubject: '', request: { headers: headers.map(({ name }) => name), clicks: 'off', opens: 'off' }, language: message.language ?? 'en', bytes: wireBytes(outgoing) } };
}

// --- Links -------------------------------------------------------------------

/** EM-092: where the links that act for a reader lead when a person reads the message. `.invalid` never exists (RFC 2606). */
export const inertLinks = (): Record<string, string> =>
  Object.fromEntries(Object.entries(MERGE_TAGS).filter(([, tag]) => tag.link).map(([name]) => [name, `https://preview.invalid/${name.replace(/_url$/, '')}`]));

/** A text written with real links, with those that act for the reader made inert: a subject may hold one. */
const withoutActing = (text: string, values: TemplateValues): string =>
  Object.entries(inertLinks()).reduce((shown, [tag, inert]) => (typeof values[tag] === 'string' && values[tag] !== '' ? shown.replaceAll(values[tag], inert) : shown), text);

type Addressed = Pick<EmailMessageRow, 'id' | 'contactId' | 'addressNormalized' | 'listId' | 'sendingId' | 'sendingKind' | 'values' | 'contentVersionId' | 'variant'>;

/**
 * Inlet's own links in one message. An unsubscribe and a preference link act on their own (EM-042), and in
 * a test they work and change nothing (EM-442). The link of a confirmation holds a secret, which is written
 * here and nowhere else (EM-035). The page of a message acts for nobody.
 */
function ownLinks(database: EmailDatabaseRow, message: Addressed, language: string, base: string): Record<string, string> {
  const test = message.sendingKind === 'test';
  const subject = { contactId: message.contactId, addressHash: addressHash(database, { key: message.addressNormalized! }), listId: message.listId, sendingId: message.sendingId, messageId: message.id, test };
  const link = (purpose: Exclude<LinkPurpose, 'web'>) => `${base}${linkPath(purpose, writeLinkToken(database, purpose, subject))}`;
  return {
    unsubscribe_url: link('unsubscribe'),
    preferences_url: link('preferences'),
    web_version_url: `${base}${linkPath('web', writeWebToken(database, message.contentVersionId === null ? { messageId: message.id } : { contentVersionId: message.contentVersionId, variant: message.variant, language, listId: message.listId }))}`,
    ...(message.sendingKind === 'confirmation' ? { confirm_url: `${base}/e/c/${confirmSecret(database, message.id)}` } : {}),
    ...(test ? { confirm_url: link('confirm') } : {}),
  };
}

// --- Tracking ------------------------------------------------------------------

const STRICTNESS = ['off', 'total', 'individual'] as const;
const stricter = (a: Counting['clicks'], b: Counting['clicks']): Counting['clicks'] => STRICTNESS[Math.min(STRICTNESS.indexOf(a), STRICTNESS.indexOf(b))]!;

/**
 * EM-250, EM-251: how a message that is new is counted. A template decides for a transactional message, the
 * settings of the email database for the others, and its content version may only be stricter. Tied to the
 * person when they agreed (`granted`), and in total otherwise. A test counts nowhere (EM-442).
 */
function countingOf(database: EmailDatabaseRow, message: Pick<EmailMessageRow, 'sendingKind'>, { template, counted }: MessageContent, granted: boolean): Pick<Counting, 'clicks' | 'opens'> {
  if (!counted || message.sendingKind === 'test' || message.sendingKind === 'diagnostic') return { clicks: 'off', opens: 'off' };
  const settings = template.kind === 'transactional' ? { clicks: 'total' as const, opens: 'total' as const } : { clicks: database.trackClicks, opens: database.trackOpens };
  const mode = (of: 'clicks' | 'opens') => stricter(stricter(counted[of], settings[of]), granted ? 'individual' : 'total');
  return { clicks: mode('clicks'), opens: template.html === null ? 'off' : mode('opens') };
}

/** The invisible image, at the end of the body. A value cannot write this tag, since every one is escaped. */
function withImage(html: string, address: string): string {
  const image = `<img src="${escapeHtml(address)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0">`;
  const end = [...html.matchAll(/<\/body\s*>/gi)].at(-1)?.index;
  return end === undefined ? html + image : html.slice(0, end) + image + html.slice(end);
}

// --- Rendering ----------------------------------------------------------------

export type Counting = EmailBatchRequest['messages'][number];
export type LoadedAttachment = OutgoingMessage['attachments'][number];
export type Outgoing = { message: OutgoingMessage; /** For the log, which holds no link that acts (EM-092). */ shownSubject: string; request: Counting; language: string; bytes: number };

/**
 * One message as it leaves. `counting` is given for a batch that is rebuilt, which must come out as it was,
 * whatever the contact has chosen since. The refusal is in words for the message's page.
 */
export function renderOutgoing(
  database: EmailDatabaseRow, message: EmailMessageRow, content: MessageContent, attachments: LoadedAttachment[], linkBase: string,
  by: { /** Whether the contact agreed to individual tracking. */ granted: boolean; /** Whether it leaves through a test connection. */ simulated: boolean; counting?: Counting },
): { ok: true; outgoing: Outgoing } | { ok: false; diagnostic: string } {
  if (message.address === null || message.addressNormalized === null) return { ok: false, diagnostic: 'The address was deleted.' };
  const { template, sender } = content;
  const links = ownLinks(database, message, template.language, linkBase);
  const values: TemplateValues = { ...links, ...message.values, email: message.address };
  const { clicks, opens } = by.counting ?? countingOf(database, message, content, by.granted);
  const tracked = (kind: 'link' | 'image', position: number, mode: Counting['clicks']): string | undefined => {
    const id = mode === 'off' ? undefined : content.counted?.linkAt(position);
    return id && `${linkBase}${trackedPath(database, kind, id, { messageId: mode === 'individual' ? message.id : null, simulated: by.simulated })}`;
  };
  const trackedLinks = Object.fromEntries(template.links.flatMap((link, position) => {
    const address = link.trackable ? tracked('link', position, clicks) : undefined;
    return address ? [[position, address]] : [];
  }));
  const rendered = renderTemplate(template, values, { trackedLinks });
  if (!rendered.ok) return { ok: false, diagnostic: rendered.problems.map((problem) => problem.message).join(' ').slice(0, 2_000) };
  const { subject, text } = rendered.message;
  const image = tracked('image', IMAGE_POSITION, opens);
  const html = rendered.message.html !== null && image ? withImage(rendered.message.html, image) : rendered.message.html;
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
    outgoing: { message: outgoing, shownSubject: withoutActing(outgoing.subject, values), request: by.counting ?? { headers: headers.map(({ name }) => name), clicks, opens }, language: template.language, bytes: wireBytes(outgoing) },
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
async function inTime<T>(work: Promise<T>, words = 'Object storage did not answer in ten seconds.'): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(words)), READ_LIMIT_MS)));
  // Cleared, or it holds the file it was read for until it rings.
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The files of messages, from object storage, for as many as `room` takes, in their order. One message without its files is no matter of the others. */
export async function loadAttachments(ctx: AppContext, messageIds: readonly string[], room: (bytes: number) => boolean = () => true, said: Sourced['said'] = new Map()): Promise<LoadedFiles> {
  const loaded: LoadedFiles = { files: new Map(), missing: new Map(), unread: [], crowded: [] };
  if (messageIds.length === 0) return loaded;
  const rows: Map<string, Pick<typeof emailAttachments.$inferSelect, 'storageKey' | 'filename' | 'contentType' | 'bytes'>[]> = grouped(await ctx.db.select().from(emailAttachments).where(inArray(emailAttachments.messageId, [...messageIds])).orderBy(asc(emailAttachments.messageId), asc(emailAttachments.position)), (row) => row.messageId);
  for (const [id, content] of said) if (content && content.files.length > 0) rows.set(id, content.files);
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
