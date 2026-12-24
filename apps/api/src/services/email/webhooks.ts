import { randomBytes } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { isAllowedWebhookOrigin, newId } from '@inlet/shared';
import { ALL_WEBHOOK_EVENTS, isWebhookAddress, LATER_WEBHOOK_EVENTS, WEBHOOK_EVENTS, WEBHOOK_LIMITS } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailLists, emailWebhookDeliveries, emailWebhookEndpoints, type EmailDatabaseRow, type EmailWebhookDeliveryRow, type EmailWebhookEndpointRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { secretHint } from '../../lib/secrets.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { openSecret, sealSecret } from '../secrets.js';
import { recordEmailActivity, type EmailActivityKind } from './activity.js';
import { lockEmailDatabase } from './databases.js';
import { forgetIncidents, webhookResumed } from './notices.js';
import { readCursor, writeCursor } from './suppressions.js';
import { AT_PERSONS_REQUEST, TEST_EVENT } from './webhook-sender.js';

/** The endpoints of outbound webhooks and their log (Foundations FD-034, Email EM-130 to EM-132). What they are told is in `webhook-events.ts`, and `webhook-sender.ts` sends it. */

export type WebhookFilters = { listIds: string[]; streams: string[]; labels: string[] };
export type WebhookInput = { name: string; url: string; events: string[]; filters: WebhookFilters };

const ROTATION_HOURS = 24;

const e = emailWebhookEndpoints;
const d = emailWebhookDeliveries;

export function webhookView(row: EmailWebhookEndpointRow) {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    events: row.events,
    filters: { listIds: row.listIds, streams: row.streams, labels: row.labels },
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

const deliveryView = (row: EmailWebhookDeliveryRow) => ({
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

export async function findWebhook(db: Db, databaseId: string, webhookId: string, lock = false): Promise<EmailWebhookEndpointRow> {
  const query = db.select().from(e).where(and(eq(e.id, webhookId), eq(e.emailDatabaseId, databaseId)));
  const [row] = await (lock ? query.for('update') : query);
  if (!row) throw apiError('not_found', 'That webhook does not exist.');
  return row;
}

export const listWebhooks = async (ctx: AppContext, databaseId: string) => (await ctx.db.select().from(e).where(eq(e.emailDatabaseId, databaseId)).orderBy(asc(e.createdAt), asc(e.id))).map(webhookView);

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

function readEvents(events: readonly string[]): string[] {
  if (events.includes(ALL_WEBHOOK_EVENTS)) return [ALL_WEBHOOK_EVENTS];
  for (const [index, event] of events.entries()) {
    const later = Object.hasOwn(LATER_WEBHOOK_EVENTS, event) ? LATER_WEBHOOK_EVENTS[event] : undefined;
    if (later) throw invalid(`events.${index}`, 'not_available_yet', `${event} comes with ${later}, which this version of Inlet does not have.`);
    if (!(WEBHOOK_EVENTS as readonly string[]).includes(event)) throw invalid(`events.${index}`, 'unknown_event', `There is no event ${event}. The events are ${WEBHOOK_EVENTS.join(', ')}, and * for all.`);
  }
  return WEBHOOK_EVENTS.filter((event) => events.includes(event));
}

async function assertLists(tx: Db, databaseId: string, listIds: readonly string[]): Promise<void> {
  if (listIds.length === 0) return;
  const found = new Set((await tx.select({ id: emailLists.id }).from(emailLists).where(and(eq(emailLists.emailDatabaseId, databaseId), inArray(emailLists.id, [...listIds])))).map(({ id }) => id));
  const missing = listIds.findIndex((id) => !found.has(id));
  if (missing >= 0) throw invalid(`filters.listIds.${missing}`, 'not_found', `There is no list ${listIds[missing]}.`);
}

// --- Changes ------------------------------------------------------------------

const newSecret = (): string => `whsec_${randomBytes(32).toString('base64url')}`;

/** EM-120: the origin and no more of the address, whose path is often a credential. */
const record = (tx: Db, principal: Principal, kind: EmailActivityKind, row: Pick<EmailWebhookEndpointRow, 'id' | 'name' | 'url' | 'emailDatabaseId'>, details: Record<string, unknown> = {}) =>
  recordEmailActivity(tx, { databaseId: row.emailDatabaseId, kind, principal, subjectId: row.id, details: { name: row.name, origin: new URL(row.url).origin, ...details } });

/** Answers the secret, this once. */
export async function createWebhook(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, input: WebhookInput) {
  const url = readAddress(ctx, input.url);
  const events = readEvents(input.events);
  const id = newId('webhookEndpoint');
  const secret = newSecret();
  const secretEncrypted = sealSecret(ctx, 'webhookSecret', id, secret);
  const row = await ctx.db.transaction(async (tx) => {
    // Two requests at once count one after the other.
    await lockEmailDatabase(tx, database.id, 'no key update');
    if ((await tx.$count(e, eq(e.emailDatabaseId, database.id))) >= WEBHOOK_LIMITS.endpoints) throw apiError('email_limit_reached', `An email database has at most ${WEBHOOK_LIMITS.endpoints} webhooks. Delete one first.`);
    await assertLists(tx, database.id, input.filters.listIds);
    const [created] = await tx
      .insert(e)
      .values({ id, emailDatabaseId: database.id, name: input.name, url, events, ...input.filters, secretEncrypted, secretHint: secretHint(secret), createdBy: actorOf(principal).userId })
      .returning();
    await record(tx, principal, 'webhook_created', created!, { events });
    return created!;
  });
  return { ...webhookView(row), secret };
}

/** What waits goes to the new address. A new address starts without the failures of the old one; one that was disabled still waits for `resumeWebhook`. */
export async function changeWebhook(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, webhookId: string, patch: Partial<Omit<WebhookInput, 'filters'>> & { filters?: Partial<WebhookFilters> | undefined }) {
  const { filters = {}, ...rest } = patch;
  const events = rest.events && readEvents(rest.events);
  return ctx.db.transaction(async (tx) => {
    const before = await findWebhook(tx, database.id, webhookId, true);
    // The one it has stays, though the operator took its origin off the list since.
    const url = rest.url === undefined || rest.url === before.url ? before.url : readAddress(ctx, rest.url);
    if (filters.listIds) await assertLists(tx, database.id, filters.listIds.filter((id) => !before.listIds.includes(id)));
    const given: Partial<EmailWebhookEndpointRow> = { ...rest, url, ...filters, ...(events ? { events } : {}) };
    const set = Object.fromEntries(Object.entries(given).filter(([field, value]) => value !== undefined && JSON.stringify(value) !== JSON.stringify(before[field as keyof EmailWebhookEndpointRow])));
    if (Object.keys(set).length === 0) return webhookView(before);
    const [row] = await tx.update(e).set({ ...set, ...('url' in set ? { failingSince: null } : {}), updatedAt: new Date() }).where(eq(e.id, webhookId)).returning();
    await record(tx, principal, 'webhook_changed', row!, { changed: Object.keys(set), ...(events ? { events } : {}) });
    return webhookView(row!);
  });
}

/** FD-034: a new secret, shown once; the one it replaces signs beside it for 24 hours. */
export async function rotateWebhookSecret(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, webhookId: string) {
  const secret = newSecret();
  const secretEncrypted = sealSecret(ctx, 'webhookSecret', webhookId, secret);
  return ctx.db.transaction(async (tx) => {
    const before = await findWebhook(tx, database.id, webhookId, true);
    // One no key opens any more signs nothing: replacing it is the way out.
    let previous: string | null = null;
    try {
      previous = sealSecret(ctx, 'webhookPreviousSecret', webhookId, openSecret(ctx, 'webhookSecret', webhookId, before.secretEncrypted));
    } catch (error) {
      ctx.log.warn({ err: error, endpointId: webhookId }, 'the secret of an outbound webhook could not be read, and is replaced at once');
    }
    const [row] = await tx
      .update(e)
      .set({ secretEncrypted, secretHint: secretHint(secret), previousSecretEncrypted: previous, previousSecretUntil: previous === null ? null : new Date(Date.now() + ROTATION_HOURS * 3_600_000), updatedAt: new Date() })
      .where(eq(e.id, webhookId))
      .returning();
    await record(tx, principal, 'webhook_secret_rotated', row!);
    return { ...webhookView(row!), secret };
  });
}

/** Its events are still queued, and wait. */
export async function pauseWebhook(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, webhookId: string) {
  return ctx.db.transaction(async (tx) => {
    const before = await findWebhook(tx, database.id, webhookId, true);
    if (before.pausedAt) return webhookView(before);
    const [row] = await tx.update(e).set({ pausedAt: new Date(), updatedAt: new Date() }).where(eq(e.id, webhookId)).returning();
    await record(tx, principal, 'webhook_paused', row!);
    return webhookView(row!);
  });
}

/** Ends a pause, or what three days of failures did. What waited leaves, the oldest first, and the three days start again. */
export async function resumeWebhook(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, webhookId: string) {
  return ctx.db.transaction(async (tx) => {
    const before = await findWebhook(tx, database.id, webhookId, true);
    if (!before.pausedAt && !before.disabledAt) return webhookView(before);
    const [row] = await tx.update(e).set({ pausedAt: null, disabledAt: null, failingSince: null, updatedAt: new Date() }).where(eq(e.id, webhookId)).returning();
    await webhookResumed(tx, { id: webhookId, databaseId: database.id }, actorOf(principal).userId ?? undefined);
    await record(tx, principal, 'webhook_resumed', row!);
    return webhookView(row!);
  });
}

/** At once: nothing more is sent, and its log goes within minutes (`forgetOldDeliveries`). */
export async function deleteWebhook(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, webhookId: string): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    const row = await findWebhook(tx, database.id, webhookId, true);
    await tx.delete(e).where(eq(e.id, webhookId));
    await forgetIncidents(tx, database.id, webhookId);
    await record(tx, principal, 'webhook_deleted', row);
  });
}

// --- The log ------------------------------------------------------------------

/** Newest first. `failed`: those given up after nine attempts, which can be sent again. */
export async function listDeliveries(ctx: AppContext, databaseId: string, webhookId: string, page: { failed: boolean; cursor?: string | undefined; limit: number }) {
  await findWebhook(ctx.db, databaseId, webhookId);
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
}

/** A delivery of its own event, which leaves within a second, even while the endpoint is paused or disabled, and is not tried again. */
export async function testWebhook(ctx: AppContext, databaseId: string, webhookId: string) {
  await findWebhook(ctx.db, databaseId, webhookId);
  const [row] = await ctx.db
    .insert(d)
    .values({ id: newId('webhookDelivery', 16), endpointId: webhookId, event: TEST_EVENT, occurredAt: new Date(), nextAttemptAt: AT_PERSONS_REQUEST, data: { message: 'A test of this webhook. Nothing happened to anybody.' } })
    .returning();
  return deliveryView(row!);
}

/** FD-034: the same delivery with its ID, so that a receiver who has it already drops it. It has its nine attempts again. */
export async function redeliver(ctx: AppContext, databaseId: string, webhookId: string, deliveryId: string) {
  await findWebhook(ctx.db, databaseId, webhookId);
  const [row] = await ctx.db
    .update(d)
    .set({ attempts: sql`case when ${d.status} = 'pending' then ${d.attempts} else 0 end`, status: 'pending', nextAttemptAt: AT_PERSONS_REQUEST })
    .where(and(eq(d.id, deliveryId), eq(d.endpointId, webhookId)))
    .returning();
  if (!row) throw apiError('not_found', 'That delivery does not exist. Deliveries are kept for 30 days.');
  return deliveryView(row);
}
