import { and, asc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailContacts, emailDatabases, emailSegments, emailSendings, type EmailDatabaseRow, type EmailSegmentRow } from '../../db/schema.js';
import { apiError, ApiError } from '../../lib/errors.js';
import { withTags } from './contacts-read.js';
import type { Principal } from '../access.js';
import { lockEmailDatabase } from './databases.js';
import { boundedRead, checkSegment, segmentNotFound, segmentSql, trackedRules } from './segment-sql.js';
import { assertMaySendToMany } from './sending-to-many.js';
import { same, usingSendings } from './sendings.js';

/** Saved segments (EM-060, EM-068) and what one selects now (EM-067, EM-064). */

type SegmentInput = { name: string; description?: string | undefined; definition: unknown };

/** EM-068's one question: how many sendings and flows use this segment, by what they froze. Release 12 adds the count of its flows. */
export const segmentUseCounters: ((db: Db, databaseId: string, segmentId: string) => Promise<number>)[] = [
  (db, databaseId, segmentId) => db.$count(emailSendings, usingSendings(databaseId, sql`${segmentId} = any(segment_ids)`)),
];

async function find(db: Db, databaseId: string, segmentId: string, lock = false): Promise<EmailSegmentRow> {
  const query = db.select().from(emailSegments).where(and(eq(emailSegments.id, segmentId), eq(emailSegments.emailDatabaseId, databaseId)));
  const [segment] = await (lock ? query.for('update') : query);
  if (!segment) throw segmentNotFound();
  return segment;
}

/** EM-068: the issues and campaigns whose people a change of this segment changes: nobody is drawn yet, and what they froze names it. */
const waitingUses = (db: Db, databaseId: string, segmentId: string) =>
  db.select({ id: emailSendings.id, kind: sql<'issue' | 'campaign'>`${emailSendings.kind}`, name: emailSendings.name }).from(emailSendings).where(and(usingSendings(databaseId, sql`${segmentId} = any(segment_ids)`), isNull(emailSendings.audienceSize))).orderBy(asc(emailSendings.scheduledAt), asc(emailSendings.id));

/** `problems`: why it cannot be used any more, such as a list that has gone. It stays so until a person corrects it (EM-037). */
async function present(ctx: AppContext, db: Db, database: EmailDatabaseRow, { emailDatabaseId: _, ...segment }: EmailSegmentRow) {
  const usedBy = await waitingUses(db, database.id, segment.id);
  try {
    await checkSegment(db, ctx.env.limits, database, segment.definition);
    return { ...segment, usedBy, problems: [] };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return { ...segment, usedBy, problems: (error.details ?? []).map(({ path, message }) => ({ path: path ?? '', message })) };
  }
}

/** By name. */
export async function listSegments(ctx: AppContext, database: EmailDatabaseRow) {
  const segments = await ctx.db.select().from(emailSegments).where(eq(emailSegments.emailDatabaseId, database.id)).orderBy(asc(sql`lower(${emailSegments.name})`), asc(emailSegments.id));
  const shown = [];
  for (const segment of segments) shown.push(await present(ctx, ctx.db, database, segment));
  return shown;
}

export const readSegmentRow = async (ctx: AppContext, database: EmailDatabaseRow, segmentId: string) => present(ctx, ctx.db, database, await find(ctx.db, database.id, segmentId));

export async function createSegment(ctx: AppContext, database: EmailDatabaseRow, input: SegmentInput) {
  return ctx.db.transaction(async (tx) => {
    // One at a time, for the limit.
    await lockEmailDatabase(tx, database.id, 'no key update');
    const max = ctx.env.limits.emailSegmentsMax;
    if ((await tx.$count(emailSegments, eq(emailSegments.emailDatabaseId, database.id))) >= max) {
      throw apiError('email_limit_reached', `This email database holds ${max} segments, the most this deployment allows (INLET_EMAIL_SEGMENTS_MAX).`);
    }
    const definition = await checkSegment(tx, ctx.env.limits, database, input.definition);
    const [segment] = await tx.insert(emailSegments).values({ id: newId('emailSegment'), emailDatabaseId: database.id, name: input.name, description: input.description ?? '', definition }).returning();
    return present(ctx, tx, database, segment!);
  });
}

/** A copy to change. One that has problems is corrected first. */
export async function duplicateSegment(ctx: AppContext, database: EmailDatabaseRow, segmentId: string) {
  const { name, description, definition } = await find(ctx.db, database.id, segmentId);
  return createSegment(ctx, database, { name: `${name.slice(0, 190)} (copy)`, description, definition });
}

export async function updateSegment(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, segmentId: string, patch: { [K in keyof SegmentInput]?: SegmentInput[K] | undefined }) {
  const { name, description } = patch;
  return ctx.db.transaction(async (tx) => {
    // As whatever schedules one that uses it, and the switch of key sending: each finds what the other did.
    await lockEmailDatabase(tx, database.id, 'no key update');
    const [now] = await tx.select().from(emailDatabases).where(eq(emailDatabases.id, database.id));
    const before = await find(tx, database.id, segmentId, true);
    const definition = patch.definition === undefined ? undefined : await checkSegment(tx, ctx.env.limits, now!, patch.definition);
    // EM-068: who receives what waits for its time is chosen by whoever may send it.
    if (definition !== undefined && !same(definition, before.definition) && (await waitingUses(tx, database.id, segmentId)).length > 0) {
      assertMaySendToMany(ctx, now!, principal, 'change the rules of a segment that a scheduled issue or campaign uses', `?tab=people&panel=segments&open=${segmentId}`);
    }
    const [segment] = await tx
      .update(emailSegments)
      .set({ ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }), ...(definition === undefined ? {} : { definition }), updatedAt: new Date() })
      .where(eq(emailSegments.id, segmentId))
      .returning();
    return present(ctx, tx, now!, segment!);
  });
}

export async function deleteSegment(ctx: AppContext, database: EmailDatabaseRow, segmentId: string): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    // What would start to use it reads it under the same lock.
    await find(tx, database.id, segmentId, true);
    let uses = 0;
    for (const count of segmentUseCounters) uses += await count(tx, database.id, segmentId);
    if (uses > 0) throw apiError('segment_in_use', `${uses === 1 ? 'A sending or a flow uses' : `${uses} sendings or flows use`} this segment. Change or stop ${uses === 1 ? 'it' : 'them'}, then delete the segment.`);
    await tx.delete(emailSegments).where(eq(emailSegments.id, segmentId));
  });
}

const PREVIEW_CONTACTS = 25;

/** EM-067, EM-064: how many contacts a definition selects, the newest of them, and how many its rules on opens and clicks can judge. */
export async function previewSegment(ctx: AppContext, database: EmailDatabaseRow, input: { segmentId: string } | { definition: unknown }) {
  return boundedRead(ctx, async (tx) => {
    const given = 'segmentId' in input ? (await find(tx, database.id, input.segmentId)).definition : input.definition;
    const definition = await checkSegment(tx, ctx.env.limits, database, given);
    const at = { databaseId: database.id, now: new Date(ctx.now()) };
    const ofDatabase = eq(emailContacts.emailDatabaseId, database.id);
    const matching = and(ofDatabase, segmentSql(definition, at));
    const total = await tx.$count(emailContacts, matching);
    const contacts = total === 0 ? [] : await tx.select().from(emailContacts).where(matching).orderBy(sql`${emailContacts.createdAt} desc, ${emailContacts.id} desc`).limit(PREVIEW_CONTACTS);
    return { total, contacts: await withTags(tx, database.id, contacts), tracking: await canJudge(tx, ofDatabase, trackedRules(definition, at)) };
  });
}

/** Null without a rule on opens or clicks. "2,140 of 9,800 accept individual tracking." */
async function canJudge(tx: Db, ofDatabase: SQL, rules: ReturnType<typeof trackedRules>) {
  if (rules.length === 0) return null;
  const contacts = await tx.$count(emailContacts, ofDatabase);
  const counts = sql.join([sql`count(*)::int as accept`, ...rules.map(({ judged }, i) => sql`count(*) filter (where ${judged})::int as ${sql.identifier(`rule_${i}`)}`)], sql`, `);
  const row = (await tx.execute<Record<string, number>>(sql`select ${counts} from ${emailContacts} where ${ofDatabase} and ${emailContacts.trackingChoice} = 'granted'`)).rows[0]!;
  return { contacts, acceptTracking: row['accept']!, rules: rules.map(({ path }, i) => ({ path, contacts: row[`rule_${i}`]! })) };
}
