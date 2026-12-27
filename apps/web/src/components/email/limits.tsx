import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronsRightIcon, PauseIcon, PlayIcon, PlusIcon } from 'lucide-react';
import { toast } from 'sonner';
import { FREQUENCY_CAP, WARMUP, warmupVolumes } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { deliveryApi, type Limits, type Warmup } from '@/lib/email-delivery';
import { formatDateTime, pluralize } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { ActProblem, dayText, DeliveryLink, Note, useDomains, useWritten } from './delivery-parts';
import { Choice, editsOf, Failed, Field, peopleKey, Progress, Toggle, useAct, useDirty, useEdits, usePeople, usePlace, useUnsaved, ViewHeader, type Unsaved } from './parts';
import { WarmupChart } from './warmup-chart';

/** Warm-up plans (EM-265 to EM-268), the frequency cap and quiet hours (EM-620 to EM-623), and the guard (EM-260, EM-261). */
export function LimitsPanel() {
  const { database, canEdit } = usePeople();
  const { to } = usePlace();
  const limits = useQuery({ queryKey: peopleKey(database.id, 'limits'), queryFn: () => deliveryApi.limits(database.id) });
  const warmups = useQuery({ queryKey: peopleKey(database.id, 'warmups'), queryFn: () => deliveryApi.warmups(database.id), refetchInterval: 60_000 });
  const [dirty, unsaved] = useUnsaved();
  const going = warmups.data?.filter(({ state }) => state !== 'ended') ?? [];
  const over = warmups.data?.filter(({ state }) => state === 'ended') ?? [];
  const start = canEdit ? (
    <Button size="sm" asChild>
      <Link to={to({ open: 'new-warmup' })}>
        <PlusIcon />
        Plan a warm-up
      </Link>
    </Button>
  ) : null;
  return (
    <div className="space-y-5">
      <section className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h3 className="text-[15px] font-semibold">Warm-up</h3>
            <p className="max-w-[84ch] text-[13px] text-muted-foreground">
              Receivers trust a new domain little, and one that suddenly writes to thousands not at all. A plan raises its volume day by day: marketing and service messages beyond the day’s volume wait for the next day. Receipts count toward the day and never wait.
            </p>
          </div>
          {going.length + over.length > 0 ? start : null}
        </div>
        {!warmups.data ? (
          warmups.error ? <Failed error={warmups.error} retry={warmups.refetch} /> : <Skeleton className="h-40" />
        ) : (
          <>
            {going.length === 0 ? <EmptyState title="No domain is warming up" description="Plan one before you write to many people from a domain that has never sent. A domain that has sent for months needs none." action={start ?? undefined} className="py-10" /> : null}
            {going.map((plan) => (
              <PlanCard key={plan.id} plan={plan} />
            ))}
            {over.length > 0 ? (
              <details>
                <summary className="text-sm font-medium">{pluralize(over.length, 'plan')} that ended</summary>
                <ul className="mt-3 divide-y rounded-lg border bg-card text-sm">
                  {over.map((plan) => (
                    <li key={plan.id} className="flex flex-wrap justify-between gap-x-6 gap-y-1 px-5 py-3">
                      <span className="break-all font-medium">{plan.domain}</span>
                      <span className="numeric text-muted-foreground">
                        {plan.firstVolume.toLocaleString()} to {plan.targetVolume.toLocaleString()} a day, ended on day {plan.day} of {plan.days}
                        {plan.endedAt ? `, ${formatDateTime(plan.endedAt)}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </>
        )}
      </section>
      {limits.data ? (
        <div className="settings space-y-4">
          <AskBeforeLeaving when={dirty} lost="The limits you changed are not saved." />
          <CapAndNight limits={limits.data} unsaved={unsaved} />
          <Guard limits={limits.data} unsaved={unsaved} />
        </div>
      ) : limits.error ? (
        <Failed error={limits.error} retry={limits.refetch} />
      ) : (
        <Skeleton className="h-40" />
      )}
    </div>
  );
}

// --- How often, and when (EM-620 to EM-623) --------------------------------------------

const between = (text: string, max: number) => /^\d+$/.test(text.trim()) && Number(text) >= 1 && Number(text) <= max;

function CapAndNight({ limits: { frequencyCap: cap, quietHours: night, proposed }, unsaved }: { limits: Limits; unsaved: Unsaved }) {
  const { database, isAdmin } = usePeople();
  const queryClient = useQueryClient();
  const written = useWritten();
  const [capped, quiet] = [cap ?? proposed.frequencyCap, night ?? proposed.quietHours];
  const stored = { cap: cap !== null, messages: String(capped.messages), days: String(capped.days), night: night !== null, from: quiet.from, to: quiet.to };
  const { draft, edit, sending, reset } = useEdits(stored);
  // What is typed under a switch that is off changes nothing.
  const capDiffers = draft.cap !== stored.cap || (draft.cap && (draft.messages !== stored.messages || draft.days !== stored.days));
  const nightDiffers = draft.night !== stored.night || (draft.night && (draft.from !== stored.from || draft.to !== stored.to));
  const dirty = isAdmin && (capDiffers || nightDiffers);
  useDirty(unsaved, 'cap', dirty);
  const wrong = {
    messages: draft.cap && !between(draft.messages, FREQUENCY_CAP.messagesMax) ? `A whole number, from 1 to ${FREQUENCY_CAP.messagesMax}.` : null,
    days: draft.cap && !between(draft.days, FREQUENCY_CAP.daysMax) ? `A whole number, from 1 to ${FREQUENCY_CAP.daysMax}.` : null,
    night: !draft.night ? null : !draft.from || !draft.to ? 'Give both times.' : draft.from === draft.to ? 'The same time twice is no night. Give two, or switch it off.' : null,
  };
  const ready = Object.values(wrong).every((one) => one === null);
  const save = useAct({
    mutationFn: () =>
      deliveryApi.changeLimits(database.id, {
        ...(capDiffers ? { frequencyCap: draft.cap ? { messages: Number(draft.messages), days: Number(draft.days) } : null } : {}),
        ...(nightDiffers ? { quietHours: draft.night ? { from: draft.from, to: draft.to } : null } : {}),
      }),
    onMutate: sending,
    onSuccess: (now) => {
      // Before what was typed is let go: the read that follows may fail, and the old values would come back.
      queryClient.setQueryData(peopleKey(database.id, 'limits'), now);
      reset();
      toast.success('Limits saved.');
      void written('limits');
    },
  });
  const problem = (why: string | null, otherwise?: string) => (why ? <span className="text-destructive">{why}</span> : otherwise);
  return (
    <Card data-testid="cap-and-night">
      <CardHeader>
        <CardTitle>How often, and when</CardTitle>
        <CardDescription>For marketing messages, over the whole email database. Receipts, service messages, confirmations and tests are outside both.</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-5"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (dirty && ready) save.mutate();
          }}
        >
          <div className="space-y-3">
            <Toggle
              checked={draft.cap}
              disabled={!isAdmin}
              onChange={(on) => edit({ cap: on })}
              label="Limit how often one person is written to"
              explains="Whoever has received that many is skipped by a campaign, and by the issues of the newsletters that follow this limit. The campaign says how many it will skip before you send, and you can write to them afterwards. Welcome messages are not counted and not skipped."
            />
            {draft.cap ? (
              <div className="grid grid-cols-1 items-start gap-4 pl-12 sm:grid-cols-2">
                <Field label="Marketing messages" hint={problem(wrong.messages, 'To one person, at most.')}>
                  {(id, hint) => <Input id={id} className="numeric" inputMode="numeric" autoComplete="off" disabled={!isAdmin} aria-invalid={wrong.messages !== null} aria-describedby={hint} value={draft.messages} onChange={(event) => edit({ messages: event.target.value })} />}
                </Field>
                <Field label="In so many days" hint={problem(wrong.days, 'Counted back from each message.')}>
                  {(id, hint) => <Input id={id} className="numeric" inputMode="numeric" autoComplete="off" disabled={!isAdmin} aria-invalid={wrong.days !== null} aria-describedby={hint} value={draft.days} onChange={(event) => edit({ days: event.target.value })} />}
                </Field>
              </div>
            ) : null}
          </div>
          <div className="space-y-3">
            <Toggle
              checked={draft.night}
              disabled={!isAdmin}
              onChange={(on) => edit({ night: on })}
              label="Let people sleep"
              explains="A message that would arrive at night waits for the morning, and is never dropped. It is so for campaigns, for welcome messages, and for the issues of the newsletters that choose it."
            />
            {draft.night ? (
              <div className="space-y-1.5 pl-12">
                <div className="grid grid-cols-2 items-start gap-4 sm:max-w-xs">
                  <Field label="From">{(id) => <Input id={id} type="time" disabled={!isAdmin} aria-invalid={wrong.night !== null} value={draft.from} onChange={(event) => edit({ from: event.target.value })} />}</Field>
                  <Field label="Until">{(id) => <Input id={id} type="time" disabled={!isAdmin} aria-invalid={wrong.night !== null} value={draft.to} onChange={(event) => edit({ to: event.target.value })} />}</Field>
                </div>
                <p className="text-[13px] text-muted-foreground">{problem(wrong.night, `By the clock of each person. Whoever has no timezone has that of the email database, ${database.timezone.replaceAll('_', ' ')}.`)}</p>
              </div>
            ) : null}
            {nightDiffers && stored.night ? <p className="text-[13px]">What waits for the morning already leaves when it was going to.</p> : null}
          </div>
          <ActProblem error={save.error} />
          {isAdmin ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={save.isPending || !dirty || !ready}>
                Save
              </Button>
              {dirty ? <span className="text-[13px] text-muted-foreground">{save.isPending ? 'Saving' : 'Not saved yet'}</span> : null}
            </div>
          ) : (
            <p className="text-[13px] text-muted-foreground">Only an Admin changes these limits.</p>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

// --- The guard -------------------------------------------------------------------

function Guard({ limits: { guard }, unsaved }: { limits: Limits; unsaved: Unsaved }) {
  const { database, isAdmin } = usePeople();
  const queryClient = useQueryClient();
  const written = useWritten();
  const stored = { bouncePercent: String(guard.bouncePercent), complaintPercent: String(guard.complaintPercent) };
  const { draft: typed, edit, sending, reset } = useEdits(stored);
  const empty = Object.values(typed).some((value) => value.trim() === '');
  useDirty(unsaved, 'guard', Object.keys(editsOf(typed, stored)).length > 0);
  const changed = Object.fromEntries((['bouncePercent', 'complaintPercent'] as const).filter((field) => typed[field].trim() !== '' && Number(typed[field]) !== guard[field]).map((field) => [field, Number(typed[field])]));
  const save = useAct({
    mutationFn: () => deliveryApi.changeLimits(database.id, { guard: changed }),
    onMutate: sending,
    onSuccess: (now) => {
      // Before what was typed is let go: the read that follows may fail, and the old values would come back.
      queryClient.setQueryData(peopleKey(database.id, 'limits'), now);
      reset();
      toast.success('Limits saved.');
      void written('limits');
    },
  });
  const field = (name: 'bouncePercent' | 'complaintPercent', label: string, from: number) => (
    <Field label={label} hint={`${guard.defaults[name].toLocaleString()}% unless you change it, ${guard.maximums[name].toLocaleString()}% at most. Judged from ${from} such messages.`}>
      {(id, hint) => <Input id={id} type="number" inputMode="decimal" step="any" min={0.01} max={guard.maximums[name]} disabled={!isAdmin} aria-describedby={hint} value={typed[name]} onChange={(event) => edit({ [name]: event.target.value })} />}
    </Field>
  );
  return (
    <Card data-testid="guard">
      <CardHeader>
        <CardTitle>The guard</CardTitle>
        <CardDescription>
          Above these limits, mailbox providers begin to send your mail to spam. An issue or a campaign that passes one is paused, and waits for a person. Inlet looks at your transactional messages over {guard.windowDays} days too, tells your team when a limit is passed, and never stops a receipt.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            {field('bouncePercent', 'Refused for good, in % of accepted', guard.minimums.bounces)}
            {field('complaintPercent', 'Reported as spam, in % of delivered', guard.minimums.complaints)}
          </div>
          <ActProblem error={save.error} />
          {isAdmin ? (
            <Button type="submit" disabled={save.isPending || empty || Object.keys(changed).length === 0}>
              Save
            </Button>
          ) : (
            <p className="text-[13px] text-muted-foreground">Only an Admin changes these limits.</p>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

// --- A plan under way ---------------------------------------------------------------

const leavesNow = (waiting: number) => (waiting > 0 ? `${pluralize(waiting, 'message')} that ${waiting === 1 ? 'waits' : 'wait'} can leave at once, as fast as the connection sends.` : 'Nothing waits now.');
type Change = { state?: Warmup['state']; day?: number; advisory?: boolean };
const DONE = (change: Change) => (change.state === 'ended' ? 'The plan is over. Nothing is held.' : change.state === 'paused' ? 'Paused. The same day comes again.' : change.state === 'running' ? 'The plan goes on.' : change.day ? `Day ${change.day} begins now.` : change.advisory ? 'It only warns from now on.' : 'It holds what is beyond the day again.');

/** What cannot be taken back, or lets go what is held, asks first (8.1). */
type Asked = 'end' | 'advise' | 'advance';

function PlanCard({ plan }: { plan: Warmup }) {
  const { database, canEdit } = usePeople();
  const written = useWritten();
  const [asked, setAsked] = useState<Asked | null>(null);
  const change = useAct({
    mutationFn: (what: Change) => deliveryApi.changeWarmup(database.id, plan.id, what),
    onSuccess: async (_, what) => {
      setAsked(null);
      await written('warmups');
      toast.success(DONE(what));
    },
    onError: (error) => (asked === null ? toast.error(error instanceof ApiError ? error.message : 'That did not complete. Try again.') : undefined),
  });
  const { today } = plan;
  const volume = (plan.volumes[plan.day] ?? 0).toLocaleString();
  const ASKING: Record<Asked, { title: string; confirm: string; change: Change; says: string; then: string }> = {
    end: { title: `End the warm-up of ${plan.domain}?`, confirm: 'End the plan', change: { state: 'ended' }, says: 'Nothing holds the volume of this domain any more.', then: leavesNow(plan.waiting) },
    advise: { title: `Let ${plan.domain} send without a limit?`, confirm: 'Only warn', change: { advisory: true }, says: 'The plan goes on counting and warns when a day is passed, but holds nothing.', then: leavesNow(plan.waiting) },
    advance: {
      title: `Begin day ${plan.day + 1} now?`, confirm: `Begin day ${plan.day + 1}`, change: { day: plan.day + 1 }, says: `${volume} messages may then leave in a day, and what was sent today counts among them.`,
      then: 'A plan does not go back a day. Going faster than receivers get to know the domain is what a warm-up avoids.',
    },
  };
  const asking = ASKING[asked ?? 'end'];
  return (
    <Card data-testid="warmup">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <CardTitle className="flex flex-wrap items-center gap-2">
            <span className="break-all">{plan.domain}</span>
            {plan.state === 'paused' ? <Badge variant="outline">Paused</Badge> : null}
            {plan.advisory ? <Badge variant="outline">Only warns</Badge> : null}
          </CardTitle>
          <CardDescription>
            Day {plan.day} of {plan.days}. {plan.state === 'paused' ? 'The same day comes again until you go on.' : 'The next day comes when at least half of the volume was sent and few of it bounced or was reported. Otherwise the day comes again.'}
          </CardDescription>
        </div>
        {canEdit ? (
          <div className="flex flex-wrap gap-2">
            {plan.state === 'paused' ? (
              <Button variant="outline" size="sm" disabled={change.isPending} onClick={() => change.mutate({ state: 'running' })}>
                <PlayIcon />
                Go on
              </Button>
            ) : (
              <Button variant="outline" size="sm" disabled={change.isPending} onClick={() => change.mutate({ state: 'paused' })}>
                <PauseIcon />
                Pause
              </Button>
            )}
            {plan.day < plan.days ? (
              <Button variant="outline" size="sm" disabled={change.isPending} onClick={() => setAsked('advance')}>
                <ChevronsRightIcon />
                Begin day {plan.day + 1}
              </Button>
            ) : null}
            <Button variant="outline" size="sm" disabled={change.isPending} onClick={() => (plan.advisory ? change.mutate({ advisory: false }) : setAsked('advise'))}>
              {plan.advisory ? 'Hold again' : 'Only warn'}
            </Button>
            <Button variant="destructive-outline" size="sm" disabled={change.isPending} onClick={() => setAsked('end')}>
              End it
            </Button>
          </div>
        ) : null}
      </CardHeader>
      <CardContent className="grid grid-cols-1 gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
        {today ? (
          <div className="space-y-3 text-sm">
            <div className="space-y-2">
              <p className="numeric">
                <span className="text-2xl font-semibold tracking-tight">{today.left.toLocaleString()}</span> <span className="text-muted-foreground">more may be sent today</span>
              </p>
              <Progress value={Math.min(today.sent, today.volume)} max={today.volume} label={`Sent today from ${plan.domain}`} />
              <p className="numeric text-[13px] text-muted-foreground">
                {today.sent.toLocaleString()} of {today.volume.toLocaleString()} sent on {dayText(today.date)}, receipts included
              </p>
            </div>
            {today.over ? <Note>More was sent today than the plan allows, because {plan.advisory ? 'it only warns' : 'receipts are never held'}. Receivers may slow this domain down.</Note> : null}
            {plan.transactionalPerDay > 0 ? <p className="numeric text-[13px] text-muted-foreground">Of each day, receipts take about {plan.transactionalPerDay.toLocaleString()}, as they did last week.</p> : null}
            {plan.advisory ? null : (
              <p>
                {plan.waiting === 0
                  ? 'No message waits for this plan.'
                  : `${pluralize(plan.waiting, 'message')} ${plan.waiting === 1 ? 'waits' : 'wait'}.${plan.finishesOn ? ` The last leaves on ${dayText(plan.finishesOn)} if every day goes well.` : ` Receipts take the whole volume of this day, so ${plan.waiting === 1 ? 'it leaves' : 'they leave'} only once the plan goes on.`}`}
              </p>
            )}
          </div>
        ) : null}
        <WarmupChart volumes={plan.volumes} day={plan.day} />
      </CardContent>
      <ConfirmDialog
        open={asked !== null}
        onOpenChange={(open) => (change.reset(), open || setAsked(null))}
        title={asking.title}
        confirmLabel={asking.confirm}
        pendingLabel="Saving"
        pending={change.isPending}
        onConfirm={() => change.mutate(asking.change)}
        description={
          <>
            <p>
              The plan is on day {plan.day} of {plan.days}. {asking.says}
            </p>
            <p className="text-foreground">{asking.then}</p>
          </>
        }
      >
        <ActProblem error={asked === null ? null : change.error} />
      </ConfirmDialog>
    </Card>
  );
}

// --- Planning one ----------------------------------------------------------------------

/** EM-265: the volumes are shown before anything is started. */
export function NewWarmup() {
  const { database, canEdit } = usePeople();
  const { go } = usePlace();
  const written = useWritten();
  const domains = useDomains();
  const [domainId, setDomainId] = useState('');
  const [typed, setTyped] = useState({ firstVolume: '50', targetVolume: '5000', days: '14' });
  const [mode, setMode] = useState<'hold' | 'advise'>('hold');
  const [first, target, days] = [Number(typed.firstVolume), Number(typed.targetVolume), Number(typed.days)];
  const problems = {
    firstVolume: !Number.isInteger(first) || first < WARMUP.firstVolumeMin ? `A whole number, ${WARMUP.firstVolumeMin} or more.` : null,
    targetVolume: !Number.isInteger(target) || target < first || target > WARMUP.targetVolumeMax ? 'A whole number, no lower than the first day.' : null,
    days: !Number.isInteger(days) || days < WARMUP.daysMin || days > WARMUP.daysMax ? `From ${WARMUP.daysMin} to ${WARMUP.daysMax} days.` : null,
  };
  const valid = Object.values(problems).every((problem) => problem === null);
  const chosen = domains.data?.find(({ id }) => id === domainId) ?? domains.data?.[0];
  const start = useAct({
    mutationFn: () => deliveryApi.startWarmup(database.id, { domainId: chosen!.id, firstVolume: first, targetVolume: target, days, advisory: mode === 'advise' }),
    onSuccess: async () => {
      go({ open: null }, { replace: true, settled: true });
      toast.success('The warm-up begins today.');
      await written('warmups');
    },
  });
  const number = (name: keyof typeof typed, label: string, hint: string) => (
    <Field label={label} hint={problems[name] ? <span className="text-destructive">{problems[name]}</span> : hint}>
      {(id, hintId) => <Input id={id} type="number" inputMode="numeric" aria-invalid={problems[name] !== null} aria-describedby={hintId} value={typed[name]} onChange={(event) => setTyped({ ...typed, [name]: event.target.value })} />}
    </Field>
  );
  return (
    <div className="space-y-5">
      <ViewHeader back="Sending limits" title="Plan a warm-up" />
      {!canEdit ? (
        <EmptyState title="A Creator or an Admin plans a warm-up" description="Ask one of them, and send them this page." />
      ) : domains.error ? (
        <Failed error={domains.error} retry={domains.refetch} />
      ) : !domains.data ? (
        <Skeleton className="h-64" />
      ) : !chosen ? (
        <EmptyState
          title="Add a domain first"
          description="A plan is about one of your sending domains."
          action={
            <Button asChild>
              <DeliveryLink panel="domains" open="new-domain" className="">
                Add a domain
              </DeliveryLink>
            </Button>
          }
        />
      ) : (
        <form
          className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            start.mutate();
          }}
        >
          <Card>
            <CardContent className="space-y-4 pt-5">
              <Field label="Domain">
                {(id) => (
                  <select id={id} className="select-native w-full" value={chosen.id} onChange={(event) => (start.reset(), setDomainId(event.target.value))}>
                    {domains.data.map((domain) => (
                      <option key={domain.id} value={domain.id}>
                        {domain.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              {number('firstVolume', 'Messages on the first day', '50 is a careful start for a domain that never sent.')}
              {number('targetVolume', 'Messages on the last day', 'What you want to send in a day afterwards.')}
              {number('days', 'Days', 'Two weeks or more for thousands a day.')}
              <RadioGroup aria-label="Beyond the volume of the day" value={mode} onValueChange={(value) => setMode(value as typeof mode)}>
                <Choice value="hold" label="Hold what is beyond the day" explains="Marketing and service messages wait for the next day. Receipts never wait." />
                <Choice value="advise" label="Only warn" explains="Nothing waits. The page says when a day is passed." />
              </RadioGroup>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>What it will let through</CardTitle>
              <CardDescription>Days are those of {database.timezone}. A day comes again when too little was sent to learn from it, so a plan may last longer than this.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {valid ? <WarmupChart volumes={warmupVolumes(first, target, days)} /> : <p className="text-sm text-muted-foreground">Correct the figures to see the plan.</p>}
              <ActProblem error={start.error} />
              <Button type="submit" disabled={!valid || start.isPending}>
                Start today
              </Button>
            </CardContent>
          </Card>
        </form>
      )}
    </div>
  );
}
