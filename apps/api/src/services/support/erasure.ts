import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { supportAttachments, supportBlocks, supportParticipants, type SupportDatabaseRow } from '../../db/schema.js';
import { readAddress } from '../email/suppressions.js';
import type { ErasureSubject } from '../erasure.js';
import { forgetClientLimits } from './client-limits.js';
import { forgetOwnerAnswers, listKey, type Owner } from './live.js';
import { authorKey, deviceOwner, erasedBlockValue, forgetDevice, userOwner } from './proof.js';
import { lockWholeConversations, shareDatabase } from './timeline.js';
import { deleteWholeIn } from './triage.js';

/**
 * The project's erasure in a support database (SU-142, Foundations FD-033): by a user ID, an installation ID or an address.
 *
 * The conversations they are in go whole, with everything that hangs from them by cascade: participants, entries, files, tags,
 * drafts, proposals, mentions, read markers, idempotency keys and announcements. What no conversation holds is looked for
 * apart: their devices, the images they had not sent, and the blocks on them, which stay as a keyed hash.
 *
 * What a later piece stores about a person is added here and to `support-erasure.test.ts`, which looks for them in every
 * column of every table.
 */

const p = supportParticipants;
const a = supportAttachments;
const b = supportBlocks;
const texts = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;

/** Whose a participant is. `proven`: what makes it sure, where somebody else may have given the same (SU-035). */
function identityOf(subject: ErasureSubject): { theirs: SQL; proven: SQL } {
  switch (subject.kind) {
    case 'user': return { theirs: eq(p.userId, subject.id), proven: sql`${p.userIdVerified}` };
    case 'installation': return { theirs: eq(p.installationId, subject.id), proven: sql`true` };
    case 'address': return { theirs: sql`lower(${p.email}) = ${readAddress(subject.id).key}`, proven: sql`${p.emailCertainty} = 'vouched'` };
  }
}

/**
 * Every participant is asked, and not the requester alone: a merge leaves those of the other conversation, who are the same
 * person (SU-017). None is ever left in a conversation that was merged into another.
 */
export async function conversationsWith(db: Db, databaseId: string, subject: ErasureSubject): Promise<{ id: string; claimed: boolean }[]> {
  const { theirs, proven } = identityOf(subject);
  return db
    .select({ id: p.conversationId, claimed: sql<boolean>`not bool_or(${proven})` })
    .from(p)
    .where(and(eq(p.supportDatabaseId, databaseId), theirs))
    .groupBy(p.conversationId)
    .orderBy(p.conversationId);
}

type Traces = {
  conversations: { id: string; claimed: boolean }[];
  /** Their devices. One `stays` while another conversation, which does not carry the ID, can be read with it alone. */
  devices: { id: string; stays: boolean }[];
};

/** ponytail: the devices a user claimed are found by reading those of the database; an index on `user_id` if they become many. */
async function tracesOf(db: Db, databaseId: string, subject: ErasureSubject): Promise<Traces> {
  const conversations = await conversationsWith(db, databaseId, subject);
  const ids = texts(conversations.map(({ id }) => id));
  const { rows: devices } = await db.execute<{ id: string; stays: boolean }>(sql`
    select d.id, exists (select 1 from support_participants o where o.support_database_id = ${databaseId} and o.device_id = d.id and o.conversation_id <> all(${ids})) as stays
      from support_devices d where d.support_database_id = ${databaseId}
       and (d.id in (select q.device_id from support_participants q where q.conversation_id = any(${ids})) or ${subject.kind === 'user' ? sql`d.user_id = ${subject.id}` : sql`false`})
     order by d.id`);
  return { conversations, devices };
}

const ownersOf = (databaseId: string, subject: ErasureSubject, deviceIds: string[]): Owner[] => [...(subject.kind === 'user' ? [userOwner(databaseId, subject.id)] : []), ...deviceIds.map((id) => deviceOwner(databaseId, id))];
const unsentOf = (databaseId: string, owners: Owner[]) => sql`${a.supportDatabaseId} = ${databaseId} and ${a.entryId} is null and ${a.ownerKey} = any(${texts(owners.map(authorKey))})`;
const blocksOn = (databaseId: string, owners: Owner[]) => {
  const of = (kind: Owner['kind']) => sql`(${b.kind} = ${kind} and ${b.value} = any(${texts(owners.flatMap((owner) => (owner.kind === kind ? [owner.id] : [])))}))`;
  return sql`${b.supportDatabaseId} = ${databaseId} and (${of('user')} or ${of('device')})`;
};

/** `claimedConversations` of a user ID only: those that say it without a proof, which somebody else may have written. */
const countsOf = (subject: ErasureSubject, conversations: { claimed: boolean }[], rest: { images: number; devices: number; blocks: number }): Record<string, number> => {
  const claimed = conversations.filter((one) => one.claimed).length;
  return { ...(subject.kind === 'user' ? { conversations: conversations.length - claimed, claimedConversations: claimed } : { conversations: conversations.length }), ...rest };
};

const NAMED = 20;

export async function countForErasure(db: Db, databaseId: string, subject: ErasureSubject): Promise<{ counts: Record<string, number>; note: string | null }> {
  const { conversations, devices } = await tracesOf(db, databaseId, subject);
  const ids = texts(conversations.map(({ id }) => id));
  const ending = devices.flatMap(({ id, stays }) => (stays ? [] : [id]));
  const images = await db.$count(a, sql`${a.entryId} in (select id from support_entries where conversation_id = any(${ids})) or (${unsentOf(databaseId, ownersOf(databaseId, subject, devices.map(({ id }) => id)))})`);
  const blocks = await db.$count(b, blocksOn(databaseId, ownersOf(databaseId, subject, ending)));
  const counts = countsOf(subject, conversations, { images, devices: ending.length, blocks });

  const { rows: others } = await db.execute<{ number: number }>(sql`
    select distinct c.number from support_participants o join support_conversations c on c.id = o.conversation_id
     where o.support_database_id = ${databaseId} and o.device_id = any(${texts(devices.map(({ id }) => id))}) and o.conversation_id <> all(${ids}) order by c.number`);
  const named = others.slice(0, NAMED).map(({ number }) => number).join(', ');
  const notes = [
    ...(counts.claimedConversations ? ['A conversation that only claims this user ID goes too, and somebody else may have written it.'] : []),
    ...(others.length > 0 ? [`The same device also wrote conversation${others.length === 1 ? '' : 's'} ${named}${others.length > NAMED ? ` and ${others.length - NAMED} more` : ''}, which do${others.length === 1 ? 'es' : ''} not carry it and stay${others.length === 1 ? 's' : ''}. Delete by hand what is this person’s.`] : []),
  ];
  return { counts, note: notes.length > 0 ? notes.join(' ') : null };
}

/**
 * In one transaction with the record of the erasure. The files are queued in it too. `forgetPerson` once it has committed.
 *
 * **Nothing that is under way leaves a trace.** A message waits for the erasure and finds no conversation, or the erasure waits
 * for it and looks again: a message to a closed conversation opens another one, with all that was known of the person (SU-013).
 * So it looks until nothing is left, and once more with the row of the database in hand, which every opening and every block takes.
 * What begins after that is of somebody new.
 *
 * Devices are locked before the conversations, as a message of theirs does. One seen only later is not waited for, or the two
 * could wait for each other: it stays with nothing in it, and `pruneUploads` ends it within a day or so.
 */
export async function eraseFromSupport(tx: Db, database: SupportDatabaseRow, subject: ErasureSubject): Promise<{ counts: Record<string, number>; storageKeys: string[]; owners: Owner[] }> {
  const databaseId = database.id;
  await shareDatabase(tx, databaseId);
  const known = (await tracesOf(tx, databaseId, subject)).devices.map(({ id }) => id);
  await tx.execute(sql`select id from support_devices where id = any(${texts(known)}) order by id for update`);
  await lockWholeConversations(tx, databaseId);

  const conversations: { claimed: boolean }[] = [];
  const devices = new Set(known);
  const storageKeys: string[] = [];
  const owners: Owner[] = [];
  // ponytail: one after the other, a few milliseconds each. By sets if somebody ever has thousands.
  for (let last = false; ; ) {
    const found = await tracesOf(tx, databaseId, subject);
    for (const { id } of found.devices) devices.add(id);
    for (const { id, claimed } of found.conversations) {
      const deleted = await deleteWholeIn(tx, databaseId, id);
      // No merge and no other deletion can run, and a merged one has no participant.
      if (!deleted) throw new Error('A conversation to erase was not there.');
      conversations.push({ claimed });
      storageKeys.push(...deleted.storageKeys);
      owners.push(...deleted.owners);
    }
    if (found.conversations.length > 0) continue;
    if (last) break;
    await tx.execute(sql`select id from support_databases where id = ${databaseId} for no key update`);
    last = true;
  }

  const theirs = ownersOf(databaseId, subject, [...devices]);
  const { rows: unsent } = await tx.execute<{ storage_key: string }>(sql`
    with gone as (delete from ${a} where ${unsentOf(databaseId, theirs)} returning ${a.storageKey})
    insert into storage_purge_queue (storage_key) select storage_key from gone returning storage_key`);
  storageKeys.push(...unsent.map((row) => row.storage_key));
  const { rows: ended } = await tx.execute<{ id: string }>(sql`
    delete from support_devices where id in (
      select d.id from support_devices d where d.id = any(${texts([...devices])})
         and not exists (select 1 from support_participants o where o.support_database_id = ${databaseId} and o.device_id = d.id) for update skip locked) returning id`);

  // The block holds, and whom it names is known only to who names them again. Its note may name them too.
  const blocks = await tx.select({ id: b.id, value: b.value }).from(b).where(blocksOn(databaseId, ownersOf(databaseId, subject, ended.map(({ id }) => id))));
  for (const { id, value } of blocks) await tx.update(b).set({ value: erasedBlockValue(database.secret, value), note: null }).where(eq(b.id, id));

  return { counts: countsOf(subject, conversations, { images: storageKeys.length, devices: ended.length, blocks: blocks.length }), storageKeys, owners: [...owners, ...theirs] };
}

/** What memory holds under their ID: the answers they were given, their secrets' devices, what they counted toward the limits. */
export function forgetPerson(owners: Owner[]): void {
  for (const owner of owners) {
    forgetOwnerAnswers(owner);
    forgetClientLimits(listKey(owner));
    if (owner.kind === 'device') forgetDevice(owner.id);
  }
}
