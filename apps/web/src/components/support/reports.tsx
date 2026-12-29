import { useId, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { TagColor } from '@inlet/shared/support-core';
import { query, request } from '@/lib/api';
import { formatRelative, pluralize } from '@/lib/format';
import { EmptyState } from '@/components/empty-state';
import { TrendChart, type ChartAnswer } from '@/components/trend-chart';
import { Failed, Field } from '@/components/email/parts';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { TagDot, ageWords, type SupportPanelProps } from './parts';

/** Reports (Customer Support 6.9, 8.1; SU-120 to SU-125). What the API answers is `SupportReport` of `services/support/reports.ts`. */

type Times = { count: number; median: number | null; p90: number | null };
type Figures = { opened: number; solved: number; reopened: number; firstReply: Times; solution: Times; ratings: { answers: number; share: number | null } };
type Waiting = { count: number; oldestSince: string | null };
type Span = { from: string; to: string };
type Split = 'channel' | 'tag' | 'assignee' | 'version';
type Group = { key: string | null; name: string | null; others: boolean; waiting: Waiting; current: Figures; previous: Figures };
type Report = {
  range: Span;
  previousRange: Span;
  readAt: string;
  waiting: Waiting;
  current: Figures;
  previous: Figures;
  days: ({ day: string } & Figures)[];
  split: { by: Split; more: number; groups: Group[] } | null;
  tags: { id: string; name: string; color: TagColor; conversations: number; previous: number }[];
  versions: { version: string; conversations: number; previous: number; crashFree: { database: { id: string; name: string }; rate: number; sessions: number; lowConfidence: boolean }[] }[];
  crashFreeMissing: boolean;
};

const RANGES = [
  ['7', 'Last 7 days'],
  ['30', 'Last 30 days'],
  ['90', 'Last 90 days'],
  ['365', 'Last 12 months'],
] as const;
const SPLITS: Record<Split, string> = { channel: 'Channel', tag: 'Tag', assignee: 'Assignee', version: 'App version' };

/** A calendar day of the reader's, `ago` days back. */
const dayOf = (ago: number) => {
  const at = new Date();
  at.setDate(at.getDate() - ago);
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
};
const dayText = (day: string, year = true) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' });
const spanText = ({ from, to }: Span) => `${dayText(from)} to ${dayText(to)}`;

/** Seconds, to the minute, in the two largest units it has. */
function duration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return hours % 24 ? `${Math.floor(hours / 24)} days ${hours % 24} h` : `${hours / 24} days`;
}
/** A share below the whole is never said to be all of it, nor one above nothing to be none. */
const percent = (share: number) => (share > 0 && share < 1 ? Math.min(0.999, Math.max(0.001, share)) : share).toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 });
const count = (value: number) => value.toLocaleString();

export default function Reports({ database }: SupportPanelProps) {
  const [params, setParams] = useSearchParams();
  const change = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries(patch)) {
      if (value === null) next.delete(name);
      else next.set(name, value);
    }
    setParams(next, { replace: true });
  };
  const custom = params.get('days') === 'custom';
  const days = RANGES.find(([value]) => value === params.get('days'))?.[0] ?? '30';
  const split = (Object.keys(SPLITS) as Split[]).find((one) => one === params.get('split'));
  const from = custom ? (params.get('from') ?? dayOf(29)) : dayOf(Number(days) - 1);
  const to = custom ? (params.get('to') ?? dayOf(0)) : dayOf(0);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const chosen = from !== '' && to !== '';
  const report = useQuery({
    queryKey: ['support-report', database.id, from, to, split, timezone],
    queryFn: ({ signal }) => request<Report>(`/v1/support-databases/${database.id}/report?${query({ from, to, split, timezone })}`, { signal }),
    enabled: chosen,
    // Dimmed meanwhile, so that nothing moves under the pointer.
    placeholderData: keepPreviousData,
    // A report that was refused as too long would be refused again: the person asks.
    retry: false,
    refetchInterval: (state) => (state.state.error ? false : 60_000),
  });
  const data = report.data;
  return (
    <div className="space-y-5" data-testid="reports">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Range" className="w-44">
          {(id) => (
            <select id={id} className="select-native w-full" value={custom ? 'custom' : days} onChange={(event) => change(event.target.value === 'custom' ? { days: 'custom', from, to } : { days: event.target.value, from: null, to: null })}>
              {RANGES.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
              <option value="custom">Chosen days</option>
            </select>
          )}
        </Field>
        {custom ? (
          <>
            <Field label="From" className="w-40">
              {(id) => <Input id={id} type="date" max={to} value={from} onChange={(event) => change({ from: event.target.value })} />}
            </Field>
            <Field label="To" className="w-40">
              {(id) => <Input id={id} type="date" min={from} max={dayOf(0)} value={to} onChange={(event) => change({ to: event.target.value })} />}
            </Field>
          </>
        ) : null}
        <Field label="Split by" className="w-44">
          {(id) => (
            <select id={id} className="select-native w-full" value={split ?? ''} onChange={(event) => change({ split: event.target.value || null })}>
              <option value="">Nothing</option>
              {Object.entries(SPLITS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      {/* A report that could not be read again says so, and keeps what it shows. */}
      {report.error ? <Failed error={report.error} retry={report.refetch} /> : null}
      {!chosen ? (
        <p className="text-sm text-muted-foreground">Choose both days.</p>
      ) : !data ? (
        report.error ? null : <Skeleton className="h-96" />
      ) : (
        <div className={report.isPlaceholderData ? 'space-y-5 opacity-60' : 'space-y-5'} aria-busy={report.isPlaceholderData}>
          <Body data={data} />
        </div>
      )}
    </div>
  );
}

function Body({ data }: { data: Report }) {
  const { current, previous, waiting } = data;
  const nothing = current.opened === 0 && current.solved === 0 && current.reopened === 0 && current.ratings.answers === 0;
  return (
    <>
      <p className="max-w-[84ch] text-[13px] text-muted-foreground">
        {spanText(data.range)}, beside {spanText(data.previousRange)}. Times are clock time, nights and weekends included. {data.range.to === dayOf(0) ? 'Today is not over yet. ' : ''}Read {formatRelative(data.readAt)}: what changed in the last
        minute may be missing.
      </p>
      {nothing ? <EmptyState title="Nothing was opened or solved in these days" description="Choose other days, or wait: a conversation shows here within a minute or so of what happens to it." /> : null}
      <Strip className="grid-cols-2 lg:grid-cols-4">
        <Figure id="opened" title="Opened" value={count(current.opened)} before={count(previous.opened)} definition="Conversations opened in these days, on the day they were opened. Those in Filtered are left out, and one that was merged counts once." />
        <Figure id="solved" title="Solved" value={count(current.solved)} before={count(previous.solved)} definition="Times a conversation was solved, on the day it was. One that was opened again and solved once more counts twice." />
        <Figure id="reopened" title="Reopened" value={count(current.reopened)} before={count(previous.reopened)} definition="Times a solved conversation was opened again, on the day it was." />
        <Figure
          id="waiting"
          title="Waiting for the team now"
          value={count(waiting.count)}
          of={waiting.oldestSince ? `The oldest for ${ageWords(waiting.oldestSince)}` : waiting.count === 0 ? 'Nobody waits' : 'None has a message without a reply'}
          definition="Conversations that wait for your team at this moment, whatever the days chosen: those of the view To answer."
        />
      </Strip>
      <Strip className="grid-cols-1 md:grid-cols-3">
        <TimesFigure
          id="first-reply"
          title="Time to first reply"
          times={current.firstReply}
          before={previous.firstReply}
          definition="From the person’s first message to the first reply that left, an acknowledgement apart, on the day the conversation was opened. One without a reply yet, or opened by your team, is not in it. Half took the median or less, and nine of ten the 90th percentile or less."
        />
        <TimesFigure
          id="solution"
          title="Time to solution"
          times={current.solution}
          before={previous.solution}
          definition="From the person’s first message to the last time it was solved, on the day of that solution. One that your team opened is not in it. Half took the median or less, and nine of ten the 90th percentile or less."
        />
        <Figure
          id="ratings"
          title="Solved the problem"
          value={current.ratings.share === null ? 'Fewer than 10 answers' : percent(current.ratings.share)}
          small={current.ratings.share === null}
          of={`Of ${pluralize(current.ratings.answers, 'answer')}`}
          before={previous.ratings.share === null ? `${pluralize(previous.ratings.answers, 'answer')}` : `${percent(previous.ratings.share)} of ${count(previous.ratings.answers)}`}
          definition="Of the answers to “Did this solve your problem?”, how many were Yes, on the day of the solution they are about. No share is shown below 10 answers."
        />
      </Strip>
      {data.split ? <SplitTable split={data.split} /> : null}
      {nothing ? null : <ByDay data={data} />}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
        <Tags tags={data.tags} />
        <Versions versions={data.versions} missing={data.crashFreeMissing} />
      </div>
    </>
  );
}

/** A figure strip is one panel divided by hairlines (DESIGN.md). */
function Strip({ children, className }: { children: ReactNode; className: string }) {
  return <dl className={`grid gap-px overflow-hidden rounded-lg border bg-border shadow-xs ${className}`}>{children}</dl>;
}

function Figure({ id, title, value, small, of, before, definition }: { id: string; title: string; value: string; small?: boolean; of?: string; before?: string; definition: string }) {
  return (
    <div className="min-w-0 space-y-1 bg-card px-4 py-3.5" data-testid={`figure-${id}`}>
      <dt className="text-[13px] text-muted-foreground">{title}</dt>
      <dd className={small ? 'text-[15px] font-semibold leading-8' : 'numeric text-2xl font-semibold tracking-tight'}>{value}</dd>
      {of ? <dd className="numeric text-[13px]">{of}</dd> : null}
      {before === undefined ? null : <dd className="numeric text-[13px] text-muted-foreground">Before: {before}</dd>}
      <dd className="text-[13px]">
        <details>
          <summary className="w-fit cursor-pointer py-0.5 text-muted-foreground underline underline-offset-4">
            Definition<span className="sr-only"> of {title}</span>
          </summary>
          <p className="pt-1 text-muted-foreground">{definition}</p>
        </details>
      </dd>
    </div>
  );
}

const timesText = ({ count: of, median }: Times) => (median === null ? '—' : `${duration(median)} (of ${count(of)})`);

function TimesFigure({ id, title, times, before, definition }: { id: string; title: string; times: Times; before: Times; definition: string }) {
  return (
    <Figure
      id={id}
      title={`${title}, median`}
      value={times.median === null ? '—' : duration(times.median)}
      of={times.count === 0 ? 'Of no conversation' : `Of ${pluralize(times.count, 'conversation')} · 90th percentile ${duration(times.p90!)}`}
      before={timesText(before)}
      definition={definition}
    />
  );
}

// --- By day -----------------------------------------------------------------------------------------------------

/** The chart of UX Analytics, fed with a series for each line (SU-120: the distribution of each by day). */
function chart(data: Report, lines: [string, (day: Report['days'][number]) => number | null][]): ChartAnswer {
  const today = dayOf(0);
  return {
    range: data.range,
    interval: 'day',
    timezone: '',
    keptFrom: null,
    series: lines.map(([label, value]) => ({
      label,
      event: label,
      metric: 'events' as ChartAnswer['series'][number]['metric'],
      covered: null,
      notice: null,
      points: data.days.map((day) => ({ start: day.day, label: dayText(day.day, false), value: value(day), incomplete: day.day === today })),
    })),
  };
}

/** A median and a 90th percentile, in the unit that suits the longest of them. */
function TimeChart({ data, title, of }: { data: Report; title: string; of: 'firstReply' | 'solution' }) {
  const longest = Math.max(0, ...data.days.map((day) => day[of].p90 ?? 0));
  const [unit, size] = longest < 7_200 ? ['minutes', 60] : longest < 172_800 ? ['hours', 3_600] : ['days', 86_400];
  const read = (at: 'median' | 'p90') => (day: Report['days'][number]) => (day[of][at] === null ? null : Math.round((day[of][at]! / (size as number)) * 10) / 10);
  return (
    <Panel title={`${title} by day, in ${unit}`} description="A day without one has no point.">
      <TrendChart answer={chart(data, [['Median', read('median')], ['90th percentile', read('p90')]])} counts={{ label: 'Conversations', values: data.days.map((day) => day[of].count) }} />
    </Panel>
  );
}

function ByDay({ data }: { data: Report }) {
  return (
    <>
      <Panel title="Conversations by day">
        <TrendChart answer={chart(data, [['Opened', (day) => day.opened], ['Solved', (day) => day.solved], ['Reopened', (day) => day.reopened]])} />
      </Panel>
      <TimeChart data={data} title="Time to first reply" of="firstReply" />
      <TimeChart data={data} title="Time to solution" of="solution" />
    </>
  );
}

function Panel({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  const id = useId();
  return (
    <Card role="region" aria-labelledby={id}>
      <CardHeader>
        <CardTitle id={id}>{title}</CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

// --- The split ----------------------------------------------------------------------------------------------------

function groupName(by: Split, { key, name, others }: Group): string {
  if (others) return 'Other members';
  if (key === null) return { channel: 'No channel', tag: 'No tag', assignee: 'Unassigned', version: 'No version' }[by];
  if (by === 'channel') return key === 'email' ? 'By email' : 'Not by email';
  return name ?? 'A member who has left';
}

function SplitTable({ split: { by, more, groups } }: { split: NonNullable<Report['split']> }) {
  // SU-123: no ranking of members. They stand by name, whatever their figures, and those who are nobody in particular last.
  const last = (group: Group) => Number(group.others || group.key === null);
  const rows = by === 'assignee' ? [...groups].sort((a, b) => last(a) - last(b) || groupName(by, a).localeCompare(groupName(by, b))) : groups;
  const title = `By ${SPLITS[by].toLowerCase()}`;
  const counted = (now: number, before: number) => (
    <>
      {count(now)}
      <span className="block text-xs text-muted-foreground">Before: {count(before)}</span>
    </>
  );
  const timed = (now: Times, before: Times) => (
    <>
      {timesText(now)}
      {now.p90 === null ? null : <span className="block text-xs text-muted-foreground">90th percentile {duration(now.p90)}</span>}
      <span className="block text-xs text-muted-foreground">Before: {timesText(before)}</span>
    </>
  );
  return (
    <Panel
      title={title}
      {...(by === 'assignee'
        ? { description: 'This is for sharing the work: nobody is ranked. A member is named only to an Admin and to themselves.' }
        : by === 'tag'
          ? { description: 'A conversation with two tags is in both.' }
          : {})}
    >
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing to split.</p>
      ) : (
        <div className="rounded-md border">
          {/* Its own border: the first and last columns keep their padding, which a table in a panel loses (index.css). */}
          <Table region={`${SPLITS[by]} table`} className="numeric whitespace-nowrap [&_tr>:first-child]:!pl-4 [&_tr>:last-child]:!pr-4 [&_td]:align-top">
            <TableHeader>
              <TableRow>
                {[SPLITS[by], 'Opened', 'Solved', 'Reopened', 'Waiting now', 'First reply, median', 'Solution, median', 'Solved the problem'].map((head) => (
                  <TableHead key={head}>{head}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((group) => (
                <TableRow key={group.others ? '*' : (group.key ?? '')}>
                  <th scope="row" dir="auto" className="max-w-48 truncate px-3 py-2 text-left align-top font-medium">
                    {groupName(by, group)}
                  </th>
                  <TableCell>{counted(group.current.opened, group.previous.opened)}</TableCell>
                  <TableCell>{counted(group.current.solved, group.previous.solved)}</TableCell>
                  <TableCell>{counted(group.current.reopened, group.previous.reopened)}</TableCell>
                  <TableCell>
                    {count(group.waiting.count)}
                    {group.waiting.oldestSince ? <span className="block text-xs text-muted-foreground">Oldest for {ageWords(group.waiting.oldestSince)}</span> : null}
                  </TableCell>
                  <TableCell>{timed(group.current.firstReply, group.previous.firstReply)}</TableCell>
                  <TableCell>{timed(group.current.solution, group.previous.solution)}</TableCell>
                  <TableCell>{group.current.ratings.share === null ? `${pluralize(group.current.ratings.answers, 'answer')}, too few` : `${percent(group.current.ratings.share)} of ${count(group.current.ratings.answers)}`}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {more > 0 ? <p className="mt-2 text-[13px] text-muted-foreground">{pluralize(more, 'more group')} with fewer conversations {more === 1 ? 'is' : 'are'} not shown.</p> : null}
    </Panel>
  );
}

// --- Tags and versions (SU-122) --------------------------------------------------------------------------------------

const changed = (now: number, before: number) => (now === before ? `As many as before` : `${now > before ? 'Up' : 'Down'} from ${count(before)}`);

function Tags({ tags }: { tags: Report['tags'] }) {
  return (
    <Panel title="Tags" description="The ten with the most conversations opened.">
      {tags.length === 0 ? (
        <p className="text-sm text-muted-foreground">No conversation opened in these days has a tag.</p>
      ) : (
        <ul className="divide-y text-sm">
          {tags.map((tag) => (
            <li key={tag.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 py-2">
              <TagDot color={tag.color} />
              <span className="min-w-0 flex-1 truncate" dir="auto">
                {tag.name}
              </span>
              <span className="numeric font-medium">{count(tag.conversations)}</span>
              <span className="numeric w-32 text-right text-[13px] text-muted-foreground">{changed(tag.conversations, tag.previous)}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function Versions({ versions, missing }: { versions: Report['versions']; missing: boolean }) {
  return (
    <Panel title="App versions" description="The ten with the most conversations opened.">
      {versions.length === 0 ? (
        <p className="text-sm text-muted-foreground">No conversation opened in these days says its app version.</p>
      ) : (
        <ul className="divide-y text-sm">
          {versions.map((one) => (
            <li key={one.version} className="space-y-1 py-2">
              <div className="flex flex-wrap items-center gap-x-3">
                <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{one.version}</span>
                <span className="numeric font-medium">{count(one.conversations)}</span>
                <span className="numeric w-32 text-right text-[13px] text-muted-foreground">{changed(one.conversations, one.previous)}</span>
              </div>
              {one.crashFree.map(({ database, rate, sessions, lowConfidence }) => (
                <p key={database.id} className="numeric flex flex-wrap items-center gap-x-2 text-[13px] text-muted-foreground">
                  <span>
                    {percent(rate)} of {pluralize(sessions, 'session')} crash-free in {database.name}
                  </span>
                  {lowConfidence ? <Badge variant="outline">Few sessions</Badge> : null}
                </p>
              ))}
            </li>
          ))}
        </ul>
      )}
      {versions.length > 0 && missing ? (
        <p role="status" className="mt-2 text-[13px]">
          An analytics database did not answer in time: crash-free sessions may be missing.
        </p>
      ) : versions.length > 0 && versions.every((one) => one.crashFree.length === 0) ? (
        <p className="mt-2 text-[13px] text-muted-foreground">Crash-free sessions are shown here where the project measures them and you can read that analytics database.</p>
      ) : null}
    </Panel>
  );
}
