import { and, eq, inArray, sql } from 'drizzle-orm';
import { newId, sanitizeText } from '@inlet/shared';
import { RENDERER_VERSION } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailConnections, emailContacts, emailDatabases, emailSendBatches, emailSendings, emailStreamAssignments, type EmailBatchRequest, type EmailConnectionRow, type EmailDatabaseRow, type EmailMessageRow } from '../../db/schema.js';
import { SecretUnreadableError } from '../../lib/secrets.js';
import { capOf, overCap, quietEnds } from './cap.js';
import { countFailures, endPauses, FAILURES_TO_PAUSE, gateOf, pauseByProvider, pauseDomain, pausedDomains, provedByMessage, resumeDomain, connectionWorks, tryDomain, type Gate } from './connection-state.js';
import { lockEmailDatabase } from './databases.js';
import { today as localToday } from './days.js';
import { deliveryTimings } from './delivery-timings.js';
import { expireLeases, nextResolution, resolveDueBatches } from './doubtful.js';
import { releasedSql } from './hold.js';
import { cleanedOfSources, loadAttachments, messageContent, readSources, renderOutgoing, requestHash, sourcedOutgoing, type Outgoing } from './outgoing.js';
import { Bucket, BULK_MOST, Pacer, RESERVED } from './pacing.js';
import type { Capabilities, OutgoingMessage, Outcome, ProviderClient, SendResult } from './providers/contract.js';
import { bulkObstacles, callSignal, capabilitiesOf, clientOf, CREDENTIAL_UNREADABLE, errorName, isSimulated } from './provider-clients.js';
import { withoutLinkTokens } from './public-tokens.js';
import { emailPublicUrl } from './public-url.js';
import { heldSendings, maySend } from './sending-states.js';
import { addsOutcome, afterOutcome, anyDue, backToQueue, bound, cancelation, claimMessages, holdRecipients, LASTING, lockMessages, recordMessageEvents, stillClaimed, writeMessages, type ClaimFilter, type MessageChange, type MessageEvent, type MessageFacts } from './states.js';
import { renewConfirmations } from './subscriptions-confirmation.js';
import { refusalsFor } from './suppressions.js';
import { countTowardWarmup, uncountFromWarmup, warmupFull, warmupRoom } from './warmup-gate.js';

/**
 * The queue (EM-220 to EM-228). A message goes through three short transactions, and the provider is
 * called between the last two:
 *
 * 1. *Claim.* Rows due are taken with a lease. Nothing has left: if the process dies, they come back.
 * 2. *Attempt.* Rendered outside any transaction, each message is checked once more against what is true
 *    now (EM-228), put in a batch, and the attempt is recorded with a hash of the request. From this
 *    commit on, a message without an answer may have left.
 * 3. *Answer.* The outcomes are written with the counters (`settle`). Answers that come together are
 *    written together.
 *
 * Two lanes for each connection run side by side: transactional messages, and service and marketing ones,
 * so that a receipt never waits behind a campaign. They share the connection's pace (`pacing.ts`).
 * What became of an attempt without an answer is `doubtful.ts`.
 */

const CLAIM_MOST = 200;
/** EM-212: whatever a provider allows. */
const BATCH_BYTES_MOST = 5_000_000;
/** Files of messages held in memory for all lanes together: two hundred invoices of 5 MB are a gigabyte. More than one message may have (EM-076). */
const FILE_BYTES_MOST = 30_000_000;
/** Calls under way for a lane. A batch holds many messages, and all of them are in doubt when its call is. */
const CALLS = { single: 32, batched: 4 } as const;
/** Once calls fail, no more are begun than would reach the limit of EM-224, so that an outage leaves few messages in doubt. */
const callsAtOnce = (record: Capabilities, failures: number): number => {
  const most = record.batch.messages > 1 ? CALLS.batched : CALLS.single;
  return failures === 0 ? most : Math.min(most, Math.max(1, FAILURES_TO_PAUSE - failures));
};
/** How long what a lane read of its connection is used again. A pause takes effect within it (EM-229 asks for five seconds). */
const VIEW_MS = 500;
/**
 * A look for marketing and service messages that found them all held back, by a pause of their domain or their sending or a warm-up, comes again after this many
 * times what it took, so that it uses a twentieth of PostgreSQL at most however many wait; or at once, when what holds them changed.
 *
 * ponytail: the first message of another domain waits that long too, at most `HELD_MOST_MS`, while the others are held. An
 * index by domain would find it, for one more entry with each message. A wave that is released is looked for at once (`releasedMore`).
 */
const HELD_TIMES = 20;
const HELD_MOST_MS = 30_000;

export type LaneView = {
  database: EmailDatabaseRow;
  connection: EmailConnectionRow;
  record: Capabilities;
  gate: Gate;
  streams: Set<EmailMessageRow['stream']>;
  /** Domains whose sending is paused, and those whose pause is over once a message is accepted. */
  paused: string[];
  toProve: string[];
  /** Domains from which marketing and service messages wait (EM-264), and those a first accepted message proves (EM-244). */
  bulkPaused: string[];
  unproven: string[];
  /** Domains whose warm-up plan has nothing left for today (EM-266). */
  warming: string[];
  /** Issues and campaigns that are paused, held or being stopped (EM-229). */
  heldSendings: string[];
};

export async function readLane(db: Db, connectionId: string): Promise<LaneView | null> {
  const [found] = await db.select({ database: emailDatabases, connection: emailConnections }).from(emailConnections).innerJoin(emailDatabases, eq(emailDatabases.id, emailConnections.emailDatabaseId)).where(eq(emailConnections.id, connectionId));
  if (!found) return null;
  const streams = await db.select({ stream: emailStreamAssignments.stream }).from(emailStreamAssignments).where(eq(emailStreamAssignments.connectionId, connectionId));
  return { ...found, record: capabilitiesOf(found.connection), gate: gateOf(found.connection), streams: new Set(streams.map(({ stream }) => stream)), ...(await pausedDomains(db, connectionId)), warming: await warmupFull(db, connectionId, found.database.timezone), heldSendings: await heldSendings(db, found.database.id) };
}

type Lane = 'transactional' | 'bulk';
/** EM-227: critical, transactional; service, marketing. */
const PRIORITIES = { transactional: [[0, 'transactional'], [1, 'transactional']], bulk: [[2, 'service'], [3, 'marketing']] } as const;

const filtersOf = (view: LaneView, lane: Lane): ClaimFilter[] =>
  PRIORITIES[lane]
    // EM-215: where the provider tracks by domain, a marketing or service message waits until its own has been read.
    .map(([priority, stream]) => ({ databaseId: view.database.id, connectionId: view.connection.id, priority, assigned: view.streams.has(stream), pausedDomains: lane === 'bulk' ? [...view.paused, ...view.bulkPaused, ...view.warming] : view.paused, onlyDomains: lane === 'bulk' ? view.record.tracking.offFor : undefined, heldSendings: lane === 'bulk' ? view.heldSendings : [] }))
    // Only transactional rows are ever bound to a connection their stream does not use.
    .filter((filter) => lane === 'transactional' || filter.assigned);

/** What holds back messages of the bulk lane, or null when nothing does. */
function heldBy(view: LaneView): string | null {
  const filters = filtersOf(view, 'bulk');
  return filters.some(({ pausedDomains: held, onlyDomains, heldSendings: passedOver }) => held.length > 0 || passedOver.length > 0 || onlyDomains) ? JSON.stringify(filters) : null;
}

/** The start of the next day in UTC, when a daily quota renews. */
export const nextUtcDay = (now = new Date()): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
const today = (now = new Date()): string => now.toISOString().slice(0, 10);

/** Of the day's quota, what is left for this lane: bulk leaves a tenth to transactional messages (EM-227). */
export function quotaLeft(connection: Pick<EmailConnectionRow, 'usageDay' | 'usageCount'>, record: Capabilities, bulk: boolean): number {
  if (record.daily.messages === null) return Number.POSITIVE_INFINITY;
  const used = record.daily.window === 'rolling' || connection.usageDay === today() ? connection.usageCount : 0;
  return Math.max(0, Math.floor(record.daily.messages * (bulk ? 1 - RESERVED : 1)) - used);
}

/** How many messages to many it takes a day. */
export const bulkADay = (messages: number): number => Math.max(1, Math.floor(messages * (1 - RESERVED)));

/** When a quota that is used up may be used again. */
export const quotaRenewal = (connection: Pick<EmailConnectionRow, 'nextCheckAt'>, record: Capabilities): Date =>
  record.daily.window === 'utc_day' ? nextUtcDay() : new Date(Math.max(connection.nextCheckAt.getTime(), Date.now() + 60_000));

// --- One attempt --------------------------------------------------------------

export type Batch = { id: string; idempotencyKey: string | null; messages: OutgoingMessage[]; senderDomain: string; firstAttemptAt: Date; attempts: number; /** It completes an attempt whose answer never came (EM-224). */ repeat: boolean; /** Of its files, while they are in memory. */ fileBytes: number };
export const filesOf = (messages: readonly OutgoingMessage[]): number => messages.reduce((sum, { attachments }) => sum + attachments.reduce((bytes, { content }) => bytes + content.length, 0), 0);
type Answer = { batch: Batch; result: SendResult };
type Prepared = { row: EmailMessageRow; outgoing: Outgoing };

/** Asks the event loop for a turn, so that a campaign being rendered never holds an ingest request (hub 9.3). */
export const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Messages into calls, in order. One sending domain a batch, so that a refusal of the domain is of all of it (EM-211). */
function intoBatches(prepared: readonly Prepared[], record: Capabilities, single: boolean): Prepared[][] {
  const batches: Prepared[][] = [];
  const open = new Map<string, { messages: Prepared[]; bytes: number }>();
  const most = Math.min(record.batch.bytes, BATCH_BYTES_MOST);
  for (const one of prepared) {
    const { row, outgoing } = one;
    const alone = single || row.sendAlone || record.batch.messages <= 1 || (outgoing.message.attachments.length > 0 && !record.batch.attachments);
    if (alone) {
      batches.push([one]);
      continue;
    }
    let batch = open.get(row.senderDomain);
    if (!batch || batch.messages.length >= record.batch.messages || batch.bytes + outgoing.bytes > most) {
      batch = { messages: [], bytes: 0 };
      batches.push(batch.messages);
      open.set(row.senderDomain, batch);
    }
    batch.messages.push(one);
    batch.bytes += outgoing.bytes;
  }
  return batches;
}

/**
 * The lanes with a message due, of a database that still exists, since the message table keeps the rows of
 * a deleted one for minutes. One lookup for each stream a connection has, and one for the messages bound to
 * it: a connection without streams, as the test connection of a database that sends, must not read past the
 * whole queue of another to find that nothing is its own. `hold` is INLET_EMAIL_HOLD, under which a restored
 * database has no lane until it is released (`hold.ts`). Exported for the plan check of `email-schema.test.ts`.
 */
export const dueLanesSql = (hold = '') => {
  const due = (stream: string, priorities: readonly number[]) => sql`case when exists (select 1 from email_stream_assignments a where a.email_database_id = c.email_database_id and a.stream = ${sql.raw(`'${stream}'`)} and a.connection_id = c.id)
    then ${sql.join(priorities.map((priority) => sql`exists (select 1 from email_messages m where m.state = 'queued' and m.email_database_id = c.email_database_id and m.priority = ${sql.raw(String(priority))} and m.not_before <= now() and m.connection_id is null)`), sql` or `)} else false end`;
  return sql`
    select * from (
      select c.id, ${due('transactional', [0, 1])} or exists (select 1 from email_messages m where m.state = 'queued' and m.connection_id = c.id and m.connection_id is not null and m.not_before <= now()) as transactional,
        ${due('service', [2])} or ${due('marketing', [3])} as bulk
      from email_connections c join email_databases d on d.id = c.email_database_id
      where ${releasedSql(hold)} and (c.state in ('ready', 'limited') or (c.state = 'paused' and c.paused_by = 'provider' and c.paused_until <= now()))
    ) lanes where transactional or bulk`;
};

export class Delivery {
  private readonly lanes = new Map<string, Promise<void>>();
  private readonly paces = new Map<string, Pacer>();
  /** Of the clock that is never set: put back an hour, the other would stop for as long whatever a provider asked to slow down. */
  private readonly bulkPace = new Bucket(BULK_MOST, performance.now());
  /** Raised when something about a connection changed here, so that no lane goes on with what it read. */
  private readonly changed = new Map<string, number>();
  private readonly settling = new Map<string, { waiting: { answer: Answer; done: () => void }[]; running: Promise<void> | null }>();
  private readonly aside = new Set<Promise<unknown>>();
  /** Connections whose one message at a time a lane has (EM-224): the other lane waits for its answer. */
  private readonly probes = new Set<string>();
  /** Lanes with nothing left to claim that wait for an answer, to be woken by a message that comes meanwhile. */
  private readonly idle = new Map<string, () => void>();
  /** Bulk lanes whose last look found every message held back: by what, and until when that is believed. */
  private readonly held = new Map<string, { by: string; until: number }>();
  /** Waves released since the start: a look that began before the last one does not say what is held. */
  private releases = 0;
  private fileBytes = 0;
  private timer: NodeJS.Timeout | null = null;
  private looking: Promise<void> | null = null;
  private again = false;
  private stopping = false;
  private resolving = false;
  /** Messages taken and batches in doubt looked at since the start: how `drain` knows that what is due cannot leave. */
  private progress = 0;

  constructor(private readonly ctx: AppContext) {}

  start(): void {
    this.timer = setInterval(() => this.nudge(), deliveryTimings.pollMs);
    this.timer.unref();
    this.nudge();
  }

  /** Something was queued, or may leave now. Called after the commit. */
  nudge(): void {
    if (this.stopping) return;
    if (this.looking) {
      this.again = true;
      return;
    }
    this.looking = this.look()
      .catch((error: unknown) => this.ctx.log.error({ err: error }, 'the email queue could not be read'))
      .finally(() => {
        this.looking = null;
        if (this.again) {
          this.again = false;
          this.nudge();
        }
      });
  }

  /** A wave was released, or a sending goes on: what the last look found says nothing any more. */
  released(): void {
    this.releases += 1;
    this.held.clear();
    this.nudge();
  }

  /** An orderly stop (EM-224): calls under way are answered and written, and what was only claimed goes back. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await this.looking;
    await this.atRest();
  }

  /** Until no lane and no repeat is under way, those begun meanwhile included. */
  private async atRest(): Promise<void> {
    while (this.lanes.size + this.aside.size > 0) await Promise.all([...this.lanes.values(), ...this.aside]);
  }

  /** Until nothing more can leave. For tests and scripts, on a delivery that was not started. */
  async drain(): Promise<void> {
    for (;;) {
      const before = this.progress;
      await this.look();
      await this.atRest();
      if (this.progress === before) return;
    }
  }

  private async look(): Promise<void> {
    await expireLeases(this.ctx);
    await endPauses(this.ctx.db, (connection) => (quotaLeft(connection, capabilitiesOf(connection), false) > 0 ? null : quotaRenewal(connection, capabilitiesOf(connection))));
    this.resolve();
    for (const { connectionId, lane } of await this.dueLanes()) {
      const key = `${connectionId} ${lane}`;
      if (this.stopping) return;
      if (this.lanes.has(key)) {
        this.idle.get(key)?.();
        continue;
      }
      const run = this.runLane(connectionId, lane)
        .catch((error: unknown) => this.ctx.log.error({ err: error, connectionId }, 'an email lane stopped'))
        .finally(() => this.lanes.delete(key));
      this.lanes.set(key, run);
    }
  }

  /** EM-224. Beside the queue: what is in doubt is rendered again, with its files, and nothing new waits for it. */
  private resolve(): void {
    if (this.stopping || this.resolving) return;
    this.resolving = true;
    const run: Promise<void> = resolveDueBatches(this.ctx, (batch, view) => this.repeat(batch, view), () => this.stopping)
      .then((looked) => void (this.progress += looked))
      .catch((error: unknown) => this.ctx.log.error({ err: error }, 'the batches in doubt could not be read'))
      .finally(() => {
        this.resolving = false;
        this.aside.delete(run);
      });
    this.aside.add(run);
  }

  private async dueLanes(): Promise<{ connectionId: string; lane: Lane }[]> {
    const found = await this.ctx.db.execute<{ id: string; transactional: boolean; bulk: boolean }>(dueLanesSql(this.ctx.env.INLET_EMAIL_HOLD));
    return found.rows.flatMap(({ id, transactional, bulk }) => [...(transactional ? [{ connectionId: id, lane: 'transactional' as const }] : []), ...(bulk ? [{ connectionId: id, lane: 'bulk' as const }] : [])]);
  }

  paceOf(connectionId: string): Pacer {
    let pacer = this.paces.get(connectionId);
    if (!pacer) this.paces.set(connectionId, (pacer = new Pacer(() => performance.now(), this.bulkPace)));
    return pacer;
  }

  // --- A lane -----------------------------------------------------------------

  private async runLane(connectionId: string, lane: Lane): Promise<void> {
    const bulk = lane === 'bulk';
    const underWay = new Set<Promise<void>>();
    let view: LaneView | null = null;
    let readAt = 0;
    let seen = -1;
    let probe = false;
    const answerOrMessage = () => Promise.race([...underWay, new Promise<void>((resolve) => this.idle.set(`${connectionId} ${lane}`, resolve))]);
    try {
      while (!this.stopping) {
        if (!view || Date.now() - readAt > VIEW_MS || seen !== (this.changed.get(connectionId) ?? 0)) {
          seen = this.changed.get(connectionId) ?? 0;
          view = await readLane(this.ctx.db, connectionId);
          readAt = Date.now();
        }
        if (!view || view.gate === 'closed' || (bulk && bulkObstacles(view.record).length > 0)) return;
        const known = bulk && underWay.size === 0 ? this.held.get(connectionId) : undefined;
        if (known && performance.now() < known.until && known.by === heldBy(view)) return;
        const { record, connection } = view;
        const probing = view.gate === 'probe';
        if (probing && !probe) {
          if (this.probes.has(connectionId)) return;
          this.probes.add(connectionId);
          probe = true;
        }
        const most = probing ? 1 : callsAtOnce(record, connection.consecutiveFailures);
        const free = most - underWay.size;
        if (free <= 0 || (bulk && underWay.size > 0 && free < most / 4)) {
          await Promise.race(underWay);
          continue;
        }

        const left = quotaLeft(connection, record, bulk);
        if (left <= 0) {
          // What is under way counts already, and leaves some of it when the provider sends it back.
          if (underWay.size > 0) {
            await Promise.race(underWay);
            continue;
          }
          if (!bulk) {
            await this.ctx.db.transaction((tx) => pauseByProvider(tx, connection, { code: 'quota_used', message: `The ${record.daily.messages!.toLocaleString('en-US')} messages a day of this account are used up. Messages wait until it renews.` }, quotaRenewal(connection, record)));
            this.touch(connectionId);
          }
          return;
        }
        const pacer = this.paceOf(connectionId);
        pacer.use(record.rate);
        const room = pacer.room(bulk);
        const size = probing ? 1 : Math.max(1, record.batch.messages);
        const wanted = Math.min(CLAIM_MOST, room.messages, Math.min(room.calls, free) * size, left);
        if (wanted < 1) {
          if (underWay.size === 0 && !(await this.anythingDue(view, lane))) return;
          const wait = () => new Promise<void>((resolve) => setTimeout(resolve, Math.min(1_000, pacer.waitMs(bulk))));
          await (bulk ? wait() : pacer.whileUrgent(wait));
          continue;
        }

        const asked = performance.now();
        const { releases } = this;
        const claim = await this.claim(view, lane, wanted);
        if (claim.rows.length === 0) {
          if (underWay.size === 0) {
            const by = bulk ? heldBy(view) : null;
            if (by !== null && releases === this.releases) this.held.set(connectionId, { by, until: performance.now() + Math.min(HELD_MOST_MS, (performance.now() - asked) * HELD_TIMES) });
            return;
          }
          // Not the answer alone: a slow one would hold back a receipt that is asked for meanwhile.
          await answerOrMessage();
          continue;
        }
        const batches = await this.attempt(view, claim, probing, Math.min(room.calls, free));
        pacer.take(bulk, { messages: batches.reduce((sum, batch) => sum + batch.messages.length, 0), calls: batches.length });
        for (const batch of batches) {
          const call = this.call(view, batch).finally(() => underWay.delete(call));
          underWay.add(call);
        }
        // The files of messages being sent leave no room for these.
        if (batches.length === 0 && this.fileBytes > 0) await Promise.race([...underWay, new Promise<void>((resolve) => setTimeout(resolve, 50))]);
      }
    } finally {
      await Promise.all(underWay);
      this.idle.delete(`${connectionId} ${lane}`);
      if (probe) this.probes.delete(connectionId);
    }
  }

  private async anythingDue(view: LaneView, lane: Lane): Promise<boolean> {
    const filters = filtersOf(view, lane);
    if (filters.length === 0) return false;
    const found = await this.ctx.db.execute<{ due: boolean }>(sql`select ${sql.join(filters.map(anyDue), sql` or `)} as due`);
    return found.rows[0]!.due;
  }

  private touch(connectionId: string): void {
    this.changed.set(connectionId, (this.changed.get(connectionId) ?? 0) + 1);
  }

  private async claim(view: LaneView, lane: Lane, wanted: number): Promise<{ rows: EmailMessageRow[]; leaseUntil: Date }> {
    const leaseUntil = new Date(Date.now() + deliveryTimings.leaseMs);
    const rows = await this.ctx.db.transaction(async (tx) => {
      const taken: EmailMessageRow[] = [];
      // One priority after the other, so that a critical message is never behind an ordinary one.
      for (const filter of filtersOf(view, lane)) {
        if (taken.length < wanted) taken.push(...(await claimMessages(tx, filter, wanted - taken.length, leaseUntil)));
      }
      return taken;
    });
    this.progress += rows.length;
    return { rows, leaseUntil };
  }

  /**
   * Renders what was claimed, checks it, and records the attempt. Answers the calls to make: `calls` at
   * most, and what is beyond them, refused, or no longer ours is not among them.
   */
  private async attempt(view: LaneView, claim: { rows: EmailMessageRow[]; leaseUntil: Date }, single: boolean, calls: number): Promise<Batch[]> {
    const { ctx } = this;
    const { database, record } = view;
    const linkBase = emailPublicUrl(ctx, database, '');
    const giveBack = (ids: readonly string[], at?: Date) =>
      ctx.db.transaction(async (tx) => {
        const ours = (await lockMessages(tx, ids)).filter((message) => stillClaimed(message, claim.leaseUntil));
        await writeMessages(tx, ours.map((before) => ({ before, patch: backToQueue(before, at, at ? 'retry' : null) })));
      });
    const all = claim.rows.map((row) => row.id);
    let held = 0;
    try {
      const sourced = await readSources(ctx, claim.rows);
      const { files, missing, unread, crowded } = await loadAttachments(ctx, claim.rows.some((row) => row.stream === 'transactional') ? all : [], (bytes) => {
        if (this.fileBytes + bytes > FILE_BYTES_MOST) return false;
        this.fileBytes += bytes;
        held += bytes;
        return true;
      }, sourced.said);
      unread.push(...sourced.unread);
      // What they say, or object storage, did not answer for them: nothing was attempted, so they wait and lose nothing. The others go.
      if (unread.length > 0) await giveBack(unread, new Date(Date.now() + 60_000));
      if (crowded.length > 0) await giveBack(crowded);
      const waiting = new Set([...unread, ...crowded]);

      const granted = await grantedOf(ctx.db, database, claim.rows);
      const prepared: Prepared[] = [];
      const broken = new Map<string, string>();
      let since = performance.now();
      for (const row of claim.rows) {
        if (waiting.has(row.id)) continue;
        const own = sourced.said.get(row.id);
        const content = own ?? (own === null ? null : await messageContent(ctx.db, row));
        const file = missing.get(row.id);
        if (!content) broken.set(row.id, 'Its content is no longer kept.');
        else if (file !== undefined) broken.set(row.id, `The file ${file} is no longer in storage, and the message does not leave without it.`);
        else {
          const rendered = rendering(ctx, () => 'files' in content ? sourcedOutgoing(row, content, files.get(row.id) ?? []) : renderOutgoing(database, row, content, files.get(row.id) ?? [], linkBase, { granted: row.contactId !== null && granted.has(row.contactId), simulated: isSimulated(view.connection) }));
          if (!rendered.ok) broken.set(row.id, rendered.diagnostic);
          else if (rendered.outgoing.bytes > record.messageBytes) broken.set(row.id, `The message is about ${Math.ceil(rendered.outgoing.bytes / 1e6)} MB, and this provider takes ${Math.floor(record.messageBytes / 1e6)} MB.`);
          else prepared.push({ row, outgoing: rendered.outgoing });
        }
        if (performance.now() - since > 8) {
          await breathe();
          since = performance.now();
        }
      }
      if (this.stopping) {
        await giveBack(all);
        return [];
      }
      const batches = await ctx.db.transaction((tx) => this.recordAttempt(tx, view, claim, prepared, broken, linkBase, single, calls));
      // What one lane tries of a domain, the other must not (`tryDomain`).
      if (view.toProve.length > 0) this.touch(view.connection.id);
      // Each call lets go of its own when it is answered.
      held -= batches.reduce((sum, { fileBytes }) => sum + fileBytes, 0);
      return batches;
    } catch (error) {
      // The database was deleted meanwhile: its messages are no longer anybody's.
      if ((error as { code?: unknown }).code === 'email_database_not_found') return [];
      // Back now, and not when the lease ends: PostgreSQL may have refused one transaction, and a receipt cannot wait two minutes for it.
      await giveBack(all).catch(() => undefined);
      throw error;
    } finally {
      this.fileBytes -= held;
    }
  }

  private async recordAttempt(tx: Db, view: LaneView, claim: { rows: EmailMessageRow[]; leaseUntil: Date }, prepared: Prepared[], broken: Map<string, string>, linkBase: string, single: boolean, calls: number): Promise<Batch[]> {
    const { database, connection, record } = view;
    const bulk = claim.rows[0]!.stream !== 'transactional';
    const now = new Date();
    await lockEmailDatabase(tx, database.id);
    // EM-620: the people first, held until this is written, so that two sendings do not both pass.
    const over = bulk ? await overCap(tx, database, claim.rows) : new Set<string>();
    // Their rows first, which a pause writes: whichever comes second sees the other (EM-229).
    const sendings = await sendingsOf(tx, claim.rows);
    const [current] = await tx.select().from(emailConnections).where(eq(emailConnections.id, connection.id)).for('no key update');
    await renewConfirmations(tx, database, claim.rows, now);
    const held = (await lockMessages(tx, claim.rows.map((row) => row.id))).filter((message) => stillClaimed(message, claim.leaseUntil));
    if (!current || gateOf(current) === 'closed') {
      // One bound to a connection that was deleted has nowhere else to go (EM-204).
      await writeMessages(tx, held.map((before) => ({ before, patch: (!current && bound(before) && cancelation(before, 'connection_deleted')) || backToQueue(before) })));
      this.touch(connection.id);
      return [];
    }

    const changes: MessageChange[] = [];
    const events: MessageEvent[] = [];
    const facts = new Map(held.map((message) => [message.id, message]));
    // EM-228, after the claim and in the transaction that lets the message go.
    const refusals = await refusalsFor(tx, database, held);
    const refused = new Set<string>();
    held.forEach((before, index) => {
      const refusal = refusals[index];
      const problem = broken.get(before.id);
      if (refusal) changes.push({ before, patch: { state: 'skipped', stateReason: refusal.reason, leaseExpiresAt: null } });
      else if (problem !== undefined) {
        changes.push({ before, patch: { state: 'failed', stateReason: 'content_invalid', diagnostic: problem, leaseExpiresAt: null } });
        events.push({ emailDatabaseId: database.id, messageId: before.id, type: 'failed', occurredAt: now, diagnostic: problem });
      } else return;
      refused.add(before.id);
    });

    const giveBack = (id: string, at?: Date, why?: string) => {
      changes.push({ before: facts.get(id)!, patch: backToQueue(facts.get(id)!, at, why ?? null) });
      refused.add(id);
    };
    const mine = () => prepared.filter(({ row }) => facts.has(row.id) && !refused.has(row.id));
    // EM-228: paused or held since the claim, it stays in the queue; stopped or gone, it never leaves.
    for (const { row } of prepared.filter(({ row }) => facts.has(row.id) && !refused.has(row.id) && OF_SENDINGS.has(row.sendingKind))) {
      const sending = sendings.get(row.sendingId ?? '');
      if (sending && maySend(sending)) continue;
      if (sending?.state === 'paused' || sending?.state === 'held') giveBack(row.id);
      else {
        changes.push({ before: facts.get(row.id)!, patch: { state: 'canceled', stateReason: 'sending_stopped', leaseExpiresAt: null } });
        refused.add(row.id);
      }
      this.touch(connection.id);
    }
    // The contact moved while its message was rendered for the old address (EM-023).
    for (const { row } of mine()) if (facts.get(row.id)!.addressNormalized !== row.addressNormalized) giveBack(row.id);
    // EM-251: they withdrew their agreement meanwhile. It is written again, to be counted in total.
    const tracked = mine().filter(({ outgoing: { request } }) => request.clicks === 'individual' || request.opens === 'individual');
    const granted = await grantedOf(tx, database, tracked.map(({ row }) => row));
    for (const { row } of tracked) if (!granted.has(row.contactId!)) giveBack(row.id);
    if (bulk) {
      const asked = new Set<string>();
      for (const { row } of mine()) {
        if (over.has(row.id) && sendings.get(row.sendingId ?? '')?.capExempt !== true) {
          changes.push({ before: facts.get(row.id)!, patch: { state: 'skipped', stateReason: 'frequency_cap', leaseExpiresAt: null } });
          refused.add(row.id);
        } else if (!row.countsTowardCap || capOf(database) === null) continue;
        else if (asked.has(row.contactId!)) giveBack(row.id); // Another one for the same person goes first, and counts for this one if it leaves.
        else asked.add(row.contactId!);
      }
      // EM-621: by the clock of this moment, for the night may have begun since the claim.
      for (const [id, until] of await quietEnds(tx, database, mine().map(({ row }) => row), new Date())) giveBack(id, until, 'quiet_hours');
    }
    // EM-211: the pause of a domain has ended without anybody saying that it works, so one message finds out.
    for (const domain of view.toProve) {
      const own = mine().filter(({ row }) => row.senderDomain === domain);
      if (own.length > 0) own.slice((await tryDomain(tx, connection.id, domain, new Date(now.getTime() + deliveryTimings.leaseMs))) ? 1 : 0).forEach(({ row }) => giveBack(row.id));
    }
    if (bulk) {
      // EM-266, Email Campaigns A.2: after the checks that end a message, those that make it wait.
      for (const domain of new Set(mine().map(({ row }) => row.senderDomain))) {
        const room = await warmupRoom(tx, connection.id, domain, now);
        const beyond = room === null ? [] : mine().filter(({ row }) => row.senderDomain === domain).slice(room);
        // Back to their own place: moved to tomorrow, they would leave after those of the same sending that nobody claimed today.
        beyond.forEach(({ row }) => giveBack(row.id));
        if (beyond.length > 0) this.touch(connection.id);
      }
    }
    // The other lane may have used some of the quota since this one read it.
    mine().slice(quotaLeft(current, record, bulk)).forEach(({ row }) => giveBack(row.id));
    // Messages with attachments or sent alone make more calls than their number foretold.
    const groups = intoBatches(mine(), record, single);
    for (const { row } of groups.splice(calls).flat()) giveBack(row.id);

    const leaseUntil = new Date(now.getTime() + deliveryTimings.leaseMs);
    const simulated = isSimulated(connection);
    const batches: Batch[] = [];
    const rows: (typeof emailSendBatches.$inferInsert)[] = [];
    for (const group of groups) {
      const id = newId('emailSendBatch');
      const messages = group.map(({ outgoing }) => outgoing.message);
      const request: EmailBatchRequest = { renderer: RENDERER_VERSION, linkBase, messages: group.map(({ outgoing }) => outgoing.request) };
      const idempotencyKey = record.idempotency ? id : null;
      rows.push({ id, emailDatabaseId: database.id, connectionId: connection.id, messageIds: messages.map(({ reference }) => reference), idempotencyKey, request, requestHash: requestHash(messages), firstAttemptAt: now, lastAttemptAt: now });
      batches.push({ id, idempotencyKey, messages, senderDomain: group[0]!.row.senderDomain, firstAttemptAt: now, attempts: 1, repeat: false, fileBytes: filesOf(messages) });
      group.forEach(({ row, outgoing }, position) => {
        const before = facts.get(row.id)!;
        changes.push({
          before,
          patch: {
            attempts: before.attempts + 1, firstAttemptAt: before.firstAttemptAt ?? now, lastAttemptAt: now, leaseExpiresAt: leaseUntil, batchId: id, batchPosition: position, connectionId: connection.id, onTestConnection: simulated,
            language: outgoing.language, trackedIndividually: outgoing.request.clicks === 'individual' || outgoing.request.opens === 'individual',
            ...(row.subject === null && row.storeContent ? { subject: outgoing.shownSubject } : {}),
          },
        });
      });
    }
    if (rows.length > 0) await tx.insert(emailSendBatches).values(rows);
    const sent = rows.reduce((sum, row) => sum + row.messageIds.length, 0);
    const usage = await countUsage(tx, connection.id, record, sent);
    if (usage) Object.assign(connection, usage);
    for (const domain of new Set(batches.map((batch) => batch.senderDomain))) {
      await countTowardWarmup(tx, connection.id, domain, now, batches.filter((batch) => batch.senderDomain === domain).reduce((sum, batch) => sum + batch.messages.length, 0));
    }
    await recordMessageEvents(tx, events);
    await writeMessages(tx, changes);
    return batches;
  }

  // --- Calls and answers --------------------------------------------------------

  /** One call, and its answer written. It always answers: what cannot be trusted is `unknown`. */
  private async call(view: LaneView, batch: Batch): Promise<void> {
    const result = await this.answerOf(view, batch);
    this.fileBytes -= batch.fileBytes;
    await new Promise<void>((resolve) => {
      const key = view.connection.id;
      const queue = this.settling.get(key) ?? { waiting: [], running: null };
      this.settling.set(key, queue);
      queue.waiting.push({ answer: { batch, result }, done: resolve });
      queue.running ??= this.settleAll(view, queue);
    });
  }

  private async answerOf(view: LaneView, batch: Batch): Promise<SendResult> {
    let client: ProviderClient;
    try {
      client = clientOf(this.ctx, view.connection);
    } catch (error) {
      // Nothing was written to the provider: they wait, and are not in doubt.
      this.ctx.log.error({ error: errorName(error), connectionId: view.connection.id }, 'a mail connection cannot be used');
      const { code, message } = error instanceof SecretUnreadableError ? CREDENTIAL_UNREADABLE : { code: 'unusable', message: 'This connection cannot be used by this version of Inlet.' };
      return { outcomes: batch.messages.map(() => ({ outcome: 'pause', scope: 'connection', code, diagnostic: message, until: null })) };
    }
    try {
      const signal = callSignal();
      const result = await Promise.race([
        client.send(batch.messages, { idempotencyKey: batch.idempotencyKey, signal, record: view.record }),
        new Promise<never>((_, reject) => signal.addEventListener('abort', () => setTimeout(() => reject(new Error('The provider did not answer in ten seconds.')), 500).unref())),
      ]);
      if (result.outcomes.length !== batch.messages.length) throw new Error('The adapter did not answer for each message.');
      return { ...result, outcomes: result.outcomes.map(storable) };
    } catch (error) {
      const words = error instanceof Error ? error.message : String(error);
      this.ctx.log.warn({ error: errorName(error), connectionId: view.connection.id }, 'a mail provider gave no answer that can be trusted');
      return { outcomes: batch.messages.map(() => storable({ outcome: 'unknown', diagnostic: words })) };
    }
  }

  /** Writes answers as they come, all that wait in one transaction: thirty calls a tenth of a second need not make thirty. */
  private async settleAll(view: LaneView, queue: { waiting: { answer: Answer; done: () => void }[]; running: Promise<void> | null }): Promise<void> {
    while (queue.waiting.length > 0) {
      const taken = queue.waiting.splice(0);
      const answers = taken.map(({ answer }) => answer);
      try {
        await retried(() => settle(this.ctx, view, answers, this.paceOf(view.connection.id)));
      } catch (error) {
        // The leases end, and the messages are then in doubt, as after a crash.
        this.ctx.log.error({ err: error, connectionId: view.connection.id }, 'the answers of a mail provider could not be recorded');
      }
      if (answers.some(({ result }) => result.exhausted || result.outcomes.some(({ outcome }) => outcome !== 'accepted'))) this.touch(view.connection.id);
      for (const { done } of taken) done();
    }
    // Here, with nothing between the last look and this: an answer that came in between would wait for ever.
    queue.running = null;
  }

  /** EM-224: a batch sent again under its key, beside the lanes. */
  private repeat(batch: Batch, view: LaneView): void {
    const pacer = this.paceOf(view.connection.id);
    pacer.use(view.record.rate);
    pacer.take(false, { messages: batch.messages.length, calls: 1 });
    this.fileBytes += batch.fileBytes;
    const run: Promise<void> = this.call(view, batch).finally(() => this.aside.delete(run));
    this.aside.add(run);
  }
}

/** What has a sending. A flow has a state of its own (Release 12). */
const OF_SENDINGS: ReadonlySet<string> = new Set(LASTING);

/** Of these messages, the issues and campaigns by their ID, held until the attempt is recorded, in their order and before the connection. */
async function sendingsOf(tx: Db, rows: readonly Pick<EmailMessageRow, 'sendingId' | 'sendingKind'>[]): Promise<Map<string, Pick<typeof emailSendings.$inferSelect, 'state' | 'heldReason'> & { capExempt: boolean }>> {
  const ids = [...new Set(rows.flatMap(({ sendingId, sendingKind }) => (sendingId !== null && OF_SENDINGS.has(sendingKind) ? [sendingId] : [])))];
  if (ids.length === 0) return new Map();
  const found = await tx.select({ id: emailSendings.id, state: emailSendings.state, heldReason: emailSendings.heldReason, capExempt: sql<boolean>`coalesce((${emailSendings.version} ->> 'capExempt')::boolean, false)` }).from(emailSendings).where(inArray(emailSendings.id, ids)).orderBy(emailSendings.id).for('share');
  return new Map(found.map(({ id, ...sending }) => [id, sending]));
}

/** EM-224: whether a batch with these messages may go again under its key: not while a sending of theirs is paused or held, and never once one is stopped or gone. */
export async function mayRepeat(tx: Db, members: readonly Pick<EmailMessageRow, 'sendingId' | 'sendingKind'>[]): Promise<'yes' | 'later' | 'never'> {
  const sendings = await sendingsOf(tx, members);
  const own = members.filter(({ sendingKind }) => OF_SENDINGS.has(sendingKind)).map(({ sendingId }) => sendings.get(sendingId ?? ''));
  if (own.some((sending) => !sending || sending.state === 'stopped')) return 'never';
  return own.every((sending) => maySend(sending!)) ? 'yes' : 'later';
}

/** EM-251: of these messages, the contacts who agreed to be tracked one by one, where the email database does so at all. */
async function grantedOf(db: Db, database: EmailDatabaseRow, rows: readonly Pick<EmailMessageRow, 'contactId' | 'stream'>[]): Promise<Set<string>> {
  if (database.trackClicks !== 'individual' && database.trackOpens !== 'individual') return new Set();
  const contacts = [...new Set(rows.flatMap(({ contactId, stream }) => (contactId === null || stream === 'transactional' ? [] : [contactId])))];
  if (contacts.length === 0) return new Set();
  const found = await db.select({ id: emailContacts.id }).from(emailContacts).where(and(inArray(emailContacts.id, contacts), eq(emailContacts.trackingChoice, 'granted')));
  return new Set(found.map(({ id }) => id));
}

/** A content that cannot even be rendered is its own message's fault, and must not hold back those claimed with it. */
function rendering(ctx: AppContext, render: () => ReturnType<typeof renderOutgoing>): ReturnType<typeof renderOutgoing> {
  try {
    return render();
  } catch (error) {
    ctx.log.error({ error: errorName(error) }, 'an email message could not be rendered');
    return { ok: false, diagnostic: 'Its content could not be rendered.' };
  }
}

/** A provider's words as PostgreSQL takes them, and no longer than a page shows: one bad byte would lose the answers written with it. */
const storable = (outcome: Outcome): Outcome => ({
  ...outcome,
  ...('diagnostic' in outcome ? { diagnostic: cleanedOfSources(withoutLinkTokens(sanitizeText(String(outcome.diagnostic)))).slice(0, 2_000) } : {}),
  ...('providerMessageId' in outcome && outcome.providerMessageId !== null ? { providerMessageId: sanitizeText(String(outcome.providerMessageId)).slice(0, 500) } : {}),
});

/** Two attempts more after a lost connection to PostgreSQL or a deadlock: an answer that is not written puts its messages in doubt. */
async function retried<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}

/** EM-227: what the day's quota has seen, this included. */
export async function countUsage(tx: Db, connectionId: string, record: Capabilities, messages: number): Promise<Pick<EmailConnectionRow, 'usageDay' | 'usageCount'> | undefined> {
  if (messages === 0) return undefined;
  const count = record.daily.window === 'rolling' ? sql`${emailConnections.usageCount} + ${messages}` : sql`case when ${emailConnections.usageDay} = ${today()} then ${emailConnections.usageCount} else 0 end + ${messages}`;
  const [row] = await tx.update(emailConnections).set({ usageDay: today(), usageCount: count }).where(eq(emailConnections.id, connectionId)).returning({ usageDay: emailConnections.usageDay, usageCount: emailConnections.usageCount });
  return row;
}

/** Of a call that failed as a whole: no answer to trust, or no connection (EM-224). */
const failedCall = ({ result }: Answer): boolean => result.outcomes.every((one) => (one.outcome === 'unknown' && !one.keyUsed) || (one.outcome === 'retry' && one.unreachable === true));

/** Writes what the provider answered (EM-211, EM-223, EM-224). */
export async function settle(ctx: AppContext, view: LaneView, answers: readonly Answer[], pacer: Pacer): Promise<void> {
  const { database, connection, record } = view;
  const now = new Date();
  const written = await ctx.db
    .transaction(async (tx) => {
      await lockEmailDatabase(tx, database.id);
      const answered = answers.flatMap(({ batch }) => batch.messages.map(({ reference }) => reference));
      await holdRecipients(tx, answered);
      await settleConnection(tx, view, answers, pacer);

      const held = new Map((await lockMessages(tx, answered)).map((message) => [message.id, message]));
      const changes: MessageChange[] = [];
      const events: MessageEvent[] = [];
      for (const { batch, result } of answers) {
        const { outcomes } = result;
        const members = batch.messages.flatMap(({ reference }, position) => {
          const before = held.get(reference);
          return before?.batchId === batch.id ? [{ before, outcome: outcomes[position]! }] : [];
        });
        // EM-223: one bad message refused them all, and says nothing of the others.
        const split = record.batch.refusedWhole && outcomes.length > 1 && outcomes.every(({ outcome }) => outcome === 'rejected');
        const doubtful = outcomes.some(({ outcome }) => outcome === 'unknown') || (batch.repeat && outcomes.some(({ outcome }) => outcome === 'retry' || outcome === 'pause'));
        for (const { before, outcome } of members) {
          let patch = split ? (before.state === 'sending' || before.state === 'unknown' ? { ...backToQueue(before), sendAlone: true } : null) : afterOutcome(before, outcome, now);
          // The first attempt may have left, whatever this one says: it never goes out under another key.
          if (batch.repeat && (outcome.outcome === 'retry' || outcome.outcome === 'pause')) {
            patch = before.state === 'sending' ? { state: 'unknown', leaseExpiresAt: null, diagnostic: outcome.diagnostic } : null;
          }
          if (!patch) continue;
          changes.push({ before, patch });
          if (addsOutcome(patch) && (patch.state === 'accepted' || patch.state === 'failed')) {
            events.push({ emailDatabaseId: database.id, messageId: before.id, type: patch.state, occurredAt: now, diagnostic: before.addressRemoved ? null : (patch.diagnostic ?? null) });
          }
        }
        const outcome = split ? 'split' : doubtful ? 'unknown' : outcomes.every((one) => one.outcome === 'retry') ? 'retry' : outcomes.every((one) => one.outcome === 'pause') ? 'paused' : 'answered';
        const keyUsed = outcomes.some((one) => one.outcome === 'unknown' && one.keyUsed);
        const key = keyUsed ? null : batch.idempotencyKey;
        await tx
          .update(emailSendBatches)
          .set({ outcome, idempotencyKey: key, resolveAt: doubtful ? nextResolution({ ...batch, idempotencyKey: key }, record, outcomes, now) : null })
          .where(eq(emailSendBatches.id, batch.id));
      }
      await recordMessageEvents(tx, events);
      return writeMessages(tx, changes);
    })
    .catch((error: unknown) => {
      if ((error as { code?: unknown }).code === 'email_database_not_found') return [];
      throw error;
    });
  if (!isSimulated(connection)) await rememberLastMessage(ctx.db, written, now);
}

/** What the answers say of the connection and its domains, in the order they came. */
async function settleConnection(tx: Db, view: LaneView, answers: readonly Answer[], pacer: Pacer): Promise<void> {
  const { database, connection } = view;
  let trailing = 0;
  let answered = false;
  let words = '';
  const worked = new Set<string>();
  for (const answer of answers) {
    const { result, batch } = answer;
    if (failedCall(answer)) {
      trailing += 1;
      const first = result.outcomes[0]!;
      words = 'diagnostic' in first ? first.diagnostic : '';
    } else {
      trailing = 0;
      answered = true;
    }
    if (result.outcomes.some(({ outcome }) => outcome === 'accepted')) worked.add(batch.senderDomain);
    const slow = Math.max(0, ...result.outcomes.map((one) => (one.outcome === 'retry' && !one.unreachable ? (one.afterMs ?? 1_000) : 0)));
    if (slow > 0) pacer.hold(slow);
  }
  if (trailing > 0) await countFailures(tx, connection, trailing, answered, words);
  else if (answered) {
    const [row] = await tx.select({ failures: emailConnections.consecutiveFailures }).from(emailConnections).where(eq(emailConnections.id, connection.id)).for('no key update');
    // Not when the answer that took the message says that it was the last: the same pause goes on.
    if (row && row.failures >= FAILURES_TO_PAUSE && worked.size > 0 && !answers.some(({ result }) => result.exhausted)) await connectionWorks(tx, connection);
    else if (row && row.failures > 0 && row.failures < FAILURES_TO_PAUSE) await tx.update(emailConnections).set({ consecutiveFailures: 0 }).where(eq(emailConnections.id, connection.id));
  }
  // EM-227: what the provider did not take is not of its quota, or an hour of 429 would use up a day.
  const returned = answers.reduce((sum, { result }) => sum + result.outcomes.filter(({ outcome }) => outcome !== 'accepted' && outcome !== 'unknown').length, 0);
  if (returned > 0) await tx.update(emailConnections).set({ usageCount: sql`greatest(0, ${emailConnections.usageCount} - ${returned})` }).where(and(eq(emailConnections.id, connection.id), view.record.daily.window === 'rolling' ? undefined : eq(emailConnections.usageDay, today())));
  for (const { batch, result } of answers) {
    // Nor of the day of a warm-up, which is what receivers saw.
    const untaken = result.outcomes.filter(({ outcome }) => outcome !== 'accepted' && outcome !== 'unknown').length;
    if (untaken > 0 && !batch.repeat) await uncountFromWarmup(tx, connection.id, batch.senderDomain, localToday(database, batch.firstAttemptAt.getTime()), untaken);
  }
  const usage = answers.map(({ result }) => result.usage?.messages).filter((n) => n !== undefined).at(-1);
  // Another application may use the account: its own figure counts when it is higher.
  if (usage !== undefined) await tx.update(emailConnections).set({ usageDay: today(), usageCount: sql`greatest(${usage}, case when ${emailConnections.usageDay} = ${today()} then ${emailConnections.usageCount} else 0 end)` }).where(eq(emailConnections.id, connection.id));

  for (const domain of view.toProve) if (worked.has(domain)) await resumeDomain(tx, { databaseId: database.id, connectionId: connection.id, name: domain });
  for (const domain of view.unproven) if (worked.has(domain)) await provedByMessage(tx, { databaseId: database.id, connectionId: connection.id, name: domain });
  for (const { batch, result } of answers) {
    if (result.exhausted) await pauseByProvider(tx, connection, { code: result.exhausted.code, message: result.exhausted.message }, result.exhausted.until, true);
    const stop = result.outcomes.find((one) => one.outcome === 'pause');
    if (stop?.outcome !== 'pause') continue;
    const reason = { code: stop.code, message: stop.diagnostic };
    if (stop.scope === 'connection') await pauseByProvider(tx, connection, reason, stop.until, stop.tryOne);
    else await pauseDomain(tx, { databaseId: database.id, connectionId: connection.id, name: batch.senderDomain }, reason, stop.until);
  }
}

/** EM-010, after the answers are committed: contacts are locked before messages, never after. */
async function rememberLastMessage(db: Db, messages: readonly MessageFacts[], at: Date): Promise<void> {
  const contacts = [...new Set(messages.flatMap((message) => (message.state === 'accepted' && message.contactId && message.sendingKind !== 'test' ? [message.contactId] : [])))].sort();
  if (contacts.length === 0) return;
  await db.execute(sql`
    update email_contacts c set last_message_at = greatest(c.last_message_at, ${at.toISOString()}::timestamptz)
    from (select id from email_contacts where id = any(${sql.param(contacts)}::text[]) order by id for no key update) held where c.id = held.id`);
}

// --- One for each application ---------------------------------------------------

const deliveries = new WeakMap<AppContext, Delivery>();

/** Starts the queue of this process. Answers its orderly stop. */
export function startDelivery(ctx: AppContext): () => Promise<void> {
  const delivery = new Delivery(ctx);
  deliveries.set(ctx, delivery);
  delivery.start();
  return async () => {
    deliveries.delete(ctx);
    await delivery.stop();
  };
}

/** After the commit that queued a message, or that lets some leave: it does not wait for the next second. */
export const nudgeDelivery = (ctx: AppContext): void => deliveries.get(ctx)?.nudge();
/** After the commit that released a wave, or let a sending go on. */
export const releasedMore = (ctx: AppContext): void => deliveries.get(ctx)?.released();
