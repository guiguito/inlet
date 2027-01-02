import { useEffect, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { daysToEnrol, metricShape, plannedSize, type ExperimentDefinition, type PlanChoice } from '@inlet/shared';
import { queryErrorSentence } from '@/components/analytics-events';
import { experimentsApi, isShare, unitWord, valueText, type Given, type Plan } from '@/lib/experiments';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { Said } from './said';

/** A value that settles before anybody is asked about it. */
function useSettled<T>(value: T, ms: number): T {
  const text = JSON.stringify(value);
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(text), ms);
    return () => clearTimeout(timer);
  }, [text, ms]);
  return JSON.parse(settled) as T;
}

/**
 * What one smallest difference takes, from what was measured, with the arithmetic of the server (EX-030, B.5): the figures follow the
 * slider at once. The sentence is the server's, asked again once the definition settles.
 */
function choose(plan: Plan, definition: ExperimentDefinition, size: number): PlanChoice | null {
  const { measured, variants } = plan;
  const isMean = metricShape(definition.primary) === 'mean';
  if (measured.value === null || (isMean && measured.variance === null)) return null;
  const change = definition.primary.direction === 'down' ? -size : size;
  const planned = plannedSize({
    value: measured.value,
    ...(isMean ? { variance: measured.variance! } : {}),
    change,
    weights: variants.map(({ weight }) => weight),
    control: variants.findIndex(({ key }) => key === definition.control),
  });
  if (!planned) return null;
  const hours = definition.window.value * (definition.window.unit === 'day' ? 24 : 1);
  // The window, and the two days that late events have to arrive (B.1).
  const days = (daysToEnrol(measured.newUnitsByDay, planned.total) ?? Infinity) + Math.ceil((hours + 48) / 24);
  return { change, ...planned, days: Number.isSafeInteger(days) ? days : null };
}

const FRACTIONS = [
  [0.1, 'A tenth'],
  [0.2, 'A fifth'],
  [0.4, 'Two fifths'],
] as const;

const each = (choice: PlanChoice) => [...new Set(choice.perVariant.map((units) => (Math.ceil(units / 100) * 100).toLocaleString('en-US')))].join(' and ');
const days = (choice: PlanChoice) => (choice.days === null ? 'never at this pace' : `about ${choice.days.toLocaleString('en-US')} days`);

export function usePlan(databaseId: string, definition: ExperimentDefinition | null, given: Given | undefined) {
  // What the server measures, and what it says. A name and a hypothesis change neither.
  const asked = useSettled(definition ? { ...definition, name: 'Experiment', hypothesis: '' } : null, 700);
  const settledGiven = useSettled(given ?? null, 700);
  return useQuery({
    queryKey: ['experiment-plan', databaseId, asked, settledGiven],
    queryFn: ({ signal }) => experimentsApi.plan(databaseId, asked!, settledGiven ?? undefined, signal),
    enabled: asked !== null,
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 5 * 60_000,
  });
}

/** The plan beside the editor (EX-030 to EX-033): the sentence, the three choices, and the figures by hand where nothing was measured. */
export function PlanPanel({
  plan,
  definition,
  unreachable,
  given,
  onGiven,
  onSmallest,
  onCap,
  onReshuffle,
}: {
  plan: ReturnType<typeof usePlan>;
  definition: ExperimentDefinition | null;
  unreachable: string;
  given: { value: string; unitsPerDay: string; variance: string };
  /** Without these the plan is read, and nothing of it is changed. */
  onGiven?: (given: { value: string; unitsPerDay: string; variance: string }) => void;
  onSmallest?: (smallest: number) => void;
  onCap?: (key: string, cap: number) => void;
  onReshuffle?: () => void;
}) {
  if (!definition) return <p className="text-sm text-muted-foreground">Answer the questions above and the plan appears here.</p>;
  if (plan.error) {
    return (
      <p role="status" className="rounded-md border border-destructive/40 px-3 py-2 text-sm" data-testid="plan-error">
        {queryErrorSentence(plan.error, unreachable)}
      </p>
    );
  }
  if (!plan.data) return <Skeleton className="h-40" />;
  const answer = plan.data;
  const chosen = choose(answer, definition, definition.primary.smallest);
  const smallest = definition.primary.smallest;
  const unmeasured = answer.measured.value === null || answer.guess;
  // The sentence is of the difference that was asked about: until the next one comes, the figures below it are ahead.
  const stale = plan.isFetching || Math.abs(Math.abs(answer.change) - smallest) > 1e-9;
  return (
    <div className="space-y-4" aria-busy={plan.isFetching}>
      <p className={cn('text-[15px] leading-relaxed', stale && 'text-muted-foreground')} data-testid="plan-sentence" aria-live="polite">
        <Said>{answer.sentence}</Said>
      </p>
      {chosen ? (
        <p className="numeric text-sm" data-testid="plan-figures">
          {each(chosen)} {unitWord(answer.unit)} in each variant, {days(chosen)}.
        </p>
      ) : null}
      {answer.choices.length > 0 ? (
        <div className="grid grid-cols-3 gap-2" role="group" aria-label="What a smaller or larger difference would take" data-testid="plan-choices">
          {FRACTIONS.map(([size, label]) => {
            const choice = choose(answer, definition, size);
            const isChosen = Math.abs(smallest - size) < 1e-9;
            return (
              <button
                key={size}
                type="button"
                aria-pressed={isChosen}
                disabled={!onSmallest || !choice}
                onClick={() => onSmallest?.(size)}
                className={cn('rounded-md border p-2 text-left text-[13px] focus-visible:outline-2 focus-visible:outline-ring', isChosen && 'border-primary bg-primary/8')}
              >
                <span className="block font-medium">{label}</span>
                <span className="numeric block text-muted-foreground">{choice ? each(choice) : 'no plan'}</span>
                <span className="numeric block text-muted-foreground">{choice ? days(choice) : ''}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      {answer.measured.value !== null && !answer.guess ? (
        <p className="text-[13px] text-muted-foreground">
          Measured over the last 28 days: {valueText(definition.primary, answer.measured.value)}
          {isShare(definition.primary) ? '' : ' for each'}.
        </p>
      ) : null}
      {onGiven && unmeasured ? (
        <fieldset className="space-y-2 rounded-md border p-3">
          <legend className="px-1 text-[13px] font-medium">Without past data, give the figures yourself</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <Figure id="given-value" label={isShare(definition.primary) ? 'Present value (%)' : 'Present value'} value={given.value} onChange={(value) => onGiven({ ...given, value })} />
            <Figure id="given-pace" label={`${answer.unit === 'user' ? 'People' : 'Installations'} a day`} value={given.unitsPerDay} onChange={(unitsPerDay) => onGiven({ ...given, unitsPerDay })} />
            {definition.primary.kind === 'sum' ? <Figure id="given-variance" label="Variance" value={given.variance} onChange={(variance) => onGiven({ ...given, variance })} /> : null}
          </div>
          <p className="text-xs text-muted-foreground">The plan is then a guess.</p>
        </fieldset>
      ) : null}
      {onCap
        ? answer.sums.map((sum) =>
            sum.cap === null ? null : (
              <div key={sum.key} className="flex flex-wrap items-center gap-2 text-[13px]">
                <span>A few very large values pull a sum. Proposed cap: {sum.cap.toLocaleString('en-US')} for each.</span>
                <Button type="button" variant="outline" size="sm" onClick={() => onCap(sum.key, sum.cap!)}>
                  Use this cap
                </Button>
              </div>
            ),
          )
        : null}
      {answer.cautions.length > 0 ? (
        <ul className="space-y-1.5 text-[13px]" data-testid="plan-cautions">
          {answer.cautions.map((caution) => (
            <li key={caution} className="rounded-md border border-warning/50 bg-warning/8 px-3 py-2">
              <Said>{caution}</Said>
            </li>
          ))}
        </ul>
      ) : null}
      {onReshuffle && (answer.knownBefore ?? 0) > 0.1 ? (
        <Button type="button" variant="outline" size="sm" onClick={onReshuffle}>
          Reshuffle with a new key
        </Button>
      ) : null}
    </div>
  );
}

function Figure({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (value: string) => void }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="number" min={0} step="any" className="numeric" value={value} onChange={(event) => onChange(event.target.value)} />
    </div>
  );
}

/** EX-032, as the API takes it: a share as a fraction. Nothing until both figures are there. */
export function givenOf(definition: ExperimentDefinition | null, given: { value: string; unitsPerDay: string; variance: string }): Given | undefined {
  const value = Number(given.value);
  const unitsPerDay = Number(given.unitsPerDay);
  if (!definition || given.value === '' || !(unitsPerDay > 0) || !(value >= 0)) return undefined;
  const variance = Number(given.variance);
  return { value: isShare(definition.primary) ? value / 100 : value, unitsPerDay, ...(given.variance !== '' && variance >= 0 ? { variance } : {}) };
}
