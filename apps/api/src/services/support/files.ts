import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailInboundMail, supportAttachments, supportEntries, type SupportEntryRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { processScreenshot } from '../../lib/images.js';
import { Storage } from '../../lib/storage.js';
import { cleanName, isExecutable } from '../email/attachments.js';
import { deleteOriginals, dropInfected, type InboundMail } from '../email/inbound/mail.js';
import type { MailFile } from '../email/inbound/read.js';
import { readObject } from '../email/outgoing.js';
import { enqueuePurge } from '../purge.js';
import { withoutReplyAddresses, withoutReplyAddressesIn } from './reply-address.js';
import { endOf, UNKNOWN_TYPE } from './timeline.js';

/**
 * The files, the HTML and the original of a message that came by email (SU-054, SU-059, SU-060). A stranger wrote all of it: it is kept
 * and handed out as bytes, under the type that they have, and nothing here is ever a page.
 */

// --- What a file is -------------------------------------------------------------------------------------

const startsWith = (bytes: Buffer, head: string, at = 0): boolean => bytes.toString('latin1', at, at + head.length) === head;

const OOXML = 'application/vnd.openxmlformats-officedocument';
/** By the part that each holds, and whether macros are in it: the name beside it may say otherwise. */
const OFFICE = [
  { folder: 'word', main: 'word/document.xml', type: `${OOXML}.wordprocessingml.document`, macros: 'application/vnd.ms-word.document.macroEnabled.12' },
  { folder: 'xl', main: 'xl/workbook.xml', type: `${OOXML}.spreadsheetml.sheet`, macros: 'application/vnd.ms-excel.sheet.macroEnabled.12' },
  { folder: 'ppt', main: 'ppt/presentation.xml', type: `${OOXML}.presentationml.presentation`, macros: 'application/vnd.ms-powerpoint.presentation.macroEnabled.12' },
];
const OPEN_DOCUMENT = /^application\/vnd\.oasis\.opendocument\.(?:text|spreadsheet|presentation|graphics)$/;
const ENTRIES_MAX = 20_000;

/** By the directory at its end, which is what opens it. Null: it has none, so nothing does. */
function zipType(bytes: Buffer): string | null {
  // After it stands a comment alone, of 65,535 bytes at most.
  const tail = Math.max(0, bytes.length - 65_557);
  const end = tail + bytes.subarray(tail).lastIndexOf('PK\x05\x06', undefined, 'latin1');
  if (end < tail || end + 22 > bytes.length) return null;
  const names = new Set<string>();
  let at = bytes.readUInt32LE(end + 16);
  for (let left = Math.min(bytes.readUInt16LE(end + 10), ENTRIES_MAX); left > 0; left -= 1) {
    if (at + 46 > end || !startsWith(bytes, 'PK\x01\x02', at)) return null;
    const length = bytes.readUInt16LE(at + 28);
    names.add(bytes.toString('latin1', at + 46, at + 46 + length));
    at += 46 + length + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  if (names.has('[Content_Types].xml')) {
    const kinds = OFFICE.filter(({ main }) => names.has(main));
    if (kinds.length === 1) return names.has(`${kinds[0]!.folder}/vbaProject.bin`) ? kinds[0]!.macros : kinds[0]!.type;
  }
  // It is the first entry there, and not compressed, to be read so.
  if (startsWith(bytes, 'mimetype', 30) && bytes.readUInt16LE(26) === 8) {
    const start = 38 + bytes.readUInt16LE(28);
    const written = bytes.toString('latin1', start, start + Math.min(bytes.readUInt32LE(18), 100));
    if (OPEN_DOCUMENT.test(written)) return written;
  }
  return 'application/zip';
}

const OLE = [
  { stream: 'WordDocument', type: 'application/msword' },
  { stream: 'Workbook', type: 'application/vnd.ms-excel' },
  { stream: 'Book', type: 'application/vnd.ms-excel' },
  { stream: 'PowerPoint Document', type: 'application/vnd.ms-powerpoint' },
];
/** What Office wrote until 2007 ([MS-CFB]), by the names in its directory. An installer of Windows is such a file too, and one with two kinds in it is not said to be either. */
function oleType(bytes: Buffer): string | null {
  if (bytes.length < 512) return null;
  const size = 2 ** bytes.readUInt16LE(30);
  if (size !== 512 && size !== 4_096) return null;
  const names = new Set<string>();
  let sector = bytes.readUInt32LE(48);
  // As many as a chain without a circle may have.
  for (let left = Math.ceil(bytes.length / size); left > 0; left -= 1) {
    const start = (sector + 1) * size;
    if (start + size > bytes.length) break;
    for (let at = start; at < start + size; at += 128) names.add(bytes.toString('utf16le', at, at + Math.min(64, Math.max(0, (bytes.readUInt16LE(at + 64) & ~1) - 2))));
    // Which sector comes after it. ponytail: of the first 109 tables, 7 MB of such a file or 440, and its directory stands near the beginning.
    const table = Math.floor(sector / (size / 4));
    if (table >= 109) break;
    const next = (bytes.readUInt32LE(76 + table * 4) + 1) * size + (sector % (size / 4)) * 4;
    if (next + 4 > bytes.length) break;
    sector = bytes.readUInt32LE(next);
  }
  const types = new Set(OLE.filter(({ stream }) => names.has(stream)).map(({ type }) => type));
  return types.size === 1 ? [...types][0]! : null;
}

function isText(bytes: Buffer): boolean {
  if (bytes.length === 0 || !isUtf8(bytes)) return false;
  // What no text holds: every control character but those that end a line, a page or a column.
  for (let i = 0; i < bytes.length; i += 1) if (bytes[i]! < 32 && (bytes[i]! < 9 || bytes[i]! > 13)) return false;
  return true;
}

const HEIF: Record<string, string> = { heic: 'image/heic', heix: 'image/heic', hevc: 'image/heic', mif1: 'image/heic', msf1: 'image/heic', avif: 'image/avif', avis: 'image/avif' };

/** SU-060: by its bytes alone. Null: not known. HTML, SVG and a script are text, and no more is said of them. */
export function typeOf(bytes: Buffer): string | null {
  if (startsWith(bytes, '\x89PNG\r\n\x1a\n')) return 'image/png';
  if (startsWith(bytes, '\xff\xd8\xff')) return 'image/jpeg';
  if (startsWith(bytes, 'GIF87a') || startsWith(bytes, 'GIF89a')) return 'image/gif';
  if (startsWith(bytes, 'RIFF') && startsWith(bytes, 'WEBP', 8)) return 'image/webp';
  if (startsWith(bytes, 'II*\0') || startsWith(bytes, 'MM\0*')) return 'image/tiff';
  if (startsWith(bytes, 'BM') && bytes.length > 26 && bytes.readUInt32LE(2) === bytes.length) return 'image/bmp';
  if (startsWith(bytes, 'ftyp', 4)) return HEIF[bytes.toString('latin1', 8, 12)] ?? null;
  if (startsWith(bytes, '%PDF-')) return 'application/pdf';
  if (startsWith(bytes, 'PK\x03\x04')) return zipType(bytes);
  if (startsWith(bytes, '\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1')) return oleType(bytes);
  return isText(bytes) ? 'text/plain' : null;
}

// --- What is kept of a message ---------------------------------------------------------------------------

/** SU-060. */
const FILES_MAX = 20;
const FILES_BYTES_MAX = 25_000_000;

type LeftOut = { name: string; reason: string };
type FileRow = typeof supportAttachments.$inferInsert;
export type Kept = {
  /** Stored, and of no entry yet. */
  files: Omit<FileRow, 'entryId'>[];
  htmlKey: string | null;
  /** By name, and why. */
  leftOut: LeftOut[];
};
export const KEPT_NOTHING: Kept = { files: [], htmlKey: null, leftOut: [] };

/** Named first, so that no number of files hides it: by it, whoever comes back after a stop knows that the original must go. */
const INFECTED_ORIGINAL: LeftOut = { name: 'The original', reason: 'infected' };
export const isInfected = (leftOut: readonly LeftOut[] | null): boolean => leftOut?.[0]?.name === INFECTED_ORIGINAL.name && leftOut[0].reason === INFECTED_ORIGINAL.reason;

/** Null: nothing against it. What the scanner is away for is thrown, where scanning is required: the mail waits (SU-060). */
async function refusalOf(ctx: AppContext, bytes: Buffer): Promise<'infected' | 'not_scanned' | null> {
  try {
    await ctx.scanner.scan(bytes, ctx.log);
    return null;
  } catch (error) {
    if (error instanceof ApiError && error.code === 'malware_detected') return 'infected';
    if (error instanceof ApiError && error.code === 'file_too_large') return 'not_scanned';
    throw error;
  }
}

/**
 * Looked at and stored before anything is locked, and named by the entry that is written after it (`attachFiles`), as an upload is (uploads.ts):
 * tagged pending until `settleFiles`, so that the storage deletes by itself what a stop leaves. Everything is scanned before anything is stored,
 * so a scanner that is away leaves nothing at each try. One file after the other: beside the message itself, one is in memory.
 */
export async function keepFiles(ctx: AppContext, databaseId: string, { id: mailId, read, original, verdicts }: Pick<InboundMail, 'id' | 'read' | 'original' | 'verdicts'>, tooMuch: boolean): Promise<Kept> {
  const infected = verdicts.virus === 'fail';
  const whole = infected ? 'infected' : tooMuch ? 'too_much_mail' : null;
  let [count, bytes] = [0, 0];
  const files = (read?.files ?? []).map((file) => {
    // By the whole of its name: a reply address in it takes the end along, as that of a domain.
    let reason: string | null = whole ?? (isExecutable({ filename: file.name, contentType: file.declaredType, content: file.bytes }) ? 'program' : count >= FILES_MAX ? 'too_many_files' : bytes + file.bytes.length > FILES_BYTES_MAX ? 'too_large' : null);
    if (reason === null) [count, bytes] = [count + 1, bytes + file.bytes.length];
    return { file, name: cleanName(withoutReplyAddresses(file.name)) || 'file', reason };
  });
  let html = read?.html ? { name: 'The HTML', reason: whole as string | null } : null;

  // The original holds what was left out, or could not be read: it is looked at whole.
  const unseen = read === null || files.some(({ reason }) => reason !== null);
  for (const one of files) one.reason ??= await refusalOf(ctx, one.file.bytes);
  if (html) html = { ...html, reason: html.reason ?? (await refusalOf(ctx, Buffer.from(read!.html!))) };
  const found = infected || files.some(({ reason }) => reason === 'infected') || html?.reason === 'infected' || (unseen && (await refusalOf(ctx, original)) === 'infected');

  const kept: Kept = { files: [], htmlKey: null, leftOut: [...(found ? [INFECTED_ORIGINAL] : []), ...files, ...(html ? [html] : [])].flatMap(({ name, reason }) => (reason === null ? [] : [{ name, reason }])) };
  for (const { file, name, reason } of files) if (reason === null) kept.files.push({ ...(await store(ctx, file)), name, supportDatabaseId: databaseId, ownerKey: `mail:${mailId}`, position: kept.files.length + 1 });
  if (html?.reason === null) {
    kept.htmlKey = `support/${databaseId}/html/${randomUUID()}`;
    await ctx.storage.putPending(kept.htmlKey, Buffer.from(withoutReplyAddresses(read!.html!)), UNKNOWN_TYPE);
  }
  return kept;
}

/** An image as a screenshot is, and one that cannot be as the file it is: animated, damaged, too large, or of another format. */
async function store(ctx: AppContext, { bytes, declaredType, contentId }: MailFile): Promise<Pick<FileRow, 'id' | 'declaredType' | 'storedType' | 'contentId' | 'bytes' | 'width' | 'height' | 'storageKey'>> {
  const type = typeOf(bytes);
  const id = newId('supportAttachment');
  const common = { id, declaredType: withoutReplyAddresses(declaredType).slice(0, 100), contentId: contentId && withoutReplyAddresses(contentId) };
  const image = type?.startsWith('image/')
    ? await processScreenshot(bytes).catch((error: unknown) => {
        if (error instanceof ApiError) return null;
        throw error;
      })
    : null;
  if (image) {
    const storageKey = Storage.keyFor(id);
    await ctx.storage.putPending(storageKey, image.data, image.storedMediaType);
    return { ...common, storedType: image.storedMediaType, bytes: image.storedBytes, width: image.width, height: image.height, storageKey };
  }
  // SU-067: a text or a message that is attached may quote one. An archive or a PDF is not looked into.
  const body = type === 'text/plain' || /^(?:text|message)\//i.test(declaredType) ? withoutReplyAddressesIn(bytes) : bytes;
  const storageKey = `attachments/${id}`;
  await ctx.storage.putPending(storageKey, body, UNKNOWN_TYPE);
  return { ...common, storedType: type ?? UNKNOWN_TYPE, bytes: body.length, width: 0, height: 0, storageKey };
}

/** In the transaction that wrote the entry. */
export async function attachFiles(tx: Db, entry: Pick<SupportEntryRow, 'id'>, files: Kept['files']): Promise<void> {
  if (files.length > 0) await tx.insert(supportAttachments).values(files.map((file) => ({ ...file, entryId: entry.id })));
}

/** Of a mail that has its entry already: what a try before this one wrote. */
export async function entryOfMail(db: Db, mailId: string): Promise<Pick<SupportEntryRow, 'id' | 'leftOut'> | null> {
  const [entry] = await db.select({ id: supportEntries.id, leftOut: supportEntries.leftOut }).from(supportEntries).where(eq(supportEntries.inboundId, mailId)).limit(1);
  return entry ?? null;
}

async function keysOfMail(db: Db, mailId: string): Promise<string[]> {
  const { rows } = await db.execute<{ key: string }>(sql`
    select a.storage_key as key from support_attachments a join support_entries e on e.id = a.entry_id where e.inbound_id = ${mailId}
    union select html_key from support_entries where inbound_id = ${mailId} and html_key is not null`);
  return rows.map(({ key }) => key);
}

/**
 * After the commit, and again by the ledger when it fails: the storage keeps what the entry names, and loses what none does, as of a mail that
 * goes nowhere. The ledger ends a mail only once this has succeeded, so no row is left with a file that expires.
 */
export async function settleFiles(ctx: AppContext, mailId: string, { files, htmlKey }: Kept): Promise<void> {
  const named = await keysOfMail(ctx.db, mailId);
  for (const key of named) {
    try {
      await ctx.storage.markBound(key);
    } catch (error) {
      // Its conversation was deleted since, and the file with it.
      if ((await keysOfMail(ctx.db, mailId)).includes(key)) throw error;
    }
  }
  await enqueuePurge(ctx.db, [...files.map(({ storageKey }) => storageKey), ...(htmlKey ? [htmlKey] : [])].filter((key) => !named.includes(key)));
}

/**
 * SU-004, SU-018: the HTML of the entries that `entries` yields and the originals they were made of, queued before the rows go (FD-005). So is the
 * original of a mail that made no entry there, as of a message sent to two of our addresses: it has one original, and nobody could open it any more.
 */
export async function purgeMail(tx: Db, entries: SQL, databaseIds: SQL | string): Promise<void> {
  await tx.execute(sql`insert into storage_purge_queue (storage_key) select html_key from support_entries where id in (${entries}) and html_key is not null`);
  const theirs = sql`select inbound_id from support_entries where id in (${entries}) and inbound_id is not null`;
  await deleteOriginals(tx, sql`
    select id from email_inbound_mail where id in (${theirs})
    union select same.id from email_inbound_mail mine join email_inbound_mail same on same.storage_key = mine.storage_key and same.consumer_database_id in (${databaseIds})
     where mine.id in (${theirs}) and not exists (select 1 from support_entries e where e.inbound_id = same.id)`);
}

// --- What is handed out -----------------------------------------------------------------------------------

/** Under the conversation it was asked for, or the one that was merged into since. */
async function mailEntry(db: Db, databaseId: string, conversationId: string, entryId: string): Promise<Pick<SupportEntryRow, 'id' | 'htmlKey' | 'inboundId'>> {
  const e = supportEntries;
  const [entry] = await db.select({ id: e.id, htmlKey: e.htmlKey, inboundId: e.inboundId }).from(e).where(and(eq(e.id, entryId), eq(e.supportDatabaseId, databaseId), sql`${e.conversationId} = ${endOf(databaseId, conversationId)}`));
  if (!entry) throw apiError('not_found', 'That message does not exist.');
  return entry;
}

/** What images may add to the HTML that names them, in characters: one that is named a thousand times is written a thousand times. */
const INLINE_MAX = 10_000_000;
/** Neither quoted nor spaced, so whatever stands there ends it. */
const CID = /\bcid:([^\s"'<>()\\]{1,1000})/gi;
/** A link writes some characters by their number, and HTML others. */
function contentIdOf(written: string): string {
  const plain = written.replace(/&amp;/g, '&').replace(/&(?:#0*64|#x0*40|commat);/gi, '@');
  try {
    return decodeURIComponent(plain);
  } catch {
    return plain;
  }
}

/**
 * SU-059: its HTML as it was sent, reply addresses apart, for a sandboxed frame that runs no script and has a policy (`frameDocument` of the
 * interface). It is a value in an answer, and no address serves it as a page. The images it carries are written into it, re-encoded, since the
 * frame may load none; those beyond the most stay as they were named, and are among the files of the message.
 */
export async function entryHtml(ctx: AppContext, databaseId: string, conversationId: string, entryId: string): Promise<string> {
  const entry = await mailEntry(ctx.db, databaseId, conversationId, entryId);
  const stored = entry.htmlKey && (await readObject(ctx, entry.htmlKey));
  if (!stored) throw apiError('not_found', 'That message has no HTML.');
  const html = stored.toString();
  const wanted = new Set(Array.from(html.matchAll(CID), ([, written]) => contentIdOf(written!)));
  if (wanted.size === 0) return html;
  const a = supportAttachments;
  const images = await ctx.db.select({ contentId: a.contentId, storageKey: a.storageKey, storedType: a.storedType }).from(a).where(and(eq(a.entryId, entry.id), sql`${a.width} > 0`)).orderBy(a.position);
  const inline = new Map<string, string>();
  for (const { contentId, storageKey, storedType } of images) {
    if (contentId === null || !wanted.has(contentId) || inline.has(contentId)) continue;
    const content = await readObject(ctx, storageKey);
    if (content) inline.set(contentId, `data:${storedType};base64,${content.toString('base64')}`);
  }
  let room = INLINE_MAX;
  return html.replace(CID, (named, written: string) => {
    const image = inline.get(contentIdOf(written));
    if (image === undefined || image.length > room) return named;
    room -= image.length;
    return image;
  });
}

/**
 * SU-054, SU-140: the message as it was sent, for the 30 days the ledger keeps it. All of it is looked at again by the scanner: it holds what was
 * left out, and a mail that was given up while the scanner was away. One in which a virus is found by then is kept no longer.
 */
export async function entryOriginal(ctx: AppContext, databaseId: string, conversationId: string, entryId: string): Promise<Buffer> {
  const { inboundId } = await mailEntry(ctx.db, databaseId, conversationId, entryId);
  const [mail] = inboundId === null ? [] : await ctx.db.select({ storageKey: emailInboundMail.storageKey }).from(emailInboundMail).where(eq(emailInboundMail.id, inboundId));
  const original = mail?.storageKey && (await readObject(ctx, mail.storageKey));
  if (!original) throw apiError('not_found', 'The original of that message is not here any more. It is kept for 30 days, and not at all when a virus is found in it.');
  try {
    await ctx.scanner.scan(original, ctx.log);
  } catch (error) {
    if (error instanceof ApiError && error.code === 'malware_detected') await ctx.db.transaction((tx) => dropInfected(tx, inboundId!));
    throw error;
  }
  return withoutReplyAddressesIn(original);
}
