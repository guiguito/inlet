import { and, asc, eq, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailBrands, emailDomains, emailSenders, emailStreamAssignments, supportDatabases, type EmailDatabaseRow, type EmailMessageRow, type EmailSenderRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { supportDatabaseRoleOf, type Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { lockEmailDatabase } from './databases.js';
import { openSendingsSql } from './sending-states.js';
import { readAddress } from './suppressions.js';

/** Senders (EM-245): who messages come from. The default of each stream is with its connection, in `assignStream`. */

export type SenderInput = { label: string; fromName: string; fromAddress: string; replyTo?: string | null | undefined; postalAddress?: string | null | undefined; brandId?: string | null | undefined };

/** The matrix of 7.2: a reply-to address outlives the key that set it. */
function assertPersonForSenders(principal: Principal): void {
  if (principal.kind === 'credential') throw apiError('insufficient_scope', 'Only a signed-in Creator or Admin can change senders. An API key cannot.');
}

const senderView = (sender: EmailSenderRow, streams: readonly EmailMessageRow['stream'][]) => ({
  id: sender.id, label: sender.label, fromName: sender.fromName, fromAddress: sender.fromAddress, replyTo: sender.replyTo, postalAddress: sender.postalAddress, brandId: sender.brandId, sample: sender.sample,
  defaultOf: [...streams], createdAt: sender.createdAt, updatedAt: sender.updatedAt,
});

export async function listSenders(ctx: AppContext, databaseId: string) {
  const senders = await ctx.db.select().from(emailSenders).where(eq(emailSenders.emailDatabaseId, databaseId)).orderBy(asc(emailSenders.createdAt), asc(emailSenders.id));
  const streams = await ctx.db.select({ stream: emailStreamAssignments.stream, senderId: emailStreamAssignments.defaultSenderId }).from(emailStreamAssignments).where(eq(emailStreamAssignments.emailDatabaseId, databaseId));
  return senders.map((sender) => senderView(sender, streams.filter(({ senderId }) => senderId === sender.id).map(({ stream }) => stream)));
}

export async function readSender(ctx: AppContext, databaseId: string, senderId: string) {
  const found = (await listSenders(ctx, databaseId)).find(({ id }) => id === senderId);
  if (!found) throw apiError('not_found', 'That sender does not exist.');
  return found;
}

async function checked(tx: Db, databaseId: string, input: Partial<SenderInput>): Promise<Partial<typeof emailSenders.$inferInsert>> {
  const set: Partial<typeof emailSenders.$inferInsert> = {};
  if (input.label !== undefined) set.label = input.label;
  if (input.fromName !== undefined) set.fromName = input.fromName;
  if (input.postalAddress !== undefined) set.postalAddress = input.postalAddress || null;
  if (input.fromAddress !== undefined) {
    const from = readAddress(input.fromAddress);
    const domain = from.key.split('@').at(-1)!;
    const [known] = await tx.select({ id: emailDomains.id }).from(emailDomains).where(and(eq(emailDomains.emailDatabaseId, databaseId), eq(emailDomains.name, domain))).limit(1);
    if (!known) throw apiError('validation_failed', `${domain} is not a sending domain of this email database. Add the domain to a connection first, then create the sender.`, [{ path: 'fromAddress', code: 'unknown_domain', message: 'Use an address on one of your domains.' }]);
    Object.assign(set, { fromAddress: from.address, fromDomain: domain });
  }
  if (input.replyTo !== undefined) set.replyTo = input.replyTo ? readAddress(input.replyTo).address : null;
  if (input.brandId !== undefined) {
    if (input.brandId !== null) {
      const [brand] = await tx.select({ id: emailBrands.id }).from(emailBrands).where(and(eq(emailBrands.id, input.brandId), eq(emailBrands.emailDatabaseId, databaseId)));
      if (!brand) throw apiError('not_found', 'That brand does not exist.');
    }
    set.brandId = input.brandId;
  }
  return set;
}

export async function createSender(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, input: SenderInput) {
  assertPersonForSenders(principal);
  const id = newId('emailSender');
  await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id);
    const set = await checked(tx, database.id, input);
    await tx.insert(emailSenders).values({ id, emailDatabaseId: database.id, ...set } as typeof emailSenders.$inferInsert);
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'sender_created', principal, subjectId: id, details: { label: input.label } });
  });
  return readSender(ctx, database.id, id);
}

/** EM-453: what was published or waits keeps the sender it was frozen with; templates say that an update is available. */
export async function updateSender(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, senderId: string, input: Partial<SenderInput>) {
  assertPersonForSenders(principal);
  await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const [sender] = await tx.select().from(emailSenders).where(and(eq(emailSenders.id, senderId), eq(emailSenders.emailDatabaseId, database.id))).for('update');
    if (!sender) throw apiError('not_found', 'That sender does not exist.');
    if (sender.sample && input.fromAddress !== undefined) throw apiError('validation_failed', 'The address of the sample sender is fixed: it serves the test connection only. Create a sender of your own.', [{ path: 'fromAddress', code: 'invalid', message: 'Create another sender.' }]);
    const set = await checked(tx, database.id, input);
    if (set.fromDomain !== undefined && set.fromDomain !== sender.fromDomain) await assertVerifiedWhereDefault(tx, senderId, set.fromDomain);
    const changed = Object.keys(set).filter((field) => set[field as keyof typeof set] !== sender[field as keyof EmailSenderRow]);
    if (changed.length === 0) return;
    await tx.update(emailSenders).set({ ...set, updatedAt: new Date() }).where(eq(emailSenders.id, senderId));
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'sender_changed', principal, subjectId: senderId, details: { changed } });
  });
  return readSender(ctx, database.id, senderId);
}

/** The support databases whose replies come from a sender of this email database (Customer Support SU-050), each named to who may open it. */
export async function supportUsing(tx: Db, principal: Principal, databaseId: string): Promise<{ senderId: string; domain: string; who: string }[]> {
  const rows = await tx.select({ support: supportDatabases, senderId: emailSenders.id, domain: emailSenders.fromDomain }).from(supportDatabases).innerJoin(emailSenders, eq(emailSenders.id, supportDatabases.emailSenderId)).where(eq(emailSenders.emailDatabaseId, databaseId)).orderBy(asc(supportDatabases.name));
  const using = [];
  for (const { support, ...sender } of rows) using.push({ ...sender, who: (await supportDatabaseRoleOf(tx, principal, support)) === null ? 'a support database that you cannot open' : `the support database ${support.name}` });
  return using;
}

/** EM-201: what `assignStream` refuses, a change of the address does not bring in by the back door: of a default sender, nor of one that a support database replies from. */
async function assertVerifiedWhereDefault(tx: Db, senderId: string, domain: string): Promise<void> {
  const missing = await tx.execute<{ name: string }>(sql`
    select c.name from email_stream_assignments a join email_connections c on c.id = a.connection_id
    where (a.default_sender_id = ${senderId} or (a.stream = 'transactional' and c.provider <> 'test' and exists (select 1 from support_databases s where s.email_sender_id = ${senderId}))) and not exists (select 1 from email_domains d where d.connection_id = c.id and d.name = ${domain} and d.state = 'verified') limit 1`);
  if (missing.rows[0]) throw apiError('domain_not_verified', `${domain} is not verified on ${missing.rows[0].name}, which messages from this sender leave through.`, [{ path: 'fromAddress', code: 'domain_not_verified', message: 'Verify the domain there first.' }]);
}

/** EM-245: not the default of a stream, nor that of a support database, nor one a message still waits to leave with. */
export async function deleteSender(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, senderId: string): Promise<void> {
  assertPersonForSenders(principal);
  await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const sender = (await tx.select().from(emailSenders).where(and(eq(emailSenders.id, senderId), eq(emailSenders.emailDatabaseId, database.id))).for('update'))[0];
    if (!sender) throw apiError('not_found', 'That sender does not exist.');
    const streams = await tx.select({ stream: emailStreamAssignments.stream }).from(emailStreamAssignments).where(eq(emailStreamAssignments.defaultSenderId, senderId));
    if (streams.length > 0) throw apiError('sending_state_conflict', `${sender.label} is the default sender of the ${streams.map(({ stream }) => stream).join(' and ')} stream. Choose another one there first.`);
    const support = (await supportUsing(tx, principal, database.id)).filter((one) => one.senderId === senderId);
    if (support.length > 0) throw apiError('sending_state_conflict', `${support.map(({ who }) => who).join(' and ').replace(/^t|^a/, (letter) => letter.toUpperCase())} ${support.length === 1 ? 'replies' : 'reply'} from ${sender.label}. Choose another sender there first.`);
    // One that waits for its time, or that has begun and has no message yet, is in no queue. The version is what will be sent.
    const { rows: [used] } = await tx.execute<{ name: string; kind: string; state: string }>(sql`select name, kind, state from email_sendings where email_database_id = ${database.id} and ${openSendingsSql} and version ->> 'senderId' = ${senderId} limit 1`);
    if (used) throw apiError('sending_state_conflict', `The ${used.kind} ${used.name} is ${used.state} and leaves from ${sender.label}. Give it another sender, or delete this one once it is over.`);
    const waiting = await tx.execute(sql`select 1 from email_messages where email_database_id = ${database.id} and state in ('pending', 'queued') and sender_id = ${senderId} limit 1`);
    if (waiting.rows.length > 0) throw apiError('sending_state_conflict', `Messages from ${sender.label} wait to leave. Cancel them, or delete the sender once they have left.`);
    await tx.delete(emailSenders).where(eq(emailSenders.id, senderId));
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'sender_deleted', principal, subjectId: senderId, details: { label: sender.label } });
  });
}
