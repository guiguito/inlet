import { useEffect, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { instantOf, type HeldReason, type SendingDraft, type SendingState as State_ } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { emailApi } from '@/lib/email';
import { contentOfB, isIssue, isOver, receiving, releasedPeople, sendingsApi, type GuardFound, type Interval, type Judged, type Sending, type SendingSummary, type Wave } from '@/lib/email-sendings';
import { newslettersApi } from '@/lib/email-newsletters';
import type { RenderAsk } from '@/lib/email-messages';
import { formatDateTime, pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { percentText, State, useSenders } from './delivery-parts';
import { useActorName } from './message-words';
import { peopleKey, usePeople, usePlace } from './parts';

/** What the pages of campaigns and of issues share: one that is read while it moves, its state in words, its waves, and times in two zones. */

export const people = (count: number) => pluralize(count, 'person', 'people');
export const sendingsText = (count: number) => pluralize(count, 'issue or campaign', 'issues and campaigns');

// --- Reading one ------------------------------------------------------------------

const SECOND = 1_000;
/** How long until it is worth reading again. */
function readAgain(sending: Sending | undefined): number | false {
  if (!sending) return false;
  const { state, schedule, finishedAt, goal } = sending;
  if (state === 'sending' || (isOver(sending) && finishedAt === null)) return 3 * SECOND;
  if (state === 'scheduled') return schedule && Date.parse(schedule.at) - Date.now() < 120 * SECOND ? 3 * SECOND : 30 * SECOND;
  if (state === 'paused' || state === 'held') return 10 * SECOND;
  return goal && !goal.final ? 60 * SECOND : false;
}
export const sendingKey = (databaseId: string, id: string) => peopleKey(databaseId, 'sending', id);
/** One issue or campaign, read again by itself while something of it moves (EM-670). */
export function useSending(id: string) {
  const { database } = usePeople();
  return useQuery({ queryKey: sendingKey(database.id, id), queryFn: () => sendingsApi.read(database.id, id), refetchInterval: (query) => readAgain(query.state.data) });
}
/** The newsletter of an issue: its clocks, its languages, its pages. Nothing is asked of a campaign. */
export function useNewsletter(id: string | null) {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'newsletter', id), queryFn: () => newslettersApi.one(database.id, id!), enabled: id !== null });
}
/** After an act: its answer is shown at once, and every list and figure read again. */
export function useSendingWritten() {
  const { database } = usePeople();
  const queryClient = useQueryClient();
  return (sending: Sending) => {
    queryClient.setQueryData(sendingKey(database.id, sending.id), sending);
    // Not the one just answered: a read that left before the act would show it as it was.
    return queryClient.invalidateQueries({ predicate: ({ queryKey }) => queryKey[0] === 'email-people' && queryKey[1] === database.id && !(queryKey[2] === 'sending' && queryKey[3] === sending.id) });
  };
}

/** 7.2, EM-602: who makes it leave. */
export function useMaySend(sending: Pick<Sending, 'draft'>): { may: boolean; service: boolean } {
  const { canEdit, isAdmin } = usePeople();
  const service = sending.draft.stream === 'service';
  return { may: canEdit && (!service || isAdmin), service };
}

// --- States -----------------------------------------------------------------------

type Tone = ComponentProps<typeof State>['tone'];
export const STATES: Record<State_, { words: string; tone: Tone }> = {
  draft: { words: 'Draft', tone: 'waiting' },
  scheduled: { words: 'Scheduled', tone: 'waiting' },
  held: { words: 'On hold', tone: 'paused' },
  sending: { words: 'Being sent', tone: 'waiting' },
  paused: { words: 'Paused', tone: 'paused' },
  sent: { words: 'Sent', tone: 'good' },
  stopped: { words: 'Stopped', tone: 'warn' },
  failed: { words: 'Failed', tone: 'bad' },
};
export function SendingState({ sending, live = false }: { sending: Pick<SendingSummary, 'state'>; live?: boolean }) {
  const { words, tone } = STATES[sending.state];
  return (
    <span {...(live ? { role: 'status', 'data-testid': 'sending-state' } : {})} className="inline-flex text-foreground">
      <State tone={tone}>{words}</State>
    </span>
  );
}
/** What one waits for, in a line of a list. */
export const HELD_WORDS: Record<HeldReason, string> = {
  audience_grew: 'More people than you confirmed',
  preflight_failed: 'A check failed',
  events_missing: 'No news of its messages',
  key_sending_off: 'Key sending was turned off',
  restored_from_backup: 'Restored from a backup',
  wave_held: 'Its next wave is on hold',
};

/** EM-101, EM-091: why somebody receives nothing. */
export const LEFT_OUT: Record<string, string> = {
  suppressed: 'suppressed',
  not_subscribed: 'not subscribed',
  marketing_paused: 'paused marketing messages',
  contact_deleted: 'deleted',
  frequency_cap: 'over the frequency cap',
  held_out: 'held out, to compare',
};
export function LeftOut({ leftOut }: { leftOut: Record<string, number> }) {
  const lines = Object.entries(leftOut).filter(([, count]) => count > 0);
  if (lines.length === 0) return null;
  return (
    <ul className="space-y-0.5 text-[13px]" aria-label="Who is left out, and why">
      {lines.map(([reason, count]) => (
        <li key={reason} className="numeric">
          {people(count)} left out: {LEFT_OUT[reason] ?? reason.replaceAll('_', ' ')}
        </li>
      ))}
    </ul>
  );
}

// --- Times ------------------------------------------------------------------------

export const readerZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
export const cityOf = (zone: string) => (zone.split('/').at(-1) ?? zone).replaceAll('_', ' ');
const inZone = (at: string | Date, timeZone: string) => new Intl.DateTimeFormat(undefined, { timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at));
/** The same in a sentence that is text alone. */
export const timeIn = (at: string, timezone: string = readerZone): string => `${inZone(at, timezone)} in ${cityOf(timezone)}`;
/** 8.1: a time in the zone it was set in, and in the reader's. */
export function BothTimes({ at, timezone }: { at: string | Date; timezone: string }) {
  const [there, here] = [inZone(at, timezone), inZone(at, readerZone)];
  return (
    <>
      <span className="font-medium">
        {there} in {cityOf(timezone)}
      </span>
      {there === here ? ', the same time for you' : `, which is ${here} for you, in ${cityOf(readerZone)}`}
    </>
  );
}
/** A time that a clock change skips or repeats. */
export function clockChange(local: string, timezone: string, resolved: 'exact' | 'skipped' | 'repeated', at: Date): string | null {
  const time = local.slice(11);
  const real = new Intl.DateTimeFormat(undefined, { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  if (resolved === 'skipped') return `The clocks skip ${time} that night in ${cityOf(timezone)}, so it leaves at ${real}.`;
  return resolved === 'repeated' ? `The clocks show ${time} twice that night in ${cityOf(timezone)}: it leaves the first time.` : null;
}
export const readLocal = (local: string, timezone: string) => {
  try {
    return instantOf(local, timezone);
  } catch {
    return null;
  }
};

export function spanText(seconds: number): string {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 5_400) return `${Math.round(seconds / 60)} min`;
  const [hours, minutes] = [Math.floor(seconds / 3_600), Math.round((seconds % 3_600) / 60)];
  if (hours < 48) return minutes === 0 || minutes === 60 ? `${hours + (minutes === 60 ? 1 : 0)} h` : `${hours} h ${minutes} min`;
  return pluralize(Math.round(seconds / 86_400), 'day');
}
/** Counts down on its own, and says nothing to a screen reader, which would hear each second. */
export function Countdown({ to, over }: { to: string; over: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), SECOND);
    return () => window.clearInterval(timer);
  }, []);
  const left = (Date.parse(to) - now) / SECOND;
  return <span className="numeric">{left <= 0 ? over : `In ${spanText(left)}`}</span>;
}

// --- Fields that hold a half-typed value --------------------------------------------------

/** What is typed is kept while it is no value yet, and what is stored comes back when one leaves the field so. */
export function KeptInput({ value, valid, onValue, ...props }: Omit<ComponentProps<typeof Input>, 'value' | 'onChange'> & { value: string; valid: (text: string) => boolean; onValue: (text: string) => void }) {
  const [typed, setTyped] = useState({ text: value, value });
  const text = typed.value === value ? typed.text : value;
  return (
    <Input
      {...props}
      value={text}
      aria-invalid={!valid(text)}
      onChange={({ target }) => {
        const next = valid(target.value) ? target.value : value;
        setTyped({ text: target.value, value: next });
        if (next !== value) onValue(next);
      }}
      onBlur={(event) => {
        if (!valid(text)) setTyped({ text: value, value });
        props.onBlur?.(event);
      }}
    />
  );
}
export function NumberInput({ value, min, max, whole = true, onValue, className, ...props }: Omit<ComponentProps<typeof KeptInput>, 'value' | 'valid' | 'onValue' | 'min' | 'max'> & { value: number; min: number; max: number; whole?: boolean; onValue: (value: number) => void }) {
  const valid = (text: string) => text.trim() !== '' && Number.isFinite(Number(text)) && Number(text) >= min && Number(text) <= max && (!whole || Number.isInteger(Number(text)));
  return <KeptInput {...props} inputMode={whole ? 'numeric' : 'decimal'} autoComplete="off" className={cn('numeric w-20', className)} value={String(value)} valid={valid} onValue={(text) => onValue(Number(text))} />;
}

// --- What it looks like ----------------------------------------------------------------------

/** A version as it leaves: with its sender, its brand, the name of its list, and the name it shows. */
export function usePreviewOf(draft: Omit<SendingDraft, 'public'>, version: 'a' | 'b', language: string): { ask: RenderAsk; fromName: string | null } {
  const senders = useSenders();
  const { content, test, stream, listId, senderId, senderName, brandId } = draft;
  // Named even when it is the usual one, or a list with a sender of its own would show that one.
  const sender = senderId ?? senders.data?.find(({ defaultOf }) => defaultOf.includes(stream))?.id;
  const ask = useMemo(
    () => ({ content: version === 'b' ? contentOfB(content, test) : content, kind: stream, language, ...(sender ? { senderId: sender } : {}), ...(brandId ? { brandId } : {}), ...(stream === 'marketing' && listId && sender ? { listId } : {}) }),
    [content, test, version, stream, language, sender, brandId, listId],
  );
  return { ask, fromName: version === 'b' && test?.what === 'sender_name' && test.b.senderName ? test.b.senderName : senderName };
}

// --- Names of what it reads -----------------------------------------------------------------

/** ponytail: the newest 200 campaigns, and the newest 50 issues of each newsletter, one request for each, which the field says; a search if somebody needs an older one. */
const [CAMPAIGNS, ISSUES] = [200, 50];
/** The issues and campaigns that may be named, the newest first. `more`: there are older ones. */
export function useSendingNames(enabled = true) {
  const { database } = usePeople();
  return useQuery({
    queryKey: peopleKey(database.id, 'sending-names'),
    queryFn: async () => {
      const [first, newsletters] = await Promise.all([sendingsApi.campaigns(database.id, { limit: CAMPAIGNS }), newslettersApi.all(database.id)]);
      const issues = await Promise.all(newsletters.map(({ id }) => newslettersApi.issues(database.id, id, { limit: ISSUES })));
      const sendings = [...first.campaigns, ...issues.flatMap((page) => page.issues)].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      return { sendings, more: first.nextCursor !== null || issues.some(({ nextCursor }) => nextCursor !== null) };
    },
    enabled,
    staleTime: 60_000,
  });
}

/** The files that imports came from, by ID. */
export function useImportNames(ids: readonly string[]): (id: string) => string {
  const { database } = usePeople();
  const known = useQuery({
    queryKey: peopleKey(database.id, 'import-names', [...ids].sort()),
    queryFn: async () => Object.fromEntries(await Promise.all(ids.map((id) => emailApi.import(database.id, id).then((one) => [id, one.filename ?? `Import of ${formatDateTime(one.createdAt)}`], (error: unknown) => [id, error instanceof ApiError && error.status === 404 ? 'An import since deleted' : id])))) as Record<string, string>,
    enabled: ids.length > 0,
    staleTime: 60_000,
  });
  return (id) => known.data?.[id] ?? id;
}

// --- The guard ------------------------------------------------------------------------------

const MEASURES = { bounces: 'bounced for good', complaints: 'were reported as spam' } as const;
const MEASURED = { bounces: 'Bounced for good', complaints: 'Reported as spam' } as const;
/** EM-670: what the guard sees beside its limits. */
export function GuardFigures({ guard }: { guard: { bounces: Judged; complaints: Judged } }) {
  return (
    <dl className="space-y-2 text-sm" data-testid="guard-figures">
      {(['bounces', 'complaints'] as const).map((name) => {
        const { count, of, limitPercent, minimum, crossed } = guard[name];
        return (
          <div key={name}>
            <dt className="text-[13px] text-muted-foreground">{MEASURED[name]}</dt>
            <dd className="numeric">
              <span className={cn('font-medium', crossed && 'text-destructive')}>
                {count.toLocaleString()} of {of.toLocaleString()}
                {of > 0 ? `, ${percentText(count / of)}` : ''}
              </span>
              <span className="block text-[13px] text-muted-foreground">
                It pauses above {limitPercent.toLocaleString()}%, from {minimum} on
              </span>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
const limitText = ({ count, of, limitPercent }: GuardFound['bounces'], name: keyof typeof MEASURES): string =>
  `${count.toLocaleString()} of ${of.toLocaleString()} messages ${MEASURES[name]}: ${percentText(count / of)}, over the limit of ${limitPercent.toLocaleString()}%.`;
const crossedIn = (figures: GuardFound) => (['bounces', 'complaints'] as const).filter((name) => figures[name].crossed);

/** The pause that a hold took the place of (EM-153, section 11), or nothing when there was none, or none is known. It does not come back. */
export function PauseBefore({ held, reasons = false }: { held: Sending['held']; /** With the limit that the guard found passed, where nothing else says it. */ reasons?: boolean }) {
  const { database } = usePeople();
  const { paused, guard, waveHeld } = held?.details ?? {};
  if (!paused && !guard) return null;
  const { by, until, figures } = paused ?? { by: 'guard', until: null, figures: null };
  return (
    <>
      {by === 'guard' ? 'The guard had paused it.' : until ? <>Your team had paused it until <BothTimes at={until} timezone={database.timezone} />.</> : 'Your team had paused it, until somebody resumed it.'}
      {reasons && figures ? ` ${crossedIn(figures).map((name) => limitText(figures[name], name)).join(' ')}` : ''} That pause does not come back: {waveHeld ? 'what was released leaves' : 'it leaves'} at once if somebody lets it go on{waveHeld ? ', and its next wave is on hold again' : ''}.
    </>
  );
}

/** EM-263: which limit, by how much, and where most of it came from. */
export function GuardReason({ figures }: { figures: GuardFound }) {
  const nameOf = useImportNames(figures.imports.map(({ importId }) => importId));
  const sources = [
    ...figures.imports.map(({ importId, count, of }) => ({ key: importId, words: <>the import <span className="break-all font-medium">{nameOf(importId)}</span></>, count, of })),
    ...figures.domains.map(({ domain, count, of }) => ({ key: domain, words: <>addresses at <span className="break-all font-medium">{domain}</span></>, count, of })),
  ];
  return (
    <>
      {crossedIn(figures).map((name) => (
        <p key={name} className="numeric">
          {limitText(figures[name], name)}
        </p>
      ))}
      {sources.length > 0 ? (
        <div>
          <p>Where most of it came from:</p>
          <ul className="numeric list-disc space-y-0.5 pl-5">
            {sources.map(({ key, words, count, of }) => (
              <li key={key}>
                {words}: {count.toLocaleString()} of {of.toLocaleString()}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

// --- Waves ----------------------------------------------------------------------------------

const done = ({ figures }: Wave) => figures.accepted + figures.failed + figures.unknown + figures.skippedFrequencyCap;
/** The whole audience as one line: each wave as wide as its people, filled as its messages leave, then the next one, and the rest. */
export function WaveTrack({ sending }: { sending: Pick<Sending, 'waves' | 'nextWave' | 'audience' | 'confirmedCount' | 'state'> }) {
  const { waves, nextWave } = sending;
  const all = Math.max(1, receiving(sending));
  const released = releasedPeople(sending);
  const wide = (count: number) => ({ flexGrow: count / all, flexBasis: 0 });
  const next = isOver(sending) ? 0 : Math.min(nextWave?.people ?? 0, all - released);
  const rest = Math.max(0, all - released - next);
  return (
    <div className="flex h-5 w-full gap-0.5 [&>:first-child]:rounded-l-md [&>:last-child]:rounded-r-md" role="img" aria-label={`${released.toLocaleString()} of ${people(all)} released, in ${pluralize(waves.length, 'wave')}`} data-testid="wave-track">
      {waves.map((wave) => (
        <span key={wave.number} className="relative min-w-0.5 overflow-hidden bg-primary/25" style={wide(wave.people)}>
          <span className="absolute inset-y-0 left-0 bg-primary transition-[width]" style={{ width: `${Math.min(100, (done(wave) / Math.max(1, wave.people)) * 100)}%` }} />
        </span>
      ))}
      {next > 0 ? <span className="min-w-0.5 border border-dashed border-primary/70" style={wide(next)} /> : null}
      {rest > 0 ? <span className="min-w-0.5 bg-secondary" style={wide(rest)} /> : null}
    </div>
  );
}

const WAITS_FOR: Record<string, string> = { quota: 'for the quota', quiet_hours: 'for the morning', warmup: 'for the next day of the warm-up' };
/** EM-615: each wave with its own figures. */
export function WaveTable({ sending }: { sending: Sending }) {
  const nameOf = useActorName();
  const { waves, goal, draft } = sending;
  const { database } = usePeople();
  const tracking = draft.tracking ?? database.tracking;
  // EM-217: what was released goes on under these two holds.
  const leaves = sending.state === 'sending' || sending.held?.reason === 'wave_held' || sending.held?.reason === 'events_missing';
  const open = waves.filter(({ handedOverAt }) => handedOverAt === null).length;
  const waiting = (wave: Wave): string => {
    const { waits } = sending;
    if (waits.length === 0) return leaves ? ', leaving now' : ', not all of it has left';
    // Of several waves at once, each by its own figures.
    if (open === 1) return waits.map(({ for: what, people: count }) => `, ${count.toLocaleString()} ${count === 1 ? 'waits' : 'wait'} ${WAITS_FOR[what] ?? ''}`).join('');
    const count = Math.max(0, wave.people - done(wave));
    return `, ${count.toLocaleString()} ${count === 1 ? 'waits' : 'wait'} ${waits.length === 1 ? (WAITS_FOR[waits[0]!.for] ?? '') : ''}`.trimEnd();
  };
  const share = (count: number, of: number) => (of > 0 ? <span className="block text-xs text-muted-foreground">{percentText(count / of)}</span> : null);
  const sum = (name: keyof Wave['figures']) => waves.reduce((total, { figures }) => total + figures[name], 0);
  const columns: { label: string; cell: (figures: Wave['figures']) => ReactNode }[] = [
    { label: 'Taken by the provider', cell: ({ accepted }) => accepted.toLocaleString() },
    { label: 'Delivered', cell: ({ delivered, accepted }) => <>{delivered.toLocaleString()}{share(delivered, accepted)}</> },
    { label: 'Bounced', cell: ({ bouncedHard, bouncedSoft, accepted }) => <>{(bouncedHard + bouncedSoft).toLocaleString()}{share(bouncedHard + bouncedSoft, accepted)}</> },
    { label: 'Spam', cell: ({ complained }) => complained.toLocaleString() },
    ...(sum('failed') + sum('unknown') > 0 ? [{ label: 'Failed or unknown', cell: ({ failed, unknown }: Wave['figures']) => (failed + unknown).toLocaleString() }] : []),
    ...(sum('skippedFrequencyCap') > 0 ? [{ label: 'Over the cap', cell: ({ skippedFrequencyCap }: Wave['figures']) => skippedFrequencyCap.toLocaleString() }] : []),
    // Clicks counted in total are of no wave: a column of zeros would say that nobody clicked.
    ...(tracking.clicks === 'individual' || sum('trackedClicked') > 0 ? [{ label: 'Clicked, of those tracked', cell: ({ trackedClicked }: Wave['figures']) => trackedClicked.toLocaleString() }] : []),
    ...(goal || draft.goal ? [{ label: 'Did it after', cell: ({ goalReached }: Wave['figures']) => goalReached.toLocaleString() }] : []),
  ];
  return (
    <div data-testid="wave-table">
      <Table region="Waves">
        <caption className="sr-only">The waves that were released</caption>
        <TableHeader>
          <TableRow>
            <TableHead>Wave</TableHead>
            <TableHead className="text-right">People</TableHead>
            <TableHead>Released</TableHead>
            {columns.map(({ label }) => (
              <TableHead key={label} className="text-right">
                {label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {waves.map((wave) => (
            <TableRow key={wave.number}>
              <TableCell className="numeric align-top">{wave.number}</TableCell>
              <TableCell className="numeric text-right align-top font-medium">{wave.people.toLocaleString()}</TableCell>
              <TableCell className="min-w-44 align-top">
                {wave.releasedBy ? `By ${nameOf(wave.releasedBy)}` : 'By itself'}
                <span className="numeric block text-xs text-muted-foreground">
                  {formatDateTime(wave.releasedAt)}
                  {wave.handedOverAt !== null ? '' : waiting(wave)}
                </span>
              </TableCell>
              {columns.map(({ label, cell }) => (
                <TableCell key={label} className="numeric text-right align-top">
                  {cell(wave.figures)}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

// --- Comparisons -------------------------------------------------------------------------------

const points = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value * 100).toLocaleString(undefined, { maximumFractionDigits: 1 })}`;
/** EM-619, EM-626: a difference with its interval, or that nobody can tell. Null: the counts say what there is to say. */
export function Difference({ of, better, worse }: { of: Interval; /** Said when it is clear, above and below zero. */ better: string; worse: string }) {
  if (of.clear === null || of.difference === null) return <p className="text-[13px] text-muted-foreground">Fewer than 30 people in a group: only the counts are shown.</p>;
  return (
    <p className="numeric text-sm">
      <span className="font-medium">{of.clear ? (of.difference > 0 ? better : worse) : 'Not enough people to tell.'}</span>{' '}
      <span className="text-muted-foreground">
        The difference is {points(of.difference)} points, somewhere between {points(of.low!)} and {points(of.high!)}, 95 times in 100.
      </span>
    </p>
  );
}

export function SendingLink({ id, children, className }: { id: string; children: ReactNode; className?: string }) {
  const { to } = usePlace();
  return (
    <Link className={className ?? 'break-words font-medium underline underline-offset-4'} to={to({ tab: 'messages', panel: isIssue(id) ? 'newsletters' : 'campaigns', open: id, on: null })}>
      {children}
    </Link>
  );
}
