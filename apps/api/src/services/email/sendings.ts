import { and, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { instantOf, slugOf, type SendingDraft, type SendingPatch, type SendingState } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailConnections, emailContentVersions, emailDatabases, emailLists, emailSendings, emailWaves, type EmailDatabaseRow } from '../../db/schema.js';
import { canonicalJson } from '../../lib/crypto.js';
import { ApiError, apiError, errors } from '../../lib/errors.js';
import { emailDatabaseRoleOf, type Principal } from '../access.js';
import { addDays } from '../analytics-query.js';
import { actorOf } from '../config-databases.js';
import { at, withFollowUps, type Follows } from './audience.js';
import { listAssignments } from './connections.js';
import { compileForFreezing, readIn, stampContent } from './content.js';
import { lockEmailDatabase } from './databases.js';
import { dayStart, instantsOf, today, type DayRange } from './days.js';
import { bulkADay, quotaLeft, quotaRenewal } from './delivery.js';
import { goalOf } from './goals.js';
import { assertPage, freeSlug, issuePagesOf, type IssuePage } from './issue-pages.js';
import { capabilitiesOf } from './provider-clients.js';
import { sumCounters, trackedIn, trackedOf } from './reports.js';
import { guardLimitsOf } from './reputation.js';
import { settleSending } from './notices.js';
import { clearDraw, findSending, freezingOfSending, isUnsent, listNames, maySend, moveSending, OVER, startedByKey, stateConflict, withNewsletter, wordOf, writtenOf, type SendingRow } from './sending-states.js';
import { guardOf, newsOf, strictest } from './sending-guard.js';
import { assertMaySend } from './sending-to-many.js';
import { checkSegment } from './segment-sql.js';
import { likePattern, readCursor, writeCursor } from './suppressions.js';
import { testOf } from './variants.js';
import { warmupFull } from './warmup-gate.js';
import { finishesOn } from './warmups.js';
import { nextWave, nextWaveAt, WAVE_FIGURES } from './waves.js';

/** Issues and campaigns as they are written, read, copied and removed. What makes one leave is `sending-acts.ts`. */

/** Those that a list or a segment may not be taken from: scheduled, held, running or paused (EM-037, EM-068). */
export const usingSendings = (databaseId: string, uses: SQL): SQL => sql`email_database_id = ${databaseId} and state in ('scheduled', 'held', 'sending', 'paused') and ${uses}`;

/**
 * EM-005's one question: how many issues and campaigns of these databases are being sent, a held one whose released
 * messages still leave included. Release 12 adds its flows. A transactional message is not one: it
 * cannot be paused, and is dropped with its database.
 */
export async function emailSendingsInProgress(db: Db, databaseIds: SQL): Promise<number> {
  const found = await db.execute<{ n: string }>(sql`
    select count(*) as n from email_sendings s where s.email_database_id in (${databaseIds}) and (s.state = 'sending'
      or (s.state = 'held' and exists (select 1 from email_messages m where m.sending_id = s.id and m.state in ('queued', 'sending') and m.sending_kind in ('issue', 'campaign'))))`);
  return Number(found.rows[0]?.n ?? 0);
}

export async function assertNoEmailSendingInProgress(tx: Db, databaseIds: SQL): Promise<void> {
  const n = await emailSendingsInProgress(tx, databaseIds);
  if (n > 0) {
    throw apiError('email_sending_in_progress', n === 1 ? 'A sending is in progress. Pause or stop it, then delete.' : `${n} sendings are in progress. Pause or stop them, then delete.`);
  }
}

// --- Reading ---------------------------------------------------------------------

export const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);
export const actorView = (userId: string | null, credentialId: string | null) => (userId ? { kind: 'user' as const, id: userId } : credentialId ? { kind: 'key' as const, id: credentialId } : null);

/** EM-472: "Changes not in the scheduled version". */
const changed = ({ kind, version, draft }: Pick<SendingRow, 'kind' | 'version' | 'draft'>): boolean => version !== null && !same(writtenOf(kind, version), writtenOf(kind, draft));

const summary = (row: SendingRow, page: IssuePage | null) => ({
  id: row.id,
  kind: row.kind as 'issue' | 'campaign',
  state: row.state,
  name: row.name,
  key: row.key,
  revision: row.revision,
  changesNotInVersion: changed(row),
  schedule: row.scheduledAt === null ? null : { at: row.scheduledAt, local: row.scheduledLocal!, timezone: row.scheduledTimezone!, resolved: instantOf(row.scheduledLocal!, row.scheduledTimezone!).resolved },
  held: row.state === 'held' ? { reason: row.heldReason, at: row.heldAt, details: row.heldDetails ?? {} } : null,
  paused: row.state === 'paused' ? { by: row.pausedBy, until: row.pausedUntil, figures: row.pausedFigures } : null,
  confirmedCount: row.confirmedCount,
  startedBy: actorView(row.startedByUserId, row.startedByCredentialId),
  audience: row.audienceSize === null ? null : { size: row.audienceSize, heldOut: row.heldOut, testSize: row.testSize, leftOut: row.leftOut, released: row.releasedPlace },
  followsId: row.followsId,
  followsWhat: row.followsWhat,
  issue: page,
  startedAt: row.startedAt,
  finishedAt: row.finishedAt,
  archivedAt: row.archivedAt,
  updatedBy: actorView(row.updatedByUserId, row.updatedByCredentialId),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/** EM-218: how many follow it, those that follow these included: they are deleted with it. */
async function followUpsOf(db: Db, id: string): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`
    with recursive family as (select id from email_sendings where follows_id = ${id} union select s.id from email_sendings s join family f on s.follows_id = f.id)
    select count(*)::int as n from family`);
  return rows[0]!.n;
}

/** EM-472: where what was typed beside the version that left is now. Null when nothing was, or once it is deleted. */
async function changesOf(db: Db, { changesId, emailDatabaseId }: SendingRow) {
  if (changesId === null) return null;
  const [copy] = await db.select({ id: emailSendings.id, name: emailSendings.name }).from(emailSendings).where(and(eq(emailSendings.id, changesId), eq(emailSendings.emailDatabaseId, emailDatabaseId)));
  return copy ?? null;
}

const DAY_MS = 86_400_000;
const ASLEEP = sql`state = 'queued' and wait_reason = 'quiet_hours' and not_before > now()`;
type Waits = { for: 'quiet_hours' | 'warmup' | 'quota'; connection: string | null; domain: string | null; people: number; until: Date | null; expectedEnd: Date | null };
/**
 * EM-227, EM-621, EM-266: what its released messages wait for, which its page says in place of "leaving". Empty while they leave. Those who sleep are counted apart: the others may be
 * leaving meanwhile, or wait for the day of a warm-up or for the quota, in that order, as `messages-read.ts` says of each message.
 *
 * Counted by `email_messages_wave_idx`, which holds those queued and those being attempted: the few of the second are in the number of a warm-up or a quota.
 */
async function waitsOf(db: Db, database: EmailDatabaseRow, row: SendingRow, waves: readonly unknown[]): Promise<Waits[]> {
  if (!maySend(row) || row.finishedAt !== null || waves.length === 0) return [];
  // Whether or not there is a night now: what it put off leaves when it was going to. And whether or not each wave is handed over: one whose last messages sleep is.
  const [found] = (await db.execute<{ n: number; asleep: number; first: string | null; last: string | null }>(sql`
    select count(*)::int as n, count(*) filter (where ${ASLEEP})::int as asleep, (min(not_before) filter (where ${ASLEEP}))::text as first, (max(not_before) filter (where ${ASLEEP}))::text as last
    from email_messages where sending_id = ${row.id} and state in ('queued', 'sending') and sending_kind in ('issue', 'campaign')`)).rows;
  const { n, asleep, first, last } = found!;
  const waits: Waits[] = asleep > 0 ? [{ for: 'quiet_hours', connection: null, domain: null, people: asleep, until: new Date(first!), expectedEnd: new Date(last!) }] : [];
  const people = n - asleep;
  if (people === 0) return waits;
  const connectionId = (await listAssignments(db, database.id)).find(({ stream }) => stream === row.stream)?.connectionId;
  if (!connectionId) return waits;
  const [connection] = await db.select().from(emailConnections).where(eq(emailConnections.id, connectionId));
  if (!connection) return waits;
  const full = await warmupFull(db, connection.id, database.timezone);
  if (full.length > 0 && row.contentVersionId !== null) {
    const [content] = await db.select({ domain: sql<string>`lower(split_part(${emailContentVersions.sender} ->> 'address', '@', 2))` }).from(emailContentVersions).where(eq(emailContentVersions.id, row.contentVersionId));
    if (content && full.includes(content.domain)) {
      const day = await finishesOn(db, database.id, connection.id, content.domain, row.id);
      return [...waits, { for: 'warmup', connection: null, domain: content.domain, people, until: dayStart(addDays(today(database), 1), database.timezone), expectedEnd: day === null ? null : dayStart(day, database.timezone) }];
    }
  }
  const record = capabilitiesOf(connection);
  if (record.daily.messages === null || quotaLeft(connection, record, true) > 0) return waits;
  const days = Math.ceil(people / bulkADay(record.daily.messages));
  // The provider gives a rolling quota back as it was used: no hour is that of its renewal.
  const until = record.daily.window === 'rolling' ? null : quotaRenewal(connection, record);
  return [...waits, { for: 'quota', connection: connection.name, domain: null, people, until, expectedEnd: until === null ? new Date(Date.now() + days * DAY_MS) : new Date(until.getTime() + (days - 1) * DAY_MS) }];
}

/** One, with what is written of it, its waves, the next one, and what the guard sees beside its limits (EM-670). `updateAvailable`: the brand, the sender, the layout or the name of the list changed since it was scheduled, or what an issue takes from its newsletter (EM-453). */
export async function readSending(ctx: AppContext, database: EmailDatabaseRow, row: SendingRow) {
  const waves = await ctx.db.select().from(emailWaves).where(eq(emailWaves.sendingId, row.id)).orderBy(emailWaves.number);
  const byWave = waves.length === 0 ? [] : await sumCounters(ctx.db, sql`c.email_database_id = ${database.id} and c.sending_id = ${row.id} and c.dimension = 'total' and c.wave > 0`, { wave: sql`c.wave` });
  const figuresOf = (number: number) => {
    const found = byWave.find(({ wave }) => Number(wave) === number);
    return Object.fromEntries(WAVE_FIGURES.map((name) => [name, found?.[name] ?? 0])) as Record<(typeof WAVE_FIGURES)[number], number>;
  };
  const under = hasStarted(row) ? await nextWave(ctx.db, row) : null;
  const goal = await goalOf(ctx, database, row);
  return {
    ...summary(row, (await issuePagesOf(ctx, database, [row])).get(row.id) ?? null),
    draft: await withNewsletter(ctx.db, row, row.draft),
    updateAvailable: await updateAvailable(ctx, database, row),
    nothingLeft: await isUnsent(ctx.db, row),
    waves: waves.map(({ number, people, releasedByUserId, releasedByCredentialId, createdAt, handedOverAt }) => ({ number, people, releasedBy: actorView(releasedByUserId, releasedByCredentialId), releasedAt: createdAt, handedOverAt, figures: figuresOf(number) })),
    nextWave: under && { number: under.number, people: under.people, release: under.release, at: await nextWaveAt(ctx.db, row, under) },
    waits: await waitsOf(ctx.db, database, row, waves),
    guard: row.audienceSize === null ? null : await guardOf(ctx.db, database, row, true),
    guardCause: row.guardCause,
    changes: await changesOf(ctx.db, row),
    followUps: await followUpsOf(ctx.db, row.id),
    goal,
    test: await testOf(ctx.db, database, row, under, goal),
    news: row.audienceSize === null ? null : await newsOf(ctx.db, row),
  };
}

async function updateAvailable(ctx: AppContext, database: EmailDatabaseRow, sending: SendingRow): Promise<boolean> {
  const { version, contentVersionId, state } = sending;
  if (version === null || contentVersionId === null || (state !== 'scheduled' && (state !== 'held' || sending.audienceSize !== null))) return false;
  const [frozen] = await ctx.db.select({ hash: emailContentVersions.hash }).from(emailContentVersions).where(eq(emailContentVersions.id, contentVersionId));
  try {
    const now = await withNewsletter(ctx.db, sending, version);
    const { list } = await listNames(ctx.db, database, now.listId);
    return !same(now.newsletter, version.newsletter) || (version.list !== undefined && !same(list, version.list)) || (await compileForFreezing(ctx, ctx.db, readIn(database, now), freezingOfSending(sending, now))).hash !== frozen?.hash;
  } catch (error) {
    // It could not be frozen now, so there is no update to offer: pre-flight says why.
    if (error instanceof ApiError) return false;
    throw error;
  }
}

export type SendingFilter = { state?: SendingState | undefined; listId?: string | undefined; newsletterId?: string | undefined; search?: string | undefined; /** Both days included: when it began, else when it is to, else when it was made. */ period?: DayRange | undefined; archived: boolean };

/** EM-478, EM-672: what each did over its whole life, to compare them. Null until messages are made; clicks are null where nobody counts them. */
async function figuresOf(db: Db, database: EmailDatabaseRow, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, never>();
  const [rows, tracked] = await Promise.all([sumCounters(db, sql`c.email_database_id = ${database.id} and c.dimension = 'total' and c.sending_id = any(${sql.param([...ids])}::text[])`, { sending: sql`c.sending_id` }), trackedIn(db, database, ids)]);
  return new Map(rows.map((row) => {
    const { recipients, accepted, delivered, bouncedHard, complained, clicks, unsubscribed, goalReached } = row;
    const counts = trackedOf(row, tracked.has(row.sending) ? [tracked.get(row.sending)!] : []);
    return [row.sending, { recipients, accepted, delivered, bouncedHard, complained, clicks: counts.clicks ? clicks : null, unsubscribed, goalReached }];
  }));
}

/** Newest first, a page at a time, with its figures and without what is written of each. */
export async function listSendings(ctx: AppContext, database: EmailDatabaseRow, kind: 'issue' | 'campaign', filter: SendingFilter, page: { cursor?: string | undefined; limit: number }) {
  const s = emailSendings;
  const after = readCursor(page.cursor, 2);
  const period = filter.period && instantsOf(filter.period, database.timezone);
  const when = sql`coalesce(${s.startedAt}, ${s.scheduledAt}, ${s.createdAt})`;
  const rows = await ctx.db
    .select({ row: s, at: sql<string>`${s.createdAt}::text` })
    .from(s)
    .where(and(
      eq(s.emailDatabaseId, database.id), eq(s.kind, kind), filter.archived ? isNotNull(s.archivedAt) : isNull(s.archivedAt),
      filter.state === undefined ? undefined : eq(s.state, filter.state),
      filter.listId === undefined ? undefined : sql`${s.draft} ->> 'listId' = ${filter.listId}`,
      filter.newsletterId === undefined ? undefined : eq(s.newsletterId, filter.newsletterId),
      filter.search === undefined ? undefined : sql`lower(${s.name}) like ${likePattern(filter.search)}`,
      period && sql`${when} >= ${period.from.toISOString()}::timestamptz and ${when} < ${period.to.toISOString()}::timestamptz`,
      after ? sql`(${s.createdAt}, ${s.id}) < (${after[0]}::timestamptz, ${after[1]})` : undefined,
    ))
    .orderBy(desc(s.createdAt), desc(s.id))
    .limit(page.limit + 1);
  const shown = rows.slice(0, page.limit);
  const last = shown.at(-1);
  const [pages, figures] = await Promise.all([issuePagesOf(ctx, database, shown.map(({ row }) => row)), figuresOf(ctx.db, database, shown.map(({ row }) => row.id))]);
  return { sendings: shown.map(({ row }) => ({ ...summary(row, pages.get(row.id) ?? null), figures: figures.get(row.id) ?? null })), nextCursor: rows.length > page.limit && last ? writeCursor(last.at, last.row.id) : null };
}

// --- Writing ----------------------------------------------------------------------

/** What a draft names, as it is stored (EM-037, EM-063): lists by their ID, rules as `checkSegment` understood them, and the time the plain text was written. */
export async function readDraft(ctx: AppContext, db: Db, database: EmailDatabaseRow, patch: SendingPatch, before?: SendingDraft): Promise<SendingPatch> {
  const next = { ...patch };
  const lists = patch.listId || patch.audience?.exclude.lists.length ? await db.select({ id: emailLists.id, key: emailLists.key }).from(emailLists).where(eq(emailLists.emailDatabaseId, database.id)) : [];
  const listNamed = (wanted: string, path: string): string => {
    const list = lists.find(({ id }) => id === wanted) ?? lists.find(({ key }) => key === wanted);
    if (!list) throw apiError('not_found', `The list ${wanted} does not exist in this email database.`, [{ path, code: 'not_found', message: 'Choose another list, or take it out.' }]);
    return list.id;
  };
  if (patch.listId) next.listId = listNamed(patch.listId, 'listId');
  if (patch.audience) {
    const { rules, exclude } = patch.audience;
    next.audience = {
      ...patch.audience,
      ...(rules === undefined ? {} : { rules: await at('audience.rules', () => checkSegment(db, ctx.env.limits, database, rules)) }),
      exclude: { ...exclude, lists: [...new Set(exclude.lists.map((list, i) => listNamed(list, `audience.exclude.lists.${i}`)))] },
    };
  }
  if (patch.content) next.content = stampContent(patch.content, before?.content);
  if (patch.test?.what === 'content') next.test = { ...patch.test, b: { content: stampContent(patch.test.b.content, before?.test?.what === 'content' ? before.test.b.content : undefined) } };
  return next;
}

export type SendingChange = SendingPatch & { /** EM-470: the address of an issue. */ slug?: string | undefined; /** EM-604: of a person's pause. Null takes its end away. */ pausedUntil?: Date | null };

/** EM-604: what a started one still takes. */
const ADJUSTABLE = ['plan', 'guard', 'pausedUntil'];
/** EM-466: of the page of an issue, and of nothing that is sent. They are saved in any state, and at once. */
const OF_A_PAGE = ['public', 'slug'];
/** Its audience is drawn, or about to be. */
const hasStarted = ({ state, audienceSize }: SendingRow): boolean => state === 'sending' || state === 'paused' || (state === 'held' && audienceSize !== null);

export const staleRevision = (row: Pick<SendingRow, 'kind' | 'revision'>, revision: number) =>
  apiError('stale_revision', `This ${wordOf(row)} changed since revision ${revision}: it is now at revision ${row.revision}. Read it again, and keep a copy of your changes.`);

/**
 * EM-405, EM-472, EM-604: saves the draft whatever problems it has, on the revision that was read, or when it is the last save sent
 * again. What is scheduled or held is not changed by it. One that has started takes its plan, its guard and the end of a
 * pause, at once, and the rest is refused by name. An issue is made private or public at any time, and has another address until it is public.
 */
export async function saveSending(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, revision: number, change: SendingChange): Promise<SendingRow> {
  const actor = actorOf(principal);
  return ctx.db.transaction(async (tx) => {
    // Against the switch of key sending, for what makes messages leave.
    await lockEmailDatabase(tx, database.id, change.slug === undefined && change.plan === undefined && !change.pausedUntil ? 'key share' : 'no key update');
    const row = await findSending(tx, database.id, id, true);
    const given = Object.entries(change).filter(([, value]) => value !== undefined).map(([field]) => field);
    const started = hasStarted(row);
    const refused = given.filter((field) => (row.kind === 'issue' && OF_A_PAGE.includes(field) ? false : started ? !ADJUSTABLE.includes(field) : OVER.includes(row.state) || field === 'pausedUntil'));
    if (refused.length > 0) {
      throw apiError('sending_state_conflict', stateConflict(row, `change ${new Intl.ListFormat('en').format(refused)}`).message, refused.map((path) => ({ path, code: 'sending_state_conflict', message: started ? 'It is fixed from the start. Duplicate it to change it.' : 'It cannot be changed now.' })));
    }
    const { pausedUntil, slug = row.slug, ...patch } = change;
    const draft = { ...row.draft, ...(Object.fromEntries(Object.entries(await readDraft(ctx, tx, database, patch, row.draft)).filter(([, value]) => value !== undefined)) as Partial<SendingDraft>) };
    if (row.draft.capExempt && REWRITTEN.some((field) => !same(draft[field], row.draft[field])) && !(await mayExempt(tx, database, principal))) draft.capExempt = false;
    if (pausedUntil !== undefined && (row.state !== 'paused' || row.pausedBy !== 'person')) throw stateConflict(row, row.state === 'paused' ? 'end by itself: the guard paused it' : 'have an end of its pause');
    assertLater(pausedUntil);

    if (slug !== row.slug || (draft.public && !row.draft.public)) await assertPage(tx, row, slug);

    const unchanged = same(draft, row.draft) && slug === row.slug && (pausedUntil === undefined || pausedUntil?.getTime() === row.pausedUntil?.getTime());
    const again = unchanged && revision === row.revision - 1 && row.updatedByUserId === actor.userId && row.updatedByCredentialId === actor.credentialId;
    if (revision !== row.revision && !again) throw staleRevision(row, revision);
    if (unchanged) return row;
    if (draft.capExempt && !row.draft.capExempt) await assertMayExempt(tx, database, principal);
    if (started) await assertMayAdjust(ctx, tx, database, principal, row, { ...change, draft });
    const leaves = started && (!same(draft.plan, row.draft.plan) || (Boolean(pausedUntil) && pausedUntil?.getTime() !== row.pausedUntil?.getTime()));
    const next = row.revision + 1;
    const version = row.version && { ...row.version, public: draft.public, ...(started ? { plan: draft.plan, guard: draft.guard } : {}) };
    const saved = await moveSending(tx, id, [row.state], {
      draft, revision: next, name: draft.name, public: draft.public, slug, updatedByUserId: actor.userId, updatedByCredentialId: actor.credentialId,
      ...(version && row.kind === 'issue' ? { version } : {}),
      // What the runner reads is the version.
      ...(version && started ? { version, versionRevision: next, ...(change.plan === undefined ? {} : { nextWaveAt: await nextWaveAt(tx, { ...row, version }) }) } : {}),
      ...(pausedUntil === undefined ? {} : { pausedUntil }),
      ...(leaves ? startedByKey(principal) : {}),
    });
    return saved!;
  });
}

export function assertLater(until: Date | null | undefined): void {
  if (until && until.getTime() <= Date.now()) throw apiError('validation_failed', 'A pause ends at a time to come.', [{ path: 'until', code: 'invalid', message: 'Give a later time.' }]);
}

/** EM-150, EM-602: another plan, or an end to the pause, makes it leave. EM-260 and the matrix of 7.2: a guard is loosened by a signed-in Admin. */
async function assertMayAdjust(ctx: AppContext, tx: Db, database: EmailDatabaseRow, principal: Principal, row: SendingRow, { plan, pausedUntil, draft }: SendingChange & { draft: SendingDraft }): Promise<void> {
  // Its number and its sentence were confirmed when it started.
  if (plan !== undefined || pausedUntil) {
    const [now] = await tx.select().from(emailDatabases).where(eq(emailDatabases.id, database.id));
    await assertMaySend({ ...ctx, db: tx }, now!, principal, row, plan !== undefined ? 'change the plan of what is being sent' : 'say when a pause ends', true);
  }
  const limits = guardLimitsOf(database);
  const looser = (['bouncePercent', 'complaintPercent'] as const).some((name) => strictest(limits, draft.guard)[name] > strictest(limits, row.draft.guard)[name]);
  if (!looser) return;
  if (principal.kind === 'credential') throw apiError('insufficient_scope', 'Only a signed-in Admin can loosen the guard. An API key can make it stricter.');
  if ((await emailDatabaseRoleOf(tx, principal, database)) !== 'admin') throw errors.forbidden('Only an Admin can loosen the guard of what is being sent.');
}

/** EM-620: what an Admin exempted is what it says and whom it is for. Rewritten by somebody who could not exempt it, it is no longer. */
const REWRITTEN = ['content', 'test', 'audience', 'listId'] as const satisfies readonly (keyof SendingDraft)[];
const mayExempt = async (tx: Db, database: EmailDatabaseRow, principal: Principal): Promise<boolean> => principal.kind !== 'credential' && (await emailDatabaseRoleOf(tx, principal, database)) === 'admin';

/** EM-620, the matrix of 7.2. The exemption is of one sending, and `copyOf` leaves it out. */
export async function assertMayExempt(tx: Db, database: EmailDatabaseRow, principal: Principal): Promise<void> {
  if (principal.kind === 'credential') throw apiError('insufficient_scope', 'Only a signed-in Admin can exempt a sending from the frequency cap. An API key cannot.');
  if (!(await mayExempt(tx, database, principal))) throw errors.forbidden('Only an Admin can exempt a sending from the frequency cap.');
}

// --- Copies -----------------------------------------------------------------------

/** The first free key made of a name: `spring`, else `spring-2`. The caller holds the database, so that two never choose one. */
export async function freeKey(tx: Db, databaseId: string, name: string): Promise<string> {
  const stem = slugOf(name, 'campaign').slice(0, 56).replace(/-+$/, '');
  const taken = new Set((await tx.select({ key: emailSendings.key }).from(emailSendings).where(and(eq(emailSendings.emailDatabaseId, databaseId), isNotNull(emailSendings.key)))).map(({ key }) => key));
  let key = stem;
  for (let n = 2; taken.has(key); n += 1) key = `${stem}-${n}`;
  return key;
}

/** A draft of its own with this content. An issue gets an address of its own, but for a follow-up, which has no page. That of a follow-up follows too: its audience is nothing without it. An exemption from the cap stays with the one an Admin gave it to. */
export async function copyOf(tx: Db, row: SendingRow, draft: SendingDraft, name: string, by: ReturnType<typeof actorOf>, follows: Follows = row): Promise<SendingRow> {
  const [copy] = await tx
    .insert(emailSendings)
    .values({
      id: newId(row.kind === 'issue' ? 'emailIssue' : 'emailCampaign'), emailDatabaseId: row.emailDatabaseId, kind: row.kind, newsletterId: row.newsletterId, slug: row.newsletterId === null || follows.followsId !== null ? null : await freeSlug(tx, row.newsletterId, name), name, public: draft.public, draft: { ...writtenOf(row.kind, draft), name, capExempt: false }, followsId: follows.followsId, followsWhat: follows.followsWhat,
      key: row.key === null ? null : await freeKey(tx, row.emailDatabaseId, name), updatedByUserId: by.userId, updatedByCredentialId: by.credentialId,
    })
    .returning();
  return copy!;
}

/** EM-477, EM-605: with all its settings and none of its results, from any state. */
export async function duplicateSending(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string): Promise<SendingRow> {
  return ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const row = await findSending(tx, database.id, id);
    return copyOf(tx, row, row.draft, `${row.name.slice(0, 193)} (copy)`, actorOf(principal));
  });
}

/**
 * EM-472: the version that was scheduled leaves, and what was typed since becomes a draft of its own. Answers the columns that
 * make the sending show what it sends. The caller holds it, and starts it in the same transaction.
 */
export async function keepChanges(tx: Db, row: SendingRow): Promise<Partial<typeof emailSendings.$inferInsert>> {
  if (!changed(row)) return {};
  const copy = await copyOf(tx, row, row.draft, `${row.draft.name.slice(0, 190)} (changes)`, { userId: row.updatedByUserId, credentialId: row.updatedByCredentialId });
  const revision = row.revision + 1;
  return { draft: writtenOf(row.kind, row.version!), name: row.version!.name, public: row.version!.public, revision, versionRevision: revision, changesId: copy.id };
}

// --- Removing ----------------------------------------------------------------------

/**
 * EM-477, EM-605: while nothing has left, by who may write one. Once it is over, with its report, by an Admin. Its messages stay in the log, and in the figures of the days they left.
 * What follows it goes with it, once none of that is under way: each says whom it reached, and without one of them another would write to the same people (EM-218).
 * Answers how many those were.
 */
export async function deleteSending(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string): Promise<number> {
  return ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const row = await findSending(tx, database.id, id, true);
    if (await isUnsent(tx, row)) await clearDraw(tx, row, 'be deleted');
    else {
      if (!OVER.includes(row.state)) throw stateConflict(row, 'be deleted. Stop it first');
      if (row.finishedAt === null) throw stateConflict(row, 'be deleted until its last messages are canceled. Try again in a moment');
      if ((await emailDatabaseRoleOf(tx, principal, database)) !== 'admin') throw errors.forbidden(`Only an Admin can delete ${wordOf(row) === 'issue' ? 'an issue' : 'a campaign'} that was sent, with its report. Archive it.`);
      // One that left goes with the first, and not alone.
      const [first] = row.followsId === null ? [] : await tx.select({ id: emailSendings.id }).from(emailSendings).where(eq(emailSendings.id, row.followsId));
      if (first) throw stateConflict(row, 'be deleted without the one it follows. Delete that one, with all that follows it, or archive this one');
    }
    const family = (await withFollowUps(tx, database.id, [id])).filter((one) => one !== id);
    const following = family.length === 0 ? [] : await tx.select().from(emailSendings).where(inArray(emailSendings.id, family)).orderBy(emailSendings.id).for('no key update');
    const open = following.filter(({ state, finishedAt }) => state !== 'draft' && finishedAt === null).length;
    if (open > 0) throw apiError('sending_state_conflict', `${open} of the ${family.length} follow-ups of this ${wordOf(row)} ${open === 1 ? 'is' : 'are'} not over. They are deleted with it: stop or unschedule what is under way first.`);
    for (const one of [id, ...family]) await settleSending(tx, { databaseId: database.id, sendingId: one });
    await tx.delete(emailSendings).where(inArray(emailSendings.id, [id, ...family]));
    return family.length;
  });
}

/** EM-605: out of the list, its report kept, and back. */
export async function archiveSending(ctx: AppContext, database: EmailDatabaseRow, id: string, archived: boolean): Promise<SendingRow> {
  const row = await findSending(ctx.db, database.id, id);
  const moved = await moveSending(ctx.db, id, OVER, { archivedAt: archived ? (row.archivedAt ?? new Date()) : null });
  if (!moved) throw stateConflict(await findSending(ctx.db, database.id, id), 'be archived. That is for one that is over');
  return moved;
}
