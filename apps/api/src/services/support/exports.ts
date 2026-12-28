import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportConversations, supportEntries, supportParticipants, users } from '../../db/schema.js';
import type { SupportDatabaseAccess } from '../access.js';
import { csvText, jsonText } from '../email/exports.js';
import { badCursor, grouped, readAddress, readCursor, writeCursor } from '../email/suppressions.js';
import { normalizeSubject, type ErasureSubject } from '../erasure.js';
import { conversationsWith } from './erasure.js';
import { selected, tagIdOf, type InboxFilter } from './inbox.js';
import { conversationsBeside, traceIn } from './forgotten-mail.js';
import { isMergedSql } from './participants.js';
import { ratingsOf, type RatingView } from './ratings.js';
import { entryViews, type EntryView } from './replies.js';
import { endOf } from './timeline.js';

/**
 * Exports (SU-141): the conversations a filter selects, for the team, and those of one person, for that person. An image is
 * named and not contained. What is written out is chosen column by column: no secret, hash or proof is among them.
 */

const c = supportConversations;
const p = supportParticipants;

// --- The team's -----------------------------------------------------------------------------------------

/** Mine and Mentions are a member's own, and no selection of the database's. */
export type ExportFilter = Omit<InboxFilter, 'view'> & { view: Exclude<InboxFilter['view'], 'mine' | 'mentions'> };

const PAGE = 100;

const columns = {
  id: c.id,
  number: c.number,
  subject: c.subject,
  state: c.state,
  stateSince: c.stateSince,
  priority: c.priority,
  assignee: { id: users.id, name: users.displayName },
  tags: sql<string[]>`array(select g.name from support_conversation_tags t join support_tags g on g.id = t.tag_id where t.conversation_id = ${c.id} order by g.name_key)`,
  /** SU-072: their IDs. The words are the crash database's, which whoever exports may not read. */
  crashGroups: sql<string[]>`array(select l.crash_group_id from support_crash_links l where l.conversation_id = ${c.id} order by l.created_at, l.crash_group_id)`,
  source: c.source,
  sourceLabel: c.sourceLabel,
  language: c.language,
  appVersion: c.appVersion,
  createdAt: c.createdAt,
  firstRepliedAt: c.firstRepliedAt,
  lastRepliedAt: c.lastRepliedAt,
  lastPersonAt: c.lastPersonAt,
  lastEntryAt: c.lastEntryAt,
  solvedAt: c.solvedAt,
  timesReopened: c.timesReopened,
  snoozedUntil: c.snoozedUntil,
  snoozedUntilReply: c.snoozedUntilReply,
  /** Its ID, as `crashGroups`. */
  snoozedGroup: c.snoozedGroup,
  filteredReason: c.filteredReason,
  filteredAt: c.filteredAt,
  continues: c.continues,
  firstContext: c.firstContext,
  latestContext: c.latestContext,
  attributes: c.attributes,
  lastPosition: c.lastPosition,
  messages: sql<number>`(select count(*)::int from support_entries m where m.conversation_id = ${c.id} and m.kind = 'message')`,
  replies: sql<number>`(select count(*)::int from support_entries m where m.conversation_id = ${c.id} and m.kind = 'reply')`,
};
const participantColumns = {
  name: p.name, email: p.email, emailCertainty: p.emailCertainty, userId: p.userId, userIdVerified: p.userIdVerified, deviceId: p.deviceId, installationId: p.installationId, sessionId: p.sessionId, sessionIds: p.sessionIds, createdAt: p.createdAt,
};

/** Whole rows with their people. In one state of the database, or a merge between the two queries would take the people away. */
async function rowsOf(tx: Db, where: SQL | undefined, limit = 1) {
  const rows = await tx.select(columns).from(c).leftJoin(users, eq(users.id, c.assigneeId)).where(where).orderBy(asc(c.number)).limit(limit);
  const ids = rows.map(({ id }) => id);
  const people = ids.length === 0 ? [] : await tx.select({ conversationId: p.conversationId, isRequester: p.isRequester, addedAt: p.addedAt, removedAt: p.removedAt, merged: isMergedSql, ...participantColumns }).from(p).where(inArray(p.conversationId, ids)).orderBy(sql`${p.isRequester} desc`, asc(p.createdAt), asc(p.id));
  const of = grouped(people, ({ conversationId }) => conversationId);
  const ratings = await ratingsOf(tx, ids);
  return rows.map((row) => ({ ...row, ratings: ratings.get(row.id) ?? [], participants: (of.get(row.id) ?? []).map(({ conversationId: _, ...one }) => one) }));
}
type Exported = Awaited<ReturnType<typeof rowsOf>>[number];

/** One state of the database for a few queries, and over before anything is written out. */
const atOnce = <T>(ctx: AppContext, work: (tx: Db) => Promise<T>): Promise<T> => ctx.db.transaction(work, { isolationLevel: 'repeatable read', accessMode: 'read only' });

/** Pages by number, which never changes: a conversation that moves in the inbox meanwhile is neither missed nor given twice. The first is read already. */
async function* byNumber<T extends { number: number }>(first: T[], read: (after: number) => Promise<T[]>): AsyncGenerator<T[]> {
  for (let page = first; page.length > 0; page = page.length < PAGE ? [] : await read(page.at(-1)!.number)) yield page;
}

/** All of them: there are never more entries than the last position says. */
const entriesUpTo = (db: Db, conversationId: string, last: number) => entryViews(db, conversationId, lte(supportEntries.position, last), last);
const names = (attachments: { name: string }[]) => attachments.map(({ name }) => name);

const HEADER = [
  'number', 'id', 'subject', 'state', 'priority', 'assignee', 'tags', 'source', 'source_label', 'language', 'app_version',
  'name', 'email', 'email_certainty', 'user_id', 'user_id_verified', 'installation_id', 'session_id',
  'created_at', 'first_replied_at', 'last_replied_at', 'last_person_at', 'last_entry_at', 'solved_at', 'times_reopened', 'messages', 'replies', 'filtered_reason', 'attributes', 'crash_groups', 'rating', 'rating_comment',
];
const iso = (date: Date | null) => date?.toISOString() ?? null;
function lineOf(one: Exported): (string | null)[] {
  const person = one.participants[0];
  // About its last solution that was answered. The JSON has them all.
  const rating = one.ratings.at(-1);
  return [
    String(one.number), one.id, one.subject, one.state, one.priority, one.assignee?.name ?? null, one.tags.join('; '), one.source, one.sourceLabel, one.language, one.appVersion,
    person?.name ?? null, person?.email ?? null, person?.emailCertainty ?? null, person?.userId ?? null, person?.userId ? String(person.userIdVerified) : null, person?.installationId ?? null, person?.sessionId ?? null,
    iso(one.createdAt), iso(one.firstRepliedAt), iso(one.lastRepliedAt), iso(one.lastPersonAt), iso(one.lastEntryAt), iso(one.solvedAt), String(one.timesReopened), String(one.messages), String(one.replies), one.filteredReason, JSON.stringify(one.attributes), one.crashGroups.join(' '), rating?.answer ?? null, rating?.comment ?? null,
  ];
}

/** A merge that had begun when the export did may have committed after it. */
const MERGING_MS = 60_000;

/**
 * The conversations of a JSON export with their entries, each read whole at the moment it is written out.
 *
 * **What is merged meanwhile is not lost.** One that was listed, or that was merged since the export began, is written as the
 * conversation it is in now, in its own place: that one may be in the file already, from before the merge, and the later of the
 * two is the whole of it. When its own turn is still to come, it is passed over then.
 */
async function* wholeConversations(ctx: AppContext, databaseId: string, filter: InboxFilter, first: Listed[], list: (after: number) => Promise<Listed[]>) {
  const early = new Set<string>();
  for await (const page of byNumber(first, list)) {
    for (const { id, number, merged } of page) {
      if (early.has(id)) continue;
      const one = await atOnce(ctx, async (tx) => {
        const [row] = await rowsOf(tx, and(sql`${c.id} = ${endOf(databaseId, id)}`, merged ? selected(databaseId, null, filter) : undefined));
        if (!row) return null;
        const { lastPosition, ...rest } = row;
        const entries = await entriesUpTo(tx, row.id, lastPosition);
        return { ...rest, entries: entries.map((entry) => ({ ...entry, attachments: names(entry.attachments) })) };
      });
      // Deleted since, or merged into one the filter does not select.
      if (!one) continue;
      if (one.id !== id) early.add(one.id);
      yield { listed: number, one };
    }
  }
}
type Listed = { id: string; number: number; /** When it was listed already. */ merged: boolean };

/** Those of the filter after a number, whole, with the ones merged from `since` on. The first are listed before anything is given. */
async function exported(ctx: AppContext, databaseId: string, filter: InboxFilter, since: Date, start: number) {
  const merged = sql<boolean>`${c.mergedInto} is not null`;
  // A merge writes `state_since`, and nothing after it writes to the row.
  const list = (after: number): Promise<Listed[]> =>
    ctx.db.select({ id: c.id, number: c.number, merged }).from(c).where(and(eq(c.supportDatabaseId, databaseId), gt(c.number, after), or(selected(databaseId, null, filter), and(isNotNull(c.mergedInto), gte(c.stateSince, since))))).orderBy(asc(c.number)).limit(PAGE);
  return wholeConversations(ctx, databaseId, filter, await list(start), list);
}
const mergingSince = () => new Date(Date.now() - MERGING_MS);

/**
 * The text of the file, a page at a time, or a conversation at a time with its entries: notes and activities among them, since
 * it is the team's. What waits to be sent is left out: drafts, which are a member's own, and proposals. Nothing is held between
 * two parts, neither a lock nor a transaction, however slow the download: each conversation is as it was when it was read.
 *
 * The first page is read before the first part, so that what fails then is an answer and not a file cut short.
 *
 * ponytail: a transaction for each conversation in JSON, some minutes for 200,000. By pages of entries if that is too long.
 */
export async function* exportConversations(ctx: AppContext, { database }: SupportDatabaseAccess, { filter, format }: { filter: ExportFilter; format: 'json' | 'csv' }): AsyncGenerator<string> {
  const databaseId = database.id;
  const chosen = { ...filter, tag: await tagIdOf(ctx.db, databaseId, filter.tag) };
  const inFile = selected(databaseId, null, chosen);
  if (format === 'csv') {
    const read = (after: number) => atOnce(ctx, (tx) => rowsOf(tx, and(inFile, gt(c.number, after)), PAGE));
    return yield* csvText(HEADER, byNumber(await read(0), read), (one) => [lineOf(one)]);
  }
  const whole = await exported(ctx, databaseId, chosen, mergingSince(), 0);
  const conversations = async function* () {
    for await (const { one } of whole) yield [one];
  };
  yield* jsonText({ supportDatabaseId: databaseId, exportedAt: new Date() }, { conversations: conversations() });
}

/** In characters of JSON. The people who write decide how long a conversation is. */
const PAGE_LENGTH = 200_000;

/**
 * The conversations of the JSON export, a page at a time, for MCP and for programs that follow a cursor. It holds when the
 * export began, so that one merged between two pages is written as in the file, and the last number listed. A page ends before
 * its limit once it is long, and always holds one conversation.
 *
 * ponytail: the first conversation of the next page is read here too, to know that there is one.
 */
export async function exportConversationsPage(ctx: AppContext, { database }: SupportDatabaseAccess, filter: ExportFilter, page: { cursor?: string | undefined; limit: number }) {
  const [began, last] = readCursor(page.cursor, 2) ?? [null, '0'];
  if ((page.cursor !== undefined && began === null) || !/^\d{1,9}$/.test(last!)) throw badCursor();
  const since = began === null ? mergingSince() : new Date(began!);
  // PostgreSQL takes an offset with seconds, which a cursor may hold, and JavaScript does not.
  if (Number.isNaN(since.getTime())) throw badCursor();
  const chosen = { ...filter, tag: await tagIdOf(ctx.db, database.id, filter.tag) };
  const conversations = [];
  let [after, length] = [Number(last), 0];
  for await (const { listed, one } of await exported(ctx, database.id, chosen, since, after)) {
    const own = JSON.stringify(one).length;
    if (conversations.length > 0 && (conversations.length >= page.limit || length + own > PAGE_LENGTH)) {
      return { nextCursor: writeCursor(since.toISOString().replace('T', ' ').replace('Z', '+00'), String(after)), conversations };
    }
    conversations.push(one);
    after = listed;
    length += own;
  }
  return { nextCursor: null, conversations };
}

// --- One person's -------------------------------------------------------------------------------------------

const { id, number, subject, createdAt, source, sourceLabel, language, appVersion, firstContext, latestContext, attributes } = columns;
/** What a conversation holds of a person beside its entries. A merged one keeps its own (SU-017). */
const heldColumns = { id, number, subject, createdAt, source, sourceLabel, language, appVersion, firstContext, latestContext, attributes };
type Held = Pick<Exported, keyof typeof heldColumns>;

type PersonConversation = Held & {
  /** Those that were merged into it, however many merges ago. Their entries are among its own. */
  merged: Held[];
  /** What is held of them there. Several after a merge. */
  person: Omit<Exported['participants'][number], 'isRequester' | 'addedAt' | 'removedAt' | 'merged'>[];
  entries: ToldEntry[];
  /** SU-125. `by` `email`: by the link of an email, which anybody it was forwarded to may have followed. */
  ratings: RatingView[];
  /** What came by email from their address and that their application does not show: nothing proves that they wrote it, or a robot did. */
  unproven: { why: string; messages: ToldEntry[] };
};
type ToldEntry = { kind: 'message' | 'reply'; at: Date; author: string | null; text: string; /** SU-059: what stands folded in the timeline: their signature, and what their mail quotes. */ foldedText: string | null; attachments: string[]; /** SU-055: of a message that came by email. */ email: { verified: boolean; subject: string | null; leftOut: { name: string; reason: string }[] } | null };
export type PersonExport = {
  supportDatabaseId: string;
  exportedAt: Date;
  subject: ErasureSubject;
  about: string;
  conversations: PersonConversation[];
  claimed: PersonConversation[];
  /** SU-057, SU-058: what came from the address in conversations that are somebody else's, by their numbers. */
  inOthers: { why: string; messages: (ToldEntry & { conversation: number })[] };
  notes: { why: string; notes: { conversation: number; at: Date; text: string; attachments: string[] }[] };
};

const ABOUT =
  'What this support database holds of the person: their messages, the replies they were sent, and what was known of them. `claimed` holds the conversations whose author gave this user ID or address without a proof: somebody else may have written them, so read them before you hand them over. Files are named, and can be downloaded in the conversation. `ratings` holds what was answered when they were asked whether it was solved; `by` is `email` where the link of an email was followed, which somebody it was forwarded to may have done. `inOthers` holds what came by email from the address in conversations of others. `foldedText` is what the team sees folded below a message that came by email: the signature, and the earlier messages that it quotes, which others may have written. Left out: what others wrote in these conversations by email, whose words are theirs, and activities, tags, links to crash groups, blocks, drafts and proposed replies, which are the team’s. The other databases of the project may hold more of the person, such as crash reports, submissions, usage and email, and are not in this file: export it there.';
const UNPROVEN =
  'These arrived by email under the address of the person, and nothing proves that they wrote them: the sender could not be verified, or the message is automatic, blocked, judged spam, or could not be read. Read them before you hand them over.';
const IN_OTHERS =
  'These came by email from this address, in conversations that are somebody else’s, whose other entries are not given here. Where `verified` is false, nothing proves that the person wrote them. `foldedText` may quote what others wrote. Read them before you hand them over.';
const NOTES =
  'These notes were written by the team for itself, and are not in the conversations above. The law of some countries gives a person a right to them too. Decide whether to hand them over, and take out what is about somebody else.';

const toldEntry = ({ kind, email, releasedAt, createdAt: at, shownName, text, attachments }: EntryView): ToldEntry => ({
  kind: kind as ToldEntry['kind'], at: releasedAt ?? at, author: kind === 'reply' ? (shownName ?? 'Support') : null, text: text!, foldedText: email?.foldedText ?? null, attachments: names(attachments),
  email: email && { verified: email.verified, subject: email.subject, leftOut: email.leftOut },
});

/**
 * SU-141: to answer a request for access. It is meant to be handed over, so it names no member but as they are shown to people,
 * and gives a reply only once it was sent. Held whole in memory: it is what one person wrote.
 */
export async function exportPerson(ctx: AppContext, { database }: SupportDatabaseAccess, asked: ErasureSubject): Promise<PersonExport> {
  const wanted = normalizeSubject(asked);
  const answer: PersonExport = { supportDatabaseId: database.id, exportedAt: new Date(ctx.now()), subject: wanted, about: ABOUT, conversations: [], claimed: [], inOthers: { why: IN_OTHERS, messages: [] }, notes: { why: NOTES, notes: [] } };
  return atOnce(ctx, async (tx) => {
    const found = new Map((await conversationsWith(tx, database.id, wanted)).map((one) => [one.id, one.how]));
    const rows = await tx.select({ ...heldColumns, lastPosition: c.lastPosition }).from(c).where(inArray(c.id, [...found.keys()])).orderBy(asc(c.number));
    for (const { lastPosition, ...row } of rows) {
      const into = sql`(
        with recursive whole as (
          select m.id from support_conversations m where m.merged_into = ${row.id} union select m.id from support_conversations m join whole on m.merged_into = whole.id
        ) select id from whole)`;
      const merged = await tx.select(heldColumns).from(c).where(sql`${c.id} in ${into}`).orderBy(asc(c.number));
      const person = await tx.select(participantColumns).from(p).where(and(eq(p.conversationId, row.id), isNull(p.addedAt))).orderBy(sql`${p.isRequester} desc`, asc(p.createdAt), asc(p.id));
      const theirs = new Set((await tx.select({ id: p.id }).from(p).where(and(eq(p.conversationId, row.id), isNull(p.addedAt)))).map((one) => one.id));
      const entries = await entriesUpTo(tx, row.id, lastPosition);
      const told = (shown: boolean) => entries.flatMap((entry): ToldEntry[] => {
        const { kind, email } = entry;
        if ((kind !== 'message' && kind !== 'reply') || entry.status === 'leaving') return [];
        // SU-057: not a word of a stranger, nor of whom a member added.
        if (email && !theirs.has(entry.author.id ?? '')) return [];
        // One without text is not shown to them either, and is proven all the same.
        if (shown === (email !== null && !(email.shownToPerson || (email.verified && !email.automatic && !email.folded && !email.fault)))) return [];
        return [toldEntry(entry)];
      });
      answer[found.get(row.id) === 'claimed' ? 'claimed' : 'conversations'].push({ ...row, merged, person, entries: told(true), ratings: (await ratingsOf(tx, [row.id])).get(row.id) ?? [], unproven: { why: UNPROVEN, messages: told(false) } });
      answer.notes.notes.push(...entries.flatMap((entry) => (entry.kind === 'note' ? [{ conversation: row.number, at: entry.createdAt, text: entry.text!, attachments: names(entry.attachments) }] : [])));
    }
    if (wanted.kind === 'address') {
      const key = readAddress(wanted.id).key;
      for (const id of await conversationsBeside(tx, database.id, key, [...found.keys()])) {
        const { entryIds } = await traceIn(tx, id, key, []);
        const [row] = entryIds.length === 0 ? [] : await tx.select({ number: c.number }).from(c).where(eq(c.id, id));
        if (row) for (const entry of await entryViews(tx, id, inArray(supportEntries.id, entryIds), entryIds.length)) answer.inOthers.messages.push({ conversation: row.number, ...toldEntry(entry) });
      }
    }
    return answer;
  });
}
