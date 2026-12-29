import { and, asc, eq, inArray } from 'drizzle-orm';
import { newId, sanitizeText } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailAttachments, emailMedia, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { readObject } from './outgoing.js';

/** Attachments of a transactional message (EM-076): read, refused or scanned, and stored as its own files. */

export const ATTACHMENTS_MAX = 10;
export const ATTACHMENTS_BYTES_MAX = 10_000_000;

export type AttachmentInput = { filename?: string | undefined; contentType?: string | undefined; content?: string | undefined; mediaId?: string | undefined };
export type ReadAttachment = { filename: string; contentType: string; content: Buffer; scanStatus: 'clean' | 'skipped' | 'error' };

/** What mail systems refuse because opening it runs it, by the last extension of the name. Whoever sends by the API is refused these alone: a longer list would end what they send today. */
const EXECUTABLE = new Set(
  'ade adp apk app appx appxbundle bat cab chm cmd com cpl diagcab diagcfg diagpkg dll dmg ex ex_ exe gadget hta img inf ins iso isp jar jnlp js jse lib lnk mde mjs msc msi msix msixbundle msp mst nsh pif ps1 ps1xml psc1 psm1 reg scf scr sct sh shb shs sys url vb vbe vbs vhd vhdx vxd ws wsc wsf wsh xll'.split(' '),
);
/**
 * Of what a stranger sends, and of what a member gives to one: all that runs, installs or leads elsewhere when it is opened. What Outlook blocks beside
 * the first (read in December 2026), but for its certificates, Access databases and pages of a web server, and the same of macOS and Linux, which it does not list.
 */
const EXECUTABLE_FROM_STRANGERS = new Set([
  ...EXECUTABLE,
  ...[
    'appcontent-ms application appref-ms bgi cdxml fxp grp hlp hpj htc its library-ms msh msh1 msh2 mshxml msh1xml msh2xml msu ops osd pcd plg prf prg printerexport ps2 ps2xml psc2 psd1 psdm1 pssc search-ms settingcontent-ms theme vbp vsmacros vsw webpnp website wsb xbap xnk',
    'bash csh ksh zsh pl py pyc pyo pyw pyz pyzw',
    'action command mpkg pkg scpt scptd terminal tool workflow',
    'appimage deb desktop flatpak flatpakref rpm run snap',
  ].flatMap((some) => some.split(' ')),
]);
const EXECUTABLE_TYPE = /^(?:application\/(?:x-)?(?:ms-?dos-program|msdownload|dosexec|executable|elf|mach-binary|sh|bat|java-archive|msi|vnd\.microsoft\.portable-executable|vnd\.android\.package-archive|javascript|ecmascript)|text\/(?:javascript|x-shellscript|vbscript))$/;

/** The first bytes of a program, whatever its name says: Windows, Linux, macOS, a script with its interpreter. */
function isProgram(content: Buffer): boolean {
  const magic = content.subarray(0, 4).toString('hex');
  return magic.startsWith('4d5a') || magic === '7f454c46' || ['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe'].includes(magic) || magic.startsWith('2321');
}

/** Back from the end, once: `/[. ]+$/` begins again at every dot, and a stranger may write a million of them. */
function withoutEnd(name: string): string {
  let end = name.length;
  while (end > 0 && (name[end - 1] === '.' || name[end - 1] === ' ')) end -= 1;
  return name.slice(0, end);
}
/** One line, no path, and nothing that shows an extension it does not have (U+202E writes backwards). */
const plainName = (name: string): string =>
  withoutEnd(sanitizeText(name).replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g, '').replace(/[\\/]/g, '_').trim());
const NAME_MAX = 200;
/** A long one is cut before its extension, which says what it is. */
export function cleanName(name: string): string {
  const plain = plainName(name);
  const letters = Array.from(plain);
  if (letters.length <= NAME_MAX) return plain;
  const end = /\.[^. ]{1,20}$/u.exec(plain)?.[0] ?? '';
  return plainName(letters.slice(0, NAME_MAX - Array.from(end).length).join('') + end);
}

type NamedFile = { filename: string; contentType: string; content: Buffer };
/** By its name, by the type its sender gives it, or by its bytes. The name as it was given, and as it is once it is cut. */
const runs = (extensions: ReadonlySet<string>, { filename, contentType, content }: NamedFile): boolean =>
  [plainName(filename), cleanName(filename)].some((name) => extensions.has(name.split('.').slice(1).at(-1)?.toLowerCase() ?? '')) || EXECUTABLE_TYPE.test(contentType.toLowerCase()) || isProgram(content);
/** SU-060, SU-081: by the longer list, in the conversations of support. */
export const isExecutable = (file: NamedFile): boolean => runs(EXECUTABLE_FROM_STRANGERS, file);

/** EM-076. Nothing is stored yet, so a refusal leaves nothing behind. */
export async function readAttachments(ctx: AppContext, database: EmailDatabaseRow, inputs: readonly AttachmentInput[]): Promise<ReadAttachment[]> {
  if (inputs.length === 0) return [];
  const wrong = (index: number, code: string, message: string) => apiError('validation_failed', message, [{ path: `attachments.${index}`, code, message }]);
  const ids = inputs.flatMap(({ mediaId }) => mediaId ?? []);
  const media = new Map((ids.length === 0 ? [] : await ctx.db.select().from(emailMedia).where(and(eq(emailMedia.emailDatabaseId, database.id), inArray(emailMedia.id, ids)))).map((row) => [row.id, row]));

  const files: { filename: string; contentType: string; content: Buffer }[] = [];
  let bytes = 0;
  for (const [index, input] of inputs.entries()) {
    let file: (typeof files)[number];
    if (input.mediaId !== undefined) {
      const row = media.get(input.mediaId);
      const content = row && (await readObject(ctx, row.storageKey));
      if (!content) throw apiError('not_found', `The file ${input.mediaId} does not exist in the library.`, [{ path: `attachments.${index}.mediaId`, code: 'not_found', message: 'That file does not exist.' }]);
      // The type is of what is stored; a name may be given for this message.
      file = { filename: cleanName(input.filename ?? row.filename), contentType: row.mediaType, content };
    } else {
      const text = input.content!.replace(/\s+/g, '');
      if (text === '' || text.length % 4 === 1 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) throw wrong(index, 'invalid_base64', 'The content of an attachment is its bytes in base64.');
      file = { filename: cleanName(input.filename!), contentType: input.contentType!.toLowerCase(), content: Buffer.from(text, 'base64') };
    }
    if (file.filename === '') throw wrong(index, 'invalid', 'Give the attachment a file name.');
    if (runs(EXECUTABLE, file)) {
      throw wrong(index, 'executable', `${file.filename} is a program or a script, which mail providers refuse. Send a link to it.`);
    }
    bytes += file.content.length;
    if (bytes > ATTACHMENTS_BYTES_MAX) throw apiError('payload_too_large', 'The attachments of a message hold at most 10 MB together, before they are encoded.', [{ path: 'attachments', code: 'too_big', message: 'At most 10 MB.' }]);
    files.push(file);
  }
  const read: ReadAttachment[] = [];
  for (const file of files) read.push({ ...file, scanStatus: (await ctx.scanner.scan(file.content, ctx.log)).status });
  return read;
}

/** Stores the files for a message to come. Tagged pending, they expire unless `bindAttachments` follows. */
export async function storeAttachments(ctx: AppContext, database: EmailDatabaseRow, messageId: string, files: readonly ReadAttachment[]): Promise<(typeof emailAttachments.$inferInsert)[]> {
  return Promise.all(files.map(async (file, position) => {
    const id = newId('attachment');
    const storageKey = `email/${database.id}/attachments/${messageId}/${id}`;
    await ctx.storage.putPending(storageKey, file.content, 'application/octet-stream');
    return { id, emailDatabaseId: database.id, messageId, position, filename: file.filename, contentType: file.contentType, bytes: file.content.length, storageKey, scanStatus: file.scanStatus };
  }));
}

/** In the transaction that queues the message. */
export async function bindAttachments(ctx: AppContext, tx: Db, rows: (typeof emailAttachments.$inferInsert)[]): Promise<void> {
  if (rows.length === 0) return;
  await tx.insert(emailAttachments).values(rows);
  await Promise.all(rows.map(({ storageKey }) => ctx.storage.markBound(storageKey)));
}

/** The files of a message, for a copy of it (EM-093). They were scanned when they came. */
export async function copyOfAttachments(ctx: AppContext, messageId: string): Promise<ReadAttachment[]> {
  const rows = await ctx.db.select().from(emailAttachments).where(eq(emailAttachments.messageId, messageId)).orderBy(asc(emailAttachments.position));
  return Promise.all(rows.map(async (row) => {
    const content = await readObject(ctx, row.storageKey);
    if (!content) throw apiError('not_found', `The attachment ${row.filename} is no longer there.`);
    return { filename: row.filename, contentType: row.contentType, content, scanStatus: row.scanStatus as ReadAttachment['scanStatus'] };
  }));
}

export const listAttachments = (db: Db, messageId: string) =>
  db.select({ filename: emailAttachments.filename, contentType: emailAttachments.contentType, bytes: emailAttachments.bytes }).from(emailAttachments).where(eq(emailAttachments.messageId, messageId)).orderBy(asc(emailAttachments.position));
