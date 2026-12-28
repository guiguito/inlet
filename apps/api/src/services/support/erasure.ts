import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../db/index.js';
import { supportAttachments, supportBlocks, supportParticipants, type SupportDatabaseRow } from '../../db/schema.js';
import type { Principal } from '../access.js';
import { eraseReceivedMail, namesSql, type ReceivedMail } from '../email/erasure.js';
import { readAddress } from '../email/suppressions.js';
import type { ErasureSubject } from '../erasure.js';
import type { TakenIds } from '../erasure-deletes.js';
import { recordSupportActivity } from './activity.js';
import { forgetClientLimits } from './client-limits.js';
import { conversationsBeside, emailsOf, emailsTo, holdEmailDatabases, mailToForget, namesWith, takeOut, traceIn, type Trace } from './forgotten-mail.js';
import { participantsWith } from './lookup.js';
import { forgetOwnerAnswers, listKey, type Owner } from './live.js';
import { authorKey, deviceOwner, erasedBlockValue, forgetDevice, userOwner } from './proof.js';
import { forgetWishesOf } from './submissions.js';
import { lockForDeletion, lockWholeConversations, shareDatabase } from './timeline.js';
import { dropWhole, purgeWhole, readersOf } from './triage.js';
import { forgetDeliveriesAbout } from './webhook-events.js';

/**
 * The project's erasure in a support database (SU-142, Foundations FD-033): by a user ID, an installation ID or an address.
 *
 * The conversations they are in go whole, with everything that hangs from them by cascade: participants, entries, files, tags,
 * drafts, proposals, mentions, read markers, idempotency keys and announcements, and the deliveries of webhooks with them (`dropWhole`). What no conversation holds is looked for
 * apart: their devices, the images they had not sent, and the blocks on them, which stay as a keyed hash.
 *
 * An address may have taken part in conversations of others, which stay: what came from it and what names it are taken out of them
 * (forgotten-mail.ts), and so is everything of either in the ledger of what arrived and in the log of what was sent.
 *
 * What a later piece stores about a person is added here and to `support-erasure.test.ts`, or `support-mail-erasure.test.ts` for mail, which look
 * for them in every column of every table.
 */

const p = supportParticipants;
const a = supportAttachments;
const b = supportBlocks;
const addressOf = (subject: ErasureSubject): string | null => (subject.kind === 'address' ? readAddress(subject.id).key : null);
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

/** Apart, of a user ID: those that say it without a proof, which somebody else may have written, and those known by an installation alone. Of an address, those of others that it is taken out of. */
const countsOf = (subject: SupportErasure, conversations: How[], beside: number, rest: { images: number; devices: number; blocks: number }): Record<string, number> => {
  const by = (how: How) => conversations.filter((one) => one === how).length;
  return {
    ...(subject.kind === 'user' ? { conversations: by('proven'), claimedConversations: by('claimed'), installationConversations: by('installation') } : { conversations: conversations.length }),
    ...(subject.kind === 'address' && { otherConversations: beside }), ...rest,
  };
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
  const key = addressOf(subject);
  const besideIds = key === null ? [] : await conversationsBeside(db, databaseId, key, conversations.map(({ id }) => id));
  const traces: Trace[] = [];
  const names = besideIds.length === 0 ? [] : await namesWith(db, databaseId, key!);
  for (const id of besideIds) traces.push(await traceIn(db, id, key!, names));
  const images = await db.$count(a, sql`${a.entryId} in (select id from support_entries where conversation_id = any(${ids})) or ${a.entryId} = any(${texts(traces.flatMap(({ entryIds }) => entryIds))}) or (${unsentOf(databaseId, owners)})`);
  const blocks = await db.$count(b, blocksOn(databaseId, subject, owners));
  const { rows: beside } = await db.execute<{ number: number }>(sql`select number from support_conversations where id = any(${texts(besideIds)}) order by number`);
  const counts = countsOf(subject, conversations.map(({ how }) => how), besideIds.length, { images, devices: devices.filter(({ stays }) => !stays).length, blocks });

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
    ...(beside.length > 0
      ? [`Conversation${beside.length === 1 ? ' ' : 's '}${few(beside.map(({ number }) => number))} ${beside.length === 1 ? 'is' : 'are'} somebody else’s, and stay${beside.length === 1 ? 's' : ''}: this address took part, or stands in copy. It is taken out of ${beside.length === 1 ? 'it' : 'them'} with what it wrote, its files included, and what the mail of others quotes of it.`]
      : []),
    ...(others.length > 0 ? [`The same device also wrote conversation${others.length === 1 ? '' : 's'} ${few(others.map(({ number }) => number))}, which do${others.length === 1 ? 'es' : ''} not carry it and stay${others.length === 1 ? 's' : ''}. Delete by hand what is this person’s.`] : []),
    ...(losing.length > 0 ? [`Conversation${losing.length === 1 ? '' : 's'} ${few(losing)} stay${losing.length === 1 ? 's' : ''} and would lose some of ${losing.length === 1 ? 'its' : 'their'} context: what this erasure takes in the crash, feedback, analytics and email databases carries an ID or an address of theirs.`] : []),
  ];
  return { counts, note: notes.length > 0 ? notes.join(' ') : null, userIds };
}

type Asked = { database: SupportDatabaseRow; subject: SupportErasure };
/** What an erasure takes from one support database, all of it held. */
export type HeldErasure = Asked & {
  whole: Map<string, How>;
  /** With those merged into them. */
  wholeIds: string[];
  beside: Map<string, Trace>;
  /** Of an address: as its own mail gave them, read before that mail goes. */
  names: Set<string>;
  devices: Set<string>;
  userIds: Set<string>;
};

/** Found before the row of the database was in hand. */
class OpenedMeanwhile extends Error {}

/** What was not held yet, now locked. Whoever else holds one conversation asks for no other, and nobody but this holds several: a merge and a member who leaves are kept out by `lockWholeConversations`. */
async function holdMore(tx: Db, held: HeldErasure, lock = true): Promise<boolean> {
  const { database: { id: databaseId }, subject, whole, wholeIds, beside, devices, userIds } = held;
  const found = await tracesOf(tx, databaseId, subject);
  for (const { id } of found.devices) devices.add(id);
  for (const id of found.userIds) userIds.add(id);
  const how = new Map(found.conversations.filter(({ id }) => !whole.has(id)).map((one) => [one.id, one.how]));
  const key = addressOf(subject);
  const others = key === null ? [] : (await conversationsBeside(tx, databaseId, key, [...whole.keys(), ...how.keys()])).filter((id) => !beside.has(id));
  const all = [...how.keys(), ...others].sort();
  if (!lock || all.length === 0) return all.length > 0;
  for (const id of all) {
    const locked = await lockForDeletion(tx, databaseId, id);
    // No merge and no other deletion can run, and a merged one has neither a participant nor an entry.
    if (!locked) throw new Error('A conversation to erase was not there.');
    if (!how.has(id)) continue;
    whole.set(id, how.get(id)!);
    wholeIds.push(...locked.ids);
    beside.delete(id);
  }
  if (others.length > 0) for (const name of await namesWith(tx, databaseId, key!)) held.names.add(name);
  for (const id of others) beside.set(id, await traceIn(tx, id, key!, [...held.names]));
  return true;
}

/**
 * The first step of an erasure, before it writes or holds anything else: every lock that whoever writes to the team takes before those of the email side. In this order: the
 * devices, as a message of theirs does; the conversations; the email databases; the ledger of what arrived, by `received`, which writes it too; and the rows of the support databases, which an
 * opening asks for with all of these in hand. Then come the email databases' own (`eraseFromEmail`, `forgetEmails`), and `eraseFromSupport`, which waits for nobody.
 *
 * **What waits for it writes nothing.** A message, a note or an upload finds no conversation or no device; a mail finds that it is over (`stillWaits`); a first message or a
 * request sent again is refused or has its first answer (`lostDevice`, `once`). **What it waits for is found**: a message to a closed conversation opens another one, with all
 * that was known of the person (SU-013), and so does a mail. So it looks until nothing is left, and once more with the rows of the databases in hand, which every opening
 * and every block takes. When something is there after all, those rows are let go, or it would ask for a conversation while its writer asks for them.
 *
 * What begins after that is of somebody new, and so is what this could not know: a device that says nothing of the person and is claimed by them at this moment was a
 * stranger's when the erasure looked, and its claim is a new sign-in. A device seen only later is not waited for: it stays with nothing in it, and `pruneUploads` ends it within a day or so.
 *
 * ponytail: people who open a conversation wait while the email databases are erased, a second or so. One transaction for each support database if that is ever felt.
 */
export async function holdForErasure(tx: Db, asked: readonly Asked[], received: (mail: ReceivedMail) => Promise<boolean> = async (mail) => (await eraseReceivedMail(tx, [], mail)).found): Promise<HeldErasure[]> {
  const helds = asked.map((one): HeldErasure => ({ ...one, whole: new Map(), wholeIds: [], beside: new Map(), names: new Set(), devices: new Set(), userIds: new Set() })).sort((x, y) => (x.database.id < y.database.id ? -1 : 1));
  const databaseIds = [...new Set(helds.map(({ database }) => database.id))];
  for (const id of databaseIds) await shareDatabase(tx, id);
  for (const { database, subject, devices } of helds) for (const { id } of (await tracesOf(tx, database.id, subject)).devices) devices.add(id);
  await tx.execute(sql`select id from support_devices where id = any(${texts(helds.flatMap(({ devices }) => [...devices]))}) order by id for update`);
  for (const id of databaseIds) await lockWholeConversations(tx, id);

  for (;;) {
    for (let more = true; more; ) {
      more = false;
      for (const held of helds) if (await holdMore(tx, held)) more = true;
      for (const id of databaseIds) await holdEmailDatabases(tx, id);
      const mail = { erased: [] as string[], without: [] as string[], participantIds: await participantsOfErasure(tx, helds) };
      for (const { database, subject, wholeIds, beside } of helds) {
        const { erased, without } = await mailToForget(tx, database.id, addressOf(subject), wholeIds, [...beside.values()]);
        for (const id of erased) mail.erased.push(id);
        for (const id of without) mail.without.push(id);
      }
      if (await received(mail)) more = true;
    }
    try {
      await tx.transaction(async (nested) => {
        for (const id of databaseIds) await nested.execute(sql`select id from support_databases where id = ${id} for no key update`);
        for (const held of helds) if (await holdMore(nested, held, false)) throw new OpenedMeanwhile();
      });
      break;
    } catch (error) {
      if (!(error instanceof OpenedMeanwhile)) throw error;
    }
  }
  // With those rows in hand, and before the submissions go: what a rule wants for them would be opened a moment later.
  for (const { database, subject } of helds) await forgetWishesOf(tx, database.id, subject);
  return helds;
}

/** Who goes: everybody in the conversations that go whole, and whom a member had added to another by the address. */
export async function participantsOfErasure(tx: Db, helds: readonly HeldErasure[]): Promise<string[]> {
  const added = helds.flatMap(({ beside }) => [...beside.values()].flatMap(({ participantIds }) => participantIds));
  const { rows } = await tx.execute<{ id: string }>(sql`select id from support_participants where conversation_id = any(${texts(helds.flatMap(({ wholeIds }) => wholeIds))})`);
  return [...added, ...rows.map(({ id }) => id)];
}

/** The messages that were sent for what is held: of all the databases at once, since they share the counters of an email database. */
export async function emailsOfErasure(tx: Db, helds: readonly HeldErasure[]): Promise<string[]> {
  const ids = new Set<string>();
  for (const { subject, wholeIds, beside } of helds) {
    for (const id of await emailsOf(tx, wholeIds)) ids.add(id);
    const key = addressOf(subject);
    if (key !== null) for (const id of await emailsTo(tx, key, [...beside.values()])) ids.add(id);
  }
  return [...ids];
}

/** Once `emailIds`, those of `emailsOfErasure`, are forgotten: their rows say to whom each went. `forgetPerson` once it has committed. `readers`: of conversations that stay, and that their application shows otherwise now. */
export async function eraseFromSupport(tx: Db, { database, subject, whole, wholeIds, beside, devices, userIds }: HeldErasure, emailIds: readonly string[]): Promise<{ counts: Record<string, number>; owners: Owner[]; readers: Owner[] }> {
  const databaseId = database.id;
  const readers: Owner[] = [];
  let images = 0;
  for (const trace of beside.values()) {
    const { storageKeys, shown } = await takeOut(tx, databaseId, addressOf(subject)!, trace, emailIds);
    images += storageKeys.length;
    if (shown) readers.push(...(await readersOf(tx, databaseId, [trace.conversationId])));
  }
  const { owners, storageKeys } = wholeIds.length === 0 ? { owners: [], storageKeys: [] } : await purgeWhole(tx, databaseId, wholeIds);
  if (wholeIds.length > 0) await dropWhole(tx, wholeIds);
  images += storageKeys.length;
  await forgetDeliveriesAbout(tx, database, { key: addressOf(subject), userId: userOf(subject), entryIds: [...beside.values()].flatMap(({ entryIds, quoting }) => [...entryIds, ...quoting.map(({ id }) => id)]) });

  const theirs = ownersOf(databaseId, subject, userIds, devices);
  const { rowCount: unsent } = await tx.execute(sql`
    with gone as (delete from ${a} where ${unsentOf(databaseId, theirs)} returning ${a.storageKey})
    insert into storage_purge_queue (storage_key) select storage_key from gone`);
  images += unsent ?? 0;
  const { rows: ended } = await tx.execute<{ id: string }>(sql`
    delete from support_devices where id in (select d.id from support_devices d where d.id = any(${texts([...devices])}) and not ${stillRead(databaseId, texts([]))} for update skip locked) returning id`);

  // The block holds. Its note goes, since it may name them, and what was erased is known only to who names it again. A user ID
  // that was not asked for, and a device that stays, are still in the block. A note about somebody else goes when it holds what is erased.
  const gone = new Set(ended.map(({ id }) => id));
  const blocks = await tx.select({ id: b.id, kind: b.kind, value: b.value }).from(b).where(blocksOn(databaseId, subject, theirs));
  for (const { id, kind, value } of blocks) {
    const erased = kind === 'device' ? gone.has(value) : kind === 'user' ? value === userOf(subject) : kind === 'address' && value === addressOf(subject);
    await tx.update(b).set({ note: null, ...(erased && { value: erasedBlockValue(database.secret, value) }) }).where(eq(b.id, id));
  }

  return { counts: countsOf(subject, [...whole.values()], beside.size, { images, devices: ended.length, blocks: blocks.length }), owners: [...owners, ...theirs], readers };
}

/** SU-134: that somebody was erased, and not who. Nothing for an erasure that found nothing. `principal` null: the worker, for one it completes. */
export async function recordErasure(tx: Db, databaseId: string, principal: Principal | null, counts: Record<string, number>): Promise<void> {
  if (Object.values(counts).every((count) => count === 0)) return;
  const conversations = counts.conversations! + (counts.claimedConversations ?? 0) + (counts.installationConversations ?? 0);
  await recordSupportActivity(tx, { databaseId, kind: 'person_erased', principal, details: { conversations } });
}

/** What memory holds under their ID: the answers they were given, their secrets' devices, what they counted toward the limits. Of `readers`, the answers alone. */
export function forgetPerson(owners: Owner[], readers: Owner[] = []): void {
  for (const reader of readers) forgetOwnerAnswers(reader);
  for (const owner of owners) {
    forgetOwnerAnswers(owner);
    forgetClientLimits(listKey(owner));
    if (owner.kind === 'device') forgetDevice(owner.id);
  }
}
