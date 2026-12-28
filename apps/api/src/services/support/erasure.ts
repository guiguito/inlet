import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { supportAttachments, supportBlocks, supportParticipants, type SupportDatabaseRow } from '../../db/schema.js';
import type { Principal } from '../access.js';
import { namesSql } from '../email/erasure.js';
import { readAddress } from '../email/suppressions.js';
import type { ErasureSubject } from '../erasure.js';
import type { TakenIds } from '../erasure-deletes.js';
import { recordSupportActivity } from './activity.js';
import { forgetClientLimits } from './client-limits.js';
import { participantsWith } from './lookup.js';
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

/**
 * What a support database is asked to erase. `installationIds`, beside a user ID: the installations that analytics knows as that
 * user's alone (AN-183). `before`: of a user ID erased at that time, whose installations are known only since the event store
 * answers (`eraseLinkedRecords`): what carries the ID itself went then, and what came since is of somebody new.
 */
export type SupportErasure = ErasureSubject & { installationIds?: string[]; before?: Date };

const userOf = (subject: SupportErasure): string | null => (subject.kind === 'user' && !subject.before ? subject.id : null);

/** How a conversation is theirs. `claimed`: by an ID or an address given without a proof (SU-035). `installation`: by one that is the user's alone, from before they signed in. */
type How = 'proven' | 'claimed' | 'installation';

/** Whose a participant is, by what was asked for, and what makes it sure. */
function identityOf(subject: ErasureSubject): { theirs: SQL; proven: SQL } {
  switch (subject.kind) {
    case 'user': return { theirs: eq(p.userId, subject.id), proven: sql`${p.userIdVerified}` };
    case 'installation': return { theirs: eq(p.installationId, subject.id), proven: sql`true` };
    case 'address': return { theirs: sql`lower(${p.email}) = ${readAddress(subject.id).key}`, proven: sql`${p.emailCertainty} in ('vouched', 'verified')` };
  }
}

/** Of one of the user's installations, and of nobody else's ID: a conversation that gives another user ID is that one's. One they signed in to since `before` is still from before it. */
function byInstallation({ id, installationIds = [], before }: SupportErasure): SQL {
  if (installationIds.length === 0) return sql`false`;
  return sql`(${p.installationId} = any(${texts(installationIds)}) and ${before ? sql`${p.createdAt} <= ${before.toISOString()}` : sql`true`}
    and not exists (select 1 from support_participants o where o.conversation_id = ${p.conversationId} and o.user_id <> ${id}))`;
}

/**
 * Every participant is asked, and not the requester alone: a merge leaves those of the other conversation, who are the same
 * person (SU-017). But for those a member added (SU-058): the conversation is somebody else's. None is ever left in a conversation that was merged into another.
 */
export async function conversationsWith(db: Db, databaseId: string, subject: SupportErasure): Promise<{ id: string; how: How }[]> {
  const { proven, ...identity } = identityOf(subject);
  const theirs = subject.before ? sql`false` : identity.theirs;
  return db
    .select({ id: p.conversationId, how: sql<How>`case when bool_or(${theirs} and ${proven}) then 'proven' when bool_or(${theirs}) then 'claimed' else 'installation' end` })
    .from(p)
    .where(and(eq(p.supportDatabaseId, databaseId), isNull(p.addedAt), or(theirs, byInstallation(subject))))
    .groupBy(p.conversationId)
    .orderBy(p.conversationId);
}

type Traces = {
  conversations: { id: string; how: How }[];
  /** Of an address: the user IDs that the backend gave with it, in a user token or in a request. They are the person's too, and are erased by themselves. */
  userIds: string[];
  /** Of an address somebody typed, or an installation: who else signed in there. It may be anybody (SU-035): they are named, and nothing of theirs is touched. */
  others: string[];
  /** Their devices, those they claimed by signing in included. One `stays` while another conversation, which does not carry what is erased, is read with it or by who claimed it. */
  devices: { id: string; stays: boolean }[];
};

/** Whether a conversation other than `ids` is read with the device `d`, or by who claimed it. */
const stillRead = (databaseId: string, ids: SQL) => sql`(
  exists (select 1 from support_participants o where o.support_database_id = ${databaseId} and o.device_id = d.id and o.conversation_id <> all(${ids}))
  or exists (select 1 from support_participants o where o.support_database_id = ${databaseId} and o.user_id = d.user_id and o.user_id_verified and o.conversation_id <> all(${ids})))`;

/** ponytail: the devices a user claimed are found by reading those of the database, which go after 30 days; an index on `user_id` if they become many. */
async function tracesOf(db: Db, databaseId: string, subject: SupportErasure): Promise<Traces> {
  const conversations = await conversationsWith(db, databaseId, subject);
  const ids = texts(conversations.map(({ id }) => id));
  const { theirs, proven } = identityOf(subject);
  const signedIn =
    subject.kind === 'user'
      ? []
      : await db
          .select({ id: sql<string>`${p.userId}`, given: subject.kind === 'address' ? sql<boolean>`bool_or(${theirs} and ${proven})` : sql<boolean>`false` })
          .from(p)
          .where(sql`${p.conversationId} = any(${ids}) and ${p.userIdVerified} and ${p.userId} is not null`)
          .groupBy(p.userId)
          .orderBy(p.userId);
  const userIds = signedIn.flatMap(({ id, given }) => (given ? [id] : []));
  const others = signedIn.flatMap(({ id, given }) => (given ? [] : [id]));
  const user = userOf(subject);
  const { rows: devices } = await db.execute<{ id: string; stays: boolean }>(sql`
    select d.id, ${stillRead(databaseId, ids)} as stays
      from support_devices d where d.support_database_id = ${databaseId}
       and (d.id in (select q.device_id from support_participants q where q.conversation_id = any(${ids})) or d.user_id = any(${texts(user === null ? userIds : [user])}))
     order by d.id`);
  return { conversations, userIds, others, devices };
}

const ownersOf = (databaseId: string, subject: SupportErasure, userIds: Iterable<string>, deviceIds: Iterable<string>): Owner[] => {
  const user = userOf(subject);
  return [...(user === null ? [] : [user]), ...userIds].map((id) => userOwner(databaseId, id)).concat([...deviceIds].map((id) => deviceOwner(databaseId, id)));
};
const unsentOf = (databaseId: string, owners: Owner[]) => sql`${a.supportDatabaseId} = ${databaseId} and ${a.entryId} is null and ${a.ownerKey} = any(${texts(owners.map(authorKey))})`;
/** The blocks on them, and those on anybody whose note holds the address or the installation ID that is erased: what a member wrote there would keep it. A user ID may be `1`, and is not looked for in a text. */
const blocksOn = (databaseId: string, subject: SupportErasure, owners: Owner[]) => {
  const address = subject.kind === 'address' ? sql`(${b.kind} = 'address' and ${b.value} = ${readAddress(subject.id).key})` : sql`false`;
  const of = (kind: Owner['kind']) => sql`(${b.kind} = ${kind} and ${b.value} = any(${texts(owners.flatMap((owner) => (owner.kind === kind ? [owner.id] : [])))}))`;
  const noted =
    subject.kind === 'address'
      ? sql`(${b.note} is not null and ${namesSql(sql`${b.note}`, [readAddress(subject.id).key])})`
      : subject.kind === 'installation'
        ? sql`coalesce(position(${subject.id.replaceAll('-', '')} in lower(replace(${b.note}, '-', ''))) > 0, false)`
        : sql`false`;
  return sql`${b.supportDatabaseId} = ${databaseId} and (${of('user')} or ${of('device')} or ${address} or ${noted})`;
};

/** Apart, of a user ID: those that say it without a proof, which somebody else may have written, and those known by an installation alone. */
const countsOf = (subject: SupportErasure, conversations: { how: How }[], rest: { images: number; devices: number; blocks: number }): Record<string, number> => {
  const by = (how: How) => conversations.filter((one) => one.how === how).length;
  return { ...(subject.kind === 'user' ? { conversations: by('proven'), claimedConversations: by('claimed'), installationConversations: by('installation') } : { conversations: conversations.length }), ...rest };
};

const NAMED = 20;
const few = (values: readonly (string | number)[]) => `${values.slice(0, NAMED).join(', ')}${values.length > NAMED ? ` and ${values.length - NAMED} more` : ''}`;

/**
 * SU-142: the conversations that stay and would show less beside them (SU-101): their requester, by whom the panel asks, has an ID
 * of a crash report, a submission or a contact that goes. By their numbers alone. What stays of the event store is not looked at: a
 * profile may lose events and is still there. A link to a crash group loses nothing, since an erasure deletes no group.
 */
async function losingContext(db: Db, databaseId: string, going: SQL, taken: TakenIds): Promise<number[]> {
  const ofSessions = await participantsWith(db, [databaseId], taken.sessionIds);
  const { rows } = await db.execute<{ number: number }>(sql`
    select c.number from ${p} cross join lateral (select number from support_conversations w where w.id = ${p.conversationId} limit 1) c
     where ${p.supportDatabaseId} = ${databaseId} and ${p.isRequester} and ${p.conversationId} <> all(${going})
       and (${p.installationId} = any(${texts(taken.installationIds)}) or ${p.userId} = any(${texts(taken.userIds)}) or ${p.id} = any(${texts(ofSessions)}) or lower(${p.email}) = any(${texts(taken.addresses)}))
     order by c.number`);
  return rows.map(({ number }) => number);
}

export async function countForErasure(db: Db, databaseId: string, subject: SupportErasure, taken: TakenIds, installationsKnown: boolean): Promise<{ counts: Record<string, number>; note: string | null; userIds: string[] }> {
  const { conversations, userIds, others: signedIn, devices } = await tracesOf(db, databaseId, subject);
  const ids = texts(conversations.map(({ id }) => id));
  const owners = ownersOf(databaseId, subject, userIds, devices.map(({ id }) => id));
  const images = await db.$count(a, sql`${a.entryId} in (select id from support_entries where conversation_id = any(${ids})) or (${unsentOf(databaseId, owners)})`);
  const blocks = await db.$count(b, blocksOn(databaseId, subject, owners));
  const counts = countsOf(subject, conversations, { images, devices: devices.filter(({ stays }) => !stays).length, blocks });

  const { rows: others } = await db.execute<{ number: number }>(sql`
    select distinct c.number from support_participants o join support_conversations c on c.id = o.conversation_id
     where o.support_database_id = ${databaseId} and o.device_id = any(${texts(devices.map(({ id }) => id))}) and o.conversation_id <> all(${ids}) order by c.number`);
  const losing = await losingContext(db, databaseId, ids, taken);
  const notes = [
    // AN-183: which installations are the user's alone, only the event store says.
    ...(installationsKnown ? [] : ['The event store does not answer, so the installations that are this user’s alone are not known: conversations may be missing from these counts and from what is said here.']),
    ...(counts.claimedConversations ? ['A conversation that only claims this user ID goes too, and somebody else may have written it.'] : []),
    ...(signedIn.length > 0
      ? [`Somebody in these conversations signed in as ${few(signedIn)}. It may be somebody else: ${subject.kind === 'address' ? 'they typed this address, and nothing proves that it is theirs' : 'an installation can be shared, and nothing proves whose it is'}. Do not erase that user ID on this basis alone.`]
      : []),
    ...(others.length > 0 ? [`The same device also wrote conversation${others.length === 1 ? '' : 's'} ${few(others.map(({ number }) => number))}, which do${others.length === 1 ? 'es' : ''} not carry it and stay${others.length === 1 ? 's' : ''}. Delete by hand what is this person’s.`] : []),
    ...(losing.length > 0 ? [`Conversation${losing.length === 1 ? '' : 's'} ${few(losing)} stay${losing.length === 1 ? 's' : ''} and would lose some of ${losing.length === 1 ? 'its' : 'their'} context: what this erasure takes in the crash, feedback, analytics and email databases carries an ID or an address of theirs.`] : []),
  ];
  return { counts, note: notes.length > 0 ? notes.join(' ') : null, userIds };
}

/**
 * In one transaction with the record of the erasure. The files are queued in it too. `forgetPerson` once it has committed.
 *
 * **What waits for it writes nothing.** A message, a note or an upload finds no conversation or no device; a first message or a
 * request sent again is refused or has its first answer (`lostDevice`, `once`). **What it waits for is found**: a message to a
 * closed conversation opens another one, with all that was known of the person (SU-013), so it looks until nothing is left,
 * and once more with the row of the database in hand, which every opening and every block takes.
 *
 * What begins after that is of somebody new, and so is what this could not know: a device that says nothing of the person and
 * is claimed by them at this moment was a stranger's when the erasure looked, and its claim is a new sign-in.
 *
 * Devices are locked before the conversations, as a message of theirs does. One seen only later is not waited for, or the two
 * could wait for each other: it stays with nothing in it, and `pruneUploads` ends it within a day or so.
 */
export async function eraseFromSupport(tx: Db, database: SupportDatabaseRow, subject: SupportErasure): Promise<{ counts: Record<string, number>; storageKeys: string[]; owners: Owner[] }> {
  const databaseId = database.id;
  await shareDatabase(tx, databaseId);
  const known = (await tracesOf(tx, databaseId, subject)).devices.map(({ id }) => id);
  await tx.execute(sql`select id from support_devices where id = any(${texts(known)}) order by id for update`);
  await lockWholeConversations(tx, databaseId);

  const conversations: { how: How }[] = [];
  const devices = new Set(known);
  const userIds = new Set<string>();
  const storageKeys: string[] = [];
  const owners: Owner[] = [];
  // ponytail: one after the other, a few milliseconds each. By sets if somebody ever has thousands.
  for (let last = false; ; ) {
    const found = await tracesOf(tx, databaseId, subject);
    for (const { id } of found.devices) devices.add(id);
    for (const id of found.userIds) userIds.add(id);
    for (const { id, how } of found.conversations) {
      const deleted = await deleteWholeIn(tx, databaseId, id);
      // No merge and no other deletion can run, and a merged one has no participant.
      if (!deleted) throw new Error('A conversation to erase was not there.');
      conversations.push({ how });
      storageKeys.push(...deleted.storageKeys);
      owners.push(...deleted.owners);
    }
    if (found.conversations.length > 0) continue;
    if (last) break;
    await tx.execute(sql`select id from support_databases where id = ${databaseId} for no key update`);
    last = true;
  }

  const theirs = ownersOf(databaseId, subject, userIds, devices);
  const { rows: unsent } = await tx.execute<{ storage_key: string }>(sql`
    with gone as (delete from ${a} where ${unsentOf(databaseId, theirs)} returning ${a.storageKey})
    insert into storage_purge_queue (storage_key) select storage_key from gone returning storage_key`);
  storageKeys.push(...unsent.map((row) => row.storage_key));
  const { rows: ended } = await tx.execute<{ id: string }>(sql`
    delete from support_devices where id in (select d.id from support_devices d where d.id = any(${texts([...devices])}) and not ${stillRead(databaseId, texts([]))} for update skip locked) returning id`);

  // The block holds. Its note goes, since it may name them, and what was erased is known only to who names it again. A user ID
  // that was not asked for, and a device that stays, are still in the block. A note about somebody else goes when it holds what is erased.
  const gone = new Set(ended.map(({ id }) => id));
  const blocks = await tx.select({ id: b.id, kind: b.kind, value: b.value }).from(b).where(blocksOn(databaseId, subject, theirs));
  for (const { id, kind, value } of blocks) {
    const erased = kind === 'device' ? gone.has(value) : kind === 'user' ? value === userOf(subject) : kind === 'address' && subject.kind === 'address' && value === readAddress(subject.id).key;
    await tx.update(b).set({ note: null, ...(erased && { value: erasedBlockValue(database.secret, value) }) }).where(eq(b.id, id));
  }

  return { counts: countsOf(subject, conversations, { images: storageKeys.length, devices: ended.length, blocks: blocks.length }), storageKeys, owners: [...owners, ...theirs] };
}

/** SU-134: that somebody was erased, and not who. Nothing for an erasure that found nothing. `principal` null: the worker, for one it completes. */
export async function recordErasure(tx: Db, databaseId: string, principal: Principal | null, counts: Record<string, number>): Promise<void> {
  if (Object.values(counts).every((count) => count === 0)) return;
  const conversations = counts.conversations! + (counts.claimedConversations ?? 0) + (counts.installationConversations ?? 0);
  await recordSupportActivity(tx, { databaseId, kind: 'person_erased', principal, details: { conversations } });
}

/** What memory holds under their ID: the answers they were given, their secrets' devices, what they counted toward the limits. */
export function forgetPerson(owners: Owner[]): void {
  for (const owner of owners) {
    forgetOwnerAnswers(owner);
    forgetClientLimits(listKey(owner));
    if (owner.kind === 'device') forgetDevice(owner.id);
  }
}
