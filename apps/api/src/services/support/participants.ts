import { and, asc, desc, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { normalizeAddress, type NormalizedAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportAddresses, supportParticipants, type SupportConversationRow, type SupportParticipantRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal, SupportDatabaseAccess } from '../access.js';
import { invalidField } from '../email/databases.js';
import { followAddresses, reach } from './deliveries.js';
import { personSees, type Owner } from './live.js';
import { authorKey, deviceOwner, holdDeviceOf, userOwner } from './proof.js';
import { isReplyLocal } from './reply-address.js';
import { appendActivity, rekeyEntries } from './timeline.js';
import { changing, conversationActor, readersOf } from './triage.js';

/**
 * Who takes part in a conversation, by a member's word alone (SU-032, SU-058, SU-065, matrix 7.3): never an email's, and never a key's, which reads what strangers write.
 *
 * Whom a member adds is written to by email and reads nothing in the application. They are given the replies that are written from then on: `expectDeliveries` names
 * whom each is for as it is sent. An activity names a participant by their ID, and the address stands in their row alone, where an erasure finds it (SU-142).
 */

const p = supportParticipants;
/** SU-058. */
const ADDED_MAX = 10;

export type ParticipantView = Pick<SupportParticipantRow, 'id' | 'isRequester' | 'name' | 'email' | 'emailCertainty' | 'addedAt' | 'removedAt'> & {
  /** SU-065: replies go to it before any other of theirs. */
  givenByMember: boolean;
  addedByUserId: string | null;
};

/** The person first, then those a member added, who was removed included: their entries are there. Not the others of the person that a merge left. */
export const participantsOf = (db: Db, conversationId: string): Promise<ParticipantView[]> =>
  db
    .select({
      id: p.id, isRequester: p.isRequester, name: p.name, email: p.email, emailCertainty: p.emailCertainty, givenByMember: sql<boolean>`${p.addedBy} is not null`,
      addedByUserId: sql<string | null>`case when ${p.addedAt} is not null then ${p.addedBy} end`, addedAt: p.addedAt, removedAt: p.removedAt,
    })
    .from(p)
    .where(and(eq(p.conversationId, conversationId), or(p.isRequester, isNotNull(p.addedAt))))
    .orderBy(desc(p.isRequester), asc(p.addedAt), asc(p.id));

type Member = Extract<Principal, { kind: 'user' }>;
function requireMember(principal: Principal): asserts principal is Member {
  if (principal.kind !== 'user') throw apiError('insufficient_scope', 'Only a signed-in member decides who takes part in a conversation. An API key cannot.');
}

const keyOf = (address: string | null | undefined): string | null => (address ? (normalizeAddress(address)?.key ?? null) : null);

/** An address of somebody. What is sent to one of this support database would come back as another conversation, and whoever is written to at a reply address could write as its holder (SU-067). */
export async function outsideAddress(tx: Db, databaseId: string, email: string): Promise<NormalizedAddress> {
  const address = normalizeAddress(email);
  if (!address) throw invalidField('email', 'Give an address such as ana@example.com.');
  const isOurs = isReplyLocal(address.key.slice(0, address.key.lastIndexOf('@'))) || (await tx.$count(supportAddresses, and(eq(supportAddresses.supportDatabaseId, databaseId), eq(supportAddresses.address, address.key)))) > 0;
  if (isOurs) throw invalidField('email', 'This address is one of this support database. Give that of a person.');
  return address;
}

const othersIn = (tx: Db, conversationId: string) => tx.select().from(p).where(and(eq(p.conversationId, conversationId), isNotNull(p.addedAt), isNull(p.removedAt)));

/** SU-058. Somebody who is added already is answered as they are. One who was removed begins anew, with another reply address. */
export async function addParticipant(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, conversationId: string, email: string): Promise<ParticipantView> {
  requireMember(principal);
  return changing(ctx, database.id, conversationId, async (tx, conversation) => {
    const address = await outsideAddress(tx, database.id, email);
    const others = await othersIn(tx, conversation.id);
    let id = others.find((one) => keyOf(one.email) === address.key)?.id;
    if (id === undefined) {
      const { channel, requester, participants } = await reach(tx, conversation);
      if (keyOf(participants[0]?.email?.address ?? requester.email) === address.key) throw invalidField('email', 'This is the address of the person already.');
      if (!channel) throw apiError('recipient_unreachable', 'They would receive nothing: this support database is linked to no email database.');
      if (others.length >= ADDED_MAX) throw apiError('support_limit_reached', `A conversation takes ${ADDED_MAX} people beside its own. Remove one first.`);
      id = newId('conversationParticipant');
      await tx.insert(p).values({ id, supportDatabaseId: database.id, conversationId: conversation.id, isRequester: false, email: address.address, emailCertainty: 'claimed', addedBy: principal.userId, addedAt: new Date() });
      await appendActivity(tx, conversation, conversationActor(principal), 'participant_added', { participantId: id });
    }
    return (await participantsOf(tx, conversation.id)).find((one) => one.id === id)!;
  });
}

async function participantIn(tx: Db, conversation: SupportConversationRow, participantId: string): Promise<SupportParticipantRow> {
  const [row] = await tx.select().from(p).where(and(eq(p.id, participantId), eq(p.conversationId, conversation.id)));
  if (!row) throw apiError('not_found', 'Nobody of that ID takes part in this conversation.');
  return row;
}

/** SU-058: nothing leaves to them any more, what waits included. Their row stays, for what they wrote and for their reply address (SU-057). */
export async function removeParticipant(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, conversationId: string, participantId: string): Promise<void> {
  requireMember(principal);
  await changing(ctx, database.id, conversationId, async (tx, conversation) => {
    const { addedAt, removedAt } = await participantIn(tx, conversation, participantId);
    if (addedAt === null) throw invalidField('participantId', 'The conversation is this person’s. Only somebody who was added can be removed.');
    if (removedAt !== null) return;
    await tx.update(p).set({ removedAt: new Date() }).where(eq(p.id, participantId));
    await appendActivity(tx, conversation, conversationActor(principal), 'participant_removed', { participantId });
    await followAddresses(tx, conversation);
  });
}

/**
 * SU-065: where replies to the person go from now on, those that wait included. It is nobody's proof: `claimed`, until they write from it. Not for whom a member added, who is
 * the address and no more: another one would be sent replies from before they came.
 */
export async function changeAddress(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, conversationId: string, participantId: string, email: string): Promise<void> {
  requireMember(principal);
  await changing(ctx, database.id, conversationId, async (tx, conversation) => {
    if ((await participantIn(tx, conversation, participantId)).addedAt !== null) throw invalidField('participantId', 'Remove this person, and add the other address: they receive what is sent from then on.');
    const address = await outsideAddress(tx, database.id, email);
    const { requester, participants } = await reach(tx, conversation);
    if (keyOf(participants[0]?.email?.address ?? requester.email) === address.key) return;
    if ((await othersIn(tx, conversation.id)).some((one) => keyOf(one.email) === address.key)) throw invalidField('email', 'Somebody with this address was added to the conversation. Remove them first.');
    const emailCertainty = keyOf(requester.email) === address.key ? requester.emailCertainty : 'claimed';
    await tx.update(p).set({ email: address.address, emailCertainty, addedBy: principal.userId }).where(eq(p.id, requester.id));
    await appendActivity(tx, conversation, conversationActor(principal), 'address_changed', { participantId: requester.id });
    await followAddresses(tx, conversation);
  });
}

/**
 * Whether a user token or a secret key has given this user ID in the project (section 4). A conversation that a member opened to one they typed proves
 * nothing until its person has written in it: they could not without a token.
 */
async function isKnownUser(tx: Db, projectId: string, userId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ known: boolean }>(sql`
    with ours as (select id from support_databases where project_id = ${projectId})
    select exists (
      select 1 from support_participants q join support_conversations c on c.id = q.conversation_id
       where q.support_database_id in (select id from ours) and q.user_id = ${userId} and q.user_id_verified
         and (c.source <> 'team' or exists (select 1 from support_entries w where w.conversation_id = c.id and w.author_key = ${authorKey(userOwner('', userId))}))
    ) or exists (select 1 from support_devices d where d.support_database_id in (select id from ours) and d.user_id = ${userId} and d.claimed_at is not null) as known`);
  return rows[0]!.known;
}

/** `confirmation_mismatch` until whoever asks says that they know it (SU-017, SU-032). */
export const requireWarned = (personMayReadAll: boolean): void => {
  if (personMayReadAll) return;
  const message = 'The person will read this conversation in the application from now on: all they wrote and every reply, those sent by email included. If that is right, repeat the request with `personMayReadAll: true`.';
  throw apiError('confirmation_mismatch', message, [{ path: 'personMayReadAll', code: 'required', message: 'Confirm with true.' }]);
};

/**
 * SU-032: the user `userId` reads and writes this conversation in the application, and nobody else does: the device that had it is cleared, as a claim clears it, or its next message would
 * put a claimed ID in the place of the proven one. A claim of that device waits (`holdDeviceOf`), and finds this conversation gone from it.
 *
 * It is not taken from another user, who would lose what they wrote.
 */
export async function attachToUser(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, conversationId: string, { userId, personMayReadAll }: { userId: string; personMayReadAll: boolean }): Promise<void> {
  requireMember(principal);
  const before: { id: string; owners: Owner[] } = { id: '', owners: [] };
  try {
    await changing(ctx, database.id, conversationId, async (tx, conversation) => {
      const [requester] = await tx.select().from(p).where(and(eq(p.conversationId, conversation.id), eq(p.isRequester, true)));
      if (requester!.userIdVerified && requester!.userId === userId) return;
      if (requester!.userIdVerified) throw invalidField('userId', 'This conversation is that of another user, by a verified user ID, who would lose it.');
      if (!(await isKnownUser(tx, database.projectId, userId))) throw invalidField('userId', 'Nothing proves that somebody has this user ID: no user token and no secret key has given it to the support of this project yet.');
      requireWarned(personMayReadAll);
      Object.assign(before, { id: conversation.id, owners: await readersOf(tx, database.id, [conversation.id]) });
      const { deviceId } = requester!;
      // With those that a merge left of the same device: whoever signs in on it next would become one of them.
      const theirs = and(eq(p.conversationId, conversation.id), or(eq(p.id, requester!.id), deviceId === null ? undefined : eq(p.deviceId, deviceId)));
      await tx.update(p).set({ userId, userIdVerified: true, deviceId: null }).where(theirs);
      if (deviceId !== null) await rekeyEntries(tx, database.id, [conversation.id], authorKey(deviceOwner(database.id, deviceId)), authorKey(userOwner(database.id, userId)));
      await appendActivity(tx, conversation, conversationActor(principal), 'attached');
    }, async (tx) => void (await holdDeviceOf(tx, database.id, conversationId)));
  } finally {
    // `changing` tells who reads it now.
    personSees(before.owners, before.id);
  }
}
