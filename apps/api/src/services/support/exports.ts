import { and, asc, eq, gt, inArray, lte, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { supportConversations, supportEntries, supportParticipants, users } from '../../db/schema.js';
import type { SupportDatabaseAccess } from '../access.js';
import { csvText, jsonText } from '../email/exports.js';
import { grouped } from '../email/suppressions.js';
import { normalizeSubject, type ErasureSubject } from '../erasure.js';
import { conversationsWith } from './erasure.js';
import { selected, tagIdOf, type InboxFilter } from './inbox.js';
import { entryViews } from './replies.js';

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
  name: p.name, email: p.email, emailCertainty: p.emailCertainty, userId: p.userId, userIdVerified: p.userIdVerified, deviceId: p.deviceId, installationId: p.installationId, sessionId: p.sessionId, createdAt: p.createdAt,
};

/** By number, which never changes: a conversation that moves in the inbox meanwhile is neither missed nor given twice. */
async function pageAfter(ctx: AppContext, databaseId: string, filter: InboxFilter, number: number) {
  const rows = await ctx.db.select(columns).from(c).leftJoin(users, eq(users.id, c.assigneeId)).where(and(selected(databaseId, null, filter), gt(c.number, number))).orderBy(asc(c.number)).limit(PAGE);
  const ids = rows.map(({ id }) => id);
  const people = ids.length === 0 ? [] : await ctx.db.select({ conversationId: p.conversationId, isRequester: p.isRequester, ...participantColumns }).from(p).where(inArray(p.conversationId, ids)).orderBy(sql`${p.isRequester} desc`, asc(p.createdAt), asc(p.id));
  const of = grouped(people, ({ conversationId }) => conversationId);
  return rows.map((row) => ({ ...row, participants: (of.get(row.id) ?? []).map(({ conversationId: _, ...one }) => one) }));
}
type Exported = Awaited<ReturnType<typeof pageAfter>>[number];

/** All of them: there are never more entries than the last position says. */
const entriesUpTo = (ctx: AppContext, conversationId: string, last: number) => entryViews(ctx.db, conversationId, lte(supportEntries.position, last), last);
const names = (attachments: { name: string }[]) => attachments.map(({ name }) => name);

const HEADER = [
  'number', 'id', 'subject', 'state', 'priority', 'assignee', 'tags', 'source', 'source_label', 'language', 'app_version',
  'name', 'email', 'email_certainty', 'user_id', 'user_id_verified', 'installation_id', 'session_id',
  'created_at', 'first_replied_at', 'last_replied_at', 'last_person_at', 'last_entry_at', 'solved_at', 'times_reopened', 'messages', 'replies', 'filtered_reason', 'attributes',
];
const iso = (date: Date | null) => date?.toISOString() ?? null;
function lineOf(one: Exported): (string | null)[] {
  const person = one.participants[0];
  return [
    String(one.number), one.id, one.subject, one.state, one.priority, one.assignee?.name ?? null, one.tags.join('; '), one.source, one.sourceLabel, one.language, one.appVersion,
    person?.name ?? null, person?.email ?? null, person?.emailCertainty ?? null, person?.userId ?? null, person?.userId ? String(person.userIdVerified) : null, person?.installationId ?? null, person?.sessionId ?? null,
    iso(one.createdAt), iso(one.firstRepliedAt), iso(one.lastRepliedAt), iso(one.lastPersonAt), iso(one.lastEntryAt), iso(one.solvedAt), String(one.timesReopened), String(one.messages), String(one.replies), one.filteredReason, JSON.stringify(one.attributes),
  ];
}

/**
 * The text of the file, a page at a time, or a conversation at a time with its entries: notes and activities among them, since
 * it is the team's. What waits to be sent is left out: drafts, which are a member's own, and proposals. Nothing is held between
 * two parts, neither a lock nor a transaction, however slow the download: each conversation is as it was when it was read.
 *
 * The first page is read before the first part, so that what fails then is an answer and not a file cut short.
 *
 * ponytail: one query for the entries of each conversation, some minutes for 200,000. By pages of entries if that is too long.
 */
export async function* exportConversations(ctx: AppContext, { database }: SupportDatabaseAccess, { filter, format }: { filter: ExportFilter; format: 'json' | 'csv' }): AsyncGenerator<string> {
  const chosen = { ...filter, tag: await tagIdOf(ctx.db, database.id, filter.tag) };
  const first = await pageAfter(ctx, database.id, chosen, 0);
  const pages = async function* () {
    for (let page = first; page.length > 0; page = page.length < PAGE ? [] : await pageAfter(ctx, database.id, chosen, page.at(-1)!.number)) yield page;
  };
  if (format === 'csv') return yield* csvText(HEADER, pages(), (one) => [lineOf(one)]);
  const whole = async function* () {
    for await (const page of pages()) {
      for (const { lastPosition, ...one } of page) {
        const entries = await entriesUpTo(ctx, one.id, lastPosition);
        yield [{ ...one, entries: entries.map((entry) => ({ ...entry, attachments: names(entry.attachments) })) }];
      }
    }
  };
  yield* jsonText({ supportDatabaseId: database.id, exportedAt: new Date() }, { conversations: whole() });
}

// --- One person's -------------------------------------------------------------------------------------------

type PersonConversation = Pick<Exported, 'id' | 'number' | 'subject' | 'createdAt' | 'source' | 'language' | 'appVersion' | 'firstContext' | 'latestContext' | 'attributes'> & {
  /** What is held of them there. Several after a merge. */
  person: Omit<Exported['participants'][number], 'isRequester'>[];
  entries: { kind: 'message' | 'reply'; at: Date; author: string | null; text: string; attachments: string[] }[];
};
export type PersonExport = {
  supportDatabaseId: string;
  exportedAt: Date;
  subject: ErasureSubject;
  about: string;
  conversations: PersonConversation[];
  claimed: PersonConversation[];
  notes: { why: string; notes: { conversation: number; at: Date; text: string; attachments: string[] }[] };
};

const ABOUT =
  'What this support database holds of the person: their messages, the replies they were sent, and what was known of them. `claimed` holds the conversations whose author gave this user ID or address without a proof: somebody else may have written them, so read them before you hand them over. Images are named, and can be downloaded in the conversation. Left out: activities, tags, blocks, drafts and proposed replies, which are the team’s.';
const NOTES =
  'These notes were written by the team for itself, and are not in the conversations above. The law of some countries gives a person a right to them too. Decide whether to hand them over, and take out what is about somebody else.';

/**
 * SU-141: to answer a request for access. It is meant to be handed over, so it names no member but as they are shown to people,
 * and gives a reply only once it was sent. Held whole in memory: it is what one person wrote.
 */
export async function exportPerson(ctx: AppContext, { database }: SupportDatabaseAccess, asked: ErasureSubject): Promise<PersonExport> {
  const subject = normalizeSubject(asked);
  const found = new Map((await conversationsWith(ctx.db, database.id, subject)).map(({ id, claimed }) => [id, claimed]));
  const answer: PersonExport = { supportDatabaseId: database.id, exportedAt: new Date(ctx.now()), subject, about: ABOUT, conversations: [], claimed: [], notes: { why: NOTES, notes: [] } };
  if (found.size === 0) return answer;
  const { id, number, subject: title, createdAt, source, language, appVersion, firstContext, latestContext, attributes, lastPosition } = columns;
  const rows = await ctx.db.select({ id, number, subject: title, createdAt, source, language, appVersion, firstContext, latestContext, attributes, lastPosition }).from(c).where(inArray(c.id, [...found.keys()])).orderBy(asc(c.number));
  for (const { lastPosition: last, ...row } of rows) {
    const person = await ctx.db.select(participantColumns).from(p).where(eq(p.conversationId, row.id)).orderBy(sql`${p.isRequester} desc`, asc(p.createdAt), asc(p.id));
    const entries = await entriesUpTo(ctx, row.id, last);
    const told = entries.flatMap((entry) => {
      const { kind } = entry;
      if ((kind !== 'message' && kind !== 'reply') || entry.status === 'leaving') return [];
      return [{ kind, at: entry.releasedAt ?? entry.createdAt, author: kind === 'reply' ? (entry.shownName ?? 'Support') : null, text: entry.text!, attachments: names(entry.attachments) }];
    });
    answer[found.get(row.id) ? 'claimed' : 'conversations'].push({ ...row, person, entries: told });
    answer.notes.notes.push(...entries.flatMap((entry) => (entry.kind === 'note' ? [{ conversation: row.number, at: entry.createdAt, text: entry.text!, attachments: names(entry.attachments) }] : [])));
  }
  return answer;
}
