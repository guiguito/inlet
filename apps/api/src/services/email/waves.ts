import { and, eq, isNull, sql } from 'drizzle-orm';
import { planOf, releaseOfWave, waveSize, type SendingDraft } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailMessages, emailSendings, emailWaves, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { recordEmailActivity } from './activity.js';
import { stillThere, waveEnd } from './audience.js';
import { lockEmailDatabase } from './databases.js';
import { goalsSinceStart, windowEnd } from './goals.js';
import { moveSending, type SendingRow } from './sending-states.js';
import { changeMessages } from './states.js';
import { warmupWave } from './warmup-gate.js';

/**
 * Waves (EM-610 to EM-616): a part of who was drawn, released together. The row of a wave is the release: it is written
 * with `released_place`, on the condition that nobody released from there first. Its messages follow in batches, and a
 * crash goes on from the row without `released_at`.
 */

export type WaveRow = typeof emailWaves.$inferSelect;

const refused = (path: string, message: string) => apiError('validation_failed', message, [{ path, code: 'analytics_not_linked', message }]);

/** EM-615. A click is of the messages tracked one by one. */
export const WAVE_FIGURES = ['accepted', 'delivered', 'bouncedHard', 'bouncedSoft', 'complained', 'failed', 'unknown', 'skippedFrequencyCap', 'trackedClicked', 'goalReached'] as const;

/** What is saved and could not be followed is refused by its name, and never left out: a goal on an event of an analytics database that is not linked (EM-627). */
export function assertReleasable(draft: SendingDraft, { analyticsDatabaseId }: Pick<EmailDatabaseRow, 'analyticsDatabaseId'>): void {
  if (draft.goal?.source === 'analytics' && analyticsDatabaseId === null) throw refused('goal', 'The goal is an event of the linked analytics database, and none is linked. Link one in the settings, choose an event that your backend reports, or take the goal out.');
}

// --- What comes next (EM-611 to EM-614) -------------------------------------------

export type NextWave = {
  number: number;
  /** Who receives something, of `left` who are drawn and not released. */
  people: number;
  left: number;
  release: 'by_hand' | 'by_itself';
  everyMinutes: number;
  /** EM-618: the test is out, and it leaves once there is a winner. */
  waits: boolean;
};

/** EM-618: the last place a wave may reach. None is shared by the test and the others, so that the figures of its waves are those of the test. */
const lastPlace = ({ releasedPlace, testSize, audienceSize }: SendingRow): number => (releasedPlace < testSize ? testSize : (audienceSize ?? 0));

/** Of a sending `s` whose test has no winner: whether somebody is to receive it. Not those of another language than the test's, who have their version, nor those held out. */
export const othersWaitSql = () => sql`(s.test_size > 0 and s.winner is null and exists (select 1 from email_audience a where a.sending_id = s.id and a.place > s.test_size and a.variant is null and not a.held_out and ${stillThere(sql`a.contact_id`)}))`;

/** Everybody drawn who receives something: what a percentage is of. */
export const receiving = ({ audienceSize, heldOut }: Pick<SendingRow, 'audienceSize' | 'heldOut'>): number => (audienceSize ?? 0) - heldOut;

/**
 * The wave that the plan of the version, as it now is, makes of who is left. Null when everybody was released, or nobody is drawn. Wave n takes
 * step n, whatever sizes people chose for those before, and everyone left after the last step. A plan that follows a warm-up nobody runs any
 * more is of everybody at once, with the first tenth. Of a test, it goes no further than its last place, and what comes after it `waits` for the winner. `releasing`: in the transaction that releases it.
 */
export async function nextWave(db: Db, sending: SendingRow, releasing = false): Promise<NextWave | null> {
  const { id, audienceSize, releasedPlace, testSize, winner, version } = sending;
  if (audienceSize === null || version === null || releasedPlace >= audienceSize) return null;
  const { rows: [facts] } = await db.execute<{ left: number; number: number; waits: boolean }>(sql`
    select (select count(*)::int from email_audience where sending_id = ${id} and place > ${releasedPlace} and place <= ${lastPlace(sending)} and not held_out and ${stillThere(sql`contact_id`)}) as left,
      (select coalesce(max(number), 0) + 1 from email_waves where sending_id = ${id})::int as number,
      ${releasedPlace < testSize || winner !== null ? sql`false` : sql`(select ${othersWaitSql()} from email_sendings s where s.id = ${id})`} as waits`);
  const { left, number, waits } = facts!;
  const everybody = receiving(sending);
  let plan = planOf(version, everybody);
  const volume = 'warmup' in plan ? await warmupWave(db, sending, releasing) : null;
  if ('warmup' in plan && volume === null) plan = planOf({ plan: { steps: [{ rest: true }], release: plan.release, everyMinutes: plan.everyMinutes }, skipFirstTenth: version.skipFirstTenth }, everybody);
  const step = 'warmup' in plan ? { people: volume! } : plan.steps[Math.min(number, plan.steps.length) - 1]!;
  // Nobody is left to receive it, those who were having been deleted: nothing is to be decided, and it ends.
  return { number, left, people: waveSize(step, everybody, left), release: left === 0 ? 'by_itself' : releaseOfWave(plan, number), everyMinutes: plan.everyMinutes, waits };
}

/**
 * When the last message of these waves left, from their hand-over on: one that slept through quiet hours leaves after the wave was handed over (EM-612). Null while one of them is not
 * handed over. By the attempt, since an acceptance may be told late, by the news of a delivery.
 */
export async function lastLeft(db: Db, sendingId: string, from: number, to: number): Promise<Date | null> {
  const { rows } = await db.execute<{ at: number | null }>(sql`
    select extract(epoch from case when bool_and(handed_over_at is not null) then greatest(max(handed_over_at),
      (select max(last_attempt_at) from email_messages where sending_id = ${sendingId} and wave between ${from} and ${to} and accepted_at is not null)) end)::float8 * 1000 as at
    from email_waves where sending_id = ${sendingId} and number between ${from} and ${to}`);
  return rows[0]!.at === null ? null : new Date(rows[0]!.at);
}

/** When the time of the plan has passed since the last wave left (EM-612). Null when it is not handed over yet, or none was released. */
export async function intervalEnd(db: Db, { id }: Pick<SendingRow, 'id'>, { number, everyMinutes }: NextWave): Promise<Date | null> {
  const left = await lastLeft(db, id, number - 1, number - 1);
  return left && new Date(left.getTime() + everyMinutes * 60_000);
}

/** When the next wave may leave by itself. Null: a person releases it, the last one is not handed over yet, or it waits for the winner of the test. */
export async function nextWaveAt(db: Db, sending: SendingRow, known?: NextWave | null): Promise<Date | null> {
  const next = known === undefined ? await nextWave(db, sending) : known;
  return next?.release === 'by_itself' && !next.waits ? intervalEnd(db, sending, next) : null;
}

/** EM-612: every message of a wave was attempted, those that wait for quiet hours apart. One that waits for a day of the warm-up or a quota was not. */
export async function handedOver(db: Db, sendingId: string, wave: number): Promise<boolean> {
  const { rows } = await db.execute<{ over: boolean }>(sql`
    select exists (select 1 from email_waves where sending_id = ${sendingId} and number = ${wave} and released_at is not null)
      and not exists (select 1 from email_messages where sending_id = ${sendingId} and wave = ${wave} and state in ('queued', 'sending') and sending_kind in ('issue', 'campaign') and wait_reason is distinct from 'quiet_hours') as over`);
  return rows[0]!.over;
}

// --- Releasing ---------------------------------------------------------------------

/**
 * Releases the next wave, of `people` who receive something, or of all who are left when fewer are. `by` null: by itself. Null when somebody
 * released from this place first, or it is not `sending` any more. The caller has staged everybody, holds the database, and has asked `nextWave` whether it waits.
 */
export async function releaseWave(tx: Db, sending: SendingRow, people: number, by: Principal | null): Promise<WaveRow | null> {
  const { id, releasedPlace, audienceSize } = sending;
  if (audienceSize === null || releasedPlace >= audienceSize) return null;
  const toPlace = await waveEnd(tx, id, { after: releasedPlace, upTo: lastPlace(sending), people });
  // Of the clock of this process, as every time a person or a plan reads.
  const createdAt = new Date();
  if (!(await moveSending(tx, id, ['sending'], { releasedPlace: toPlace, nextWaveAt: null, ...(sending.version?.goal ? { goalUntil: windowEnd(sending.version.goal, createdAt) } : {}) }, eq(emailSendings.releasedPlace, releasedPlace)))) return null;
  const actor = by === null ? { userId: null, credentialId: null } : actorOf(by);
  const { rows: [facts] } = await tx.execute<{ people: number; number: number }>(sql`
    select (select count(*)::int from email_audience where sending_id = ${id} and place > ${releasedPlace} and place <= ${toPlace} and not held_out and ${stillThere(sql`contact_id`)}) as people,
      (select coalesce(max(number), 0) + 1 from email_waves where sending_id = ${id})::int as number`);
  const [wave] = await tx.insert(emailWaves).values({ sendingId: id, number: facts!.number, fromPlace: releasedPlace + 1, toPlace, people: facts!.people, releasedByUserId: actor.userId, releasedByCredentialId: actor.credentialId, createdAt }).returning();
  await recordEmailActivity(tx, { databaseId: sending.emailDatabaseId, kind: 'wave_released', principal: by, subjectId: id, details: { wave: wave!.number, people: wave!.people } });
  return wave!;
}

const BATCH = 500;

/**
 * The messages of a released wave from `pending` to `queued`, by their places, and the start of everybody in them, those held out included
 * (EM-626). Whoever waited for the winner of a test gets it here (EM-618). Begun again it finds them done. `queued` is called after each batch, and `stopping` before it. False when it was stopped before its end.
 */
export async function queueWave(ctx: AppContext, sending: SendingRow, wave: WaveRow, queued: () => void, stopping: () => Promise<boolean>): Promise<boolean> {
  for (let from = wave.fromPlace; from <= wave.toPlace; from += BATCH) {
    if (await stopping()) return false;
    const to = Math.min(wave.toPlace, from + BATCH - 1);
    const goesOn = await ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, sending.emailDatabaseId);
      // Shared: a stop waits for this batch, and then cancels it.
      const [now] = await tx.select({ state: emailSendings.state, winner: emailSendings.winner }).from(emailSendings).where(eq(emailSendings.id, sending.id)).for('share');
      if (!now || !(['sending', 'paused', 'held'] as string[]).includes(now.state)) return false;
      const waiting = await tx.select({ id: emailMessages.id }).from(emailMessages).where(and(eq(emailMessages.emailDatabaseId, sending.emailDatabaseId), eq(emailMessages.sendingId, sending.id), eq(emailMessages.state, 'pending'), isNull(emailMessages.wave), sql`${emailMessages.place} between ${from} and ${to}`));
      await changeMessages(tx, waiting.map(({ id }) => id), ({ state, variant }) => (state === 'pending' ? { state: 'queued', wave: wave.number, variant: variant ?? now.winner } : null));
      // After the messages, as the deletion of a contact takes them.
      // EM-627: decided now, for both groups, whatever they do afterwards.
      const known = sending.version?.goal?.source === 'analytics' ? sql`, known_by_user_id = exists (select 1 from email_contacts c where c.id = contact_id and c.user_id is not null)` : sql``;
      const started = await tx.execute<{ id: string }>(sql`update email_audience set started_at = ${wave.createdAt.toISOString()}::timestamptz, variant = case when held_out then null else coalesce(variant, ${now.winner}::text) end ${known} where sending_id = ${sending.id} and place between ${from} and ${to} and started_at is null returning contact_id as id`);
      await goalsSinceStart(tx, sending, started.rows.map(({ id }) => id), wave.createdAt);
      if (to === wave.toPlace) await tx.update(emailWaves).set({ releasedAt: new Date() }).where(and(eq(emailWaves.sendingId, sending.id), eq(emailWaves.number, wave.number)));
      return true;
    });
    if (!goesOn) return true;
    queued();
  }
  return true;
}
