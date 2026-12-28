import { createHmac } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { isAllowedWebhookOrigin, sanitizeText } from '@inlet/shared';
import { isWebhookAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { SecretUnreadableError } from '../../lib/secrets.js';
import { readBounded } from '../notifications.js';
import { openSecret, type SECRET_COLUMNS } from '../secrets.js';
import { recordEmailActivity } from './activity.js';
import { releasedSql } from './hold.js';
import { webhookDisabled } from './notices.js';

/**
 * Sends outbound webhooks (Foundations FD-034). A delivery is claimed for a minute, posted, and its answer written; a
 * process that dies between the two leaves a claim that ends, and the same delivery leaves again under the same ID.
 *
 * Endpoints do not wait for each other: each has a few requests of its own, one while it fails, and what is free goes
 * first to the endpoint with the fewest under way. So a receiver that is slow or gone costs itself, and at most
 * `requests` connections and bodies are held whatever happens.
 */
/** `restMs`: how long an endpoint is left alone after a failure, so that one that is down is not asked for its whole backlog at once. */
export const webhookTimings = { pollMs: 1_000, timeoutMs: 8_000, leaseMs: 60_000, restMs: 1_000 };
const AT_ONCE = { endpoint: 8, failing: 1, all: 100 } as const;

/** Eight more attempts, over 24 hours. */
export const RETRY_AFTER_MINUTES = [1, 5, 20, 60, 150, 300, 420, 480] as const;
/** An endpoint without a success for this long, since a failure, is disabled at its next failure. */
const DISABLE_AFTER = sql`interval '3 days'`;
/** What a person asked for, a test or one sent again, is due at this time: before all others, and while the endpoint is paused. */
export const AT_PERSONS_REQUEST = new Date(0);
export const TEST_EVENT = 'test';

/**
 * What differs between the types of database that have webhooks: Email's is `EMAIL_WEBHOOKS`, and that of Customer Support is in
 * services/support/webhooks.ts. Each has a sender of its own, so a receiver of one takes no place from the other.
 */
export type WebhookKind = {
  endpoints: string;
  deliveries: string;
  /** The column of `endpoints` that says whose each is. */
  databaseId: string;
  secrets: { current: keyof typeof SECRET_COLUMNS; previous: keyof typeof SECRET_COLUMNS };
  /** Whether what waits for the endpoint `e` may leave under this label of a restore (section 11). */
  released: (hold: string) => SQL;
  /** Whether how the endpoint `e` does can be written now. */
  writable: SQL;
  /** FD-034: it failed for three days, and is sent nothing more until somebody resumes it. */
  disabled: (tx: Db, endpoint: { id: string; databaseId: string; name: string }, figures: { since: Date; status: number | null }) => Promise<void>;
};

export const EMAIL_WEBHOOKS: WebhookKind = {
  endpoints: 'email_webhook_endpoints',
  deliveries: 'email_webhook_deliveries',
  databaseId: 'email_database_id',
  secrets: { current: 'webhookSecret', previous: 'webhookPreviousSecret' },
  released: (hold) => sql`exists (select 1 from email_databases b where b.id = e.email_database_id and ${releasedSql(hold, 'b')})`,
  writable: sql`true`,
  disabled: async (tx, endpoint, figures) => {
    await webhookDisabled(tx, endpoint, figures);
    await recordEmailActivity(tx, { databaseId: endpoint.databaseId, kind: 'webhook_disabled', principal: null, subjectId: endpoint.id, details: { name: endpoint.name } });
  },
};
const named = (name: string) => sql.identifier(name);

type Claimed = {
  id: string; endpoint_id: string; event: string; occurred_at: string; data: Record<string, unknown>; attempts: number;
  database_id: string; name: string; url: string; secret_encrypted: string; previous_secret_encrypted: string | null;
};
type Answer = { ok: boolean; status: number | null; text: string; ms: number };

/**
 * What leaves next, and the only way out: a test and one sent again are claimed here too, so whatever must hold webhooks
 * back (`INLET_EMAIL_HOLD`, section 11) is `released` of its kind, asked of each endpoint.
 * `underWay` is by endpoint.
 *
 * The inner `limit` is a number, for the planner: it takes one that is computed for a tenth of the table, and beside a million rows
 * that made PostgreSQL compile this statement at each look (JIT), 210 ms in place of 0.2.
 *
 * ponytail: every endpoint of the deployment is asked at each look, one index lookup each: some milliseconds at a thousand.
 * Within an endpoint the oldest goes first, so what follows an import of a million contacts waits for its events; a
 * second endpoint for what is urgent does not.
 */
export const claimSql = (underWay: Record<string, number>, room: number, hold = '', kind = EMAIL_WEBHOOKS) => sql`
  with endpoints as materialized (
    select e.*, coalesce((${JSON.stringify(underWay)}::jsonb ->> e.id)::int, 0) as busy
    from ${named(kind.endpoints)} e where ${kind.released(hold)}
  ), due as materialized (
    select d.id, e.busy + row_number() over (partition by e.id order by d.next_attempt_at) as turn
    from endpoints e cross join lateral (
      select id, next_attempt_at from (
        select id, next_attempt_at from ${named(kind.deliveries)}
        where endpoint_id = e.id and status = 'pending' and next_attempt_at <= case when e.paused_at is null and e.disabled_at is null then now() else 'epoch'::timestamptz end
        order by next_attempt_at limit ${AT_ONCE.endpoint}::int
        for update skip locked
      ) first limit greatest(0, (case when e.failing_since is null then ${AT_ONCE.endpoint}::int else ${AT_ONCE.failing}::int end) - e.busy)
    ) d
  ), taken as materialized (select id from due order by turn limit ${room})
  update ${named(kind.deliveries)} d set attempts = d.attempts + 1, last_attempt_at = now(), next_attempt_at = now() + make_interval(secs => ${webhookTimings.leaseMs / 1_000})
  from taken, endpoints e where d.id = taken.id and e.id = d.endpoint_id
  returning d.id, d.endpoint_id, d.event, d.occurred_at, d.data, d.attempts, e.${named(kind.databaseId)} as database_id, e.name, e.url, e.secret_encrypted, case when e.previous_secret_until > now() then e.previous_secret_encrypted end as previous_secret_encrypted`;

/** `Inlet-Webhook-Signature`: one for each secret in force, so that a receiver finds its own while the secret changes. */
export const signatureOf = (secrets: readonly string[], id: string, timestamp: number, body: string): string =>
  secrets.map((secret) => `v1=${createHmac('sha256', secret).update(`${id}.${timestamp}.${body}`).digest('hex')}`).join(',');

export class WebhookSender {
  private readonly underWay = new Map<string, number>();
  private readonly sending = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private soon: NodeJS.Timeout | null = null;
  private looking: Promise<number> | null = null;
  private stopping = false;

  constructor(private readonly ctx: AppContext, private readonly kind: WebhookKind = EMAIL_WEBHOOKS) {}

  start(): void {
    this.timer = setInterval(() => void this.look(), webhookTimings.pollMs);
    this.timer.unref();
    void this.look();
  }

  /** What is under way ends, and is written. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
    await this.looking;
    await Promise.all(this.sending);
  }

  /** Until nothing is due. For tests and scripts, on one that was not started. */
  async drain(): Promise<void> {
    for (;;) {
      const idle = this.sending.size === 0 && this.looking === null;
      if ((await this.look()) === 0 && idle) break;
      if (this.sending.size > 0) await Promise.race(this.sending);
    }
    if (this.soon) clearTimeout(this.soon);
    this.soon = null;
  }

  /** Claims what there is room for, and answers how many it began. */
  private look(): Promise<number> {
    this.looking ??= this.claim()
      .catch((error: unknown) => {
        this.ctx.log.error({ err: error }, 'the queue of outbound webhooks could not be read');
        return 0;
      })
      .finally(() => (this.looking = null));
    return this.looking;
  }

  private async claim(): Promise<number> {
    const room = AT_ONCE.all - this.sending.size;
    if (room <= 0 || this.stopping) return 0;
    const { rows } = await this.ctx.db.execute<Claimed>(claimSql(Object.fromEntries(this.underWay), room, this.ctx.env.INLET_EMAIL_HOLD, this.kind));
    for (const one of rows) {
      const count = (by: number) => {
        const now = (this.underWay.get(one.endpoint_id) ?? 0) + by;
        if (now > 0) this.underWay.set(one.endpoint_id, now);
        else this.underWay.delete(one.endpoint_id);
      };
      count(1);
      const run: Promise<void> = this.deliver(one)
        // Not written: its claim ends, and it leaves again.
        .catch((error: unknown) => {
          this.ctx.log.error({ err: error, deliveryId: one.id }, 'the answer to an outbound webhook could not be written, it is sent again');
          return false;
        })
        .then((taken) => {
          if (taken || webhookTimings.restMs === 0) count(-1);
          else setTimeout(() => count(-1), webhookTimings.restMs).unref();
          this.sending.delete(run);
          // Those that end together are followed by one look.
          if (!this.stopping) this.soon ??= setTimeout(() => {
            this.soon = null;
            void this.look();
          }, 20).unref();
        });
      this.sending.add(run);
    }
    return rows.length;
  }

  private async deliver(one: Claimed): Promise<boolean> {
    const answer = await this.post(one);
    await this.record(one, answer);
    return answer.ok;
  }

  private async post(one: Claimed): Promise<Answer> {
    const started = performance.now();
    const failed = (text: string): Answer => ({ ok: false, status: null, text, ms: Math.round(performance.now() - started) });
    // FD-034: again before every request, for an origin the operator took off the list since.
    if (!isWebhookAddress(one.url) || !isAllowedWebhookOrigin(one.url, this.ctx.env.webhookOrigins)) return failed('Not sent: the origin of this address is not in INLET_WEBHOOK_ORIGINS.');
    let secrets: string[];
    try {
      const { endpoint_id: id, secret_encrypted: current, previous_secret_encrypted: previous } = one;
      secrets = [openSecret(this.ctx, this.kind.secrets.current, id, current), ...(previous === null ? [] : [openSecret(this.ctx, this.kind.secrets.previous, id, previous)])];
    } catch (error) {
      if (!(error instanceof SecretUnreadableError)) throw error;
      return failed('Not sent: its secret cannot be read with INLET_ENCRYPTION_KEY. Put the key back, or rotate the secret.');
    }
    const body = JSON.stringify({ id: one.id, event: one.event, occurredAt: new Date(one.occurred_at).toISOString(), databaseId: one.database_id, data: one.data });
    const timestamp = Math.floor(Date.now() / 1_000);
    try {
      const response = await fetch(one.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'inlet-webhook-id': one.id, 'inlet-webhook-timestamp': String(timestamp), 'inlet-webhook-signature': signatureOf(secrets, one.id, timestamp, body) },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(webhookTimings.timeoutMs),
      });
      // The status is the answer: a body that is slow, endless or cut changes nothing about it. Four bytes a character at most.
      const text = [...sanitizeText(await readBounded(response, 2_000))].slice(0, 500).join('');
      return { ok: response.ok, status: response.status, text: response.status >= 300 && response.status < 400 ? 'It answered with a redirect, which is not followed.' : text, ms: Math.round(performance.now() - started) };
    } catch (error) {
      const { name, cause } = error as { name?: string; cause?: { code?: unknown } };
      if (name === 'TimeoutError') return failed(`No answer within ${webhookTimings.timeoutMs / 1_000} seconds.`);
      return failed(`The address could not be reached${typeof cause?.code === 'string' ? ` (${cause.code})` : ''}.`);
    }
  }

  /** `attempts` says whose claim it is: one that was sent again meanwhile, or erased, is not written over. */
  private async record(one: Claimed, { ok, status, text, ms }: Answer): Promise<void> {
    const { db, log } = this.ctx;
    const endpoints = named(this.kind.endpoints);
    const wait = one.event === TEST_EVENT ? undefined : RETRY_AFTER_MINUTES[one.attempts - 1];
    const state = ok ? 'sent' : wait === undefined ? 'failed' : 'pending';
    await db.execute(sql`
      update ${named(this.kind.deliveries)} set status = ${state}, response_status = ${status}, response_text = ${text}, duration_ms = ${ms}, next_attempt_at = now() + make_interval(mins => ${wait ?? 0})
      where id = ${one.id} and status = 'pending' and attempts = ${one.attempts}`);
    // A test says nothing of how the endpoint does: the person who asked for it reads the answer.
    if (one.event === TEST_EVENT) return;
    if (ok) {
      await db.execute(sql`
        update ${endpoints} e set last_delivery_at = now(), failing_since = null
        where id = ${one.endpoint_id} and (failing_since is not null or last_delivery_at is null or last_delivery_at < now() - interval '10 seconds') and ${this.kind.writable}`);
      return;
    }
    log.info({ deliveryId: one.id, endpointId: one.endpoint_id, status, attempts: one.attempts }, 'an outbound webhook was not taken');
    await db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ disabled: boolean; since: string }>(sql`
        update ${endpoints} e set failing_since = coalesce(failing_since, now()), disabled_at = case when failing_since < now() - ${DISABLE_AFTER} then now() end
        where id = ${one.endpoint_id} and disabled_at is null and paused_at is null and (failing_since is null or failing_since < now() - ${DISABLE_AFTER}) and ${this.kind.writable}
        returning disabled_at is not null as disabled, failing_since::text as since`);
      if (!rows[0]?.disabled) return;
      await this.kind.disabled(tx, { id: one.endpoint_id, databaseId: one.database_id, name: one.name }, { since: new Date(rows[0].since), status });
    });
  }
}

export function startWebhookSender(ctx: AppContext, kind: WebhookKind = EMAIL_WEBHOOKS): () => Promise<void> {
  const sender = new WebhookSender(ctx, kind);
  sender.start();
  return () => sender.stop();
}

/** FD-034: how long a delivery is kept, sent or not. */
export const DELIVERY_DAYS = 30;
const BATCH = 5_000;

/** Each endpoint that has a row, by one index lookup each, those that are gone included. */
const loggedEndpoints = ({ endpoints, deliveries }: WebhookKind) => sql`
  with recursive e (id) as (
    (select endpoint_id from ${named(deliveries)} order by endpoint_id limit 1)
    union all select (select d.endpoint_id from ${named(deliveries)} d where d.endpoint_id > e.id order by d.endpoint_id limit 1) from e where e.id is not null
  ) select e.id, w.id is null as gone from e left join ${named(endpoints)} w on w.id = e.id where e.id is not null`;

/** The worker's pass over the log: what is 30 days old, all of an endpoint that was deleted, alone or with its database, and secrets that no longer sign. */
export async function forgetOldDeliveries(ctx: AppContext, stopping: () => boolean = () => false, kind: WebhookKind = EMAIL_WEBHOOKS): Promise<number> {
  await ctx.db.execute(sql`update ${named(kind.endpoints)} e set previous_secret_encrypted = null, previous_secret_until = null where previous_secret_until <= now() and ${kind.writable}`);
  const { rows } = await ctx.db.execute<{ id: string; gone: boolean }>(loggedEndpoints(kind));
  let deleted = 0;
  for (const { id, gone } of rows) {
    for (;;) {
      if (stopping()) return deleted;
      // What somebody else deletes at this moment, by an erasure, is passed over: each has an order of its own.
      const batch = await ctx.db.execute(sql`
        delete from ${named(kind.deliveries)} where id in (
          select id from ${named(kind.deliveries)} where endpoint_id = ${id} ${gone ? sql`` : sql`and created_at < now() - make_interval(days => ${DELIVERY_DAYS})`} order by created_at limit ${BATCH} for update skip locked)`);
      deleted += batch.rowCount ?? 0;
      if ((batch.rowCount ?? 0) < BATCH) break;
    }
  }
  return deleted;
}
