import { randomBytes } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { isAllowedWebhookOrigin, newId } from '@inlet/shared';
import { ALL_WEBHOOK_EVENTS, isWebhookAddress, LATER_WEBHOOK_EVENTS, WEBHOOK_EVENTS, WEBHOOK_LIMITS } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailLists, emailWebhookDeliveries, emailWebhookEndpoints, type EmailDatabaseRow, type EmailWebhookEndpointRow, type supportWebhookDeliveries, type supportWebhookEndpoints } from '../../db/schema.js';
import { apiError, type ApiError } from '../../lib/errors.js';
import { secretHint } from '../../lib/secrets.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { openSecret, sealSecret } from '../secrets.js';
import { recordEmailActivity } from './activity.js';
import { lockEmailDatabase } from './databases.js';
import { forgetIncidents, webhookResumed } from './notices.js';
import { readCursor, writeCursor } from './suppressions.js';
import { AT_PERSONS_REQUEST, EMAIL_WEBHOOKS, TEST_EVENT, type WebhookKind } from './webhook-sender.js';

/**
 * The endpoints of outbound webhooks and their log (Foundations FD-034, Email EM-130 to EM-132): `webhooksOf` for every type of database that has
 * them, and Email's. What they are told is in `webhook-events.ts`, and `webhook-sender.ts` sends it.
 */

/** The tables of both types are read as those of support, which have the columns that both have. */
type Endpoints = typeof supportWebhookEndpoints;
type Deliveries = typeof supportWebhookDeliveries;
type EndpointRow = Omit<Endpoints['$inferSelect'], 'supportDatabaseId'>;
type DeliveryRow = Omit<Deliveries['$inferSelect'], 'conversationId'>;

export type WebhookActivityKind = 'webhook_created' | 'webhook_changed' | 'webhook_secret_rotated' | 'webhook_paused' | 'webhook_resumed' | 'webhook_deleted';
export type WebhookInput = { name: string; url: string; events: string[] };

/** What differs between the types, beside what their sender asks. */
export type WebhookType = Pick<WebhookKind, 'secrets'> & {
  endpoints: Endpoints;
  deliveries: Deliveries;
  /** The column that says whose an endpoint is, and its name in a row. */
  database: { column: PgColumn; field: string };
  events: readonly string[];
  /** Those that nothing causes yet, and what they come with. */
  later: Readonly<Record<string, string>>;
  /** The transaction of whatever is written. */
  inDatabase: <T>(ctx: AppContext, databaseId: string, work: (tx: Db) => Promise<T>) => Promise<T>;
  /** Two that are created at once count one after the other. */
  countAlone: (tx: Db, databaseId: string) => Promise<unknown>;
  tooMany: () => ApiError;
  record: (tx: Db, entry: { databaseId: string; kind: WebhookActivityKind; principal: Principal; subjectId: string; details: Record<string, unknown> }) => Promise<unknown>;
  /** Of the notice that it was disabled. */
  resumed?: (tx: Db, webhook: { id: string; databaseId: string }, userId: string | undefined) => Promise<unknown>;
  deleted?: (tx: Db, webhook: { id: string; databaseId: string }) => Promise<unknown>;
};

const ROTATION_HOURS = 24;

export function webhookView(row: EndpointRow) {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    events: row.events,
    state: row.disabledAt ? ('disabled' as const) : row.pausedAt ? ('paused' as const) : row.failingSince ? ('failing' as const) : ('active' as const),
    pausedAt: row.pausedAt,
    disabledAt: row.disabledAt,
    failingSince: row.failingSince,
    lastDeliveryAt: row.lastDeliveryAt,
    secretHint: row.secretHint,
    previousSecretUntil: row.previousSecretUntil && row.previousSecretUntil > new Date() ? row.previousSecretUntil : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const deliveryView = (row: DeliveryRow) => ({
  id: row.id,
  event: row.event,
  occurredAt: row.occurredAt,
  status: row.status,
  attempts: row.attempts,
  lastAttemptAt: row.lastAttemptAt,
  nextAttemptAt: row.status !== 'pending' ? null : row.nextAttemptAt > row.createdAt ? row.nextAttemptAt : row.createdAt,
  responseStatus: row.responseStatus,
  responseText: row.responseText,
  durationMs: row.durationMs,
  data: row.data,
  createdAt: row.createdAt,
});

// --- What a request says ------------------------------------------------------

const invalid = (path: string, code: string, message: string) => apiError('validation_failed', message, [{ path, code, message }]);

/** The address as it is asked for, so that what is shown and stored is where requests go: `https://a.example\@b.example/` goes to the first. */
function readAddress(ctx: AppContext, url: string): string {
  if (!isWebhookAddress(url)) throw invalid('url', 'invalid_url', 'Give an https:// address, without a user name and without a fragment.');
  const { origin, href } = new URL(url);
  if (isAllowedWebhookOrigin(url, ctx.env.webhookOrigins)) return href;
  throw invalid('url', 'origin_not_allowed', ctx.env.webhookOrigins.length === 0
    ? `This deployment sends webhooks nowhere yet. Ask its operator to add ${origin} to INLET_WEBHOOK_ORIGINS and to restart Inlet.`
    : `${origin} is not among the origins this deployment sends webhooks to. Ask its operator to add it to INLET_WEBHOOK_ORIGINS and to restart Inlet.`);
}

function readEvents({ events: known, later: comes }: WebhookType, events: readonly string[]): string[] {
  if (events.includes(ALL_WEBHOOK_EVENTS)) return [ALL_WEBHOOK_EVENTS];
  for (const [index, event] of events.entries()) {
    const later = Object.hasOwn(comes, event) ? comes[event] : undefined;
    if (later) throw invalid(`events.${index}`, 'not_available_yet', `${event} comes with ${later}, which this version of Inlet does not have.`);
    if (!known.includes(event)) throw invalid(`events.${index}`, 'unknown_event', `There is no event ${event}. The events are ${known.join(', ')}, and * for all.`);
  }
  return known.filter((event) => events.includes(event));
}

// --- Every type's -------------------------------------------------------------

const newSecret = (): string => `whsec_${randomBytes(32).toString('base64url')}`;

export function webhooksOf(type: WebhookType) {
  const { endpoints: e, deliveries: d, secrets } = type;

  /** EM-120: the origin and no more of the address, whose path is often a credential. */
  const record = (tx: Db, databaseId: string, principal: Principal, kind: WebhookActivityKind, row: EndpointRow, details: Record<string, unknown> = {}) =>
    type.record(tx, { databaseId, kind, principal, subjectId: row.id, details: { name: row.name, origin: new URL(row.url).origin, ...details } });

  async function find(db: Db, databaseId: string, webhookId: string, lock = false): Promise<EndpointRow> {
    const query = db.select().from(e).where(and(eq(e.id, webhookId), eq(type.database.column, databaseId)));
    const [row] = await (lock ? query.for('update') : query);
    if (!row) throw apiError('not_found', 'That webhook does not exist.');
    return row;
  }

  const list = (ctx: AppContext, databaseId: string): Promise<EndpointRow[]> => ctx.db.select().from(e).where(eq(type.database.column, databaseId)).orderBy(asc(e.createdAt), asc(e.id));

  /** Under the lock of the endpoint. `work` answers what changes and how it is recorded, or null when it is so already. */
  const change = (ctx: AppContext, databaseId: string, principal: Principal, webhookId: string, work: (tx: Db, before: EndpointRow) => Promise<{ set: Partial<EndpointRow>; kind: WebhookActivityKind; details?: Record<string, unknown> } | null>): Promise<EndpointRow> =>
    type.inDatabase(ctx, databaseId, async (tx) => {
      const before = await find(tx, databaseId, webhookId, true);
      const change = await work(tx, before);
      if (!change) return before;
      const [row] = await tx.update(e).set({ ...change.set, updatedAt: new Date() }).where(eq(e.id, webhookId)).returning();
      await record(tx, databaseId, principal, change.kind, row!, change.details);
      return row!;
    });

  return {
    find, list,

    /** Answers the secret, this once. */
    async create<More extends object>(ctx: AppContext, databaseId: string, principal: Principal, input: WebhookInput & More, check?: (tx: Db) => Promise<void>): Promise<{ row: EndpointRow; secret: string }> {
      const url = readAddress(ctx, input.url);
      const events = readEvents(type, input.events);
      const id = newId('webhookEndpoint');
      const secret = newSecret();
      const secretEncrypted = sealSecret(ctx, secrets.current, id, secret);
      return type.inDatabase(ctx, databaseId, async (tx) => {
        await type.countAlone(tx, databaseId);
        if ((await tx.$count(e, eq(type.database.column, databaseId))) >= WEBHOOK_LIMITS.endpoints) throw type.tooMany();
        await check?.(tx);
        const values = { ...input, id, [type.database.field]: databaseId, url, events, secretEncrypted, secretHint: secretHint(secret), createdBy: actorOf(principal).userId };
        const [row] = await tx.insert(e).values(values as unknown as Endpoints['$inferInsert']).returning();
        await record(tx, databaseId, principal, 'webhook_created', row!, { events });
        return { row: row!, secret };
      });
    },

    /** What waits goes to the new address. A new address starts without the failures of the old one; one that was disabled still waits to be resumed. */
    change<More extends object>(ctx: AppContext, databaseId: string, principal: Principal, webhookId: string, patch: { [K in keyof WebhookInput]?: WebhookInput[K] | undefined } & More, check?: (tx: Db, before: EndpointRow) => Promise<void>): Promise<EndpointRow> {
      const events = patch.events && readEvents(type, patch.events);
      return change(ctx, databaseId, principal, webhookId, async (tx, before) => {
        // The one it has stays, though the operator took its origin off the list since.
        const url = patch.url === undefined || patch.url === before.url ? before.url : readAddress(ctx, patch.url);
        await check?.(tx, before);
        const given: Partial<EndpointRow> = { ...patch, url, ...(events ? { events } : {}) } as Partial<EndpointRow>;
        const set = Object.fromEntries(Object.entries(given).filter(([field, value]) => value !== undefined && JSON.stringify(value) !== JSON.stringify(before[field as keyof EndpointRow])));
        if (Object.keys(set).length === 0) return null;
        return { set: { ...set, ...('url' in set ? { failingSince: null } : {}) }, kind: 'webhook_changed', details: { changed: Object.keys(set), ...(events ? { events } : {}) } };
      });
    },

    /** FD-034: a new secret, shown once; the one it replaces signs beside it for 24 hours. */
    async rotate(ctx: AppContext, databaseId: string, principal: Principal, webhookId: string): Promise<{ row: EndpointRow; secret: string }> {
      const secret = newSecret();
      const secretEncrypted = sealSecret(ctx, secrets.current, webhookId, secret);
      const row = await change(ctx, databaseId, principal, webhookId, async (_tx, before) => {
        // One no key opens any more signs nothing: replacing it is the way out.
        let previous: string | null = null;
        try {
          previous = sealSecret(ctx, secrets.previous, webhookId, openSecret(ctx, secrets.current, webhookId, before.secretEncrypted));
        } catch (error) {
          ctx.log.warn({ err: error, endpointId: webhookId }, 'the secret of an outbound webhook could not be read, and is replaced at once');
        }
        return { set: { secretEncrypted, secretHint: secretHint(secret), previousSecretEncrypted: previous, previousSecretUntil: previous === null ? null : new Date(Date.now() + ROTATION_HOURS * 3_600_000) }, kind: 'webhook_secret_rotated' };
      });
      return { row, secret };
    },

    /** Its events are still queued, and wait. */
    pause: (ctx: AppContext, databaseId: string, principal: Principal, webhookId: string): Promise<EndpointRow> =>
      change(ctx, databaseId, principal, webhookId, async (_tx, before) => (before.pausedAt ? null : { set: { pausedAt: new Date() }, kind: 'webhook_paused' })),

    /** Ends a pause, or what three days of failures did. What waited leaves, the oldest first, and the three days start again. */
    resume: (ctx: AppContext, databaseId: string, principal: Principal, webhookId: string): Promise<EndpointRow> =>
      change(ctx, databaseId, principal, webhookId, async (tx, before) => {
        if (!before.pausedAt && !before.disabledAt) return null;
        await type.resumed?.(tx, { id: webhookId, databaseId }, actorOf(principal).userId ?? undefined);
        return { set: { pausedAt: null, disabledAt: null, failingSince: null }, kind: 'webhook_resumed' };
      }),

    /** At once: nothing more is sent, and its log goes within minutes (`forgetOldDeliveries`). */
    remove: (ctx: AppContext, databaseId: string, principal: Principal, webhookId: string): Promise<void> =>
      type.inDatabase(ctx, databaseId, async (tx) => {
        const row = await find(tx, databaseId, webhookId, true);
        await tx.delete(e).where(eq(e.id, webhookId));
        await type.deleted?.(tx, { id: webhookId, databaseId });
        await record(tx, databaseId, principal, 'webhook_deleted', row);
      }),

    /** The log, newest first. `failed`: those given up after nine attempts, which can be sent again. */
    async deliveries(ctx: AppContext, databaseId: string, webhookId: string, page: { failed: boolean; cursor?: string | undefined; limit: number }) {
      await find(ctx.db, databaseId, webhookId);
      const after = readCursor(page.cursor, 2);
      const rows = await ctx.db
        .select({ row: d, at: sql<string>`${d.createdAt}::text` })
        .from(d)
        .where(and(eq(d.endpointId, webhookId), page.failed ? sql`${d.status} = 'failed'` : undefined, after && sql`(${d.createdAt}, ${d.id}) < (${after[0]}::timestamptz, ${after[1]})`))
        .orderBy(sql`${d.createdAt} desc, ${d.id} desc`)
        .limit(page.limit + 1);
      const shown = rows.slice(0, page.limit);
      const last = shown.at(-1);
      return { deliveries: shown.map(({ row }) => deliveryView(row)), nextCursor: rows.length > page.limit && last ? writeCursor(last.at, last.row.id) : null };
    },

    /** A delivery of its own event, which leaves within a second, even while the endpoint is paused or disabled, and is not tried again. */
    test: (ctx: AppContext, databaseId: string, webhookId: string) =>
      type.inDatabase(ctx, databaseId, async (tx) => {
        await find(tx, databaseId, webhookId);
        const [row] = await tx
          .insert(d)
          .values({ id: newId('webhookDelivery', 16), endpointId: webhookId, event: TEST_EVENT, occurredAt: new Date(), nextAttemptAt: AT_PERSONS_REQUEST, data: { message: 'A test of this webhook. Nothing happened to anybody.' } })
          .returning();
        return deliveryView(row!);
      }),

    /** FD-034: the same delivery with its ID, so that a receiver who has it already drops it. It has its nine attempts again. */
    redeliver: (ctx: AppContext, databaseId: string, webhookId: string, deliveryId: string) =>
      type.inDatabase(ctx, databaseId, async (tx) => {
        await find(tx, databaseId, webhookId);
        const [row] = await tx
          .update(d)
          .set({ attempts: sql`case when ${d.status} = 'pending' then ${d.attempts} else 0 end`, status: 'pending', nextAttemptAt: AT_PERSONS_REQUEST })
          .where(and(eq(d.id, deliveryId), eq(d.endpointId, webhookId)))
          .returning();
        if (!row) throw apiError('not_found', 'That delivery does not exist. Deliveries are kept for 30 days.');
        return deliveryView(row);
      }),
  };
}
export type Webhooks = ReturnType<typeof webhooksOf>;

// --- Email's ------------------------------------------------------------------

export type WebhookFilters = { listIds: string[]; streams: string[]; labels: string[] };

export const emailWebhooks = webhooksOf({
  endpoints: emailWebhookEndpoints as unknown as Endpoints,
  deliveries: emailWebhookDeliveries as unknown as Deliveries,
  database: { column: emailWebhookEndpoints.emailDatabaseId, field: 'emailDatabaseId' },
  secrets: EMAIL_WEBHOOKS.secrets,
  events: WEBHOOK_EVENTS,
  later: LATER_WEBHOOK_EVENTS,
  inDatabase: (ctx, _databaseId, work) => ctx.db.transaction(work),
  countAlone: (tx, databaseId) => lockEmailDatabase(tx, databaseId, 'no key update'),
  tooMany: () => apiError('email_limit_reached', `An email database has at most ${WEBHOOK_LIMITS.endpoints} webhooks. Delete one first.`),
  record: recordEmailActivity,
  resumed: webhookResumed,
  deleted: (tx, { id, databaseId }) => forgetIncidents(tx, databaseId, id),
});

export const emailWebhookView = (row: EndpointRow) => {
  const { listIds, streams, labels } = row as EmailWebhookEndpointRow;
  return { ...webhookView(row), filters: { listIds, streams, labels } };
};

async function assertLists(tx: Db, databaseId: string, listIds: readonly string[]): Promise<void> {
  if (listIds.length === 0) return;
  const found = new Set((await tx.select({ id: emailLists.id }).from(emailLists).where(and(eq(emailLists.emailDatabaseId, databaseId), inArray(emailLists.id, [...listIds])))).map(({ id }) => id));
  const missing = listIds.findIndex((id) => !found.has(id));
  if (missing >= 0) throw invalid(`filters.listIds.${missing}`, 'not_found', `There is no list ${listIds[missing]}.`);
}

export async function createWebhook(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, { filters, ...input }: WebhookInput & { filters: WebhookFilters }) {
  const { row, secret } = await emailWebhooks.create(ctx, database.id, principal, { ...input, ...filters }, (tx) => assertLists(tx, database.id, filters.listIds));
  return { ...emailWebhookView(row), secret };
}

export async function changeWebhook(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, webhookId: string, { filters = {}, ...patch }: { [K in keyof WebhookInput]?: WebhookInput[K] | undefined } & { filters?: { [K in keyof WebhookFilters]?: WebhookFilters[K] | undefined } | undefined }) {
  return emailWebhookView(
    await emailWebhooks.change(ctx, database.id, principal, webhookId, { ...patch, ...filters }, async (tx, before) => {
      const { listIds } = before as EmailWebhookEndpointRow;
      if (filters.listIds) await assertLists(tx, database.id, filters.listIds.filter((id) => !listIds.includes(id)));
    }),
  );
}
