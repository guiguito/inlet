import { and, eq, inArray, sql } from 'drizzle-orm';
import { RENDERER_VERSION } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { emailConnections, emailMessages, emailSendBatches, type EmailSendBatchRow } from '../../db/schema.js';
import { quietEnds } from './cap.js';
import { gateOf } from './connection-state.js';
import { lockEmailDatabase } from './databases.js';
import { breathe, countUsage, filesOf, mayRepeat, readLane, type Batch, type LaneView } from './delivery.js';
import { deliveryTimings } from './delivery-timings.js';
import { releasedSql } from './hold.js';
import { loadAttachments, messageContent, readSources, renderOutgoing, requestHash, sourcedOutgoing } from './outgoing.js';
import { isSimulated } from './provider-clients.js';
import type { Capabilities, OutgoingMessage, Outcome } from './providers/contract.js';
import { backToQueue, lockMessages, writeMessages, type MessageFacts } from './states.js';
import { refusalsFor } from './suppressions.js';

/**
 * EM-224: what becomes of an attempt nobody answered, because the call failed, or because the process
 * ended before the answer was written. Its messages are `unknown`: they may have left.
 *
 * What the provider promises decides, and is read from the capability record alone. With an idempotency
 * key the same request goes again under the same key, and the provider sends nothing twice. Without one,
 * or once the key is of no more use, the messages wait for an event, and stay `unknown`. A critical
 * message alone is sent once more, because a missing security alert is worse than a second one.
 */

/** A repeat never begins this close to the end of a key's life. */
const KEY_MARGIN_MS = 10 * 60_000;

const keyEnds = (batch: { firstAttemptAt: Date }, record: Capabilities): number => batch.firstAttemptAt.getTime() + (record.idempotency?.hours ?? 0) * 3_600_000 - KEY_MARGIN_MS;

/** When to look at a doubtful batch again. */
export function nextResolution(batch: { idempotencyKey: string | null; firstAttemptAt: Date; attempts: number }, record: Capabilities, outcomes: readonly Outcome[], now: Date): Date {
  const age = now.getTime() - batch.firstAttemptAt.getTime();
  if (batch.idempotencyKey === null || !record.idempotency) return new Date(Math.max(now.getTime(), batch.firstAttemptAt.getTime() + deliveryTimings.criticalAfterMs));
  const asked = Math.max(0, ...outcomes.map((one) => (one.outcome === 'retry' ? (one.afterMs ?? 0) : one.outcome === 'pause' && one.until ? one.until.getTime() - now.getTime() : 0)));
  const wait = age < deliveryTimings.repeatForMs ? Math.min(5 * 60_000, deliveryTimings.firstRepeatMs * 2 ** Math.min(batch.attempts - 1, 10)) * (1 - Math.random() / 4) : deliveryTimings.repeatForMs;
  return new Date(Math.min(keyEnds(batch, record), now.getTime() + Math.max(asked, wait)));
}

/**
 * EM-224, EM-225: messages whose worker is gone. Without a recorded attempt they never left and go back.
 * With one, their batch is in doubt.
 */
export async function expireLeases(ctx: AppContext): Promise<void> {
  const found = await ctx.db.execute<{ id: string; database: string; batch: string | null }>(sql`
    select m.id, m.email_database_id as database, m.batch_id as batch from email_messages m join email_databases d on d.id = m.email_database_id
    where m.state = 'sending' and m.lease_expires_at < now() order by m.lease_expires_at limit 1000`);
  const byDatabase = new Map<string, string[]>();
  for (const { id, database } of found.rows) byDatabase.set(database, [...(byDatabase.get(database) ?? []), id]);
  for (const [databaseId, ids] of byDatabase) {
    const back = ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, databaseId);
      const ended = (await lockMessages(tx, ids)).filter((message) => message.state === 'sending' && message.leaseExpiresAt !== null && message.leaseExpiresAt.getTime() < Date.now());
      const batches = [...new Set(ended.flatMap(({ batchId }) => (batchId === null ? [] : [batchId])))].sort();
      if (batches.length > 0) await tx.update(emailSendBatches).set({ outcome: 'unknown', resolveAt: new Date() }).where(inArray(emailSendBatches.id, batches));
      await writeMessages(tx, ended.map((before) => ({ before, patch: before.batchId === null ? backToQueue(before) : { state: 'unknown' as const, leaseExpiresAt: null, diagnostic: 'Inlet stopped before the provider’s answer was recorded.' } })));
    });
    // One email database that cannot be written, or was just deleted, does not stop the queue of the others.
    await back.catch((error: unknown) => ctx.log.error({ err: error }, 'messages whose lease has ended could not be taken back, they are tried again'));
  }
}

/** Looks at the batches whose time has come, and answers how many. `repeat` makes the call of one that goes again. */
export async function resolveDueBatches(ctx: AppContext, repeat: (batch: Batch, view: LaneView) => void, stopping: () => boolean): Promise<number> {
  const due = await ctx.db.transaction(async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`
      select b.id from email_send_batches b join email_databases d on d.id = b.email_database_id
      where b.resolve_at <= now() and ${releasedSql(ctx.env.INLET_EMAIL_HOLD)} order by b.resolve_at limit 50 for update of b skip locked`);
    const ids = rows.rows.map(({ id }) => id);
    if (ids.length === 0) return [];
    // Out of sight of another worker while this one looks; if it dies, they are due again.
    return tx.update(emailSendBatches).set({ resolveAt: new Date(Date.now() + deliveryTimings.leaseMs) }).where(inArray(emailSendBatches.id, ids)).returning();
  });
  for (const batch of due.sort((a, b) => a.firstAttemptAt.getTime() - b.firstAttemptAt.getTime())) {
    if (stopping()) break;
    await resolve(ctx, batch, repeat).catch((error: unknown) => ctx.log.error({ err: error, batchId: batch.id }, 'a doubtful batch could not be resolved, it is tried again'));
  }
  return due.length;
}

async function resolve(ctx: AppContext, batch: EmailSendBatchRow, repeat: (batch: Batch, view: LaneView) => void): Promise<void> {
  // One that has gone out again in another batch, or is deleted, is no longer a member.
  const members = (await ctx.db.select().from(emailMessages).where(inArray(emailMessages.id, batch.messageIds))).filter(({ batchId }) => batchId === batch.id);
  if (!members.some(({ state }) => state === 'unknown')) {
    await ctx.db.update(emailSendBatches).set({ resolveAt: null }).where(eq(emailSendBatches.id, batch.id));
    return;
  }
  const view = await readLane(ctx.db, batch.connectionId);
  const now = Date.now();
  if (batch.idempotencyKey === null || !view?.record.idempotency || now >= keyEnds(batch, view.record)) return withoutKey(ctx, batch);
  const again = await ctx.db.transaction((tx) => mayRepeat(tx, members));
  if (again === 'never') return withoutKey(ctx, batch);
  if (gateOf(view.connection) === 'closed' || again === 'later') {
    // EM-224: not while the connection is paused, nor the sending.
    const until = Math.min(keyEnds(batch, view.record), Math.max(now + 60_000, view.connection.pausedUntil?.getTime() ?? 0));
    await ctx.db.update(emailSendBatches).set({ resolveAt: new Date(until) }).where(eq(emailSendBatches.id, batch.id));
    return;
  }
  // Every member must be there, and may be written to if fifteen minutes have passed: the request is all of them or it is another.
  if (members.length !== batch.messageIds.length) return withoutKey(ctx, batch);
  if (now - batch.firstAttemptAt.getTime() >= deliveryTimings.repeatForMs && (await refusalsFor(ctx.db, view.database, members)).some((refusal) => refusal !== null)) return withoutKey(ctx, batch);
  if (now - batch.firstAttemptAt.getTime() >= deliveryTimings.repeatForMs) {
    // EM-621: it is delayed and not dropped, for as long as the key lasts. The cap was asked at the first attempt, and counts it since.
    const ends = [...(await quietEnds(ctx.db, view.database, members, new Date(now))).values()].map((end) => end.getTime());
    if (ends.length > 0) {
      await ctx.db.update(emailSendBatches).set({ resolveAt: new Date(Math.min(keyEnds(batch, view.record), Math.max(...ends))) }).where(eq(emailSendBatches.id, batch.id));
      return;
    }
  }
  const messages = await rebuild(ctx, view, batch, members);
  if (!messages) return withoutKey(ctx, batch);

  const attempts = batch.attempts + 1;
  const begun = await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, batch.emailDatabaseId);
    if ((await mayRepeat(tx, members)) !== 'yes') return false;
    const [connection] = await tx.select().from(emailConnections).where(eq(emailConnections.id, batch.connectionId)).for('no key update');
    if (!connection || gateOf(connection) === 'closed') return false;
    const held = await lockMessages(tx, batch.messageIds);
    const open = held.filter((message) => message.batchId === batch.id && message.state === 'unknown');
    // EM-146: a member erased since the batch was rebuilt. It is looked at again, and is then another request.
    if (open.length === 0 || held.length !== batch.messageIds.length || held.some(({ addressRemoved }) => addressRemoved)) return false;
    const at = new Date();
    await tx.update(emailSendBatches).set({ attempts, lastAttemptAt: at, outcome: null, resolveAt: null }).where(eq(emailSendBatches.id, batch.id));
    await countUsage(tx, batch.connectionId, view.record, batch.messageIds.length);
    await writeMessages(tx, open.map((before) => ({ before, patch: { state: 'sending' as const, attempts: before.attempts + 1, lastAttemptAt: at, leaseExpiresAt: new Date(at.getTime() + deliveryTimings.leaseMs) } })));
    return true;
  });
  if (begun) repeat({ id: batch.id, idempotencyKey: batch.idempotencyKey, messages, senderDomain: members[0]!.senderDomain, firstAttemptAt: batch.firstAttemptAt, attempts, repeat: true, fileBytes: filesOf(messages) }, view);
  else await ctx.db.update(emailSendBatches).set({ resolveAt: new Date(now + 60_000) }).where(and(eq(emailSendBatches.id, batch.id), eq(emailSendBatches.attempts, batch.attempts)));
}

/** EM-222: the same bytes, or null: another renderer, a member erased or without its content, another hash. */
async function rebuild(ctx: AppContext, view: LaneView, batch: EmailSendBatchRow, members: (typeof emailMessages.$inferSelect)[]): Promise<OutgoingMessage[] | null> {
  const { request } = batch;
  if (request.renderer !== RENDERER_VERSION) return null;
  const sourced = await readSources(ctx, members);
  const { files, missing, unread, crowded } = await loadAttachments(ctx, batch.messageIds, undefined, sourced.said);
  if (sourced.unread.length > 0) throw new Error('What a message of a batch in doubt says could not be read.');
  if (unread.length + crowded.length > 0) throw new Error('The attachments of a batch in doubt could not be read.');
  if (missing.size > 0) return null;
  const messages: OutgoingMessage[] = [];
  for (const [position, id] of batch.messageIds.entries()) {
    const member = members.find((one) => one.id === id);
    const own = sourced.said.get(id);
    const content = own ?? (own === null ? null : member && (await messageContent(ctx.db, member)));
    const counting = request.messages[position];
    if (!member || !content || !counting) return null;
    const rendered = 'files' in content ? sourcedOutgoing(member, content, files.get(id) ?? []) : renderOutgoing(view.database, member, content, files.get(id) ?? [], request.linkBase, { granted: false, simulated: isSimulated(view.connection), counting });
    if (!rendered.ok) return null;
    messages.push(rendered.outgoing.message);
    if (position % 10 === 9) await breathe();
  }
  return requestHash(messages) === batch.requestHash ? messages : null;
}

/** No key, or none that can be used any more. */
async function withoutKey(ctx: AppContext, batch: EmailSendBatchRow): Promise<void> {
  const now = Date.now();
  const first = batch.firstAttemptAt.getTime();
  await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, batch.emailDatabaseId);
    const open = (await lockMessages(tx, batch.messageIds)).filter((message) => message.batchId === batch.id && message.state === 'unknown');
    // One whose content went with its 24 hours (EM-078) has nothing left to send.
    const again = open.filter((message) => message.critical && message.stream === 'transactional' && message.repeatedAt === null && message.contentRemovedAt === null);
    const due = now >= first + deliveryTimings.criticalAfterMs;
    const resolveAt = again.length > 0 && !due ? first + deliveryTimings.criticalAfterMs : open.length > (due ? again.length : 0) && now < first + deliveryTimings.eventWaitMs ? first + deliveryTimings.eventWaitMs : null;
    await tx.update(emailSendBatches).set({ idempotencyKey: null, outcome: 'unknown', resolveAt: resolveAt === null ? null : new Date(resolveAt) }).where(eq(emailSendBatches.id, batch.id));
    if (due) await writeMessages(tx, again.map((before: MessageFacts) => ({ before, patch: { ...backToQueue(before, new Date()), repeatedAt: new Date(), sendAlone: true } })));
  });
}
