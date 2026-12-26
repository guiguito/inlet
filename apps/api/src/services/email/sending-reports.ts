import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailSendings, emailWaves, type EmailDatabaseRow } from '../../db/schema.js';
import { withFollowUps } from './audience.js';
import type { RangeInput } from './days.js';
import { goalOf } from './goals.js';
import { countsOf, isOfSending, readReport, sumCounters, tableRow, type EmailReport, type ReportKind } from './reports.js';
import { findSending, type SendingRow } from './sending-states.js';
import { actorView } from './sendings.js';
import { testOf } from './variants.js';
import { nextWave } from './waves.js';

/**
 * What the report of an issue or a campaign has beside that of any sending (EM-615, EM-619, EM-625, EM-626, EM-671), and the sendings of the Overview (EM-104). The figures are those of the counters, whatever
 * the size. Two things are read from the messages, until the goal is over and its figures are kept: who reached it by version, and how long it took (`readGoal`).
 */

/** Any report, with what an issue or a campaign adds: null for the others. */
export async function readWholeReport(ctx: AppContext, database: EmailDatabaseRow, kind: ReportKind, id: string, input: RangeInput & { test?: boolean | undefined }) {
  const report: EmailReport = await readReport(ctx, database, kind, id, input);
  const none = { ...report, waves: report.waves?.map((row) => ({ ...row, release: null })) ?? null, test: null, goal: null, leftOut: null, followUps: null };
  if (!isOfSending(kind)) return none;
  const sending = await findSending(ctx.db, database.id, id);
  const [waves, goal, followUps] = await Promise.all([ctx.db.select().from(emailWaves).where(eq(emailWaves.sendingId, id)), goalOf(ctx, database, sending), readFollowUps(ctx.db, database, id)]);
  const test = await testOf(ctx.db, database, sending, sending.finishedAt === null ? await nextWave(ctx.db, sending) : null, goal);
  const released = new Map(waves.map((wave) => [String(wave.number), { people: wave.people, releasedBy: actorView(wave.releasedByUserId, wave.releasedByCredentialId), releasedAt: wave.createdAt, handedOverAt: wave.handedOverAt }]));
  return {
    ...none, test, goal, leftOut: sending.leftOut, followUps,
    waves: report.waves?.map((row) => ({ ...row, release: released.get(row.value) ?? null })).sort((a, b) => Number(a.value) - Number(b.value)) ?? null,
    notes: [...report.notes, ...(test !== null && test.counted === null && (report.figures.clicks !== null || report.figures.opens !== null) ? ['Clicks and opens counted in total are of no message. Those of the version that won are of everybody who received it, after the choice too, so the test shows none.'] : [])],
  };
}

/** EM-218: shown with the first one's, those that follow a follow-up too, over their whole life. */
async function readFollowUps(db: Db, database: EmailDatabaseRow, id: string) {
  const ids = (await withFollowUps(db, database.id, [id])).filter((one) => one !== id);
  if (ids.length === 0) return [];
  const rows = await db.select().from(emailSendings).where(inArray(emailSendings.id, ids)).orderBy(emailSendings.createdAt);
  return Promise.all(rows.map(async (row) => ({ id: row.id, name: row.name, state: row.state, followsId: row.followsId!, what: row.followsWhat!, startedAt: row.startedAt, ...(await tableRow(db, database, row.id, await countsOf(db, row))) })));
}

// --- The Overview (EM-104) ----------------------------------------------------------

const [OPEN_MOST, LAST_MOST] = [50, 5];

/** Those under way, those that wait for their time, held ones among them, and the last that ended. Their messages as the Overview counts them, without the test connection. */
export async function readSendings(db: Db, databaseId: string) {
  const s = emailSendings;
  const [open, last] = await Promise.all([
    db.select().from(s).where(and(eq(s.emailDatabaseId, databaseId), inArray(s.state, ['scheduled', 'sending', 'paused', 'held']))).orderBy(sql`coalesce(${s.startedAt}, ${s.scheduledAt})`, s.id).limit(OPEN_MOST),
    db.select().from(s).where(and(eq(s.emailDatabaseId, databaseId), inArray(s.state, ['sent', 'stopped', 'failed']), isNotNull(s.finishedAt))).orderBy(desc(s.finishedAt), s.id).limit(LAST_MOST),
  ]);
  const ids = [...open, ...last].map(({ id }) => id);
  const counted = new Map(ids.length === 0 ? [] : (await sumCounters(db, sql`c.email_database_id = ${databaseId} and c.sending_id = any(${sql.param(ids)}::text[]) and c.dimension = 'total' and not c.on_test_connection`, { id: sql`c.sending_id` })).map((row) => [row.id, row]));
  const shown = ({ id, kind, name, state, heldReason, scheduledAt, scheduledTimezone, startedAt, finishedAt, audienceSize, heldOut, confirmedCount }: SendingRow) => {
    const { accepted = 0, delivered = 0 } = counted.get(id) ?? {};
    return { id, kind: kind as 'issue' | 'campaign', name, state, heldReason, scheduledAt, scheduledTimezone, startedAt, finishedAt, audience: audienceSize === null ? confirmedCount : audienceSize - heldOut, accepted, delivered };
  };
  const begun = ({ state, audienceSize }: SendingRow): boolean => state === 'sending' || state === 'paused' || (state === 'held' && audienceSize !== null);
  return { inProgress: open.filter(begun).map(shown), scheduled: open.filter((row) => !begun(row)).map(shown), last: last.map(shown) };
}
