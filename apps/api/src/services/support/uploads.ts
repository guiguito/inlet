import { and, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { newId, sanitizeText } from '@inlet/shared';
import type { ClientAttachment } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportAttachments, supportConversations, supportDevices, supportEntries, supportParticipants, type SupportAttachmentRow } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { processScreenshot } from '../../lib/images.js';
import { Storage } from '../../lib/storage.js';
import { requireSupportDatabase, type Principal, type SupportDatabaseAccess } from '../access.js';
import { cleanFilename } from '../email/media.js';
import { enqueuePurge } from '../purge.js';
import { countImage, imageWait, spend, tooMany } from './client-limits.js';
import { isOwn } from './client.js';
import { purgeMail } from './files.js';
import { listKey, type Owner } from './live.js';
import { authorKey, deviceOwner, holdDevice, newDevice, type SupportProof } from './proof.js';
import { attachmentNotFound, attachmentView, databaseNotFound, inDatabase, lockSoon, shareDatabase, UPLOAD_USABLE_MS } from './timeline.js';
import { refuseBlocked } from './triage.js';

/**
 * Images in conversations (SU-030, SU-031, SU-036, SU-038): uploaded first, then named by the entry that
 * takes them (`appendEntry`).
 *
 * **The file is stored before its row, and marked as kept after it.** A failure before the row leaves a
 * pending file, which the storage's own rule deletes; one after it leaves a row without an answer, which
 * `pruneUploads` deletes with its file. So an ID that was answered names a file that stays, and sending a
 * message touches no storage while it holds its conversation.
 */

const DAY_MS = 86_400_000;
const CLAIMED_MS = 30 * DAY_MS;
const PRUNE_BATCH = 1_000;
/** Less than its worker's ten minutes. */
const PRUNE_MS = 60_000;
/** A deletion waits for the writes under way, the longest of which is another deletion's or an erasure's. */
const DELETION_WAIT_MS = 15_000;

/** `support_attachments.owner_key` of what a member uploaded. A person's is their `authorKey`. */
export const memberKey = (userId: string): string => `m:${userId}`;

/** Checked, scanned and encoded as a feedback screenshot is, then stored; `own` says whose it is, in the transaction that writes the row. */
async function store<T extends { ownerKey: string }>(ctx: AppContext, databaseId: string, file: Buffer, name: string, declaredType: string, own: (tx: Db) => Promise<T>): Promise<T & { attachment: ClientAttachment }> {
  // Before anything decodes it, as for a screenshot (services/attachments.ts).
  await ctx.scanner.scan(file, ctx.log);
  const image = await processScreenshot(file);
  const id = newId('supportAttachment');
  const storageKey = Storage.keyFor(id);
  await ctx.storage.putPending(storageKey, image.data, image.storedMediaType);
  const attachment = { id, name: cleanFilename(name), storedType: image.storedMediaType, bytes: image.storedBytes, width: image.width, height: image.height };
  const owned = await ctx.db.transaction(async (tx) => {
    const result = await own(tx);
    await tx.insert(supportAttachments).values({
      ...attachment,
      supportDatabaseId: databaseId,
      ownerKey: result.ownerKey,
      declaredType: sanitizeText(declaredType).slice(0, 100),
      storageKey,
    });
    return result;
  });
  try {
    await ctx.storage.markBound(storageKey);
  } catch (error) {
    // The database was deleted since, and the file with it.
    if ((await ctx.db.$count(supportAttachments, eq(supportAttachments.id, id))) === 0) throw databaseNotFound();
    throw error;
  }
  return { ...owned, attachment: attachmentView(attachment) };
}

/** Whether a conversation of theirs is in the inbox: neither filtered nor merged into another. */
async function isInInbox(db: Db, owner: Owner): Promise<boolean> {
  const c = supportConversations;
  const p = supportParticipants;
  const rows = await db
    .select({ id: c.id })
    .from(p)
    .innerJoin(c, eq(c.id, p.conversationId))
    .where(and(isOwn(owner), isNull(c.filteredReason), isNull(c.mergedInto)))
    .limit(1);
  return rows.length > 0;
}

/**
 * SU-041, SU-064: whether this image may be sent, asked before it is read. What is sent without a user
 * token is bounded for the database, since the key is public; somebody the team is talking with is not
 * refused for what others send.
 */
export async function admitUpload(ctx: AppContext, { database, owner, user }: SupportProof, address: string | null): Promise<void> {
  if (owner) await refuseBlocked(ctx.db, owner);
  const shared = !user && !ctx.env.INLET_DISABLE_RATE_LIMITS;
  if (shared) {
    const wait = imageWait(database.id, address, ctx.env.limits, ctx.now());
    if (wait !== null && !(owner && (await isInInbox(ctx.db, owner)))) throw tooMany('Too many images are being sent at the moment. The text can still be sent.', wait);
  }
  if (owner) spend(ctx, listKey(owner), 'upload');
  if (shared) countImage(database.id, ctx.now());
}

/** With the key alone it makes the device whose secret the first message is then sent with (SU-031). */
export async function uploadForPerson(ctx: AppContext, proof: SupportProof, file: Buffer, name: string, declaredType: string): Promise<{ attachment: ClientAttachment; participantSecret: string | null }> {
  const databaseId = proof.database.id;
  const { attachment, participantSecret } = await store(ctx, databaseId, file, name, declaredType, async (tx) => {
    const { owner } = proof;
    // A claim waits for this, or the image would stay with a device that is no more.
    if (owner?.kind === 'device') await holdDevice(tx, owner);
    else await shareDatabase(tx, databaseId);
    if (owner) return { ownerKey: authorKey(owner), participantSecret: null };
    const { id, secret } = await newDevice(tx, databaseId);
    const device = deviceOwner(databaseId, id);
    // `admitUpload` had nobody to count it for.
    spend(ctx, listKey(device), 'upload');
    return { ownerKey: authorKey(device), participantSecret: secret };
  });
  return { attachment, participantSecret };
}

/** For a reply or a note. The caller has checked that the member may write one. */
export async function uploadForTeam(ctx: AppContext, { database }: Pick<SupportDatabaseAccess, 'database'>, userId: string, file: Buffer, name: string, declaredType = ''): Promise<ClientAttachment> {
  const { attachment } = await store(ctx, database.id, file, name, declaredType, async (tx) => {
    await shareDatabase(tx, database.id);
    return { ownerKey: memberKey(userId) };
  });
  return attachment;
}

/** An image its owner takes back before sending it. The database too: one user ID may be known in several. */
export async function discardUpload(ctx: AppContext, databaseId: string, ownerKey: string, id: string): Promise<void> {
  const a = supportAttachments;
  await inDatabase(ctx, databaseId, async (tx) => {
    const [row] = await tx
      .delete(a)
      .where(and(eq(a.id, id), eq(a.supportDatabaseId, databaseId), eq(a.ownerKey, ownerKey), isNull(a.entryId)))
      .returning({ storageKey: a.storageKey });
    if (!row) throw attachmentNotFound();
    await enqueuePurge(tx, [row.storageKey]);
  });
}

/**
 * SU-038: an image of an entry, for the team; or for the requester, when it is of an entry they can
 * read (SU-039). Everything else is one answer, and an image not sent yet is nobody's to read.
 */
export async function attachmentFor(ctx: AppContext, reader: { proof: SupportProof } | { principal: Principal }, id: string): Promise<SupportAttachmentRow> {
  const a = supportAttachments;
  if ('principal' in reader) {
    const [row] = await ctx.db.select().from(a).where(and(eq(a.id, id), isNotNull(a.entryId)));
    if (!row) throw attachmentNotFound();
    await requireSupportDatabase(ctx.db, reader.principal, row.supportDatabaseId, 'viewer').catch((error: unknown) => {
      throw error instanceof ApiError ? attachmentNotFound() : error;
    });
    return row;
  }
  const { owner } = reader.proof;
  if (!owner) throw attachmentNotFound();
  const [found] = await ctx.db
    .select({ attachment: a })
    .from(a)
    .innerJoin(supportEntries, eq(supportEntries.id, a.entryId))
    .innerJoin(supportParticipants, eq(supportParticipants.conversationId, supportEntries.conversationId))
    // Only what a person may see has a client position: neither a note nor a reply on its way.
    .where(and(eq(a.id, id), isNotNull(supportEntries.clientPosition), isOwn(owner)))
    .limit(1);
  if (!found) throw attachmentNotFound();
  return found.attachment;
}

/**
 * Called in the transaction that deletes the databases `databaseIds` yields, before the delete (SU-004,
 * FD-005). They are locked first: an upload under way has its row here, or finds no database and leaves
 * a pending file.
 */
export async function purgeSupportFiles(tx: Db, databaseIds: SQL): Promise<void> {
  await lockSoon(tx, sql`select id from support_databases where id in (${databaseIds}) order by id for update`, DELETION_WAIT_MS);
  await tx.execute(sql`insert into storage_purge_queue (storage_key) select storage_key from support_attachments where support_database_id in (${databaseIds})`);
  await purgeMail(tx, sql`select id from support_entries where support_database_id in (${databaseIds})`, databaseIds);
}

/**
 * Section 7.1: removes the images no entry took within the hour and queues their files, then the devices
 * of more than a day that opened nothing (SU-031). Returns how many rows went.
 *
 * A claimed device goes after 30 days: it owns nothing any more, and its row holds a user ID. Until then it lets its user
 * repeat the claim, with an application that does not know yet that the first one succeeded.
 *
 * A thousand of each at a time, until fewer come: one address may make 864,000 devices a day (SU-041).
 *
 * ponytail: for a minute a run, and the devices that wrote are read again each time; a mark on the device if they become many.
 */
export async function pruneUploads(ctx: AppContext, now: Date): Promise<number> {
  const end = Date.now() + PRUNE_MS;
  let gone = 0;
  for (let more = true; more && Date.now() < end; ) {
    const counts = await pruneBatch(ctx, now);
    gone += counts.reduce((sum, count) => sum + count, 0);
    more = counts.some((count) => count >= PRUNE_BATCH);
  }
  return gone;
}

async function pruneBatch(ctx: AppContext, now: Date): Promise<number[]> {
  const before = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const { rowCount } = await ctx.db.execute(sql`
    with unused as materialized (
      select id from support_attachments where entry_id is null and created_at < ${before(UPLOAD_USABLE_MS)}
       order by created_at limit ${PRUNE_BATCH} for update skip locked
    ), gone as (
      delete from support_attachments where id in (select id from unused) returning storage_key
    )
    insert into storage_purge_queue (storage_key) select storage_key from gone`);

  const { rowCount: claimed } = await ctx.db.execute(sql`
    delete from support_devices where id in (select id from support_devices where claimed_at < ${before(CLAIMED_MS)} limit ${PRUNE_BATCH} for update skip locked)`);

  const d = supportDevices;
  const idle = sql`not exists (select 1 from support_participants p where p.support_database_id = support_devices.support_database_id and p.device_id = support_devices.id)
    and not exists (select 1 from support_attachments a where a.support_database_id = support_devices.support_database_id and a.owner_key = 'd:' || support_devices.id)`;
  const devices = await ctx.db.transaction(async (tx) => {
    const held = await tx
      .select({ id: d.id })
      .from(d)
      .where(and(isNull(d.claimedAt), sql`${d.createdAt} < ${before(DAY_MS)}`, idle))
      .limit(PRUNE_BATCH)
      .for('update', { skipLocked: true });
    if (held.length === 0) return 0;
    // Asked again now that nobody writes as them (`holdDevice`): one may have opened its first conversation since the first look.
    const gone = await tx.delete(d).where(and(inArray(d.id, held.map(({ id }) => id)), idle)).returning({ id: d.id });
    return gone.length;
  });
  return [rowCount ?? 0, claimed ?? 0, devices];
}
