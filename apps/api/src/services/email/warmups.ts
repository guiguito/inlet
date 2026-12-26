import { and, asc, eq, lt, ne, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { warmupDaysLeft, warmupLeft, warmupVolumes } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailDatabases, emailDomains, emailWarmups, type EmailDatabaseRow, type EmailWarmupRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { addDays } from '../analytics-query.js';
import { recordEmailActivity } from './activity.js';
import { today } from './days.js';
import { nudgeDelivery } from './delivery.js';
import { findDomain } from './domains.js';
import { sumCounters, within } from './reports.js';
import { rollWarmup } from './warmup-gate.js';

/** Warm-up plans (EM-265 to EM-268): what people do to them, and when what waits will have left. How they hold the queue is in `warmup-gate.ts`. */

const notFound = () => apiError('not_found', 'That warm-up plan does not exist.');

/** EM-268: the transactional messages of a day from this domain, the mean of the seven before today. They take their part of each day to come. */
async function transactionalPerDay(db: Db, plan: EmailWarmupRow, domain: Of['domain']): Promise<number> {
  const [sums] = await sumCounters(db, sql`${within(plan.emailDatabaseId, 'sender_domain', { from: addDays(plan.dayDate, -7), to: addDays(plan.dayDate, -1) })} and not c.on_test_connection and c.value = ${domain.name} and c.stream = 'transactional'`);
  return Math.ceil(sums!.accepted / 7);
}

/**
 * EM-266: what waits for the plan, by sending, and the day the last message of each leaves if the plan advances every day. The
 * queue takes service before marketing, then the oldest, then the order drawn, and so does the count.
 */
async function waitingFor(db: Db, plan: EmailWarmupRow, domain: Of['domain'], others: number): Promise<{ sendingKind: string; sendingId: string | null; waiting: number; finishesOn: string | null }[]> {
  const found = await db.execute<{ kind: string; id: string | null; n: number; last: number; due: string }>(sql`
    select sending_kind as kind, sending_id as id, count(*)::float8 as n, max(place_in_line)::float8 as last, max(not_before)::text as due from (
      select m.sending_kind, m.sending_id, m.not_before, row_number() over (order by m.priority, m.not_before, m.place) as place_in_line from email_messages m
      where m.state = 'queued' and m.email_database_id = ${plan.emailDatabaseId} and m.priority in (2, 3) and m.sender_domain = ${domain.name}
        and exists (select 1 from email_stream_assignments a where a.email_database_id = m.email_database_id and a.stream = m.stream and a.connection_id = ${domain.connectionId})
    ) line group by 1, 2 order by max(place_in_line)`);
  return found.rows.map(({ kind, id, n, last, due }) => ({ sendingKind: kind, sendingId: id, waiting: n, finishesOn: dayOfLast(plan, domain, last, due, others) }));
}

/** The day that the message at this place in line leaves, if every day goes well. Null: receipts take the whole of each day. */
function dayOfLast(plan: EmailWarmupRow, domain: Of['domain'], place: number, due: string, others: number): string | null {
  const days = warmupDaysLeft({ volumes: plan.volumes, day: plan.day, daySent: plan.daySent, paused: plan.state === 'paused' }, place, others);
  if (days === null) return null;
  const leaves = addDays(plan.dayDate, days);
  // One that is scheduled does not leave before its time, whatever room there is.
  const scheduled = today(domain, Date.parse(due));
  return leaves > scheduled ? leaves : scheduled;
}

/**
 * EM-266: the same day for one issue or campaign, which its page asks for every few seconds: its last message, by the index of its waves, and how many stand before
 * it, by that of the queue, with nothing to sort.
 */
export async function finishesOn(db: Db, databaseId: string, connectionId: string, domainName: string, sendingId: string): Promise<string | null> {
  const [found] = await joined(db).where(and(eq(emailWarmups.emailDatabaseId, databaseId), eq(emailDomains.connectionId, connectionId), eq(emailDomains.name, domainName), ne(emailWarmups.state, 'ended')));
  if (!found) return null;
  const { plan, domain } = found;
  const { rows: [line] } = await db.execute<{ place: number; due: string | null }>(sql`
    with last as (select priority, not_before, place from email_messages where sending_id = ${sendingId} and state = 'queued' and sending_kind in ('issue', 'campaign') order by priority desc, not_before desc, place desc limit 1)
    select count(*)::float8 as place, (select not_before from last)::text as due from email_messages m, last
    where m.state = 'queued' and m.email_database_id = ${databaseId} and m.priority in (2, 3) and m.sender_domain = ${domainName} and (m.priority, m.not_before, m.place) <= (last.priority, last.not_before, last.place)
      and exists (select 1 from email_stream_assignments a where a.email_database_id = m.email_database_id and a.stream = m.stream and a.connection_id = ${connectionId})`);
  return line!.due === null ? null : dayOfLast(plan, domain, line!.place, line!.due, await transactionalPerDay(db, plan, domain));
}

type Of = { plan: EmailWarmupRow; domain: { name: string; connectionId: string; timezone: string } };

async function view(db: Db, { plan, domain }: Of) {
  const open = plan.state !== 'ended';
  const others = open ? await transactionalPerDay(db, plan, domain) : 0;
  const waiting = open && !plan.advisory ? await waitingFor(db, plan, domain, others) : [];
  const volume = plan.volumes[plan.day - 1]!;
  return {
    id: plan.id, domainId: plan.domainId, domain: domain.name, connectionId: domain.connectionId, state: plan.state, advisory: plan.advisory,
    firstVolume: plan.firstVolume, targetVolume: plan.targetVolume, volumes: plan.volumes, day: plan.day, days: plan.volumes.length,
    today: open ? { date: plan.dayDate, volume, sent: plan.daySent, left: warmupLeft(plan), over: plan.daySent > volume } : null,
    transactionalPerDay: others,
    waiting: waiting.reduce((sum, one) => sum + one.waiting, 0), finishesOn: waiting.some((one) => one.finishesOn === null) ? null : (waiting.map((one) => one.finishesOn!).sort().at(-1) ?? null), sendings: waiting,
    createdAt: plan.createdAt, endedAt: plan.endedAt,
  };
}
export type WarmupView = Awaited<ReturnType<typeof view>>;

const joined = (db: Db) => db.select({ plan: emailWarmups, domain: { name: emailDomains.name, connectionId: emailDomains.connectionId, timezone: emailDatabases.timezone } }).from(emailWarmups).innerJoin(emailDomains, eq(emailDomains.id, emailWarmups.domainId)).innerJoin(emailDatabases, eq(emailDatabases.id, emailWarmups.emailDatabaseId));

/** Those that are not over first, then the newest. */
export async function listWarmups(db: Db, databaseId: string): Promise<WarmupView[]> {
  const rows = await joined(db).where(eq(emailWarmups.emailDatabaseId, databaseId)).orderBy(sql`${emailWarmups.state} = 'ended'`, sql`${emailWarmups.createdAt} desc`).limit(200);
  return Promise.all(rows.map((row) => view(db, row)));
}

export async function readWarmup(db: Db, databaseId: string, id: string): Promise<WarmupView> {
  const [row] = await joined(db).where(and(eq(emailWarmups.id, id), eq(emailWarmups.emailDatabaseId, databaseId)));
  if (!row) throw notFound();
  return view(db, row);
}

export type WarmupInput = { domainId: string; firstVolume: number; targetVolume: number; days: number; advisory: boolean };

/** EM-265. Its first day is today, whatever the domain sent this morning. */
export async function startWarmup(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, input: WarmupInput): Promise<WarmupView> {
  const { domainId, firstVolume, targetVolume, days, advisory } = input;
  const id = newId('emailWarmup');
  await ctx.db.transaction(async (tx) => {
    const domain = await findDomain(tx, database.id, domainId, true);
    const [plan] = await tx
      .insert(emailWarmups)
      .values({ id, emailDatabaseId: database.id, domainId, firstVolume, targetVolume, volumes: warmupVolumes(firstVolume, targetVolume, days), dayDate: today(database, ctx.now()), advisory })
      .onConflictDoNothing({ target: emailWarmups.domainId, where: sql`${emailWarmups.state} <> 'ended'` })
      .returning({ id: emailWarmups.id });
    if (!plan) throw apiError('sending_state_conflict', `${domain.name} already has a warm-up plan. End it before you start another.`);
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'warmup_started', principal, subjectId: domainId, details: { domain: domain.name, firstVolume, targetVolume, days, advisory } });
  });
  return readWarmup(ctx.db, database.id, id);
}

export type WarmupPatch = { state?: 'running' | 'paused' | 'ended' | undefined; day?: number | undefined; advisory?: boolean | undefined };

/** EM-267 with the matrix of 7.2: a key may pause, resume and advance, and not end a plan or make it only warn, after which nothing holds its mail. */
export async function changeWarmup(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, patch: WarmupPatch): Promise<WarmupView> {
  await ctx.db.transaction(async (tx) => {
    const [held] = await tx.select().from(emailWarmups).where(and(eq(emailWarmups.id, id), eq(emailWarmups.emailDatabaseId, database.id))).for('no key update');
    if (!held) throw notFound();
    const plan = await rollWarmup(tx, held, database, ctx.now());
    if (plan.state === 'ended') {
      if (patch.state === 'ended' && patch.day === undefined && patch.advisory === undefined) return;
      throw apiError('sending_state_conflict', 'This warm-up plan is over. Start another.');
    }
    const set: Partial<EmailWarmupRow> = {};
    if (patch.state !== undefined && patch.state !== plan.state) set.state = patch.state;
    if (patch.advisory !== undefined && patch.advisory !== plan.advisory) set.advisory = patch.advisory;
    if (patch.day !== undefined && patch.day !== plan.day) {
      if (patch.day !== plan.day + 1) throw apiError('sending_state_conflict', `The plan is on day ${plan.day}. It advances one day at a time, to day ${plan.day + 1}.`, [{ path: 'day', code: 'invalid', message: 'Read the plan again.' }]);
      if (patch.day > plan.volumes.length) throw apiError('sending_state_conflict', 'This is its last day. End the plan, and nothing is held any more.', [{ path: 'day', code: 'invalid', message: 'There is no further day.' }]);
      set.day = patch.day;
    }
    if (principal.kind === 'credential' && (set.state === 'ended' || set.advisory === true)) throw apiError('insufficient_scope', 'Only a signed-in Creator or Admin can end a warm-up plan or make it only warn. An API key can pause and advance it.');
    if (Object.keys(set).length === 0) return;
    await tx.update(emailWarmups).set({ ...set, ...(set.state === 'ended' ? { endedAt: new Date(ctx.now()) } : {}), updatedAt: new Date(ctx.now()) }).where(eq(emailWarmups.id, id));
    const [domain] = await tx.select({ name: emailDomains.name }).from(emailDomains).where(eq(emailDomains.id, plan.domainId));
    const facts = ({ state, day, advisory }: Pick<EmailWarmupRow, 'state' | 'day' | 'advisory'>) => ({ state, day, volume: plan.volumes[day - 1], advisory });
    await recordEmailActivity(tx, { databaseId: database.id, kind: set.state === 'ended' ? 'warmup_ended' : 'warmup_changed', principal, subjectId: plan.domainId, details: { domain: domain?.name, before: facts(plan), after: facts({ ...plan, ...set }) } });
  });
  nudgeDelivery(ctx);
  return readWarmup(ctx.db, database.id, id);
}

/** Begins the day of the plans whose last one is over, for the pages and for what waits. A pass of the worker, every minute. */
export async function rollWarmups(ctx: AppContext, stopping: () => boolean = () => false): Promise<void> {
  const now = ctx.now();
  // The day is not the same everywhere, and no zone is more than fourteen hours ahead.
  const ahead = new Date(now + 14 * 3_600_000).toISOString().slice(0, 10);
  const plans = await ctx.db.select({ id: emailWarmups.id, database: emailDatabases }).from(emailWarmups).innerJoin(emailDatabases, eq(emailDatabases.id, emailWarmups.emailDatabaseId)).where(and(ne(emailWarmups.state, 'ended'), lt(emailWarmups.dayDate, ahead))).orderBy(asc(emailWarmups.id));
  let rolled = false;
  for (const { id, database } of plans) {
    if (stopping()) break;
    const begun = await ctx.db.transaction(async (tx) => {
      const [plan] = await tx.select().from(emailWarmups).where(eq(emailWarmups.id, id)).for('no key update', { skipLocked: true });
      return plan !== undefined && (await rollWarmup(tx, plan, database, now)) !== plan;
    });
    rolled ||= begun;
  }
  if (rolled) nudgeDelivery(ctx);
}
