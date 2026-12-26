import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CUSTOM_EVENT_NAME_PATTERN, goalSchema, peopleNeeded, type Goal } from '@inlet/shared/email';
import { api } from '@/lib/api';
import { deliveryApi } from '@/lib/email-delivery';
import { sendingsApi } from '@/lib/email-sendings';
import { formatRelative } from '@/lib/format';
import { Input } from '@/components/ui/input';
import { useUnfinished, type Unfinished } from './audience-field';
import { Note } from './delivery-parts';
import { Failed, Field, peopleKey, Toggle, usePeople } from './parts';
import { SpanInput } from './plan-field';
import { NumberInput, people, spanText } from './sending-parts';

/** What the message is meant to bring about (EM-624, EM-627), and who is kept back to compare with (EM-626). */

type Param = NonNullable<Goal['param']>;
type Form = { source: Goal['source']; event: string; key: string; operator: Param['operator']; value: string; windowHours: number };
const OPERATORS: Record<Param['operator'], string> = { equals: 'is', not_equals: 'is not', contains: 'contains', greater: 'is more than', less: 'is less than' };
const formOf = (goal: Goal | null): Form => ({ source: goal?.source ?? 'custom', event: goal?.event ?? '', key: goal?.param?.key ?? '', operator: goal?.param?.operator ?? 'equals', value: goal?.param ? String(goal.param.value) : '', windowHours: goal?.windowHours ?? 168 });
/** Compared as what the event holds: a number with a number only. */
const valueOf = ({ operator, value }: Form, types: readonly string[]): string | number | boolean =>
  (operator === 'greater' || operator === 'less' || types.includes('number')) && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : types.includes('boolean') && /^(true|false)$/.test(value) ? value === 'true' : value;

/** The events there are to choose from: those reported here, or those of the linked analytics database. */
function useEvents(source: Goal['source']) {
  const { database } = usePeople();
  const link = useQuery({ queryKey: peopleKey(database.id, 'analytics-link'), queryFn: () => deliveryApi.analyticsLink(database.id) });
  const custom = useQuery({ queryKey: peopleKey(database.id, 'event-names'), queryFn: () => sendingsApi.eventNames(database.id) });
  const linked = link.data ?? null;
  const product = useQuery({
    queryKey: peopleKey(database.id, 'product-events', linked?.analyticsDatabaseId),
    queryFn: () => api.listAnalyticsEvents(linked!.analyticsDatabaseId).then(({ events }) => events.map((one) => ({ name: one.name, params: {} as Record<string, string[]>, lastUsedAt: one.lastSeen ?? null }))),
    enabled: linked !== null && source === 'analytics',
    retry: false,
  });
  return { linked, linkRead: link.isSuccess, custom, known: source === 'custom' ? custom.data : product.data };
}

export function GoalField({ goal, onChange, onUnfinished, disabled }: { goal: Goal | null; onChange: (goal: Goal | null) => void; onUnfinished: Unfinished; disabled: boolean }) {
  const [on, setOn] = useState(goal !== null);
  const [form, setForm] = useState(() => formOf(goal));
  const names = useId();
  const { linked, linkRead, custom, known } = useEvents(form.source);
  const event = known?.find(({ name }) => name === form.event);
  const built = (next: Form) => {
    const types = known?.find(({ name }) => name === next.event)?.params[next.key] ?? [];
    return goalSchema.safeParse({ source: next.source, event: next.event.trim(), windowHours: next.windowHours, ...(next.key.trim() ? { param: { key: next.key.trim(), operator: next.operator, value: valueOf(next, types) } } : {}) });
  };
  const read = built(form);
  const wrong = !on || read.success ? null : form.event.trim() === '' ? 'Choose the event that is the goal.' : form.source === 'custom' && !CUSTOM_EVENT_NAME_PATTERN.test(form.event.trim()) ? `${form.event} cannot be the name of an event: small letters, digits and _.` : 'Finish the parameter of the goal: more and less compare numbers.';
  useUnfinished(onUnfinished, 'goal', wrong);
  const set = (patch: Partial<Form>) => {
    const next = { ...form, ...patch };
    setForm(next);
    const answer = built(next);
    if (answer.success) onChange(answer.data);
  };
  return (
    <div className="space-y-5" data-testid="goal-field">
      <Toggle
        checked={on}
        disabled={disabled}
        onChange={(next) => {
          setOn(next);
          if (!next) onChange(null);
          else if (read.success) onChange(read.data);
        }}
        label="Set a goal"
        explains="What people should do after the message. The report counts who did it."
      />
      {on ? (
        <fieldset disabled={disabled} className="min-w-0 space-y-4">
          {linked || form.source === 'analytics' ? (
            <Field label="Where the event comes from" className="max-w-md">
              {(id) => (
                <select id={id} className="select-native w-full" value={form.source} onChange={(change) => set({ source: change.target.value as Goal['source'], event: '', key: '', value: '' })}>
                  <option value="custom">Your backend, which reports it here</option>
                  <option value="analytics">The product: {linked?.name ?? 'the linked analytics database'}</option>
                </select>
              )}
            </Field>
          ) : null}
          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <Field label="Event" hint={event?.lastUsedAt ? `Last reported ${formatRelative(event.lastUsedAt)}.` : undefined}>
              {(id, hint) => <Input id={id} list={names} className="font-mono text-[12.5px]" placeholder="order_paid" spellCheck={false} autoComplete="off" maxLength={64} aria-describedby={hint} value={form.event} onChange={(change) => set({ event: change.target.value })} />}
            </Field>
            <datalist id={names}>
              {(known ?? []).map(({ name }) => (
                <option key={name} value={name} />
              ))}
            </datalist>
            <SpanInput label="Counted this long after the message" minutes={form.windowHours * 60} max={2_160 * 60} units={['hours', 'days']} disabled={disabled} onChange={(minutes) => set({ windowHours: minutes / 60 })} />
          </div>
          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-3">
            <Field label="Parameter (optional)">{(id) => <Input id={id} list={`${names}-params`} className="font-mono text-[12.5px]" spellCheck={false} autoComplete="off" maxLength={64} value={form.key} onChange={(change) => set({ key: change.target.value })} />}</Field>
            <datalist id={`${names}-params`}>
              {Object.keys(event?.params ?? {}).map((key) => (
                <option key={key} value={key} />
              ))}
            </datalist>
            {form.key.trim() ? (
              <>
                <Field label="Condition">
                  {(id) => (
                    <select id={id} className="select-native w-full" value={form.operator} onChange={(change) => set({ operator: change.target.value as Param['operator'] })}>
                      {Object.entries(OPERATORS).map(([value, words]) => (
                        <option key={value} value={value}>
                          {words}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <Field label="Value of the parameter">{(id) => <Input id={id} maxLength={500} value={form.value} onChange={(change) => set({ value: change.target.value })} />}</Field>
              </>
            ) : null}
          </div>
          {wrong ? <p className="text-[13px] text-destructive">{wrong} The goal is not kept until then.</p> : null}
          {custom.error && form.source === 'custom' ? <Failed error={custom.error} retry={custom.refetch} /> : null}
          {read.success && known && !event ? (
            <Note>
              <p className="font-medium">No event of this name was ever reported.</p>
              <p>{form.source === 'custom' ? 'Check the spelling, or have your backend report it before you send. Until it does, nobody reaches the goal.' : 'Check the spelling. Until your app sends it, nobody reaches the goal.'}</p>
            </Note>
          ) : null}
          {form.source === 'analytics' ? (
            linkRead && !linked ? (
              <Note>
                <p>No analytics database is linked to this email database any more, so sending is refused. Choose an event that your backend reports, or take the goal out.</p>
              </Note>
            ) : (
              <p className="max-w-[72ch] text-[13px] text-muted-foreground">Only people with a user ID can be followed into the product. The others are counted apart, and are in no share. The figures are read each hour.</p>
            )
          ) : null}
          <p className="text-[13px] text-muted-foreground">Counted for {spanText(form.windowHours * 3600)} after each message. “After” is not “because of”: only a comparison with people held out tells that.</p>
        </fieldset>
      ) : null}
    </div>
  );
}

/** EM-626. `count`: who receives it, without those held out. */
export function HoldoutField({ percent, onChange, count, heldOut, goal, disabled }: { percent: number; onChange: (percent: number) => void; count: number | null; heldOut: number; goal: Goal | null; disabled: boolean }) {
  const [from, setFrom] = useState(10);
  const [to, setTo] = useState(12);
  const needed = from === to ? null : peopleNeeded(from / 100, to / 100);
  const smaller = count === null ? null : Math.min(count, heldOut);
  return (
    <div className="space-y-5" data-testid="holdout-field">
      <Toggle checked={percent > 0} disabled={disabled} onChange={(on) => onChange(on ? 10 : 0)} label="Hold some people out" explains="Drawn at random, they receive nothing. What they do anyway is what the message did not cause." />
      {percent > 0 ? (
        <div className="space-y-4">
          <Field label="Held out, in %" hint={count === null ? undefined : `${people(heldOut)} receive nothing, and ${people(count)} receive it.`}>
            {(id, hint) => <NumberInput id={id} min={1} max={50} disabled={disabled} aria-describedby={hint} value={percent} onValue={onChange} />}
          </Field>
          {goal === null ? <p className="text-sm">Without a goal there is nothing to compare. Set one.</p> : null}
          <div className="space-y-2 rounded-md border px-3 py-3 text-sm">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
              To see <NumberInput className="w-16" aria-label="Who would do it anyway, in %" min={0} max={100} whole={false} value={from} onValue={setFrom} />% become <NumberInput className="w-16" aria-label="Who you hope will do it, in %" min={0} max={100} whole={false} value={to} onValue={setTo} />%
            </p>
            <p className="numeric" role="status">
              {needed === null ? 'Give two shares that differ.' : `About ${people(needed)} in each group.`}
              {needed !== null && smaller !== null ? ` The smaller one has ${smaller.toLocaleString()}${smaller >= needed ? ', which is enough' : ', so the difference may not show'}.` : ''}
            </p>
            {goal?.source === 'analytics' ? <p className="text-[13px] text-muted-foreground">Those numbers count people without a user ID too, whom this goal cannot follow: the groups that are compared will be smaller.</p> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
