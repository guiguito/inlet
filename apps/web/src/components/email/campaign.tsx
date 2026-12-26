import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { DownloadIcon } from 'lucide-react';
import { toast } from 'sonner';
import { firstTenth, planOf, type Plan } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { contentOfB, hasStarted, isOver, nounOf, receiving, releasedPeople, sendingsApi, type GoalResults, type Sending, type SendingReport, type TestResults, type Wait } from '@/lib/email-sendings';
import type { Newsletter } from '@/lib/email-newsletters';
import { formatDateTime, languageName, pluralize } from '@/lib/format';
import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { CampaignActs, CampaignHeader, notWrittenTo, Why } from './campaign-acts';
import { CampaignEditor, GuardField } from './campaign-editor';
import { ActProblem, DeliveryLink, Note, percentText } from './delivery-parts';
import { calledLanguage } from './message-words';
import { Failed, peopleKey, useAct, usePeople, usePlace, ViewHeader } from './parts';
import { PlanField } from './plan-field';
import { Preview, Switcher } from './preview';
import { Days, Detail, Links, Outcomes, RATES, Rows, Titled } from './report';
import { COLUMNS, RateFigure, Strip } from './report-parts';
import { WebPageCard } from './web-page';
import { SendDialog, sumOf, type SendAct } from './send-dialog';
import { BothTimes, Countdown, Difference, GuardFigures, LeftOut, people, SendingLink, SendingState, spanText, useMaySend, useNewsletter, usePreviewOf, useSending, useSendingWritten, WaveTable, WaveTrack } from './sending-parts';

/** One issue or campaign: written until it leaves, and then its control room (EM-670, EM-671). */

export function CampaignPage({ campaignId }: { campaignId: string }) {
  const sending = useSending(campaignId);
  const newsletter = useNewsletter(sending.data?.issue?.newsletterId ?? null);
  const [unsaved, setUnsaved] = useState(false);
  const noun = nounOf(campaignId);
  if (sending.isLoading || newsletter.isLoading) return <Skeleton className="h-96" />;
  if (!sending.data || (sending.data.issue && !newsletter.data)) {
    const error = sending.error ?? newsletter.error;
    const gone = error instanceof ApiError && error.code === 'not_found';
    return (
      <div className="space-y-5">
        <ViewHeader back={noun.one === 'issue' ? 'Newsletters' : 'Campaigns'} title={gone ? `No such ${noun.one}` : `This ${noun.one} could not be read`} />
        {gone ? <EmptyState title="It has been deleted, or never existed" /> : <Failed error={error} retry={() => Promise.all([sending.refetch(), newsletter.refetch()])} />}
      </div>
    );
  }
  // One that begins to leave while somebody types keeps their words on the page until they are safe.
  const written = !hasStarted(sending.data) && !isOver(sending.data);
  return written || unsaved ? <CampaignEditor sending={sending.data} newsletter={newsletter.data ?? null} onUnsaved={setUnsaved} /> : <ControlRoom sending={sending.data} newsletter={newsletter.data ?? null} />;
}

function ControlRoom({ sending, newsletter }: { sending: Sending; newsletter: Newsletter | null }) {
  const { canEdit } = usePeople();
  const { may, service } = useMaySend(sending);
  const [asking, setAsking] = useState<{ act: SendAct; winner?: 'a' | 'b' } | null>(null);
  const ask = (act: SendAct) => setAsking({ act });
  const { state, audience, waves, test, goal, guard } = sending;
  const failed = sumOf(sending, 'failed') + sumOf(sending, 'unknown');
  const underWay = state === 'sending' || state === 'paused';
  return (
    <div className="space-y-5" data-testid="control-room">
      <CampaignHeader sending={sending} meta={<Times sending={sending} />} acts={<CampaignActs sending={sending} onAsk={ask} />} />
      {canEdit && service && !may ? <p className="text-[13px] text-muted-foreground">Only an Admin sends a service campaign, or lets one go on. You can pause it or stop it.</p> : null}
      <Why sending={sending} onAsk={ask} />
      {sending.changes ? (
        <Note tone="plain">
          <p>
            What was written after it was scheduled is not in it. It is kept as a draft: <SendingLink id={sending.changes.id}>{sending.changes.name}</SendingLink>.
          </p>
        </Note>
      ) : null}
      <Card>
        <CardContent className="grid grid-cols-1 gap-x-8 gap-y-5 pt-5 lg:grid-cols-[minmax(0,1fr)_16rem]">
          <div className="min-w-0 space-y-4">
            <Progress sending={sending} />
            {isOver(sending) ? null : <NextWave sending={sending} />}
            {underWay && failed > 0 && may ? (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t pt-3 text-sm">
                <p className="numeric min-w-0 flex-1 basis-60">{pluralize(failed, 'message')} failed, or nobody knows whether {failed === 1 ? 'it' : 'they'} left.</p>
                <Button size="sm" variant="outline" onClick={() => ask('retry')}>
                  Send them again
                </Button>
              </div>
            ) : null}
          </div>
          {guard ? (
            <div className="min-w-0 space-y-2 lg:border-l lg:pl-6">
              <h3 className="text-sm font-medium">The guard</h3>
              <GuardFigures guard={guard} />
            </div>
          ) : null}
        </CardContent>
        {waves.length > 0 ? (
          <div className="border-t">
            <WaveTable sending={sending} />
          </div>
        ) : null}
      </Card>
      {test ? <Test sending={sending} test={test} onChoose={may ? (winner) => setAsking({ act: 'choose', winner }) : null} /> : null}
      {goal ? <Goal goal={goal} sending={sending} /> : null}
      {newsletter ? <WebPageCard sending={sending} newsletter={newsletter} /> : null}
      {audience && waves.length > 0 ? <CampaignReport sending={sending} /> : null}
      <Words sending={sending} defaultLanguage={newsletter?.defaultLanguage} />
      {asking ? <SendDialog key={asking.act} sending={sending} act={asking.act} {...(asking.winner ? { winner: asking.winner } : {})} onClose={() => setAsking(null)} /> : null}
    </div>
  );
}

function Times({ sending: { startedAt, finishedAt } }: { sending: Sending }) {
  if (!startedAt) return null;
  return (
    <span className="numeric">
      Began {formatDateTime(startedAt)}
      {finishedAt ? `, over ${formatDateTime(finishedAt)}` : ''}
    </span>
  );
}

// --- Where it is ----------------------------------------------------------------------------

function Progress({ sending }: { sending: Sending }) {
  const { audience, waves } = sending;
  if (!audience) return <p className="text-sm">Choosing who receives it. This takes a moment.</p>;
  const all = receiving(sending);
  const taken = sumOf(sending, 'accepted');
  const left = notWrittenTo(sending);
  return (
    <div className="space-y-2.5">
      <p className="numeric text-[22px] font-semibold leading-tight tracking-tight">
        Sent to {taken.toLocaleString()} of {people(all)}
      </p>
      <WaveTrack sending={sending} />
      <p className="numeric text-[13px] text-muted-foreground">
        {releasedPeople(sending).toLocaleString()} released in {pluralize(waves.length, 'wave')}
        {left > 0 ? `, ${left.toLocaleString()} ${isOver(sending) ? 'never written to' : 'still to be written to'}` : ''}
        {audience.heldOut > 0 ? `, ${audience.heldOut.toLocaleString()} held out to compare` : ''}.
      </p>
      <LeftOut leftOut={audience.leftOut} />
    </div>
  );
}

const dateText = (at: string, time: Intl.DateTimeFormatOptions = {}) => new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', ...time }).format(new Date(at));
/** EM-227, EM-266, EM-621: what was released waits for the morning, for the next day of a warm-up or for the quota, and until when. */
function Waits({ waits, all }: { waits: Wait[]; /** Everybody was released. */ all: boolean }) {
  const { database } = usePeople();
  const dayIn = (at: string) => dateText(at, { timeZone: database.timezone });
  const why = ({ for: what, connection, domain, people: count, until, expectedEnd }: Wait): ReactNode => {
    const them = `${pluralize(count, 'message')} ${count === 1 ? 'waits' : 'wait'}`;
    switch (what) {
      case 'quiet_hours':
        return (
          <>
            {them} for the end of the quiet hours of whoever {count === 1 ? 'it is' : 'they are'} for. {until === expectedEnd ? (count === 1 ? 'It leaves' : 'They leave') : 'The first leaves'} on <BothTimes at={until!} timezone={database.timezone} />
            {until === expectedEnd ? '' : <>, and the last on <BothTimes at={expectedEnd!} timezone={database.timezone} /></>}.
          </>
        );
      case 'warmup':
        return (
          <>
            {them} for the next day of the warm-up of {domain}, which begins on <BothTimes at={until!} timezone={database.timezone} />.{' '}
            {expectedEnd ? `${count === 1 ? 'It should leave' : 'The last should leave'} on ${dayIn(expectedEnd)} if every day goes well.` : 'Receipts take the whole volume of each day, so nobody can say when they leave.'} <DeliveryLink panel="limits">See what each day lets through</DeliveryLink>
          </>
        );
      case 'quota':
        return (
          <>
            {them} for the daily quota of {connection}, which renews {until ? <>on <BothTimes at={until} timezone={database.timezone} /></> : 'little by little'}. {all ? 'It should finish' : count === 1 ? 'It should leave' : 'The last of them should leave'} around {dayIn(expectedEnd!)}.
          </>
        );
      default:
        return `${them}.`;
    }
  };
  return (
    <div className="numeric space-y-1" data-testid="waits">
      {waits.map((one, index) => (
        <p key={one.for}>
          {all && index === 0 ? 'Everybody was released. ' : ''}
          {why(one)}
        </p>
      ))}
    </div>
  );
}

/** EM-612: what comes next, when, and what it waits for. */
function NextWave({ sending }: { sending: Sending }) {
  const { may } = useMaySend(sending);
  const [planning, setPlanning] = useState(false);
  const { nextWave: next, test, state, audience, news, held, waits } = sending;
  const all = !test?.waiting && (!next || next.people === 0);
  const still = state === 'paused' || state === 'held';
  const words = () => {
    if (!audience) return null;
    if (test?.waiting) {
      return test.decidesAt ? (
        <>
          The others wait for the version that wins. <Countdown to={test.decidesAt} over="It is being decided" />, by {typeof sending.draft.test?.choose === 'object' && sending.draft.test.choose.by === 'goal' ? 'the goal' : 'clicks'}.
        </>
      ) : typeof sending.draft.test?.choose === 'object' ? (
        'The others wait for the version that wins. The time to decide begins once the last message of the test has left.'
      ) : (
        'The others wait for the version you choose, below.'
      );
    }
    if (!next || next.people === 0) return still || waits.length > 0 ? null : 'Everybody was released. The last messages are leaving.';
    const wave = (
      <span className="numeric font-medium">
        Next, wave {next.number}: {people(next.people)}.
      </span>
    );
    if (state === 'paused') return <>{wave} It waits until somebody resumes it.</>;
    if (held) return <>{wave} It waits for you.</>;
    if (next.release === 'by_hand') return <>{wave} It leaves when somebody releases it.</>;
    if (next.at === null) return <>{wave} It leaves by itself, some time after the one before has left.</>;
    const silent = news && news.silent > 0 ? ` Nothing is heard yet of ${news.silent.toLocaleString()} of ${news.accepted.toLocaleString()} messages.` : '';
    return (
      <>
        {wave} <Countdown to={next.at} over="It is due" />, if the guard finds nothing.{silent}
      </>
    );
  };
  const said = words();
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      {said || waits.length > 0 ? (
        <div className="min-w-0 flex-1 basis-60 space-y-2">
          {waits.length > 0 ? <Waits waits={waits} all={all} /> : null}
          {said ? <p data-testid="next-wave">{said}</p> : null}
        </div>
      ) : null}
      {may && next && next.people > 0 ? (
        <Button size="sm" variant="outline" onClick={() => setPlanning(true)}>
          Change the plan
        </Button>
      ) : null}
      {planning ? <PlanDialog sending={sending} onClose={() => setPlanning(false)} /> : null}
    </div>
  );
}

/** EM-604: the plan and the guard of what is under way, which take effect at once. */
function PlanDialog({ sending: opened, onClose }: { sending: Sending; onClose: () => void }) {
  const { database } = usePeople();
  const written = useSendingWritten();
  const [sending] = useState(opened);
  const { draft, revision, nextWave } = sending;
  const [plan, setPlan] = useState(draft.plan);
  const [guard, setGuard] = useState(draft.guard);
  const left = receiving(sending) - releasedPeople(sending);
  const next = nextWave?.number ?? 1;
  const noun = nounOf(sending.id).one;
  const before = sending.waves.at(-1);
  /** When everyone left would leave: the time of the plan after the wave before (EM-612), whose first tenth is behind. */
  const words = (one: Plan | null) => {
    const { everyMinutes } = planOf({ plan: one, skipFirstTenth: draft.skipFirstTenth }, receiving(sending));
    const every = spanText(everyMinutes * 60);
    if (!before) {
      const tenth = draft.skipFirstTenth ? null : firstTenth(receiving(sending));
      const first = tenth && 'steps' in tenth && 'people' in tenth.steps[0]! ? tenth.steps[0].people : null;
      return first === null ? `${people(left)}, as soon as the ${noun} goes on.` : `A first tenth of ${people(first)} as soon as the ${noun} goes on, and everyone else ${every} after it, if nothing is wrong.`;
    }
    // EM-618: nobody after the test leaves before a version has won, whatever the plan says.
    const won = sending.test?.waiting ? ', once a version has won' : '';
    if (before.handedOverAt === null) return `${people(left)}${won}, ${every} after the last message of the wave before has left, if nothing is wrong.`;
    const at = new Date(Date.parse(before.handedOverAt) + everyMinutes * 60_000);
    return at.getTime() <= Date.now() ? won ? `${people(left)}${won}, if nothing is wrong.` : `${people(left)}. The ${every} after the wave before have passed, so they leave at once if nothing is wrong.` : won ? `${people(left)}${won}, and not before ${formatDateTime(at)}, ${every} after the wave before.` : `${people(left)}, ${every} after the wave before: ${formatDateTime(at)}, if nothing is wrong.`;
  };
  const changed = JSON.stringify([plan, guard]) !== JSON.stringify([draft.plan, draft.guard]);
  const save = useAct({
    mutationFn: () => sendingsApi.save(database.id, sending.id, { revision, ...(JSON.stringify(plan) === JSON.stringify(draft.plan) ? {} : { plan }), ...(JSON.stringify(guard) === JSON.stringify(draft.guard) ? {} : { guard }) }),
    onSuccess: (now) => {
      void written(now);
      toast.success('The new plan holds from now on.');
      onClose();
    },
  });
  const stale = save.error instanceof ApiError && save.error.code === 'stale_revision';
  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="pr-6">Change how the rest leaves</DialogTitle>
          <DialogDescription>
            {people(left)} {left === 1 ? 'is' : 'are'} not released yet. What was released goes on. A percentage is of everybody, {receiving(sending).toLocaleString()} in all.
          </DialogDescription>
        </DialogHeader>
        <PlanField plan={plan} onChange={setPlan} count={receiving(sending)} disabled={save.isPending} underWay={{ next, left, words }} />
        <GuardField guard={guard} onChange={setGuard} disabled={save.isPending} />
        {stale ? (
          <p role="alert" className="text-[13px] text-destructive">
            Somebody changed this {noun} since you opened this. Nothing was changed. Close it, look, and begin again.
          </p>
        ) : (
          <ActProblem error={save.error} lost="No answer came. Close this and look at what comes next before you try again." />
        )}
        <DialogFooter>
          <Button variant="outline" disabled={save.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!changed || save.isPending} onClick={() => save.mutate()}>
            Use it for the {people(left)} left
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// --- What it did ------------------------------------------------------------------------------

/** EM-619: each version with its figures, and whether anybody can tell. */
function Test({ sending, test, onChoose }: { sending: Sending; test: TestResults; onChoose: ((winner: 'a' | 'b') => void) | null }) {
  const { audience, draft } = sending;
  const over = isOver(sending);
  const others = !over && (audience?.size ?? 0) > test.size;
  const out = test.size > 0 && (audience?.released ?? 0) >= test.size;
  const main = Object.keys(draft.content).find((language) => draft.content[language]!.subject) ?? '';
  const says = { a: draft.test?.what === 'sender_name' ? (draft.senderName ?? 'The name of the sender') : (draft.content[main]?.subject ?? ''), b: draft.test?.what === 'sender_name' ? draft.test.b.senderName : (contentOfB(draft.content, draft.test)[main]?.subject ?? '') };
  const chosen = test.winner?.toUpperCase();
  if (test.size === 0) {
    return (
      <Titled title="The test of two versions">
        <CardContent>
          <p className="text-sm">There were too few people for a test. Everybody receives A.</p>
        </CardContent>
      </Titled>
    );
  }
  const share = ({ count, of }: { count: number; of: number }) => `${count.toLocaleString()} of ${of.toLocaleString()}${of > 0 ? `, ${percentText(count / of)}` : ''}`;
  // Of nobody, a click tells nothing: "0 of 0" would read as a version that nobody clicked.
  const tracked = test.clicks.a.of + test.clicks.b.of > 0;
  const rows: { label: string; a: string; b: string }[] = [
    { label: 'Taken by the provider', a: test.figures.a.accepted.toLocaleString(), b: test.figures.b.accepted.toLocaleString() },
    { label: 'Delivered', a: test.figures.a.delivered.toLocaleString(), b: test.figures.b.delivered.toLocaleString() },
    { label: 'Unsubscribed', a: test.figures.a.unsubscribed.toLocaleString(), b: test.figures.b.unsubscribed.toLocaleString() },
    ...(tracked ? [{ label: 'Clicked, of those tracked', a: share(test.clicks.a), b: share(test.clicks.b) }] : []),
    ...(test.goal ? [{ label: 'Did it after, of those delivered', a: share(test.goal.a), b: share(test.goal.b) }] : []),
    ...(test.counted && (test.counted.a.clicks !== null || test.counted.b.clicks !== null) ? [{ label: 'Clicks in total, which are no people', a: (test.counted.a.clicks ?? 0).toLocaleString(), b: (test.counted.b.clicks ?? 0).toLocaleString() }] : []),
    ...(test.counted && (test.counted.a.opens !== null || test.counted.b.opens !== null) ? [{ label: 'Openings in total, which are no people', a: (test.counted.a.opens ?? 0).toLocaleString(), b: (test.counted.b.opens ?? 0).toLocaleString() }] : []),
  ];
  return (
    <Card data-testid="test-results">
      <CardHeader>
        <CardTitle>The test of two versions</CardTitle>
        <CardDescription>
          {test.winner
            ? test.winnerBy === 'unclear'
              ? 'Nobody could tell which was better, so the others receive A.'
              : `${chosen} was chosen by ${test.winnerBy === 'rule' ? 'the rule you set' : 'your team'}${test.winnerAt ? `, ${formatDateTime(test.winnerAt)}` : ''}. What left after that is not in these figures.`
            : out
              ? 'Everybody of the test was released.'
              : 'The test is still leaving.'}
        </CardDescription>
      </CardHeader>
      <Table>
        <caption className="sr-only">Version A and version B, side by side</caption>
        <TableHeader>
          <TableRow>
            <TableHead>
              <span className="sr-only">Figure</span>
            </TableHead>
            {(['a', 'b'] as const).map((version) => (
              <TableHead key={version} className="min-w-28 whitespace-normal py-2 text-right align-top">
                Version {version.toUpperCase()}
                {says[version] ? <span className="block break-words font-normal text-muted-foreground" dir="auto">{says[version]}</span> : null}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(({ label, a, b }) => (
            <TableRow key={label}>
              <TableCell>{label}</TableCell>
              <TableCell className="numeric text-right">{a}</TableCell>
              <TableCell className="numeric text-right">{b}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <CardContent className="space-y-3 pt-4">
        {test.goal ? (
          <div>
            <h4 className="text-[13px] font-medium">By the goal</h4>
            <Difference of={test.goal} better="B does better." worse="A does better." />
          </div>
        ) : null}
        <div>
          <h4 className="text-[13px] font-medium">By clicks</h4>
          {tracked ? <Difference of={test.clicks} better="B does better." worse="A does better." /> : <p className="text-[13px] text-muted-foreground">Nobody who received it is tracked one by one, so clicks cannot tell the two apart.</p>}
        </div>
        {test.counted === null ? <p className="text-[13px] text-muted-foreground">Clicks and openings in total are not shown any more: the others received {chosen ?? 'the version that won'} too, and theirs cannot be told apart.</p> : null}
        {test.note ? <p className="text-[13px]">{test.note}</p> : null}
        {onChoose && out && test.winner === null ? (
          <div className="flex flex-wrap gap-2 border-t pt-4">
            {(['a', 'b'] as const).map((version) => (
              <Button key={version} size="sm" variant="outline" onClick={() => onChoose(version)}>
                {others ? `Choose ${version.toUpperCase()} for the others` : `Choose ${version.toUpperCase()}`}
              </Button>
            ))}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

/** EM-625, EM-626: after, and not because of, unless some were held out. */
function Goal({ goal, sending }: { goal: GoalResults; sending: Sending }) {
  const { comparison } = goal;
  const share = ({ count, of }: { count: number; of: number }) => `${count.toLocaleString()} of ${of.toLocaleString()}${of > 0 ? `, ${percentText(count / of)}` : ''}`;
  return (
    <Card data-testid="goal-results">
      <CardHeader>
        <CardTitle>The goal</CardTitle>
        <CardDescription>
          <span className="break-all font-mono text-[12.5px]">{sending.draft.goal?.event}</span>, within {spanText((sending.draft.goal?.windowHours ?? 0) * 3_600)} of the message.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="numeric">
          <span className="font-medium">{people(goal.reached)} did it after the message</span>
          {goal.share === null ? '' : `, ${percentText(goal.share)} of the ${goal.delivered.toLocaleString()} it was delivered to`}.{goal.medianMinutes === null ? '' : ` Half of them within ${spanText(goal.medianMinutes * 60)}.`}
        </p>
        {comparison ? (
          <div className="space-y-1.5 border-t pt-3">
            <h4 className="text-[13px] font-medium">Because of it?</h4>
            <dl className="numeric grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-0.5">
              <dt className="text-muted-foreground">Meant to receive it</dt>
              <dd>{share(comparison.treated)}</dd>
              <dt className="text-muted-foreground">Held out</dt>
              <dd>{share(comparison.heldOut)}</dd>
            </dl>
            <Difference of={comparison} better="More people did it because of the message." worse="Fewer people did it because of the message." />
          </div>
        ) : (
          <p className="text-[13px] text-muted-foreground">After it, which is not because of it: nobody was held out to compare with.</p>
        )}
        {goal.withoutUserId > 0 ? <p className="numeric text-[13px]">{people(goal.withoutUserId)} without a user ID {goal.withoutUserId === 1 ? 'is' : 'are'} in no share: nobody can tell what they did in the product.</p> : null}
        {goal.note ? <p className="text-[13px]">{goal.note}</p> : null}
        <p className="numeric text-[13px] text-muted-foreground">
          {goal.final ? 'The time is over, and these figures do not change any more.' : goal.until ? `Counted until ${formatDateTime(goal.until)}, as far as is known.` : ''}
          {goal.refreshedAt && !goal.final ? ` Read from the product each hour, the last time ${formatDateTime(goal.refreshedAt)}.` : ''}
        </p>
      </CardContent>
    </Card>
  );
}

const WHAT: Record<string, string> = { capped: 'Over the cap', joined_since: 'Joined since', not_released: 'Not reached before the stop', not_received: 'Failed or unknown' };
/** EM-671: the figures of EM-100 over its whole life, and the people as a file. */
function CampaignReport({ sending }: { sending: Sending }) {
  const { database } = usePeople();
  const { to } = usePlace();
  const report = useQuery({ queryKey: peopleKey(database.id, 'sending-report', sending.id), queryFn: () => sendingsApi.report(database.id, sending.id), refetchInterval: sending.state === 'sending' ? 10_000 : 60_000 });
  const data: SendingReport | undefined = report.data;
  if (report.isLoading) return <Skeleton className="h-64" />;
  if (!data) return <Failed error={report.error} retry={report.refetch} />;
  const real = Object.values(data.figures).some((value) => value);
  return (
    <section aria-labelledby="report-title" className="space-y-5" data-testid="campaign-report">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 id="report-title" className="text-[15px] font-semibold">
            The report
          </h3>
          {data.testConnection ? <p className="text-[13px] text-muted-foreground">Through the test connection, which delivers nothing: these are made-up outcomes.</p> : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" asChild>
            <Link to={to({ panel: 'log', open: null, on: null, sending: sending.id })}>See its messages in the log</Link>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline">
                <DownloadIcon />
                Export
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-w-72">
              {([['people', 'csv', 'Everybody it was for, as CSV'], ['people', 'json', 'Everybody it was for, as JSON'], ['report', 'csv', 'The report, as CSV'], ['report', 'json', 'The report, as JSON']] as const).map(([what, format, words]) => (
                <DropdownMenuItem key={words} asChild>
                  <a href={sendingsApi.exportHref(database.id, what, sending.id, format, data.testConnection)} download>
                    {words}
                  </a>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {!real ? (
        <p className="text-sm text-muted-foreground">Nothing yet.</p>
      ) : (
        <>
          <Strip>
            {RATES.map((rate) => (
              <RateFigure key={rate} name={rate} rate={data.rates[rate]} />
            ))}
          </Strip>
          {data.notes.map((note) => (
            <p key={note} className="max-w-[84ch] text-[13px] text-muted-foreground">
              {note}
            </p>
          ))}
          {data.followUps && data.followUps.length > 0 ? <FollowUps rows={data.followUps} /> : null}
          <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <Outcomes data={data} />
            <div className="min-w-0 space-y-5">
              <Rows title="By version" explains="Everybody who received each, after the choice too." rows={data.variants} name={(row) => `Version ${row.value.toUpperCase()}`} />
              <Links links={data.links} />
              {data.languages && data.languages.length > 1 ? <Rows title="By language" explains="The edition each message was written in." rows={data.languages} name={(row) => languageName(row.value) ?? row.value} /> : null}
              <Rows title="By recipient domain" explains="Where a provider treats your mail differently from the others, it shows here." rows={data.recipientDomains} name={(row) => row.value || 'All the others'} />
              {data.days.length > 1 ? <Days data={data} /> : null}
            </div>
          </div>
          <Detail kind={nounOf(sending.id).one} id={sending.id} range={data.range} test={data.testConnection} />
        </>
      )}
    </section>
  );
}

function FollowUps({ rows }: { rows: NonNullable<SendingReport['followUps']> }) {
  return (
    <Titled title="What follows it" explains="Written afterwards for those it left.">
      <Table>
        <caption className="sr-only">What follows it</caption>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>State</TableHead>
            {COLUMNS.map(({ label }) => (
              <TableHead key={label} className="text-right">
                {label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.id}>
              <TableCell className="min-w-44 max-w-sm">
                <SendingLink id={row.id} className="line-clamp-2 break-words font-medium underline-offset-4 hover:underline">
                  {row.name}
                </SendingLink>
                <span className="block text-xs text-muted-foreground">{WHAT[row.what]}</span>
              </TableCell>
              <TableCell className="whitespace-nowrap">
                <SendingState sending={row} />
              </TableCell>
              {COLUMNS.map(({ label, cell }) => (
                <TableCell key={label} className="numeric whitespace-nowrap text-right">
                  {cell(row)}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Titled>
  );
}

/** What was sent, which does not change any more. */
function Words({ sending: { draft }, defaultLanguage }: { sending: Sending; defaultLanguage: string | undefined }) {
  const { database } = usePeople();
  const main = defaultLanguage ?? database.defaultLanguage;
  const [open, setOpen] = useState(false);
  const languages = Object.keys(draft.content);
  const [language, setLanguage] = useState(languages.includes(main) ? main : (languages[0] ?? main));
  const [version, setVersion] = useState<'a' | 'b'>('a');
  const preview = usePreviewOf(draft, version, language);
  return (
    <details className="rounded-lg border bg-card px-5 py-3.5 text-sm shadow-xs" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="font-medium">What it says</summary>
      {open ? (
        <div className="mt-4 space-y-4">
          <div className="flex flex-wrap gap-2">
            {languages.length > 1 ? (
              <select className="select-native" aria-label="Language" value={language} onChange={(event) => setLanguage(event.target.value)}>
                {languages.map((code) => (
                  <option key={code} value={code}>
                    {calledLanguage(code)}
                  </option>
                ))}
              </select>
            ) : null}
            {draft.test ? <Switcher label="Which version" options={[{ value: 'a', label: 'Version A' }, { value: 'b', label: 'Version B' }]} value={version} onChange={setVersion} /> : null}
          </div>
          <Preview {...preview} />
        </div>
      ) : null}
    </details>
  );
}
