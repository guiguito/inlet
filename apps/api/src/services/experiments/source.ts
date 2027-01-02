import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { splitChange, type ConfigTemplate, type ExperimentWarning, type FrozenRun } from '@inlet/shared';
import type { Db } from '../../db/index.js';
import { analyticsExperimentRuns, analyticsExperiments, type RunRow } from '../../db/schema.js';
import { listAccessibleAnalyticsDatabaseIds, type Principal } from '../access.js';
import { recordExperimentActivity } from './activity.js';
import { judge } from './judge.js';
import { endRun } from './runs.js';

/**
 * What ties a run to what it reads (Experiments PRD EX-025, EX-041; Remote Config RC-130): its split, which a publication may draw
 * otherwise, and its events, which somebody may delete or block. Each is told in the transaction that does it.
 */

const r = analyticsExperimentRuns;

/** The instant of the transaction, which a version written in it has too. */
export async function transactionTime(tx: Db): Promise<Date> {
  const { rows } = await tx.execute<{ ms: string }>(sql`select floor(extract(epoch from now()) * 1000)::text as ms`);
  return new Date(Number(rows[0]!.ms));
}

/** The runs that still count somebody, with their experiments held, in one order for everybody. */
async function unfinishedRuns(tx: Db, where: ReturnType<typeof eq>): Promise<RunRow[]> {
  const found = await tx.select({ id: r.experimentId }).from(r).where(and(where, isNull(r.finishedAt)));
  if (found.length === 0) return [];
  const ids = [...new Set(found.map(({ id }) => id))];
  await tx.select({ id: analyticsExperiments.id }).from(analyticsExperiments).where(inArray(analyticsExperiments.id, ids)).orderBy(asc(analyticsExperiments.id)).for('update');
  return tx.select().from(r).where(and(where, isNull(r.finishedAt))).orderBy(asc(r.id)).for('update');
}

const conditionOf = ({ definition: { source } }: FrozenRun) => (source.kind === 'split' ? source.condition : '');

/** EX-041: of a run that had ended, and still followed some. */
async function cutOff(tx: Db, run: RunRow, at: Date, actor: Principal, details: Record<string, unknown>, finished = false): Promise<void> {
  const when = new Date(Math.max(at.getTime(), run.endedAt!.getTime()));
  await tx.update(r).set({ cutoffAt: run.cutoffAt ?? when, ...(finished ? { finishedAt: when } : {}) }).where(eq(r.id, run.id));
  await recordExperimentActivity(tx, { experimentId: run.experimentId, runId: run.id }, 'cut_off', details, actor);
}

/**
 * EX-041: after the version is written, in its transaction, under the lock of the draft that a start takes too. `next` null: nothing is
 * published any more, or the config database goes (`deleted`).
 */
export async function sourceChanged(tx: Db, change: { configDatabaseId: string; version: number | null; previous: ConfigTemplate | null; next: ConfigTemplate | null; at: Date; actor: Principal; deleted?: boolean }): Promise<void> {
  const { version, previous, next, at, actor } = change;
  const named = version === null ? {} : { version };
  for (const run of await unfinishedRuns(tx, eq(r.configDatabaseId, change.configDatabaseId))) {
    // After a cutoff, nobody is counted who lives with what comes.
    if (run.cutoffAt) continue;
    const what = splitChange(previous, next, conditionOf(run.frozen));
    if (what === 'none') continue;
    if (what === 'values' || what === 'population') {
      await recordExperimentActivity(tx, { experimentId: run.experimentId, runId: run.id }, 'source_changed', { change: what, ...named }, actor);
    } else if (run.endedAt === null) {
      await endRun(tx, run, { reason: next ? 'split_changed' : change.deleted ? 'config_deleted' : 'config_unpublished', at, cutoff: true, version, actor });
    } else {
      await cutOff(tx, run, at, actor, named);
    }
  }
}

/** RC-130: what publishing `next` over `previous`, the active version, would do. Refuses nothing. Within a transaction, give its `tx`. */
export async function experimentWarnings({ db }: { db: Db }, principal: Principal, configDatabaseId: string, previous: ConfigTemplate | null, next: ConfigTemplate): Promise<ExperimentWarning[]> {
  const runs = await db
    .select({ frozen: r.frozen, endedAt: r.endedAt, analyticsDatabaseId: r.analyticsDatabaseId, experimentId: analyticsExperiments.id, name: analyticsExperiments.name })
    .from(r)
    .innerJoin(analyticsExperiments, eq(analyticsExperiments.id, r.experimentId))
    .where(and(eq(r.configDatabaseId, configDatabaseId), isNull(r.finishedAt), isNull(r.cutoffAt)))
    .orderBy(asc(r.id));
  const touched = runs.map((run) => ({ ...run, what: splitChange(previous, next, conditionOf(run.frozen)) })).filter(({ what }) => what !== 'none');
  if (touched.length === 0) return [];
  const readable = new Set(await listAccessibleAnalyticsDatabaseIds(db, principal));
  return touched.map(({ what, endedAt, analyticsDatabaseId, experimentId, name }) => {
    const isReadable = readable.has(analyticsDatabaseId);
    const who = isReadable ? `"${name}"` : 'an experiment that you may not open';
    const ends = what === 'draw' || what === 'removed';
    let message: string;
    if (ends) {
      message = endedAt
        ? `Enrolment has ended for ${who}, and the people it still follows will be left out of its result.`
        : `This ends ${who}: its split ${what === 'removed' ? 'goes' : 'is drawn otherwise'}, so the people who come after cannot be compared. Only those already followed to the end count.`;
    } else if (endedAt) {
      message =
        what === 'values'
          ? `Enrolment has ended for ${who}, and this changes what a variant gives to the people it still follows. They still count in its result.`
          : `Enrolment has ended for ${who}, and this changes who takes part in its split. The people it still follows count in its result, and its page shows the day.`;
    } else {
      message =
        what === 'values'
          ? `This changes what a variant gives while ${who} measures it. It goes on, and a new run is the way to measure the new value.`
          : `This changes who takes part in the split that ${who} measures. It goes on, and its page shows the day.`;
    }
    return { experimentId: isReadable ? experimentId : null, name: isReadable ? name : null, effect: ends ? 'ends' : 'marks', message };
  });
}

/**
 * EX-025: in the transaction that deletes or blocks the event, under the lock of the catalog that a start takes too. The metric ends where
 * it stands; the run does when its primary metric or its activation read the event, and where the events went nobody more is counted.
 */
export async function eventGone(tx: Db, databaseKey: number, name: string, how: 'deleted' | 'blocked', at: Date, actor: Principal): Promise<void> {
  const details = { event: name, how };
  for (const run of await unfinishedRuns(tx, eq(r.databaseKey, databaseKey))) {
    const { frozen } = run;
    const reads = (metric: FrozenRun['metrics'][number]) => !metric.endedAt && metric.events.some((event) => event.name === name);
    const read = frozen.metrics.filter(reads);
    if (frozen.activation?.name === name || read.some(({ role }) => role === 'primary')) {
      if (run.endedAt === null) await endRun(tx, run, { reason: how === 'deleted' ? 'event_deleted' : 'event_blocked', at, cutoff: true, actor, event: name });
      else if (how === 'deleted' || !run.cutoffAt) await cutOff(tx, run, at, actor, details, how === 'deleted');
      // It is finished, and no pass comes to it any more.
      if (how === 'deleted') await judge(tx, run, at.getTime());
    } else if (read.length > 0) {
      await tx.update(r).set({ frozen: { ...frozen, metrics: frozen.metrics.map((metric) => (reads(metric) ? { ...metric, endedAt: at.toISOString() } : metric)) } }).where(eq(r.id, run.id));
      for (const { key } of read) await recordExperimentActivity(tx, { experimentId: run.experimentId, runId: run.id }, 'metric_ended', { metric: key, ...details }, actor);
    }
  }
}
