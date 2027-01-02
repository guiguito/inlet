import type { ExperimentDefinition, ExperimentMetric } from '@inlet/shared';
import { ApiError } from '@/lib/api';
import { metricLabel, percentText, sharesText, unitWord } from '@/lib/experiments';
import { pluralize } from '@/lib/format';
import { LABELS } from '@/components/analytics-events';

// --- A definition in words -----------------------------------------------------------------------

type Field = keyof ExperimentDefinition;
export const FIELD_LABELS: Record<Field, string> = {
  name: 'Name',
  hypothesis: 'Hypothesis',
  source: 'Variants assigned by',
  control: 'Control',
  unit: 'Counted',
  activation: 'From',
  window: 'Each followed for',
  filters: 'Only',
  newInstallations: 'New installations only',
  primary: 'Primary',
  secondary: 'Also watched',
  guardrails: 'Guardrails',
  longestDays: 'Longest duration',
};

/** Each answer of a definition in words, or '' where there is none. `funnelName`: of a saved funnel, by its ID. */
export function definitionTexts(definition: ExperimentDefinition, funnelName: (id: string) => string | undefined = () => undefined): Record<Field, string> {
  const { source } = definition;
  const label = (metric: ExperimentMetric) => metricLabel(metric, metric.kind === 'funnel' ? funnelName(metric.funnelId) : undefined);
  return {
    name: definition.name,
    hypothesis: definition.hypothesis,
    source: source.kind === 'split' ? 'A split of Remote Config' : `The application, ${source.key}: ${sharesText(source.variants)}`,
    control: definition.control,
    unit: unitWord(definition.unit),
    activation: definition.activation ? `their first ${definition.activation.event}` : 'their variant',
    window: pluralize(definition.window.value, definition.window.unit),
    filters: definition.filters.map((filter) => `${LABELS.field[filter.field]} ${LABELS.op[filter.op]} ${(filter.values ?? []).join(', ')}`).join('; '),
    newInstallations: definition.newInstallations ? 'Yes' : 'No',
    primary: `${label(definition.primary)}. Matters from ${percentText(definition.primary.smallest)} relative.`,
    secondary: definition.secondary.map(label).join('; '),
    guardrails: definition.guardrails.map(label).join('; '),
    longestDays: definition.longestDays ? pluralize(definition.longestDays, 'day') : '',
  };
}

// --- A refused definition (7.2) ------------------------------------------------------------------

export type FieldProblem = { path: string; message: string };

const QUESTIONS: Partial<Record<string, string>> = {
  name: 'Name',
  hypothesis: 'Hypothesis',
  'source.configDatabase': 'Config database',
  'source.condition': 'Split',
  'source.key': 'Experiment key',
  source: 'What you are testing',
  control: 'Control',
  unit: 'Unit',
  activation: 'Activation event',
  window: 'Followed for',
  filters: 'Population filters',
  newInstallations: 'New installations only',
  'primary.smallest': 'Smallest difference',
  primary: 'Primary metric',
  secondary: 'Also watched',
  guardrails: 'Guardrails',
  longestDays: 'Longest duration',
  given: 'The figures you gave',
};
const NUMBERED: Record<string, string> = { secondary: 'Secondary metric', guardrails: 'Guardrail', 'source.variants': 'Variant' };

/** Which question, and which of several, before what is wrong with it. */
export function namedProblem({ path, message }: FieldProblem): string {
  const numbered = /^(secondary|guardrails|source\.variants)\.(\d+)/.exec(path);
  const [first, second] = path.split('.');
  const where = numbered ? `${NUMBERED[numbered[1]!]} ${Number(numbered[2]) + 1}` : (QUESTIONS[`${first}.${second}`] ?? QUESTIONS[first!]);
  return where ? `${where}: ${message}` : message;
}

/** What the schema says of a value it cannot read, in the words of the page. What it says by itself is kept, but for the words of the API. */
const PLAIN: Record<string, string> = {
  name: 'Give it a name, of 200 characters at most.',
  event: 'Name an event: a letter first, then letters, digits, _ . : and -.',
  funnelId: 'Choose a funnel.',
  configDatabase: 'Choose a config database.',
  condition: 'Choose a split.',
  key: 'Give the key your application passes to setExperiment: letters, digits, _ . and -.',
  'variants.key': 'Name the variant as your application sends it, without a backtick or a line break.',
  weight: 'A weight is from 0.01% to 100%.',
  control: 'Choose the control.',
  value: 'From one hour to 28 days, in whole numbers.',
  smallest: 'Give a number above 0, and at most 1,000%.',
  param: 'Name a param of the event: a letter first, then letters, digits, _ and dots.',
  cap: 'A cap is above 0. Leave it empty for none.',
  fromDay: 'A whole day, from 2 to 28.',
  toDay: 'A whole day, from 2 to 28.',
  longestDays: 'Whole days, from 1 to 90. Leave it empty for what the plan says.',
};
const REWORDED: Record<string, string> = {
  'Nothing goes down by all of it or more: give less than 1.': 'Nothing goes down by all of it: give less than 100%.',
  'toDay is fromDay or later.': 'The last day is the first one or a later one.',
  // The page takes a share in percent.
  'This metric is a share, which is between 0 and 1: 0.05 is 5%.': 'This metric is a share: give less than 100%.',
  'The days lie inside the window.': 'These days go past the time each one is followed for.',
};
export function plainProblem({ path, code, message }: { path: readonly PropertyKey[]; code: string; message: string }): FieldProblem {
  const words = path.filter((part) => typeof part === 'string');
  const plain = code === 'custom' ? REWORDED[message] : (PLAIN[words.slice(-2).join('.')] ?? PLAIN[words.at(-1) ?? '']);
  return { path: path.join('.'), message: plain ?? message };
}

/** What the server refused, in its words: each problem of a definition with its question, and not with its path. */
export function refusal(error: unknown, otherwise = 'The change did not complete.'): string {
  if (!(error instanceof ApiError)) return otherwise;
  return error.code === 'experiment_invalid' && error.details.length > 0 ? error.details.map(({ path = '', message }) => namedProblem({ path, message: REWORDED[message] ?? message })).join(' ') : error.message;
}
