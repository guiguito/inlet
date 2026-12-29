import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ExternalLinkIcon } from 'lucide-react';
import type { HeldReason, LedgerEffect, ReputationLevel } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { deliveryApi, type Deliverability, type GuardMeasure, type Incident, type Reputation } from '@/lib/email-delivery';
import { messagesApi } from '@/lib/email-messages';
import { isIssue } from '@/lib/email-sendings';
import { formatDateTime, formatRelative, pluralize } from '@/lib/format';
import { TrendChart, type ChartAnswer } from '@/components/trend-chart';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { dayText, DeliveryLink, percentText, State, useDomains } from './delivery-parts';
import { errorText, Failed, peopleKey, usePeople, usePlace } from './parts';
import { HELD_WORDS, SendingLink } from './sending-parts';
import { SetupSteps } from './setup-steps';

/** EM-270 to EM-272: whether receivers welcome this mail, what lowered that, and what to do. */
export function HealthPanel() {
  const { database } = usePeople();
  const health = useQuery({ queryKey: peopleKey(database.id, 'deliverability'), queryFn: () => deliveryApi.deliverability(database.id), refetchInterval: 60_000 });
  if (!health.data && health.error) return <Failed error={health.error} retry={health.refetch} />;
  if (!health.data) return <Skeleton className="h-64" />;
  const { overall, domains, days, minimumMessages, guard, ledger, incidents, notSeen } = health.data;
  const open = incidents.filter(({ closedAt }) => closedAt === null);
  const past = incidents.filter(({ closedAt }) => closedAt !== null);
  return (
    <div className="space-y-5">
      <SetupSteps />
      {open.length > 0 ? (
        <Card className="border-warning/60" data-testid="incidents-open">
          <CardHeader>
            <CardTitle>{open.length === 1 ? 'One thing needs attention' : `${open.length} things need attention`}</CardTitle>
          </CardHeader>
          <IncidentList incidents={open} />
        </Card>
      ) : null}
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Card data-testid="score">
          <CardHeader>
            <CardTitle>Reputation</CardTitle>
            <CardDescription>
              How your mail of the last {days} days looks to those who receive it, counted from 100. Mailbox providers judge by rules of their own: this is what they are known to look at. Openings are no part of it.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Score reputation={overall} minimum={minimumMessages} />
          </CardContent>
        </Card>
        <div className="space-y-5">
          <Card>
            <CardHeader>
              <CardTitle>Receipts and alerts, over {guard.windowDays} days</CardTitle>
              <CardDescription>
                Inlet tells your team when too many transactional messages are refused or reported. It never stops them. The limits are under <DeliveryLink panel="limits">Sending limits</DeliveryLink>.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2.5 text-sm">
              {guard.bounces.of === 0 ? (
                <p className="text-muted-foreground">None was sent through a provider in this time.</p>
              ) : (
                <>
                  <GuardLine measure={guard.bounces} what="refused for good" />
                  <GuardLine measure={guard.complaints} what="reported as spam" />
                </>
              )}
            </CardContent>
          </Card>
          {notSeen.map((one) => (
            <Card key={one.provider}>
              <CardHeader>
                <CardTitle>What {one.provider} does not say</CardTitle>
                <CardDescription>{one.message}</CardDescription>
              </CardHeader>
              <CardContent>
                <Button variant="outline" size="sm" asChild>
                  <a href={one.url} target="_blank" rel="noreferrer">
                    Open Google Postmaster Tools
                    <ExternalLinkIcon />
                  </a>
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
      </div>
      {domains.length > 0 ? <ByDomain domains={domains} minimum={minimumMessages} /> : null}
      <Ledger ledger={ledger} days={days} />
      <DomainTrend />
      {/* Before anything was sent, that nothing went wrong says nothing. */}
      {ledger.length > 0 || past.length > 0 ? <PastIncidents incidents={past} days={days} /> : null}
    </div>
  );
}

// --- The score --------------------------------------------------------------------

export const LEVELS: Record<ReputationLevel, { tone: 'good' | 'warn' | 'bad'; words: string }> = {
  healthy: { tone: 'good', words: 'Healthy' },
  watch: { tone: 'warn', words: 'To watch' },
  at_risk: { tone: 'bad', words: 'At risk' },
  critical: { tone: 'bad', words: 'Critical' },
};

/** The subtraction itself: from 100, each cause with what it took, down to the score. */
function Score({ reputation, minimum }: { reputation: Reputation; minimum: number }) {
  const { score, level, messages, causes } = reputation;
  return (
    <div className="space-y-4">
      {score === null || level === null ? (
        <div className="space-y-1">
          <p className="text-lg font-semibold tracking-tight">Not enough mail to judge</p>
          <p className="max-w-[72ch] text-sm text-muted-foreground">
            {messages === 0 ? 'No message left through a provider in this time, the last hour aside.' : `${pluralize(messages, 'message')} so far.`} From {minimum.toLocaleString()} messages there is a score. Fewer would make one complaint look like a disaster.
          </p>
        </div>
      ) : (
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <p className="numeric text-4xl font-semibold tracking-tight">
            {score}
            <span className="text-base font-normal text-muted-foreground"> of 100</span>
          </p>
          <State tone={LEVELS[level].tone} className="text-sm font-medium">
            {LEVELS[level].words}
          </State>
          <p className="numeric text-[13px] text-muted-foreground">{pluralize(messages, 'message')}</p>
        </div>
      )}
      <Causes reputation={reputation} />
    </div>
  );
}

function Causes({ reputation: { score, causes } }: { reputation: Reputation }) {
  if (causes.length === 0) return score === null ? null : <p className="text-sm text-muted-foreground">Nothing lowered it.</p>;
  return (
    <div className="space-y-2">
      <ul className="divide-y rounded-md border text-sm">
        {causes.map((cause) => (
          <li key={cause.signal} className="grid grid-cols-[2rem_minmax(0,1fr)] gap-x-3 px-3 py-3">
            <span className="numeric text-right font-semibold">{cause.penalty > 0 ? `−${cause.penalty}` : '0'}</span>
            <div className="min-w-0 space-y-1">
              <p className="break-words">{cause.message}</p>
              <p className="max-w-[80ch] text-[13px] text-muted-foreground">{cause.todo}</p>
            </div>
          </li>
        ))}
      </ul>
      {score === null ? <p className="text-[13px] text-muted-foreground">There is no score yet for these to lower. Correct them before there is.</p> : null}
    </div>
  );
}

function GuardLine({ measure, what }: { measure: GuardMeasure; what: string }) {
  const { crossed, count, of, minimum, limitPercent } = measure;
  return (
    <State tone={crossed ? 'bad' : 'good'}>
      <span className="numeric">
        {count.toLocaleString()} of {of.toLocaleString()} {what}, {percentText(of === 0 ? null : count / of)}.{' '}
        <span className="text-muted-foreground">
          {crossed ? 'Above' : 'The limit is'} {crossed ? 'the limit of ' : ''}
          {limitPercent.toLocaleString()}%, from {minimum} messages.
        </span>
      </span>
    </State>
  );
}

function ByDomain({ domains, minimum }: { domains: Deliverability['domains']; minimum: number }) {
  const [shown, setShown] = useState<string | null>(null);
  // One that sent nothing has nothing to tell: with twenty of them, the one in trouble would be lost.
  const sent = domains.filter(({ messages }) => messages > 0);
  const silent = domains.filter(({ messages }) => messages === 0);
  return (
    <Card data-testid="by-domain">
      <CardHeader>
        <CardTitle>By sending domain</CardTitle>
        <CardDescription>Each domain has its own reputation, and one does not repair another.</CardDescription>
      </CardHeader>
      <ul className="divide-y border-t text-sm">
        {sent.map((one) => {
          const open = shown === one.domain;
          return (
            <li key={one.domain}>
              <button type="button" aria-expanded={open} className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-6 gap-y-0.5 px-5 py-3 text-left hover:bg-muted/60 focus-visible:-outline-offset-2 sm:grid-cols-[minmax(0,1fr)_9rem_12rem]" onClick={() => setShown(open ? null : one.domain)}>
                <span className="break-all font-medium">{one.domain}</span>
                <span className="numeric text-right sm:text-left">{one.score === null ? pluralize(one.messages, 'message') : `${one.score} of 100`}</span>
                <span className="col-span-2 sm:col-span-1">{one.level === null ? <span className="text-muted-foreground">Not enough mail to judge</span> : <State tone={LEVELS[one.level].tone}>{LEVELS[one.level].words}</State>}</span>
              </button>
              {open ? (
                <div className="space-y-2 px-5 py-4">
                  {one.level === null ? <p className="text-[13px] text-muted-foreground">{pluralize(one.messages, 'message')} of the {minimum.toLocaleString()} it takes.</p> : null}
                  <Causes reputation={one} />
                </div>
              ) : null}
            </li>
          );
        })}
        {silent.length > 0 ? (
          <li className="px-5 py-3">
            <details>
              <summary className="text-muted-foreground">
                {sent.length > 0 ? pluralize(silent.length, 'other domain') : pluralize(silent.length, 'domain')} sent nothing in this time
              </summary>
              <ul className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2 xl:grid-cols-3">
                {silent.map(({ domain }) => (
                  <li key={domain} className="min-w-0 break-all">
                    {domain}
                  </li>
                ))}
              </ul>
            </details>
          </li>
        ) : null}
      </ul>
    </Card>
  );
}

// --- The ledger ---------------------------------------------------------------------

const EFFECTS: Record<LedgerEffect, { tone: 'good' | 'warn' | 'bad'; words: string }> = { none: { tone: 'good', words: 'None' }, watch: { tone: 'warn', words: 'To watch' }, harmful: { tone: 'bad', words: 'Harmful' } };
const SENDINGS: Record<string, string> = { transactional: 'Transactional messages', confirmation: 'Confirmations', welcome: 'Welcome messages of a list', already_subscribed: 'Answers to those already subscribed', issue: 'A newsletter issue', campaign: 'A campaign', flow: 'A flow' };

/** EM-271. */
function Ledger({ ledger, days }: { ledger: Deliverability['ledger']; days: number }) {
  return (
    <Card data-testid="ledger">
      <CardHeader>
        <CardTitle>What each sending did to it</CardTitle>
        <CardDescription>Everything sent in the last {days} days, the newest first. Everything transactional is one line.</CardDescription>
      </CardHeader>
      {ledger.length === 0 ? (
        <CardContent>
          <p className="text-sm text-muted-foreground">Nothing was sent through a provider yet. What goes through the test connection does not count.</p>
        </CardContent>
      ) : (
        <Table region="What each sending did to the reputation">
          <caption className="sr-only">Sendings, with their rates and their effect on the reputation</caption>
          <TableHeader>
            <TableRow>
              <TableHead>Sending</TableHead>
              <TableHead>Effect</TableHead>
              <TableHead className="text-right">Accepted</TableHead>
              <TableHead className="text-right">Delivered</TableHead>
              <TableHead className="text-right">Refused for good</TableHead>
              <TableHead className="text-right">Reported as spam</TableHead>
              <TableHead className="text-right">Unsubscribed</TableHead>
              <TableHead>Last day</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {ledger.map((line) => (
              <TableRow key={`${line.sendingKind} ${line.sendingId}`}>
                <TableCell className="min-w-48 break-words font-medium">{line.sendingId && line.sendingName ? <SendingLink id={line.sendingId} className="underline-offset-4 hover:underline">{line.sendingName}</SendingLink> : (SENDINGS[line.sendingKind] ?? 'Other messages')}</TableCell>
                <TableCell className="whitespace-nowrap">
                  <State tone={EFFECTS[line.effect].tone}>{EFFECTS[line.effect].words}</State>
                </TableCell>
                <TableCell className="numeric text-right">{line.accepted.toLocaleString()}</TableCell>
                <TableCell className="numeric text-right">{percentText(line.rates.delivery)}</TableCell>
                <TableCell className="numeric text-right">{percentText(line.rates.hardBounce)}</TableCell>
                <TableCell className="numeric text-right">{percentText(line.rates.complaint)}</TableCell>
                <TableCell className="numeric text-right">{percentText(line.rates.unsubscribe)}</TableCell>
                <TableCell className="numeric whitespace-nowrap text-muted-foreground">{dayText(line.lastDay)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  );
}

// --- Recipient domains over time (EM-105) ------------------------------------------------

const MEASURES = [['accepted', 'Taken by the provider'], ['delivered', 'Delivered'], ['bouncedHard', 'Refused for good'], ['complained', 'Reported as spam']] as const;
const DOMAINS_SHOWN = 5;
const WEEK_MS = 7 * 86_400_000;
const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Which mailbox provider changed its mind, and when. Numbers of what was reported in each week: a share would divide the complaints of one week by the messages of another. */
function DomainTrend() {
  const { database } = usePeople();
  const [measure, setMeasure] = useState<(typeof MEASURES)[number][0]>('delivered');
  const id = useId();
  const trend = useQuery({ queryKey: peopleKey(database.id, 'domain-trend'), queryFn: () => messagesApi.domainTrend(database.id) });
  const data = trend.data;
  const off = trend.error instanceof ApiError && trend.error.code === 'analytics_not_enabled';
  const answer = (): ChartAnswer => {
    const { range, domains, history } = data!;
    const first = Date.parse(`${range.from}T00:00:00Z`);
    // Weeks begin on Monday.
    const weeks: string[] = [];
    for (let at = first - ((new Date(first).getUTCDay() + 6) % 7) * 86_400_000; at <= Date.parse(`${range.to}T00:00:00Z`); at += WEEK_MS) weeks.push(isoDay(at));
    const since = history.since?.slice(0, 10) ?? range.from;
    return {
      range, interval: 'week', timezone: range.timezone, keptFrom: null,
      series: domains.slice(0, DOMAINS_SHOWN).map(({ domain, points }) => ({
        label: domain, event: domain, metric: 'events', covered: null, notice: null,
        points: weeks.map((day) => {
          const end = isoDay(Date.parse(`${day}T00:00:00Z`) + WEEK_MS - 86_400_000);
          return { start: day, label: dayText(day), value: end < since ? null : (points.find((one) => one.day === day)?.[measure] ?? 0), incomplete: day < range.from || end >= range.to || (day < since && end >= since) };
        }),
      })),
    };
  };
  return (
    <Card data-testid="domain-trend">
      <CardHeader className="flex-row flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <CardTitle>By recipient domain, week by week</CardTitle>
          <CardDescription>
            The five domains with the most mail in the last 90 days, in weeks that begin on Monday. When one of them begins to refuse your mail, it shows here.
          </CardDescription>
        </div>
        {data && data.domains.length > 0 ? (
          <div className="grid gap-1.5">
            <Label htmlFor={id}>Messages</Label>
            <select id={id} className="select-native w-52" value={measure} onChange={(event) => setMeasure(event.target.value as typeof measure)}>
              {MEASURES.map(([name, words]) => (
                <option key={name} value={name}>
                  {words}
                </option>
              ))}
            </select>
          </div>
        ) : null}
      </CardHeader>
      <CardContent>
        {off ? (
          <p className="max-w-[84ch] text-[13px] text-muted-foreground">{errorText(trend.error)}</p>
        ) : !data ? (
          trend.error ? <Failed error={trend.error} retry={trend.refetch} /> : <Skeleton className="h-40" />
        ) : data.domains.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing was reported by a provider in these days. What goes through the test connection does not count.</p>
        ) : (
          <>
            <TrendChart answer={answer()} />
            {data.history.behindSince ? <p className="mt-2 text-[13px] text-muted-foreground">What happened since {formatDateTime(data.history.behindSince)} is still to be counted here.</p> : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

// --- Incidents ---------------------------------------------------------------------------

/** `meanwhile`: what it does while it lasts, which is not said of one that is over. */
type Told = { title: string; words: string; meanwhile?: string; way?: ReactNode };
const n = (value: unknown) => Number(value ?? 0).toLocaleString();
const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** What an incident says while it lasts. Piece by piece the same facts as the Slack message (EM-122), with the way to it. */
function told({ kind, subject, figures }: Incident, { canEdit, isAdmin, domainId, toSettings, toHeld, toSuppressions }: { toHeld: ReactNode; canEdit: boolean; isAdmin: boolean; domainId: (connectionId: string, name: string) => string | undefined; toSettings: (panel: string) => ReactNode; toSuppressions: (reason: string) => ReactNode }): Told {
  const id = subject.split(' ')[0]!;
  // Nobody is sent to a page that is closed to them (7.2).
  const connection = canEdit ? (
    <DeliveryLink panel="connections" open={id}>
      Open the connection
    </DeliveryLink>
  ) : undefined;
  const domain = domainId(id, text(figures.domain));
  const domains = (
    <DeliveryLink panel="domains" {...(domain ? { open: domain } : {})}>
      {domain ? 'Open the domain' : 'Open the domains'}
    </DeliveryLink>
  );
  const sending = <SendingLink id={id}>Open the {isIssue(id) ? 'issue' : 'campaign'}</SendingLink>;
  switch (kind) {
    case 'connection':
      return { title: `${text(figures.connection)} does not send`, words: text(figures.message), meanwhile: figures.until ? `It goes on by itself on ${formatDateTime(text(figures.until))}, and its messages wait until then.` : 'What was accepted waits, and new requests are refused until it sends again.', way: connection };
    case 'events_missing':
      return { title: `No news through ${text(figures.connection)}`, words: `${n(figures.messages)} messages left and nothing came back about them.`, meanwhile: 'Until it does, bounces and complaints are not seen.', way: connection };
    case 'domain':
      switch (figures.about) {
        case 'verification':
          return { title: `${text(figures.domain)} is no longer verified`, words: text(figures.message), way: domains };
        case 'authentication':
          return { title: `A receiver refused mail from ${text(figures.domain)} for its authentication`, words: `${text(figures.message)} Nothing was stopped, and nobody was suppressed.`, way: domains };
        case 'authentication_pause':
          return { title: `Marketing and service messages from ${text(figures.domain)} wait`, words: `Receivers refuse its mail for its authentication. ${text(figures.message)}`, meanwhile: 'Transactional messages go on.', way: domains };
        case 'link_domain':
          return {
            title: `${text(figures.domain)} no longer answers as Inlet`,
            words: text(figures.message),
            meanwhile: `${figures.meanwhile ? `The links of new messages lead to ${text(figures.meanwhile)} meanwhile. ` : ''}Links already sent work again only with it.`,
            way: domains,
          };
        default:
          return { title: `Nothing leaves from ${text(figures.domain)}`, words: text(figures.message), way: domains };
      }
    case 'guard':
      return {
        title: figures.measure === 'complaints' ? 'Too many receipts are reported as spam' : 'Too many receipts are refused for good',
        words: `${n(figures.count)} of ${n(figures.messages)} transactional messages over seven days, above the limit of ${String(figures.limitPercent)}%. Nothing was stopped.`,
        way: toSuppressions(figures.measure === 'complaints' ? 'complaint' : 'hard_bounce'),
      };
    case 'key_ceiling':
      return { title: 'An API key is near its limit of the day', words: `It wrote to ${n(figures.reached)} of the ${n(figures.ceiling)} different people it may.`, meanwhile: 'Past that its messages are refused until midnight UTC.', way: toSettings('keys') };
    case 'automatic_held':
      return { title: 'Automatic messages wait for somebody', words: 'API keys caused more of them than they may, or key sending was turned off before they left.', way: toHeld };
    case 'webhook':
      return { title: `The webhook ${text(figures.webhook)} is disabled`, words: 'It failed for three days.', meanwhile: 'Its events wait, for 30 days at most, until an Admin resumes it.', way: isAdmin ? toSettings('webhooks') : undefined };
    case 'receiving_domain':
      return { title: `Mail for ${text(figures.domain)} ${figures.about === 'provider' ? 'may not arrive' : 'no longer arrives'}`, words: text(figures.message), way: <DeliveryLink panel="domains" open={id}>Open the receiving domain</DeliveryLink> };
    case 'receiving':
      return { title: figures.about === 'lost' ? `Some mail received through ${text(figures.connection)} could not be taken in` : `Mail received through ${text(figures.connection)} is ${figures.about === 'hanging' ? 'late' : 'not read'}`, words: text(figures.message), way: connection };
    case 'sending_paused':
      return {
        title: `${text(figures.sending)} was paused by the guard`,
        words: `${n(figures.count)} of ${n(figures.of)} messages ${figures.measure === 'complaints' ? 'were reported as spam' : 'bounced for good'}, above the limit of ${String(figures.limitPercent)}%.`,
        meanwhile: 'Nothing more of it leaves until somebody resumes it.',
        way: sending,
      };
    case 'sending_held':
      return { title: `${text(figures.sending)} waits for somebody`, words: figures.code === 'restored_from_backup' ? 'A backup brought it back, and it may have left since. Say whether it had.' : figures.code === 'audience_grew' ? `${n(figures.recipients)} people would receive it, and ${n(figures.confirmed)} were confirmed.` : text(figures.message) || (HELD_WORDS[text(figures.code) as HeldReason] ? `${HELD_WORDS[text(figures.code) as HeldReason]}.` : 'It sends nothing more by itself.'), way: sending };
    default:
      return { title: 'Something to look at', words: '' };
  }
}

function IncidentList({ incidents }: { incidents: Incident[] }) {
  const { canEdit, isAdmin } = usePeople();
  const { to } = usePlace();
  const known = useDomains();
  const domainId = (connectionId: string, name: string) => known.data?.find((one) => one.connectionId === connectionId && one.name === name)?.id;
  const toSuppressions = (reason: string) => (
    <Link className="font-medium underline underline-offset-4" to={to({ tab: 'people', panel: 'suppressions', reason })}>
      See who, under Suppressions
    </Link>
  );
  const toSettings = (panel: string) => (
    <Link className="font-medium underline underline-offset-4" to={to({ tab: 'settings', panel })}>
      Open {panel === 'keys' ? 'Keys and agents' : 'Webhooks'}
    </Link>
  );
  const toHeld = (
    <Link className="font-medium underline underline-offset-4" to={to({ tab: 'settings', panel: 'keys' })}>
      {canEdit ? 'Send them or drop them' : 'See what waits'}
    </Link>
  );
  return (
    <ul className="divide-y border-t text-sm">
      {incidents.map((incident) => {
        const { title, words, meanwhile, way } = told(incident, { canEdit, isAdmin, domainId, toSettings, toHeld, toSuppressions });
        const over = incident.closedAt !== null;
        return (
          <li key={incident.id} className="grid grid-cols-1 gap-x-6 gap-y-1 px-5 py-3.5 md:grid-cols-[minmax(0,1fr)_minmax(0,18rem)]">
            <div className="min-w-0 space-y-1">
              <p className="break-words font-medium">{title}</p>
              <p className="max-w-[84ch] break-words text-muted-foreground">
                {words} {over ? null : meanwhile}
              </p>
              {over || !way ? null : <p>{way}</p>}
            </div>
            <p className="numeric text-[13px] text-muted-foreground md:text-right">
              {over ? (
                <>
                  <Badge variant="muted">Over</Badge> {formatDateTime(incident.openedAt)}, lasted {lasted(incident)}
                </>
              ) : (
                `Since ${formatDateTime(incident.openedAt)}, ${formatRelative(incident.openedAt)}`
              )}
            </p>
          </li>
        );
      })}
    </ul>
  );
}
function lasted({ openedAt, closedAt }: Incident): string {
  const minutes = Math.round((new Date(closedAt!).getTime() - new Date(openedAt).getTime()) / 60_000);
  return minutes < 60 ? pluralize(Math.max(1, minutes), 'minute') : minutes < 2_880 ? pluralize(Math.round(minutes / 60), 'hour') : pluralize(Math.round(minutes / 1_440), 'day');
}

function PastIncidents({ incidents, days }: { incidents: Incident[]; days: number }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Past incidents</CardTitle>
        <CardDescription>What went wrong in the last {days} days and is over.</CardDescription>
      </CardHeader>
      {incidents.length > 0 ? (
        <IncidentList incidents={incidents} />
      ) : (
        <CardContent>
          <p className="text-sm text-muted-foreground">None.</p>
        </CardContent>
      )}
    </Card>
  );
}
