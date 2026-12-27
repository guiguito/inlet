import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { emailConnections, emailDatabases, type EmailConnectionRow } from '../../db/schema.js';
import { isHeld, releasedSql } from './hold.js';
import { callSignal, capabilitiesOf, clientOf, errorName, openClients } from './provider-clients.js';
import { storeNotices } from './inbound/mail.js';
import { receivingProblem, receivingRecovered } from './notices.js';
import { storeEvents } from './provider-events.js';
import { adapters } from './providers/registry.js';

/**
 * Events Inlet fetches itself: those a provider leaves in a queue (EM-231), and those a webhook could not
 * bring while Inlet was down (EM-235).
 */

/** After a failure, how long a connection is left alone. */
const AFTER_FAILURE_MS = 30_000;
/** EM-235: a webhook provider tries again for minutes by itself, so a short stop loses nothing. */
const LONG_STOP_MS = 5 * 60_000;

export class EventPulls {
  private readonly reading = new Map<string, Promise<void>>();
  private readonly quietUntil = new Map<string, number>();
  private readonly stopped = new AbortController();
  /** Connections whose missed events were not read yet since this process started, and since when. */
  private toCatchUp: Map<string, Date> | null = null;

  constructor(private readonly ctx: AppContext) {}

  /** Called every second. Each connection is read by itself, for as long as it has events, so that a slow one holds no other. */
  async tick(): Promise<void> {
    const { ctx } = this;
    await this.catchUp();
    const always = [...adapters].filter(([, adapter]) => !adapter.eventsInMemory).map(([provider]) => provider);
    const open = openClients(ctx).filter((id) => !this.reading.has(id));
    if (always.length === 0 && open.length === 0) return;
    const rows = await ctx.db
      .select({ connection: emailConnections })
      .from(emailConnections)
      .innerJoin(emailDatabases, eq(emailDatabases.id, emailConnections.emailDatabaseId))
      // Taken out of its queue, an event is gone for the server this backup is of: a restore that is only tried must not have it.
      .where(and(releasedSql(ctx.env.INLET_EMAIL_HOLD, 'email_databases'), or(always.length > 0 ? inArray(emailConnections.provider, always) : undefined, open.length > 0 ? inArray(emailConnections.id, open) : undefined)));
    for (const { connection } of rows) {
      if (this.stopped.signal.aborted || this.reading.has(connection.id) || (this.quietUntil.get(connection.id) ?? 0) > Date.now()) continue;
      if (capabilitiesOf(connection).events.arrive !== 'pull') continue;
      this.watch(connection, () => this.pull(connection));
    }
  }

  private watch(connection: EmailConnectionRow, work: () => Promise<void>): void {
    const run = work()
      .catch((error: unknown) => {
        if (this.stopped.signal.aborted) return;
        this.quietUntil.set(connection.id, Date.now() + AFTER_FAILURE_MS);
        this.ctx.log.warn({ error: errorName(error), connectionId: connection.id }, 'the events of a mail provider could not be read, they are read again in half a minute');
      })
      .finally(() => this.reading.delete(connection.id));
    this.reading.set(connection.id, run);
  }

  private async pull(connection: EmailConnectionRow, last = false): Promise<void> {
    const client = clientOf(this.ctx, connection);
    if (!client.pullEvents) return;
    while (last || !this.stopped.signal.aborted) {
      const { events, refused = 0, done } = await client.pullEvents(callSignal(last ? undefined : this.stopped.signal));
      if (refused > 0) await this.ctx.db.update(emailConnections).set({ eventsRefused: sql`${emailConnections.eventsRefused} + ${refused}` }).where(eq(emailConnections.id, connection.id));
      // Stored first: what is not forgotten there comes again, and is known by its ID.
      await storeEvents(this.ctx, connection, events);
      await done();
      // Those of others are read past at once, or a flood of them would hold back ours.
      if (events.length === 0 && refused === 0) return;
    }
  }

  /** Everything read now. For tests. */
  async drain(): Promise<void> {
    await this.tick();
    await Promise.all(this.reading.values());
  }

  async stop(): Promise<void> {
    this.stopped.abort();
    await Promise.all(this.reading.values());
    // Those that only this process holds would go with it. The next one goes on from what is stored.
    const inMemory = [...adapters].filter(([, adapter]) => adapter.eventsInMemory).map(([provider]) => provider);
    const rows = await this.ctx.db.select().from(emailConnections).where(and(inArray(emailConnections.provider, inMemory), inArray(emailConnections.id, openClients(this.ctx))));
    for (const connection of rows) await this.pull(connection, true).catch((error: unknown) => this.ctx.log.warn({ error: errorName(error), connectionId: connection.id }, 'the last events of a test connection could not be kept'));
  }

  /**
   * EM-235: once after a start, for a connection whose last event is older than five minutes and that has
   * messages waiting for one. Reading more than was missed does no harm: known events are known by their ID.
   * A failure is tried again in half a minute.
   */
  private async catchUp(): Promise<void> {
    const { ctx } = this;
    if (this.toCatchUp === null) {
      const before = new Date(Date.now() - LONG_STOP_MS);
      const rows = await ctx.db
        .select({ id: emailConnections.id, last: emailConnections.lastEventAt, created: emailConnections.createdAt })
        .from(emailConnections)
        .where(and(sql`coalesce(${emailConnections.lastEventAt}, ${emailConnections.createdAt}) < ${before.toISOString()}::timestamptz`, sql`exists (select 1 from email_messages m where m.email_database_id = ${emailConnections.emailDatabaseId} and m.state in ('accepted', 'unknown') and m.connection_id = ${emailConnections.id} and m.created_at > now() - interval '7 days')`));
      this.toCatchUp = new Map(rows.map(({ id, last, created }) => [id, new Date((last ?? created).getTime() - 60_000)]));
    }
    for (const [id, since] of this.toCatchUp) {
      if (this.reading.has(id) || (this.quietUntil.get(id) ?? 0) > Date.now()) continue;
      const [found] = await ctx.db.select({ connection: emailConnections, database: emailDatabases }).from(emailConnections).innerJoin(emailDatabases, eq(emailDatabases.id, emailConnections.emailDatabaseId)).where(eq(emailConnections.id, id));
      if (!found) {
        this.toCatchUp.delete(id);
        continue;
      }
      if (isHeld(ctx, found.database)) continue;
      const { connection } = found;
      this.watch(connection, async () => {
        const client = clientOf(ctx, connection);
        if (client.missedEvents) for await (const events of client.missedEvents(since, this.stopped.signal)) await storeEvents(ctx, connection, events);
        this.toCatchUp?.delete(id);
      });
    }
  }
}

/** SU-053: how long a provider may fail to answer about received mail before the team is told. */
const TOLD_AFTER_MS = 10 * 60_000;
/** An event may be listed some time after what it tells of. */
const OVERLAP = sql`interval '5 minutes'`;

/**
 * SU-051, SU-054: notices of mail, for each connection with a receiving domain. Those of a queue are read for as long as there are some; a
 * provider that posts its own is asked once an hour for those no post told of, and as soon as a set-up is stored: what came during it named a domain
 * the connection did not know yet. `takeMail` does the rest.
 */
export class MailPulls {
  private readonly reading = new Map<string, Promise<void>>();
  private readonly quietUntil = new Map<string, number>();
  private readonly failingSince = new Map<string, number>();
  /** Those that answered since this process started, or since they last failed. */
  private readonly answering = new Set<string>();
  private readonly stopped = new AbortController();
  readonly stopping: AbortSignal = this.stopped.signal;

  constructor(private readonly ctx: AppContext) {}

  async tick(): Promise<void> {
    const { ctx } = this;
    const since = sql<string | null>`(select min(case when r.set_up_at > coalesce(${emailConnections.mailReadAt}, '-infinity') then r.set_up_began_at else ${emailConnections.mailReadAt} end) - ${OVERLAP} from email_receiving_domains r where r.connection_id = ${emailConnections.id} and r.set_up_at is not null)::text`;
    const due = sql<boolean>`(${emailConnections.mailReadAt} < now() - interval '1 hour' or exists (select 1 from email_receiving_domains r where r.connection_id = ${emailConnections.id} and r.set_up_at > coalesce(${emailConnections.mailReadAt}, '-infinity'))) is true`;
    const rows = await ctx.db
      .select({ connection: emailConnections, since, due })
      .from(emailConnections)
      .innerJoin(emailDatabases, eq(emailDatabases.id, emailConnections.emailDatabaseId))
      // As for events: what is taken out of the queue is gone for the server this backup is of.
      .where(and(releasedSql(ctx.env.INLET_EMAIL_HOLD, 'email_databases'), sql`exists (select 1 from email_receiving_domains r where r.connection_id = ${emailConnections.id})`));
    for (const { connection, since: from, due: asks } of rows) {
      if (this.stopping.aborted || this.reading.has(connection.id) || (this.quietUntil.get(connection.id) ?? 0) > Date.now()) continue;
      const run = this.read(connection, asks && from !== null ? new Date(from) : null)
        .catch((error: unknown) => this.failed(connection, error))
        .catch((error: unknown) => ctx.log.error({ err: error, connectionId: connection.id }, 'that received mail cannot be read could not be told'))
        .finally(() => this.reading.delete(connection.id));
      this.reading.set(connection.id, run);
    }
  }

  private async read(connection: EmailConnectionRow, since: Date | null): Promise<void> {
    const { receive } = clientOf(this.ctx, connection);
    if (receive?.pull) {
      while (!this.stopping.aborted) {
        const began = new Date();
        const { notices, done } = await receive.pull(callSignal(this.stopping));
        // Stored first: what is not forgotten there comes again, and is known.
        await storeNotices(this.ctx, connection, notices);
        await done();
        await this.answered(connection, began, 60_000);
        if (notices.length === 0) return;
      }
    } else if (receive?.missed && since !== null) {
      const began = new Date();
      // Each of its calls has a limit. The whole has none, since it begins again from the start.
      const notices = await receive.missed(since, this.stopping);
      await storeNotices(this.ctx, connection, notices);
      await this.answered(connection, began, 0);
    }
  }

  /** `everyMs`: a queue is read every few seconds, and its time is written once a minute. */
  private async answered(connection: EmailConnectionRow, began: Date, everyMs: number): Promise<void> {
    const before = new Date(began.getTime() - everyMs);
    await this.ctx.db.execute(sql`update email_connections set mail_read_at = ${began.toISOString()}::timestamptz where id = ${connection.id} and (mail_read_at is null or mail_read_at < ${before.toISOString()}::timestamptz)`);
    this.failingSince.delete(connection.id);
    if (this.answering.has(connection.id)) return;
    await this.ctx.db.transaction((tx) => receivingRecovered(tx, connection, 'reading'));
    this.answering.add(connection.id);
  }

  private async failed(connection: EmailConnectionRow, error: unknown): Promise<void> {
    if (this.stopping.aborted) return;
    const now = Date.now();
    this.quietUntil.set(connection.id, now + AFTER_FAILURE_MS);
    this.answering.delete(connection.id);
    this.ctx.log.warn({ error: errorName(error), connectionId: connection.id }, 'the mail that a provider received could not be asked for, it is asked again in half a minute');
    const since = this.failingSince.get(connection.id) ?? now;
    this.failingSince.set(connection.id, since);
    if (now - since < TOLD_AFTER_MS) return;
    await this.ctx.db.transaction(async (tx) => {
      // One deleted meanwhile has no incident any more.
      const [there] = await tx.select({ id: emailConnections.id }).from(emailConnections).where(eq(emailConnections.id, connection.id)).for('key share');
      if (there) await receivingProblem(tx, connection, 'reading', { code: 'mail_unreadable', message: `The provider has not told Inlet of received mail for ten minutes (${errorName(error)}). Check the connection. What arrives meanwhile waits there.` });
    });
  }

  /** Everything told now. For tests. */
  async drain(): Promise<void> {
    await this.tick();
    await Promise.all(this.reading.values());
  }

  async stop(): Promise<void> {
    this.stopped.abort();
    await Promise.all(this.reading.values());
  }
}
