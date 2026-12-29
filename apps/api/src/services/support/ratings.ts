import { timingSafeEqual } from 'node:crypto';
import { and, asc, eq, inArray, sql, type SQLWrapper } from 'drizzle-orm';
import { isId, sanitizeText } from '@inlet/shared';
import { wordsFor } from '@inlet/shared/email';
import { SUPPORT_LIMITS, type ClientRating } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportConversations, supportDatabases, supportEntries, supportRatings, type SupportConversationRow, type SupportDatabaseRow, type SupportEmailRow, type SupportRatingRow } from '../../db/schema.js';
import { ownAddress } from '../email/public-url.js';
import { secretWord } from './reply-address.js';
import { applyCause, endOf, toldState, updateConversation } from './timeline.js';
import { queueSupportEvents } from './webhook-events.js';

/**
 * Whether a person was helped (SU-125): "Did this solve your problem?", asked about each solution, which is known by when it was (`solved_at`).
 *
 * **What is asked about** is the last solution that the person knows of (`toldState`): not one of a reply on its way, which may be taken back. Only one by a
 * member or a key, and nothing in Filtered. An automatic one asks nothing, and a reply that then says "solved" once more solves nothing: it stays the automatic one.
 *
 * **Until when.** A first answer is taken as long as the person can open the conversation again (SU-013), also once they, or anybody, have. An answer may be changed
 * for seven days from the first. Both end with the next solution, which has a question of its own: a No about an earlier one would not open the conversation, and they would think it had.
 */

const r = supportRatings;
const FIRST_MS = SUPPORT_LIMITS.reopenDays * 86_400_000;
const CHANGE_MS = 7 * 86_400_000;

type Told = Pick<SupportConversationRow, 'state' | 'solvedAt'>;
type Facts = { solved: { at: string; team: boolean }[]; last: (Pick<SupportRatingRow, 'answer' | 'comment'> & { solution: string; at: string }) | null };

/** What `ratingOf` needs of a conversation. Null where nothing is asked: an Admin wants no ratings, or it is in Filtered. */
export const ratingFacts = (conversationId: SQLWrapper | string) => sql<Facts | null>`(select json_build_object(
    'solved', (select coalesce(json_agg(json_build_object('at', a.created_at, 'team', num_nonnulls(a.user_id, a.credential_id) = 1)), '[]') from support_entries a where a.conversation_id = q.id and a.activity_kind = 'state_changed' and a.details ->> 'to' = 'solved'),
    'last', (select json_build_object('solution', g.solution, 'answer', g.answer, 'comment', g.comment, 'at', g.created_at) from support_ratings g where g.conversation_id = q.id order by g.solution desc limit 1))
  from support_conversations q join support_databases b on b.id = q.support_database_id where q.id = ${conversationId} and b.ratings and q.filtered_reason is null)`;

async function factsOf(tx: Db, conversationId: string): Promise<Facts | null> {
  const { rows } = await tx.execute<{ facts: Facts | null }>(sql`select ${ratingFacts(conversationId)} as facts`);
  return rows[0]!.facts;
}

/** By the activity that was written with it, a moment after its time was taken. */
function isByTeam({ solved }: Facts, solution: Date): boolean {
  const far = (at: string) => Math.abs(Date.parse(at) - solution.getTime());
  return solved.length > 0 && solved.reduce((one, other) => (far(other.at) < far(one.at) ? other : one)).team;
}

/** What the person is shown. `told`: the state they know of. */
export function ratingOf(facts: Facts | null, told: Told, now: number, mayWrite: boolean): ClientRating | null {
  if (!facts) return null;
  const { last } = facts;
  const solved = told.solvedAt?.getTime() ?? -Infinity;
  if (last && Date.parse(last.solution) >= solved) return { solution: new Date(last.solution).toISOString(), canRate: mayWrite && now - Date.parse(last.at) <= CHANGE_MS, answer: last.answer, comment: last.comment };
  if (told.state !== 'solved' || now - solved > FIRST_MS || !isByTeam(facts, told.solvedAt!)) return null;
  return { solution: told.solvedAt!.toISOString(), canRate: mayWrite, answer: null, comment: null };
}

type Asked = { told: Told; given: SupportRatingRow | undefined };

/** What an answer about `solution` would meet. Null: none is taken. `isProven`: the solution was read from a link of ours, and not told by an application. */
export async function askedAbout(tx: Db, conversation: SupportConversationRow, solution: Date, now: number, isProven: boolean): Promise<Asked | null> {
  // Also a date that the database does not know, such as one of the year 0.
  if (now - solution.getTime() > FIRST_MS + CHANGE_MS) return null;
  const facts = await factsOf(tx, conversation.id);
  if (!facts) return null;
  const told = await toldState(tx, conversation);
  if (told.solvedAt && told.solvedAt > solution) return null;
  const [given] = await tx.select().from(r).where(and(eq(r.conversationId, conversation.id), eq(r.solution, solution)));
  if (given) return now - given.createdAt.getTime() <= CHANGE_MS ? { told, given } : null;
  // One of a conversation that was merged into this one is not this one's `solvedAt`.
  const isOne = isProven || told.solvedAt?.getTime() === solution.getTime();
  return isOne && now - solution.getTime() <= FIRST_MS && isByTeam(facts, solution) ? { told, given } : null;
}

/** Plain text, as a form or an application sends it. Null when nothing was written. */
export const commentOf = (text: string): string | null => sanitizeText(text).replace(/\r\n?/g, '\n').trim() || null;

export type RatingInput = { solution: Date; answer: 'yes' | 'no'; /** Undefined: what was written with this same answer stays. */ comment?: string | null | undefined; by: SupportRatingRow['by'] };

/**
 * Under the lock of the conversation, in a transaction that tells what changed (`tellChanges`) and the person's memory (`personSees`). False when no answer is
 * taken. The same one again changes nothing, so a repeat is harmless.
 *
 * A No opens the conversation once: not when No was the answer already, nor where the person knows it as open.
 */
export async function rate(tx: Db, conversation: SupportConversationRow, participantId: string, { solution, answer, comment, by }: RatingInput, now: number): Promise<boolean> {
  const asked = await askedAbout(tx, conversation, solution, now, by === 'email');
  if (!asked) return false;
  const { told, given } = asked;
  const isSame = given?.answer === answer;
  const words = comment === undefined ? (isSame ? given.comment : null) : comment;
  if (isSame && words === given.comment) return true;
  const said = { answer, comment: words, by, changedAt: new Date(now) };
  await tx.insert(r).values({ conversationId: conversation.id, solution, createdAt: new Date(now), ...said }).onConflictDoUpdate({ target: [r.conversationId, r.solution], set: said });
  if (answer === 'no' && !isSame && told.state !== 'open') await applyCause(tx, conversation, 'rated_no', { kind: 'person', participantId });
  // Also where nothing else changed: it is measured again by that (measures.ts).
  await updateConversation(tx, conversation, {});
  if (!isSame) await queueSupportEvents(tx, conversation.supportDatabaseId, [{ event: 'conversation.rated', conversationId: conversation.id, answer }]);
  return true;
}

// --- What the team reads ---------------------------------------------------------------------------------

export type RatingView = Omit<SupportRatingRow, 'conversationId'>;

/** SU-141: by conversation, in the order of the solutions. The comment is the words of a stranger. */
export async function ratingsOf(db: Db, conversationIds: string[]): Promise<Map<string, RatingView[]>> {
  const of = new Map<string, RatingView[]>();
  if (conversationIds.length === 0) return of;
  for (const { conversationId, ...one } of await db.select().from(r).where(inArray(r.conversationId, conversationIds)).orderBy(asc(r.solution))) of.set(conversationId, [...(of.get(conversationId) ?? []), one]);
  return of;
}

/** SU-017. Two solutions of one millisecond keep the answer of the conversation that stays. */
export const moveRatings = (tx: Db, fromId: string, intoId: string) =>
  tx.execute(sql`
    with moved as (delete from support_ratings where conversation_id = ${fromId} returning solution, answer, comment, by, created_at, changed_at)
    insert into support_ratings (conversation_id, solution, answer, comment, by, created_at, changed_at) select ${intoId}, moved.* from moved on conflict do nothing`);

// --- The link of the email ----------------------------------------------------------------------------------

/**
 * `/s/r/<conversation>.<solution>.<keyed hash>`. Nothing is stored of it, so it ends with its conversation, by a deletion or an erasure, and with its database. The
 * hash has the form of a reply address, by which `withoutReplyAddresses` takes it out of all that quotes the email: the answer of the person, what a provider says.
 *
 * Whoever has the link can answer, as somebody the email was forwarded to: it shows nothing of the conversation, and what it does can be undone by anybody.
 */
type Holder = Pick<SupportDatabaseRow, 'secret'>;
const wordOf = (database: Holder, conversationId: string, solution: Date): string => secretWord(database, `rating:${conversationId}:${solution.getTime()}`);

export const RATING_PATH = '/s/r/';
export const ratingToken = (database: Holder, conversationId: string, solution: Date): string => `${conversationId}.${solution.getTime().toString(36)}.${wordOf(database, conversationId, solution)}`;

const TOKEN = /^(\w{1,64})\.([0-9a-z]{1,9})\.(r[a-z2-7]{26})$/;
/** Null for what is not a link of ours, or not any more. `conversation`: the one it leads to by now (SU-017). */
export async function openRating(db: Db, token: string): Promise<{ conversation: SupportConversationRow; database: SupportDatabaseRow; solution: Date } | null> {
  const [, id, at, word] = TOKEN.exec(token) ?? [];
  if (!id || !at || !word || !isId('conversation', id)) return null;
  const solution = new Date(parseInt(at, 36));
  if (Number.isNaN(solution.getTime())) return null;
  const c = supportConversations;
  const [found] = await db.select({ database: supportDatabases }).from(c).innerJoin(supportDatabases, eq(supportDatabases.id, c.supportDatabaseId)).where(eq(c.id, id));
  if (!found || !timingSafeEqual(Buffer.from(word), Buffer.from(wordOf(found.database, id, solution)))) return null;
  const [conversation] = await db.select().from(c).where(eq(c.id, endOf(found.database.id, id)));
  return conversation ? { ...found, conversation, solution } : null;
}

/**
 * SU-066: what an email of these replies asks at its foot, when one of them is what solved the conversation and the person knows of nothing since. Under the lock of
 * the conversation, each time that the email gains a reply. For that of the requester alone.
 */
export async function questionFor(ctx: AppContext, tx: Db, conversation: SupportConversationRow, entryIds: string[]): Promise<SupportEmailRow['asks']> {
  const { state, solvedAt } = await toldState(tx, conversation);
  if (state !== 'solved' || !solvedAt || !(await askedAbout(tx, conversation, solvedAt, ctx.now(), false))) return null;
  const e = supportEntries;
  const solution = solvedAt.toISOString();
  const by = (await tx.select({ id: e.id, undo: e.undo }).from(e).where(inArray(e.id, entryIds))).find(({ undo }) => undo?.after.solvedAt === solution && undo.before.solvedAt !== solution);
  if (!by) return null;
  const [database] = await tx.select({ language: supportDatabases.defaultLanguage }).from(supportDatabases).where(eq(supportDatabases.id, conversation.supportDatabaseId));
  const { question, link } = wordsFor(conversation.language ?? database!.language).words.ratingPage;
  return { entryId: by.id, conversationId: conversation.id, solution, question, link, address: `${ownAddress(ctx)}${RATING_PATH}` };
}
