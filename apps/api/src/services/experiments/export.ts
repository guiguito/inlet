import { and, asc, eq, isNotNull } from 'drizzle-orm';
import type { ExperimentRunSummary, ExperimentSummary, VariantVerdict } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import { analyticsExperimentRuns, analyticsExperiments, type AnalyticsDatabaseRow } from '../../db/schema.js';
import { toCsv } from '../../lib/csv.js';
import type { Principal } from '../access.js';
import { neutralCell } from '../email/import-cells.js';
import { decidedOn, getExperiment, presentRun, runsQuery, summariesOf } from './experiments.js';
import { judgementOf, readStates } from './judge.js';

/** The exports of experiments (EX-063, EX-077): what was asked, what came of it and what was decided. They are made of figures, so they name no unit. */

const PAGE = 200;
type Format = 'json' | 'csv';

/** What an author wrote may begin as a formula does. */
const csv = (header: string[], lines: string[][]) => toCsv(header, lines.map((cells) => [...cells, ...Array<string>(header.length - cells.length).fill('')].map(neutralCell)));

const text = (value: unknown) => (value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));
const wordsOf = (verdicts: VariantVerdict[]) => verdicts.map(({ variant, sentence }) => (verdicts.length > 1 ? `\`${variant}\`: ${sentence}` : sentence)).join(' ');
const decisionCells = (run: ExperimentRunSummary | null) => [run?.decision?.decision, run?.decision?.variant, run?.decision?.reason, run?.decision?.decidedAt, run?.decision?.mark].map(text);
const DECISION = ['decision', 'decidedVariant', 'reason', 'decidedAt', 'decisionMark'];

const DECIDED_ON = ['unitsAtDecision', 'valueAtDecision', 'differenceAtDecision', 'differenceLowAtDecision', 'differenceHighAtDecision', 'relativeAtDecision', 'relativeLowAtDecision', 'relativeHighAtDecision'];

/** EX-077. In CSV, a line for each run, metric, variant and day, which repeats what is of the run, and what was decided on. */
export async function exportExperiment(ctx: AppContext, database: AnalyticsDatabaseRow, principal: Principal, id: string, format: Format): Promise<string> {
  const experiment = await getExperiment(ctx, database, principal, id);
  const joined = await runsQuery(ctx.db).where(eq(analyticsExperimentRuns.experimentId, id)).orderBy(asc(analyticsExperimentRuns.number));
  const states = await readStates(ctx.db, joined.map(({ run }) => run));
  const runs = joined.map((one) => {
    const state = states.get(one.run.id)!;
    const { sentence, verdicts, variants, balance, metrics } = judgementOf(state, ctx.now());
    return {
      ...presentRun(one),
      decisionFigures: decidedOn(one.run),
      key: one.run.experimentKey,
      definition: one.run.frozen.definition,
      plan: one.run.plan,
      sentence,
      verdicts,
      variants,
      balance,
      metrics,
      days: state.days.map(({ runId: _run, ...day }) => day),
      figures: state.figures.map(({ runId: _run, raw, ...figure }) => ({ ...figure, sumWithoutCap: raw })),
    };
  });
  if (format === 'json') {
    const { runs: _runs, run: _run, verdicts: _verdicts, ...asked } = experiment;
    return JSON.stringify({ analyticsDatabaseId: database.id, exportedAt: new Date().toISOString(), experiment: asked, runs }, null, 2);
  }
  const header = ['experimentId', 'name', 'hypothesis', 'definition', 'run', 'startedAt', 'endedAt', 'endReason', 'plannedUnits', 'verdict', ...DECISION, 'metric', 'role', 'measures', 'variant', 'day', 'units', 'sum', 'sumOfSquares', 'sumWithoutCap', 'unitsCapped', ...DECIDED_ON];
  const about = [experiment.id, experiment.name];
  const lines = runs.flatMap((run, at) => {
    // It may be reworded while the run goes on (EX-003), and nothing of it is frozen.
    const { hypothesis } = (at === runs.length - 1 ? experiment : run).definition;
    const ofRun = [...about, hypothesis, text(run.definition), text(run.number), run.startedAt, text(run.endedAt), text(run.endReason), text(run.plannedUnits), wordsOf(run.verdicts), ...decisionCells(run)];
    const figures = run.figures.map(({ metric: key, variant, day, units, sum, squares, sumWithoutCap, capped }) => {
      const { role, metric } = run.metrics.find((one) => one.key === key)!;
      const then = run.decisionFigures?.metrics.find((one) => one.key === key)?.variants.find((one) => one.variant === variant);
      const decidedOn = [then?.units, then?.value, ...[then?.difference, then?.relative].flatMap((range) => [range?.value, range?.low, range?.high])];
      return [...ofRun, key, role, text(metric), variant, day, ...[units, sum, squares, sumWithoutCap, capped, ...decidedOn].map(text)];
    });
    return figures.length > 0 ? figures : [ofRun];
  });
  return csv(header, lines.length > 0 ? lines : [[...about, experiment.definition.hypothesis, text(experiment.definition)]]);
}

/** EX-063: what the team has learnt, the oldest first, those put away included. */
export async function exportExperiments(ctx: AppContext, database: AnalyticsDatabaseRow, format: Format): Promise<string> {
  const e = analyticsExperiments;
  const rows = await ctx.db.select().from(e).where(eq(e.analyticsDatabaseId, database.id)).orderBy(asc(e.createdAt), asc(e.id));
  const summaries: ExperimentSummary[] = [];
  for (let at = 0; at < rows.length; at += PAGE) summaries.push(...(await summariesOf(ctx, rows.slice(at, at + PAGE))));
  const r = analyticsExperimentRuns;
  const decided = await ctx.db.select({ id: r.experimentId, number: r.number, decisionFigures: r.decisionFigures }).from(r).where(and(eq(r.analyticsDatabaseId, database.id), isNotNull(r.decisionFigures)));
  const figures = new Map(decided.map((one) => [`${one.id} ${one.number}`, decidedOn(one)]));
  const figuresOf = ({ id, run }: ExperimentSummary) => (run && figures.get(`${id} ${run.number}`)) ?? null;
  if (format === 'json') return JSON.stringify({ analyticsDatabaseId: database.id, exportedAt: new Date().toISOString(), experiments: summaries.map((one) => ({ ...one, run: one.run && { ...one.run, decisionFigures: figuresOf(one) } })) }, null, 2);
  return csv(
    ['experimentId', 'name', 'hypothesis', 'state', 'archived', 'createdAt', 'run', 'startedAt', 'endedAt', 'endReason', 'verdict', ...DECISION, 'decisionFigures'],
    summaries.map((one) => {
      const { id, name, definition, state, archived, createdAt, run, verdicts } = one;
      return [id, name, definition.hypothesis, state, text(archived), createdAt, text(run?.number), text(run?.startedAt), text(run?.endedAt), text(run?.endReason), wordsOf(verdicts), ...decisionCells(run), text(figuresOf(one))];
    }),
  );
}
