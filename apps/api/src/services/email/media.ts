import { and, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { newId, sanitizeText } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailMedia, type EmailDatabaseRow } from '../../db/schema.js';
import { randomToken } from '../../lib/crypto.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { enqueuePurge } from '../purge.js';
import { lockEmailDatabase } from './databases.js';
import { processMedia } from './media-images.js';
import { emailPublicUrl } from './public-url.js';
import { readCursor, writeCursor } from './suppressions.js';

/** The media library (EM-430 to EM-433), and its files as the public route serves them. */

type MediaRow = typeof emailMedia.$inferSelect;

const notFound = () => apiError('not_found', 'That file does not exist.');

export const mediaView = (ctx: AppContext, database: EmailDatabaseRow, row: MediaRow) => ({
  id: row.id,
  url: emailPublicUrl(ctx, database, `/m/${row.publicKey}`),
  filename: row.filename,
  mediaType: row.mediaType,
  bytes: row.bytes,
  width: row.width,
  height: row.height,
  alternativeText: row.alternativeText,
  createdAt: row.createdAt,
});

/** A label for people, never a path or a header. */
export const cleanFilename = (name: string): string => Array.from(sanitizeText(name).replace(/[\u0000-\u001F\u007F]+/g, ' ').trim()).slice(0, 200).join('').trim() || 'image';

/**
 * EM-430. Scanned as it came, then stored as our encoder wrote it. The object is tagged pending until
 * its row is about to commit, as an attachment's is: a failure in between leaves bytes that expire.
 * The insert takes a lock on the database that its deletion waits for, so the file is either in the
 * purge of that deletion or refused here.
 */
export async function uploadMedia(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, file: { source: Buffer; filename: string; alternativeText: string }) {
  const scan = await ctx.scanner.scan(file.source, ctx.log);
  const image = await processMedia(file.source);
  const id = newId('emailMedia');
  const storageKey = `email/${database.id}/media/${id}.${image.mediaType.slice('image/'.length)}`;
  const actor = actorOf(principal);
  await ctx.storage.putPending(storageKey, image.data, image.mediaType);
  const row = await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id);
    const [created] = await tx
      .insert(emailMedia)
      .values({
        id,
        emailDatabaseId: database.id,
        // 256 bits: who was not given the address cannot find it (EM-431).
        publicKey: randomToken(),
        storageKey,
        filename: cleanFilename(file.filename),
        mediaType: image.mediaType,
        bytes: image.data.length,
        width: image.width,
        height: image.height,
        alternativeText: file.alternativeText,
        scanStatus: scan.status,
        actorUserId: actor.userId,
        actorCredentialId: actor.credentialId,
      })
      .returning();
    await ctx.storage.markBound(storageKey);
    return created!;
  });
  return mediaView(ctx, database, row);
}

async function find(db: Db, databaseId: string, mediaId: string): Promise<MediaRow> {
  const [row] = await db.select().from(emailMedia).where(and(eq(emailMedia.id, mediaId), eq(emailMedia.emailDatabaseId, databaseId))).limit(1);
  if (!row) throw notFound();
  return row;
}

// --- Reading --------------------------------------------------------------------------------

/** Newest first, a page at a time; `query` searches file names and alternative texts. */
export async function listMedia(ctx: AppContext, database: EmailDatabaseRow, page: { query?: string | undefined; cursor?: string | undefined; limit: number }) {
  const after = readCursor(page.cursor, 2);
  const pattern = page.query && `%${page.query.replace(/[\\%_]/g, '\\$&')}%`;
  const rows = await ctx.db
    .select({ media: emailMedia, at: sql<string>`${emailMedia.createdAt}::text` })
    .from(emailMedia)
    .where(and(
      eq(emailMedia.emailDatabaseId, database.id),
      pattern ? or(ilike(emailMedia.filename, pattern), ilike(emailMedia.alternativeText, pattern)) : undefined,
      after && sql`(${emailMedia.createdAt}, ${emailMedia.id}) < (${after[0]}::timestamptz, ${after[1]})`,
    ))
    .orderBy(desc(emailMedia.createdAt), desc(emailMedia.id))
    .limit(page.limit + 1);
  const shown = rows.slice(0, page.limit);
  const last = shown.at(-1);
  return { media: shown.map(({ media }) => mediaView(ctx, database, media)), nextCursor: rows.length > page.limit && last ? writeCursor(last.at, last.media.id) : null };
}

export type MediaUse = { kind: 'template' | 'brand' | 'list' | 'issue' | 'campaign'; id: string; name: string; where: string };

/**
 * EM-432: where a file is used, found by its key, which stands in every address of it. `sent` when a
 * content version that shows it, whatever became of its template, was made for something that sent: it has
 * messages, or counters, which stay when retention took its messages (EM-103, EM-140).
 *
 * ponytail: reads the content of the whole database as text, for one file at a time. Thousands of
 * versions would ask for a table of uses written with each save. Content given in the request of one
 * message is not searched: it is in the message table, which no index makes searchable.
 */
async function usesOf(db: Db, databaseId: string, row: MediaRow): Promise<{ usedIn: MediaUse[]; sent: boolean }> {
  const { publicKey: key, id } = row;
  const uses = await db.execute<MediaUse>(sql`
    select 'template' as kind, t.id, t.name, 'draft' as "where" from email_templates t
      where t.email_database_id = ${databaseId} and strpos(t.draft::text, ${key}) > 0
    union all
    select 'template', t.id, t.name, case when v.number = t.published_version then 'published version ' else 'version ' end || v.number
      from email_template_versions v join email_templates t on t.id = v.template_id
      where t.email_database_id = ${databaseId} and strpos(v.content::text, ${key}) > 0
    union all
    select 'brand', b.id, b.name, concat_ws(' and ', case when b.logo_media_id = ${id} then 'logo' end, case when b.icon_media_id = ${id} then 'icon' end)
      from email_brands b where b.email_database_id = ${databaseId} and (b.logo_media_id = ${id} or b.icon_media_id = ${id})
    union all
    select 'list', l.id, l.name, u."where" from email_lists l cross join lateral (values ('confirmation message', l.confirmation_draft, l.confirmation_version_id), ('welcome message', l.welcome_draft, l.welcome_version_id)) u ("where", draft, version_id)
      left join email_content_versions c on c.id = u.version_id
      where l.email_database_id = ${databaseId} and (strpos(u.draft::text, ${key}) > 0 or strpos(c.compiled::text, ${key}) > 0)
    union all
    select s.kind::text, s.id, s.name, u."where" from email_sendings s cross join lateral (values ('draft', s.draft::text), ('version that is sent', s.version::text), ('web page', s.web::text)) u ("where", content)
      where s.email_database_id = ${databaseId} and strpos(u.content, ${key}) > 0
    order by 1 desc, 3, 2, 4`);
  const sent = await db.execute(sql`
    select 1 from email_content_versions c
    where c.email_database_id = ${databaseId} and strpos(c.compiled::text, ${key}) > 0
      and (exists (select 1 from email_counters k where k.email_database_id = ${databaseId} and k.sending_id = c.sending_id)
        or exists (select 1 from email_messages m where m.sending_id = c.sending_id and m.email_database_id = ${databaseId}))
    limit 1`);
  return { usedIn: uses.rows, sent: sent.rows.length > 0 };
}

const SENT_WARNING = 'Messages already sent show this file. Deleting it makes it disappear from them, for everyone who opens them again.';

export async function readMedia(ctx: AppContext, database: EmailDatabaseRow, mediaId: string) {
  const row = await find(ctx.db, database.id, mediaId);
  const { usedIn, sent } = await usesOf(ctx.db, database.id, row);
  return { ...mediaView(ctx, database, row), usedIn, sent, warning: sent ? SENT_WARNING : null };
}

export async function updateMedia(ctx: AppContext, database: EmailDatabaseRow, mediaId: string, patch: { filename?: string | undefined; alternativeText?: string | undefined }) {
  const [row] = await ctx.db
    .update(emailMedia)
    .set({ ...(patch.filename === undefined ? {} : { filename: cleanFilename(patch.filename) }), ...(patch.alternativeText === undefined ? {} : { alternativeText: patch.alternativeText }) })
    .where(and(eq(emailMedia.id, mediaId), eq(emailMedia.emailDatabaseId, database.id)))
    .returning();
  if (!row) throw notFound();
  return mediaView(ctx, database, row);
}

/** EM-432. The address answers 404 at once, and the purge worker deletes the bytes. A brand loses its logo by the foreign key. */
export async function deleteMedia(ctx: AppContext, database: EmailDatabaseRow, mediaId: string, confirm: string | undefined): Promise<void> {
  const row = await find(ctx.db, database.id, mediaId);
  if (confirm?.trim() !== row.filename && (await usesOf(ctx.db, database.id, row)).sent) {
    throw apiError('confirmation_mismatch', `${SENT_WARNING} To delete it, pass its file name, "${row.filename}", as confirm.`);
  }
  await ctx.db.transaction(async (tx) => {
    const deleted = await tx.delete(emailMedia).where(eq(emailMedia.id, row.id)).returning({ storageKey: emailMedia.storageKey });
    await enqueuePurge(tx, deleted.map(({ storageKey }) => storageKey));
  });
}

// --- Serving --------------------------------------------------------------------------------

/** What a mail client is given, or null. Only the three types the encoder writes are ever served. */
export async function openMedia(ctx: AppContext, key: string) {
  if (!/^[\w-]{43}$/.test(key)) return null;
  const [row] = await ctx.db.select({ storageKey: emailMedia.storageKey, mediaType: emailMedia.mediaType }).from(emailMedia).where(eq(emailMedia.publicKey, key)).limit(1);
  if (!row || !/^image\/(?:png|jpeg|gif)$/.test(row.mediaType)) return null;
  const object = await ctx.storage.get(row.storageKey);
  return object && { ...object, contentType: row.mediaType };
}
