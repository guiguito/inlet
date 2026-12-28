import { and, eq, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { sanitizeText } from '@inlet/shared';
import { SUPPORT_VIEWS, type SupportState, type SupportView, type TagColor } from '@inlet/shared/support-core';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportConversations, supportDrafts, supportEntries, supportParticipants, supportReadMarkers, supportTags, users, type SupportConversationRow, type SupportParticipantRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { SupportDatabaseAccess } from '../access.js';
import { invalidField } from '../email/databases.js';
import { readCursor, writeCursor } from '../email/suppressions.js';
import { tagKey } from './library.js';
import { COUNTED_LIVE, rememberCount } from './live.js';
import { participantsOf, type ParticipantView } from './participants.js';
import { presenceOf } from './presence.js';
import { proposalOf, staleSql, type ProposalView } from './proposals.js';
import { ratingsOf, type RatingView } from './ratings.js';
import { entryViews, findConversation, type EntryView } from './replies.js';
import { inDatabase } from './timeline.js';

/**
 * What the team reads (SU-084, SU-100, SU-110 to SU-112): the views and their counts, search, one
 * conversation, and what is new to each member.
 *
 * Twenty members ask every four seconds, over 200,000 conversations: a page is found first, by an index
 * and in its order, and only then is each of its rows read whole.
 *
 * `reader` is a user ID, or null for a key, which has no Mine, no Mentions, no marker, no draft, and is
 * not told who is present. The caller has checked that they may read the database, at this request: that
 * is also what keeps a mention from somebody who lost access since.
 */

export { COUNTED_LIVE, SUPPORT_VIEWS, type SupportView };

const c = supportConversations;
const p = supportParticipants;
const m = supportReadMarkers;

export type InboxFilter = {
  view: SupportView;
  /** Its ID, or its name whatever its case. */
  tag?: string | undefined;
  assigneeId?: string | undefined;
  channel?: 'app' | 'email' | undefined;
  priority?: 'normal' | 'urgent' | undefined;
  state?: SupportState | undefined;
  /** Canonical BCP 47. `fr` holds `fr-CA` too. */
  language?: string | undefined;
  appVersion?: string | undefined;
  /** When it was created: from this instant, and before that one. */
  from?: string | undefined;
  to?: string | undefined;
  /** CR-122: those linked to this crash group, and with `waits` those of them that wait for it. */
  crashGroupId?: string | undefined;
  waits?: boolean | undefined;
};
type Page = { cursor?: string | undefined; limit: number };

// --- The views (SU-110) --------------------------------------------------------------------------------

/** What the inbox holds: neither filtered (SU-063) nor merged into another (SU-017). As the indexes have it. */
const held = sql`${c.filteredReason} is null and ${c.mergedInto} is null`;
const filtered = sql`${c.filteredReason} is not null and ${c.mergedInto} is null`;
/** SU-015: a snoozed one leaves the team's views. */
const awake = sql`${c.snoozedUntil} is null and not ${c.snoozedUntilReply} and ${c.snoozedGroup} is null`;
/**
 * SU-124: somebody waits for the team for longer than the reply target. False, or null, without a target, and of one that is snoozed or in Filtered. One that
 * a member set to `waiting` without a reply is not Late either: they said that it is the person's turn. The longest wait is the first
 * of To answer, so those that are Late come before the others there.
 */
export const isLateSql = (now: number): SQL =>
  sql`${held} and ${awake} and ${c.state} in ('new', 'open') and ${c.awaitingSince} < ${new Date(now).toISOString()}::timestamptz - (select d.reply_target_hours * interval '1 hour' from support_databases d where d.id = ${c.supportDatabaseId})`;
/** The same as a column. Not for a `where`: no index is found through `coalesce`. */
export const lateSql = (now: number): SQL<boolean> => sql<boolean>`coalesce(${isLateSql(now)}, false)`;
const unsolved = sql`${c.state} in ('new', 'open', 'waiting')`;

type View = { where: (reader: string | null) => SQL; at: PgColumn; longest?: true };

/** `at` is what a view is ordered by, the latest first, or the earliest first and those without one last. */
const VIEWS: Record<SupportView, View> = {
  mine: { where: (reader) => sql`${held} and ${awake} and ${unsolved} and ${c.assigneeId} = ${reader}`, at: c.lastEntryAt },
  mentions: {
    where: (reader) => sql`${held} and ${c.id} in (
      select n.conversation_id from support_mentions s join support_entries n on n.id = s.entry_id
       where s.user_id = ${reader} and s.seen_at is null)`,
    at: c.lastEntryAt,
  },
  unassigned: { where: () => sql`${held} and ${awake} and ${unsolved} and ${c.assigneeId} is null`, at: c.lastEntryAt },
  to_answer: { where: () => sql`${held} and ${awake} and ${c.state} in ('new', 'open')`, at: c.awaitingSince, longest: true },
  waiting: { where: () => sql`${held} and ${awake} and ${c.state} = 'waiting'`, at: c.lastEntryAt },
  // The next to come back first.
  snoozed: { where: () => sql`${held} and (${c.snoozedUntil} is not null or ${c.snoozedUntilReply} or ${c.snoozedGroup} is not null)`, at: c.snoozedUntil, longest: true },
  solved: { where: () => sql`${held} and ${c.state} = 'solved'`, at: c.lastEntryAt },
  filtered: { where: () => filtered, at: c.filteredAt },
  all: { where: () => held, at: c.lastEntryAt },
};

const inView = (view: SupportView, databaseId: string, reader: string | null): SQL => sql`${c.supportDatabaseId} = ${databaseId} and ${VIEWS[view].where(reader)}`;

/** `tag` is an ID here: how many conversations have a tag is known by its ID alone, and decides the plan. */
function narrowed({ tag, assigneeId, channel, priority, state, language, appVersion, from, to, crashGroupId, waits }: InboxFilter): SQL | undefined {
  if (waits && crashGroupId === undefined) throw invalidField('waits', 'Say with `crashGroupId` which crash group they wait for.');
  return and(
    tag === undefined
      ? undefined
      : sql`${c.id} in (select t.conversation_id from support_conversation_tags t where t.tag_id = ${tag})`,
    assigneeId === undefined ? undefined : eq(c.assigneeId, assigneeId),
    // SU-010: where it began.
    channel === undefined ? undefined : channel === 'email' ? eq(c.source, 'email') : ne(c.source, 'email'),
    priority && eq(c.priority, priority),
    state && eq(c.state, state),
    language === undefined ? undefined : sql`(${c.language} = ${language} or starts_with(${c.language}, ${`${language}-`}))`,
    appVersion === undefined ? undefined : eq(c.appVersion, appVersion),
    // Nothing is written to a conversation before it is created, and the index is by what was written last.
    from === undefined ? undefined : sql`${c.createdAt} >= ${from}::timestamptz and ${c.lastEntryAt} >= ${from}::timestamptz`,
    to === undefined ? undefined : sql`${c.createdAt} < ${to}::timestamptz`,
    waits ? eq(c.snoozedGroup, crashGroupId!) : undefined,
  );
}

/** What a view and its filter select, for an export too. `filter.tag` is an ID. */
export const selected = (databaseId: string, reader: string | null, filter: InboxFilter): SQL =>
  and(
    inView(filter.view, databaseId, reader),
    narrowed(filter),
    filter.crashGroupId === undefined ? undefined : sql`${c.id} in (select k.conversation_id from support_crash_links k where k.crash_group_id = ${filter.crashGroupId} and k.support_database_id = ${databaseId})`,
  )!;

/**
 * The conversations linked to a crash group, under the name of their table. Each is read by its ID, which the limit of 1 holds
 * PostgreSQL to, as in `findConversations`: it would otherwise walk the view back from the latest, past everybody else's. The links
 * are materialized, or it reads those of the other databases too when the conversations cost far more than either.
 */
const linkedTo = (databaseId: string, crashGroupId: string): SQL => sql`(
  with k as materialized (select conversation_id from support_crash_links where crash_group_id = ${crashGroupId} and support_database_id = ${databaseId})
  select o.* from k cross join lateral (select * from support_conversations w where w.id = k.conversation_id limit 1) o) support_conversations`;

/** Of a tag given by its ID or its name: one that does not exist selects nothing. */
export async function tagIdOf(db: Db, databaseId: string, tag: string | undefined): Promise<string | undefined> {
  if (tag === undefined) return undefined;
  const t = supportTags;
  const [found] = await db.select({ id: t.id }).from(t).where(and(eq(t.supportDatabaseId, databaseId), or(eq(t.id, tag), eq(t.nameKey, tagKey(tag)))));
  return found?.id ?? '';
}

/** The conversations of a page and one more, each with the time it is placed by. `filter.tag` is an ID. */
export function pageSql(databaseId: string, reader: string | null, filter: InboxFilter, page: Page): SQL {
  const { at, longest } = VIEWS[filter.view];
  const cursor = readCursor(page.cursor, 2);
  let after: SQL | undefined;
  if (cursor) {
    const [time, id] = cursor;
    if (!longest) after = sql`(${at}, ${c.id}) < (${time}::timestamptz, ${id})`;
    else if (time === null) after = sql`${at} is null and ${c.id} > ${id}`;
    else after = sql`((${at}, ${c.id}) > (${time}::timestamptz, ${id}) or ${at} is null)`;
  }
  return sql`
    select ${c.id} as id, ${at}::text as at from ${filter.crashGroupId === undefined ? c : linkedTo(databaseId, filter.crashGroupId)}
     where ${and(inView(filter.view, databaseId, reader), narrowed(filter), after)}
     order by ${longest ? sql`${at}, ${c.id}` : sql`${at} desc, ${c.id} desc`} limit ${page.limit + 1}`;
}

export const countsSql = (databaseId: string, reader: string | null): SQL =>
  sql`select ${sql.join(
    SUPPORT_VIEWS.map((view) => sql`(select count(*)::int from (select 1 from ${c} where ${inView(view, databaseId, reader)} limit ${COUNTED_LIVE + 1}) few) as ${sql.identifier(view)}`),
    sql`, `,
  )}`;

/** SU-110: of the whole views. One of more than a thousand is counted once a minute for everybody (`rememberCount`). */
async function countViews(ctx: AppContext, databaseId: string, reader: string | null): Promise<Record<SupportView, number>> {
  const { rows } = await ctx.db.execute<Record<SupportView, number>>(countsSql(databaseId, reader));
  const counts = rows[0]!;
  for (const view of SUPPORT_VIEWS) {
    if (counts[view] <= COUNTED_LIVE) continue;
    const whole = await rememberCount(`${databaseId}\0${view}\0${view === 'mine' || view === 'mentions' ? reader : ''}`, ctx.now(), () => ctx.db.$count(c, inView(view, databaseId, reader)));
    counts[view] = Math.max(counts[view], whole);
  }
  return counts;
}

// --- What is shown -------------------------------------------------------------------------------------------

type Requester = Pick<SupportParticipantRow, 'id' | 'name' | 'email' | 'emailCertainty' | 'userId' | 'userIdVerified'>;

export type ConversationRowView = Pick<
  SupportConversationRow,
  | 'id' | 'number' | 'subject' | 'state' | 'stateSince' | 'priority' | 'source' | 'sourceLabel' | 'language' | 'appVersion' | 'snoozedUntil' | 'snoozedUntilReply' | 'snoozedGroup'
  | 'awaitingSince' | 'filteredReason' | 'filteredAt' | 'createdAt' | 'lastEntryAt' | 'lastPersonAt' | 'lastRepliedAt' | 'solvedAt'
> & {
  /** SU-124. */
  isLate: boolean;
  assignee: { id: string; name: string } | null;
  /** What is not verified is claimed (SU-103). */
  requester: Requester;
  tags: { id: string; name: string; color: TagColor }[];
  /** The first line of the last message or reply, but for one that is folded. `leaving`: a reply its author can still take back. */
  lastMessage: { kind: 'message' | 'reply'; line: string; leaving: boolean; /** Of one that came by email: whether, and by whom, is not said by the conversation's name. */ email: { verified: boolean; sender: string | null; partOfConversation: boolean } | null } | null;
  /** SU-152: one waits for a member. */
  proposal: Pick<ProposalView, 'stale'> | null;
  /** SU-112: whether somebody else wrote after the reader's marker. Null for a key. */
  unread: boolean | null;
  presence: { userId: string; writing: boolean }[];
};

const requesterColumns = { id: p.id, name: p.name, email: p.email, emailCertainty: p.emailCertainty, userId: p.userId, userIdVerified: p.userIdVerified };
/** SU-112: 0 for one who has not looked yet. */
const markerOf = (reader: string) => sql<number>`coalesce((select ${m.position} from ${m} where ${m.conversationId} = ${c.id} and ${m.userId} = ${reader}), 0)`;

const rowColumns = (reader: string | null, now: number) => ({
  id: c.id,
  number: c.number,
  subject: c.subject,
  state: c.state,
  stateSince: c.stateSince,
  priority: c.priority,
  source: c.source,
  sourceLabel: c.sourceLabel,
  language: c.language,
  appVersion: c.appVersion,
  snoozedUntil: c.snoozedUntil,
  snoozedUntilReply: c.snoozedUntilReply,
  snoozedGroup: c.snoozedGroup,
  awaitingSince: c.awaitingSince,
  filteredReason: c.filteredReason,
  filteredAt: c.filteredAt,
  createdAt: c.createdAt,
  lastEntryAt: c.lastEntryAt,
  lastPersonAt: c.lastPersonAt,
  lastRepliedAt: c.lastRepliedAt,
  solvedAt: c.solvedAt,
  isLate: lateSql(now),
  assignee: { id: users.id, name: users.displayName },
  requester: requesterColumns,
  tags: sql<ConversationRowView['tags']>`(select coalesce(json_agg(json_build_object('id', g.id, 'name', g.name, 'color', g.color) order by g.name_key), '[]') from support_conversation_tags t join support_tags g on g.id = t.tag_id where t.conversation_id = ${c.id})`,
  lastMessage: sql<ConversationRowView['lastMessage']>`(
    select json_build_object('kind', l.kind, 'line', left(split_part(btrim(l.text, E' \\t\\r\\n'), E'\\n', 1), 200), 'leaving', l.kind = 'reply' and l.released_at is null,
      'email', case when l.kind = 'message' and l.channel = 'email' then json_build_object('verified', l.verdict = 'verified', 'sender', l.sender_address, 'partOfConversation', l.participant_id is not null) end)
      from support_entries l where l.conversation_id = ${c.id} and l.kind in ('message', 'reply') and l.folded_reason is null order by l.position desc limit 1)`,
  proposal: sql<ConversationRowView['proposal']>`(select json_build_object('stale', ${staleSql(sql`q.conversation_id`, sql`q.last_seen`)}) from support_proposals q where q.conversation_id = ${c.id})`,
  unread:
    reader === null
      ? sql<null>`null`
      : sql<boolean>`exists (select 1 from support_entries n where n.conversation_id = ${c.id} and n.position > ${markerOf(reader)} and n.kind <> 'activity' and n.user_id is distinct from ${reader})`,
});

export const rowsQuery = (db: Db, reader: string | null, ids: string[], now: number) =>
  db
    .select(rowColumns(reader, now))
    .from(c)
    .innerJoin(p, and(eq(p.conversationId, c.id), eq(p.isRequester, true)))
    .leftJoin(users, eq(users.id, c.assigneeId))
    .where(inArray(c.id, ids));

/** The conversations of these IDs, in their order. One deleted since is left out. */
async function rowViews(ctx: AppContext, db: Db, reader: string | null, ids: string[]): Promise<ConversationRowView[]> {
  if (ids.length === 0) return [];
  const rows = await rowsQuery(db, reader, ids, ctx.now());
  const found = new Map(rows.map((row) => [row.id, { ...row, presence: reader === null ? [] : presenceOf(row.id, ctx.now()) }]));
  return ids.flatMap((id) => found.get(id) ?? []);
}

async function shown(ctx: AppContext, reader: string | null, query: SQL, limit: number): Promise<{ conversations: ConversationRowView[]; nextCursor: string | null }> {
  const { rows } = await ctx.db.execute<{ id: string; at: string | null }>(query);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { conversations: await rowViews(ctx, ctx.db, reader, page.map(({ id }) => id)), nextCursor: rows.length > limit && last ? writeCursor(last.at, last.id) : null };
}

export async function listConversations(ctx: AppContext, { database }: SupportDatabaseAccess, reader: string | null, filter: InboxFilter, page: Page): Promise<{ conversations: ConversationRowView[]; counts: Record<SupportView, number>; nextCursor: string | null }> {
  if (reader === null && (filter.view === 'mine' || filter.view === 'mentions')) throw apiError('insufficient_scope', 'Mine and Mentions are those of a signed-in member. An API key has neither.');
  const tag = await tagIdOf(ctx.db, database.id, filter.tag);
  const listed = await shown(ctx, reader, pageSql(database.id, reader, { ...filter, tag }, page), page.limit);
  return { ...listed, counts: await countViews(ctx, database.id, reader) };
}

// --- Search (SU-111) --------------------------------------------------------------------------------------------

/** One that was merged leads to the end of its chain (SU-017). A number is of this database. */
async function named(db: Db, databaseId: string, idOrNumber: string): Promise<{ id: string; number: number; end: string } | null> {
  const which = /^\d{1,9}$/.test(idOrNumber) ? eq(c.number, Number(idOrNumber)) : eq(c.id, idOrNumber);
  const [row] = await db.select({ id: c.id, number: c.number }).from(c).where(and(eq(c.supportDatabaseId, databaseId), which));
  return row ? { ...row, end: await findConversation(db, databaseId, row.id) } : null;
}

/** In the inbox, or in Filtered and nowhere else (SU-063). */
export async function searchConversations(ctx: AppContext, { database }: SupportDatabaseAccess, reader: string | null, query: string, page: Page, place: 'inbox' | 'filtered' = 'inbox'): Promise<{ conversations: ConversationRowView[]; nextCursor: string | null }> {
  const text = sanitizeText(query).trim();
  if (text === '') throw invalidField('query', 'Write what to look for.');
  return shown(ctx, reader, await searchSql(ctx.db, database.id, text, page, place), page.limit);
}

/** Past this many hits, looking from the latest conversation back is the shorter way. */
const HITS_FEW = 5_000;

/**
 * Two ways to the same answer. A word in a few entries is found by its index, and its conversations are
 * then put in order. One in most of them would take seconds that way, as it is read whole to show fifty:
 * the conversations are read instead, the latest first, until there are enough.
 */
async function searchSql(db: Db, databaseId: string, text: string, page: Page, place: 'inbox' | 'filtered'): Promise<SQL> {
  const cursor = readCursor(page.cursor, 2);
  const words = sql`websearch_to_tsquery('simple', ${text})`;
  const number = /^#?(\d{1,9})$/.exec(text)?.[1];
  const numbered = number === undefined ? null : ((await named(db, databaseId, number))?.end ?? null);
  const prefix = `${text.replace(/[\\%_]/g, '\\$&')}%`;
  const written = sql`n.search @@ ${words}`;
  const titled = sql`to_tsvector('simple', o.subject) @@ ${words}`;
  const person = sql`(lower(q.email) = lower(${text}) or q.user_id = ${text} or lower(q.name) like lower(${prefix}))`;

  const inEntries = sql`select n.conversation_id from support_entries n where n.support_database_id = ${databaseId} and ${written}`;
  const inSubjects = sql`select o.id from support_conversations o where o.support_database_id = ${databaseId} and ${titled}`;
  const inPeople = sql`select q.conversation_id from support_participants q where q.support_database_id = ${databaseId} and ${person}`;
  const { rows } = await db.execute<{ says: boolean; hits: number }>(sql`
    select querytree(${words}) not in ('', 'T') as says,
           (select count(*)::int from (${inEntries} union all ${inSubjects} union all ${inPeople} limit ${HITS_FEW + 1}) few) as hits`);
  const { says, hits } = rows[0]!;

  // Without a word, or with nothing but words to leave out, the text finds nothing: it would be nearly everything.
  const found =
    hits > HITS_FEW
      ? sql`(${says ? sql`exists (select 1 from support_entries n where n.conversation_id = ${c.id} and ${written}) or to_tsvector('simple', ${c.subject}) @@ ${words} or` : sql``}
          exists (select 1 from support_participants q where q.conversation_id = ${c.id} and ${person}) or ${c.id} = ${numbered})`
      : sql`${c.id} in (${says ? sql`${inEntries} union ${inSubjects} union` : sql``} ${inPeople} union select ${numbered}::text)`;
  return sql`
    select ${c.id} as id, ${c.lastEntryAt}::text as at from ${c}
     where ${and(sql`${c.supportDatabaseId} = ${databaseId} and ${place === 'filtered' ? filtered : held}`, found, cursor && sql`(${c.lastEntryAt}, ${c.id}) < (${cursor[0]}::timestamptz, ${cursor[1]})`)}
     order by ${c.lastEntryAt} desc, ${c.id} desc limit ${page.limit + 1}`;
}

// --- One conversation -----------------------------------------------------------------------------------------------

export const ENTRIES_MAX = 200;
/** What an integer column holds. */
const INT_MAX = 2_147_483_647;

export type ConversationView = Omit<ConversationRowView, 'requester' | 'proposal'> &
  Pick<SupportConversationRow, 'continues' | 'timesReopened' | 'firstRepliedAt' | 'firstContext' | 'latestContext' | 'attributes'> & {
    /** The conversation asked for, when it was merged into this one (SU-017). */
    mergedFrom: { id: string; number: number } | null;
    /** SU-100. `deviceId` is what a block takes. */
    requester: Requester & Pick<SupportParticipantRow, 'deviceId' | 'installationId' | 'sessionId'>;
    /** SU-058. */
    participants: ParticipantView[];
    entries: EntryView[];
    /** Pass it to read the entries before these. Null at the first one. */
    before: number | null;
    /** SU-112: the reader's marker. Null for a key. */
    readTo: number | null;
    /** SU-125. */
    ratings: RatingView[];
    /** SU-152. */
    proposal: ProposalView | null;
    draft: { kind: 'reply' | 'note'; markdown: string; updatedAt: Date } | null;
  };

/** By its ID or its number. */
export function readConversation(ctx: AppContext, { database }: SupportDatabaseAccess, reader: string | null, conversationId: string, { before: from, limit }: { before?: number | undefined; limit: number }): Promise<ConversationView> {
  // One state of the database for all of it: a merge between two queries would give the entries another numbering.
  return ctx.db.transaction(
    async (tx) => {
      const asked = await named(tx, database.id, conversationId);
      const [row] = asked ? await rowViews(ctx, tx, reader, [asked.end]) : [];
      if (!asked || !row) throw apiError('conversation_not_found', 'That conversation does not exist.');
      const [more] = await tx
        .select({
          own: { continues: c.continues, timesReopened: c.timesReopened, firstRepliedAt: c.firstRepliedAt, firstContext: c.firstContext, latestContext: c.latestContext, attributes: c.attributes },
          requester: { ...requesterColumns, deviceId: p.deviceId, installationId: p.installationId, sessionId: p.sessionId },
          readTo: reader === null ? sql<null>`null` : markerOf(reader),
        })
        .from(c)
        .innerJoin(p, and(eq(p.conversationId, c.id), eq(p.isRequester, true)))
        .where(eq(c.id, row.id));
      const entries = await entryViews(tx, row.id, from === undefined ? undefined : lt(supportEntries.position, Math.min(from, INT_MAX)), limit + 1);
      const before = entries.length > limit ? entries.at(-limit)!.position : null;
      const d = supportDrafts;
      const [draft] = reader === null ? [] : await tx.select({ kind: d.kind, markdown: d.markdown, updatedAt: d.updatedAt }).from(d).where(and(eq(d.conversationId, row.id), eq(d.userId, reader)));
      return {
        ...row,
        ...more!.own,
        requester: more!.requester,
        mergedFrom: asked.id === row.id ? null : { id: asked.id, number: asked.number },
        entries: entries.slice(-limit),
        before,
        readTo: more!.readTo,
        participants: await participantsOf(tx, row.id),
        ratings: (await ratingsOf(tx, [row.id])).get(row.id) ?? [],
        proposal: await proposalOf(tx, row.id),
        draft: draft ?? null,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

/**
 * SU-112: up to a position, never back and never past what there is, and the mentions up to there are seen
 * (SU-085). Under the ID of a conversation that was merged, the position is of a numbering that is no more,
 * and marks nothing.
 */
export async function markReadByMember(ctx: AppContext, databaseId: string, userId: string, idOrNumber: string, position: number): Promise<void> {
  // Its own ID, and not that of the one it was merged into.
  const conversationId = /^\d{1,9}$/.test(idOrNumber) ? (await named(ctx.db, databaseId, idOrNumber))?.id : idOrNumber;
  if (conversationId === undefined) return;
  await inDatabase(ctx, databaseId, async (tx) => {
    // The conversation first, as `saveDraft` does: a marker would ask for it through its foreign key, while a merge holds it and waits for the marker.
    const [row] = await tx.select({ last: c.lastPosition }).from(c).where(and(eq(c.id, conversationId), isNull(c.mergedInto))).for('key share');
    if (!row) return;
    const to = Math.min(position, row.last);
    await tx
      .insert(m)
      .values({ conversationId, userId, position: to })
      .onConflictDoUpdate({ target: [m.conversationId, m.userId], set: { position: to }, setWhere: lt(m.position, to) });
    await tx.execute(sql`
      update support_mentions s set seen_at = now() from support_entries n
       where n.id = s.entry_id and s.user_id = ${userId} and s.seen_at is null and n.conversation_id = ${conversationId} and n.position <= ${to}`);
  });
}
