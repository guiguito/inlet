import { useQuery } from '@tanstack/react-query';
import { useId, useRef, useState, type ReactNode } from 'react';
import { PlusIcon, TrashIcon } from 'lucide-react';
import { firstTenth, planSteps, releaseOfWave, WAVE_PLANS, type Plan, type WaveStep } from '@inlet/shared/email';
import { deliveryApi } from '@/lib/email-delivery';
import { pluralize } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { RadioGroup } from '@/components/ui/radio-group';
import { DeliveryLink } from './delivery-parts';
import { Choice, Field, focusNext, peopleKey, usePeople } from './parts';
import { NumberInput, people, spanText } from './sending-parts';

/** How many at a time, and what releases the next ones (EM-610 to EM-614). The people of each wave stand beside its size. */

const STEPS_MAX = 20;
const sizeOf = (step: WaveStep) => ('rest' in step ? 'everyone left' : 'percent' in step ? `${step.percent}%` : `${step.people.toLocaleString()} people`);
export const planWords = (plan: Plan): string => ('warmup' in plan ? 'One wave a day, as the warm-up of the domain allows' : new Intl.ListFormat('en', { type: 'unit' }).format([...plan.steps.slice(0, -1).map(sizeOf), 'then everyone left']));
const sizes = (plan: Plan) => ('warmup' in plan ? 'warmup' : JSON.stringify(plan.steps.map((step) => ('rest' in step ? 'rest' : 'percent' in step ? `${step.percent}%` : step.people))));

export function useWarmups() {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'warmups'), queryFn: () => deliveryApi.warmups(database.id) });
}

export function PlanField({ plan, onChange, count, disabled, underWay }: { plan: Plan | null; onChange: (plan: Plan | null) => void; /** Who receives it, when it is known. */ count: number | null; disabled: boolean; /** Of one that has begun: the waves before `next` are fixed, and `left` people are in none. */ underWay?: { next: number; left: number; words: (plan: Plan | null) => ReactNode } }) {
  const first = underWay?.next ?? 1;
  const running = useWarmups().data?.find(({ state, advisory }) => state === 'running' && !advisory);
  const inWaves = plan !== null && !('steps' in plan && plan.steps.length === 1);
  const [own, setOwn] = useState(() => inWaves && !('warmup' in plan) && !WAVE_PLANS.some((one) => sizes(one) === sizes(plan)));
  const tenth = count === null ? null : firstTenth(count);
  return (
    <div className="space-y-5" data-testid="plan-field">
      <RadioGroup aria-label="How it leaves" value={inWaves ? 'waves' : 'once'} disabled={disabled} onValueChange={(next) => onChange(next === 'waves' ? WAVE_PLANS[0]! : null)} className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-2">
        <Choice value="once" label={underWay ? 'Everyone left in one wave' : 'At once'} explains={underWay ? underWay.words(null) : tenth ? `To ${people('steps' in tenth && 'people' in tenth.steps[0]! ? tenth.steps[0].people : 0)} first, and to the rest 30 minutes later if nothing is wrong. You can turn that off when you send.` : 'Beyond 2,000 people, a first tenth leaves 30 minutes before the rest.'} />
        <Choice value="waves" label="In waves" explains="A few at first. Each wave shows what the message does before the next one leaves." />
      </RadioGroup>
      {inWaves ? (
        <>
          <Field label="Plan" hint={'warmup' in plan && !running ? <>No domain is warming up now, so everybody would leave at once. Plan it in <DeliveryLink panel="limits">Sending limits</DeliveryLink>.</> : undefined} className="max-w-md">
            {(id, hint) => (
              <select
                id={id}
                className="select-native w-full"
                aria-describedby={hint}
                disabled={disabled}
                value={own ? 'own' : sizes(plan)}
                onChange={(event) => {
                  const next = WAVE_PLANS.find((one) => sizes(one) === event.target.value);
                  setOwn(event.target.value === 'own');
                  if (next) onChange({ ...next, release: plan.release, ...('warmup' in plan ? {} : { everyMinutes: plan.everyMinutes }) } as Plan);
                  else if (event.target.value === 'warmup') onChange({ warmup: true, release: plan.release, everyMinutes: 1_440 });
                  else if ('warmup' in plan) onChange(WAVE_PLANS[0]!);
                }}
              >
                {WAVE_PLANS.map((one) => (
                  <option key={sizes(one)} value={sizes(one)}>
                    {planWords(one)}
                  </option>
                ))}
                {running || 'warmup' in plan ? <option value="warmup">{planWords({ warmup: true, release: 'by_itself', everyMinutes: 1_440 })}</option> : null}
                <option value="own">Sizes of your own</option>
              </select>
            )}
          </Field>
          {'steps' in plan ? <Steps plan={plan} count={count} first={first} disabled={disabled} onChange={(next) => (setOwn(true), onChange(next))} onRelease={onChange} /> : null}
          <Every plan={plan} disabled={disabled} onChange={onChange} />
          <p className="max-w-[72ch] text-[13px] text-muted-foreground">A wave leaves by itself only if the guard found nothing, and if at least 80% of the messages before it were heard of. Complaints often come hours later: leave them the time.</p>
        </>
      ) : null}
    </div>
  );
}

type Steps = Extract<Plan, { steps: WaveStep[] }>;
function Steps({ plan, count, first, disabled, onChange, onRelease }: { plan: Steps; count: number | null; first: number; disabled: boolean; onChange: (plan: Steps) => void; onRelease: (plan: Steps) => void }) {
  const add = useRef<HTMLButtonElement>(null);
  const waves = count === null ? null : planSteps(plan, count);
  const steps = (change: (steps: WaveStep[]) => WaveStep[]) => onChange({ ...plan, steps: change([...plan.steps]) });
  const at = (index: number, step: WaveStep) => (all: WaveStep[]) => all.map((one, place) => (place === index ? step : one));
  const kept = (step: WaveStep) => (step.release ? { release: step.release } : {});
  return (
    <div className="space-y-2">
      <ol className="divide-y rounded-md border">
        {plan.steps.map((step, index) => {
          const [number, gone] = [index + 1, index + 1 < first];
          const size = waves?.[index] ?? 0;
          return (
            <li key={index} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 text-sm" data-testid="plan-step">
              <span className="numeric w-16 shrink-0">Wave {number}</span>
              {gone ? (
                <span className="text-muted-foreground">Released already</span>
              ) : (
                <>
                  <span className="flex items-center gap-1.5 sm:w-44">
                    {'rest' in step ? (
                      <span className="flex h-9 items-center">Everyone left</span>
                    ) : (
                      <>
                        <NumberInput aria-label={`Size of wave ${number}`} disabled={disabled} min={1} max={'percent' in step ? 100 : 10_000_000} value={'percent' in step ? step.percent : step.people} onValue={(value) => steps(at(index, { ...('percent' in step ? { percent: value } : { people: value }), ...kept(step) }))} />
                        <select className="select-native" aria-label={`Wave ${number}, in percent or in people`} disabled={disabled} value={'percent' in step ? 'percent' : 'people'} onChange={(event) => steps(at(index, { ...(event.target.value === 'percent' ? { percent: Math.min(100, 'people' in step && count ? Math.max(1, Math.round((step.people / count) * 100)) : 10) } : { people: Math.max(1, size) }), ...kept(step) }))}>
                          <option value="percent">%</option>
                          <option value="people">people</option>
                        </select>
                      </>
                    )}
                  </span>
                  <span className="numeric min-w-20 font-medium">{waves === null ? '' : size === 0 ? 'Nobody left by then' : people(size)}</span>
                  <select className="select-native sm:ml-auto" aria-label={`How wave ${number} leaves`} disabled={disabled} value={releaseOfWave(plan, number)} onChange={(event) => onRelease({ ...plan, steps: at(index, { ...step, release: event.target.value as 'by_hand' | 'by_itself' })([...plan.steps]) })}>
                    <option value="by_itself">{index === 0 ? 'at the start' : 'by itself'}</option>
                    <option value="by_hand">when somebody releases it</option>
                  </select>
                  {'rest' in step && !disabled && plan.steps.length > 2 ? <span className="hidden size-8 sm:block" /> : null}
                  {'rest' in step || disabled || plan.steps.length <= 2 ? null : (
                    <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove wave ${number}`} onClick={() => (steps((all) => all.filter((_, place) => place !== index)), focusNext(add))}>
                      <TrashIcon />
                    </Button>
                  )}
                </>
              )}
            </li>
          );
        })}
      </ol>
      {disabled || plan.steps.length >= STEPS_MAX ? null : (
        <Button ref={add} type="button" size="sm" variant="outline" onClick={() => steps((all) => [...all.slice(0, -1), { percent: 10 }, all.at(-1)!])}>
          <PlusIcon />
          Add a wave
        </Button>
      )}
    </div>
  );
}

const UNITS = { minutes: 1, hours: 60, days: 1_440 } as const;
type Unit = keyof typeof UNITS;
const unitOf = (minutes: number): Unit => (minutes % UNITS.days === 0 ? 'days' : minutes % UNITS.hours === 0 ? 'hours' : 'minutes');
/** A length of time, as a number and its unit. */
export function SpanInput({ label, minutes, max, units, disabled, onChange }: { label: string; minutes: number; max: number; units: readonly Unit[]; disabled?: boolean; onChange: (minutes: number) => void }) {
  const id = useId();
  const [chosen, setChosen] = useState<Unit>(() => (units.includes(unitOf(minutes)) ? unitOf(minutes) : units[0]!));
  // Another number may have come from elsewhere, which this unit cannot say.
  const unit = minutes % UNITS[chosen] === 0 ? chosen : unitOf(minutes);
  return (
    <Field label={label}>
      {(field) => (
        <span className="flex items-center gap-1.5">
          <NumberInput id={field} disabled={disabled} min={1} max={Math.floor(max / UNITS[unit])} value={minutes / UNITS[unit]} onValue={(value) => onChange(value * UNITS[unit])} />
          <select
            id={id}
            className="select-native"
            aria-label={`Unit of: ${label}`}
            disabled={disabled}
            value={unit}
            onChange={(event) => {
              const next = event.target.value as Unit;
              setChosen(next);
              onChange(Math.min(Math.floor(max / UNITS[next]), minutes / UNITS[unit]) * UNITS[next]);
            }}
          >
            {units.map((one) => (
              <option key={one} value={one}>
                {one}
              </option>
            ))}
          </select>
        </span>
      )}
    </Field>
  );
}
function Every({ plan, disabled, onChange }: { plan: Plan; disabled: boolean; onChange: (plan: Plan) => void }) {
  return <SpanInput label="Time between two waves" minutes={plan.everyMinutes} max={10_080} units={['minutes', 'hours', 'days']} disabled={disabled} onChange={(everyMinutes) => onChange({ ...plan, everyMinutes })} />;
}

/** How a sending leaves, in a sentence: for the dialog that sends it. */
export function planSentence(plan: Plan, count: number): string {
  if ('warmup' in plan) return 'One wave a day, as large as the warm-up of the domain allows.';
  const waves = planSteps(plan, count);
  const every = spanText(plan.everyMinutes * 60);
  const byHand = waves.filter((_, index) => index > 0 && releaseOfWave(plan, index + 1) === 'by_hand').length;
  if (waves.length <= 1) return releaseOfWave(plan, 1) === 'by_hand' ? 'Nobody receives it until somebody releases the wave.' : 'Everybody at once.';
  const start = releaseOfWave(plan, 1) === 'by_hand' ? `${people(waves[0]!)} first, once somebody releases them` : `${people(waves[0]!)} first`;
  const rest = byHand === waves.length - 1 ? 'each when somebody releases it' : byHand > 0 ? `${every} apart, ${byHand} of them when somebody releases them` : `${waves.length > 2 ? 'each ' : ''}${every} after the one before`;
  return `${start}, then ${pluralize(waves.length - 1, 'more wave')}, ${rest}.`;
}
