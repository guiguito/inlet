import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AT_ONCE, firstTenth, planOf, releaseOfWave, type HeldReason } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { countNow, hasStarted, isLost, isOver, nounOf, quotaLeft, receiving, sendingsApi, timeToSend, type Confirmed, type FollowUp, type Preflight, type Sending } from '@/lib/email-sendings';
import { pluralize } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { RadioGroup } from '@/components/ui/radio-group';
import { Languages, tellsLanguages } from './audience-field';
import { CheckList } from './content-editor';
import { ActProblem, DeliveryLink, focusTitle, useConnections, type STREAM_WORDS } from './delivery-parts';
import { Choice, Failed, Field, useAct, usePeople, usePlace, useRefresh } from './parts';
import { planSentence } from './plan-field';
import { useSettled } from './preview';
import { localOf, readWhen, ScheduleField, tomorrow, whenOf, type When } from './schedule-field';
import { BothTimes, LeftOut, NumberInput, PauseBefore, people, sendingKey, spanText, STATES, useImportNames, useSendingWritten } from './sending-parts';

/**
 * Whatever makes an issue or a campaign leave (EM-150, EM-151, EM-440, hub 8.1). The button names the act and the number, which the server counts as the
 * dialog opens; when it has changed by the press, nothing is done, the new one is said, and somebody presses again. An answer that is
 * lost is looked up: a send is never taken for a failure, nor a failure for a send.
 */

export type SendAct = 'send' | 'schedule' | 'update' | 'release' | 'confirm' | 'follow-up' | 'resume' | 'choose' | 'retry';
export const PROMOTES_NOTHING = 'This message concerns how these people use the product and promotes nothing.';

type Props = { sending: Sending; act: SendAct; onClose: () => void; /** Of `choose`. */ winner?: 'a' | 'b'; /** Of a sending that a backup brought back: a person said that it had not left. */ hadLeft?: false };

export function SendDialog(props: Props) {
  return props.act === 'follow-up' ? <FollowUpDialog sending={props.sending} onClose={props.onClose} /> : <Confirming {...props} act={props.act} />;
}

/** The answer is not here yet. */
class Slow extends Error {}
/** No answer came, or none yet, and what it became is not known. */
class Unsure extends Error {
  constructor(readonly yet: boolean) {
    super();
  }
}
/** No answer came, and it was not done. */
class NotDone extends Error {}
/** It was not done, and it is no longer as it was when this was opened. */
class Elsewhere extends Error {
  constructor(readonly now: Sending) {
    super();
  }
}

/** Longer than any answer should take, shorter than somebody waits before they press elsewhere. */
const PATIENCE = 10_000;
const within = <T,>(answer: Promise<T>, ms: number): Promise<T> => Promise.race([answer, new Promise<never>((_, reject) => window.setTimeout(() => reject(new Slow()), ms))]);

const HELD_GOES_ON: Record<HeldReason, string> = {
  audience_grew: 'More people would receive it than were confirmed. It goes to all of them.',
  preflight_failed: 'It leaves once every check passes.',
  events_missing: 'The guard judges only what leaves from now on. Check first that events arrive, or it is blind.',
  key_sending_off: 'It goes on from where it was.',
  restored_from_backup: 'It goes on from where the backup has it. Whoever a provider may have taken it for already does not receive it again.',
  wave_held: 'Its plan goes on: the next wave leaves when its time comes.',
};
type Words = { title: string; explains: ReactNode; button: (count: string) => string; done: string; not: string; may: string };

function Confirming({ sending: opened, act, onClose, winner = 'a', hadLeft }: Props & { act: Exclude<SendAct, 'follow-up'> }) {
  const { database, userId } = usePeople();
  const written = useSendingWritten();
  const refresh = useRefresh();
  const queryClient = useQueryClient();
  // As it was read when the dialog opened, and as this dialog changes it: what moves behind it must not change what is confirmed.
  const [sending, setSending] = useState(opened);
  const { id, state, draft, revision } = sending;
  const service = draft.stream === 'service';
  const noun = nounOf(id).one;
  /** EM-151: an issue leaves by the clocks of its newsletter, and no other. */
  const zone = sending.issue?.timezone;
  const isDraft = state === 'draft';
  const of = isDraft || act === 'update' ? 'draft' : 'version';
  const over = state === 'sent' || state === 'stopped';
  const next = sending.nextWave;

  const [promised, setPromised] = useState(false);
  const [when, setWhen] = useState<When>(() => (sending.schedule ? whenOf(sending.schedule, zone) : tomorrow(zone ?? database.timezone)));
  const [size, setSize] = useState<{ in: 'people' | 'percent'; value: number }>({ in: 'people', value: Math.max(1, next?.people ?? 1) });
  const [twice, setTwice] = useState(false);
  const time = readWhen(when);
  const leaves = act === 'schedule' && 'at' in time ? time.at.toISOString() : undefined;

  // --- The number -------------------------------------------------------------------------------

  const promotes = service ? { promotesNothing: true } : {};
  /** Of an act without a pre-flight, the server says the number when it is asked without one, and does nothing. */
  const refused = async (ask: () => Promise<unknown>): Promise<number> => {
    try {
      await ask();
    } catch (error) {
      const count = countNow(error);
      if (count !== null) return count;
      throw error;
    }
    throw new NotDone('No number was asked for.');
  };
  const sized = size.in === 'people' ? { people: size.value } : { percent: size.value };
  const asked = useSettled(JSON.stringify([act, leaves ?? null, sized, twice]), act === 'schedule' || act === 'release' ? 300 : 0);
  const settled = asked === JSON.stringify([act, leaves ?? null, sized, twice]);
  const counts = act !== 'choose' || !over;
  const counted = useQuery({
    // Not with the rest of the page: what refreshes that must not move the number under the pointer.
    queryKey: ['email-confirm', database.id, id, revision, asked],
    queryFn: async (): Promise<{ count: number | null; preflight: Preflight | null }> => {
      if (act === 'release') return { count: await refused(() => sendingsApi.release(database.id, id, { ...sized, wave: next?.number ?? 1, ...promotes })), preflight: null };
      if (act === 'retry') return { count: await refused(() => sendingsApi.retry(database.id, id, { mayReceiveTwice: twice, ...promotes })), preflight: null };
      const preflight = await sendingsApi.preflight(database.id, id, of, leaves);
      return { count: preflight.recipients, preflight };
    },
    enabled: counts && settled && (act !== 'schedule' || leaves !== undefined),
    placeholderData: keepPreviousData,
    // It changes only when it is asked for: a number that moved by itself under the pointer would be confirmed unread.
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: false,
    retry: false,
  });
  const preflight = counted.data?.preflight ?? null;
  const count = counted.data?.count ?? null;
  const timed = act !== 'schedule' || leaves !== undefined;
  const counting = counts && timed && (!settled || counted.isFetching || counted.isPlaceholderData);

  // --- The act ------------------------------------------------------------------------------------

  const [changed, setChanged] = useState<{ was: number; now: number } | null>(null);
  /** A moment in which the button does nothing, once the number on it is another. */
  const [resting, setResting] = useState(false);
  const notice = useRef<HTMLDivElement>(null);
  const [unsure, setUnsure] = useState(false);

  const confirmed: Confirmed = { ...(count === null ? {} : { confirmRecipientCount: count }), ...promotes };
  const doIt = (): Promise<Sending> => {
    switch (act) {
      case 'send': return sendingsApi.send(database.id, id, { ...confirmed, revision });
      case 'schedule': return sendingsApi.schedule(database.id, id, { ...confirmed, revision, local: localOf(when), timezone: when.timezone, ...(hadLeft === undefined ? {} : { hadLeft }) });
      case 'update': return sendingsApi.update(database.id, id, { ...confirmed, revision });
      case 'confirm': return sendingsApi.confirm(database.id, id, { ...confirmed, revision, ...(hadLeft === undefined ? {} : { hadLeft }) });
      case 'release': return sendingsApi.release(database.id, id, { ...confirmed, ...sized, wave: next?.number ?? 1 });
      case 'resume': return sendingsApi.resume(database.id, id, promotes);
      case 'choose': return sendingsApi.choose(database.id, id, { winner, ...promotes });
      case 'retry': return sendingsApi.retry(database.id, id, { ...confirmed, mayReceiveTwice: twice });
    }
  };
  /** Whether what is read now is what this act makes of it: what a colleague did meanwhile is not. */
  const isDone = (now: Sending): boolean => {
    switch (act) {
      case 'send': return now.state === 'sending' || now.state === 'sent' || (now.state === 'held' && now.schedule === null);
      case 'schedule': return now.schedule !== null && 'at' in time && Date.parse(now.schedule.at) === time.at.getTime() && now.state === 'scheduled';
      case 'update': return now.state === state && now.revision === revision && !now.changesNotInVersion && !now.updateAvailable;
      case 'confirm': return now.state === 'sending' || now.state === 'sent' || (now.state === 'scheduled' && now.schedule?.at === sending.schedule?.at) || (now.held?.reason === 'wave_held' && sending.held?.reason !== 'wave_held');
      case 'release': return now.waves.some(({ number, people: size, releasedBy }) => number === (next?.number ?? 1) && size === count && releasedBy?.id === userId);
      case 'resume': return now.state === 'sending' || now.state === 'sent' || now.held?.reason === 'wave_held';
      case 'choose': return now.test?.winner === winner;
      // The messages that went again are not told from the others: it is counted again.
      case 'retry': return false;
    }
  };
  const isElsewhere = (now: Sending): boolean =>
    act !== 'retry' && (now.state !== state || now.held?.reason !== sending.held?.reason || now.waves.length !== sending.waves.length || now.test?.winner !== sending.test?.winner);
  const lookUp = async (failure: unknown): Promise<Sending> => {
    let now: Sending;
    try {
      now = await within(sendingsApi.read(database.id, id), PATIENCE);
    } catch {
      throw isLost(failure) ? new Unsure(failure instanceof Slow) : failure;
    }
    if (isDone(now)) return now;
    if (isElsewhere(now)) throw new Elsewhere(now);
    // It may still arrive: that nothing has moved says nothing.
    if (failure instanceof Slow) throw new Unsure(true);
    throw isLost(failure) ? new NotDone() : failure;
  };
  const overtaken = (now: Sending) => `${act === 'choose' && now.test?.winner ? `Version ${now.test.winner.toUpperCase()} was chosen meanwhile` : act === 'release' && now.waves.length > sending.waves.length ? `Wave ${now.waves.length} was released meanwhile` : `This ${noun} is now ${STATES[now.state].words.toLowerCase()}`}. Somebody changed it, or it went on by itself. Read its page before you do anything.`;
  const words = wordsOf({ act, sending, winner, over });
  const finish = (now: Sending) => {
    void written(now);
    // Resuming, confirming and sending may be answered by a hold: that is said on the page, and is no failure.
    if (now.state === 'held') toast.info('It is on hold. The page says what it waits for.');
    else toast.success(words.done);
    onClose();
    focusTitle();
  };
  /** The request itself, which goes on when nobody waits for it any more. */
  const going = useRef<Promise<Sending> | null>(null);
  const run = useAct<Sending, 'act' | 'look'>({
    mutationFn: async (what) => {
      if (what === 'act') going.current = doIt();
      try {
        return await within(going.current!, what === 'act' ? PATIENCE : 1_000);
      } catch (failure) {
        // The page follows whenever it comes, this dialog open or not.
        if (failure instanceof Slow && what === 'act') void going.current!.then(() => refresh(), () => refresh());
        // Pressed before with an answer that was lost, or by a colleague a moment ago.
        if (isLost(failure) || (failure instanceof ApiError && failure.code === 'sending_state_conflict')) return lookUp(failure);
        throw failure;
      }
    },
    onMutate: () => setChanged(null),
    onSuccess: finish,
    onError: async (error) => {
      setUnsure(error instanceof Unsure);
      const now = countNow(error);
      if (now !== null && count !== null) {
        setChanged({ was: count, now });
        setResting(true);
        await counted.refetch();
        window.setTimeout(() => setResting(false), 1_000);
      } else if (error instanceof NotDone && act === 'retry') await counted.refetch();
      // What somebody else saved or did is on the page behind.
      else if (error instanceof Elsewhere) {
        void written(error.now);
        // The page becomes another one, and this dialog goes with the one it was on.
        const begun = (one: Sending) => hasStarted(one) || isOver(one);
        if (hadLeft !== undefined || begun(error.now) !== begun(sending)) toast.info(overtaken(error.now), { duration: 10_000 });
      }
      else if (error instanceof ApiError) void queryClient.invalidateQueries({ queryKey: sendingKey(database.id, id) });
    },
  });
  // Away from the button, so that a second press of a key does not confirm what nobody read.
  useEffect(() => {
    if (run.error) notice.current?.focus();
  }, [run.error]);

  const firstSteps = useAct<Sending, boolean>({
    mutationFn: (skipFirstTenth) => sendingsApi.save(database.id, id, { revision, skipFirstTenth }),
    onSuccess: (now) => (setSending(now), void written(now)),
  });

  const plan = planOf(draft, count ?? 0);
  const tenth = of === 'draft' && count !== null && (draft.plan === null || ('steps' in draft.plan && draft.plan.steps.length === 1)) ? firstTenth(count) : null;
  // What was checked stops these; the others go on where they stopped.
  const checked = act === 'send' || act === 'schedule' || act === 'update' || act === 'confirm';
  const nobody = count === 0 && act !== 'choose' && act !== 'resume';
  const ready = !counting && (!counts || count !== null || act === 'resume' || act === 'choose') && (!checked || preflight?.sendable === true) && !nobody && (!service || promised) && (act !== 'schedule' || leaves !== undefined);
  const failure = run.error;
  const stale = failure instanceof ApiError && failure.code === 'stale_revision';
  const moved = failure instanceof Elsewhere;
  /** Not once what it says would happen may have happened, or can no longer. */
  const asks = !moved && !unsure;
  const said =
    failure instanceof Unsure ? `${failure.yet ? 'No answer yet.' : 'No answer came.'} ${words.may} Look again before you do anything.`
    : failure instanceof Elsewhere ? overtaken(failure.now)
    : failure instanceof NotDone ? (act === 'retry' ? 'No answer came. How many are left to send again was counted anew below.' : `${words.not}: no answer came, and nothing has moved. Check your connection, then try again.`)
    : changed ? `It is for ${people(changed.now)} now, not ${changed.was.toLocaleString()}. ${act === 'schedule' || act === 'update' ? 'Nothing was changed.' : 'Nothing was sent.'} Look at who they are, then press again if that is right.`
    : stale ? `Somebody changed this ${noun} since you opened this. ${words.not}. Close it, and read what they changed.`
    : null;

  return (
    <Dialog open onOpenChange={(open) => !open && !run.isPending && onClose()}>
      <DialogContent className="max-w-xl" data-testid="send-dialog">
        <DialogHeader>
          <DialogTitle className="break-words pr-6">{words.title}</DialogTitle>
          <DialogDescription>{asks ? words.explains : moved ? 'It is not as it was when you opened this.' : 'You pressed, and nobody can tell yet what became of it.'}</DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-4 text-sm" aria-busy={counting}>
          {failure ? (
            <div ref={notice} tabIndex={-1} role="alert" className="scroll-mt-4 rounded-md border border-destructive/50 bg-destructive/8 px-3 py-2.5">
              {said ? <p>{said}</p> : <ActProblem error={failure} />}
            </div>
          ) : null}
          {asks ? (
            <>
              {act === 'schedule' ? <ScheduleField when={when} onChange={setWhen} zoneFixed={zone !== undefined} /> : null}
              {act === 'release' ? <SizeField size={size} onSize={setSize} next={next} /> : null}
              {act === 'retry' ? <Doubt sending={sending} twice={twice} onTwice={setTwice} /> : null}

              {counted.error && !counted.isFetching ? <Failed error={counted.error} retry={counted.refetch} /> : null}
              {counts && !(counted.error && !counted.data) && (act !== 'schedule' || leaves !== undefined) ? (
                <section aria-label="Who it is for" className="space-y-2 border-t pt-4">
                  <p className={`numeric text-[22px] font-semibold leading-none tracking-tight ${counting ? 'text-muted-foreground' : ''}`}>{count === null ? (counting ? 'Counting' : 'Nobody could be counted') : people(count)}</p>
                  {count !== null ? <p className="text-muted-foreground">{WHO[act](sending)}</p> : null}
                  {preflight?.audience ? <LeftOut leftOut={preflight.audience.leftOut} /> : null}
                  {preflight?.audience && tellsLanguages(preflight.audience.languages) ? <Languages languages={preflight.audience.languages} heldOut={preflight.audience.leftOut.held_out ?? 0} /> : null}
                </section>
              ) : null}

              {count !== null && count > 0 && act !== 'choose' ? (
                <section aria-label="How it leaves" className="space-y-2 border-t pt-4">
                  {act === 'send' || act === 'schedule' || act === 'update' || (act === 'confirm' && sending.waves.length === 0 && !sending.changesNotInVersion) ? <p className="numeric">{planSentence(plan, count)}</p> : null}
                  {tenth ? (
                    <Tick checked={!draft.skipFirstTenth} disabled={firstSteps.isPending || run.isPending} onChange={(on) => firstSteps.mutate(!on)} label="Begin with a first tenth" explains="The rest leaves 30 minutes after it, if nothing is wrong. Without it, everything has left before the first bounce is known. Complaints often come hours later still." />
                  ) : null}
                  <ActProblem error={firstSteps.error} />
                  <Leaves sending={sending} count={count} plan={plan} act={act} />
                </section>
              ) : null}

              {preflight && act !== 'choose' ? (
                <section aria-label="Checks" className="space-y-2 border-t pt-4">
                  {preflight.sendable || !checked ? null : <p className="font-medium">It cannot leave until this is corrected.</p>}
                  <CheckList checks={preflight.checks} />
                </section>
              ) : null}
              {service ? <Tick checked={promised} onChange={setPromised} label={PROMOTES_NOTHING} /> : null}
            </>
          ) : null}
        </div>
        {/* In sight whatever the length of the checks: the number and the act are read together. */}
        <DialogFooter className="sticky -bottom-6 -mx-6 -mb-6 border-t bg-popover px-6 pb-6 pt-4">
          <Button type="button" variant="outline" disabled={run.isPending} onClick={onClose}>
            {unsure || moved ? 'Close' : 'Cancel'}
          </Button>
          {unsure ? (
            <Button type="button" disabled={run.isPending} onClick={() => run.mutate('look')}>
              Look again
            </Button>
          ) : stale || moved ? null : (
            <Button type="button" disabled={!ready || run.isPending || resting || firstSteps.isPending} onClick={() => run.mutate('act')}>
              {run.isPending ? 'One moment' : counting ? 'Counting' : words.button(count === null || !timed ? '' : people(count))}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const still = 'have not been sent theirs, and would receive it.';
const WHO: Record<Exclude<SendAct, 'follow-up'>, (sending: Sending) => string> = {
  send: () => 'would receive it now.',
  schedule: () => 'would receive it at that time, as things are now. If more than a tenth or more than ten people, whichever is larger, join by then, it waits for you.',
  update: () => 'would receive it, as it is written now.',
  release: () => 'in this wave.',
  confirm: ({ audience }) => (audience ? still : 'would receive it now.'),
  resume: () => still,
  choose: () => still,
  retry: () => 'would be written to again. Whoever left or was suppressed since is passed over.',
};

function wordsOf({ act, sending, winner, over }: { act: Exclude<SendAct, 'follow-up'>; sending: Sending; winner: 'a' | 'b'; over: boolean }): Words {
  const { name, state, held, schedule } = sending;
  const letter = winner.toUpperCase();
  switch (act) {
    case 'send':
      return { title: `Send ${name}?`, explains: 'It begins to leave as soon as you press. What it says and who receives it cannot change afterwards.', button: (count) => (count ? `Send to ${count}` : 'Send'), done: 'It is on its way.', not: 'It was not sent', may: 'It may have been sent.' };
    case 'schedule':
      return { title: state === 'draft' ? `Schedule ${name}?` : `When should ${name} leave?`, explains: state === 'draft' ? 'It leaves as it is written now. You can still change it, move it or take it back.' : 'The version that was scheduled is moved. What was typed since stays beside it.', button: (count) => (count ? `${state === 'draft' ? 'Schedule' : 'Move it,'} for ${count}` : 'Schedule'), done: 'It leaves at that time.', not: 'It was not scheduled', may: 'It may have been scheduled.' };
    case 'update':
      return { title: `Update the scheduled version of ${name}?`, explains: <>What is written now takes its place, with the brand and the sender of now.{schedule ? <> It still leaves on <BothTimes {...schedule} />.</> : null}</>, button: (count) => (count ? `Update it, for ${count}` : 'Update it'), done: 'The scheduled version is what is written now.', not: 'It was not updated', may: 'It may have been updated.' };
    case 'release':
      return { title: `Release wave ${sending.nextWave?.number ?? ''} now?`, explains: 'It leaves whatever the plan says, and without waiting for news of the waves before. Look at the figures of the guard first.', button: (count) => (count ? `Release to ${count}` : 'Release'), done: 'The wave is on its way.', not: 'It was not released', may: 'It may have been released.' };
    case 'confirm': {
      const early = schedule !== null && Date.parse(schedule.at) > Date.now() && sending.waves.length === 0;
      return { title: `Let ${name} go on?`, explains: <>{held?.reason ? HELD_GOES_ON[held.reason] : 'It goes on from where it was.'} <PauseBefore held={held} reasons />{early ? <> It waits for its time again: <BothTimes {...schedule} />.</> : sending.waves.length === 0 && held?.reason !== 'preflight_failed' && !held?.details.paused && !held?.details.waveHeld ? ' It begins to leave as soon as you press.' : null}</>, button: (count) => (count ? `Let it go on, for ${count}` : 'Let it go on'), done: 'It goes on.', not: 'It was not confirmed', may: 'It may have been confirmed.' };
    }
    case 'resume':
      return { title: `Resume ${name}?`, explains: sending.paused?.by === 'guard' ? 'It goes on where it stopped. The guard judges only what leaves from now on, and pauses it again if that is as bad.' : 'It goes on where it stopped.', button: (count) => (count ? `Resume, for ${count}` : 'Resume'), done: 'It goes on.', not: 'It was not resumed', may: 'It may have been resumed.' };
    case 'choose':
      return { title: over ? `Choose ${letter}?` : `Choose ${letter} for everybody else?`, explains: over ? 'It is over, so nothing leaves. The report keeps the choice, and whatever follows it sends that version.' : `A choice does not change. ${afterTest(sending)}`, button: (count) => (over || !count ? `Choose ${letter}` : `Choose ${letter} for ${count}`), done: `Version ${letter} is the one the others receive.`, not: 'Nothing was chosen', may: 'It may have been chosen.' };
    case 'retry':
      return { title: 'Send the failed messages again?', explains: 'Do it once the cause is gone. Each leaves once more.', button: (count) => (count ? `Send again to ${count}` : 'Send again'), done: 'They are on their way again.', not: 'They were not sent again', may: 'They may have been sent again.' };
  }
}

/** When those outside the test leave, once there is a winner: the plan goes on from the test. */
function afterTest(sending: Sending): string {
  if (sending.state === 'paused') return 'The others receive it once it is resumed.';
  if (sending.held) return 'The others receive it once it goes on.';
  const plan = planOf(sending.draft, receiving(sending));
  const next = sending.waves.length + 1;
  return releaseOfWave(plan, next) === 'by_hand' ? 'The others receive it when somebody releases the next wave.' : `The next wave leaves ${spanText(plan.everyMinutes * 60)} after the test, or as soon as somebody releases it.`;
}

function Tick({ checked, onChange, label, explains, disabled }: { checked: boolean; onChange: (on: boolean) => void; label: string; explains?: ReactNode; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="flex items-start gap-2.5">
      <Checkbox id={id} className="mt-0.5" checked={checked} {...(disabled ? { disabled } : {})} {...(explains ? { 'aria-describedby': `${id}-hint` } : {})} onCheckedChange={(on) => onChange(on === true)} />
      <div className="space-y-0.5">
        <Label htmlFor={id} className="block leading-snug">
          {label}
        </Label>
        {explains ? (
          <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
            {explains}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function SizeField({ size, onSize, next }: { size: { in: 'people' | 'percent'; value: number }; onSize: (size: { in: 'people' | 'percent'; value: number }) => void; next: Sending['nextWave'] }) {
  return (
    <Field label="How many" hint={next ? `The plan has ${people(next.people)} for this wave.` : undefined}>
      {(id, hint) => (
        <span className="flex items-center gap-1.5">
          <NumberInput id={id} className="w-28" aria-describedby={hint} min={1} max={size.in === 'percent' ? 100 : 10_000_000} value={size.value} onValue={(value) => onSize({ ...size, value })} />
          <select className="select-native" aria-label="In people or in percent" value={size.in} onChange={(event) => onSize(event.target.value === 'percent' ? { in: 'percent', value: 10 } : { in: 'people', value: Math.max(1, next?.people ?? 1) })}>
            <option value="people">people</option>
            <option value="percent">% of everybody</option>
          </select>
        </span>
      )}
    </Field>
  );
}

const sumOf = ({ waves }: Sending, name: 'accepted' | 'failed' | 'unknown' | 'skippedFrequencyCap') => waves.reduce((total, { figures }) => total + figures[name], 0);
function Doubt({ sending, twice, onTwice }: { sending: Sending; twice: boolean; onTwice: (on: boolean) => void }) {
  const unknown = sumOf(sending, 'unknown');
  if (unknown === 0) return null;
  return <Tick checked={twice} onChange={onTwice} label="Also those nobody knows about" explains={`${pluralize(unknown, 'message')} may have left without an answer. Some people may receive it twice.`} />;
}

/** The connection, what is left of its quota, and how long it takes (hub 8.1). */
function Leaves({ sending, count, plan, act }: { sending: Sending; count: number; plan: ReturnType<typeof planOf>; act: SendAct }) {
  const connections = useConnections();
  const stream: keyof typeof STREAM_WORDS = sending.draft.stream;
  const connection = connections.data?.find(({ streams }) => streams.includes(stream));
  if (!connection) return null;
  const left = quotaLeft(connection);
  const { seconds, days } = timeToSend(count, connection);
  const inOne = act === 'release' || act === 'retry' || plan === AT_ONCE || ('steps' in plan && plan.steps.length === 1);
  return (
    <p className="numeric text-[13px] text-muted-foreground">
      Through <DeliveryLink panel="connections">{connection.name}</DeliveryLink>
      {connection.test ? ', which delivers nothing' : ''}. {left === Infinity ? 'It has no daily quota.' : `${pluralize(left, 'message')} left today for messages to many.`}{' '}
      {days > 0 ? `The quota spreads it over ${pluralize(days + 1, 'day')}.` : `Sending takes about ${spanText(seconds)}${inOne ? '' : ', beside the time between the waves'}.`}
    </p>
  );
}

// --- Whoever it left (EM-218) -----------------------------------------------------------------------------

export function FollowUpDialog({ sending, onClose }: { sending: Sending; onClose: () => void }) {
  const { database } = usePeople();
  const { go } = usePlace();
  const written = useSendingWritten();
  const { waves, state, audience } = sending;
  const guardCause = sending.guardCause && sending.guardCause.imports.length + sending.guardCause.domains.length > 0 ? sending.guardCause : null;
  const nameOf = useImportNames(guardCause?.imports ?? []);
  const [capped, failed, unknown] = [sumOf(sending, 'skippedFrequencyCap'), sumOf(sending, 'failed'), sumOf(sending, 'unknown')];
  const left = receiving(sending) - waves.reduce((sum, wave) => sum + wave.figures.accepted + wave.figures.failed + wave.figures.unknown + wave.figures.skippedFrequencyCap, 0);
  const choices: { what: FollowUp; label: string; explains: string }[] = [
    ...(state === 'stopped' && audience && left > 0 ? [{ what: 'not_released' as const, label: 'Those it was stopped before', explains: `About ${people(left)} were drawn and never written to.` }] : []),
    ...(capped > 0 ? [{ what: 'capped' as const, label: 'Those who had received enough', explains: `${people(capped)} were over the frequency cap and were skipped. Schedule it for a day when the cap lets them.` }] : []),
    ...(failed + unknown > 0 ? [{ what: 'not_received' as const, label: 'Those whose message failed', explains: `${people(failed)}${unknown > 0 ? `, and ${people(unknown)} of whom nobody knows whether they received it` : ''}. Do it once the cause is gone.` }] : []),
    { what: 'joined_since', label: 'Those who joined since', explains: sending.draft.stream === 'marketing' ? 'Whoever subscribed to the list after it began.' : 'Whoever was added after it began.' },
  ];
  const [what, setWhat] = useState<FollowUp>(choices[0]!.what);
  const [twice, setTwice] = useState(false);
  const [without, setWithout] = useState(guardCause !== null);
  const make = useAct({
    mutationFn: () => sendingsApi.followUp(database.id, sending.id, { what, ...(twice ? { mayReceiveTwice: true } : {}), ...(guardCause && without ? { excludeCause: true } : {}) }),
    onSuccess: (draft) => {
      void written(draft);
      toast.success('A draft for them. Nothing is sent yet.');
      onClose();
      go({ open: draft.id, on: null }, { settled: true });
    },
  });
  // Also of one that began before a restore, which only the server knows.
  const doubt = make.error instanceof ApiError && make.error.code === 'confirmation_mismatch' ? make.error.message.replace(/ If that is acceptable.*$/, '') : what === 'not_received' && unknown > 0 ? `Nobody knows whether ${pluralize(unknown, 'message')} left.` : null;
  const [asked, setAsked] = useState<string | null>(null);
  useEffect(() => {
    if (doubt) setAsked(doubt);
  }, [doubt]);
  useEffect(() => (setAsked(null), setTwice(false), make.reset()), [what]);
  const warning = doubt ?? asked;
  return (
    <Dialog open onOpenChange={(open) => !open && !make.isPending && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle className="pr-6">Follow it up</DialogTitle>
          <DialogDescription>{sending.issue ? 'An issue' : 'A campaign'} that is over is not started again. This makes a draft with the same words{sending.test ? ', of the version that won,' : ''} for the people below. You read it and send it as any other.</DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-4 text-sm">
          <RadioGroup aria-label="For whom" value={what} onValueChange={(next) => setWhat(next as FollowUp)} className="space-y-1">
            {choices.map((one) => (
              <Choice key={one.what} value={one.what} label={one.label} explains={one.explains} />
            ))}
          </RadioGroup>
          {guardCause ? <Tick checked={without} onChange={setWithout} label="Leave out what the guard named" explains={<span className="break-words">{[...guardCause.imports.map(nameOf), ...guardCause.domains].join(', ')}</span>} /> : null}
          {warning ? (
            <div className="space-y-2 rounded-md border border-warning/60 bg-warning/10 px-3 py-2.5" role="alert">
              <p>{warning.replace(/,? so some people may receive this twice\.?$/, '.')}</p>
              <Tick checked={twice} onChange={setTwice} label="Some of them may receive it twice, and I accept that" />
            </div>
          ) : null}
          {make.error && !(make.error instanceof ApiError && make.error.code === 'confirmation_mismatch') ? <ActProblem error={make.error} lost={`No answer came. Look at ${nounOf(sending.id).where}: the draft may be there already.`} /> : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={make.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={make.isPending || (warning !== null && !twice)} onClick={() => make.mutate()}>
            Make the draft
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
export { sumOf };
