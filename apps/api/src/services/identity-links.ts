import { and, desc, eq, inArray, max, or, sql, type SQL } from 'drizzle-orm';
import { listQuestions, type FormDefinition, type StoredAnswers } from '@inlet/shared';
import { normalizeUuid, PLACEHOLDER_USER_IDS } from '@inlet/shared/analytics-core';
import type { AppContext } from '../context.js';
import { crashDatabases, crashGroups, crashReleases, crashReports, feedbackDatabases, submissions } from '../db/schema.js';
import { listAccessibleCrashDatabaseIds, listAccessibleDatabaseIds, type Principal } from './access.js';
import { definitionsForVersions } from './submissions.js';

/**
 * The cross-capability lookup (UX Analytics AN-124, AN-088, AN-153; DECISIONS 33.6): given
 * installation IDs and user IDs, what the crash and feedback databases of one project hold that
 * carries any of them — for a profile's links (piece 6), the funnel drill-down's flags (piece 7),
 * the erasure preview (piece 10) and the context panel of a conversation (SU-101). One helper, so
 * they agree on what "carries" means.
 *
 * Only databases of that project the principal can read count: a database the reader cannot
 * read contributes nothing, not even a count (AN-124). It reads PostgreSQL alone, through the
 * identity indexes `crash_reports (crash_database_id, installation_id | user_id | session_id)` and
 * `submissions (feedback_database_id, installation_id | user_id | session_id)`, so it answers while the
 * event store is down.
 */

/** `sessionIds` are asked for by the context panel alone (SU-101), and never by `identityFlags`. */
export type IdentitySet = { installationIds: readonly string[]; userIds: readonly string[]; sessionIds?: readonly string[] };

const LINK_KINDS = ['session', 'user', 'installation'] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

/** `by`: the kinds of the IDs asked for that it carries. */
type HowFound = { by: LinkKind[] };

export type LinkedCrashGroup = HowFound & {
  crashDatabaseId: string;
  crashDatabaseName: string;
  groupId: string;
  title: string;
  state: 'open' | 'resolved' | 'ignored';
  /** The release it was last resolved in, when one was given. */
  resolvedIn: string | null;
  /** The retained reports of the group that carry one of the IDs. */
  reports: number;
  /** When the last of them arrived. */
  lastReceivedAt: Date;
};

export type LinkedSubmission = HowFound & {
  feedbackDatabaseId: string;
  feedbackDatabaseName: string;
  submissionId: string;
  receivedAt: Date;
  /** The first free-text answer, in the form's authored order, cut to `ANSWER_PREVIEW_MAX`. */
  firstTextAnswer: string | null;
};

export type IdentityLinks = {
  crashGroups: LinkedCrashGroup[];
  submissions: LinkedSubmission[];
  /** More groups or submissions carry the IDs than `LINKS_MAX`; the newest are listed. */
  truncated: { crashGroups: boolean; submissions: boolean };
};

/**
 * ponytail: a profile's cards list the newest 100 of each; an installation with more crash
 * groups or submissions than that is a support case for the crash or feedback screens, which
 * filter by installation and user ID themselves (CR-040). Page it if a real profile needs more.
 */
export const LINKS_MAX = 100;
export const ANSWER_PREVIEW_MAX = 500;

/** The same title the crash screens show for a group (crash-database.tsx `groupTitle`). */
export function groupTitle(group: { kind: string; exceptionType: string | null; topFrame: string | null; module: string | null }): string {
  const head = group.exceptionType ?? group.kind;
  const where = group.topFrame ?? group.module;
  return where ? `${head} · ${where}` : head;
}

type Wanted = { installationIds: string[]; userIds: string[]; sessionIds: string[] };

/** Installation and session IDs as the UUID columns store them, lowercase and dashed; anything else can match nothing. */
function normalized(ids: IdentitySet): Wanted {
  const uuids = (list: readonly string[]) => [...new Set(list.map((id) => normalizeUuid(id)).filter((id): id is string => id !== null))];
  const userIds = [...new Set(ids.userIds.filter((id) => id !== ''))];
  return { installationIds: uuids(ids.installationIds), userIds, sessionIds: uuids(ids.sessionIds ?? []) };
}

/** The crash and feedback databases of `projectId` the principal can read (FD-007). */
export async function readableDatabases(
  ctx: AppContext,
  principal: Principal,
  projectId: string,
): Promise<{ crash: { id: string; name: string }[]; feedback: { id: string; name: string }[] }> {
  // One after the other: the context panel asks on one connection, which takes one query at a time.
  const crashIds = await listAccessibleCrashDatabaseIds(ctx.db, principal);
  const feedbackIds = await listAccessibleDatabaseIds(ctx.db, principal);
  const crash =
    crashIds.length === 0
      ? []
      : await ctx.db
          .select({ id: crashDatabases.id, name: crashDatabases.name })
          .from(crashDatabases)
          .where(and(eq(crashDatabases.projectId, projectId), inArray(crashDatabases.id, crashIds)));
  const feedback =
    feedbackIds.length === 0
      ? []
      : await ctx.db
          .select({ id: feedbackDatabases.id, name: feedbackDatabases.name })
          .from(feedbackDatabases)
          .where(and(eq(feedbackDatabases.projectId, projectId), inArray(feedbackDatabases.id, feedbackIds)));
  return { crash, feedback };
}

/** What each kind of ID matches in a table of reports or submissions. An empty list matches nothing. */
const waysOf = (table: typeof crashReports | typeof submissions, ids: Wanted): Record<LinkKind, SQL> => ({
  session: inArray(table.sessionId, ids.sessionIds),
  user: inArray(table.userId, ids.userIds),
  installation: inArray(table.installationId, ids.installationIds),
});
type Found = Record<LinkKind, boolean>;
const kindsOf = (row: Found): LinkKind[] => LINK_KINDS.filter((kind) => row[kind]);

/**
 * Which of the IDs any row of the databases carries, whatever a page of them shows. With `notOf`, a row counts only when it carries
 * the ID of a user too, and another than that one: null for whoever it is. A placeholder is nobody's (AN-016).
 */
export async function idsCarried(ctx: AppContext, table: typeof crashReports | typeof submissions, databases: Readable, ids: IdentitySet, notOf?: { userId: string | null }): Promise<Wanted> {
  const wanted = normalized(ids);
  if (databases.length === 0 || asksNothing(wanted)) return { installationIds: [], userIds: [], sessionIds: [] };
  const inDatabases = inArray('crashDatabaseId' in table ? table.crashDatabaseId : table.feedbackDatabaseId, databases.map(({ id }) => id));
  const another = notOf && sql`${table.userId} is distinct from ${notOf.userId} and lower(btrim(${table.userId})) <> all(${sql.param(['', ...PLACEHOLDER_USER_IDS])}::text[])`;
  // Each ID stops at the first row that answers for it: an installation may have a hundred thousand.
  const asked = [
    ...wanted.installationIds.map((id) => ({ list: 'installationIds' as const, id, has: eq(table.installationId, id) })),
    ...wanted.userIds.map((id) => ({ list: 'userIds' as const, id, has: eq(table.userId, id) })),
    ...wanted.sessionIds.map((id) => ({ list: 'sessionIds' as const, id, has: eq(table.sessionId, id) })),
  ];
  const { rows } = await ctx.db.execute<{ carried: boolean[] }>(sql`select array[${sql.join(asked.map(({ has }) => sql`exists (select 1 from ${table} where ${and(inDatabases, has, another)})`), sql`, `)}] as carried`);
  const { carried } = rows[0]!;
  const of = (list: keyof Wanted) => asked.flatMap((one, n) => (one.list === list && carried[n] ? [one.id] : []));
  return { installationIds: of('installationIds'), userIds: of('userIds'), sessionIds: of('sessionIds') };
}

/** FR-066: the first free-text answer a respondent gave, in the order the form asked. */
export function firstTextAnswer(definition: FormDefinition | undefined, answers: StoredAnswers): string | null {
  const order = definition ? listQuestions(definition).map((question) => question.id) : Object.keys(answers);
  for (const id of order) {
    const answer = answers[id];
    if (answer?.type === 'text' && answer.value.trim() !== '') {
      const points = [...answer.value];
      return points.length > ANSWER_PREVIEW_MAX ? `${points.slice(0, ANSWER_PREVIEW_MAX).join('')}…` : answer.value;
    }
  }
  return null;
}

type Readable = { id: string; name: string }[];
type Linked<T> = { items: T[]; truncated: boolean };
const none = { items: [], truncated: false };
const asksNothing = (ids: Wanted) => Object.values(ids).every((list) => list.length === 0);

/**
 * AN-124: the crash groups having retained reports that carry any of the IDs, each with the number of such reports and when the
 * last arrived, newest first, and before them those of a session asked for (SU-101). `databases` are those the reader can read.
 */
export async function linkedCrashGroups(ctx: AppContext, databases: Readable, ids: IdentitySet, limit = LINKS_MAX): Promise<Linked<LinkedCrashGroup>> {
  const wanted = normalized(ids);
  if (databases.length === 0 || asksNothing(wanted)) return none;
  const r = crashReports;
  const ways = waysOf(r, wanted);
  const any = (condition: SQL) => sql<boolean>`coalesce(bool_or(${condition}), false)`;
  const groups = await ctx.db
    .select({
      crashDatabaseId: r.crashDatabaseId,
      groupId: r.crashGroupId,
      reports: sql<number>`count(*)::int`,
      lastReceivedAt: max(r.receivedAt),
      session: any(ways.session),
      user: any(ways.user),
      installation: any(ways.installation),
    })
    .from(r)
    .where(and(inArray(r.crashDatabaseId, databases.map(({ id }) => id)), or(...Object.values(ways))))
    .groupBy(r.crashDatabaseId, r.crashGroupId)
    .orderBy(...(wanted.sessionIds.length > 0 ? [desc(any(ways.session))] : []), desc(max(r.receivedAt)), r.crashGroupId)
    .limit(limit + 1);
  const listed = groups.slice(0, limit);
  if (listed.length === 0) return none;

  const g = crashGroups;
  const rows = await ctx.db
    .select({ id: g.id, kind: g.kind, exceptionType: g.exceptionType, topFrame: g.topFrame, module: g.module, state: g.state, resolvedIn: crashReleases.version })
    .from(g)
    .leftJoin(crashReleases, eq(crashReleases.id, g.resolvedInReleaseId))
    .where(inArray(g.id, listed.map(({ groupId }) => groupId)));
  const described = new Map(rows.map((row) => [row.id, row]));
  const names = new Map(databases.map(({ id, name }) => [id, name]));
  return {
    items: listed.flatMap((found) => {
      const group = described.get(found.groupId);
      // Deleted between the two queries.
      if (!group) return [];
      const { crashDatabaseId, groupId, reports, lastReceivedAt } = found;
      return { crashDatabaseId, crashDatabaseName: names.get(crashDatabaseId) ?? '', groupId, title: groupTitle(group), state: group.state, resolvedIn: group.resolvedIn, reports, lastReceivedAt: lastReceivedAt!, by: kindsOf(found) };
    }),
    truncated: groups.length > limit,
  };
}

/** AN-124: the submissions that carry any of the IDs, newest first, with their first free-text answer (FR-066). `databases` are those the reader can read. */
export async function linkedSubmissions(ctx: AppContext, databases: Readable, ids: IdentitySet, limit = LINKS_MAX): Promise<Linked<LinkedSubmission>> {
  const wanted = normalized(ids);
  if (databases.length === 0 || asksNothing(wanted)) return none;
  const s = submissions;
  const ways = waysOf(s, wanted);
  const is = (condition: SQL) => sql<boolean>`coalesce(${condition}, false)`;
  const rows = await ctx.db
    .select({
      id: s.id,
      feedbackDatabaseId: s.feedbackDatabaseId,
      createdAt: s.createdAt,
      answers: s.answers,
      formVersionId: s.formVersionId,
      session: is(ways.session),
      user: is(ways.user),
      installation: is(ways.installation),
    })
    .from(s)
    .where(and(inArray(s.feedbackDatabaseId, databases.map(({ id }) => id)), or(...Object.values(ways))))
    // By a sum and not the column, or PostgreSQL may walk `submissions_db_created_idx` back from the latest until it has a page:
    // of somebody who wrote long ago, that reads and discards every submission since. Theirs are found first, then sorted.
    .orderBy(sql`${s.createdAt} + interval '0' desc`, desc(s.id))
    .limit(limit + 1);
  const listed = rows.slice(0, limit);
  const definitions = await definitionsForVersions(ctx, [...new Set(listed.map((row) => row.formVersionId))]);
  const names = new Map(databases.map(({ id, name }) => [id, name]));
  return {
    items: listed.map((row) => ({
      feedbackDatabaseId: row.feedbackDatabaseId,
      feedbackDatabaseName: names.get(row.feedbackDatabaseId) ?? '',
      submissionId: row.id,
      receivedAt: row.createdAt,
      firstTextAnswer: firstTextAnswer(definitions.get(row.formVersionId)?.definition, row.answers),
      by: kindsOf(row),
    })),
    truncated: rows.length > limit,
  };
}

/** AN-124: both, in the databases of the project that the principal can read. */
export async function findIdentityLinks(ctx: AppContext, principal: Principal, projectId: string, ids: IdentitySet): Promise<IdentityLinks> {
  const databases = await readableDatabases(ctx, principal, projectId);
  const [crashes, found] = await Promise.all([linkedCrashGroups(ctx, databases.crash, ids), linkedSubmissions(ctx, databases.feedback, ids)]);
  return { crashGroups: crashes.items, submissions: found.items, truncated: { crashGroups: crashes.truncated, submissions: found.truncated } };
}

export type IdentityFlags = {
  /** The given IDs that at least one retained crash report of a readable crash database carries. */
  crashes: { installationIds: Set<string>; userIds: Set<string> };
  /** The given IDs that at least one submission of a readable feedback database carries. */
  feedback: { installationIds: Set<string>; userIds: Set<string> };
};

/**
 * AN-088: the cheap "has any" form for a list of units (the funnel drill-down's flags), one
 * indexed `SELECT DISTINCT` per ID column and capability. Installation IDs come back lowercase
 * and dashed, as `normalizeUuid` gives them.
 */
export async function identityFlags(ctx: AppContext, principal: Principal, projectId: string, ids: IdentitySet): Promise<IdentityFlags> {
  const wanted = normalized(ids);
  const flags: IdentityFlags = { crashes: { installationIds: new Set(), userIds: new Set() }, feedback: { installationIds: new Set(), userIds: new Set() } };
  if (wanted.installationIds.length === 0 && wanted.userIds.length === 0) return flags;
  const databases = await readableDatabases(ctx, principal, projectId);
  const crashIds = databases.crash.map((database) => database.id);
  const feedbackIds = databases.feedback.map((database) => database.id);
  const hasInstallations = wanted.installationIds.length > 0;
  const hasUsers = wanted.userIds.length > 0;

  const [crashInstallations, crashUsers, feedbackInstallations, feedbackUsers] = await Promise.all([
    crashIds.length > 0 && hasInstallations
      ? ctx.db.selectDistinct({ id: crashReports.installationId }).from(crashReports).where(and(inArray(crashReports.crashDatabaseId, crashIds), inArray(crashReports.installationId, wanted.installationIds)))
      : [],
    crashIds.length > 0 && hasUsers
      ? ctx.db.selectDistinct({ id: crashReports.userId }).from(crashReports).where(and(inArray(crashReports.crashDatabaseId, crashIds), inArray(crashReports.userId, wanted.userIds)))
      : [],
    feedbackIds.length > 0 && hasInstallations
      ? ctx.db.selectDistinct({ id: submissions.installationId }).from(submissions).where(and(inArray(submissions.feedbackDatabaseId, feedbackIds), inArray(submissions.installationId, wanted.installationIds)))
      : [],
    feedbackIds.length > 0 && hasUsers
      ? ctx.db.selectDistinct({ id: submissions.userId }).from(submissions).where(and(inArray(submissions.feedbackDatabaseId, feedbackIds), inArray(submissions.userId, wanted.userIds)))
      : [],
  ]);
  for (const row of crashInstallations) if (row.id) flags.crashes.installationIds.add(row.id);
  for (const row of crashUsers) if (row.id) flags.crashes.userIds.add(row.id);
  for (const row of feedbackInstallations) if (row.id) flags.feedback.installationIds.add(row.id);
  for (const row of feedbackUsers) if (row.id) flags.feedback.userIds.add(row.id);
  return flags;
}
