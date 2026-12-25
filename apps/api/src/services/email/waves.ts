import { and, eq, isNull, sql } from 'drizzle-orm';
import { planOf, releaseOfWave, waveSize, type SendingDraft } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailMessages, emailSendings, emailWaves } from '../../db/schema.js';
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

const refused = (path: string, message: string) => apiError('validation_failed', message, [{ path, code: 'not_available_yet', message }]);

/** What is saved and cannot be followed yet is refused by its name, and never left out: Task 7 takes the test away from here, Task 10 the goal on a product event. */
export function assertReleasable(draft: SendingDraft): void {
  if (draft.test !== null) throw refused('test', 'Tests of two versions cannot be sent yet. Take the test out.');
  if (draft.goal?.source === 'analytics') throw refused('goal', 'Goals on events of an analytics database are not measured yet. Choose an event that your backend reports, or take the goal out.');
}

// --- What comes next (EM-611 to EM-614) -------------------------------------------

export type NextWave = {
  number: number;
  /** Who receives something, of `left` who are drawn and not released. */
  people: number;
  left: number;
  release: 'by_hand' | 'by_itself';
  everyMinutes: number;
};

/** Everybody drawn who receives something: what a percentage is of. */
export const receiving = ({ audienceSize, heldOut }: Pick<SendingRow, 'audienceSize' | 'heldOut'>): number => (audienceSize ?? 0) - heldOut;

/**
 * The wave that the plan of the version, as it now is, makes of who is left. Null when everybody was released, or nobody is drawn. Wave n takes
 * step n, whatever sizes people chose for those before, and everyone left after the last step. A plan that follows a warm-up nobody runs any
 * more is of everybody at once, with the first tenth. `releasing`: in the transaction that releases it.
 */
export async function nextWave(db: Db, sending: SendingRow, releasing = false): Promise<NextWave | null> {
  const { id, audienceSize, releasedPlace, version } = sending;
  if (audienceSize === null || version === null || releasedPlace >= audienceSize) return null;
  const { rows: [facts] } = await db.execute<{ left: number; number: number }>(sql`
    select (select count(*)::int from email_audience where sending_id = ${id} and place > ${releasedPlace} and not held_out and ${stillThere(sql`contact_id`)}) as left,
      (select coalesce(max(number), 0) + 1 from email_waves where sending_id = ${id})::int as number`);
  const { left, number } = facts!;
  const everybody = receiving(sending);
  let plan = planOf(version, everybody);
  const volume = 'warmup' in plan ? await warmupWave(db, sending, releasing) : null;
  if ('warmup' in plan && volume === null) plan = planOf({ plan: { steps: [{ rest: true }], release: plan.release, everyMinutes: plan.everyMinutes }, skipFirstTenth: version.skipFirstTenth }, everybody);
  const step = 'warmup' in plan ? { people: volume! } : plan.steps[Math.min(number, plan.steps.length) - 1]!;
  // Nobody is left to receive it, those who were having been deleted: nothing is to be decided, and it ends.
  return { number, left, people: waveSize(step, everybody, left), release: left === 0 ? 'by_itself' : releaseOfWave(plan, number), everyMinutes: plan.everyMinutes };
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

/** When the next wave may leave by itself. Null: a person releases it, or the last one is not handed over yet. */
export async function nextWaveAt(db: Db, sending: SendingRow): Promise<Date | null> {
  const next = await nextWave(db, sending);
  return next?.release === 'by_itself' ? intervalEnd(db, sending, next) : null;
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
 * released from this place first, or it is not `sending` any more. The caller has staged everybody, and holds the database.
 */
export async function releaseWave(tx: Db, sending: SendingRow, people: number, by: Principal | null): Promise<WaveRow | null> {
  const { id, releasedPlace, audienceSize } = sending;
  if (audienceSize === null || releasedPlace >= audienceSize) return null;
  const toPlace = await waveEnd(tx, id, { after: releasedPlace, upTo: audienceSize, people });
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
 * (EM-626). Begun again it finds them done. `queued` is called after each batch, and `stopping` before it. False when it was stopped before its end.
 */
export async function queueWave(ctx: AppContext, sending: SendingRow, wave: WaveRow, queued: () => void, stopping: () => Promise<boolean>): Promise<boolean> {
  for (let from = wave.fromPlace; from <= wave.toPlace; from += BATCH) {
    if (await stopping()) return false;
    const to = Math.min(wave.toPlace, from + BATCH - 1);
    const goesOn = await ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, sending.emailDatabaseId);
      // Shared: a stop waits for this batch, and then cancels it.
      const [now] = await tx.select({ state: emailSendings.state }).from(emailSendings).where(eq(emailSendings.id, sending.id)).for('share');
      if (!now || !(['sending', 'paused', 'held'] as string[]).includes(now.state)) return false;
      const waiting = await tx.select({ id: emailMessages.id }).from(emailMessages).where(and(eq(emailMessages.emailDatabaseId, sending.emailDatabaseId), eq(emailMessages.sendingId, sending.id), eq(emailMessages.state, 'pending'), isNull(emailMessages.wave), sql`${emailMessages.place} between ${from} and ${to}`));
      await changeMessages(tx, waiting.map(({ id }) => id), ({ state }) => (state === 'pending' ? { state: 'queued', wave: wave.number } : null));
      // After the messages, as the deletion of a contact takes them.
      const started = await tx.execute<{ id: string }>(sql`update email_audience set started_at = ${wave.createdAt.toISOString()}::timestamptz where sending_id = ${sending.id} and place between ${from} and ${to} and started_at is null returning contact_id as id`);
      await goalsSinceStart(tx, sending, started.rows.map(({ id }) => id), wave.createdAt);
      if (to === wave.toPlace) await tx.update(emailWaves).set({ releasedAt: new Date() }).where(and(eq(emailWaves.sendingId, sending.id), eq(emailWaves.number, wave.number)));
      return true;
    });
    if (!goesOn) return true;
    queued();
  }
  return true;
}
