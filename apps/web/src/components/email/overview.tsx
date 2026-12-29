import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { messagesApi, type Overview, type OverviewSending } from '@/lib/email-messages';
import { formatDateTime, formatRelative, pluralize } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { DeliveryLink, Note, State, streamList } from './delivery-parts';
import { LEVELS } from './health';
import { Failed, peopleKey, usePeople, usePlace } from './parts';
import { RangeField, RateFigure, rangeText, Strip, todayIn, useRange } from './report-parts';
import { BothTimes, HELD_WORDS, people, SendingLink, SendingState } from './sending-parts';
import { SetupSteps } from './setup-steps';
import { daysOf, StreamChart } from './stream-chart';

/** The Overview (EM-104): what left, what became of it, who came and went, and what needs a person. */

const RATES = ['delivery', 'bounce', 'complaint', 'clicksPerDelivered', 'unsubscribe'] as const;

export function OverviewPanel() {
  const { database, canEdit } = usePeople();
  const { to } = usePlace();
  const range = useRange();
  const overview = useQuery({ queryKey: peopleKey(database.id, 'overview', range), queryFn: () => messagesApi.overview(database.id, range), placeholderData: (before) => before, refetchInterval: 60_000 });
  if (overview.isLoading) return <Skeleton className="h-96" />;
  if (!overview.data) {
    return (
      <div className="space-y-5">
        <RangeField range={range} today={todayIn(database.timezone)} />
        <Failed error={overview.error} retry={overview.refetch} />
      </div>
    );
  }
  const { data } = overview;
  const { messages, contacts, onTestConnection } = data;
  const change = messages.accepted - messages.acceptedBefore;
  const testing = onTestConnection.length > 0;
  return (
    <div className="space-y-5" data-testid="email-overview" aria-busy={overview.isPlaceholderData}>
      <h2 className="sr-only">Overview</h2>
      <Attention attention={data.attention} />
      <Sendings sendings={data.sendings} timezone={data.range.timezone} />
      {onTestConnection.length === 3 && canEdit ? <SetupSteps /> : null}
      {testing ? (
        <Note
          tone="plain"
          action={
            <Button size="sm" variant="outline" asChild>
              <Link to={to({ panel: 'transactional', test: 'true' })}>See the test messages</Link>
            </Button>
          }
        >
          <p className="font-medium">{onTestConnection.length === 3 ? 'Every message goes to the test connection, which delivers nothing.' : `The ${streamList(onTestConnection)} ${onTestConnection.length === 1 ? 'stream goes' : 'streams go'} to the test connection, which delivers nothing.`}</p>
          <p>
            Those messages are in no figure of this page. {canEdit ? null : 'A Creator or Admin connects a mail provider.'}
            {canEdit && onTestConnection.length < 3 ? (
              <>
                Choose where they leave in <DeliveryLink panel="connections">Connections</DeliveryLink>.
              </>
            ) : null}
          </p>
        </Note>
      ) : null}

      <div className="flex flex-wrap items-end justify-between gap-3">
        <RangeField range={range} today={todayIn(data.range.timezone)} />
        <p className="numeric text-[13px] text-muted-foreground">
          {rangeText(data.range)}, days of {data.range.timezone.replaceAll('_', ' ')}. Compared with {rangeText(data.rangeBefore)}.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>
            {pluralize(messages.accepted, 'message')} taken by the provider
          </CardTitle>
          <CardDescription className="numeric">{messages.acceptedBefore === 0 && messages.accepted === 0 ? 'None before either.' : `${messages.acceptedBefore.toLocaleString()} in the days before${change === 0 ? ', as many' : `, so ${Math.abs(change).toLocaleString()} ${change > 0 ? 'more' : 'fewer'}`}.`}</CardDescription>
        </CardHeader>
        <CardContent>
          {messages.accepted === 0 ? <p className="text-sm text-muted-foreground">Nothing left through a mail provider in these days.</p> : <StreamChart days={daysOf(data)} />}
        </CardContent>
      </Card>

      <section aria-label="Rates">
        <Strip>
          {RATES.map((name) => (
            <RateFigure key={name} name={name} rate={data.rates[name]} before={data.ratesBefore[name]} />
          ))}
        </Strip>
      </section>

      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Card data-testid="overview-lists">
          <CardHeader>
            <CardTitle>{pluralize(contacts.total, 'contact')}</CardTitle>
            <CardDescription className="numeric">{contacts.added.toLocaleString()} added in these days and still here. “Lost” is who left and whom your team took off.</CardDescription>
          </CardHeader>
          {contacts.lists.length === 0 ? (
            <CardContent>
              <p className="text-sm text-muted-foreground">There is no list.</p>
            </CardContent>
          ) : (
            <Table>
              <caption className="sr-only">Subscriptions of each list</caption>
              <TableHeader>
                <TableRow>
                  <TableHead>List</TableHead>
                  <TableHead className="text-right">Subscribed now</TableHead>
                  <TableHead className="text-right">Gained</TableHead>
                  <TableHead className="text-right">Lost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {contacts.lists.map((list) => (
                  <TableRow key={list.id}>
                    <TableCell className="min-w-40 max-w-sm">
                      <Link className="line-clamp-2 break-words font-medium underline-offset-4 hover:underline" to={to({ tab: 'people', panel: 'lists', open: list.id })}>
                        {list.name}
                      </Link>
                    </TableCell>
                    <TableCell className="numeric text-right">{list.subscribed.toLocaleString()}</TableCell>
                    {(['gained', 'lost'] as const).map((what) => (
                      <TableCell key={what} className="numeric whitespace-nowrap text-right">
                        {list[what].toLocaleString()}
                        <span className="block text-xs text-muted-foreground">{list.before[what].toLocaleString()} before</span>
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Card>
        <ScoreCard reputation={data.reputation} />
      </div>
    </div>
  );
}

/** EM-104: what is under way, what waits for its time, and what ended last. Nothing when nothing was ever sent to many. */
function Sendings({ sendings: { inProgress, scheduled, last }, timezone }: { sendings: Overview['sendings']; timezone: string }) {
  const { to } = usePlace();
  if (inProgress.length + scheduled.length + last.length === 0) return null;
  const how = (one: OverviewSending): ReactNode => {
    const held = one.state === 'held' && one.heldReason ? `${HELD_WORDS[one.heldReason]}. ` : '';
    if (one.finishedAt) return `${formatDateTime(one.finishedAt)}. ${one.accepted > 0 ? `${one.accepted.toLocaleString()} taken by the provider, ${one.delivered.toLocaleString()} delivered` : 'None left through a mail provider'}.`;
    if (one.startedAt) return `${held}${one.accepted > 0 ? `${one.accepted.toLocaleString()} of ${people(one.audience ?? 0)} so far.` : `For ${people(one.audience ?? 0)}.`}`;
    return <>{held}{one.state === 'held' ? 'It was to leave on' : 'It leaves on'} <BothTimes at={one.scheduledAt!} timezone={one.scheduledTimezone ?? timezone} />, for {people(one.audience ?? 0)}.</>;
  };
  const group = (title: string, rows: OverviewSending[], none: string) => (
    <section aria-label={title} className="min-w-0 px-5 py-4">
      <h3 className="text-sm font-medium">{title}</h3>
      {rows.length === 0 ? <p className="mt-1.5 text-[13px] text-muted-foreground">{none}</p> : null}
      <ul className="mt-2 space-y-3">
        {rows.slice(0, SHOWN).map((one) => (
          <li key={one.id} className="space-y-0.5 text-sm">
            <SendingLink id={one.id} className="line-clamp-2 break-words font-medium underline-offset-4 hover:underline">
              {one.name}
            </SendingLink>
            <SendingState sending={one} />
            <p className="numeric text-[13px] text-muted-foreground">{how(one)}</p>
          </li>
        ))}
      </ul>
      {rows.length > SHOWN ? (
        <p className="mt-2 text-[13px]">
          <Link className="font-medium underline underline-offset-4" to={to({ panel: 'campaigns', open: 'calendar' })}>
            And {rows.length - SHOWN} more, in the calendar
          </Link>
        </p>
      ) : null}
    </section>
  );
  return (
    <Card data-testid="overview-sendings">
      <CardHeader className="pb-3">
        <CardTitle>Issues and campaigns</CardTitle>
      </CardHeader>
      <div className="grid grid-cols-1 divide-y border-t lg:grid-cols-3 lg:divide-x lg:divide-y-0">
        {group('Being sent', inProgress, 'None now.')}
        {group('Waiting for their time', scheduled, 'Nothing is scheduled.')}
        {group('The last ones', last, 'None is over yet.')}
      </div>
    </Card>
  );
}
const SHOWN = 5;

function ScoreCard({ reputation }: { reputation: Overview['reputation'] }) {
  const { score, level, messages, causes } = reputation;
  return (
    <Card data-testid="overview-score">
      <CardHeader>
        <CardTitle>Reputation</CardTitle>
        <CardDescription>Over the last 30 days, whatever the range above.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {score === null || level === null ? (
          <p>
            <span className="font-medium">Not enough mail to judge.</span> <span className="text-muted-foreground">{messages === 0 ? 'No message left through a provider yet, the last hour aside.' : `${pluralize(messages, 'message')} so far.`}</span>
          </p>
        ) : (
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <p className="text-3xl font-semibold tracking-tight">
              {score}
              <span className="text-base font-normal text-muted-foreground"> of 100</span>
            </p>
            <State tone={LEVELS[level].tone} className="font-medium">
              {LEVELS[level].words}
            </State>
          </div>
        )}
        {causes.length > 0 ? (
          <ul className="space-y-1 text-[13px]">
            {causes.slice(0, 3).map((cause) => (
              <li key={cause.signal} className="break-words">
                <span className="numeric font-semibold">{cause.penalty > 0 ? `−${cause.penalty}` : '0'}</span> {cause.message}
              </li>
            ))}
          </ul>
        ) : null}
        <p className="text-[13px]">
          <DeliveryLink panel="health">What to do about it</DeliveryLink>
        </p>
      </CardContent>
    </Card>
  );
}

const ABOUT: Record<string, string> = { hold: 'Held after a restore', connection: 'Connection', domain: 'Domain', link_domain: 'Link domain', events_missing: 'No news', guard: 'Limit passed', key_ceiling: 'API key', automatic_held: 'Waiting for you', webhook: 'Webhook', sending: 'Issue or campaign', receiving_domain: 'Receiving domain', receiving: 'Received mail' };
/** What needs a person, each with the way to where it is put right. */
function Attention({ attention }: { attention: Overview['attention'] }) {
  const { canEdit } = usePeople();
  const { to } = usePlace();
  if (attention.length === 0) return null;
  const at = (one: Overview['attention'][number]): { href: string; words: string } | null => {
    const place = (tab: string, panel: string, open: string | null = null) => to({ tab, panel, open, on: null });
    switch (one.about) {
      case 'connection':
      case 'receiving':
      case 'events_missing':
        return { href: place('delivery', 'connections', one.subjectId), words: 'Open the connection' };
      case 'domain':
        return { href: place('delivery', 'domains', one.subjectId.startsWith('edm_') ? one.subjectId : null), words: 'Open its records' };
      case 'receiving_domain':
        return { href: place('delivery', 'domains', one.subjectId), words: 'Open the receiving domain' };
      case 'link_domain':
        return { href: place('delivery', 'domains'), words: 'Open the link domain' };
      case 'guard':
        return { href: place('delivery', 'health'), words: 'See what lowered it' };
      case 'key_ceiling':
        return { href: place('settings', 'keys'), words: 'See the limits' };
      case 'automatic_held':
        return { href: place('settings', 'keys'), words: canEdit ? 'Send them or drop them' : 'See what waits' };
      case 'sending':
        return one.subjectId.startsWith('iss_') ? { href: place('messages', 'newsletters', one.subjectId), words: 'Open the issue' } : { href: place('messages', 'campaigns', one.subjectId), words: 'Open the campaign' };
      case 'webhook':
        return { href: place('settings', 'webhooks', one.subjectId), words: 'Open the webhook' };
      default:
        return null;
    }
  };
  return (
    <Card data-testid="attention">
      <CardHeader className="pb-3">
        <CardTitle>{attention.length === 1 ? 'One thing needs you' : `${attention.length} things need you`}</CardTitle>
      </CardHeader>
      <ul className="divide-y border-t">
        {attention.map((one, index) => {
          const link = at(one);
          return (
            <li key={index} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-3 text-sm">
              <div className="min-w-0 flex-1 basis-72 space-y-0.5">
                <State tone="warn" className="font-medium">
                  {ABOUT[one.about] ?? 'To look at'}
                  {one.name ? `: ${one.name}` : ''}
                </State>
                <p className="max-w-[84ch] break-words pl-[1.4rem] text-[13px]">
                  {one.message}
                  {one.since ? <span className="text-muted-foreground"> Since {formatRelative(one.since)}.</span> : null}
                </p>
              </div>
              {link ? (
                <Button size="sm" variant="outline" asChild>
                  <Link to={link.href}>{link.words}</Link>
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
