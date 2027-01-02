import { z } from 'zod';
import { ANALYTICS_LIMITS, analyticsFilterSchema, analyticsFunnelStepSchema, EXPERIMENT_KEY_PATTERN, isReservedObjectKey, PARAM_KEY_PATTERN, sha256Hex, type AnalyticsFilterField, type AnalyticsFunnelDefinition } from './analytics.js';
import { canonicalJson, CONFIG_CONDITION_ID_PATTERN, type ConfigRule, type ConfigSplitCondition, type ConfigTemplate } from './config.js';
import type { MetricShape } from './experiment-stats.js';

/**
 * Experiments (Experiments PRD): the definition of section 9.1, the verdict of Appendix B.6 and every sentence that says one.
 * The words of a verdict are the product (section 11): the page, the tools and the exports take them from here, and nothing
 * writes them again. The arithmetic is `experiment-stats.ts`.
 */

export const EXPERIMENT_LIMITS = {
  hypothesisMaxLength: 500,
  reasonMaxLength: 1000,
  variantsMin: 2,
  variantsMax: 5,
  secondaryMax: 5,
  guardrailsMax: 5,
  /** EX-003: that one run measures, with the secondary metrics taken out of it that have figures. */
  runMetricsMax: 20,
  /** EX-022. */
  windowHoursMax: 28 * 24,
  longestDaysMax: 90,
  /** Tenfold, relative to control. */
  smallestMax: 10,
} as const;

/** EX-040: under this, the verdict gives its place to "Do not read this result". */
export const BALANCE_THRESHOLD = 0.001;

// --- The definition (section 9.1) ----------------------------------------------------

const event = analyticsFunnelStepSchema.shape.event;
const filters = analyticsFunnelStepSchema.shape.filters;
const direction = z.enum(['up', 'down']).describe('The change that is wished for.');

const did = z.strictObject({ kind: z.literal('did'), event, filters, direction });
const funnel = z.strictObject({ kind: z.literal('funnel'), funnelId: z.string().regex(/^afn_[0-9a-z]+$/, 'A funnel ID starts with afn_.'), direction });
const returned = z.strictObject({
  kind: z.literal('returned'),
  event: event.default('app_started'),
  filters,
  fromDay: z.int().min(2).max(28).describe('Days of 24 hours from the enrolment, the first being day 1. From day 2, since day 1 holds the enrolment itself.'),
  toDay: z.int().min(2).max(28),
  direction,
});
const count = z.strictObject({ kind: z.literal('count'), event, filters, direction });
const sum = z.strictObject({
  kind: z.literal('sum'),
  event,
  param: z.string().regex(PARAM_KEY_PATTERN, 'That is not a valid param key.'),
  filters,
  cap: z.number().positive().optional().describe('The most one unit counts for (EX-024).'),
  direction,
});
const crashFree = z.strictObject({ kind: z.literal('crashFree'), direction: z.literal('up') });

/** EX-020. */
export const experimentMetricSchema = z.discriminatedUnion('kind', [did, funnel, returned, count, sum, crashFree]);
export type ExperimentMetric = z.infer<typeof experimentMetricSchema>;

const judged = { smallest: z.number().positive().max(EXPERIMENT_LIMITS.smallestMax).describe('The smallest difference that matters, relative to control: 0.2 is a fifth.') };
const primaryMetricSchema = z.discriminatedUnion('kind', [did.extend(judged), funnel.extend(judged), returned.extend(judged), count.extend(judged), sum.extend(judged), crashFree.extend(judged)]);

/** EX-016: nothing that the variant could change. */
export const EXPERIMENT_FILTER_FIELDS = ['platform', 'platformVersion', 'appVersion', 'country', 'installAttribution'] as const satisfies readonly AnalyticsFilterField[];

/** An application's variant is any text it sends (UX Analytics 9.1), without what would break the sentence that names it. */
const appVariantKey = z.string().regex(/^[^`\p{C}\p{Zl}\p{Zp}]+$/u, 'A variant has no backtick, no line break and no control character.').max(ANALYTICS_LIMITS.experimentVariantMaxLength);

const sourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('split'),
    configDatabase: z.string().regex(/^cfg_[0-9a-z]+$/, 'A config database ID starts with cfg_.'),
    condition: z.string().regex(CONFIG_CONDITION_ID_PATTERN, 'A condition ID starts with cnd_.'),
  }),
  z.strictObject({
    kind: z.literal('app'),
    key: z
      .string()
      .regex(EXPERIMENT_KEY_PATTERN, 'That is not a valid experiment key.')
      .refine((key) => !isReservedObjectKey(key), 'No event can carry that key.'),
    variants: z
      .array(z.strictObject({ key: appVariantKey, weight: z.int().min(1).max(10_000) }))
      .min(EXPERIMENT_LIMITS.variantsMin)
      .max(EXPERIMENT_LIMITS.variantsMax),
  }),
]);

const hoursOf = (window: { value: number; unit: 'hour' | 'day' }) => window.value * (window.unit === 'day' ? 24 : 1);
const windowSchema = z
  .strictObject({ value: z.int().min(1), unit: z.enum(['hour', 'day']) })
  .refine((window) => hoursOf(window) <= EXPERIMENT_LIMITS.windowHoursMax, { path: ['value'], message: 'The window is from one hour to 28 days.' });

/**
 * Section 9.1. What needs more than the definition is checked where it is known: that the split exists and has this control and unit,
 * and that a funnel is closed, of the same unit, and does not begin with `app_installed` (EX-010, EX-020, EX-021).
 */
export const experimentDefinitionSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(ANALYTICS_LIMITS.savedNameMaxLength),
    hypothesis: z.string().trim().max(EXPERIMENT_LIMITS.hypothesisMaxLength).default(''),
    source: sourceSchema,
    control: z.string().min(1).max(ANALYTICS_LIMITS.experimentVariantMaxLength),
    unit: z.enum(['installation', 'user']).default('installation'),
    activation: z.strictObject({ event }).optional().describe('What marks that a unit reached what the experiment changes. Without one, its variant is enough.'),
    window: windowSchema.default({ value: 7, unit: 'day' }),
    filters: z.array(analyticsFilterSchema).max(20).default([]),
    newInstallations: z.boolean().default(false).describe('Only installations installed during the run.'),
    primary: primaryMetricSchema,
    secondary: z.array(experimentMetricSchema).max(EXPERIMENT_LIMITS.secondaryMax).default([]),
    guardrails: z.array(experimentMetricSchema).max(EXPERIMENT_LIMITS.guardrailsMax).default([]),
    longestDays: z.int().min(1).max(EXPERIMENT_LIMITS.longestDaysMax).optional().describe('Without one, the smaller of 90 days and one and a half times the plan.'),
  })
  .superRefine((definition, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const { source, unit, window } = definition;
    if (source.kind === 'app') {
      const keys = source.variants.map((variant) => variant.key);
      keys.forEach((key, at) => keys.indexOf(key) < at && issue(['source', 'variants', at, 'key'], 'Two variants have this key.'));
      if (!keys.includes(definition.control)) issue(['control'], 'The control is one of the variants.');
    }
    definition.filters.forEach((filter, at) => {
      if (!(EXPERIMENT_FILTER_FIELDS as readonly string[]).includes(filter.field)) issue(['filters', at, 'field'], `An experiment filters on ${EXPERIMENT_FILTER_FIELDS.join(', ')}.`);
      else if (unit === 'user' && filter.field === 'installAttribution') issue(['filters', at, 'field'], 'Install attribution is of installations, not of user IDs.');
    });
    if (unit === 'user' && definition.newInstallations) issue(['newInstallations'], 'New installations only is for an experiment that counts installations.');

    // Of a sum too: one below zero is nowhere in the PRD.
    if (definition.primary.direction === 'down' && definition.primary.smallest >= 1) issue(['primary', 'smallest'], 'Nothing goes down by all of it or more: give less than 1.');

    const metrics = [
      { path: ['primary'], metric: definition.primary },
      ...definition.guardrails.map((metric, at) => ({ path: ['guardrails', at], metric })),
      ...definition.secondary.map((metric, at) => ({ path: ['secondary', at], metric })),
    ];
    const seen = new Set<string>();
    for (const { path, metric } of metrics) {
      const key = metricKey(metric);
      if (seen.has(key)) issue(path, 'Another metric of this experiment already measures this.');
      seen.add(key);
      if (metric.kind !== 'returned') continue;
      if (metric.toDay < metric.fromDay) issue([...path, 'toDay'], 'toDay is fromDay or later.');
      else if (metric.toDay * 24 > hoursOf(window)) issue([...path, 'toDay'], 'The days lie inside the window.');
    }
  });
export type ExperimentDefinition = z.infer<typeof experimentDefinitionSchema>;
export type ExperimentWindow = ExperimentDefinition['window'];

/** B.2: a share is a mean of zeros and ones, and has minimums of its own (EX-055). */
export const metricShape = (metric: ExperimentMetric): MetricShape => (metric.kind === 'count' || metric.kind === 'sum' ? 'mean' : 'share');

/**
 * Which figures a metric adds to: the first 12 hex characters of SHA-256 over what it measures. What is wished for it is left out, and a
 * metric that is edited is another one, with units of its own (EX-003). `resolved` is the saved funnel as it is when the run freezes it.
 */
export function metricKey(metric: ExperimentMetric, resolved?: AnalyticsFunnelDefinition): string {
  const { direction: _direction, smallest: _smallest, ...measured } = metric as ExperimentMetric & { smallest?: number };
  const steps = resolved && { ...resolved, steps: resolved.steps.map(({ label: _label, ...step }) => step), split: undefined, defaultRange: undefined, defaultView: undefined };
  return sha256Hex(new TextEncoder().encode(canonicalJson({ ...measured, resolved: steps }))).slice(0, 12);
}

// --- A run (section 9.3) ---------------------------------------------------------------

export const EXPERIMENT_STATES = ['draft', 'running', 'ended', 'decided'] as const;
export type ExperimentState = (typeof EXPERIMENT_STATES)[number];
export const EXPERIMENT_DECISIONS = ['ship', 'control', 'none'] as const;
export type ExperimentDecision = (typeof EXPERIMENT_DECISIONS)[number];
export type EndReason = 'hand' | 'decided' | 'longest' | 'split_changed' | 'config_unpublished' | 'config_deleted' | 'event_deleted' | 'event_blocked';
export type InterruptionReason = 'store_away' | 'events_refused' | 'retention';
/** What the figures are divided by: the whole, and the groups of EX-058 and EX-057. */
export type ExperimentSegment = 'all' | 'platform' | 'appVersion' | 'country' | 'installs' | 'enrolledOn';

/** What a run reads, fixed at its start (EX-003, EX-025). */
export type FrozenRun = {
  definition: ExperimentDefinition;
  key: string;
  unit: 'installation' | 'user';
  control: string;
  /** In the order of the draw. */
  variants: { key: string; weight: number }[];
  /** Null: the application assigns. */
  salt: string | null;
  activation: { name: string; id: number } | null;
  metrics: {
    key: string;
    role: 'primary' | 'guardrail' | 'secondary';
    metric: ExperimentMetric;
    events: { name: string; id: number }[];
    funnel?: AnalyticsFunnelDefinition;
    /** The funnel's name at the start, for the sentence: the funnel may be deleted since. */
    funnelName?: string;
    addedAt?: string;
    endedAt?: string;
  }[];
};

/**
 * EX-071, and what EX-070 announces. `ended` carries its `EndReason`, and the config version when a publication ended it. `source_changed`
 * is a publication that marks a run without ending it, `cut_off` one that leaves out the units a run ended before still waited for (EX-041).
 */
export type ExperimentActivityKind =
  | 'created'
  | 'changed'
  | 'archived'
  | 'unarchived'
  | 'started'
  | 'ended'
  | 'decided'
  | 'shipped'
  | 'redrawn'
  | 'source_changed'
  | 'cut_off'
  | 'metric_ended'
  | 'verdict'
  | 'untrusted'
  | 'guardrail_harmed';

// --- The verdict (EX-053, EX-054, B.6) -------------------------------------------------

export type Verdict = 'better' | 'worse' | 'noDifference' | 'tooEarly' | 'couldNotTell' | 'untrusted';
type Range = { low: number; high: number };
type Direction = ExperimentMetric['direction'];

export type VerdictInput = {
  /** The probability of the balance check. Null: too few units to check. */
  balance: number | null;
  /** The absolute range of the primary metric. Null: below the minimums of EX-055. */
  interval: Range | null;
  /** The primary metric's value with control. */
  control: number;
  smallest: number;
  direction: Direction;
  /** Whether units are still enrolled, or followed. */
  maturing: boolean;
};

const inDirection = ({ low, high }: Range, direction: Direction): Range => (direction === 'up' ? { low, high } : { low: -high, high: -low });

/** B.6, in its order. Null: below the minimums, where there is no verdict but counts (EX-055). */
export function verdictOf({ balance, interval, control, smallest, direction, maturing }: VerdictInput): Verdict | null {
  if (balance !== null && balance < BALANCE_THRESHOLD) return 'untrusted';
  if (!interval) return null;
  const { low, high } = inDirection(interval, direction);
  const matters = smallest * Math.abs(control);
  if (low > 0) return 'better';
  if (high < 0) return 'worse';
  if (-matters < low && high < matters) return 'noDifference';
  return maturing ? 'tooEarly' : 'couldNotTell';
}

/** EX-054. Otherwise "no harm seen", never "safe". */
export const isHarmed = (interval: Range | null, direction: Direction): boolean => interval !== null && inDirection(interval, direction).high < 0;

// --- The sentences (EX-053) --------------------------------------------------------------

/** A metric and what its funnel is called, as `FrozenRun` has them. */
export type NamedMetric = { metric: ExperimentMetric; funnelName?: string };

export type SentenceInput = {
  verdict: Verdict | null;
  unit: 'installation' | 'user';
  variant: string;
  control: string;
  metric: NamedMetric;
  smallest: number;
  interval: (Range & { relative: Range | null }) | null;
  /** Of this variant: the units followed for the whole window, and those planned. */
  matured: number;
  planned: number | null;
  window: ExperimentWindow;
  /** Until the planned size is reached or, once nobody more is enrolled, until the last unit has been followed. Null: it cannot be said. */
  daysLeft: number | null;
  /** Every variant, for the balance. */
  received: { key: string; units: number; weight: number }[];
  harmed: NamedMetric[];
  /** EX-043: under seven full days of enrolment. */
  underAWeek: boolean;
  /** Whether units are still enrolled. False while the last of them are only followed. */
  enrolling: boolean;
  /** No unit is followed any more. Only asked below the minimums, where the verdict does not say it. */
  over?: boolean;
};

const tick = (name: string) => `\`${name}\``;
/** People name a funnel as they like. In a sentence it stays inside its backticks and on its line, which an agent reads before the mark of data (EX-073). */
const funnelOf = (name = '') => {
  const clean = name.replaceAll('`', '').replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  return clean === '' ? 'the funnel' : tick(clean);
};
const whole = (value: number) => Math.round(value).toLocaleString('en-US');
/** One decimal below a hundred, and never rounded to nothing. */
const figure = (value: number) => value.toLocaleString('en-US', Math.abs(value) >= 0.1 || value === 0 ? { maximumFractionDigits: Math.abs(value) >= 100 ? 0 : 1 } : { maximumSignificantDigits: 1 });
const percent = (share: number) => `${share >= 0.01 ? whole(share * 100) : figure(share * 100)}%`;
const counted = (n: number, one: string) => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;
const list = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items.join(''));
const unitWord = (unit: 'installation' | 'user') => (unit === 'user' ? 'people' : 'installations');

/** What a unit that counts for one did. */
function doing({ metric, funnelName }: NamedMetric): string {
  switch (metric.kind) {
    case 'funnel':
      return `finished ${funnelOf(funnelName)}`;
    case 'returned':
      return 'came back';
    case 'crashFree':
      return 'had no crash';
    default:
      return `did ${tick(metric.event)}`;
  }
}

/** What is harmed. */
function naming({ metric, funnelName }: NamedMetric): string {
  switch (metric.kind) {
    case 'funnel':
      return funnelOf(funnelName);
    case 'returned':
      return 'coming back';
    case 'crashFree':
      return 'crash-free use';
    case 'sum':
      return `the ${tick(metric.param)} of ${tick(metric.event)}`;
    default:
      return tick(metric.event);
  }
}

/** Better or worse, by how much. What happened is said, whichever way was wished for. */
function movement({ unit, variant, control, metric: named, interval }: SentenceInput): string {
  const { metric } = named;
  const { low, high, relative } = interval!;
  const more = low > 0;
  // B.2: near zero the relative range may hold zero where the absolute one does not.
  const shown = relative && (more ? relative.low > 0 : relative.high < 0) ? relative : null;
  const [from, to] = [shown?.low ?? low, shown?.high ?? high].map(Math.abs).sort((a, b) => a - b) as [number, number];
  const share = metricShape(metric) === 'share';
  // Nothing counted goes down by more than all of it. A sum may, with a refund.
  const most = more || metric.kind === 'sum' ? to : Math.min(1, to);
  const range = shown ? `between ${percent(from)} and ${percent(most)}` : share ? `between ${figure(from * 100)} and ${figure(to * 100)} points` : `between ${figure(from)} and ${figure(to)}`;
  const than = `than with ${tick(control)}.`;
  if (metric.kind === 'count') return `With ${tick(variant)}, ${tick(metric.event)} happens ${range} ${more ? 'more' : 'less'} often ${than}`;
  if (metric.kind === 'sum') return `With ${tick(variant)}, the ${tick(metric.param)} of ${tick(metric.event)} is ${range} ${more ? (shown ? 'higher' : 'more') : 'lower'} ${than}`;
  return `With ${tick(variant)}, ${range} ${more ? 'more' : 'fewer'} ${unitWord(unit)} ${doing(named)} ${than}`;
}

/** "960 of 3,800 installations with `annual_first` have been followed for 7 days." */
function followed({ matured, planned, unit, variant, window, daysLeft }: SentenceInput): string {
  const of = planned !== null && matured < planned ? `${whole(matured)} of ${hundreds(planned)}` : whole(matured);
  const back = daysLeft === null ? '' : ` Come back in ${counted(Math.max(1, Math.ceil(daysLeft)), 'day')}.`;
  return `${of} ${unitWord(unit)} with ${tick(variant)} have been followed for ${counted(window.value, window.unit)}.${back}`;
}

function untrusted({ received, variant, control, unit }: SentenceInput): string {
  const last = (key: string) => (key === variant ? 0 : key === control ? 2 : 1);
  const shown = received.toSorted((a, b) => last(a.key) - last(b.key));
  const weight = shown.reduce((total, one) => total + one.weight, 0);
  const expected = shown.every((one) => one.weight === shown[0]!.weight) ? 'equal shares' : `shares of ${list(shown.map((one) => `${figure((one.weight / weight) * 100)}%`))}`;
  const units = shown.map((one, at) => `${tick(one.key)} ${at === 0 ? `received ${whole(one.units)} ${unitWord(unit)}` : whole(one.units)}`);
  return `Do not read this result. ${list(units)}, and ${expected} were expected.`;
}

/** EX-053: the sentence of a verdict. Every page, tool and export says this one. */
export function sentenceOf(input: SentenceInput): string {
  const { verdict, harmed, planned, matured } = input;
  // Neither a guardrail nor a week is worth a word about data that is not to be read.
  if (verdict === 'untrusted') return untrusted(input);
  const harm = harmed.length === 0 ? '' : `, ${verdict === 'better' ? 'and' : 'but'} it harms ${list(harmed.map(naming))}`;
  if (verdict === null) {
    if (!input.over) return `No verdict yet${harm}. ${followed(input)}`;
    return `No verdict${harm}. ${whole(matured)} ${unitWord(input.unit)} with ${tick(input.variant)} were followed for ${counted(input.window.value, input.window.unit)}, and there is too little to compare.`;
  }
  const week = input.underAWeek ? ' Less than a week of people.' : '';
  switch (verdict) {
    case 'better':
      return `Better${harm}. ${movement(input)}${week}`;
    case 'worse':
      return `Worse${harm}. ${movement(input)}${week}`;
    case 'noDifference':
      return `No difference that matters${harm}. If there is one, it is smaller than the ${figure(input.smallest * 100)}% you said would matter.${week}`;
    case 'tooEarly':
      // EX-033, which more people can only answer while some still come.
      if (input.enrolling && planned !== null && matured >= planned) return `Too early to tell${harm}. The planned number is reached and nothing shows. If there is no difference, half as many people again will usually say it.${week}`;
      return `Too early to tell${harm}. ${followed(input)}${week}`;
    case 'couldNotTell':
      return `Could not tell${harm}. Nobody is followed any more, and the range still holds zero.${week}`;
  }
}

/** EX-060: a decision against the verdict, or before one, is allowed and marked. `verdicts` are those of that moment. */
export function decisionMark(decision: ExperimentDecision, variant: string | null, verdicts: readonly Pick<VariantVerdict, 'variant' | 'verdict'>[]): string | null {
  const said = verdicts.filter((one) => decision !== 'ship' || one.variant === variant).map((one) => one.verdict);
  const against = { ship: ['worse'], control: ['better'], none: ['better', 'worse'] }[decision];
  if (said.includes('untrusted')) return decision === 'none' ? null : 'Decided on a result that is not to be read.';
  if (said.some((verdict) => verdict !== null && against.includes(verdict))) return 'Decided against the verdict.';
  if (said.includes('tooEarly')) return 'Decided while it was too early to tell.';
  return said.includes(null) ? 'Decided before there was a verdict.' : null;
}

// --- The plan (EX-030 to EX-033) -----------------------------------------------------------

/** What one smallest difference takes. `days` is until each variant has its number, its window and the two days of B.1 included; null is never. */
export type PlanChoice = { change: number; total: number; perVariant: number[]; days: number | null };

export type PlanAnswer = {
  unit: 'installation' | 'user';
  metric: NamedMetric;
  variants: { key: string; weight: number }[];
  control: string;
  /** What was measured, from which the page computes again as the author changes the difference or the weights. */
  measured: {
    value: number | null;
    /** For a mean. */
    variance: number | null;
    newUnitsByDay: number[];
    /** The units that carried the experiment key, or everybody the filters let through, or the two figures of the author. */
    from: 'variant' | 'everybody' | 'given';
  };
  /** EX-032. */
  guess: boolean;
  /** The one asked for, as `plannedSize` takes it: below zero where less is wished for. Said where it has no plan. */
  change: number;
  /** Null where nothing was measured and nothing given, and where `plannedSize` has no plan. */
  chosen: PlanChoice | null;
  /** A tenth, a fifth and two fifths, but for those that have no plan. */
  choices: PlanChoice[];
  longestDays: number;
  /** Of each sum, by its `metricKey`: the cap to propose (EX-024), and the share of its events whose param is no number. Null: no such event. */
  sums: { key: string; cap: number | null; notNumbers: number | null }[];
  /** EX-014: the share of units that had their variant already. */
  knownBefore: number | null;
  cautions: string[];
};

/** B.5: "rounded to the hundred above". */
const hundreds = (units: number) => whole(Math.ceil(units / 100) * 100);

const FRACTIONS: Record<number, string> = { 0.1: 'a tenth', 0.2: 'a fifth', 0.4: 'two fifths' };

export function planSentence(plan: PlanAnswer): string {
  const { measured, chosen, change, metric: named, variants } = plan;
  const units = unitWord(plan.unit);
  if (measured.value === null) return `There is no past data to plan from. Give the present value and how many ${units} would be enrolled each day.`;
  const { metric } = named;
  if (chosen === null) {
    // Where everybody does it already, a smaller difference is no more possible.
    const isShare = metricShape(metric) === 'share';
    const past = isShare && measured.value < 1 && measured.value * (1 + change) >= 1;
    // Then there is a number, and it is past any (`plannedSize`).
    if (!past && measured.value !== 0 && (isShare ? measured.value < 1 : measured.variance)) return `No plan: so small a difference would take more ${units} than there can be. Choose a larger one.`;
    if (!past) return `No plan: nothing measured so far says how many ${units} it would take.`;
    return `No plan: ${figure(measured.value * 100)}% of ${units} already ${doing(named)}, so ${FRACTIONS[change] ?? `${figure(change * 100)}%`} more is not possible. Choose a smaller difference.`;
  }
  const pace = measured.newUnitsByDay.reduce((total, day) => total + day, 0) / Math.max(1, measured.newUnitsByDay.length);
  const present =
    metric.kind === 'count' ? `${tick(metric.event)} happened ${figure(measured.value)} times for each` : metric.kind === 'sum' ? `${naming(named)} was ${figure(measured.value)} for each` : `${figure(measured.value * 100)}% ${doing(named)}`;
  const each = variants.every((variant) => variant.weight === variants[0]!.weight)
    ? `${hundreds(chosen.perVariant[0]!)} in each variant`
    : list(variants.map((variant, at) => `${hundreds(chosen.perVariant[at]!)} with ${tick(variant.key)}`));
  const days = chosen.days === null ? ', which that pace never reaches.' : `: about ${counted(chosen.days, 'day')}.`;
  // EX-031: it does not refuse.
  const cannot = chosen.days === null || chosen.days > EXPERIMENT_LIMITS.longestDaysMax;
  return [
    `${measured.from === 'given' ? 'By the figures you gave' : "At the last 28 days' pace"}, ${figure(pace)} ${units} a day would be enrolled, and ${present}.`,
    `You need ${each}${days}`,
    ...(cannot ? [`The experiment cannot answer this question. A larger difference, a metric that more ${units} reach, fewer variants or a wider population could.`] : []),
    ...(plan.guess ? ['This plan is a guess.'] : []),
  ].join(' ');
}

// --- What the routes answer and the page reads (sections 7 and 9.2) ------------------------------

/** A verdict beside control, and its sentence. */
export type VariantVerdict = { variant: string; verdict: Verdict | null; sentence: string; cautions: string[] };

export type ExperimentRunSummary = {
  number: number;
  startedAt: string;
  longestEndsAt: string;
  endedAt: string | null;
  endReason: EndReason | null;
  /** The config version that ended it. */
  endedByVersion: number | null;
  /** No unit is waited for any more. */
  finishedAt: string | null;
  configVersion: number | null;
  plannedUnits: number | null;
  planGuess: boolean;
  /** EX-060, with the verdicts of that moment. `mark`: it went against them, or came before. */
  decision: { decision: ExperimentDecision; variant: string | null; reason: string; decidedAt: string; decidedBy: ExperimentActor; verdicts: VariantVerdict[]; mark: string | null } | null;
};

/** EX-060: the figures and the ranges of the moment of a decision, as `ExperimentResults` had them. */
export type DecisionFigures = Pick<ExperimentResults, 'variants' | 'balance' | 'metrics'>;

/** Who did it, with a name to show that is null once the account or the key is gone. Null: Inlet itself. */
export type ExperimentActor = { kind: 'user' | 'key'; id: string; name: string | null } | null;

export type ExperimentSummary = {
  id: string;
  name: string;
  state: ExperimentState;
  archived: boolean;
  revision: number;
  definition: ExperimentDefinition;
  createdAt: string;
  updatedAt: string;
  /** The latest. */
  run: ExperimentRunSummary | null;
  /** Of the latest run, as they are now. Empty before the first. */
  verdicts: VariantVerdict[];
  /** EX-062: decided for more than 30 days, and its split is still published. */
  cleanUp: boolean;
};

/** One experiment, as its page reads it. */
export type ExperimentDetail = ExperimentSummary & {
  /** Newest first, each with the figures it was decided on. Null until it is. */
  runs: (ExperimentRunSummary & { decisionFigures: DecisionFigures | null })[];
  /** Of the run while there is one, else of the split that is published. Null, and no variants, where it is not. */
  key: string | null;
  variants: { key: string; weight: number }[];
  /** EX-078: null to who may not read the config database, and where the split is not published. */
  split: { configDatabaseName: string; name: string; rules: ConfigRule[]; values: { parameter: string; live: boolean; variant: string; value: unknown }[] } | null;
};

/** EX-062: a split of an active version that no running experiment measures. */
export type UnmeasuredSplit = { configDatabase: string; configDatabaseName: string; condition: string; name: string; key: string };

/** Remote Config RC-130: what a publication would do to an experiment. Without its name to who may not read it. */
export type ExperimentWarning = { experimentId: string | null; name: string | null; effect: 'ends' | 'marks'; message: string };

export type ResultRange = { value: number; low: number; high: number };
export type VariantResult = {
  variant: string;
  units: number;
  /** Null, with everything after it, below the minimums (EX-055). */
  value: number | null;
  difference: ResultRange | null;
  relative: ResultRange | null;
  /** For a sum with a cap: the units it touched, and the value without it (EX-024). */
  capped?: number;
  uncapped?: number | null;
  /** A guardrail only, once it has a range (EX-054). */
  harmed?: boolean;
};

/** What a result may be read by (EX-058). */
export const EXPERIMENT_GROUPS = ['platform', 'appVersion', 'country', 'installs'] as const satisfies readonly ExperimentSegment[];
export type ExperimentGroup = (typeof EXPERIMENT_GROUPS)[number];

/** Something to mark on the chart (EX-057): an app version first seen, a publication that touched the split, the day every variant had its planned number. */
export type ChartMark =
  | { kind: 'appVersion'; day: string; version: string }
  | { kind: 'publication'; day: string; version: number | null; effect: 'values' | 'population' | 'ends' }
  | { kind: 'planned'; day: string };

/** Section 9.2. The sentence, then the reasons for doubt, then the figures (EX-073). */
export type ExperimentResults = {
  sentence: string;
  cautions: string[];
  verdicts: VariantVerdict[];
  run: ExperimentRunSummary;
  /** What this run froze at its start (EX-003). The experiment itself may have been edited, and its split published anew, since. */
  key: string;
  control: string;
  definition: ExperimentDefinition;
  /** `matured`: in the figures of the primary metric. `expected`: of all those enrolled, this variant's by its weight (EX-040). */
  variants: { key: string; weight: number; enrolled: number; expected: number; matured: number; waiting: number; planned: number | null; leftOut: number; otherVariant: number; knownBefore: number }[];
  /** The latest check, which is made once a day. Null: too few units so far. */
  balance: { day: string; probability: number } | null;
  interruptions: { from: string; to: string; reason: InterruptionReason }[];
  /** `confidence` is 0.95, or nearer to 1 with several variants (EX-052). */
  metrics: { key: string; role: 'primary' | 'guardrail' | 'secondary'; metric: ExperimentMetric; funnelName?: string; confidence: number; addedAt?: string; endedAt?: string; variants: VariantResult[] }[];
  /** EX-057, of the primary metric. `days`: each as it was known that day. `enrolledOn`: what each variant's people of a day did. */
  chart: {
    days: { day: string; variants: { variant: string; units: number; difference: ResultRange | null; relative: ResultRange | null }[] }[];
    enrolledOn: { day: string; variants: GroupValue[] }[];
    marks: ChartMark[];
  };
  /** EX-058: when a group was asked for. The ten largest, and the others together under `*`. */
  groups: { by: ExperimentGroup; note: string; values: { value: string; metrics: { key: string; variants: GroupValue[] }[] }[] } | null;
  /** The last pass. */
  computedAt: string | null;
};
/** Without a range or a verdict. The value is null while the metric has none for everybody. */
export type GroupValue = { variant: string; units: number; value: number | null };

// --- The split a run reads (EX-041) -------------------------------------------------------------

const splitIn = (template: ConfigTemplate | null, id: string) => template?.conditions.find((condition): condition is ConfigSplitCondition => condition.id === id && condition.kind === 'split');

/** What decides the value of each parameter that the split values: conditions above it, its variants, and what a variant without a value falls through to. */
function givenBy(template: ConfigTemplate, split: ConfigSplitCondition): string {
  const order = new Map(template.conditions.map((condition, at) => [condition.id, at]));
  const at = order.get(split.id)!;
  const given = template.parameters.flatMap((parameter) => {
    const own = parameter.conditional.filter((entry) => entry.condition === split.id);
    if (own.length === 0) return [];
    const fallsThrough = split.variants.some((variant) => !own.some((entry) => entry.variant === variant.key));
    const others = parameter.conditional
      .filter((entry) => entry.condition !== split.id && order.has(entry.condition) && (order.get(entry.condition)! < at || fallsThrough))
      .map((entry) => {
        const { name: _name, ...condition } = template.conditions[order.get(entry.condition)!]!;
        return { place: order.get(entry.condition)!, above: order.get(entry.condition)! < at, condition, variant: entry.variant, value: entry.value };
      })
      .sort((a, b) => a.place - b.place || ((a.variant ?? '') < (b.variant ?? '') ? -1 : 1))
      .map(({ place: _place, ...entry }) => entry);
    return [canonicalJson({ key: parameter.key, own: own.map((entry) => canonicalJson(entry)).sort(), others, default: fallsThrough ? { value: parameter.default } : null })];
  });
  return given.sort().join('\n');
}

/**
 * EX-041: what publishing `next` over `previous` does to a run that reads this split. `draw` and `removed` end it: units after it are not
 * drawn as those before. `values` and `population` mark it, the first being the one that calls for a new run. A null template is a config that
 * is not published. A split that `previous` does not have drew nobody, so nothing changes for it.
 */
export function splitChange(previous: ConfigTemplate | null, next: ConfigTemplate | null, conditionId: string): 'none' | 'population' | 'values' | 'draw' | 'removed' {
  const [before, after] = [splitIn(previous, conditionId), splitIn(next, conditionId)];
  if (!before) return 'none';
  if (!after) return 'removed';
  const draw = ({ variants, unit, salt, experiment }: ConfigSplitCondition) => canonicalJson({ variants, unit, salt, experiment });
  if (draw(before) !== draw(after)) return 'draw';
  if (givenBy(previous!, before) !== givenBy(next!, after)) return 'values';
  // Every rule has to hold, so their order says nothing.
  const population = (split: ConfigSplitCondition) => split.rules.map((rule) => canonicalJson(rule)).sort().join('\n');
  return population(before) === population(after) ? 'none' : 'population';
}
