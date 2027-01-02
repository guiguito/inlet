import { useEffect, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { daysToEnrol, metricKey, metricShape, plannedSize, type ExperimentDefinition, type PlanChoice } from '@inlet/shared';
import { experimentsApi, isShare, unitWord, valueText, type Given, type Plan } from '@/lib/experiments';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { Said } from './said';
import { refusal } from './words';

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

/** How many each variant needs, rounded as the sentence rounds: one number where all need the same, else each with its variant. */
function each(choice: PlanChoice, variants: Plan['variants']): { variant: string | null; units: string }[] {
  const units = choice.perVariant.map((one) => (Math.ceil(one / 100) * 100).toLocaleString('en-US'));
  return new Set(units).size === 1 ? [{ variant: null, units: units[0]! }] : variants.map(({ key }, at) => ({ variant: key, units: units[at]! }));
}
function eachText(choice: PlanChoice, { variants, unit }: Plan): string {
  const parts = each(choice, variants).map(({ variant, units }, at) => `${units}${at === 0 ? ` ${unitWord(unit)}` : ''} ${variant === null ? 'in each variant' : `with \`${variant}\``}`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]!;
}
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
  given,
  onGiven,
  onSmallest,
  onCap,
  onReshuffle,
}: {
  plan: ReturnType<typeof usePlan>;
  definition: ExperimentDefinition | null;
  given: { value: string; unitsPerDay: string; variance: string };
  /** Without these the plan is read, and nothing of it is changed. */
  onGiven?: (given: { value: string; unitsPerDay: string; variance: string }) => void;
  onSmallest?: (smallest: number) => void;
  onCap?: (key: string, cap: number) => void;
  onReshuffle?: () => void;
}) {
  if (!definition) return <p className="text-sm text-muted-foreground">Answer the questions above and the plan appears here.</p>;
  const answer = plan.error ? undefined : plan.data;
  const { smallest } = definition.primary;
  // The fields that a refusal is about, or that do without the measure that failed, stay where they are while it is asked again.
  const byHand = plan.error !== null || Object.values(given).some(Boolean) || (answer !== undefined && (answer.measured.value === null || answer.guess));
  return (
    <div className="space-y-4" aria-busy={plan.isFetching}>
      {plan.error ? (
        <PlanError plan={plan} />
      ) : answer ? (
        // The sentence is of the difference that was asked about: until the next one comes, the figures below it are ahead.
        <p className={cn('text-[15px] leading-relaxed', (plan.isFetching || Math.abs(Math.abs(answer.change) - smallest) > 1e-9) && 'text-muted-foreground')} data-testid="plan-sentence" aria-live="polite">
          <Said>{answer.sentence}</Said>
        </p>
      ) : (
        <Skeleton className="h-40" />
      )}
      {answer ? <Figures answer={answer} definition={definition} onSmallest={onSmallest} /> : null}
      {onGiven && byHand ? (
        <fieldset className="space-y-2 rounded-md border p-3">
          <legend className="px-1 text-[13px] font-medium">Without past data, give the figures yourself</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <Figure id="given-value" label={isShare(definition.primary) ? 'Present value (%)' : 'Present value'} value={given.value} onChange={(value) => onGiven({ ...given, value })} />
            <Figure id="given-pace" label={`${definition.unit === 'user' ? 'People' : 'Installations'} a day`} value={given.unitsPerDay} onChange={(unitsPerDay) => onGiven({ ...given, unitsPerDay })} />
            {definition.primary.kind === 'sum' ? <Figure id="given-variance" label="Variance" value={given.variance} onChange={(variance) => onGiven({ ...given, variance })} /> : null}
          </div>
          <p className="text-xs text-muted-foreground">The plan is then a guess.</p>
        </fieldset>
      ) : null}
      {answer && onCap ? <Caps answer={answer} definition={definition} onCap={onCap} /> : null}
      {answer ? <PlanCautions cautions={answer.cautions} /> : null}
      {onReshuffle && (answer?.knownBefore ?? 0) > 0.1 ? (
        <Button type="button" variant="outline" size="sm" onClick={onReshuffle}>
          Reshuffle with a new key
        </Button>
      ) : null}
    </div>
  );
}

/** What the server says is wrong, and another try: a busy store answers the next time. */
export function PlanError({ plan }: { plan: ReturnType<typeof usePlan> }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 px-3 py-2 text-sm" data-testid="plan-error">
      <p className="min-w-0 flex-1 basis-48">{refusal(plan.error, 'The plan could not be loaded.')}</p>
      <Button type="button" variant="outline" size="sm" disabled={plan.isFetching} onClick={() => void plan.refetch()}>
        {plan.isFetching ? 'Asking again…' : 'Try again'}
      </Button>
    </div>
  );
}

export function PlanCautions({ cautions }: { cautions: string[] }) {
  return cautions.length === 0 ? null : (
    <ul className="space-y-1.5 text-[13px]" data-testid="plan-cautions">
      {cautions.map((caution) => (
        <li key={caution} className="rounded-md border border-warning/50 bg-warning/8 px-3 py-2">
          <Said>{caution}</Said>
        </li>
      ))}
    </ul>
  );
}

/** What was chosen, and the three choices beside it. */
function Figures({ answer, definition, onSmallest }: { answer: Plan; definition: ExperimentDefinition; onSmallest?: ((smallest: number) => void) | undefined }) {
  const { smallest } = definition.primary;
  const chosen = choose(answer, definition, smallest);
  return (
    <>
      {chosen ? (
        <p className="numeric text-sm" data-testid="plan-figures">
          <Said>{`${eachText(chosen, answer)}, ${days(chosen)}.`}</Said>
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
                className={cn('min-w-0 rounded-md border p-2 text-left align-top text-[13px] focus-visible:outline-2 focus-visible:outline-ring', isChosen && 'border-primary bg-primary/8')}
              >
                <span className="block font-medium">{label}</span>
                {choice ? (
                  each(choice, answer.variants).map(({ variant, units }) => (
                    <span key={variant} className="numeric block break-words text-muted-foreground">
                      {units}
                      {variant === null ? '' : <span className="font-mono text-[11px]"> {variant}</span>}
                    </span>
                  ))
                ) : (
                  <span className="block text-muted-foreground">no plan</span>
                )}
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
    </>
  );
}

/** EX-024: the cap to propose for a sum that has another, or none. */
function Caps({ answer, definition, onCap }: { answer: Plan; definition: ExperimentDefinition; onCap: (key: string, cap: number) => void }) {
  const metrics = [definition.primary, ...definition.guardrails, ...definition.secondary];
  return answer.sums.map(({ key, cap }) =>
    cap !== null && metrics.some((metric) => metric.kind === 'sum' && metric.cap !== cap && metricKey(metric) === key) ? (
      <div key={key} className="flex flex-wrap items-center gap-2 text-[13px]" data-testid="proposed-cap">
        <span>A few very large values pull a sum. Proposed cap: {cap.toLocaleString('en-US')} for each.</span>
        <Button type="button" variant="outline" size="sm" onClick={() => onCap(key, cap)}>
          Use this cap
        </Button>
      </div>
    ) : null,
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
