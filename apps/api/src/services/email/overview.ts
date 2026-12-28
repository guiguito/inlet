import { and, eq, ne, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { emailConnections, emailDomains, type EmailDatabaseRow } from '../../db/schema.js';
import { instantsOf, rangeBefore, readRange, type DayRange, type RangeInput } from './days.js';
import { listAssignments } from './connections.js';
import { isHeld } from './hold.js';
import { readLists } from './lists.js';
import { isSimulated } from './provider-clients.js';
import { sendingAttention } from '../email-slack-message.js';
import { ratesOf, sumCounters, trackedIn, trackedOf, within } from './reports.js';
import { readIncidents, readReputation } from './reputation.js';
import { readSendings } from './sending-reports.js';

/** The Overview (EM-104). The test connection is in none of it (EM-202). */

export type Attention = { about: 'hold' | 'connection' | 'domain' | 'link_domain' | 'events_missing' | 'guard' | 'key_ceiling' | 'automatic_held' | 'webhook' | 'sending' | 'receiving_domain' | 'receiving'; subjectId: string; name: string | null; message: string; since: Date | null };

/** What a person should look at: connections and domains as they stand, and the conditions that are open beside them. */
async function readAttention(ctx: AppContext, database: EmailDatabaseRow): Promise<Attention[]> {
  const [connections, domains, incidents] = await Promise.all([
    ctx.db.select().from(emailConnections).where(and(eq(emailConnections.emailDatabaseId, database.id), ne(emailConnections.state, 'ready'))),
    ctx.db.select().from(emailDomains).where(eq(emailDomains.emailDatabaseId, database.id)),
    readIncidents(ctx.db, database.id, null),
  ]);
  const opened = (kind: string, id: string) => incidents.find((one) => one.kind === kind && one.subject.split(' ')[0] === id)?.openedAt ?? null;
  const text = (value: unknown) => (typeof value === 'string' ? value : null);
  return [
    ...(isHeld(ctx, database) ? [{ about: 'hold' as const, subjectId: database.id, name: null, message: 'It was restored from a backup, and nothing is sent until an Admin releases it.', since: database.holdSince }] : []),
    ...connections.map((one): Attention => ({
      about: 'connection', subjectId: one.id, name: one.name, since: opened('connection', one.id),
      message: one.stateReasons[0]?.message ?? { paused: 'It is paused, and its messages wait.', failing: 'It does not work.', limited: 'It is limited.', ready: '' }[one.state],
    })),
    ...domains.flatMap((one): Attention[] => {
      const message = one.pausedAt ? `Nothing is sent from it. ${one.pauseReason ?? ''}`.trim() : one.bulkPausedAt ? `Marketing and service messages from it wait. ${one.bulkPauseReason ?? ''}`.trim() : one.state !== 'verified' ? (one.reason ?? 'It is not verified yet, so nothing can be sent from it.') : null;
      const since = one.pausedAt ?? one.bulkPausedAt ?? (one.verifiedAt ? incidents.find(({ kind, figures }) => kind === 'domain' && figures.domain === one.name)?.openedAt ?? null : null);
      return message === null ? [] : [{ about: 'domain', subjectId: one.id, name: one.name, message, since }];
    }),
    ...incidents.flatMap(({ kind, subject, figures, openedAt }): Attention[] => {
      const id = subject.split(' ')[0]!;
      const say = (about: Attention['about'], name: string | null, message: string): Attention[] => [{ about, subjectId: id, name, message, since: openedAt }];
      switch (kind) {
        case 'events_missing': return say(kind, text(figures.connection), `${Number(figures.messages).toLocaleString('en-US')} messages left and nothing came back about them. Check that its events reach Inlet.`);
        case 'guard': return say(kind, null, `Over seven days, ${Number(figures.count).toLocaleString('en-US')} of ${Number(figures.messages).toLocaleString('en-US')} transactional messages ${figures.measure === 'bounces' ? 'bounced for good' : 'were reported as spam'}, above the limit of ${String(figures.limitPercent)}%. Nothing was stopped.`);
        case 'key_ceiling': return say(kind, null, `An API key reached ${Number(figures.reached).toLocaleString('en-US')} of the ${Number(figures.ceiling).toLocaleString('en-US')} different people it may write to in a day.`);
        case 'automatic_held': return say(kind, null, 'Automatic messages that API keys caused wait for somebody to send them or drop them.');
        case 'receiving_domain': return say(kind, text(figures.domain), `${figures.about === 'provider' ? 'Its mail may not arrive.' : 'Its mail no longer arrives.'} ${text(figures.message) ?? ''}`.trim());
        case 'receiving': return say(kind, text(figures.connection), `${figures.about === 'lost' ? 'Some mail it received could not be taken in.' : `The mail it received is ${figures.about === 'hanging' ? 'late' : 'not read'}.`} ${text(figures.message) ?? ''}`.trim());
        case 'webhook': return say(kind, text(figures.webhook), 'It failed for three days and is sent nothing more. Correct it, then resume it.');
        case 'sending_paused': case 'sending_held': return say('sending', text(figures.sending), sendingAttention(kind, figures));
        // The others are told of the domains above. Here, one that works and whose mail a few receivers refused, and the host of the links (EM-246), which is no sending domain.
        case 'domain': return figures.about === 'authentication' || figures.about === 'link_domain' ? [{ about: figures.about === 'link_domain' ? 'link_domain' : 'domain', subjectId: id, name: text(figures.domain), message: text(figures.message) ?? '', since: openedAt }] : [];
        default: return [];
      }
    }),
  ];
}

type Daily = { list_id: string; before: boolean; subscribed: number; unsubscribed: number; removed: number };

export async function readOverview(ctx: AppContext, database: EmailDatabaseRow, input: RangeInput) {
  const { db } = ctx;
  const [first] = input.preset === 'all' ? (await db.execute<{ day: string | null }>(sql`select min(c.day)::text as day from email_counters c where c.email_database_id = ${database.id} and c.dimension = 'total' and not c.on_test_connection`)).rows : [];
  const range = readRange(input, database, ctx.now(), first?.day ?? null);
  const before = rangeBefore(range);
  const real = (of: DayRange) => sql`${within(database.id, 'total', of)} and not c.on_test_connection`;
  const instants = instantsOf(range, database.timezone);
  const [[now], [then], days, versions, people, lists, daily, reputation, attention, assignments, connections, sendings] = await Promise.all([
    sumCounters(db, real(range)),
    sumCounters(db, real(before)),
    sumCounters(db, real(range), { day: sql`c.day`, stream: sql`c.stream` }),
    trackedIn(db, database, 'all'),
    db.execute<{ total: number; added: number }>(sql`
      select (select count(*) from email_contacts where email_database_id = ${database.id})::float8 as total,
        (select count(*) from email_contacts where email_database_id = ${database.id} and created_at >= ${instants.from.toISOString()}::timestamptz and created_at < ${instants.to.toISOString()}::timestamptz)::float8 as added`),
    readLists(db, database.id),
    db.execute<Daily>(sql`
      select l.id as list_id, d.day < ${range.from} as before, sum(d.subscribed)::float8 as subscribed, sum(d.unsubscribed)::float8 as unsubscribed, sum(d.removed)::float8 as removed
      from email_lists l join email_list_daily d on d.list_id = l.id where l.email_database_id = ${database.id} and d.day between ${before.from} and ${range.to} group by 1, 2`),
    readReputation(db, database, ctx.now()),
    readAttention(ctx, database),
    listAssignments(db, database.id),
    db.select({ id: emailConnections.id, provider: emailConnections.provider }).from(emailConnections).where(eq(emailConnections.emailDatabaseId, database.id)),
    readSendings(db, database.id),
  ]);
  const moved = (list: string, earlier: boolean) => {
    const row = daily.rows.find((one) => one.list_id === list && one.before === earlier);
    return { gained: row?.subscribed ?? 0, lost: (row?.unsubscribed ?? 0) + (row?.removed ?? 0) };
  };
  const byDay = new Map<string, Record<string, { accepted: number; delivered: number }>>();
  for (const { day, stream, accepted, delivered } of days) byDay.set(day, { ...byDay.get(day), [stream]: { accepted, delivered } });
  const none = { accepted: 0, delivered: 0 };
  return {
    range: { ...range, timezone: database.timezone },
    rangeBefore: before,
    messages: {
      accepted: now!.accepted, acceptedBefore: then!.accepted,
      days: [...byDay].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, streams]) => ({ day, transactional: streams.transactional ?? none, service: streams.service ?? none, marketing: streams.marketing ?? none })),
    },
    rates: ratesOf(now!, trackedOf(now!, versions.values())), ratesBefore: ratesOf(then!, trackedOf(then!, versions.values())),
    contacts: {
      total: people.rows[0]!.total, added: people.rows[0]!.added,
      lists: lists.map(({ id, name, counts }) => ({ id, name, subscribed: counts.subscribed, ...moved(id, false), before: moved(id, true) })),
    },
    sendings,
    reputation: reputation.overall,
    attention,
    onTestConnection: assignments.filter(({ connectionId }) => connections.some((one) => one.id === connectionId && isSimulated(one))).map(({ stream }) => stream),
  };
}
