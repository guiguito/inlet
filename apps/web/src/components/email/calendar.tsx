import { Link } from 'react-router';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { CalendarDaysIcon, ChevronLeftIcon, ChevronRightIcon } from 'lucide-react';
import { newslettersApi, type CalendarEntry } from '@/lib/email-newsletters';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Note } from './delivery-parts';
import { Failed, peopleKey, usePeople, usePlace, ViewHeader } from './parts';
import { todayIn } from './report-parts';
import { cityOf, people, readerZone, SendingLink, SendingState } from './sending-parts';

/** What left and what is to leave, across newsletters and campaigns, by day of the email database (EM-479): a table by week where there is room, else the days that hold something. */

export function CalendarLink() {
  const { to } = usePlace();
  return (
    <Button size="sm" variant="outline" asChild>
      <Link to={to({ open: 'calendar', on: null })}>
        <CalendarDaysIcon />
        Calendar
      </Link>
    </Button>
  );
}

const DAY = 86_400_000;
function grouped<T>(all: readonly T[], by: (one: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const one of all) groups.set(by(one), [...(groups.get(by(one)) ?? []), one]);
  return groups;
}
const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const dayAt = (day: string) => Date.parse(`${day}T00:00:00Z`);
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
const moved = (month: string, by: number) => {
  const [year, number] = month.split('-').map(Number) as [number, number];
  return dayOf(Date.UTC(year, number - 1 + by, 1)).slice(0, 7);
};
/** Whole weeks, from a Monday. */
function weeksOf(month: string): string[][] {
  const first = dayAt(`${month}-01`);
  const last = dayAt(`${moved(month, 1)}-01`) - DAY;
  const weeks: string[][] = [];
  for (let at = first - ((new Date(first).getUTCDay() + 6) % 7) * DAY; at <= last; at += 7 * DAY) weeks.push(Array.from({ length: 7 }, (_, n) => dayOf(at + n * DAY)));
  return weeks;
}
const inUtc = (day: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', ...options }).format(dayAt(day));
const named = (day: string) => `${Number(day.slice(8))} ${inUtc(day, { month: 'long' })}`;
const clock = (at: string, timeZone: string) => new Intl.DateTimeFormat(undefined, { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at));
const dayIn = (at: string, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));

export function CalendarPage({ back }: { back: string }) {
  const { database } = usePeople();
  const { params, go } = usePlace();
  const today = todayIn(database.timezone);
  const month = MONTH.test(params.get('month') ?? '') ? params.get('month')! : today.slice(0, 7);
  const weeks = weeksOf(month);
  const [from, to] = [weeks[0]![0]!, weeks.at(-1)![6]!];
  const calendar = useQuery({ queryKey: peopleKey(database.id, 'calendar', from, to), queryFn: () => newslettersApi.calendar(database.id, from, to), placeholderData: keepPreviousData, refetchInterval: 60_000 });
  const zone = database.timezone;
  const entries = calendar.data?.entries ?? [];
  const byDay = grouped(entries, ({ day }) => day);
  const inMonth = entries.filter(({ day }) => day.startsWith(month));
  const show = (next: string) => go({ month: next === today.slice(0, 7) ? null : next }, { replace: true });
  const title = inUtc(`${month}-01`, { month: 'long', year: 'numeric' });
  return (
    <div className="space-y-5" data-testid="calendar">
      <ViewHeader
        back={back}
        backTo={{ open: null, month: null }}
        title="Calendar"
        meta={
          <span>
            In the days of {cityOf(zone)}, the timezone of this email database.{zone === readerZone ? '' : ` Your own time, in ${cityOf(readerZone)}, is beside it where it differs.`}
          </span>
        }
        actions={
          <>
            <Button size="icon-sm" variant="outline" aria-label="Previous month" onClick={() => show(moved(month, -1))}>
              <ChevronLeftIcon />
            </Button>
            <Button size="sm" variant="outline" onClick={() => show(today.slice(0, 7))}>
              Today
            </Button>
            <Button size="icon-sm" variant="outline" aria-label="Next month" onClick={() => show(moved(month, 1))}>
              <ChevronRightIcon />
            </Button>
          </>
        }
      />
      <h3 className="text-[15px] font-semibold" aria-live="polite">
        {title}
      </h3>
      {calendar.error && !calendar.data ? (
        <Failed error={calendar.error} retry={calendar.refetch} />
      ) : !calendar.data ? (
        <Skeleton className="h-96" />
      ) : (
        <div className="space-y-4" aria-busy={calendar.isPlaceholderData}>
          {calendar.data.truncated ? (
            <Note>
              <p>More than 2,000 issues and campaigns are in these weeks. The latest of them are left out, so a day that looks empty may not be.</p>
            </Note>
          ) : null}
          <Card className="hidden overflow-hidden xl:block">
            <table className="w-full table-fixed border-collapse text-sm">
              <caption className="sr-only">What leaves in {title}, by week</caption>
              <thead>
                <tr className="bg-rail">
                  {weeks[0]!.map((day) => (
                    <th key={day} scope="col" className="border-b px-2.5 py-2 text-left text-xs font-medium text-muted-foreground">
                      <abbr className="no-underline" title={inUtc(day, { weekday: 'long' })}>
                        {inUtc(day, { weekday: 'short' })}
                      </abbr>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {weeks.map((week) => (
                  <tr key={week[0]} className="border-b last:border-0">
                    {week.map((day) => (
                      <td key={day} className={cn('h-28 border-r p-0 align-top last:border-r-0', !day.startsWith(month) && 'bg-muted/40')} {...(day === today ? { 'aria-current': 'date' as const } : {})}>
                        <div className="space-y-2 px-2.5 py-2">
                          <DayName day={day} today={day === today} />
                          <Entries entries={byDay.get(day) ?? []} zone={zone} />
                        </div>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          {inMonth.length === 0 ? <p className="text-sm text-muted-foreground">Nothing is scheduled in {title}, and nothing left. Drafts are not shown here.</p> : null}
          <ol className="space-y-3 xl:hidden">
            {[...byDay].filter(([day]) => day.startsWith(month)).map(([day, those]) => (
              <li key={day} className="space-y-2 rounded-lg border bg-card px-4 py-3">
                <h4 className="text-sm font-medium">
                  {inUtc(day, { weekday: 'long' })} {named(day)}
                  {day === today ? ', today' : ''}
                </h4>
                <Entries entries={those} zone={zone} wide />
              </li>
            ))}
          </ol>
          {inMonth.length > 0 ? (
            <p className="max-w-[84ch] text-[13px] text-muted-foreground">
              This compares lists and not people. Two lists may hold the same person, who then receives both: a frequency cap, in Sending limits, bounds that. Of the waves to come, only the next one has a time.
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}

function DayName({ day, today }: { day: string; today: boolean }) {
  return (
    <p className="numeric text-[13px]">
      <span aria-hidden="true" className={cn(today ? 'inline-grid h-6 min-w-6 place-items-center rounded-full bg-foreground px-1.5 font-semibold text-background' : 'text-muted-foreground')}>
        {Number(day.slice(8))}
      </span>
      <span className="sr-only">
        {named(day)}
        {today ? ', today' : ''}
      </span>
    </p>
  );
}

const MOST = 5;
function Entries({ entries, zone, wide = false }: { entries: CalendarEntry[]; zone: string; /** The whole width of the page is theirs. */ wide?: boolean }) {
  const rows = cn('space-y-2.5', wide && 'sm:grid sm:grid-cols-2 sm:gap-x-5 sm:gap-y-3 sm:space-y-0 lg:grid-cols-3');
  if (entries.length === 0) return null;
  // The same one twice on a day is no meeting.
  const once = [...new Map(entries.map((one) => [one.id, one])).values()];
  const nameOf = (id: string) => once.find((one) => one.id === id)?.name;
  const service = once.some(({ stream, sameList }) => stream === 'service' && sameList.length > 0);
  const lists = [...grouped(once.filter(({ stream, list }) => stream !== 'service' && list !== null), ({ listId, list }) => `${listId} ${list}`)].filter(([, those]) => those.length > 1);
  const isNamed = ({ stream, listId, list }: CalendarEntry) => stream !== 'service' && lists.some(([key]) => key === `${listId} ${list}`);
  // One notice for the whole day says of whom each of them is.
  const ofOne = lists.length === 1 && once.every(isNamed);
  const row = (entry: CalendarEntry) => {
    const [there, here] = [clock(entry.at, zone), clock(entry.at, readerZone)];
    const otherDay = dayIn(entry.at, zone) !== dayIn(entry.at, readerZone);
    const others = entry.sameList.map(nameOf).filter((name) => name !== undefined);
    return (
      <li key={`${entry.id} ${entry.at}`} className="space-y-0.5 border-l-2 border-primary/50 pl-2 text-[13px]">
        <SendingLink id={entry.id} className="line-clamp-2 break-words font-medium underline-offset-4 hover:underline">
          {entry.name}
        </SendingLink>
        <p className="numeric text-xs text-muted-foreground">
          {there}
          {there === here && !otherDay ? '' : `, ${here}${otherDay ? ` on ${named(dayIn(entry.at, readerZone))}` : ''} for you`}
        </p>
        <p className="text-xs text-muted-foreground">
          {entry.recipients === null ? '' : `${people(entry.recipients)}${entry.what === 'wave' ? ', in a later wave' : ''}`}
          {ofOne ? null : <span className="line-clamp-2 break-words">{entry.kind === 'issue' ? entry.newsletter : (entry.list ?? 'Everybody')}</span>}
        </p>
        <p className="text-xs [&_svg]:size-3.5">
          <SendingState sending={entry} />
        </p>
        {others.length > 0 && !isNamed(entry) ? <p className="line-clamp-2 break-words text-xs font-medium">{entry.stream === 'service' ? 'May reach the readers of ' : 'Same readers as '}{others.length > 3 ? `${others.slice(0, 2).join(', ')} and ${others.length - 2} more` : new Intl.ListFormat('en').format(others)}</p> : null}
      </li>
    );
  };
  return (
    <div className="space-y-2">
      {lists.map(([key, those]) => (
        <p key={key} className="rounded-md border border-warning/60 bg-warning/10 px-2 py-1 text-xs" title={those[0]!.list!}>
          <span className="line-clamp-3 break-words">{those.length} to the same list: {those[0]!.list}</span>
        </p>
      ))}
      {service ? <p className="rounded-md border border-warning/60 bg-warning/10 px-2 py-1 text-xs">A service campaign may reach everybody, whatever their lists</p> : null}
      <ul className={rows}>{entries.slice(0, MOST).map(row)}</ul>
      {entries.length > MOST ? (
        <details className="text-[13px]">
          <summary className="font-medium">{entries.length - MOST} more</summary>
          <ul className={cn('mt-2', rows)}>{entries.slice(MOST).map(row)}</ul>
        </details>
      ) : null}
    </div>
  );
}
