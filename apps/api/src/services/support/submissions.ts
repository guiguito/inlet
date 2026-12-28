import { addAbortSignal } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { and, asc, eq, inArray, isNotNull, isNull, lte, sql, type SQL } from 'drizzle-orm';
import { listQuestions, newId, questionsById, type FormDefinition, type StoredAnswers } from '@inlet/shared';
import { normalizeAddress, type NormalizedAddress } from '@inlet/shared/email';
import { subjectFrom, SUPPORT_LIMITS, type SupportState } from '@inlet/shared/support-core';
import { isAnyOf } from '../../db/any.js';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { feedbackDatabases, storagePurgeQueue, submissions, supportConversations, supportDatabases, supportSubmissionLinks, supportSubmissionRules, users, type AttachmentRow, type SupportSubmissionLinkRow } from '../../db/schema.js';
import { ApiError, apiError, errors } from '../../lib/errors.js';
import { Storage } from '../../lib/storage.js';
import { listAccessibleDatabaseIds, listAccessibleSupportDatabaseIds, requireDatabase, supportDatabaseRoleOf, type Principal, type SupportDatabaseAccess } from '../access.js';
import { actorOf } from '../config-databases.js';
import { invalidField } from '../email/databases.js';
import { cleanFilename } from '../email/media.js';
import { readAddress, refusalsFor } from '../email/suppressions.js';
import { optionLabel, renderAnswerCell } from '../export.js';
import { getVersionById } from '../forms.js';
import { getSubmission, type SubmissionDetail } from '../submissions.js';
import { recordSupportActivity } from './activity.js';
import { besideAPage } from './beside.js';
import { channelOf } from './channel.js';
import type { SupportErasure } from './erasure.js';
import { attachFiles, type Kept } from './files.js';
import { answered, once, type Opened } from './idempotency.js';
import { isSenderBlocked, opensTooMany } from './inbound-rules.js';
import { announceConversation, announceHeld } from './notices.js';
import { outsideAddress } from './participants.js';
import { userOwner } from './proof.js';
import { withoutReplyAddresses } from './reply-address.js';
import { appendActivity, appendEntry, createConversation, inDatabase, lockSoon } from './timeline.js';
import { conversationActor, isBlocked, trimHeld, type FilteredReason } from './triage.js';
import { queueSupportEvents } from './webhook-events.js';

/**
 * Conversations from submissions (SU-070, SU-071): one that a member or a key opens, and those that a rule wants.
 *
 * **Storing a submission waits for nothing of support.** Its transaction writes a wish, a row of `support_submission_links` without a
 * conversation, and the support worker does the rest. That row is also why a submission never has two conversations in a support database:
 * whoever opens one holds it.
 *
 * **Locks:** the support database, then its row, which gives the number of the next conversation, then the link: an erasure asks for the links with that row in hand
 * (`forgetWishesOf`). Then the submission, which is never waited for: an erasure may hold it while it asks for support databases. One that somebody is deleting is taken for gone.
 */

const l = supportSubmissionLinks;
const r = supportSubmissionRules;
const c = supportConversations;

// --- The wish of a rule --------------------------------------------------------------------------------------

/** How long a submission may wait for a table of support that is locked as a whole, as under a VACUUM FULL. */
const WISH_WAIT_MS = 200;

/**
 * SU-071, in the submission's own transaction, in a savepoint of its caller. One row for each support database, whichever of its rules want
 * it. A question or an option that the published form no longer has counts for nothing, also in an answer to an earlier version. `except`: support databases that are not asked.
 */
export async function wishConversations(tx: Db, feedbackDatabaseId: string, submissionId: string, except: readonly string[] = []): Promise<void> {
  await lockSoon(
    tx,
    sql`
    insert into support_submission_links (support_database_id, submission_id, feedback_database_id, rule_id, next_attempt_at)
    select distinct on (r.support_database_id) r.support_database_id, s.id, s.feedback_database_id, r.id, now()
      from support_submission_rules r join submissions s on s.id = ${submissionId}
     where r.feedback_database_id = ${feedbackDatabaseId} and r.created_at <= s.created_at and r.support_database_id <> all(${sql.param([...except])}::text[]) and (r.question_id is null or exists (
       select 1 from feedback_databases f join form_versions v on v.id = coalesce(f.active_version_id, s.form_version_id)
        cross join lateral jsonb_path_query(v.definition, '$.pages[*].elements[*]') q cross join lateral jsonb_path_query(q, '$.options[*].id') o
        where f.id = r.feedback_database_id and q ->> 'id' = r.question_id and o #>> '{}' = any(r.option_ids) and s.answers -> r.question_id -> 'optionIds' ? (o #>> '{}')))
     order by r.support_database_id, r.created_at, r.id
    on conflict do nothing`,
    WISH_WAIT_MS,
  );
}

/**
 * Submissions that were stored while the tables of support were locked as a whole, whose rules `openWishes` asks again: on this server, for as long as it runs.
 * `except`: support databases where their person was erased since.
 * ponytail: in memory, or the submission would wait for a table after all; what a restart loses is in the log.
 */
const unasked = new Map<string, { feedbackDatabaseId: string; except: Set<string> }>();
const UNASKED_MAX = 10_000;

/** Once the submission is committed. */
export function askAgain(feedbackDatabaseId: string, submissionId: string): void {
  if (unasked.size < UNASKED_MAX) unasked.set(submissionId, { feedbackDatabaseId, except: new Set() });
}

/** False: they are still locked. */
async function askUnasked(ctx: AppContext): Promise<boolean> {
  for (const [submissionId, { feedbackDatabaseId, except }] of unasked) {
    try {
      await ctx.db.transaction((tx) => wishConversations(tx, feedbackDatabaseId, submissionId, [...except]));
    } catch (error) {
      if (error instanceof ApiError && error.code === 'support_busy') return false;
      // Never at the cost of all the others.
      ctx.log.error({ err: error, feedbackDatabaseId, submissionId }, 'the rules of support could not be asked of a submission, which gets no conversation by itself');
    }
    unasked.delete(submissionId);
  }
  return true;
}

// --- What it begins with ------------------------------------------------------------------------------------------

/** A long one between its lines or words where there are any in the second half, and never inside a character. */
function cutAt(text: string, max: number): number {
  const between = ['\n', ' '].map((mark) => text.lastIndexOf(mark, max)).find((at) => at > max / 2);
  return between ?? (/[\uD800-\uDBFF]/.test(text[max - 1]!) ? max - 1 : max);
}

/** As many answers to an entry as it holds. One that does not fit begins the next, under its question, and goes on in as many as it needs. */
function entriesOf(answers: string[], max: number): string[] {
  const entries: string[] = [];
  let last = '';
  for (const answer of answers) {
    const joined = last === '' ? answer : `${last}\n\n${answer}`;
    if (joined.length <= max) {
      last = joined;
      continue;
    }
    if (last !== '') entries.push(last);
    for (last = answer; last.length > max; ) {
      const at = cutAt(last, max);
      entries.push(last.slice(0, at));
      last = last.slice(at).trimStart();
    }
  }
  return [...entries, last];
}

const NO_WORDS = 'A submission without a text';

/**
 * Each answer under its question, in the words of the version that was answered. The address is not repeated: it is the requester's, and
 * Slack may be shown this text (SU-131). The subject is what they wrote and not the question, which every submission has.
 */
function contentOf({ answers, formDefinition, attachments: files }: Pick<SubmissionDetail, 'answers' | 'formDefinition' | 'attachments'>) {
  const given = listQuestions(formDefinition).flatMap(({ id, label }) => (answers[id] ? [{ label, answer: answers[id], words: withoutReplyAddresses(renderAnswerCell(answers[id], formDefinition)).trim() }] : []));
  const said = given.filter(({ answer, words }) => (answer.type === 'text' || answer.type === 'choice') && words !== '');
  const written = said.find(({ answer }) => answer.type === 'text') ?? said[0];
  const images = given.flatMap(({ answer }) => (answer.type === 'screenshot' ? answer.attachmentIds : [])).flatMap((id) => files.find((file) => file.id === id) ?? []);
  return {
    texts: entriesOf(said.map(({ label, words }) => `${label}\n${words}`), SUPPORT_LIMITS.textMax),
    subject: written ? subjectFrom(written.words) : NO_WORDS,
    images,
  };
}

/** The first that was given in an email question. */
function addressIn({ answers, formDefinition }: Pick<SubmissionDetail, 'answers' | 'formDefinition'>): string | null {
  for (const { id } of listQuestions(formDefinition)) {
    const answer = answers[id];
    if (answer?.type === 'email' && answer.value !== '') return answer.value;
  }
  return null;
}

/** Null for one of ours too, or replies would come back. */
async function outsideAddressOf(tx: Db, supportDatabaseId: string, typed: string | null): Promise<NormalizedAddress | null> {
  if (typed === null) return null;
  try {
    return await outsideAddress(tx, supportDatabaseId, typed);
  } catch (error) {
    if (error instanceof ApiError) return null;
    throw error;
  }
}

/** The images of one submission together, and how long a pass of the worker goes on to the next. Tests shorten them. */
export const wishTimings = { copyMs: 15_000, passMs: 30_000 };

/** `late`: its time ran out, as it would for whatever else needs the storage now. Anything else is of this image alone. */
class NotCopied extends Error {
  constructor(message: string, readonly late: boolean) {
    super(message);
  }
}

/** By name, in the activity that says where the conversation comes from. */
type LeftOut = { name: string; reason: 'missing' | 'held' };
type Copies = { files: Kept['files']; leftOut: LeftOut[]; purges: number[] };
const nameOf = ({ originalFilename }: AttachmentRow, i: number) => cleanFilename(originalFilename ?? `screenshot-${i + 1}.webp`);
const heldBack = (images: AttachmentRow[]): Copies => ({ files: [], purges: [], leftOut: images.map((image, i) => ({ name: nameOf(image, i), reason: 'held' })) });

/**
 * Support's own files: deleting one leaves the other. They were scanned and encoded when they were sent. Before anything is locked, so that nobody waits for the storage.
 *
 * **Each is to be purged in an hour before it is written**, and no more once an entry has it (`keepCopies`): whatever stops in between, nothing stays that nobody knows of.
 */
async function copiesOf(ctx: AppContext, supportDatabaseId: string, submissionId: string, images: AttachmentRow[]): Promise<Copies> {
  const copies: Copies = { files: [], leftOut: [], purges: [] };
  const signal = AbortSignal.timeout(wishTimings.copyMs);
  const stored = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (error) {
      throw new NotCopied(`The storage did not take or give an image: ${(error as Error).message}`, signal.aborted);
    }
  };
  for (const [i, image] of images.entries()) {
    const name = nameOf(image, i);
    const object = await stored(ctx.storage.get(image.storageKey, signal));
    if (!object) {
      ctx.log.warn({ submissionId, attachmentId: image.id }, 'an image of a submission is not in the storage: its conversation is opened without it');
      copies.leftOut.push({ name, reason: 'missing' });
      continue;
    }
    const data = await stored(buffer(addAbortSignal(signal, object.stream)));
    const id = newId('supportAttachment');
    const storageKey = Storage.keyFor(id);
    const [purge] = await ctx.db.insert(storagePurgeQueue).values({ storageKey, nextAttemptAt: sql`now() + interval '1 hour'` }).returning({ id: storagePurgeQueue.id });
    copies.purges.push(purge!.id);
    await stored(ctx.storage.putBound(storageKey, data, image.storedMediaType, signal));
    copies.files.push({
      id, supportDatabaseId, ownerKey: `submission:${submissionId}`, position: copies.files.length + 1, storageKey, name,
      declaredType: image.originalMediaType, storedType: image.storedMediaType, bytes: data.length, width: image.width, height: image.height,
    });
  }
  return copies;
}

/** In the transaction that wrote the entry. A purge that was begun may delete the file at any time, though its row is still there. */
async function keepCopies(tx: Db, entry: { id: string }, { files, purges }: Copies): Promise<void> {
  if (files.length === 0) return;
  await attachFiles(tx, entry, files);
  const { rowCount } = await tx.delete(storagePurgeQueue).where(and(inArray(storagePurgeQueue.id, purges), eq(storagePurgeQueue.attempts, 0)));
  if (rowCount !== purges.length) throw new Error('The images of a submission were purged before its conversation was there.');
}

/**
 * SU-041: past the conversations an hour that a support database takes from people nobody knows, what a rule wants is held. Anybody may fill in a public form, under
 * as many addresses as they like. Those a member opened do not count, nor those that are not in the inbox: after an hour it takes new ones, however long a flood lasts.
 */
async function isFlooded(ctx: AppContext, db: Db, supportDatabaseId: string): Promise<boolean> {
  if (ctx.env.INLET_DISABLE_RATE_LIMITS) return false;
  // `support_conversations_latest_idx`: one opened within the hour has its last entry in it, and only those in the inbox are read.
  const { rows } = await db.execute<{ opened: number }>(sql`
    select count(*)::int as opened from support_conversations c
     where c.support_database_id = ${supportDatabaseId} and c.filtered_reason is null and c.merged_into is null and c.last_entry_at > now() - interval '1 hour'
       and c.created_at > now() - interval '1 hour' and c.source = 'submission'
       and (select k.rule_id from support_submission_links k where k.conversation_id = c.id limit 1) is not null`);
  return rows[0]!.opened >= ctx.env.limits.supportAnonymousOpensPerHour;
}

/** What gives the number, and what an erasure holds. Before the link and the submission. */
const lockNumbers = (tx: Db, supportDatabaseId: string) => tx.execute(sql`select id from support_databases where id = ${supportDatabaseId} for no key update`);

/**
 * Under the locks of the database's row and of its link, which it completes. `principal` null: a rule opens it, and what mail would put in Filtered goes there (SU-063);
 * a person who opens one has seen it. An address is claimed, whoever typed it, and one of ours is none. Nor does anything
 * prove who typed the rest: once it is attached to a user ID, their application shows neither the words, nor the images, nor the subject.
 */
async function openIn(ctx: AppContext, tx: Db, supportDatabaseId: string, submission: SubmissionDetail, copies: Copies, principal: Principal | null): Promise<Opened & { filteredReason: FilteredReason | null }> {
  const { rows } = await tx.execute(sql`select id from submissions where id = ${submission.id} for key share skip locked`);
  if (rows.length === 0) throw errors.submissionNotFound();

  const { texts, subject, images } = contentOf(submission);
  const { userId, installationId, sessionId } = submission;
  const address = await outsideAddressOf(tx, supportDatabaseId, addressIn(submission));
  let filteredReason: FilteredReason | null = null;
  if (principal === null) {
    const blocked = (address !== null && (await isSenderBlocked(tx, supportDatabaseId, address.key))) || (userId !== null && (await isBlocked(tx, userOwner(supportDatabaseId, userId))));
    if (blocked) filteredReason = 'blocked';
    else if (address !== null && (await opensTooMany(tx, supportDatabaseId, address.key, false, ctx.env.limits, 'submission'))) filteredReason = 'too_many';
    // Its images were left out because it was one too many a moment ago: it stays so.
    else if (copies.leftOut.some(({ reason }) => reason === 'held') || (await isFlooded(ctx, tx, supportDatabaseId))) filteredReason = 'held';
  }
  // Those that were copied are purged.
  const { leftOut, ...kept } = filteredReason === 'held' ? heldBack(images) : copies;

  const { conversation, requester } = await createConversation(tx, supportDatabaseId, {
    source: 'submission', subject, filteredReason, limit: ctx.env.limits.supportConversationsMax,
    requester: { userId, userIdVerified: false, ...(address && { email: address.address, emailCertainty: 'claimed' as const }), installationId, sessionId, sessionIds: sessionId === null ? [] : [sessionId] },
  });
  let first: string | null = null;
  const more: string[] = [];
  for (const text of texts) {
    const entry = await appendEntry(tx, conversation, { kind: 'message', participantId: requester.id, text, toClient: false, limit: ctx.env.limits.supportEntriesMax });
    if (first === null) await keepCopies(tx, entry, { ...kept, leftOut });
    if (first !== null) more.push(entry.id);
    first ??= entry.id;
  }
  await appendActivity(tx, conversation, principal ? conversationActor(principal) : { kind: 'inlet' }, 'opened_from_submission', { submissionId: submission.id, ...(leftOut.length > 0 && { leftOut }) });
  await tx.update(l).set({ conversationId: conversation.id, nextAttemptAt: null, problem: null, ...(principal && { ruleId: null }) }).where(and(eq(l.supportDatabaseId, supportDatabaseId), eq(l.submissionId, submission.id)));
  // The member who opens it knows.
  if (filteredReason === 'held') await announceHeld(tx, conversation);
  else if (principal?.kind !== 'user') await announceConversation(tx, supportDatabaseId, 'support_conversation_opened', conversation.id);
  await queueSupportEvents(tx, supportDatabaseId, [{ event: 'conversation.opened', conversationId: conversation.id }, ...more.map((entryId) => ({ event: 'message.received' as const, conversationId: conversation.id, entryId }))]);
  return { conversationId: conversation.id, number: conversation.number, entryId: first!, continues: null, filteredReason };
}

// --- By a person or a key (SU-070) ------------------------------------------------------------------------------

async function refuseSecond(db: Db, conversationId: string): Promise<never> {
  const [there] = await db.select({ number: c.number }).from(c).where(eq(c.id, conversationId));
  throw apiError('submission_has_conversation', `This submission has conversation ${there?.number ?? ''} in this support database already.`, [{ path: 'conversationId', code: conversationId, message: `Conversation ${there?.number ?? ''}` }]);
}

export type FromSubmission = { feedbackDatabaseId: string; submissionId: string };

/** The caller has checked the role in the support database. One answer for a submission that is not there and one they cannot read. */
export async function openFromSubmission(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, { feedbackDatabaseId, submissionId }: FromSubmission, idempotencyKey: string | null = null): Promise<Opened> {
  const feedback = await requireDatabase(ctx.db, principal, feedbackDatabaseId, 'viewer').catch((error: unknown) => {
    throw error instanceof ApiError ? errors.submissionNotFound() : error;
  });
  if (feedback.database.projectId !== database.projectId) throw errors.submissionNotFound();
  const request = { openFrom: submissionId };
  const before = idempotencyKey === null ? null : await answered(ctx.db, database, idempotencyKey, request);
  if (before) return before;

  const submission = await getSubmission(ctx, feedbackDatabaseId, submissionId);
  const its = and(eq(l.supportDatabaseId, database.id), eq(l.submissionId, submissionId));
  // Before anything is copied. Asked again under the lock.
  const [there] = await ctx.db.select({ conversationId: l.conversationId }).from(l).where(its);
  if (there?.conversationId) await refuseSecond(ctx.db, there.conversationId);
  const copies = await copiesOf(ctx, database.id, submissionId, contentOf(submission).images);
  return once(ctx, database, idempotencyKey, request, async (tx) => {
    await lockNumbers(tx, database.id);
    // Without a lock: an erasure may be deleting that conversation and its link, and ask for the row above. Nobody else gives a link its conversation while that row is held.
    const [link] = await tx.select({ conversationId: l.conversationId }).from(l).where(its);
    if (link?.conversationId) await refuseSecond(tx, link.conversationId);
    // The row there is or a new one, locked: one that a rule wants and one that was given up are taken over.
    await tx.insert(l).values({ supportDatabaseId: database.id, submissionId, feedbackDatabaseId }).onConflictDoUpdate({ target: [l.supportDatabaseId, l.submissionId], set: { submissionId } });
    const { filteredReason: _none, ...opened } = await openIn(ctx, tx, database.id, submission, copies, principal);
    return opened;
  });
}

// --- By the worker (SU-071) ----------------------------------------------------------------------------------------

/** ponytail: one after the other, this many a pass, and the next pass is two seconds later. */
const WISHES_BATCH = 100;
/** The days of a wish that cannot be fulfilled: one. A person may still open it. */
const GIVE_UP = sql`interval '1 day'`;
/** What is wrong with the database and not with this submission. */
const OF_DATABASE: ReadonlySet<string> = new Set(['support_busy', 'support_limit_reached']);

/** The rows without a conversation, but for those that somebody has in hand: whoever changes several asks for none that another holds, who may hold several too. */
const freeWishes = (which: SQL | undefined) => sql`(${l.supportDatabaseId}, ${l.submissionId}) in (select ${l.supportDatabaseId}, ${l.submissionId} from ${l} where ${and(which, isNull(l.conversationId))} for update skip locked)`;

/** Of the wishes that are due. The page says `problem` for as long as there is no conversation. */
const postpone = (db: Db, which: SQL | undefined, now: Date, problem: string) =>
  db
    .update(l)
    .set({
      problem,
      attempts: sql`${l.attempts} + 1`,
      nextAttemptAt: sql`case when ${l.createdAt} > ${now.toISOString()}::timestamptz - ${GIVE_UP} then ${now.toISOString()}::timestamptz + least(interval '1 hour', interval '5 seconds' * power(2, least(${l.attempts}, 10))) end`,
    })
    .where(freeWishes(and(which, lte(l.nextAttemptAt, now))));

/** Due before the one that kept them waiting, which waits five seconds at least, and after those that need no storage. It was no try of theirs. */
const letWait = (db: Db, which: SQL | undefined, now: Date) => db.update(l).set({ nextAttemptAt: new Date(now.getTime() + 1_000) }).where(freeWishes(which));

/** Nothing when somebody else has it in hand, or had. False: it needs the storage, which is `storageLate`, and waits. */
async function openWish(ctx: AppContext, { supportDatabaseId, submissionId, feedbackDatabaseId }: SupportSubmissionLinkRow, storageLate: boolean): Promise<boolean> {
  const submission = await getSubmission(ctx, feedbackDatabaseId, submissionId);
  const { images } = contentOf(submission);
  const isHeld = images.length > 0 && (await isFlooded(ctx, ctx.db, supportDatabaseId));
  if (storageLate && images.length > 0 && !isHeld) return false;
  const copies = isHeld ? heldBack(images) : await copiesOf(ctx, supportDatabaseId, submissionId, images);
  const opened = await inDatabase(ctx, supportDatabaseId, async (tx) => {
    await lockNumbers(tx, supportDatabaseId);
    const [wish] = await tx.select({ submissionId: l.submissionId }).from(l).where(and(eq(l.supportDatabaseId, supportDatabaseId), eq(l.submissionId, submissionId), isNull(l.conversationId), isNotNull(l.nextAttemptAt))).for('update', { skipLocked: true });
    return wish ? openIn(ctx, tx, supportDatabaseId, submission, copies, null) : null;
  });
  if (opened?.filteredReason === 'held') await trimHeld(ctx, supportDatabaseId);
  return true;
}

/** What the rules wanted and is due at `now`. One that fails is tried again for a day, and keeps no other. */
export async function openWishes(ctx: AppContext, now: Date): Promise<void> {
  // While the tables are locked, the question below would wait for them, with a connection in hand.
  if (!(await askUnasked(ctx))) return;
  const end = Date.now() + wishTimings.passMs;
  const due = await ctx.db.select().from(l).where(and(isNull(l.conversationId), lte(l.nextAttemptAt, now))).orderBy(asc(l.nextAttemptAt), asc(l.createdAt)).limit(WISHES_BATCH);
  const stopped = new Set<string>();
  let storageLate = false;
  for (const wish of due) {
    // What is left is due at the next pass, which begins with those that have waited longest, whatever was put off since.
    if (Date.now() > end) return;
    const { supportDatabaseId, submissionId } = wish;
    if (stopped.has(supportDatabaseId)) continue;
    try {
      if (!(await openWish(ctx, wish, storageLate))) await letWait(ctx.db, and(eq(l.supportDatabaseId, supportDatabaseId), eq(l.submissionId, submissionId)), now);
    } catch (error) {
      const code = error instanceof ApiError ? error.code : null;
      const ofDatabase = eq(l.supportDatabaseId, supportDatabaseId);
      const its = and(ofDatabase, eq(l.submissionId, submissionId));
      if (code === 'support_database_not_found') {
        stopped.add(supportDatabaseId);
        await forgetLostWishes(ctx.db, ofDatabase);
      } else if (code === 'submission_not_found') {
        await forgetLostWishes(ctx.db, its);
        // Its deletion has not ended, and may be undone.
        await postpone(ctx.db, its, now, 'The submission is being deleted.');
      } else if (code !== null && OF_DATABASE.has(code)) {
        // Together: each would wait its half second, or copy its images, to be told the same.
        stopped.add(supportDatabaseId);
        await postpone(ctx.db, ofDatabase, now, (error as ApiError).message);
      } else if (error instanceof NotCopied) {
        ctx.log.error({ reason: error.message, supportDatabaseId, submissionId }, 'the images of a submission could not be copied, its conversation is tried again');
        storageLate ||= error.late;
        await postpone(ctx.db, its, now, 'Its images could not be copied: the storage of Inlet did not give or take them.');
      } else {
        // Not the error of a query, which quotes its parameters: whose the submission is, and what they wrote.
        const { name, message, cause } = error as Error & { cause?: { code?: unknown } };
        ctx.log.error({ error: name, code: cause?.code ?? code, ...(!('query' in (error as object)) && { reason: message }), supportDatabaseId, submissionId }, 'the conversation of a submission could not be opened, it is tried again');
        await postpone(ctx.db, its, now, error instanceof ApiError ? error.message : 'Inlet could not open it. The log of the server says why.');
      }
    }
  }
}

/** Wishes whose support database or submission is gone: no foreign key deletes them, so that a submission waits for neither. */
export const forgetLostWishes = (db: Db, which?: SQL) =>
  db.delete(l).where(freeWishes(and(which, sql`(not exists (select 1 from ${supportDatabases} where ${supportDatabases.id} = ${l.supportDatabaseId}) or not exists (select 1 from ${submissions} where ${submissions.id} = ${l.submissionId}))`)));

/**
 * SU-142: what rules still want here of the person who is erased, and what was given up, or the worker would open their conversation a moment later. By the ID or the
 * address that the submission carries, in any email answer. Answers how many went.
 *
 * **The caller holds the row of the support database** (`for no key update`), as `holdForErasure` does at its end: nothing is opened meanwhile, and the worker finds its wish gone.
 * Submissions stay, and a person may still open one of theirs; a wish that a submission writes after this is of something new.
 */
export async function forgetWishesOf(tx: Db, supportDatabaseId: string, subject: SupportErasure): Promise<number> {
  const { kind, id, installationIds = [], before } = subject;
  // As the conversations are found (`byInstallation` of erasure.ts): an installation of the user's, unless it gives another user ID, and nothing that came after `before`.
  const byInstallation = installationIds.length === 0 ? sql`false` : sql`(s.installation_id::text = any(${sql.param(installationIds)}::text[]) and (s.user_id is null or s.user_id = ${id}) and ${before ? sql`s.created_at <= ${before.toISOString()}::timestamptz` : sql`true`})`;
  const theirs = kind === 'address' ? sql`jsonb_path_exists(s.answers, '$.* ? (@.type == "email")')` : kind === 'installation' ? sql`s.installation_id::text = ${id}` : sql`(${before ? sql`false` : sql`s.user_id = ${id}`} or ${byInstallation})`;
  const { rows } = await tx.execute<{ id: string; answers: StoredAnswers }>(sql`
    select s.id, s.answers from submissions s
     where (s.id in (select submission_id from support_submission_links where support_database_id = ${supportDatabaseId} and conversation_id is null) or s.id = any(${sql.param([...unasked.keys()])}::text[])) and ${theirs}`);
  const key = kind === 'address' ? readAddress(id).key : null;
  const ids = rows.flatMap((row) => (key === null || Object.values(row.answers).some((answer) => answer.type === 'email' && normalizeAddress(answer.value)?.key === key) ? [row.id] : []));
  for (const one of ids) unasked.get(one)?.except.add(supportDatabaseId);
  if (ids.length === 0) return 0;
  const gone = await tx.delete(l).where(and(eq(l.supportDatabaseId, supportDatabaseId), isNull(l.conversationId), isAnyOf(l.submissionId, ids)));
  return gone.rowCount ?? 0;
}

// --- The rules -----------------------------------------------------------------------------------------------------

const RULES_MAX = 20;

export type RuleProblem = 'question_gone' | 'options_gone' | 'some_options_gone';
export type RuleView = {
  id: string;
  /** Names and labels are null for who cannot read that feedback database, and labels of what the form no longer has. */
  feedbackDatabase: { id: string; name: string | null };
  question: { id: string; label: string | null } | null;
  options: { id: string; label: string | null }[] | null;
  problem: RuleProblem | null;
  createdAt: Date;
};

const choiceIn = (definition: FormDefinition, questionId: string) => {
  const question = questionsById(definition).get(questionId);
  return question?.type === 'choice' ? question : null;
};

/** By the form that is published. While none is, nothing is said: it may come back as it was. */
function problemOf(definition: FormDefinition | null, questionId: string | null, optionIds: string[] | null): RuleProblem | null {
  if (definition === null || questionId === null) return null;
  const question = choiceIn(definition, questionId);
  if (!question) return 'question_gone';
  const left = optionIds!.filter((id) => question.options.some((option) => option.id === id));
  return left.length === 0 ? 'options_gone' : left.length < optionIds!.length ? 'some_options_gone' : null;
}

export async function listRules(ctx: AppContext, principal: Principal, supportDatabaseId: string): Promise<RuleView[]> {
  const rows = await ctx.db.select({ rule: r, database: feedbackDatabases }).from(r).innerJoin(feedbackDatabases, eq(feedbackDatabases.id, r.feedbackDatabaseId)).where(eq(r.supportDatabaseId, supportDatabaseId)).orderBy(asc(r.createdAt), asc(r.id));
  if (rows.length === 0) return [];
  const readable = new Set(await listAccessibleDatabaseIds(ctx.db, principal));
  const forms = new Map<string, FormDefinition | null>();
  for (const { rule, database } of rows) {
    if (rule.questionId === null || forms.has(database.id)) continue;
    forms.set(database.id, database.activeVersionId === null ? null : ((await getVersionById(ctx.db, database.activeVersionId))?.definition ?? null));
  }
  return rows.map(({ rule: { id, questionId, optionIds, createdAt }, database }) => {
    const definition = forms.get(database.id) ?? null;
    const canRead = readable.has(database.id);
    const question = questionId !== null && canRead && definition ? choiceIn(definition, questionId) : null;
    return {
      id, createdAt,
      feedbackDatabase: { id: database.id, name: canRead ? database.name : null },
      question: questionId === null ? null : { id: questionId, label: question?.label ?? null },
      options: optionIds && optionIds.map((option) => ({ id: option, label: question?.options.some((one) => one.id === option) ? optionLabel(definition!, option) : null })),
      problem: problemOf(definition, questionId, optionIds),
    };
  });
}

export type RuleInput = { feedbackDatabaseId: string; questionId?: string | undefined; optionIds?: string[] | undefined };

/** SU-071. The caller has checked that they are an Admin of the support database, and no key; this, that they are one of the other. */
export async function addRule(ctx: AppContext, principal: Principal, { database }: Pick<SupportDatabaseAccess, 'database'>, { feedbackDatabaseId, questionId, optionIds }: RuleInput): Promise<RuleView> {
  const feedback = await requireDatabase(ctx.db, principal, feedbackDatabaseId, 'admin');
  // A member may administer one of another project.
  if (feedback.database.projectId !== database.projectId) throw errors.databaseNotFound();
  if ((questionId === undefined) !== (optionIds === undefined)) throw invalidField(questionId === undefined ? 'questionId' : 'optionIds', 'Give a choice question with the options that count, or neither for every submission.');
  if (questionId !== undefined) {
    const version = feedback.database.activeVersionId === null ? null : await getVersionById(ctx.db, feedback.database.activeVersionId);
    if (!version) throw invalidField('questionId', 'This feedback database has no published form. Publish it, then choose a question.');
    const problem = problemOf(version.definition, questionId, optionIds!);
    if (problem === 'question_gone') throw invalidField('questionId', 'The published form has no choice question with that ID.');
    if (problem) throw invalidField('optionIds', 'The published form does not have all of these options.');
  }
  const id = newId('submissionRule');
  await inDatabase(ctx, database.id, async (tx) => {
    // One at a time, for the count.
    await tx.execute(sql`select id from support_databases where id = ${database.id} for no key update`);
    if ((await tx.$count(r, eq(r.supportDatabaseId, database.id))) >= RULES_MAX) throw apiError('support_limit_reached', `A support database has at most ${RULES_MAX} rules. Remove one first.`);
    // What the foreign key asks for, which a deletion of a large feedback database may hold for long.
    if ((await lockSoon(tx, sql`select id from feedback_databases where id = ${feedbackDatabaseId} for key share`)).length === 0) throw errors.databaseNotFound();
    await tx.insert(r).values({ id, supportDatabaseId: database.id, feedbackDatabaseId, questionId: questionId ?? null, optionIds: optionIds ? [...new Set(optionIds)] : null, createdBy: actorOf(principal).userId });
    await recordSupportActivity(tx, { databaseId: database.id, kind: 'rule_added', principal, subjectId: id, details: { feedbackDatabaseId, ...(optionIds && { options: new Set(optionIds).size }) } });
  });
  const made = (await listRules(ctx, principal, database.id)).find((rule) => rule.id === id);
  if (!made) throw apiError('not_found', 'That rule was removed at this moment.');
  return made;
}

/** What it wanted already is still opened. */
export const deleteRule = (ctx: AppContext, principal: Principal, supportDatabaseId: string, ruleId: string): Promise<void> =>
  inDatabase(ctx, supportDatabaseId, async (tx) => {
    const [gone] = await tx.delete(r).where(and(eq(r.id, ruleId), eq(r.supportDatabaseId, supportDatabaseId))).returning({ feedbackDatabaseId: r.feedbackDatabaseId });
    if (!gone) throw apiError('not_found', 'That rule does not exist.');
    await recordSupportActivity(tx, { databaseId: supportDatabaseId, kind: 'rule_deleted', principal, subjectId: ruleId, details: gone });
  });

// --- On the page of the submission (FR-213), and in the conversation (SU-010) -----------------------------------------

export type SubmissionSupport = {
  supportDatabaseId: string;
  name: string;
  mayOpen: boolean;
  conversation: { id: string; number: number; state: SupportState; assignee: string | null; filtered: boolean } | null;
  /** A rule wants one, and it is on its way. */
  pending: boolean;
  problem: string | null;
  /** SU-070, said before one is opened: why nobody would receive a reply. Null: an email would reach them, or there is nothing to open. */
  unreachable: 'no_address' | 'not_linked' | 'suppressed' | 'channel_problem' | null;
};

/** By the address alone: a user ID is claimed, and shows nothing to anybody. */
async function unreachableBy(tx: Db, database: typeof supportDatabases.$inferSelect, typed: string | null): Promise<SubmissionSupport['unreachable']> {
  const address = await outsideAddressOf(tx, database.id, typed);
  if (!address) return 'no_address';
  const channel = await channelOf(tx, database);
  if (!channel) return 'not_linked';
  if (channel.problem) return 'channel_problem';
  const [refusal] = await refusalsFor(tx, channel.emailDatabase, [{ contactId: null, stream: 'transactional', critical: false, listId: null, addressNormalized: address.key }]);
  return refusal ? 'suppressed' : null;
}

/** Each support database of the project that the reader can read, and no word of the others. The caller has checked that they may read the submission. */
export async function supportOfSubmission(ctx: AppContext, principal: Principal, feedbackDatabaseId: string, submissionId: string): Promise<SubmissionSupport[]> {
  const submission = await getSubmission(ctx, feedbackDatabaseId, submissionId);
  const typed = addressIn(submission);
  return besideAPage(ctx, async (inPlace, forRights) => {
    const databases = await forRights(async (tx, goOn) => {
      const rows = await tx
        .select()
        .from(supportDatabases)
        .where(and(sql`${supportDatabases.projectId} = (select project_id from feedback_databases where id = ${feedbackDatabaseId})`, inArray(supportDatabases.id, await listAccessibleSupportDatabaseIds(tx, principal))))
        .orderBy(asc(supportDatabases.name), asc(supportDatabases.id));
      const found: { row: (typeof rows)[number]; mayOpen: boolean }[] = [];
      for (const row of rows) {
        goOn();
        const role = await supportDatabaseRoleOf(tx, principal, row);
        found.push({ row, mayOpen: role === 'creator' || role === 'admin' });
      }
      return found;
    });
    if (databases.length === 0) return [];
    return inPlace(async (tx, goOn) => {
      const links = await tx
        .select({ supportDatabaseId: l.supportDatabaseId, nextAttemptAt: l.nextAttemptAt, problem: l.problem, id: c.id, number: c.number, state: c.state, filteredReason: c.filteredReason, assignee: users.displayName })
        .from(l)
        .leftJoin(c, eq(c.id, l.conversationId))
        .leftJoin(users, eq(users.id, c.assigneeId))
        .where(eq(l.submissionId, submissionId));
      const all: SubmissionSupport[] = [];
      for (const { row, mayOpen } of databases) {
        goOn();
        const link = links.find(({ supportDatabaseId }) => supportDatabaseId === row.id);
        const has = link?.id != null;
        all.push({
          supportDatabaseId: row.id, name: row.name, mayOpen,
          conversation: has ? { id: link.id!, number: link.number!, state: link.state!, assignee: link.assignee, filtered: link.filteredReason !== null } : null,
          pending: link !== undefined && !has && link.nextAttemptAt !== null,
          problem: has ? null : (link?.problem ?? null),
          unreachable: has || !mayOpen ? null : await unreachableBy(tx, row, typed),
        });
      }
      return all;
    });
  });
}

export type SubmissionLinkView = { submissionId: string; readable: boolean; deleted: boolean; feedbackDatabaseId: string | null; feedbackDatabaseName: string | null };

/** SU-010. As with a crash group (SU-072), who cannot read it is told that there is one, and not whether it was deleted while its database is there. */
export async function submissionsOf(ctx: AppContext, principal: Principal, conversationId: string): Promise<SubmissionLinkView[]> {
  const links = await ctx.db.select({ submissionId: l.submissionId, databaseId: l.feedbackDatabaseId }).from(l).where(eq(l.conversationId, conversationId)).orderBy(asc(l.createdAt), asc(l.submissionId));
  if (links.length === 0) return [];
  const there = new Set((await ctx.db.select({ id: submissions.id }).from(submissions).where(inArray(submissions.id, links.map(({ submissionId }) => submissionId)))).map(({ id }) => id));
  const databases = await ctx.db.select({ id: feedbackDatabases.id, name: feedbackDatabases.name }).from(feedbackDatabases).where(inArray(feedbackDatabases.id, links.map(({ databaseId }) => databaseId)));
  const names = new Map(databases.map(({ id, name }) => [id, name]));
  const accessible = new Set(await listAccessibleDatabaseIds(ctx.db, principal));
  return links.map(({ submissionId, databaseId }) => {
    const readable = names.has(databaseId) && accessible.has(databaseId);
    return { submissionId, readable, deleted: !names.has(databaseId) || (readable && !there.has(submissionId)), feedbackDatabaseId: readable ? databaseId : null, feedbackDatabaseName: readable ? names.get(databaseId)! : null };
  });
}
