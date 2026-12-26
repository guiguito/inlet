import { useId, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { axisTicks, roundedTop, useWidth } from '@/lib/chart';
import { newslettersApi, type Newsletter, type NewsletterReport, type PageCounts } from '@/lib/email-newsletters';
import { languageName, pluralize } from '@/lib/format';
import { CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { dayText, percentText } from './delivery-parts';
import { Failed, Field, peopleKey, usePeople, usePlace, ViewHeader } from './parts';
import { Titled } from './report';
import { Figure, rangeText, Strip } from './report-parts';
import { SendingLink } from './sending-parts';

/** What a newsletter brought (EM-481): its readers, and the way from a view of a page to a subscription. Pages count events, and never people. */

const DAYS = [['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['365', 'A year']] as const;

export function FiguresPage({ newsletter }: { newsletter: Newsletter }) {
  const { database } = usePeople();
  const { params, go } = usePlace();
  const days = DAYS.some(([value]) => value === params.get('days')) ? params.get('days')! : '30';
  const report = useQuery({ queryKey: peopleKey(database.id, 'newsletter-report', newsletter.id, days), queryFn: () => newslettersApi.report(database.id, newsletter.id, days), placeholderData: (before) => before, refetchInterval: 60_000 });
  const { data } = report;
  return (
    <div className="space-y-5" data-testid="newsletter-figures" aria-busy={report.isPlaceholderData}>
      <ViewHeader back={newsletter.name} backTo={{ on: null, days: null }} title="What it brought" meta={data ? <span className="numeric">{rangeText(data.range)}, {data.range.timezone.replaceAll('_', ' ')}</span> : null} />
      <Field label="Days" className="w-44">
        {(id) => (
          <select id={id} className="select-native w-full" value={days} onChange={(event) => go({ days: event.target.value === '30' ? null : event.target.value }, { replace: true })}>
            {DAYS.map(([value, words]) => (
              <option key={value} value={value}>
                {words}
              </option>
            ))}
          </select>
        )}
      </Field>
      {report.isLoading ? <Skeleton className="h-96" /> : !data ? <Failed error={report.error} retry={report.refetch} /> : <Figures data={data} newsletter={newsletter} />}
    </div>
  );
}

/** A share of what came before. Over one, the two are of different days, and no share. */
const shareOf = (count: number, of: number, words: string) => (of > 0 && count <= of ? `${percentText(count / of)} of ${words}` : null);

function Figures({ data, newsletter }: { data: NewsletterReport; newsletter: Newsletter }) {
  const { readers, pages } = data;
  const { total } = pages;
  const nothing = Object.values(total).every((count) => count === 0);
  return (
    <>
      <Strip>
        <div data-testid="figure-now">
          <Figure label="Readers now" value={readers.now.toLocaleString()}>
            {readers.gained.toLocaleString()} gained, {readers.lost.toLocaleString()} lost in these days
          </Figure>
        </div>
        <Figure label="Views of its pages" value={total.views.toLocaleString()}>
          Views, and not people
        </Figure>
        <Figure label="Sign-ups" value={total.signUps.toLocaleString()}>
          {shareOf(total.signUps, total.views, 'views') ?? 'Forms sent with an address'}
        </Figure>
        <Figure label="Subscriptions" value={total.confirmed.toLocaleString()}>
          {shareOf(total.confirmed, total.signUps, newsletter.doubleOptIn ? 'sign-ups, once confirmed' : 'sign-ups') ?? (newsletter.doubleOptIn ? 'Counted once confirmed' : 'Counted at once')}
        </Figure>
      </Strip>
      <Titled title="Readers gained and lost" explains="New subscriptions above the line, and those who left or were taken off below it. Imports and additions by hand count too.">
        <CardContent>
          <ReadersChart data={data} />
        </CardContent>
      </Titled>
      {nothing ? (
        <p className="text-sm">Nobody has opened a page yet in these days. Share the address of the subscribe page, or put the form in a page of yours.</p>
      ) : (
        <>
          <Placements placements={pages.placements} />
          <Issues issues={data.issues} />
          <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
            <Sources referrers={pages.referrers} />
            <Shares shares={pages.shares} />
          </div>
        </>
      )}
      {nothing && data.issues.length > 0 ? <Issues issues={data.issues} /> : null}
      <Languages languages={readers.languages} now={readers.now} />
      <p className="max-w-[84ch] text-[13px] text-muted-foreground">
        Pages count events: two views may be one person’s, and programs that say what they are, are left out. Views and sign-ups are counted by the server. Presses and shares are counted by the page itself, so not where scripts are off.
      </p>
    </>
  );
}

// --- Gained and lost -------------------------------------------------------------------------------

const nextDay = (day: string, by = 1) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
type Period = { from: string; to: string; gained: number; lost: number };
/** Every day of the range, those on which nothing changed included; over 90 days, by seven, which a bar still shows. */
function periodsOf({ range, readers }: NewsletterReport, each: number): Period[] {
  const known = new Map(readers.days.map((one) => [one.day, one]));
  const periods: Period[] = [];
  // From the end, so that the last period is whole.
  for (let to = range.to; to >= range.from; to = nextDay(to, -each)) {
    const period: Period = { from: to, to, gained: 0, lost: 0 };
    for (let n = 0; n < each; n += 1) {
      const day = nextDay(to, -n);
      if (day < range.from) break;
      period.from = day;
      period.gained += known.get(day)?.gained ?? 0;
      period.lost += known.get(day)?.lost ?? 0;
    }
    periods.unshift(period);
  }
  return periods;
}

const SERIES = [{ name: 'gained', words: 'Gained', colour: 'var(--series-1)' }, { name: 'lost', words: 'Lost', colour: 'var(--series-2)' }] as const;
/** Two series on one scale, either side of zero: which side says which, before the colour does. Hidden from a screen reader, which has the table under it. */
function ReadersChart({ data }: { data: NewsletterReport }) {
  const id = useId();
  const [frame, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const each = data.days > 90 ? 7 : 1;
  const periods = periodsOf(data, each);
  const days = periodsOf(data, 1);
  const most = (name: 'gained' | 'lost') => Math.max(0, ...periods.map((period) => period[name]));
  const ticks = axisTicks(Math.max(1, most('gained'), most('lost')), 3);
  // One scale on both sides, and no more of either than it fills.
  const upTo = (count: number) => ticks.find((tick) => tick >= count) ?? ticks.at(-1)!;
  const [above, below] = [Math.max(ticks[1]!, upTo(most('gained'))), upTo(most('lost'))];
  const max = Math.max(above, below);
  const height = 240;
  const pad = { top: 10, right: 8, bottom: 26, left: 14 + 7 * max.toLocaleString().length };
  const tall = (value: number) => (value / (above + below)) * (height - pad.top - pad.bottom);
  const middle = pad.top + tall(above);
  const inner = width - pad.left - pad.right;
  const slot = inner / periods.length;
  const bar = Math.min(24, Math.max(1, slot - Math.max(1, Math.min(4, slot * 0.3))));
  const every = Math.max(1, Math.ceil(periods.length / Math.max(2, Math.floor(inner / 84))));
  const shown = hover === null ? null : periods[hover];
  const named = ({ from, to }: Period) => (from === to ? dayText(to) : `${dayText(from)} to ${dayText(to)}`);
  return (
    <figure className="space-y-3" aria-labelledby={id}>
      <figcaption id={id} className="sr-only">
        Readers gained and lost, by {each === 1 ? 'day' : 'seven days'}
      </figcaption>
      <ul className="flex flex-wrap gap-x-5 gap-y-1.5 text-[13px]" aria-label="What is drawn">
        {SERIES.map(({ name, words, colour }) => (
          <li key={name} className="flex items-center gap-2">
            <span aria-hidden="true" className="size-2.5 rounded-sm" style={{ backgroundColor: colour }} />
            {words}
          </li>
        ))}
        <li className="text-muted-foreground">{each > 1 ? 'Seven days a bar. The last ends today, still under way' : 'The last bar is today, still under way'}</li>
      </ul>
      <div
        ref={frame}
        className="relative"
        onPointerLeave={() => setHover(null)}
        onPointerMove={(event) => {
          const at = Math.floor((event.clientX - event.currentTarget.getBoundingClientRect().left - pad.left) / slot);
          setHover(at >= 0 && at < periods.length ? at : null);
        }}
      >
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="block max-w-full text-muted-foreground" aria-hidden="true" focusable="false">
          {[...ticks.slice(1).filter((tick) => tick <= below).map((tick) => -tick), ...ticks.filter((tick) => tick <= above)].map((tick) => (
            <g key={tick}>
              <line x1={pad.left} x2={width - pad.right} y1={middle - tall(tick)} y2={middle - tall(tick)} stroke={tick === 0 ? 'var(--muted-foreground)' : 'var(--border)'} />
              <text x={pad.left - 8} y={middle - tall(tick) + 4} textAnchor="end" fontSize={11} fill="currentColor" className="numeric">
                {Math.abs(tick).toLocaleString()}
              </text>
            </g>
          ))}
          {hover === null ? null : <rect x={pad.left + hover * slot} y={pad.top} width={slot} height={height - pad.top - pad.bottom} className="fill-foreground/5" />}
          {periods.map((period, index) => {
            const left = pad.left + index * slot + (slot - bar) / 2;
            const [up, down] = [period.gained > 0 ? Math.max(1, tall(period.gained) - 1) : 0, period.lost > 0 ? Math.max(1, tall(period.lost) - 1) : 0];
            return (
              <g key={period.to}>
                {up > 0 ? <path d={roundedTop(left, middle - 1 - up, bar, up)} fill={SERIES[0].colour} /> : null}
                {down > 0 ? <path d={roundedTop(left, 0, bar, down)} transform={`translate(0 ${middle + 1 + down}) scale(1 -1)`} fill={SERIES[1].colour} /> : null}
                {index % every === 0 ? (
                  <text x={Math.min(width - 22, Math.max(pad.left + 14, pad.left + index * slot + slot / 2))} y={height - 8} textAnchor="middle" fontSize={11} fill="currentColor" className="numeric">
                    {new Date(`${period.from}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
        {shown && hover !== null ? (
          <div aria-hidden="true" className="pointer-events-none absolute top-2 z-10 min-w-36 rounded-md border bg-popover px-3 py-2 text-xs shadow-md" style={hover > periods.length / 2 ? { right: width - (pad.left + hover * slot) + 8 } : { left: pad.left + (hover + 1) * slot + 8 }}>
            <p className="mb-1 text-muted-foreground">{named(shown)}{shown.to === data.range.to ? ', so far' : ''}</p>
            {SERIES.map(({ name, words, colour }) => (
              <p key={name} className="flex items-center gap-2 py-0.5">
                <span className="size-2 rounded-sm" style={{ backgroundColor: colour }} />
                {words}
                <span className="numeric ml-auto pl-3 font-semibold">{shown[name].toLocaleString()}</span>
              </p>
            ))}
          </div>
        ) : null}
      </div>
      <details className="text-[13px]">
        <summary className="text-muted-foreground">Every day in figures</summary>
        <div className="mt-2 max-h-72 overflow-auto rounded-md border" tabIndex={0} role="region" aria-label="Readers by day">
          <table className="w-full">
            <caption className="sr-only">Readers gained and lost, by day</caption>
            <thead className="sticky top-0 bg-rail text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">Day</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Gained</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Lost</th>
              </tr>
            </thead>
            <tbody>
              {days.toReversed().map(({ to, gained, lost }) => (
                <tr key={to} className="border-t">
                  <th scope="row" className="whitespace-nowrap px-3 py-1.5 text-left font-normal">{dayText(to)}{to === data.range.to ? ', so far' : ''}</th>
                  <td className="numeric px-3 py-1.5 text-right">{gained.toLocaleString()}</td>
                  <td className="numeric px-3 py-1.5 text-right">{lost.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

// --- Tables ---------------------------------------------------------------------------------------------

type Column<Row> = { label: string; cell: (row: Row) => ReactNode };
function Rows<Row>({ title, explains, testId, head, rows, name, keyOf, columns, links = false }: { title: string; explains: string; testId: string; head: string; rows: Row[]; name: (row: Row) => ReactNode; keyOf: (row: Row) => string; columns: Column<Row>[]; /** Its rows hold links, by which the keyboard reaches it. */ links?: boolean }) {
  return (
    <div data-testid={testId}>
      <Titled title={title} explains={explains}>
        <div className="max-h-96 overflow-y-auto">
          <Table {...(links ? {} : { region: title })}>
            <caption className="sr-only">{title}</caption>
            <TableHeader>
              <TableRow>
                <TableHead>{head}</TableHead>
                {columns.map(({ label }) => (
                  <TableHead key={label} className="text-right">
                    {label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={keyOf(row)}>
                  <TableCell className="min-w-44 max-w-sm break-words">{name(row)}</TableCell>
                  {columns.map(({ label, cell }) => (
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
    </div>
  );
}

const NOT_COUNTED = <span className="text-muted-foreground">Not counted</span>;
/** Of a thing that this place does not have. */
const NONE = <span className="text-muted-foreground"><span aria-hidden="true">—</span><span className="sr-only">Does not apply</span></span>;
const PLACES: Record<string, { words: string; of: 'page' | 'button' | 'own' | 'elsewhere' }> = {
  subscribe_page: { words: 'The subscribe page', of: 'page' },
  embed: { words: 'The form in a frame', of: 'page' },
  reader: { words: 'The issues on the web', of: 'page' },
  subscribe_button: { words: 'The button at the top of an issue', of: 'button' },
  middle_card: { words: 'The card in the middle of an issue', of: 'button' },
  end_card: { words: 'The card at the end of an issue', of: 'button' },
  own_button: { words: 'Your own button', of: 'own' },
  form: { words: 'A form on another site', of: 'elsewhere' },
};
function Placements({ placements }: { placements: NewsletterReport['pages']['placements'] }) {
  const of = (placement: string) => PLACES[placement]?.of;
  const order = Object.keys(PLACES);
  return (
    <Rows
      title="From a view to a subscription"
      explains="Where people signed up, and what led them to the form. Another site does not say how often its page is seen."
      testId="by-placement"
      head="Where"
      rows={placements.toSorted((a, b) => order.indexOf(a.placement) - order.indexOf(b.placement))}
      name={({ placement }) => PLACES[placement]?.words ?? 'Elsewhere'}
      keyOf={({ placement }) => placement}
      columns={[
        { label: 'Views', cell: ({ placement, views }) => (of(placement) === 'page' ? views.toLocaleString() : of(placement) === 'elsewhere' ? NOT_COUNTED : NONE) },
        { label: 'Presses', cell: ({ placement, presses, buttonPresses }) => (of(placement) === 'button' ? presses.toLocaleString() : of(placement) === 'own' ? buttonPresses.toLocaleString() : NONE) },
        { label: 'Sign-ups', cell: ({ placement, signUps }) => (of(placement) === 'own' || placement === 'reader' ? NONE : signUps.toLocaleString()) },
        { label: 'Subscriptions', cell: ({ placement, confirmed }) => (of(placement) === 'own' || placement === 'reader' ? NONE : confirmed.toLocaleString()) },
      ]}
    />
  );
}

const MOST = 100;
function Issues({ issues }: { issues: NewsletterReport['issues'] }) {
  if (issues.length === 0) return null;
  const web = (label: string, name: keyof PageCounts): Column<NewsletterReport['issues'][number]> => ({ label, cell: ({ pages }) => pages[name].toLocaleString() });
  const mail = (label: string, cell: (mail: NonNullable<NewsletterReport['issues'][number]['mail']>) => ReactNode): Column<NewsletterReport['issues'][number]> => ({ label, cell: (row) => (row.mail ? cell(row.mail) : <span className="text-muted-foreground">Not sent</span>) });
  return (
    <Rows
      title="By issue"
      explains={`Its page in these days, and its messages since it was sent, whatever the days.${issues.length >= MOST ? ` The ${MOST} newest issues, and older ones whose page was seen.` : ''}`}
      testId="by-issue"
      head="Issue"
      links
      rows={issues}
      name={({ id, name }) => (name === null ? <span className="text-muted-foreground">An issue since deleted</span> : <SendingLink id={id} className="line-clamp-2 break-words font-medium underline-offset-4 hover:underline">{name}</SendingLink>)}
      keyOf={({ id }) => id}
      columns={[
        web('Views on the web', 'views'), web('Shares', 'shares'), web('Sign-ups', 'signUps'), web('Subscriptions', 'confirmed'),
        mail('Delivered', ({ delivered }) => delivered.toLocaleString()), mail('Clicks', ({ clicks }) => clicks?.toLocaleString() ?? NOT_COUNTED), mail('Unsubscribed', ({ unsubscribed }) => unsubscribed.toLocaleString()),
      ]}
    />
  );
}

function Sources({ referrers }: { referrers: NewsletterReport['pages']['referrers'] }) {
  if (referrers.length === 0) return null;
  return (
    <Rows
      title="Where they came from"
      explains={`The site that led to a page, or the ref of its address. Many browsers do not say.${referrers.length >= 50 ? ' The 50 that brought most views.' : ''}`}
      testId="by-source"
      head="From"
      rows={referrers}
      name={({ referrer }) => <span className="break-all" dir="auto">{referrer}</span>}
      keyOf={({ referrer }) => referrer}
      columns={[{ label: 'Views', cell: ({ views }) => views.toLocaleString() }, { label: 'Sign-ups', cell: ({ signUps }) => signUps.toLocaleString() }]}
    />
  );
}

const CHANNELS = { copy: 'The link was copied', x: 'X', linkedin: 'LinkedIn', email: 'Email' } as const;
function Shares({ shares }: { shares: NewsletterReport['pages']['shares'] }) {
  if (shares.every((one) => one.shares === 0)) return null;
  return <Rows title="Shares" explains="Presses on the share bar of an issue. Whether something was posted, nobody can know." testId="by-share" head="How" rows={shares} name={({ channel }) => CHANNELS[channel]} keyOf={({ channel }) => channel} columns={[{ label: 'Presses', cell: ({ shares: count }) => count.toLocaleString() }]} />;
}

function Languages({ languages, now }: { languages: NewsletterReport['readers']['languages']; now: number }) {
  if (languages.length === 0) return null;
  return (
    <Titled title="Readers by language" explains="Now. Whoever has no language known reads the default edition.">
      <CardContent>
        <ul className="grid max-w-2xl grid-cols-[minmax(0,auto)_minmax(4rem,1fr)_auto] items-center gap-x-4 gap-y-2 text-sm">
          {languages.slice(0, 20).map(({ language, readers }) => (
            <li key={language ?? ''} className="contents">
              <span className="break-words">{language === null ? 'Not known' : (languageName(language) ?? language)}</span>
              <span aria-hidden="true" className="h-2 rounded-r-sm bg-primary" style={{ width: `${Math.max(1, (readers / Math.max(1, now)) * 100)}%` }} />
              <span className="numeric whitespace-nowrap text-right">
                {readers.toLocaleString()} <span className="text-muted-foreground">{percentText(readers / Math.max(1, now))}</span>
              </span>
            </li>
          ))}
        </ul>
        {languages.length > 20 ? <p className="mt-3 text-[13px] text-muted-foreground">and {pluralize(languages.length - 20, 'more language')}</p> : null}
      </CardContent>
    </Titled>
  );
}
