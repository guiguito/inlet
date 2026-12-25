import { useQuery } from '@tanstack/react-query';
import { DownloadIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiError } from '@/lib/api';
import { messagesApi, type Report, type ReportKind, type ReportRow } from '@/lib/email-messages';
import { formatDateTime, languageName, pluralize } from '@/lib/format';
import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { dayText, Note, percentText } from './delivery-parts';
import { errorText, Failed, peopleKey, usePeople, usePlace, ViewHeader } from './parts';
import { COLUMNS, count, Figure, FIGURE_WORDS, RangeField, RateFigure, rangeText, Strip, todayIn, useRange } from './report-parts';
import { INLINE, useSide } from './transactional';

/** One report (EM-100 to EM-102): each figure with its basis, machines apart, then the same by day, language, link, domain and label. */

export const RATES = ['delivery', 'bounce', 'complaint', 'unsubscribe', 'failed', 'unknown', 'clicksPerDelivered', 'opensPerDelivered'] as const;
const OUTCOMES = ['recipients', 'accepted', 'delivered', 'bouncedHard', 'bouncedSoft', 'bouncedSuppressed', 'complained', 'unsubscribed', 'failed', 'unknown', 'skipped', 'canceled', 'clicks', 'machineClicks', 'opens', 'machineOpens'];

export function ReportPage({ address }: { address: string }) {
  const { database } = usePeople();
  const { to } = usePlace();
  const range = useRange();
  const { test, field } = useSide();
  const [kind, id]: [ReportKind, string] = address.startsWith('label:') ? ['label', address.slice(6)] : [address.startsWith('report:lst_') ? 'confirmation' : 'transactional', address.slice(7)];
  const report = useQuery({ queryKey: peopleKey(database.id, 'report', kind, id, range, test), queryFn: () => messagesApi.report(database.id, kind, id, range, test), placeholderData: (before) => before });
  if (report.isLoading) return <Skeleton className="h-96" />;
  if (!report.data) {
    const gone = report.error instanceof ApiError && report.error.code === 'not_found';
    return (
      <div className="space-y-5">
        <ViewHeader back="Transactional" title={gone ? 'No such report' : 'This report could not be read'} />
        {gone ? (
          <EmptyState title={errorText(report.error)} />
        ) : (
          <>
            <RangeField range={range} today={todayIn(database.timezone)} />
            <Failed error={report.error} retry={report.refetch} />
          </>
        )}
      </div>
    );
  }
  const { data } = report;
  const name = kind === 'label' ? id : id === 'inline' ? INLINE : (data.name ?? `Deleted since (${id})`);
  const empty = OUTCOMES.every((figure) => !data.figures[figure]);
  const log = to({ panel: 'log', open: null, range: null, from: null, until: null, test: null, ...(kind === 'label' ? { label: id } : id === 'inline' ? {} : { sending: id }) });
  return (
    <div className="space-y-5" data-testid="report-page" aria-busy={report.isPlaceholderData}>
      <ViewHeader
        back="Transactional"
        title={name}
        meta={
          <>
            <span>{kind === 'label' ? 'Label' : kind === 'confirmation' ? 'Confirmations of a list' : 'Template'}</span>
            <span className="numeric">
              {rangeText(data.range)}, {data.range.timezone.replaceAll('_', ' ')}
            </span>
            {data.testConnection ? <span>Test connection: nothing was delivered</span> : null}
          </>
        }
        actions={
          <>
            {id === 'inline' ? null : (
              <Button size="sm" variant="outline" asChild>
                <Link to={log}>See them in the log</Link>
              </Button>
            )}
            {id.startsWith('tpl_') && data.name !== null ? (
              <Button size="sm" variant="outline" asChild>
                <Link to={to({ panel: 'templates', open: id })}>Open the template</Link>
              </Button>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="outline">
                  <DownloadIcon />
                  Export
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {(['csv', 'json'] as const).map((format) => (
                  <DropdownMenuItem key={format} asChild>
                    <a href={messagesApi.reportHref(database.id, kind, id, format, range, test)} download>
                      {format === 'csv' ? 'CSV, a line for each figure' : 'JSON'}
                    </a>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <RangeField range={range} today={todayIn(data.range.timezone)} />
        {field}
      </div>
      {data.messagesOnTheOtherSide > 0 ? (
        <Note
          tone="plain"
          action={
            <Button size="sm" variant="outline" asChild>
              <Link to={to({ test: test ? null : 'true' })}>Show them</Link>
            </Button>
          }
        >
          <p>
            {pluralize(data.messagesOnTheOtherSide, 'message')} {test ? 'really left in these days, and' : 'of these days went to the test connection, which delivers nothing, and'} {data.messagesOnTheOtherSide === 1 ? 'is' : 'are'} not counted here.
          </p>
        </Note>
      ) : null}
      {empty ? (
        <EmptyState title="No message in these days" />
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
          <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <Outcomes data={data} />
            <div className="min-w-0 space-y-5">
              <Days data={data} />
              <Rows title="By language" explains="The edition each message was written in." rows={data.languages} name={(row) => languageName(row.value) ?? row.value} />
              <Links links={data.links} />
              <Rows title="By recipient domain" explains="Where a provider treats your mail differently from the others, it shows here. Clicks cannot be told apart by domain." rows={data.recipientDomains} name={(row) => row.value || 'All the others'} />
              <Rows title="By label" rows={data.labels} name={(row) => row.value || 'All the others'} />
              <Rows title="By template" rows={data.templates} name={(row) => (row.value === 'inline' ? INLINE : (row.name ?? `Deleted since (${row.value})`))} />
            </div>
          </div>
        </>
      )}
      {id === 'inline' || kind === 'label' ? null : <Detail kind={kind} id={id} range={data.range} test={test} />}
    </div>
  );
}

export function Outcomes({ data }: { data: Pick<Report, 'figures'> }) {
  const skipped = Object.entries(data.figures).filter(([name, value]) => name.startsWith('skipped') && name !== 'skipped' && value);
  return (
    <Card data-testid="report-outcomes">
      <CardHeader>
        <CardTitle>What became of them</CardTitle>
        <CardDescription>A message counts once for each thing that happened to it, on the day it happened.</CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="divide-y text-sm">
          {OUTCOMES.filter((name) => data.figures[name] !== 0 || ['recipients', 'accepted', 'delivered'].includes(name)).map((name) => (
            <div key={name} className="flex justify-between gap-3 py-1.5">
              <dt>
                {FIGURE_WORDS[name]}
                {name === 'skipped' && skipped.length > 0 ? (
                  <span className="block text-[13px] text-muted-foreground">
                    {skipped.map(([reason, value]) => `${count(value)} ${reason.slice(7).replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`).trim()}`).join(', ')}
                  </span>
                ) : null}
              </dt>
              <dd className="numeric font-medium">{data.figures[name] === null ? 'Not counted' : count(data.figures[name])}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}

const HEAD = 'text-right';
export function Titled({ title, explains, children }: { title: string; explains?: string | undefined; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {explains ? <CardDescription>{explains}</CardDescription> : null}
      </CardHeader>
      {children}
    </Card>
  );
}
export function Days({ data }: { data: Pick<Report, 'days'> }) {
  const columns = ['recipients', 'accepted', 'delivered', 'bouncedHard', 'complained', 'clicks'];
  return (
    <Titled title="By day">
      <div className="max-h-96 overflow-y-auto">
        <Table region="By day">
          <caption className="sr-only">By day</caption>
          <TableHeader>
            <TableRow>
              <TableHead>Day</TableHead>
              {columns.map((name) => (
                <TableHead key={name} className={HEAD}>
                  {FIGURE_WORDS[name]}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {[...data.days].reverse().map(({ day, figures }) => (
              <TableRow key={day}>
                <TableCell className="whitespace-nowrap">{dayText(day)}</TableCell>
                {columns.map((name) => (
                  <TableCell key={name} className="numeric text-right">
                    {count(figures[name])}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </Titled>
  );
}
export function Rows({ title, explains, rows, name }: { title: string; explains?: string; rows: ReportRow[] | null; name: (row: ReportRow) => string }) {
  if (rows === null || rows.length === 0) return null;
  return (
    <Titled title={title} explains={explains}>
      <div className="max-h-96 overflow-y-auto">
        <Table region={title}>
          <caption className="sr-only">{title}</caption>
          <TableHeader>
            <TableRow>
              <TableHead>
                <span className="sr-only">{title}</span>
              </TableHead>
              {COLUMNS.map(({ label }) => (
                <TableHead key={label} className={HEAD}>
                  {label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.value}>
                <TableCell className="min-w-32 max-w-64 break-words">{name(row)}</TableCell>
                {COLUMNS.map(({ label, cell }) => (
                  <TableCell key={label} className="numeric whitespace-nowrap text-right">
                    {cell(row)}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </Titled>
  );
}
export function Links({ links }: { links: Report['links'] }) {
  if (links === null || links.length === 0) return null;
  return (
    <Titled title="By link" explains="Clicks, not people. Those of machines, such as scanners, are apart and in no rate.">
      <Table region="By link">
        <caption className="sr-only">By link</caption>
        <TableHeader>
          <TableRow>
            <TableHead>Address</TableHead>
            <TableHead className={HEAD}>Clicks</TableHead>
            <TableHead className={HEAD}>By machines</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {links.map((link) => (
            <TableRow key={link.url}>
              {/* Written by an author, or by whoever filled a value: text, never a link. */}
              <TableCell className="min-w-52 max-w-md break-all font-mono text-[12.5px]">{link.url}</TableCell>
              <TableCell className="numeric whitespace-nowrap text-right">{link.tracked ? count(link.clicks) : 'Not counted'}</TableCell>
              <TableCell className="numeric text-right">{count(link.machineClicks)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Titled>
  );
}

// --- With the event store (EM-105) ------------------------------------------------------

/** What only the event store can say. Without one, a line says what would enable it. */
export function Detail({ kind, id, range, test }: { kind: ReportKind; id: string; range: Report['range']; test: boolean }) {
  const { database } = usePeople();
  // The last days of a long range: the store answers 31 at most by hour.
  const from = new Date(Date.parse(`${range.to}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
  const days = { from: from > range.from ? from : range.from, to: range.to };
  const hours = useQuery({ queryKey: peopleKey(database.id, 'hours', kind, id, days, test), queryFn: () => messagesApi.hours(database.id, kind, id, days, test), retry: false });
  const clicks = useQuery({ queryKey: peopleKey(database.id, 'time-to-click', kind, id, range, test), queryFn: () => messagesApi.timeToClick(database.id, kind, id, { from: range.from, to: range.to }, test), retry: false, enabled: hours.isSuccess });
  if (hours.isLoading) return <Skeleton className="h-24" />;
  if (!hours.data) {
    const off = hours.error instanceof ApiError && hours.error.code === 'analytics_not_enabled';
    return off ? (
      <p className="max-w-[84ch] text-[13px] text-muted-foreground" data-testid="no-event-store">
        {errorText(hours.error)}
      </p>
    ) : (
      <Failed error={hours.error} retry={hours.refetch} />
    );
  }
  const { history } = hours.data;
  const time = (seconds: number | null) => (seconds === null ? '—' : seconds < 90 ? `${Math.round(seconds)} s` : seconds < 5400 ? `${Math.round(seconds / 60)} min` : seconds < 172_800 ? `${(seconds / 3600).toLocaleString(undefined, { maximumFractionDigits: 1 })} h` : `${Math.round(seconds / 86_400)} days`);
  return (
    <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2" data-testid="report-detail">
      <Titled title="By hour" explains={`${rangeText(days)}, as events came. ${history.since ? `There is hourly detail since ${formatDateTime(history.since)}.` : 'Nothing was copied to the event store yet.'}`}>
        {hours.data.hours.length === 0 ? (
          <CardContent>
            <p className="text-sm text-muted-foreground">Nothing in these days.</p>
          </CardContent>
        ) : (
          <div className="max-h-80 overflow-y-auto">
            <Table region="By hour">
              <caption className="sr-only">By hour</caption>
              <TableHeader>
                <TableRow>
                  <TableHead>Hour</TableHead>
                  {['accepted', 'delivered', 'bouncedHard', 'complained', 'clicks'].map((name) => (
                    <TableHead key={name} className={HEAD}>
                      {FIGURE_WORDS[name]}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {[...hours.data.hours].reverse().map((hour) => (
                  <TableRow key={hour.hour}>
                    <TableCell className="numeric whitespace-nowrap">{formatDateTime(hour.hour)}</TableCell>
                    {(['accepted', 'delivered', 'bouncedHard', 'complained', 'clicks'] as const).map((name) => (
                      <TableCell key={name} className="numeric text-right">
                        {hour[name].toLocaleString()}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Titled>
      <Titled title="How long people take to click" explains={clicks.data?.note}>
        <CardContent>
          {clicks.isLoading ? (
            <Skeleton className="h-16" />
          ) : !clicks.data ? (
            <Failed error={clicks.error} retry={clicks.refetch} />
          ) : clicks.data.messagesClicked === 0 ? (
            <p className="text-sm text-muted-foreground">No click that is tied to a message.</p>
          ) : (
            <div className="space-y-3 text-sm">
              <Strip>
                <Figure label="Half within" value={time(clicks.data.medianSeconds)} />
                <Figure label="Nine of ten within" value={time(clicks.data.ninetiethSeconds)} />
              </Strip>
              <ul className="space-y-1">
                {clicks.data.within.map((one) => (
                  <li key={one.name} className="numeric flex justify-between gap-3">
                    <span>Within {time(one.seconds)}</span>
                    <span>
                      {one.messages.toLocaleString()} ({percentText(one.messages / clicks.data.messagesClicked)})
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </CardContent>
      </Titled>
    </div>
  );
}
