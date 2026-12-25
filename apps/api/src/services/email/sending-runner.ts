import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm';
import { audienceGrew, type HeldDetails, type HeldReason } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { emailDatabases, emailSendings, emailWaves, type EmailDatabaseRow } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { recordEmailActivity } from './activity.js';
import { drawAudience, SendingChanged } from './audience.js';
import { lockEmailDatabase } from './databases.js';
import { releasedMore } from './delivery.js';
import { releasedSql } from './hold.js';
import { preflightSending } from './preflight.js';
import { backToDraft, findSending, hasLeft, holdSending, moveSending, openSendingsSql, problemsOf, versionOf, type SendingRow } from './sending-states.js';
import { keepChanges } from './sendings.js';
import { stageMessages } from './staging.js';
import { cancelation, changeMessages } from './states.js';
import { assertReleasable, queueWave, releaseWave } from './waves.js';

/**
 * What moves an issue or a campaign without anybody there (EM-221): it starts what is due, draws and stages who it is
 * for, releases its waves, ends it, and cancels what a stop left. PostgreSQL is all it knows: each step reads the
 * sending, does one thing on the condition that it is still so, and may be done again. Killed at any line, the next one goes on.
 */

const AT_ONCE = 4;
/** EM-217. */
const HELD_DAYS = 7;
const BATCH = 500;
const weekBefore = (now: Date): Date => new Date(now.getTime() - HELD_DAYS * 86_400_000);

type Found = { sending: SendingRow; database: EmailDatabaseRow };

/** Why a sending does not begin. */
class Unfit extends Error {
  constructor(readonly reason: HeldReason, readonly details: HeldDetails) {
    super(reason);
  }
}
const NOBODY = { checks: [{ check: 'audience', message: 'Nobody would receive this now.' }] };

/** The sendings with something to do, those that began first before the others. `hold` is INLET_EMAIL_HOLD (`hold.ts`). Exported for the plan check of `email-schema.test.ts`. */
export const dueSendingsSql = (now: Date, hold = '') => {
  const at = sql`${now.toISOString()}::timestamptz`;
  return sql`
    select s.id from (select * from email_sendings where ${openSendingsSql}) s join email_databases d on d.id = s.email_database_id
    where ${releasedSql(hold)} and (s.state in ('sending', 'stopped')
      or (s.state = 'scheduled' and s.scheduled_at <= ${at})
      or (s.state = 'paused' and s.paused_by = 'person' and s.paused_until <= ${at})
      or (s.state = 'held' and s.held_at <= ${weekBefore(now).toISOString()}::timestamptz)
      or (s.state in ('paused', 'held') and exists (select 1 from email_waves w where w.sending_id = s.id and w.released_at is null)))
    order by coalesce(s.started_at, s.scheduled_at), s.id`;
};

export class SendingRunner {
  private readonly lanes = new Map<string, Promise<void>>();
  private looking: Promise<void> | null = null;
  private again = false;
  private stopping = false;
  /** Steps done since the start: how `drain` knows that nothing is left to do now. */
  private progress = 0;

  constructor(private readonly ctx: AppContext) {}

  /** Begins the work of each sending that has some, a few at a time, and does not wait for the last ones: staging a large one takes seconds. */
  async tick(): Promise<void> {
    for (const id of await this.due()) {
      while (this.lanes.size >= AT_ONCE) await Promise.race(this.lanes.values());
      if (this.stopping) return;
      if (this.lanes.has(id)) continue;
      const run = this.advance(id)
        .catch((error: unknown) => this.ctx.log.error({ err: error, sendingId: id }, 'a sending could not go on, it is tried again'))
        .finally(() => this.lanes.delete(id));
      this.lanes.set(id, run);
    }
  }

  /** Something was asked of a sending. Called after the commit. */
  nudge(): void {
    if (this.stopping) return;
    if (this.looking) {
      this.again = true;
      return;
    }
    this.looking = this.tick()
      .catch((error: unknown) => this.ctx.log.error({ err: error }, 'the sendings could not be read'))
      .finally(() => {
        this.looking = null;
        if (this.again) {
          this.again = false;
          this.nudge();
        }
      });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.looking;
    await this.atRest();
  }

  private async atRest(): Promise<void> {
    while (this.lanes.size > 0) await Promise.all(this.lanes.values());
  }

  /** Until nothing is left to do now. */
  async drain(): Promise<void> {
    for (;;) {
      const before = this.progress;
      await this.tick();
      await this.atRest();
      if (this.progress === before) return;
    }
  }

  private async due(): Promise<string[]> {
    const { rows } = await this.ctx.db.execute<{ id: string }>(dueSendingsSql(new Date(), this.ctx.env.INLET_EMAIL_HOLD));
    return rows.map(({ id }) => id);
  }

  private async advance(id: string): Promise<void> {
    while (!this.stopping && (await this.step(id))) this.progress += 1;
  }

  /** One thing, by what the sending is now. True when there may be another to do at once. */
  private async step(id: string): Promise<boolean> {
    const { ctx } = this;
    const [found] = await ctx.db.select({ sending: emailSendings, database: emailDatabases }).from(emailSendings).innerJoin(emailDatabases, eq(emailDatabases.id, emailSendings.emailDatabaseId)).where(eq(emailSendings.id, id));
    if (!found) return false;
    const { sending } = found;
    const now = new Date();
    try {
      if (sending.state === 'scheduled') return sending.scheduledAt !== null && sending.scheduledAt <= now && (await this.start(found));
      if (sending.state === 'stopped') return await this.cancelRest(sending);
      if (sending.state === 'paused' && sending.pausedBy === 'person' && sending.pausedUntil !== null && sending.pausedUntil <= now) return await this.resume(sending, now);
      if (sending.state === 'held' && sending.heldAt !== null && sending.heldAt <= weekBefore(now) && (await this.giveBack(sending))) return true;
      if (sending.state !== 'sending' && sending.state !== 'paused' && sending.state !== 'held') return false;
      const [wave] = await ctx.db.select().from(emailWaves).where(and(eq(emailWaves.sendingId, id), isNull(emailWaves.releasedAt))).orderBy(asc(emailWaves.number)).limit(1);
      if (wave) return await queueWave(ctx, sending, wave, () => releasedMore(ctx), () => this.stopping);
      if (sending.state !== 'sending') return false;
      if (sending.audienceSize === null) return await this.draw(found);
      if (sending.stagedAt === null) return await this.stage(sending);
      if (sending.releasedPlace < sending.audienceSize) return await this.release(sending);
      return await this.end(sending);
    } catch (error) {
      // Deleted meanwhile, with everything that was to be done.
      if (error instanceof ApiError && (error.code === 'email_database_not_found' || error.code === 'not_found')) return false;
      throw error;
    }
  }

  // --- Beginning ----------------------------------------------------------------

  private async hold(sending: SendingRow, { reason, details }: Unfit): Promise<true> {
    await this.ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, sending.emailDatabaseId);
      await holdSending(tx, sending, reason, details, asRead(sending));
    });
    return true;
  }

  /**
   * EM-221, EM-151, EM-440: its time has come. What it is and who it would reach are looked at outside any transaction, and then it
   * starts on the condition that nobody moved, updated or unscheduled it meanwhile. If somebody did, it is looked at again.
   */
  private async start({ sending, database }: Found): Promise<true> {
    const { ctx } = this;
    const unfit = await this.unfit(sending, database);
    if (unfit) return this.hold(sending, unfit);
    await ctx.db.transaction(async (tx) => {
      // As an act does, since the copy of what was typed takes a key (`freeKey`).
      await lockEmailDatabase(tx, database.id, 'no key update');
      const held = await findSending(tx, database.id, sending.id, true);
      const started = await moveSending(tx, sending.id, ['scheduled'], { state: 'sending', startedAt: new Date(), ...(await keepChanges(tx, held)) }, asRead(sending));
      // Rolled back with the copy.
      if (!started) throw new SendingChanged();
      await recordEmailActivity(tx, { databaseId: database.id, kind: 'sending_sent', principal: null, subjectId: sending.id, details: { recipients: sending.confirmedCount, scheduled: true } });
    }).catch(ifChanged);
    return true;
  }

  private async unfit(sending: SendingRow, database: EmailDatabaseRow): Promise<Unfit | null> {
    const version = versionOf(sending);
    const { sendable, checks, audience } = await preflightSending(this.ctx, database, sending, version);
    if (!sendable || audience === null) return new Unfit('preflight_failed', { checks: checks.flatMap(({ check, findings }) => findings.filter(({ status }) => status === 'failure').map(({ message }) => ({ check, message }))).slice(0, 20) });
    if (audienceGrew(sending.confirmedCount ?? 0, audience.recipients)) return new Unfit('audience_grew', { confirmed: sending.confirmedCount ?? 0, recipients: audience.recipients });
    return unfollowed(version, audience.recipients);
  }

  /**
   * EM-604: who it is for, once. The number that was confirmed is compared with those drawn, whoever pressed Send and however long ago: a server that was down
   * for a day draws a day later.
   */
  private async draw({ sending, database }: Found): Promise<true> {
    try {
      await this.ctx.db.transaction(async (tx) => {
        await drawAudience(this.ctx, tx, sending, new Date());
        const drawn = await findSending(tx, database.id, sending.id);
        if (drawn.state !== 'sending') throw new SendingChanged();
        const recipients = (drawn.audienceSize ?? 0) - drawn.heldOut;
        if (recipients === 0) throw new Unfit('preflight_failed', NOBODY);
        if (audienceGrew(drawn.confirmedCount ?? 0, recipients)) throw new Unfit('audience_grew', { confirmed: drawn.confirmedCount ?? 0, recipients });
        const unfit = unfollowed(versionOf(drawn), recipients);
        if (unfit) throw unfit;
      });
      return true;
    } catch (error) {
      if (error instanceof SendingChanged) return true;
      if (error instanceof Unfit) return this.hold(sending, error);
      if (error instanceof ApiError && error.code !== 'email_database_not_found') return this.hold(sending, new Unfit('preflight_failed', { checks: problemsOf(error, 'audience') }));
      throw error;
    }
  }

  private async stage(sending: SendingRow): Promise<boolean> {
    try {
      return await stageMessages(this.ctx, sending.id, () => this.stopping);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'validation_failed') return this.hold(sending, new Unfit('preflight_failed', { checks: problemsOf(error, 'sender') }));
      throw error;
    }
  }

  // --- Under way ------------------------------------------------------------------

  /** EM-611: here everybody at once. The plan of a sending says otherwise once Task 6 reads it. */
  private async release(sending: SendingRow): Promise<true> {
    await this.ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, sending.emailDatabaseId);
      await releaseWave(tx, sending, sending.audienceSize!, null);
    });
    return true;
  }

  /** EM-604: the end that a person gave to their pause. */
  private async resume(sending: SendingRow, now: Date): Promise<true> {
    await this.ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, sending.emailDatabaseId);
      const resumed = await moveSending(tx, sending.id, ['paused'], { state: 'sending' }, and(eq(emailSendings.pausedBy, 'person'), lte(emailSendings.pausedUntil, now)));
      if (resumed) await recordEmailActivity(tx, { databaseId: sending.emailDatabaseId, kind: 'sending_resumed', principal: null, subjectId: sending.id });
    });
    releasedMore(this.ctx);
    return true;
  }

  // --- Ending ---------------------------------------------------------------------

  /**
   * EM-217, EM-616: when nothing is left to release or to attempt. A batch in doubt that will go again under its key is an attempt left
   * (EM-224), so the sending waits for it, a day at most.
   */
  private async end(sending: SendingRow): Promise<boolean> {
    const { id, emailDatabaseId } = sending;
    const open = sql`exists (select 1 from email_messages where email_database_id = ${emailDatabaseId} and sending_id = ${id} and state = 'pending')
      or exists (select 1 from email_messages where sending_id = ${id} and state in ('queued', 'sending') and sending_kind in ('issue', 'campaign'))
      or exists (select 1 from email_send_batches b join email_messages m on m.id = any(b.message_ids) and m.batch_id = b.id
        where b.email_database_id = ${emailDatabaseId} and b.resolve_at is not null and b.idempotency_key is not null and m.sending_id = ${id} and m.state = 'unknown')`;
    if ((await this.ctx.db.execute<{ open: boolean }>(sql`select ${open} as open`)).rows[0]!.open) return false;
    return this.ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, emailDatabaseId);
      const now = await findSending(tx, emailDatabaseId, id, true);
      if (now.state !== 'sending' || now.releasedPlace < (now.audienceSize ?? Number.POSITIVE_INFINITY)) return true;
      // Held, so that no batch in doubt goes again while this looks.
      const [facts] = (await tx.execute<{ open: boolean; accepted: number; unknown: number; failed: number; skipped: number }>(sql`
        select (${open}) as open, count(*) filter (where accepted_at is not null)::int as accepted, count(*) filter (where state = 'unknown')::int as unknown,
          count(*) filter (where state = 'failed')::int as failed, count(*) filter (where state = 'skipped')::int as skipped from email_messages where sending_id = ${id}`)).rows;
      const { open: goesOn, ...figures } = facts!;
      if (goesOn) return false;
      const state = figures.accepted > 0 ? 'sent' : figures.unknown > 0 ? 'stopped' : 'failed';
      await moveSending(tx, id, ['sending'], { state, finishedAt: new Date() });
      await recordEmailActivity(tx, { databaseId: emailDatabaseId, kind: state === 'failed' ? 'sending_failed' : 'sending_finished', principal: null, subjectId: id, details: { state, ...figures } });
      return true;
    });
  }

  /** EM-229: for good. What was on its way as the stop came may yet come back to the queue, so it is over only when nothing is left there. */
  private async cancelRest(sending: SendingRow): Promise<boolean> {
    const { id, emailDatabaseId } = sending;
    return this.ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, emailDatabaseId);
      const { rows } = await tx.execute<{ id: string; attempted: boolean }>(sql`
        (select id, false as attempted from email_messages where email_database_id = ${emailDatabaseId} and sending_id = ${id} and state = 'pending' limit ${BATCH})
        union all (select id, state = 'sending' and batch_id is not null from email_messages where sending_id = ${id} and state in ('queued', 'sending') and sending_kind in ('issue', 'campaign') order by 2 limit ${BATCH})`);
      if (rows.length === 0) {
        await moveSending(tx, id, ['stopped'], { finishedAt: new Date() });
        return false;
      }
      const left = rows.filter(({ attempted }) => !attempted);
      await changeMessages(tx, left.map((message) => message.id), (message) => cancelation(message, 'sending_stopped'));
      return left.length > 0;
    });
  }

  /** EM-217: held for a week, and nothing of it has left. */
  private async giveBack(sending: SendingRow): Promise<boolean> {
    if (await hasLeft(this.ctx.db, sending.id)) return false;
    return this.ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, sending.emailDatabaseId, 'no key update');
      const held = await findSending(tx, sending.emailDatabaseId, sending.id, true);
      if (held.state !== 'held' || held.heldAt?.getTime() !== sending.heldAt?.getTime() || (await hasLeft(tx, held.id))) return false;
      await backToDraft(tx, held);
      await recordEmailActivity(tx, { databaseId: held.emailDatabaseId, kind: 'sending_unscheduled', principal: null, subjectId: held.id, details: { heldDays: HELD_DAYS } });
      return true;
    });
  }
}

/** Its time, its version and who was confirmed are still those that were looked at. */
const asRead = ({ scheduledAt, contentVersionId, versionRevision, confirmedCount }: SendingRow) => sql`${emailSendings.scheduledAt} is not distinct from ${scheduledAt?.toISOString() ?? null}::timestamptz
  and ${emailSendings.contentVersionId} is not distinct from ${contentVersionId}::text and ${emailSendings.versionRevision} is not distinct from ${versionRevision}::int and ${emailSendings.confirmedCount} is not distinct from ${confirmedCount}::int`;

const ifChanged = (error: unknown): void => {
  if (!(error instanceof SendingChanged)) throw error;
};

/** What `assertReleasable` refuses, for a sending that grew into it, or was scheduled before. */
function unfollowed(version: Parameters<typeof assertReleasable>[0], recipients: number): Unfit | null {
  try {
    assertReleasable(version, recipients);
    return null;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return new Unfit('preflight_failed', { checks: problemsOf(error, 'audience') });
  }
}

// --- One for each application ---------------------------------------------------

const runners = new WeakMap<AppContext, SendingRunner>();

/** Starts the runner of this process. `tick` is a pass of the worker, and `stop` its orderly end. */
export function startSendings(ctx: AppContext): SendingRunner {
  const runner = new SendingRunner(ctx);
  runners.set(ctx, runner);
  return runner;
}

/** After the commit of an act: it does not wait for the next second. */
export const nudgeSendings = (ctx: AppContext): void => runners.get(ctx)?.nudge();

/** Everything that is to be done now. For tests and scripts. */
export const drainSendings = (ctx: AppContext): Promise<void> => new SendingRunner(ctx).drain();
