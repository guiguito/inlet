import { and, asc, eq, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';
import { languageDirection, normalizeAddress, renderTemplate } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailConnections, emailContacts, emailMessageEvents, emailMessages, emailSendings, type EmailDatabaseRow, type EmailMessageRow } from '../../db/schema.js';
import { listAttachments } from './attachments.js';
import { gateOf, pausedDomains } from './connection-state.js';
import { contentInvalid } from './content.js';
import { addDays } from '../analytics-query.js';
import { listAssignments } from './connections.js';
import { dayStart, today } from './days.js';
import { quotaLeft, quotaRenewal } from './delivery.js';
import { messageNotFound } from './messages.js';
import { isHeld } from './hold.js';
import { inertLinks, linksOfSources, messageContent } from './outgoing.js';
import { bulkObstacles, capabilitiesOf } from './provider-clients.js';
import { heldSendings } from './sending-states.js';
import { readCursor, writeCursor } from './suppressions.js';
import { warmupFull } from './warmup-gate.js';
import { othersWaitSql } from './waves.js';

/** The message log (EM-090 to EM-094). */

export type MessageFilter = {
  address?: string | undefined;
  userId?: string | undefined;
  messageId?: string | undefined;
  providerMessageId?: string | undefined;
  contactId?: string | undefined;
  sendingId?: string | undefined;
  stream?: EmailMessageRow['stream'] | undefined;
  state?: EmailMessageRow['state'] | undefined;
  label?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
};

/** Everything but the content and the values, which are read by themselves (EM-094). */
const COLUMNS = {
  id: emailMessages.id, address: emailMessages.address, addressRemoved: emailMessages.addressRemoved, recipientName: emailMessages.recipientName, contactId: emailMessages.contactId, sendingKind: emailMessages.sendingKind, sendingId: emailMessages.sendingId,
  stream: emailMessages.stream, listId: emailMessages.listId, labels: emailMessages.labels, critical: emailMessages.critical, language: emailMessages.language, variant: emailMessages.variant, place: emailMessages.place, templateId: emailMessages.templateId, templateVersion: emailMessages.templateVersion,
  subject: emailMessages.subject, storeContent: emailMessages.storeContent, contentRemovedAt: emailMessages.contentRemovedAt, senderId: emailMessages.senderId, senderDomain: emailMessages.senderDomain, resendOf: emailMessages.resendOf, connectionId: emailMessages.connectionId,
  onTestConnection: emailMessages.onTestConnection, state: emailMessages.state, stateReason: emailMessages.stateReason, stateAt: emailMessages.stateAt, waitReason: emailMessages.waitReason, notBefore: emailMessages.notBefore, scheduledAt: emailMessages.scheduledAt, diagnostic: emailMessages.diagnostic,
  attempts: emailMessages.attempts, lastAttemptAt: emailMessages.lastAttemptAt, providerMessageId: emailMessages.providerMessageId, acceptedAt: emailMessages.acceptedAt, deliveredAt: emailMessages.deliveredAt, bouncedAt: emailMessages.bouncedAt, bounceClass: emailMessages.bounceClass,
  complainedAt: emailMessages.complainedAt, firstOpenedAt: emailMessages.firstOpenedAt, firstClickedAt: emailMessages.firstClickedAt, unsubscribedAt: emailMessages.unsubscribedAt, createdAt: emailMessages.createdAt, causedByUserId: emailMessages.causedByUserId, causedByCredentialId: emailMessages.causedByCredentialId,
};
type LogRow = Pick<EmailMessageRow, keyof typeof COLUMNS>;

export type WaitingFor = { reason: 'hold' | 'schedule' | 'retry' | 'warmup' | 'connection' | 'domain' | 'quota' | 'turn' | 'person' | 'sending' | 'wave' | 'winner' | 'quiet_hours'; until: Date | null };

/** What the queue is waiting for, read once for a page of messages. */
async function waits(ctx: AppContext, database: EmailDatabaseRow, rows: readonly LogRow[]): Promise<(row: LogRow) => WaitingFor | null> {
  if (!rows.some(({ state }) => state === 'queued' || state === 'pending')) return () => null;
  const assignments = await listAssignments(ctx.db, database.id);
  const connections = await ctx.db.select().from(emailConnections).where(eq(emailConnections.emailDatabaseId, database.id));
  const paused = new Map(await Promise.all(connections.map(async ({ id }) => [id, await pausedDomains(ctx.db, id)] as const)));
  const warming = new Map(await Promise.all(connections.map(async ({ id }) => [id, await warmupFull(ctx.db, id, database.timezone)] as const)));
  const passedOver = new Set(await heldSendings(ctx.db, database.id));
  const testing = new Map((await ctx.db.execute<{ id: string; size: number }>(sql`
    select s.id, s.test_size as size from email_sendings s where s.id = any(${sql.param([...new Set(rows.flatMap(({ state, sendingId }) => (state === 'pending' && sendingId !== null ? [sendingId] : [])))])}::text[]) and ${othersWaitSql()}`)).rows.map(({ id, size }) => [id, size]));
  const now = new Date();
  const nextDay = dayStart(addDays(today(database, now.getTime()), 1), database.timezone);
  return (row) => {
    // Email Campaigns A.2: the latest of what holds it, and its page says which.
    if (isHeld(ctx, database) && (row.state === 'pending' || row.state === 'queued')) return { reason: 'hold', until: null };
    if (row.state !== 'pending' && row.state !== 'queued') return null;
    // EM-229: its issue or campaign is paused, held or being stopped.
    if (row.sendingId !== null && passedOver.has(row.sendingId)) return { reason: 'sending', until: null };
    if (row.state === 'pending' && row.place > (testing.get(row.sendingId ?? '') ?? Infinity)) return { reason: 'winner', until: null };
    if (row.state === 'pending') return { reason: row.sendingKind === 'issue' || row.sendingKind === 'campaign' ? 'wave' : 'person', until: null };
    if (row.notBefore > now) return { reason: row.waitReason === 'retry' || row.waitReason === 'quiet_hours' ? row.waitReason : 'schedule', until: row.notBefore };
    const connection = connections.find(({ id }) => id === (row.connectionId ?? assignments.find(({ stream }) => stream === row.stream)?.connectionId));
    if (!connection || gateOf(connection) === 'closed') return { reason: 'connection', until: connection?.pausedUntil ?? null };
    const record = capabilitiesOf(connection);
    // It cannot carry this stream, which its page says why (`transactionalOnly`).
    if (row.stream !== 'transactional' && bulkObstacles(record).length > 0) return { reason: 'connection', until: null };
    const { until, bulkPaused } = paused.get(connection.id)!;
    if (until.has(row.senderDomain)) return { reason: 'domain', until: until.get(row.senderDomain)! };
    if (row.stream !== 'transactional' && bulkPaused.includes(row.senderDomain)) return { reason: 'domain', until: null };
    // EM-215: whether the provider tracks it has not been read yet.
    if (row.stream !== 'transactional' && record.tracking.offFor?.includes(row.senderDomain) === false) return { reason: 'domain', until: connection.nextCheckAt };
    if (row.stream !== 'transactional' && warming.get(connection.id)!.includes(row.senderDomain)) return { reason: 'warmup', until: nextDay };
    if (quotaLeft(connection, record, row.stream !== 'transactional') <= 0) return { reason: 'quota', until: quotaRenewal(connection, record) };
    return { reason: 'turn', until: null };
  };
}

/** The names of the issues and campaigns that these messages are of. */
async function sendingNames(db: Db, rows: readonly LogRow[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap(({ sendingKind, sendingId }) => (sendingId !== null && (sendingKind === 'issue' || sendingKind === 'campaign') ? [sendingId] : [])))];
  return new Map(ids.length === 0 ? [] : (await db.select({ id: emailSendings.id, name: emailSendings.name }).from(emailSendings).where(inArray(emailSendings.id, ids))).map(({ id, name }) => [id, name]));
}

const view = (row: LogRow, waitingFor: WaitingFor | null, names: Map<string, string>, links: Awaited<ReturnType<typeof linksOfSources>>) => {
  const { waitReason, notBefore, address, addressRemoved, causedByUserId, causedByCredentialId, onTestConnection, stateReason, ...rest } = row;
  return {
    ...rest,
    to: address,
    recipientDeleted: addressRemoved,
    reason: stateReason,
    test: onTestConnection || row.sendingKind === 'test' || row.sendingKind === 'diagnostic',
    waitingFor,
    sendingName: names.get(row.sendingId ?? '') ?? null,
    conversation: links.get(row.id) ?? null,
    causedBy: causedByUserId ? { kind: 'user' as const, id: causedByUserId } : causedByCredentialId ? { kind: 'key' as const, id: causedByCredentialId } : null,
  };
};

/**
 * EM-090: newest first. A search by address, user ID, message ID or provider ID compares it whole, by its
 * index. An address is searched as it was written to: a message keeps it when its contact moves.
 */
export async function searchMessages(ctx: AppContext, database: EmailDatabaseRow, filter: MessageFilter, page: { cursor?: string | undefined; limit: number }) {
  const m = emailMessages;
  const where: (SQL | undefined)[] = [eq(m.emailDatabaseId, database.id)];
  if (filter.address !== undefined) where.push(eq(m.addressNormalized, normalizeAddress(filter.address)?.key ?? filter.address.trim().toLowerCase()));
  if (filter.userId !== undefined) where.push(sql`${m.contactId} = (select ${emailContacts.id} from ${emailContacts} where ${emailContacts.emailDatabaseId} = ${database.id} and ${emailContacts.userId} = ${filter.userId})`);
  if (filter.contactId !== undefined) where.push(eq(m.contactId, filter.contactId));
  if (filter.messageId !== undefined) where.push(eq(m.id, filter.messageId));
  if (filter.providerMessageId !== undefined) where.push(eq(m.providerMessageId, filter.providerMessageId));
  if (filter.sendingId !== undefined) where.push(eq(m.sendingId, filter.sendingId));
  if (filter.stream !== undefined) where.push(eq(m.stream, filter.stream), filter.stream === 'transactional' ? undefined : sql`${m.stream} <> 'transactional'`);
  // The literals let the planner see that the predicate of the partial index holds.
  if (filter.state !== undefined) where.push(sql`${m.state} = ${sql.raw(`'${filter.state}'`)}`);
  if (filter.label !== undefined) where.push(sql`${m.labels} @> array[${filter.label}]::text[] and ${m.labels} <> '{}'`);
  if (filter.from) where.push(gte(m.createdAt, filter.from));
  if (filter.to) where.push(lt(m.createdAt, filter.to));
  const after = readCursor(page.cursor, 2);
  if (after) where.push(sql`(${m.createdAt}, ${m.id}) < (${after[0]}::timestamptz, ${after[1]})`);
  const rows = await ctx.db.select({ row: COLUMNS, at: sql<string>`${m.createdAt}::text` }).from(m).where(and(...where)).orderBy(sql`${m.createdAt} desc, ${m.id} desc`).limit(page.limit + 1);
  const shown = rows.slice(0, page.limit);
  const last = shown.at(-1);
  const waiting = await waits(ctx, database, shown.map(({ row }) => row));
  const names = await sendingNames(ctx.db, shown.map(({ row }) => row));
  const links = await linksOfSources(ctx.db, shown.map(({ row }) => row));
  return { messages: shown.map(({ row }) => view(row, waiting(row), names, links)), nextCursor: rows.length > page.limit && last ? writeCursor(last.at, last.row.id) : null };
}

async function find(db: Db, databaseId: string, messageId: string): Promise<LogRow> {
  const [row] = await db.select(COLUMNS).from(emailMessages).where(and(eq(emailMessages.id, messageId), eq(emailMessages.emailDatabaseId, databaseId)));
  if (!row) throw messageNotFound();
  return row;
}

/** EM-092: a message with its history. Its content is asked for by itself, since opening it is reading a person's mail. */
export async function readMessage(ctx: AppContext, database: EmailDatabaseRow, messageId: string) {
  const row = await find(ctx.db, database.id, messageId);
  const [waiting, events, attachments] = await Promise.all([waits(ctx, database, [row]), messageEvents(ctx.db, database.id, messageId), listAttachments(ctx.db, messageId)]);
  return { ...view(row, waiting(row), await sendingNames(ctx.db, [row]), await linksOfSources(ctx.db, [row])), attachments, events };
}

export async function readMessageEvents(ctx: AppContext, database: EmailDatabaseRow, messageId: string) {
  await find(ctx.db, database.id, messageId);
  return messageEvents(ctx.db, database.id, messageId);
}

const messageEvents = (db: Db, databaseId: string, messageId: string) =>
  db
    .select({ type: emailMessageEvents.type, occurredAt: emailMessageEvents.occurredAt, bounceClass: emailMessageEvents.bounceClass, machine: emailMessageEvents.machine, count: emailMessageEvents.count, linkId: emailMessageEvents.linkId, diagnostic: emailMessageEvents.diagnostic })
    .from(emailMessageEvents)
    .where(and(eq(emailMessageEvents.messageId, messageId), eq(emailMessageEvents.emailDatabaseId, databaseId)))
    .orderBy(asc(emailMessageEvents.occurredAt), asc(emailMessageEvents.recordedAt))
    .limit(1_000);

/**
 * EM-092: the message as it was sent, made again from its content version and its values. Inlet's links that
 * act for the recipient lead nowhere, whatever the message holds, so that nobody who reads it can answer in
 * their place. Null once its content is gone, with the time.
 */
export async function readMessageContent(ctx: AppContext, database: EmailDatabaseRow, messageId: string) {
  await find(ctx.db, database.id, messageId);
  const [row] = await ctx.db.select().from(emailMessages).where(eq(emailMessages.id, messageId));
  const removed = { removedAt: row!.contentRemovedAt, notStored: !row!.storeContent, content: null };
  if (row!.contentRemovedAt !== null || !row!.storeContent) return removed;
  // EM-618: whoever waited gets the winner as their wave leaves.
  const [chosen] = row!.state === 'pending' && row!.variant === null && row!.sendingId !== null ? await ctx.db.select({ winner: emailSendings.winner }).from(emailSendings).where(eq(emailSendings.id, row!.sendingId)) : [];
  const content = await messageContent(ctx.db, { ...row!, variant: row!.variant ?? chosen?.winner ?? null });
  if (!content) return removed;
  const rendered = renderTemplate(content.template, { ...row!.values, ...inertLinks(), email: row!.address ?? undefined });
  if (!rendered.ok) throw contentInvalid('This message can no longer be shown.', rendered.problems);
  const { sender, template } = content;
  return {
    removedAt: null,
    notStored: false,
    content: {
      language: template.language,
      direction: languageDirection(template.language),
      from: { name: sender.name, address: sender.address, replyTo: row!.replyTo ?? sender.replyTo },
      ...rendered.message,
      subject: row!.subject ?? rendered.message.subject,
    },
  };
}

/** EM-080: the labels in use, by how many messages carry each in the counters. */
export async function listLabels(db: Db, databaseId: string): Promise<{ label: string; messages: number }[]> {
  const rows = await db.execute<{ label: string; messages: string }>(sql`
    select value as label, sum(recipients) as messages from email_counters
    where email_database_id = ${databaseId} and dimension = 'label' and value <> '' group by value order by sum(recipients) desc, value limit 200`);
  return rows.rows.map(({ label, messages }) => ({ label, messages: Number(messages) }));
}
