import { sequentialInterval, type FrozenRun, type InterruptionReason } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Principal } from '../access.js';
import { ApiError } from '../../lib/errors.js';
import { localDay } from '../analytics-derive.js';
import { addDays, besideTheSlots, readSkip, SqlParams } from '../analytics-query.js';
import { lateCallsSql } from './enrol.js';
import { addUp, meanOf, othersOf, plannedOf, type Figures, type Judgement, type RunState } from './judge.js';

/** The reasons for doubt that stand under a verdict (Experiments EX-012, EX-014, EX-022, EX-040 to EX-042), in words. */

/** EX-012. */
const MANY_OTHERS = 0.01;
/** EX-014. */
const MANY_KNOWN = 0.1;
/** So many were to be expected where nobody is: by chance, once in some twenty thousand. */
const ABSENT_FROM = 10;
/** EX-040: a unit had sent events this long before it carried the experiment, and how many such units are too many. */
const LATE_CALL_S = 5;
const MANY_LATE = 0.1;
/** Reading the events for a cause is not worth a wait. */
const LATE_WAIT_MS = 1_000;

const percent = (share: number) => `${(share * 100).toLocaleString('en-US', share >= 0.1 && share <= 0.9 ? { maximumFractionDigits: 0 } : { maximumFractionDigits: 1 })}%`;
const count = (n: number) => n.toLocaleString('en-US');
const tick = (text: string) => `\`${text}\``;
const unitsOf = ({ unit }: FrozenRun) => (unit === 'user' ? 'people' : 'installations');
const longDate = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });

const INTERRUPTED: Record<InterruptionReason, (from: string, to: string) => string> = {
  store_away: (from, to) => `The event store was away from ${from} to ${to}. Whoever was being followed then counts two days after.`,
  events_refused: (from, to) => `Most events were refused for their rate from ${from} to ${to}. Whoever was being followed then counts two days after.`,
  retention: (from, to) => `Storage dropped the events of ${from} to ${to} before everybody had been counted, and those people are left out.`,
};

export function doubtsOf(state: RunState, { variants }: Judgement, interruptions: { fromAt: Date; toAt: Date; reason: InterruptionReason }[], valuesChanged: boolean): string[] {
  const { frozen, cutoffAt } = state.run;
  const units = unitsOf(frozen);
  const total = (of: 'enrolled' | 'otherVariant' | 'knownBefore' | 'leftOut') => variants.reduce((sum, one) => sum + one[of], 0);
  const enrolled = total('enrolled');
  const day = (at: Date) => longDate(localDay(at.getTime(), state.timezone));
  const out = interruptions.map(({ fromAt, toAt, reason }) => INTERRUPTED[reason](day(fromAt), day(toAt)));
  if (cutoffAt && total('leftOut') > 0) out.push(`${count(total('leftOut'))} ${units} are left out: they were still being followed when what they receive changed.`);
  if (valuesChanged) out.push('What a variant gives was changed during this run, so it measured two things. Start a new run to measure the new value.');
  if (enrolled > 0 && total('otherVariant') / enrolled > MANY_OTHERS) out.push(`${percent(total('otherVariant') / enrolled)} of ${units} were seen with another variant too. The usual causes are a shared device, or an application that sets the experiment itself.`);
  if (enrolled > 0 && total('knownBefore') / enrolled > MANY_KNOWN) out.push(`${percent(total('knownBefore') / enrolled)} of ${units} had their variant before this run began, and had already lived with it.`);
  return out;
}

/** EX-040: what Inlet can look for by itself, of a run whose balance fails, and then what it cannot. `segments` are of the primary metric. */
export async function causesOf(ctx: AppContext, principal: Principal, state: RunState, judged: Judgement, segments: (Figures & { variant: string; segment: string; value: string })[]): Promise<string[]> {
  const { run } = state;
  const { frozen } = run;
  const { control, variants } = frozen;
  const found: string[] = [];
  const weight = variants.reduce((sum, one) => sum + one.weight, 0);

  if (frozen.activation) {
    const never = judged.variants.filter(({ enrolled, expected }) => enrolled < expected / 20).map(({ key }) => tick(key));
    if (never.length > 0) found.push(`Almost nobody with ${never.join(' and ')} did ${tick(frozen.activation.name)}, which enrols. It has to happen as often in every variant.`);
  }

  const crashFree = frozen.metrics.find(({ metric }) => metric.kind === 'crashFree');
  if (crashFree) {
    const totals = addUp(state.figures.filter(({ metric }) => metric === crashFree.key).map((row) => ({ ...row, metric: '' })));
    const held = totals.get(`\n${control}`);
    for (const key of othersOf(frozen)) {
      const own = totals.get(`\n${key}`);
      const interval = held && own && sequentialInterval(held, own, { shape: 'share', planned: plannedOf(run, control, key), a: 0.05 });
      if (interval && (interval.low > 0 || interval.high < 0)) found.push(`${percent(meanOf(own))} of those with ${tick(key)} had no crash, and ${percent(meanOf(held))} of those with ${tick(control)}. Who crashes early may never be counted.`);
    }
  }

  const groups = new Map<string, Map<string, number>>();
  for (const { segment, value, variant, units } of segments) {
    if ((segment !== 'platform' && segment !== 'appVersion') || value === '*') continue;
    const name = segment === 'platform' ? `on ${value || 'an unnamed platform'}` : `in version ${value || 'without a number'}`;
    const group = groups.get(name) ?? groups.set(name, new Map()).get(name)!;
    group.set(variant, (group.get(variant) ?? 0) + units);
  }
  for (const [name, group] of groups) {
    const total = [...group.values()].reduce((sum, units) => sum + units, 0);
    for (const one of variants) {
      // Of all those counted there, what would be this variant's were it there.
      const expected = (total * one.weight) / (weight - one.weight);
      if (!group.get(one.key) && expected >= ABSENT_FROM) found.push(`Nobody ${name} has ${tick(one.key)}.`);
    }
  }

  if (frozen.salt === null) {
    const late = await lateCalls(ctx, principal, state);
    if (late !== null && late > MANY_LATE) found.push(`${percent(late)} of ${unitsOf(frozen)} had sent events before they carried the experiment. Call \`setExperiment\` before the first of them: whoever leaves in between is missing.`);
  }

  const others = [
    'a crash or a slow start in one variant',
    'a variant that one platform or version does not have',
    ...(frozen.activation ? ['an activation event that one variant makes more likely'] : []),
    ...(frozen.salt === null ? ['weights in the application other than those of this experiment', '`setExperiment` called late'] : ['a variant that changes who allows analytics']),
  ];
  return [...found, `${found.length > 0 ? 'Other usual causes' : 'Inlet found no cause by itself. The usual ones'}: ${others.slice(0, -1).join(', ')}, or ${others.at(-1)}.`];
}

/** What the event store adds to a result: away, busy or too slow, the result goes without. */
export const orNothing = <T>(read: Promise<T>): Promise<T | null> =>
  read.catch((error: unknown) => {
    if (error instanceof ApiError || (error instanceof DOMException && error.name === 'TimeoutError')) return null;
    throw error;
  });

/** Of the units assigned on the last whole day of enrolment, how many had sent something without the experiment before. Null: the events did not say. */
async function lateCalls(ctx: AppContext, principal: Principal, { run, timezone }: RunState): Promise<number | null> {
  const first = localDay(run.startedAt.getTime(), timezone);
  const before = addDays(localDay(Math.min(ctx.now(), run.endedAt?.getTime() ?? Infinity), timezone), -1);
  const day = before > first ? before : first;
  const row = await orNothing(
    besideTheSlots(run.analyticsDatabaseId)(
      ctx,
      principal,
      'query',
      async (store, settings) => {
        const params = new SqlParams();
        const scope = { databaseKey: run.databaseKey, skip: await readSkip(ctx, run.databaseKey) };
        const [found] = await store.query<{ n: string; late: string }>(lateCallsSql({ run, scope, timezone, interruptions: [] }, day, LATE_CALL_S, params), params.values, settings);
        return found!;
      },
      AbortSignal.timeout(LATE_WAIT_MS),
    ),
  );
  return row && Number(row.n) > 0 ? Number(row.late) / Number(row.n) : null;
}
