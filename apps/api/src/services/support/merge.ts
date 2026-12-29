import { and, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportConversations, supportConversationTags, supportCrashLinks, supportDeliveries, supportDrafts, supportParticipants, supportProposals, supportSubmissionLinks, type SupportConversationRow, type SupportParticipantRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal, SupportDatabaseAccess } from '../access.js';
import { invalidField } from '../email/databases.js';
import { SESSIONS_KEPT } from './client.js';
import { followAddresses, moveEmails } from './deliveries.js';
import { personSees } from './live.js';
import { moveRatings } from './ratings.js';
import { requireWarned, showSubject, subjectToShow } from './participants.js';
import { appendActivity, applyCause, endOf, endSnooze, endWait, forgetSnooze, joinEntries, leavingOf, lockForMerge, moveAuthor, toldState, updateConversation } from './timeline.js';
import { conversationActor, readersOf } from './triage.js';
import { stateToTell } from './undo.js';
import { queueSupportEvents, standingsOf, tellChanges } from './webhook-events.js';

/** SU-017: two conversations of one person become one. */

const waitsForTeam = ({ state }: Pick<SupportConversationRow, 'state'>) => state === 'new' || state === 'open';
const earliest = (a: Date | null, b: Date | null) => (a && b ? (a < b ? a : b) : (a ?? b));
const latest = (a: Date | null, b: Date | null) => (a && b ? (a > b ? a : b) : (a ?? b));

/** The same verified user ID, the same device with its secret, or an address that each wrote from. What is only claimed proves nothing: it would show one person what another wrote. */
const sameAddress = (a: SupportParticipantRow, b: SupportParticipantRow) =>
  a.email !== null && a.email.toLowerCase() === b.email?.toLowerCase() && a.emailCertainty === 'verified' && b.emailCertainty === 'verified';
/** Two accounts that proved the same address stay two: whoever signs in to one would read the other's. */
const samePerson = (a: SupportParticipantRow, b: SupportParticipantRow) =>
  (a.userId !== null && a.userId === b.userId && a.userIdVerified && b.userIdVerified) || (a.deviceId !== null && a.deviceId === b.deviceId) || (sameAddress(a, b) && !(a.userIdVerified && b.userIdVerified));

/** Merged by an address, one of them may be read in the application and the other not: whoever could read either can read the one that is left. */
const readsAs = (gone: SupportParticipantRow, kept: SupportParticipantRow) => ({
  ...(gone.userIdVerified && !kept.userIdVerified && { userId: gone.userId, userIdVerified: true }),
  ...(gone.deviceId !== null && kept.deviceId === null && { deviceId: gone.deviceId }),
});

/** SU-032: whether somebody reads `a` in the application who does not read `b` there, and would. */
const readsMore = (a: SupportParticipantRow, b: SupportParticipantRow): boolean => (a.userIdVerified && !(b.userIdVerified && b.userId === a.userId)) || (a.deviceId !== null && a.deviceId !== b.deviceId);

async function requesterOf(tx: Db, conversationId: string): Promise<SupportParticipantRow | undefined> {
  const p = supportParticipants;
  return (await tx.select().from(p).where(and(eq(p.conversationId, conversationId), eq(p.isRequester, true))))[0];
}

/** Whom a member had added to both, by one address (SU-058): the row there stays, and has what the other wrote. The other is left aside, for its reply address, which leads here still. Answers which is which. */
async function joinAdded(tx: Db, fromId: string, intoId: string): Promise<[gone: string, kept: string][]> {
  const p = supportParticipants;
  const rows = await tx.select({ id: p.id, email: p.email, conversationId: p.conversationId }).from(p).where(and(inArray(p.conversationId, [fromId, intoId]), isNotNull(p.addedAt), isNull(p.removedAt)));
  const keyOf = (email: string | null) => (email === null ? null : normalizeAddress(email)?.key);
  const joined = rows.flatMap((one): [string, string][] => {
    const kept = one.conversationId === fromId && rows.find((other) => other.conversationId === intoId && keyOf(other.email) === keyOf(one.email));
    return kept ? [[one.id, kept.id]] : [];
  });
  for (const [gone, kept] of joined) {
    await tx.update(p).set({ removedAt: new Date(), mergedFrom: fromId }).where(eq(p.id, gone));
    await moveAuthor(tx, intoId, gone, kept);
  }
  return joined;
}

/** Two drafts of one member are one text. With a note in it, it is a note: what was meant for the team is never sent to the person by a merge. */
async function joinDrafts(tx: Db, fromId: string, intoId: string): Promise<void> {
  const d = supportDrafts;
  await tx.execute(sql`
    insert into support_drafts as d (conversation_id, user_id, kind, markdown, updated_at)
    select ${intoId}, user_id, kind, markdown, updated_at from support_drafts where conversation_id = ${fromId}
    on conflict (conversation_id, user_id) do update
      set markdown = d.markdown || E'\n\n' || excluded.markdown, kind = case when d.kind = excluded.kind then d.kind else 'note' end, updated_at = greatest(d.updated_at, excluded.updated_at)`);
  await tx.delete(d).where(eq(d.conversationId, fromId));
}

/** SU-017: past the ten of SU-072 too. Of a group that both had, what it had already told either stays told. */
async function joinCrashLinks(tx: Db, fromId: string, intoId: string): Promise<void> {
  const l = supportCrashLinks;
  const moved = await tx.delete(l).where(eq(l.conversationId, fromId)).returning();
  if (moved.length === 0) return;
  await tx
    .insert(l)
    .values(moved.map((one) => ({ ...one, conversationId: intoId })))
    .onConflictDoUpdate({ target: [l.conversationId, l.crashGroupId], set: { wokenAt: sql`greatest(${l.wokenAt}, excluded.woken_at)` } });
}

/**
 * SU-152: one proposal to a conversation, the later of the two. Whichever stays was written without the entries
 * of the other conversation, and is marked: `last_seen` is of the numbering before, below every new position.
 */
async function joinProposals(tx: Db, fromId: string, intoId: string): Promise<void> {
  const q = supportProposals;
  const [moved] = await tx.delete(q).where(eq(q.conversationId, fromId)).returning();
  if (!moved) return;
  const values = { ...moved, conversationId: intoId };
  await tx.insert(q).values(values).onConflictDoUpdate({ target: q.conversationId, set: values, setWhere: lt(q.createdAt, moved.createdAt) });
}

/** SU-013: what it continues, once `merged_into` is written: past every conversation that is itself by now, to what that one continued. */
async function continuesOf(tx: Db, into: SupportConversationRow): Promise<string | null> {
  const c = supportConversations;
  const seen = new Set<string>();
  let link = into.continues;
  while (link !== null && !seen.has(link)) {
    seen.add(link);
    const [itself] = await tx.select({ continues: c.continues }).from(c).where(and(eq(c.id, link), sql`${endOf(into.supportDatabaseId, link)} = ${into.id}`));
    if (!itself) return link;
    link = itself.continues;
  }
  return null;
}

/**
 * The entries take their place by time, and the target keeps its assignee, its priority and its subject.
 * It cannot be undone. A key may not (matrix 7.3).
 *
 * The requester of the first stays a participant of the second, no longer its requester: their messages
 * keep their author, and an installation or an address that only they gave is still found.
 */
export async function mergeConversation(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, fromId: string, intoId: string, personMayReadAll = false): Promise<void> {
  if (principal.kind !== 'user') throw apiError('insufficient_scope', 'Only a signed-in member can merge conversations. An API key cannot.');
  const actor = conversationActor(principal);
  let ids: string[] = [];
  try {
    await ctx.db.transaction(async (tx) => {
      const { from, into } = await lockForMerge(tx, database.id, fromId, intoId);
      if (from.id === into.id) throw apiError('merge_refused', 'These are one conversation already.');
      ids = [from.id, into.id];
      const before = await standingsOf(tx, database.id, ids);
      const [gone, kept] = [await requesterOf(tx, from.id), await requesterOf(tx, into.id)];
      if (!gone || !kept || !samePerson(gone, kept)) throw apiError('merge_refused', 'Only conversations of the same person can be merged: the same verified user ID, the same device, or an address that is verified on both.');
      if (from.filteredReason || into.filteredReason) throw invalidField('into', 'One of the two is in Filtered. Bring it back to the inbox, then merge.');
      let subject = into.subject;
      if (readsMore(gone, kept) || readsMore(kept, gone)) {
        subject = await subjectToShow(tx, database, into);
        const given = gone.addedBy !== null || kept.addedBy !== null;
        requireWarned(personMayReadAll, subject, ...(given ? ['A member gave or changed the address of one of the two, so somebody else may have written what is in it.'] : []));
      }

      // By what the person knows: a reply on its way may still be taken back, and `answered` would announce it.
      const waits = waitsForTeam(stateToTell(from, await leavingOf(tx, from.id))) || waitsForTeam(into);
      // Of the target without its own replies on their way, whose state it has once they have left.
      const told = waitsForTeam(await toldState(tx, from)) || waitsForTeam(await toldState(tx, into, []));
      const { read, ...positions } = await joinEntries(tx, from, into, ctx.env.limits.supportEntriesMax);

      const joined = await joinAdded(tx, from.id, into.id);
      const p = supportParticipants;
      await tx.update(p).set({ conversationId: into.id, isRequester: false, mergedFrom: sql`case when ${p.isRequester} then ${from.id} else ${p.mergedFrom} end` }).where(eq(p.conversationId, from.id));
      // SU-101: a crash of either is the person's. The target's last session stays the first, then come those of whoever wrote last.
      const others = latest(from.lastPersonAt, into.lastPersonAt) === from.lastPersonAt ? [...gone.sessionIds, ...kept.sessionIds] : [...kept.sessionIds, ...gone.sessionIds];
      const sessionIds = [...new Set([...kept.sessionIds.slice(0, 1), ...others])].slice(0, SESSIONS_KEPT);
      await tx.update(p).set({ readClientPosition: read, sessionIds, ...readsAs(gone, kept) }).where(eq(p.id, kept.id));
      // SU-056: an answer names a message that was sent for either.
      await moveEmails(tx, from.id, into.id);
      const t = supportConversationTags;
      // Of the tags that are there: one being deleted at this moment is waited for, and left out.
      const { rows: gained } = await tx.execute<{ id: string }>(sql`
        insert into support_conversation_tags (conversation_id, tag_id)
        select ${into.id}, g.id from support_tags g where g.id in (select tag_id from support_conversation_tags where conversation_id = ${from.id}) order by g.id for key share on conflict do nothing returning tag_id as id`);
      await tx.delete(t).where(eq(t.conversationId, from.id));
      await endWait(tx, from);
      await joinCrashLinks(tx, from.id, into.id);
      await tx.update(supportSubmissionLinks).set({ conversationId: into.id }).where(eq(supportSubmissionLinks.conversationId, from.id));
      await moveRatings(tx, from.id, into.id);
      await joinDrafts(tx, from.id, into.id);
      await joinProposals(tx, from.id, into.id);

      const { awaitingSince, lateToldFor, firstRepliedAt, lastRepliedAt, lastPersonAt, latestContext, appVersion, attributes, number } = from;
      const newer = lastPersonAt !== null && (into.lastPersonAt === null || lastPersonAt > into.lastPersonAt);
      // Neither the team's nor anybody's any more: no view, count or reminder may find it.
      await updateConversation(tx, from, { mergedInto: into.id, state: 'solved', stateSince: new Date(), assigneeId: null, awaitingSince: null, snoozedUntil: null, snoozedUntilReply: false, snoozedGroup: null });
      await updateConversation(tx, into, {
        ...positions,
        clientEpoch: Math.max(from.clientEpoch, into.clientEpoch) + 1,
        firstRepliedAt: earliest(firstRepliedAt, into.firstRepliedAt),
        lastRepliedAt: latest(lastRepliedAt, into.lastRepliedAt),
        lastPersonAt: latest(lastPersonAt, into.lastPersonAt),
        ...(newer && { latestContext: latestContext ?? into.latestContext, appVersion: appVersion ?? into.appVersion, attributes }),
        continues: await continuesOf(tx, into),
      });
      await showSubject(tx, into, actor, subject);
      await appendActivity(tx, into, actor, 'merged', { from: from.id, number });
      if (waits) await openForTeam(tx, into, actor, told);
      // SU-124: the first message no reply answered, of the two. A solved conversation has none.
      if (into.state !== 'solved') {
        const wait = earliest(awaitingSince, into.awaitingSince);
        // Announced as Late where it began, it is not again here.
        await updateConversation(tx, into, { awaitingSince: wait, ...(wait === awaitingSince && { lateToldFor }) });
      }
      // Either may have had the surer address (SU-065).
      await followAddresses(tx, into);
      // What left the queue there, or was not in it yet. What is with a provider keeps the row it was sent to.
      const d = supportDeliveries;
      for (const [aside, stays] of joined) await tx.update(d).set({ participantId: stays }).where(and(eq(d.participantId, aside), eq(d.state, 'waiting'), isNull(d.messageId)));
      if (gained.length > 0) await queueSupportEvents(tx, database.id, [{ event: 'conversation.tagged', conversationId: into.id, added: gained.map(({ id }) => id), removed: [] }]);
      await tellChanges(tx, database.id, before);
    });
  } finally {
    // Asked after the commit, as `changing` does.
    if (ids.length > 0) {
      const owners = await readersOf(ctx.db, database.id, ids);
      for (const id of ids) personSees(owners, id);
    }
  }
}

/**
 * SU-012: `open`, without a snooze. Not `told`: only what the person is not shown waits, and they know of neither that it does (SU-039). So would it be without the replies of its own that are on their way:
 * to take one back must not give it the state (`applyCause`) or the snooze from before the merge (SU-082).
 */
async function openForTeam(tx: Db, into: SupportConversationRow, actor: ReturnType<typeof conversationActor>, told: boolean): Promise<void> {
  await applyCause(tx, into, 'merged_for_team', actor, told ? undefined : {});
  await endSnooze(tx, into, actor);
  await forgetSnooze(tx, into.id);
}
