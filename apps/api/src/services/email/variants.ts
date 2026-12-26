import { isNull, sql } from 'drizzle-orm';
import { completeLanguages, type SendingDraft, type SendingState } from '@inlet/shared/email';
import type { Db } from '../../db/index.js';
import { emailSendings, type EmailDatabaseRow } from '../../db/schema.js';
import { variantsOf } from './content.js';
import { comparedShares, goalReadSince, readGoal, stillLinked, type ComparedShares, type GoalFigures, type Group } from './goals.js';
import { sumCounters, trackedIn, trackedOf } from './reports.js';
import { heardEnough, mayContinue, newsOf } from './sending-guard.js';
import { maySend, moveSending, type SendingRow } from './sending-states.js';
import { lastLeft, nextWave, nextWaveAt, WAVE_FIGURES, type NextWave } from './waves.js';

/**
 * Tests of two versions (EM-617 to EM-619, Email Campaigns A.1 to A.3). The draw says who is of the test, and `nextWave` that nobody else is released before a
 * winner. Here: what the test shows, and who has won. The winner is a column of the sending, and `queueWave` gives it to each message as it
 * is released, so a choice writes one row, whatever the audience, and releases nothing by itself.
 */

export type Variant = 'a' | 'b';
type Winner = { winner: Variant; by: 'person' | 'rule' | 'unclear' };

const HOUR_MS = 3_600_000;
export const TEST_FIGURES = [...WAVE_FIGURES, 'unsubscribed', 'trackedDelivered', 'trackedOpened'] as const;
type Figures = Record<(typeof TEST_FIGURES)[number], number>;
/** B minus A. */
type Comparison = Record<Variant, Group> & ComparedShares;

const compare = (a: Group, b: Group): Comparison => ({ a, b, ...comparedShares(b, a) });

/**
 * EM-619: each version over the waves that hold the test, which none shares with the others, so that what leaves after the choice is not in them. `clicks` are of the people tracked individually, and
 * `goal` of those delivered, by their message: "after", as the report shows it. Null without a goal.
 */
export async function testFigures(db: Db, sending: SendingRow, goal?: GoalFigures | null): Promise<{ figures: Record<Variant, Figures>; clicks: Comparison; goal: Comparison | null }> {
  const { id, emailDatabaseId, testSize } = sending;
  const rows = await sumCounters(db, sql`c.email_database_id = ${emailDatabaseId} and c.sending_id = ${id} and c.dimension = 'total' and c.wave in (select number from email_waves where sending_id = ${id} and to_place <= ${testSize})`, { variant: sql`c.variant` });
  const of = (variant: Variant) => {
    const found = rows.find((row) => row.variant === variant);
    return Object.fromEntries(TEST_FIGURES.map((name) => [name, found?.[name] ?? 0])) as Figures;
  };
  const figures = { a: of('a'), b: of('b') };
  const clicked = ({ trackedClicked: count, trackedDelivered }: Figures): Group => ({ count, of: trackedDelivered });
  const reached = (goal === undefined ? await readGoal(db, sending) : goal)?.variants;
  return { figures, clicks: compare(clicked(figures.a), clicked(figures.b)), goal: reached ? compare(reached.a, reached.b) : null };
}

const ruleOf = ({ version }: SendingRow) => (version?.test && version.test.choose !== 'person' ? version.test.choose : null);

/** When the rule decides: so long after the last message of the test left. Null while one is still to leave, those that sleep included. */
async function decidesAt(db: Db, sending: SendingRow, { number }: NextWave): Promise<{ left: Date; at: Date } | null> {
  const { rows } = await db.execute<{ open: boolean }>(sql`
    select exists (select 1 from email_messages where sending_id = ${sending.id} and wave < ${number} and state in ('queued', 'sending') and sending_kind in ('issue', 'campaign')) as open`);
  const left = rows[0]!.open ? null : await lastLeft(db, sending.id, 1, number - 1);
  return left && { left, at: new Date(left.getTime() + ruleOf(sending)!.afterHours * HOUR_MS) };
}

/**
 * EM-618: what the rule finds, once its time has come and while the others wait. Null otherwise. Not while it is paused or stopped; nor
 * while too little is heard of the test (EM-262): what goes on by itself is then held for a person, and what a person releases is decided on what there is.
 */
export async function dueWinner(db: Db, sending: SendingRow): Promise<(Winner & { rule: 'goal' | 'clicks'; a: Group; b: Group }) | null> {
  const rule = ruleOf(sending);
  if (rule === null || sending.testSize === 0 || sending.winner !== null || !maySend(sending)) return null;
  const now = Date.now();
  // Asked each second for days: what is dear comes after the hour.
  const { rows: [last] } = await db.execute<{ early: boolean }>(sql`
    select handed_over_at is null or handed_over_at > ${new Date(now - rule.afterHours * HOUR_MS).toISOString()}::timestamptz as early from email_waves where sending_id = ${sending.id} order by number desc limit 1`);
  if (last?.early !== false) return null;
  // Held for silence, perhaps for days: its counters say whether something was heard since.
  if (sending.heldReason === 'events_missing' && !heardEnough(await newsOf(db, sending))) return null;
  const next = await nextWave(db, sending);
  if (!next?.waits) return null;
  const time = await decidesAt(db, sending, next);
  if (time === null || time.at.getTime() > now) return null;
  // EM-627: on what people did by then, and not on what was known an hour before. While the event store is away it waits.
  if (rule.by === 'goal' && !goalReadSince(sending, time.at)) return null;
  const { verdict } = await mayContinue(db, sending, time.left);
  if (verdict === 'wait' || (verdict !== 'yes' && next.release === 'by_itself')) return null;
  const found = (await testFigures(db, sending))[rule.by];
  if (found === null) throw new Error(`The sending ${sending.id} is decided by a goal that it does not have.`);
  const { a, b, clear, difference } = found;
  return { ...(clear ? { winner: difference! > 0 ? 'b' : 'a', by: 'rule' } : { winner: 'a', by: 'unclear' }), rule: rule.by, a, b };
}

/** When the rule of a test looks at its goal, while the others wait for it: `product-goals.ts` reads it again then. */
export async function goalDecidesAt(db: Db, sending: SendingRow): Promise<Date | null> {
  if (ruleOf(sending)?.by !== 'goal' || sending.testSize === 0 || sending.winner !== null) return null;
  const next = await nextWave(db, sending);
  return next?.waits ? ((await decidesAt(db, sending, next))?.at ?? null) : null;
}

const UNDER_WAY: readonly SendingState[] = ['sending', 'paused', 'held'];

/** Once, and for good. The caller holds the sending. What releases the next wave is asked as before: its plan, a person, the guard, a pause. */
export async function setWinner(tx: Db, sending: SendingRow, { winner, by }: Winner, more: Partial<typeof emailSendings.$inferInsert> = {}): Promise<SendingRow | null> {
  const won = { winner, winnerBy: by, winnerAt: new Date() };
  const under = UNDER_WAY.includes(sending.state);
  return moveSending(tx, sending.id, [sending.state], { ...won, ...(under ? { ...more, nextWaveAt: await nextWaveAt(tx, { ...sending, ...won }) } : {}) }, isNull(emailSendings.winner));
}

/**
 * EM-618: clicks and openings counted in total, by version, each null where nobody counts it. They are of no message, so of no wave: once anybody outside the test has received the version that won, those of the
 * test cannot be told from theirs, and the answer is null.
 */
async function countedInTotal(db: Db, database: EmailDatabaseRow, { id, emailDatabaseId, releasedPlace, testSize }: SendingRow): Promise<Record<Variant, { clicks: number | null; opens: number | null }> | null> {
  if (releasedPlace > testSize) return null;
  const [rows, tracked] = await Promise.all([sumCounters(db, sql`c.email_database_id = ${emailDatabaseId} and c.sending_id = ${id} and c.dimension = 'total'`, { variant: sql`c.variant` }), trackedIn(db, database, [id])]);
  const of = (variant: Variant) => {
    const { clicks = 0, opens = 0 } = rows.find((row) => row.variant === variant) ?? {};
    const counts = rows.map((row) => trackedOf(row, tracked.values()));
    return { clicks: counts.some((one) => one.clicks) ? clicks : null, opens: counts.some((one) => one.opens) ? opens : null };
  };
  return { a: of('a'), b: of('b') };
}

/** On the page of a sending: null without a test, and until people are drawn. */
export async function testOf(db: Db, database: EmailDatabaseRow, sending: SendingRow, next: NextWave | null, goal: GoalFigures | null) {
  const { version, audienceSize, testSize: size, winner, winnerBy, winnerAt } = sending;
  if (!version?.test || audienceSize === null) return null;
  const waiting = next?.waits ?? false;
  // EM-627: its goal is read no more, so its rule never decides.
  const never = waiting && ruleOf(sending)?.by === 'goal' && version.goal?.source === 'analytics' && (sending.goalFigures !== null || !stillLinked(sending, database));
  const decides = waiting && !never && ruleOf(sending) ? ((await decidesAt(db, sending, next!))?.at ?? null) : null;
  const unread = decides !== null && decides <= new Date() && ruleOf(sending)!.by === 'goal' && !goalReadSince(sending, decides);
  return {
    size, waiting, winner, winnerBy, winnerAt,
    decidesAt: decides,
    note: winnerBy === 'unclear' ? 'Not enough people to tell the versions apart, so version A leaves.' : never ? 'The rule reads a goal of an analytics database that is not linked any more, so it cannot decide. A person must choose.' : unread ? 'The time of the rule has come, and it waits for the figures of the goal, which the event store has. A person may choose meanwhile.' : null,
    counted: await countedInTotal(db, database, sending),
    ...(await testFigures(db, sending, goal)),
  };
}

/** What a follow-up sends: the winner, as its content, and A where there was none. A language that only the other version has keeps it, as in the test (EM-617). */
export function withoutTest(draft: SendingDraft, winner: Variant | null): SendingDraft {
  const { content, test } = draft;
  if (test === null) return draft;
  const { b, senderNameB } = variantsOf(content, test)!;
  const [won, other] = winner === 'b' ? [b, content] : [content, b];
  return {
    ...draft, test: null, content: { ...other, ...Object.fromEntries(completeLanguages(won).map((language) => [language, won[language]!])) },
    ...(winner === 'b' && senderNameB ? { senderName: senderNameB } : {}),
  };
}
