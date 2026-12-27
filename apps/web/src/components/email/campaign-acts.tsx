import { useRef, useState, type ReactNode } from 'react';
import { ArchiveIcon, CopyIcon, EllipsisIcon, FileTextIcon, PauseIcon, PlayIcon, SquareIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { isIssue, isLost, isOver, nounOf, receiving, sendingsApi, type Sending } from '@/lib/email-sendings';
import { pluralize } from '@/lib/format';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ActProblem, DeliveryLink, focusTitle, State } from './delivery-parts';
import { focusNext, MenuWords, useAct, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { readWhen, ScheduleField, tomorrow } from './schedule-field';
import { SaveAsTemplate } from './save-as-template';
import { SendDialog, type SendAct } from './send-dialog';
import { BothTimes, GuardReason, PauseBefore, people, SendingLink, SendingState, useImportNames, useMaySend, useNewsletter, useSendingWritten } from './sending-parts';

/** What can be done with an issue or a campaign by its state (EM-217, EM-605, EM-670), and why one that waits does. */

export function CampaignHeader({ sending, meta, acts }: { sending: Sending; meta?: ReactNode; acts: ReactNode }) {
  const noun = nounOf(sending.id);
  const newsletter = useNewsletter(sending.issue?.newsletterId ?? null);
  return (
    <ViewHeader
      {...(sending.issue ? { back: newsletter.data?.name ?? 'Its newsletter', backTo: { open: sending.issue.newsletterId, on: null } } : { back: 'Campaigns' })}
      title={sending.name}
      meta={
        <>
          <SendingState sending={sending} live />
          {sending.draft.stream === 'service' ? <Badge variant="outline">Service</Badge> : null}
          {sending.archivedAt ? <Badge variant="muted">{sending.issue ? 'Deleted' : 'Archived'}</Badge> : null}
          {sending.followsId ? (
            <span>
              Follows <SendingLink id={sending.followsId}>an earlier {noun.one}</SendingLink>
            </span>
          ) : null}
          {meta}
        </>
      }
      actions={acts}
    />
  );
}

/** EM-217: what goes on once a person confirms it, waves already released included. */
const goesOn = ({ held }: Sending) => held?.reason === 'wave_held' || held?.reason === 'events_missing';
export const isRestored = ({ held }: Sending) => held?.reason === 'restored_from_backup';
const isGuarded = ({ paused }: Sending): boolean => paused?.by === 'guard' && paused.figures !== null;
/** How many are not written to if it stops now. */
export const notWrittenTo = (sending: Sending): number =>
  Math.max(0, receiving(sending) - sending.waves.reduce((sum, { figures }) => sum + figures.accepted + figures.failed + figures.unknown + figures.skippedFrequencyCap, 0));

/** `children`: the acts of a draft. `before`: what comes first in every state that is still written. */
export function CampaignActs({ sending, onAsk, before, children, flush }: { sending: Sending; onAsk: (act: SendAct) => void; before?: ReactNode; children?: ReactNode; /** Of what is being written: saves it first, and answers whether that was done. */ flush?: () => Promise<boolean> }) {
  const { database, canEdit, isAdmin } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const written = useSendingWritten();
  const { may } = useMaySend(sending);
  const { id, name, state, nextWave, waves, test, audience, followUps, issue } = sending;
  const noun = nounOf(id);
  /** EM-477: an issue that was sent leaves the archive first, and its report stays until an Admin deletes that too. */
  const keepsReport = issue !== null && issue.removedAt === null && isOver(sending) && !sending.nothingLeft;
  const [stopping, setStopping] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [templating, setTemplating] = useState(false);
  /** One press, and its answer on the page. */
  const now = useAct<Sending, { act: () => Promise<Sending>; said: string }>({
    mutationFn: ({ act }) => act(),
    onSuccess: (answer, { said }) => {
      void written(answer);
      toast.success(said);
      setStopping(false);
      focusTitle();
    },
    // Whatever was refused, or lost, the page shows how it is now.
    onError: () => void refresh(),
  });
  const press = (act: () => Promise<Sending>, said: string) => () => now.mutate({ act, said });
  const duplicate = useAct({
    mutationFn: () => sendingsApi.duplicate(database.id, id),
    onSuccess: (copy) => {
      toast.success('Copied. This is the copy.');
      go({ open: copy.id, on: null });
      void refresh();
    },
  });
  const remove = useAct({
    mutationFn: () => sendingsApi.remove(database.id, id, Boolean(issue?.removedAt)),
    onSuccess: ({ deleted }) => {
      toast.success(deleted ? 'Deleted.' : 'Out of the archive. Its report is kept, among the deleted ones.');
      go({ open: issue?.newsletterId ?? null, on: null }, { replace: true, settled: true });
      void refresh();
    },
  });
  if (!canEdit) return <div data-testid="campaign-acts" />;

  const restored = isRestored(sending);
  const over = isOver(sending);
  const { nothingLeft } = sending;
  const button = (words: string, onClick: () => void, { icon, main = false, bad = false }: { icon?: ReactNode; main?: boolean; bad?: boolean } = {}) => (
    <Button key={words} size="sm" variant={main ? 'default' : bad ? 'destructive-outline' : 'outline'} disabled={now.isPending} onClick={onClick}>
      {icon}
      {words}
    </Button>
  );
  const pause = button('Pause', press(() => sendingsApi.pause(database.id, id), 'Paused. Nothing more leaves.'), { icon: <PauseIcon />, main: true });
  const stop = button('Stop', () => (now.reset(), setStopping(true)), { icon: <SquareIcon />, bad: true });
  const release = may && nextWave && !test?.waiting ? button('Release a wave', () => onAsk('release')) : null;
  const again = button('Back to draft', press(() => sendingsApi.unschedule(database.id, id), 'It is a draft again.'));
  const move = may ? button('Change the time', () => onAsk('schedule')) : null;
  const byState = (): ReactNode => {
    switch (state) {
      case 'scheduled':
        return <>{again}{move}</>;
      case 'held':
        if (restored) return stop;
        return (
          <>
            {may ? button('Let it go on', () => onAsk('confirm'), { icon: <PlayIcon />, main: true }) : null}
            {goesOn(sending) ? release : null}
            {waves.length === 0 ? <>{move}{again}</> : null}
            {stop}
          </>
        );
      case 'sending':
        return (
          <>
            {pause}
            {release}
            {nextWave && !test?.waiting ? button('Hold the next wave', press(() => sendingsApi.hold(database.id, id, nextWave.number), 'The next wave waits for you.')) : null}
            {stop}
          </>
        );
      case 'paused':
        // One that the guard paused is resumed beside the reason, once that is read.
        return <>{may && !isGuarded(sending) ? button('Resume', () => onAsk('resume'), { icon: <PlayIcon />, main: true }) : null}{stop}</>;
      case 'failed':
        return nothingLeft ? button('Make it a draft again', press(() => sendingsApi.unschedule(database.id, id), 'It is a draft again.'), { main: true }) : audience ? button('Follow it up', () => onAsk('follow-up')) : null;
      case 'sent':
      case 'stopped':
        return audience ? button('Follow it up', () => onAsk('follow-up')) : null;
      default:
        return null;
    }
  };
  const left = notWrittenTo(sending);
  // EM-605: while nothing left, by who writes one; once it is over, by an Admin, and what follows another goes with that one.
  const mayDelete = nothingLeft || keepsReport || (over && isAdmin && sending.followsId === null);
  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap gap-2" data-testid="campaign-acts">
        {before && (state === 'draft' || state === 'scheduled' || (state === 'held' && audience === null && !restored)) ? before : null}
        {children}
        {byState()}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline">
              <EllipsisIcon />
              More
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-w-72">
            <DropdownMenuItem onSelect={() => duplicate.mutate()}>
              <CopyIcon />
              <MenuWords label="Duplicate" />
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void (flush ?? (async () => true))().then((kept) => kept && setTemplating(true))}>
              <FileTextIcon />
              <MenuWords label="Save as a template" />
            </DropdownMenuItem>
            {over && !issue ? (
              <DropdownMenuItem onSelect={() => now.mutate({ act: () => sendingsApi.archive(database.id, id, sending.archivedAt === null), said: sending.archivedAt ? 'It is in the list again.' : 'Archived. Its report is kept.' })}>
                <ArchiveIcon />
                <MenuWords label={sending.archivedAt ? 'Bring it back to the list' : 'Archive'} />
              </DropdownMenuItem>
            ) : null}
            {mayDelete ? (
              <DropdownMenuItem onSelect={() => (remove.reset(), setDeleting(true))}>
                <TrashIcon />
                <MenuWords label={issue && over && !keepsReport && !nothingLeft ? 'Delete its report' : 'Delete'} />
              </DropdownMenuItem>
            ) : over ? (
              <p className="px-2 py-1.5 text-xs text-muted-foreground">{sending.followsId ? `It is deleted with the ${noun.one} it follows.` : issue ? 'An Admin deletes its report.' : 'An Admin deletes a campaign that was sent.'}</p>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {templating ? (
        <SaveAsTemplate
          from={{ fromSendingId: id }}
          name={name}
          title={`Save this ${noun.one} as a template`}
          explains={`Its words are copied as they are written now, in every language${sending.draft.test ? ': those of version A, without the test' : ''}. Who receives it, its plan and its goal are not. Later changes to either leave the other as it is.`}
          onClose={() => setTemplating(false)}
        />
      ) : null}
      {!stopping ? <ActProblem error={now.error ?? duplicate.error} lost="No answer came. The page shows how it is now: look before you press again." /> : null}
      <ConfirmDialog
        open={stopping}
        onOpenChange={setStopping}
        title={`Stop ${name} for good?`}
        confirmLabel="Stop it for good"
        pendingLabel="Stopping"
        pending={now.isPending}
        onConfirm={press(() => sendingsApi.stop(database.id, id), 'Stopped. What had not left is canceled.')}
        description={
          <>
            <p>{restored ? 'What waits is given up, and nobody has to say whether it had left.' : left === 0 ? 'Everybody was written to already.' : `${people(left)} ${left === 1 ? 'has' : 'have'} not been written to, and will not be by this ${noun.one}.`} It cannot be started again.</p>
            {restored ? null : <p>To stop it for now, pause it. Whoever it leaves can be written to afterwards, in {noun.a} that follows it.</p>}
          </>
        }
      >
        <ActProblem error={now.error} lost="No answer came. Close this: the page shows whether it stopped." />
      </ConfirmDialog>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={keepsReport ? `Take ${name} out of the archive?` : `Delete ${name}?`}
        confirmLabel={keepsReport ? 'Take it out of the archive' : followUps > 0 ? `Delete ${pluralize(followUps + 1, noun.one)}` : `Delete the ${noun.one}`}
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
        description={
          <>
            <p>
              {keepsReport
                ? `${issue.onWeb ? 'Its page answers 404 from now on, and it leaves the archive and the feed. ' : ''}The messages that were sent stay in their inboxes. Its report is kept, among the deleted issues, until an Admin deletes that too. This cannot be undone.`
                : nothingLeft
                  ? `What is written goes${over || waves.length > 0 ? ', with its report and its messages in the log' : ''}. ${over || waves.length > 0 ? 'None of its messages left.' : 'Nothing of it has left.'}${issue?.onWeb ? ' Its page, which anybody can read now, answers 404.' : ''}`
                  : `Its report goes ${issue ? 'for good' : 'with it'}. Its messages stay in the log.${issue ? '' : ' To keep the report, archive it.'}`}
            </p>
            {followUps > 0 && !keepsReport ? <p className="font-medium text-foreground">{pluralize(followUps, `${noun.one} that follows`, `${noun.many} that follow`)} it {followUps === 1 ? 'is' : 'are'} deleted too, with {followUps === 1 ? 'its report' : 'their reports'}.</p> : null}
          </>
        }
      >
        <ActProblem error={remove.error} lost={`No answer came. Look at ${noun.where}: it may be gone.`} />
      </ConfirmDialog>
    </div>
  );
}

// --- Why it waits (EM-217, EM-263) ---------------------------------------------------------------------

/** What it waits for, and what to do about it. Nothing for one that waits for nobody. */
export function Why({ sending, onAsk }: { sending: Sending; onAsk: (act: SendAct) => void }) {
  const { may } = useMaySend(sending);
  const { state, schedule, held, paused, changesNotInVersion, updateAvailable, confirmedCount } = sending;
  const waiting = state === 'scheduled' || (state === 'held' && sending.audience === null);
  const newer = waiting && !isRestored(sending) && (changesNotInVersion || updateAvailable);
  if (!schedule && !held && !paused) return null;
  if (!waiting && !held && !paused) return null;
  const bad = state === 'paused' ? paused?.by === 'guard' : state === 'held' && held?.reason !== 'wave_held';
  return (
    <section aria-label="What it waits for" data-testid="why" className={`space-y-3 rounded-lg border px-4 py-3.5 text-sm ${bad ? 'border-warning/60 bg-warning/10' : 'bg-rail'}`}>
      {state === 'scheduled' && schedule ? (
        <div className="max-w-[84ch] space-y-1">
          <p>
            It leaves on <BothTimes at={schedule.at} timezone={schedule.timezone} />.
          </p>
          <p className="text-muted-foreground">Confirmed for {people(confirmedCount ?? 0)}. They are counted again at that time, and it waits for you if there are many more.</p>
        </div>
      ) : null}
      {held ? <Held sending={sending} /> : null}
      {paused ? <Paused sending={sending} onAsk={onAsk} /> : null}
      {newer ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t pt-3">
          <div className="min-w-0 flex-1 basis-72 [&>p]:max-w-[84ch]">
            <p className="font-medium">{changesNotInVersion ? 'Changes not in the scheduled version' : isIssue(sending.id) ? 'The newsletter or its brand changed since' : 'The brand, the sender or the list changed since'}</p>
            <p>{changesNotInVersion ? 'What you see below is newer than what leaves. If the time comes first, the scheduled version leaves, and the changes are kept in a copy.' : 'It leaves as it was scheduled, unless you update it.'}</p>
          </div>
          {may ? (
            <Button size="sm" onClick={() => onAsk('update')}>
              Update the scheduled version
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function Held({ sending }: { sending: Sending }) {
  const { reason, details } = sending.held!;
  const title = (words: string) => (
    <State tone="paused" className="font-medium">
      {words}
    </State>
  );
  if (reason === 'restored_from_backup') return <Restored sending={sending} />;
  return (
    <div className="max-w-[84ch] space-y-1.5">
      {reason === 'audience_grew' ? (
        <>
          {title('More people would receive it than you confirmed')}
          <p className="numeric">
            {people(details.recipients ?? 0)} now, and {(details.confirmed ?? 0).toLocaleString()} were confirmed. Nothing left. Let it go on for all of them, or change who receives it.
          </p>
        </>
      ) : reason === 'preflight_failed' ? (
        <>
          {title('A check failed when its time came, so nothing more left')}
          <ul className="list-disc space-y-0.5 pl-5">
            {(details.checks ?? []).map(({ message }) => (
              <li key={message} className="break-words">
                {message}
              </li>
            ))}
          </ul>
          <p>Correct it{sending.audience === null ? ', update the scheduled version if you changed the message,' : ''} and let it go on.</p>
        </>
      ) : reason === 'events_missing' ? (
        <>
          {title('No news of its messages arrives')}
          <p className="numeric">
            {details.failed || details.unknown ? `None of its messages was accepted: ${(details.failed ?? 0).toLocaleString()} failed, and nobody knows about ${(details.unknown ?? 0).toLocaleString()}.` : `Nothing was heard of ${(details.silent ?? 0).toLocaleString()} of ${pluralize(details.accepted ?? 0, 'message')}, so nobody can tell whether they bounce.`} Check that events arrive in <DeliveryLink panel="connections">Connections</DeliveryLink>, where a diagnostic message shows it.
          </p>
        </>
      ) : reason === 'key_sending_off' ? (
        <>
          {title('Key sending was turned off, and an API key had sent this')}
          <p>What had not left waits for a person. Read what it says, then let it go on, or stop it.</p>
          <WasPaused sending={sending} />
          {details.guard ? <GoOnWithout sending={sending} /> : null}
        </>
      ) : (
        <>
          {title('Its next wave is on hold')}
          <p>This does not stop what was released. The next wave waits until somebody lets the plan go on, or releases it.</p>
        </>
      )}
    </div>
  );
}

/** Before anybody lets it go on: somebody may have paused it for a wrong text. */
function WasPaused({ sending: { held } }: { sending: Sending }) {
  const { paused, guard } = held!.details;
  if (!paused && !guard) return null;
  return (
    <div className="space-y-1.5" data-testid="was-paused">
      <p className="font-medium">
        <PauseBefore held={held} />
      </p>
      {paused?.figures ? <GuardReason figures={paused.figures} /> : null}
    </div>
  );
}

/** EM-263: beside what the guard found, when it named somebody to leave out. */
function GoOnWithout({ sending }: { sending: Sending }) {
  const { may } = useMaySend(sending);
  const [copying, setCopying] = useState(false);
  if (!may || !sending.guardCause || sending.guardCause.imports.length + sending.guardCause.domains.length === 0) return null;
  return (
    <>
      <Button size="sm" onClick={() => setCopying(true)}>
        Go on in a copy without them
      </Button>
      {copying ? <WithoutThem sending={sending} onClose={() => setCopying(false)} /> : null}
    </>
  );
}

function Paused({ sending, onAsk }: { sending: Sending; onAsk: (act: SendAct) => void }) {
  const { database } = usePeople();
  const { may } = useMaySend(sending);
  const written = useSendingWritten();
  const [ending, setEnding] = useState(false);
  const timing = useRef<HTMLButtonElement>(null);
  const { by, until, figures } = sending.paused!;
  const end = useAct<Sending, string | null>({
    mutationFn: (pausedUntil) => sendingsApi.save(database.id, sending.id, { revision: sending.revision, pausedUntil }),
    onSuccess: (now) => (void written(now), setEnding(false), focusNext(timing)),
  });
  const [when, setWhen] = useState(() => tomorrow(database.timezone));
  const found = readWhen(when);
  if (by === 'guard' && figures) {
    return (
      <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-80 space-y-1.5 [&>p]:max-w-[84ch]">
          <State tone="bad" className="font-medium">
            The guard paused it
          </State>
          <GuardReason figures={figures} />
          <p>Going on may send all your mail to spam. Resume it if you know why this happened and that it is over.{figures.waveHeld ? ' Its next wave was on hold, and will be again.' : ''}</p>
        </div>
        {may ? (
          <span className="flex flex-wrap gap-2">
            <GoOnWithout sending={sending} />
            <Button size="sm" variant="outline" onClick={() => onAsk('resume')}>
              Resume
            </Button>
          </span>
        ) : null}
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <div className="min-w-0 flex-1 basis-72 space-y-1">
          <State tone="paused" className="font-medium">
            Your team paused it
          </State>
          <p>{until ? <>It goes on by itself on <BothTimes at={until} timezone={database.timezone} />.</> : 'Nothing more leaves until somebody resumes it.'}</p>
        </div>
        {may && !ending ? (
          <span className="flex flex-wrap gap-2">
            <Button ref={timing} size="sm" variant="outline" onClick={() => setEnding(true)}>
              {until ? 'Change that time' : 'Resume it at a time'}
            </Button>
            {until ? (
              <Button size="sm" variant="outline" disabled={end.isPending} onClick={() => end.mutate(null)}>
                Keep it paused
              </Button>
            ) : null}
          </span>
        ) : null}
      </div>
      {ending ? (
        <div className="max-w-xl space-y-3 border-t pt-3">
          <ScheduleField when={when} onChange={setWhen} verb="It goes on" />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={end.isPending || !('at' in found)} onClick={() => 'at' in found && end.mutate(found.at.toISOString())}>
              Resume it then
            </Button>
            <Button size="sm" variant="outline" onClick={() => (end.reset(), setEnding(false), focusNext(timing))}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      <ActProblem error={end.error} />
    </div>
  );
}

const TRIES = 20;
/** EM-263: stopped, so that nobody receives it twice, and then a draft for those it had not reached, without whom the guard named. */
function WithoutThem({ sending, onClose }: { sending: Sending; onClose: () => void }) {
  const { database } = usePeople();
  const { go } = usePlace();
  const written = useSendingWritten();
  const cause = sending.guardCause!;
  const nameOf = useImportNames(cause.imports);
  const stopped = useRef(false);
  const make = useAct({
    mutationFn: async () => {
      if (!stopped.current) {
        await sendingsApi.stop(database.id, sending.id).catch(async (error: unknown) => {
          if (!isLost(error) || (await sendingsApi.read(database.id, sending.id)).state !== 'stopped') throw error;
        });
        stopped.current = true;
      }
      // Its last messages are canceled within seconds, and nobody can say whom it left before.
      for (let n = 0; n < TRIES; n += 1) {
        if ((await sendingsApi.read(database.id, sending.id)).finishedAt !== null) break;
        await new Promise((resolve) => window.setTimeout(resolve, 500));
      }
      return sendingsApi.followUp(database.id, sending.id, { what: 'not_released', excludeCause: true });
    },
    onSuccess: (draft) => {
      void written(draft);
      toast.success('A draft for the others. Nothing is sent yet.');
      go({ open: draft.id, on: null }, { settled: true });
    },
  });
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && !make.isPending && onClose()}
      title="Go on in a copy, without them?"
      confirmLabel="Stop it and make the copy"
      pendingLabel="Making the copy"
      pending={make.isPending}
      onConfirm={() => make.mutate()}
      description={
        <>
          <p>This {nounOf(sending.id).one} stops for good. A draft with the same words is made for those it has not reached, and leaves these out:</p>
          <ul className="list-disc break-words pl-5 text-foreground">
            {[...cause.imports.map((id) => `whoever came from ${nameOf(id)}`), ...cause.domains.map((domain) => `addresses at ${domain}`)].map((words) => (
              <li key={words}>{words}</li>
            ))}
          </ul>
          <p>Nothing leaves until you read the draft and send it.</p>
        </>
      }
    >
      <ActProblem error={make.error} lost={stopped.current ? 'It is stopped, and the copy could not be made. Try again, or make it later from “Follow it up”.' : undefined} />
    </ConfirmDialog>
  );
}

/** Hub section 11: a person says whether it had left, and the first answer stands. */
function Restored({ sending }: { sending: Sending }) {
  const { database, canEdit } = usePeople();
  const { may } = useMaySend(sending);
  const written = useSendingWritten();
  const [asking, setAsking] = useState<'left' | 'not' | 'draft' | null>(null);
  const answered = sending.held!.details.hadLeft;
  const ended = useAct({
    mutationFn: () => sendingsApi.confirm(database.id, sending.id, { hadLeft: true, ...(sending.draft.stream === 'service' ? { promotesNothing: true } : {}) }),
    onSuccess: (now) => (void written(now), toast.success('It is over. Nothing more leaves.'), setAsking(null), focusTitle()),
  });
  const draftAgain = useAct({
    mutationFn: () => sendingsApi.unschedule(database.id, sending.id, false),
    onSuccess: (now) => (void written(now), toast.success('It is a draft again.'), setAsking(null), focusTitle()),
  });
  const draftInstead =
    sending.waves.length === 0 ? (
      <Button size="sm" variant="outline" onClick={() => (draftAgain.reset(), setAsking('draft'))}>
        Make it a draft
      </Button>
    ) : null;
  if (database.hold) {
    return (
      <div className="max-w-[84ch] space-y-1">
        <State tone="paused" className="font-medium">
          A backup brought it back
        </State>
        <p>Nobody here knows whether it had left since. You are asked once an Admin has released this email database, at the top of the page.</p>
        <WasPaused sending={sending} />
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <div className="max-w-[84ch] space-y-1.5">
        <State tone="paused" className="font-medium">
          {answered === undefined ? 'A backup brought it back. Had it left?' : `Somebody said that it had ${answered ? '' : 'not '}left, and the work was cut short`}
        </State>
        {answered === undefined ? (
          <>
            <p>It may have left after the backup was taken, and nothing here can tell. Look at the inbox of somebody it was for, or at what your mail provider sent.</p>
            <ul className="list-disc space-y-0.5 pl-5">
              <li>
                <span className="font-medium">It had left:</span> nothing more is sent, and it ends. Whoever it was for is recorded as unknown.
              </li>
              <li>
                <span className="font-medium">It had not left:</span> it goes on from where the backup has it, or is made a draft again. If it had, people receive it twice.
              </li>
            </ul>
            <p>The first answer stands.</p>
          </>
        ) : (
          <p>{answered ? 'The same answer finishes it.' : sending.waves.length === 0 ? 'Finish that and it is sent, or make it a draft and nothing is.' : 'Finish that and it goes on being sent.'} The other answer is not taken any more: to change your mind, stop it.</p>
        )}
        {answered ? null : <WasPaused sending={sending} />}
      </div>
      {may || (canEdit && answered !== false) ? (
        <div className="flex flex-wrap gap-2">
          {answered === undefined ? (
            <>
              <Button size="sm" variant="outline" onClick={() => (ended.reset(), setAsking('left'))}>
                It had left
              </Button>
              {may ? (
                <Button size="sm" variant="outline" onClick={() => setAsking('not')}>
                  It had not left
                </Button>
              ) : null}
              {draftInstead}
            </>
          ) : (
            <>
              <Button size="sm" onClick={() => setAsking(answered ? 'left' : 'not')}>
                Finish that
              </Button>
              {answered ? null : draftInstead}
            </>
          )}
        </div>
      ) : (
        <p>{sending.draft.stream === 'service' ? 'An Admin answers for a service campaign.' : 'A Creator or Admin answers.'}</p>
      )}
      <ConfirmDialog
        open={asking === 'draft'}
        onOpenChange={(open) => !open && setAsking(null)}
        title={`Make ${sending.name} a draft again?`}
        confirmLabel="It had not left: make it a draft"
        pendingLabel="Making it a draft"
        pending={draftAgain.isPending}
        onConfirm={() => draftAgain.mutate()}
        description={<p>This says that it had not left. Nothing is sent: you read it and send it as any other. If it had left, people would receive it twice.</p>}
      >
        <ActProblem error={draftAgain.error} lost="No answer came. Close this: the page shows whether it is a draft." />
      </ConfirmDialog>
      {asking === 'not' ? <SendDialog sending={sending} act="confirm" hadLeft={false} onClose={() => setAsking(null)} /> : null}
      <ConfirmDialog
        open={asking === 'left'}
        onOpenChange={(open) => !open && setAsking(null)}
        title={`Had ${sending.name} left?`}
        confirmLabel="It had left"
        pendingLabel="Writing it down"
        pending={ended.isPending}
        onConfirm={() => ended.mutate()}
        description={<p>Nothing more of it is sent, and it ends here. Everybody it was for is recorded as unknown, since nobody can tell who received it. You can write to them afterwards, knowing that some may receive it twice.</p>}
      >
        <ActProblem error={ended.error} lost="No answer came. Give the same answer again: it is taken once." />
      </ConfirmDialog>
    </div>
  );
}
