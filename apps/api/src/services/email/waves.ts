import { and, eq, isNull, sql } from 'drizzle-orm';
import { planOf, planSteps, type SendingDraft } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailMessages, emailSendings, emailWaves } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { recordEmailActivity } from './activity.js';
import { waveEnd } from './audience.js';
import { lockEmailDatabase } from './databases.js';
import { moveSending, type SendingRow } from './sending-states.js';
import { changeMessages } from './states.js';

/**
 * Waves (EM-610 to EM-616): a part of who was drawn, released together. The row of a wave is the release: it is written
 * with `released_place`, on the condition that nobody released from there first. Its messages follow in batches, and a
 * crash goes on from the row without `released_at`.
 */

export type WaveRow = typeof emailWaves.$inferSelect;

const refused = (path: string, message: string) => apiError('validation_failed', message, [{ path, code: 'not_available_yet', message }]);

/**
 * What is saved and cannot be followed yet is refused by its name, and never left out: a test and a goal, then a plan
 * of several waves, the first tenth of EM-262 included. Task 6 takes the plan away from here, Task 7 the test, Task 9 the goal.
 */
export function assertReleasable(draft: SendingDraft, people?: number): void {
  if (draft.test !== null) throw refused('test', 'Tests of two versions cannot be sent yet. Take the test out.');
  if (draft.goal !== null) throw refused('goal', 'Goals are not measured yet. Take the goal out.');
  if (people === undefined) return;
  const plan = planOf(draft, people);
  if ('warmup' in plan || planSteps(plan, people).length > 1) {
    throw refused('plan', draft.plan === null ? `More than 2,000 people begin with a first tenth, and waves cannot be released yet. Send to everybody at once with skipFirstTenth.` : 'Plans of several waves cannot be followed yet. Release to everybody at once.');
  }
}

/**
 * Releases the next wave, of `people` who receive something, or of all who are left when fewer are. `by` null: by itself. Null when somebody
 * released from this place first, or it is not `sending` any more. The caller has staged everybody, and holds the database.
 */
export async function releaseWave(tx: Db, sending: SendingRow, people: number, by: Principal | null): Promise<WaveRow | null> {
  const { id, releasedPlace, audienceSize } = sending;
  if (audienceSize === null || releasedPlace >= audienceSize) return null;
  const toPlace = await waveEnd(tx, id, { after: releasedPlace, upTo: audienceSize, people });
  if (!(await moveSending(tx, id, ['sending'], { releasedPlace: toPlace }, eq(emailSendings.releasedPlace, releasedPlace)))) return null;
  const actor = by === null ? { userId: null, credentialId: null } : actorOf(by);
  const { rows: [facts] } = await tx.execute<{ people: number; number: number }>(sql`
    select (select count(*)::int from email_audience where sending_id = ${id} and place > ${releasedPlace} and place <= ${toPlace} and not held_out) as people,
      (select coalesce(max(number), 0) + 1 from email_waves where sending_id = ${id})::int as number`);
  // Of the clock of this process, as every time a person or a plan reads.
  const [wave] = await tx.insert(emailWaves).values({ sendingId: id, number: facts!.number, fromPlace: releasedPlace + 1, toPlace, people: facts!.people, releasedByUserId: actor.userId, releasedByCredentialId: actor.credentialId, createdAt: new Date() }).returning();
  await recordEmailActivity(tx, { databaseId: sending.emailDatabaseId, kind: 'wave_released', principal: by, subjectId: id, details: { wave: wave!.number, people: wave!.people } });
  return wave!;
}

const BATCH = 500;

/**
 * The messages of a released wave from `pending` to `queued`, by their places, and the start of everybody in them, those held out included
 * (EM-626). Begun again it finds them done. `queued` is called after each batch. False when it was stopped before its end.
 */
export async function queueWave(ctx: AppContext, sending: SendingRow, wave: WaveRow, queued: () => void, stopping: () => boolean): Promise<boolean> {
  for (let from = wave.fromPlace; from <= wave.toPlace; from += BATCH) {
    if (stopping()) return false;
    const to = Math.min(wave.toPlace, from + BATCH - 1);
    const goesOn = await ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, sending.emailDatabaseId);
      // Shared: a stop waits for this batch, and then cancels it.
      const [now] = await tx.select({ state: emailSendings.state }).from(emailSendings).where(eq(emailSendings.id, sending.id)).for('share');
      if (!now || !(['sending', 'paused', 'held'] as string[]).includes(now.state)) return false;
      const waiting = await tx.select({ id: emailMessages.id }).from(emailMessages).where(and(eq(emailMessages.emailDatabaseId, sending.emailDatabaseId), eq(emailMessages.sendingId, sending.id), eq(emailMessages.state, 'pending'), isNull(emailMessages.wave), sql`${emailMessages.place} between ${from} and ${to}`));
      await changeMessages(tx, waiting.map(({ id }) => id), ({ state }) => (state === 'pending' ? { state: 'queued', wave: wave.number } : null));
      // After the messages, as the deletion of a contact takes them.
      await tx.execute(sql`update email_audience set started_at = ${wave.createdAt.toISOString()}::timestamptz where sending_id = ${sending.id} and place between ${from} and ${to} and started_at is null`);
      if (to === wave.toPlace) await tx.update(emailWaves).set({ releasedAt: new Date() }).where(and(eq(emailWaves.sendingId, sending.id), eq(emailWaves.number, wave.number)));
      return true;
    });
    if (!goesOn) return true;
    queued();
  }
  return true;
}
