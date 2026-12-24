import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ChevronsRightIcon, PauseIcon, PlayIcon, PlusIcon } from 'lucide-react';
import { toast } from 'sonner';
import { WARMUP, warmupVolumes } from '@inlet/shared/email';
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
import { Choice, Failed, Field, peopleKey, Progress, useAct, useEdits, usePeople, usePlace, ViewHeader } from './parts';
import { WarmupChart } from './warmup-chart';

/** The guard (EM-260, EM-261) and warm-up plans (EM-265 to EM-268). The frequency cap and quiet hours come with Release 11. */
export function LimitsPanel() {
  const { database, canEdit } = usePeople();
  const { to } = usePlace();
  const limits = useQuery({ queryKey: peopleKey(database.id, 'limits'), queryFn: () => deliveryApi.limits(database.id) });
  const warmups = useQuery({ queryKey: peopleKey(database.id, 'warmups'), queryFn: () => deliveryApi.warmups(database.id), refetchInterval: 60_000 });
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
        {warmups.error ? (
          <Failed error={warmups.error} retry={warmups.refetch} />
        ) : !warmups.data ? (
          <Skeleton className="h-40" />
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
      {limits.error ? <Failed error={limits.error} retry={limits.refetch} /> : !limits.data ? <Skeleton className="h-40" /> : <Guard limits={limits.data} />}
    </div>
  );
}

// --- The guard -------------------------------------------------------------------

function Guard({ limits: { guard } }: { limits: Limits }) {
  const { database, isAdmin } = usePeople();
  const written = useWritten();
  const { draft: typed, edit, reset } = useEdits({ bouncePercent: String(guard.bouncePercent), complaintPercent: String(guard.complaintPercent) });
  const changed = Object.fromEntries((['bouncePercent', 'complaintPercent'] as const).filter((field) => typed[field].trim() !== '' && Number(typed[field]) !== guard[field]).map((field) => [field, Number(typed[field])]));
  const save = useAct({
    mutationFn: () => deliveryApi.changeLimits(database.id, changed),
    onSuccess: async () => {
      await written('limits');
      reset();
      toast.success('Limits saved.');
    },
  });
  const field = (name: 'bouncePercent' | 'complaintPercent', label: string, from: number) => (
    <Field label={label} hint={`${guard.defaults[name].toLocaleString()}% unless you change it, ${guard.maximums[name].toLocaleString()}% at most. Judged from ${from} such messages.`}>
      {(id, hint) => <Input id={id} type="number" inputMode="decimal" step="any" min={0.01} max={guard.maximums[name]} disabled={!isAdmin} aria-describedby={hint} value={typed[name]} onChange={(event) => edit({ [name]: event.target.value })} />}
    </Field>
  );
  return (
    <div className="settings">
      <AskBeforeLeaving when={Object.keys(changed).length > 0} lost="The limits you typed are not saved." />
      <Card>
        <CardHeader>
          <CardTitle>The guard</CardTitle>
          <CardDescription>
            Above these limits, mailbox providers begin to send your mail to spam. Inlet looks at your transactional messages over {guard.windowDays} days, tells your team when a limit is passed, and never stops a receipt.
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
              <Button type="submit" disabled={save.isPending || Object.keys(changed).length === 0}>
                Save
              </Button>
            ) : (
              <p className="text-[13px] text-muted-foreground">Only an Admin changes these limits.</p>
            )}
          </form>
        </CardContent>
      </Card>
    </div>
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
