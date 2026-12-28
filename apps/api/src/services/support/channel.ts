import { and, asc, eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { compileContent, contentSchema, normalizeAddress, type Content } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailConnections, emailDatabases, emailDomains, emailReceivingDomains, emailSenders, emailStreamAssignments, supportAddresses, supportDatabases, supportParticipants, supportTags, type EmailConnectionRow, type EmailDatabaseRow, type EmailReceivingDomainRow, type EmailSenderRow, type SupportAddressRow, type SupportDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { emailDatabaseRoleOf, requireEmailDatabase, type Principal } from '../access.js';
import { recordEmailActivity } from '../email/activity.js';
import { takesMessages } from '../email/connection-state.js';
import { compileContext } from '../email/content.js';
import { deleteEmailDatabase, invalidField, lockEmailDatabase, repliesWaiting } from '../email/databases.js';
import { nudgeDelivery } from '../email/delivery.js';
import { isHeld } from '../email/hold.js';
import { findReceivingDomain, providerTakes, stopsMail } from '../email/inbound/domains.js';
import { assertSendRate } from '../email/messages.js';
import { errorName, isSimulated } from '../email/provider-clients.js';
import { queueMessage } from '../email/queue.js';
import { assertNoEmailSendingInProgress } from '../email/sendings.js';
import { cancelation, changeMessages } from '../email/states.js';
import { readAddress } from '../email/suppressions.js';
import { CHANNEL_PROBLEMS, type ChannelProblem } from '../support-slack-message.js';
import { recordSupportActivity } from './activity.js';
import { doubtRestored } from './hold.js';
import { announceChannel } from './notices.js';
import { derived, isReplyLocal, replyHash } from './reply-address.js';
import { databaseNotFound, inDatabase, lockSoon, shareDatabase } from './timeline.js';

/**
 * The email channel of a support database (SU-050 to SU-053): the email database it is linked to, with the sender replies come from and
 * the receiving domain their addresses are on; the support addresses; and what keeps either from working.
 *
 * Locks: the support database, then the email database. The link and the addresses are written holding both, so that a sender, a
 * domain or a stream that is being changed there sees them. The email side knows nothing of this file, and reads the tables alone.
 */

const DAY_MS = 86_400_000;

async function lockDatabase(tx: Db, databaseId: string): Promise<SupportDatabaseRow> {
  await shareDatabase(tx, databaseId);
  const [row] = await tx.select().from(supportDatabases).where(eq(supportDatabases.id, databaseId)).for('no key update');
  if (!row) throw databaseNotFound();
  return row;
}

// --- How it stands -------------------------------------------------------------------------------------

/** `problem`: what refuses a reply that only email could bring to anyone. It is worded for whoever reads the support database, who may know nothing of the email database. */
export type Channel = {
  emailDatabase: EmailDatabaseRow;
  sender: EmailSenderRow;
  /** That of the transactional stream. */
  connection: EmailConnectionRow;
  receivingDomain: EmailReceivingDomainRow;
  /** That of the connection of `receivingDomain`, which may be another than `connection`. */
  receivingProvider: string;
  /** Of the reply addresses. */
  domain: string;
  problem: { code: 'connection_not_ready' | 'domain_not_verified'; message: string } | null;
};
type Link = Pick<SupportDatabaseRow, 'emailDatabaseId' | 'emailSenderId' | 'receivingDomainId'>;

/** Null: nothing is linked, or what was is gone. Read the row in the transaction that relies on it. */
export async function channelOf(tx: Db, { emailDatabaseId, emailSenderId, receivingDomainId }: Link): Promise<Channel | null> {
  if (emailDatabaseId === null || emailSenderId === null || receivingDomainId === null) return null;
  const [found] = await tx
    .select({
      emailDatabase: emailDatabases, sender: emailSenders, connection: emailConnections, receivingDomain: emailReceivingDomains,
      receivingProvider: sql<string>`(select provider from ${emailConnections} rc where rc.id = ${emailReceivingDomains.connectionId})`,
      verified: sql<boolean>`exists (select 1 from ${emailDomains} where ${emailDomains.connectionId} = ${emailConnections.id} and ${emailDomains.name} = ${emailSenders.fromDomain} and ${emailDomains.state} = 'verified')`,
    })
    .from(emailDatabases)
    .innerJoin(emailSenders, eq(emailSenders.id, emailSenderId))
    .innerJoin(emailReceivingDomains, eq(emailReceivingDomains.id, receivingDomainId))
    .innerJoin(emailStreamAssignments, and(eq(emailStreamAssignments.emailDatabaseId, emailDatabases.id), eq(emailStreamAssignments.stream, 'transactional')))
    .innerJoin(emailConnections, eq(emailConnections.id, emailStreamAssignments.connectionId))
    .where(eq(emailDatabases.id, emailDatabaseId));
  if (!found) return null;
  const { verified, ...channel } = found;
  const code = !takesMessages(channel.connection) ? 'connection_not_ready' : !verified && !isSimulated(channel.connection) ? 'domain_not_verified' : null;
  return { ...channel, domain: channel.receivingDomain.name, problem: code && { code, message: CHANNEL_PROBLEMS[code] } };
}

type ReceivingTrouble = 'receiving_domain' | 'mail_unreadable';
/**
 * What the email side has an open incident for, of these domains or of their connections. A domain not found yet is being set up, and has none.
 * Nor has one of which Inlet only cannot tell any more whether its mail arrives: that is said there, and here nothing is known to fail.
 */
async function troublesOf(tx: Db, domainIds: readonly string[]): Promise<Map<string, ReceivingTrouble[]>> {
  const { rows } = await tx.execute<{ id: string; code: ReceivingTrouble; subject: string; problems: { code: string }[]; state: EmailReceivingDomainRow['state']; provider: string }>(sql`
    select r.id, case i.kind when 'receiving' then 'mail_unreadable' else 'receiving_domain' end as code, i.subject, r.problems, r.state, c.provider
      from email_receiving_domains r join email_connections c on c.id = r.connection_id join email_incidents i on i.email_database_id = r.email_database_id
    where r.id = any(${sql.param([...domainIds])}::text[]) and i.closed_at is null
      and ((i.kind = 'receiving_domain' and split_part(i.subject, ' ', 1) = r.id)
        or (i.kind = 'receiving' and i.figures ->> 'code' = 'mail_unreadable' and split_part(i.subject, ' ', 1) = r.connection_id))
    order by code desc`);
  const found = new Map<string, ReceivingTrouble[]>(domainIds.map((id) => [id, []]));
  for (const { id, code, subject, problems, state, provider } of rows) {
    if (code === 'receiving_domain' && subject.endsWith(' provider') && problems.length > 0 && !problems.some((one) => stopsMail(provider, one, state))) continue;
    if (!found.get(id)!.includes(code)) found.get(id)!.push(code);
  }
  return found;
}

/** SU-053, SU-130: all that is wrong now, sending first. Receiving is of every domain that is used here. */
async function problemsOf(tx: Db, databaseId: string, channel: Channel): Promise<{ all: ChannelProblem[]; ofDomain: ReceivingTrouble[] }> {
  const used = await tx.selectDistinct({ id: supportAddresses.receivingDomainId }).from(supportAddresses).where(eq(supportAddresses.supportDatabaseId, databaseId));
  const troubles = await troublesOf(tx, [...new Set([channel.receivingDomain.id, ...used.map(({ id }) => id)])]);
  const some = new Set([...troubles.values()].flat());
  return { all: [...(channel.problem ? [channel.problem.code] : []), ...(['receiving_domain', 'mail_unreadable'] as const).filter((code) => some.has(code))], ofDomain: troubles.get(channel.receivingDomain.id)! };
}

/** What is said of a receiving domain wherever one is named. */
const asReceiving = (domain: EmailReceivingDomainRow, provider: string) => ({ providerTakes: providerTakes(domain, { provider }), testConnection: isSimulated({ provider }) });

/** What the Channels page shows. The email database's name is for who may open it, and what its provider says stands there. */
export async function readChannel(db: Db, principal: Principal, databaseId: string) {
  const [database] = await db.select().from(supportDatabases).where(eq(supportDatabases.id, databaseId));
  if (!database) throw databaseNotFound();
  const channel = await channelOf(db, database);
  const waiting = await repliesWaiting(db, sql`select ${databaseId}`);
  if (!channel) return { linked: null, repliesWaiting: waiting };
  const { emailDatabase, sender, connection, receivingDomain, receivingProvider } = channel;
  const problems = await problemsOf(db, databaseId, channel);
  return {
    linked: {
      emailDatabaseId: emailDatabase.id,
      name: (await emailDatabaseRoleOf(db, principal, emailDatabase)) === null ? null : emailDatabase.name,
      sender: { id: sender.id, fromName: sender.fromName, fromAddress: sender.fromAddress },
      receivingDomain: { id: receivingDomain.id, name: receivingDomain.name, state: receivingDomain.state, ...asReceiving(receivingDomain, receivingProvider), problems: problems.ofDomain, unknownMail: receivingDomain.unknownMail },
      testConnection: isSimulated(connection),
      problems: problems.all.map((code) => ({ code, message: CHANNEL_PROBLEMS[code] })),
    },
    repliesWaiting: waiting,
  };
}

// --- Linking ---------------------------------------------------------------------------------------------

export type LinkInput = { emailDatabaseId: string; senderId: string; receivingDomainId: string };

/** SU-050. The caller has checked the role here; this one checks it there. */
export async function linkChannel(ctx: AppContext, principal: Principal, database: Pick<SupportDatabaseRow, 'id' | 'projectId'>, input: LinkInput) {
  const wanted = await requireEmailDatabase(ctx.db, principal, input.emailDatabaseId, 'admin');
  if (wanted.database.projectId !== database.projectId) throw invalidField('emailDatabaseId', 'That email database is of another project. Choose one of the project of this support database.');
  const link: Link = { emailDatabaseId: input.emailDatabaseId, emailSenderId: input.senderId, receivingDomainId: input.receivingDomainId };
  await ctx.db.transaction(async (tx) => {
    const row = await lockDatabase(tx, database.id);
    if (row.emailDatabaseId !== null && row.emailDatabaseId !== input.emailDatabaseId) throw invalidField('emailDatabaseId', 'This support database is linked to another email database. Unlink that one first, which removes the support addresses.');
    await lockEmailDatabase(tx, input.emailDatabaseId, 'no key update');
    const [sender] = await tx.select({ id: emailSenders.id }).from(emailSenders).where(and(eq(emailSenders.id, input.senderId), eq(emailSenders.emailDatabaseId, input.emailDatabaseId)));
    if (!sender) throw apiError('not_found', 'That sender does not exist in this email database.', [{ path: 'senderId', code: 'not_found', message: 'Choose another sender.' }]);
    await findReceivingDomain(tx, input.emailDatabaseId, input.receivingDomainId);
    if (row.emailDatabaseId === input.emailDatabaseId && row.emailSenderId === input.senderId && row.receivingDomainId === input.receivingDomainId) return;

    // What is wrong from the start is read by whoever links, and is no news: it is known without a date, and its end is not told either.
    const known = row.emailDatabaseId === null || row.channelProblem === null;
    const [problem = null] = known ? (await problemsOf(tx, database.id, (await channelOf(tx, link))!)).all : [];
    await tx.update(supportDatabases).set({ ...link, ...(known ? { channelProblem: problem, channelProblemSince: null } : {}), updatedAt: new Date() }).where(eq(supportDatabases.id, database.id));
    await recordSupportActivity(tx, {
      databaseId: database.id, kind: row.emailDatabaseId === null ? 'channel_linked' : 'channel_changed', principal, subjectId: input.emailDatabaseId,
      details: { ...(row.emailDatabaseId === null ? {} : { before: { senderId: row.emailSenderId, receivingDomainId: row.receivingDomainId } }), after: { senderId: input.senderId, receivingDomainId: input.receivingDomainId } },
    });
  });
}

// --- Unlinking -------------------------------------------------------------------------------------------

/**
 * Refused with the replies that would be lost, unless the caller accepts that. The databases are locked against any other write, and what they have in the
 * queue is held here before it is counted: it is not handed to a provider between this and what the caller does with it.
 */
export async function assertNoRepliesWaiting(tx: Db, databaseIds: SQL, accepted: boolean): Promise<number> {
  await tx.execute(sql`select id from email_databases where id in (select m.email_database_id from support_emails e join email_messages m on m.id = e.message_id where e.support_database_id in (${databaseIds}) and ${QUEUED}) order by id for key share`);
  await tx.execute(sql`select m.id from support_emails e join email_messages m on m.id = e.message_id where e.support_database_id in (${databaseIds}) and ${QUEUED} order by m.id for update of m`);
  const waiting = await repliesWaiting(tx, databaseIds);
  if (waiting > 0 && !accepted) {
    const many = `${waiting.toLocaleString('en-US')} ${waiting === 1 ? 'reply waits' : 'replies wait'} to leave by email`;
    throw apiError('support_replies_pending', `${many}, and would never be sent. Wait, or pass acceptLosingReplies=true.`, [{ path: 'acceptLosingReplies', code: 'required', message: many }]);
  }
  return waiting;
}

/** SU-050: what a support database has in the email queue does not leave. The caller holds that database. */
async function cancelSupportMessages(tx: Db, databaseId: string): Promise<void> {
  const { rows } = await tx.execute<{ id: string; email: string }>(sql`
    select m.id, m.email_database_id as email from support_emails e join email_messages m on m.id = e.message_id where e.support_database_id = ${databaseId} and ${QUEUED}`);
  if (rows.length === 0) return;
  await tx.execute(sql`select id from email_databases where id = any(${sql.param([...new Set(rows.map(({ email }) => email))])}::text[]) order by id for key share`);
  await changeMessages(tx, rows.map(({ id }) => id), (message) => cancelation(message, 'support_unlinked'));
}
const QUEUED = sql`m.state in ('pending', 'queued', 'sending')`;

/** `why` of a delivery that ended because its channel did. */
export const CHANNEL_CLOSED = 'channel_closed';

/**
 * One support database, held against any other write of it. `gone`: the email database is being deleted, so nobody will tell any more
 * what became of a reply that is with the provider. The failures are told in their conversations as any other: `failure_told_at` stays null.
 */
async function closeChannel(tx: Db, databaseId: string, principal: Principal, { accepted, gone }: { accepted: boolean; gone: boolean }): Promise<void> {
  await assertNoRepliesWaiting(tx, sql`select ${databaseId}`, accepted);
  // Held after a restore, those of the backup may have left: they are in doubt, and not lost.
  await doubtRestored(tx, databaseId);
  const repliesLost = await repliesWaiting(tx, sql`select ${databaseId}`);
  await cancelSupportMessages(tx, databaseId);
  const waiting = sql`d.support_database_id = ${databaseId} and d.channel = 'email' and d.state = 'waiting'`;
  // What the log knows already, and the pass has not carried over yet: nobody can ask the log later.
  if (gone) await tx.execute(sql`
    update support_deliveries d set state = (case m.state when 'accepted' then 'sent' when 'skipped' then 'failed' else m.state::text end)::inlet_support_delivery_state, reason = m.state_reason, state_at = m.state_at
    from email_messages m where m.id = d.message_id and ${waiting} and m.state in ('accepted', 'delivered', 'bounced', 'failed', 'skipped')`);
  const ended = (state: 'failed' | 'unknown', which: SQL) => tx.execute(sql`update support_deliveries d set state = ${state}, reason = ${CHANNEL_CLOSED}, state_at = now() where ${waiting} and ${which}`);
  await ended('failed', sql`(d.message_id is null or exists (select 1 from email_messages m where m.id = d.message_id and m.state = 'canceled'))`);
  if (gone) await ended('unknown', sql`true`);
  const addresses = (await tx.delete(supportAddresses).where(eq(supportAddresses.supportDatabaseId, databaseId))).rowCount ?? 0;
  const [before] = await tx.select({ emailDatabaseId: supportDatabases.emailDatabaseId }).from(supportDatabases).where(eq(supportDatabases.id, databaseId));
  await tx.update(supportDatabases).set({ emailDatabaseId: null, emailSenderId: null, receivingDomainId: null, channelProblem: null, channelProblemSince: null, updatedAt: new Date() }).where(eq(supportDatabases.id, databaseId));
  await recordSupportActivity(tx, { databaseId, kind: 'channel_unlinked', principal, ...(before?.emailDatabaseId ? { subjectId: before.emailDatabaseId } : {}), details: { addresses, repliesLost, ...(gone ? { reason: 'email_database_deleted' } : {}) } });
}

/** SU-050. Unlinked already: nothing changes. */
export async function unlinkChannel(ctx: AppContext, principal: Principal, databaseId: string, accepted: boolean): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    // Alone: a reply queued at this moment would be neither counted nor ended.
    const [row] = (await lockSoon(tx, sql`select email_database_id as linked from support_databases where id = ${databaseId} for update`)) as { linked: string | null }[];
    if (!row) throw databaseNotFound();
    if (row.linked !== null) await closeChannel(tx, databaseId, principal, { accepted, gone: false });
  });
}

/**
 * EM-004, EM-005: the support databases are unlinked first, in a transaction of their own. The deletion itself may take a minute, and a
 * person who opens a conversation would wait for it. What refuses the deletion is asked before anything is unlinked, and one that is
 * linked in between is unlinked in turn.
 */
export async function deleteLinkedEmailDatabase(ctx: AppContext, principal: Principal, emailDatabaseId: string, accepted: boolean): Promise<void> {
  do {
    await ctx.db.transaction(async (tx) => {
      const rows = (await lockSoon(tx, sql`select id from support_databases where email_database_id = ${emailDatabaseId} order by id for update`)) as { id: string }[];
      if (rows.length === 0) return;
      await lockEmailDatabase(tx, emailDatabaseId, 'no key update');
      await assertNoEmailSendingInProgress(tx, sql`select ${emailDatabaseId}`);
      // Of all of them, before one is told of its own alone.
      await assertNoRepliesWaiting(tx, sql.join(rows.map(({ id }) => sql`${id}`), sql`, `), accepted);
      for (const { id } of rows) await closeChannel(tx, id, principal, { accepted, gone: true });
    });
  } while (!(await deleteEmailDatabase(ctx, emailDatabaseId)));
}

// --- Whose an address is -----------------------------------------------------------------------------------

/**
 * SU-056, SU-067: whose reply address this is, among the conversations of the project that has its receiving domain. It works for as
 * long as the conversation exists; `closed`: its support database is linked to nothing any more, and nobody can answer by email. It locks nothing.
 */
export async function replyAddressee(tx: Db, recipient: string): Promise<{ participantId: string; conversationId: string; supportDatabaseId: string; closed: boolean } | null> {
  const at = recipient.lastIndexOf('@');
  const local = recipient.slice(0, at);
  if (!isReplyLocal(local)) return null;
  const [found] = await tx
    .select({ participantId: supportParticipants.id, conversationId: supportParticipants.conversationId, supportDatabaseId: supportDatabases.id, closed: sql<boolean>`${supportDatabases.emailDatabaseId} is null` })
    .from(supportParticipants)
    .innerJoin(supportDatabases, eq(supportDatabases.id, supportParticipants.supportDatabaseId))
    .innerJoin(emailReceivingDomains, eq(emailReceivingDomains.name, recipient.slice(at + 1).toLowerCase()))
    .innerJoin(emailDatabases, and(eq(emailDatabases.id, emailReceivingDomains.emailDatabaseId), eq(emailDatabases.projectId, supportDatabases.projectId)))
    .where(eq(supportParticipants.replyHash, replyHash(local)));
  return found ?? null;
}

// --- The support addresses (SU-052) --------------------------------------------------------------------------

const a = supportAddresses;
/**
 * What became of the last test after it left, by its message in the email log. `reason`: in words, when it came back undelivered or did not leave. That message is the
 * latest diagnostic one to the address: it is queued in the transaction that writes `test_sent_at`, whose clock is the server's and not that of PostgreSQL.
 */
const testOutcome = sql<{ state: string; reason: string | null; diagnostic: string | null; bouncedAt: string | null } | null>`(
  select json_build_object('state', g.state, 'reason', g.state_reason, 'diagnostic', g.diagnostic, 'bouncedAt', g.bounced_at) from email_messages g
   where g.email_database_id = ${emailReceivingDomains.emailDatabaseId} and g.address_normalized = ${a.address} and g.sending_kind = 'diagnostic' and g.created_at > ${a.testSentAt} - interval '10 seconds'
   order by g.created_at desc, g.id desc limit 1)`;
function testView({ testSentAt: sentAt, testReceivedAt: receivedAt }: SupportAddressRow, outcome: { state: string; reason: string | null; diagnostic: string | null; bouncedAt: string | null } | null) {
  if (sentAt === null) return null;
  const words = outcome?.diagnostic?.trim() || null;
  const bouncedAt = outcome?.bouncedAt ? new Date(outcome.bouncedAt) : null;
  const reason = bouncedAt
    ? (words ?? 'The mail server that was asked to take it refused it, and did not say why.')
    : outcome?.state === 'failed' || outcome?.state === 'canceled' || outcome?.state === 'skipped'
      ? `It did not leave${words ? `: ${words}` : '. The log of the email database says why.'}`
      : null;
  return { sentAt, receivedAt, bouncedAt, reason };
}
const addressNotFound = () => apiError('not_found', 'That support address does not exist, or was deleted.');

export async function listAddresses(db: Db, databaseId: string, id?: string) {
  const rows = await db
    .select({ address: a, domain: emailReceivingDomains, provider: emailConnections.provider, outcome: testOutcome })
    .from(a)
    .innerJoin(emailReceivingDomains, eq(emailReceivingDomains.id, a.receivingDomainId))
    .innerJoin(emailConnections, eq(emailConnections.id, emailReceivingDomains.connectionId))
    .where(and(eq(a.supportDatabaseId, databaseId), id === undefined ? undefined : eq(a.id, id)))
    .orderBy(asc(a.address));
  const given = [...new Set(rows.flatMap(({ address }) => address.tagIds))];
  const tags = new Set(given.length === 0 ? [] : (await db.select({ id: supportTags.id }).from(supportTags).where(and(eq(supportTags.supportDatabaseId, databaseId), inArray(supportTags.id, given)))).map((tag) => tag.id));
  const troubles = await troublesOf(db, [...new Set(rows.map(({ domain }) => domain.id))]);
  return rows.map(({ address: row, domain, provider, outcome }) => ({
    id: row.id, address: row.address, name: row.name, tagIds: row.tagIds.filter((tag) => tags.has(tag)),
    receivingDomain: { id: domain.id, name: domain.name, state: domain.state, ...asReceiving(domain, provider), problems: troubles.get(domain.id)! },
    automaticMailUntil: new Date(row.forwardingOpenedAt.getTime() + DAY_MS),
    lastMailAt: row.lastMailAt,
    lastTestBackAt: row.testBackAt,
    test: testView(row, outcome),
    createdAt: row.createdAt,
  }));
}

async function readOne(db: Db, databaseId: string, id: string) {
  const [view] = await listAddresses(db, databaseId, id);
  if (!view) throw addressNotFound();
  return view;
}

async function requireTags(tx: Db, databaseId: string, ids: readonly string[]): Promise<string[]> {
  const wanted = [...new Set(ids)];
  if (wanted.length > 0 && (await tx.$count(supportTags, and(eq(supportTags.supportDatabaseId, databaseId), inArray(supportTags.id, wanted)))) < wanted.length) throw invalidField('tagIds', 'One of these tags does not exist here, or was deleted.');
  return wanted;
}

export async function createAddress(ctx: AppContext, principal: Principal, databaseId: string, input: { address: string; name: string; tagIds: string[] }) {
  const { key: address } = readAddress(input.address);
  const [local, domain] = address.split('@') as [string, string];
  if (isReplyLocal(local)) throw invalidField('address', 'An address of this form is kept for the replies of a conversation. Choose another.');
  const id = await ctx.db.transaction(async (tx) => {
    const { emailDatabaseId } = await lockDatabase(tx, databaseId);
    if (emailDatabaseId === null) throw invalidField('address', 'Link an email database first: its receiving domains are where support addresses are.');
    await lockEmailDatabase(tx, emailDatabaseId, 'no key update');
    const [receiving] = await tx.select({ id: emailReceivingDomains.id }).from(emailReceivingDomains).where(and(eq(emailReceivingDomains.emailDatabaseId, emailDatabaseId), eq(emailReceivingDomains.name, domain)));
    if (!receiving) throw invalidField('address', `${domain} is not a receiving domain of the linked email database. Add it there first, or use one that it has.`);
    const tagIds = await requireTags(tx, databaseId, input.tagIds);
    const max = ctx.env.limits.supportAddressesMax;
    if ((await tx.$count(a, eq(a.supportDatabaseId, databaseId))) >= max) throw apiError('support_limit_reached', `This support database holds at most ${max.toLocaleString('en-US')} support addresses (INLET_SUPPORT_ADDRESSES_MAX).`);
    const [made] = await tx.insert(a).values({ id: newId('supportAddress'), supportDatabaseId: databaseId, receivingDomainId: receiving.id, address, name: input.name, tagIds }).onConflictDoNothing().returning({ id: a.id });
    // Whose it is, is not for this one's Admins.
    if (!made) throw apiError('support_address_taken', `${address} is a support address already, here or in another support database. Choose another.`, [{ path: 'address', code: 'support_address_taken', message: 'Choose another address.' }]);
    await recordSupportActivity(tx, { databaseId, kind: 'address_added', principal, subjectId: made.id, details: { address } });
    return made.id;
  });
  return readOne(ctx.db, databaseId, id);
}

/** `forwarding`: its page was opened to set up forwarding, so that the confirmation of a mailbox provider is seen in the 24 hours that follow (SU-062). */
export async function updateAddress(ctx: AppContext, principal: Principal, databaseId: string, id: string, input: { name?: string | undefined; tagIds?: string[] | undefined; forwarding?: true | undefined }) {
  await inDatabase(ctx, databaseId, async (tx) => {
    const [row] = await tx.select().from(a).where(and(eq(a.id, id), eq(a.supportDatabaseId, databaseId))).for('no key update');
    if (!row) throw addressNotFound();
    const set: Partial<SupportAddressRow> = {};
    if (input.name !== undefined && input.name !== row.name) set.name = input.name;
    if (input.tagIds) {
      const tagIds = await requireTags(tx, databaseId, input.tagIds);
      if (tagIds.join() !== row.tagIds.join()) set.tagIds = tagIds;
    }
    const changed = Object.keys(set);
    if (input.forwarding) set.forwardingOpenedAt = new Date();
    if (Object.keys(set).length === 0) return;
    await tx.update(a).set(set).where(eq(a.id, id));
    if (changed.length > 0) await recordSupportActivity(tx, { databaseId, kind: 'address_changed', principal, subjectId: id, details: { address: row.address, changed } });
  });
  return readOne(ctx.db, databaseId, id);
}

/** Mail to it is then counted, unread, by its receiving domain (EM-247). */
export async function deleteAddress(ctx: AppContext, principal: Principal, databaseId: string, id: string): Promise<void> {
  await inDatabase(ctx, databaseId, async (tx) => {
    const [gone] = await tx.delete(a).where(and(eq(a.id, id), eq(a.supportDatabaseId, databaseId))).returning({ address: a.address });
    if (!gone) throw addressNotFound();
    await recordSupportActivity(tx, { databaseId, kind: 'address_deleted', principal, subjectId: id, details: { address: gone.address } });
  });
}

// --- The test of an address (SU-053) ----------------------------------------------------------------------------

const TEST: Content = contentSchema.parse({
  en: {
    format: 'text',
    subject: 'Test of {{value.address}} ({{value.token}})',
    preheader: '',
    text: 'Inlet sent this message to see whether mail to {{value.address}} arrives. It opens no conversation: the page of the address says when it came back.',
  },
});
const TOKEN = /inlet-test-([0-9a-z]{6,12})-([a-z2-7]{26})/;
/** Known by itself, so that one that comes back after another was sent is a test all the same. */
const tokenOf = (database: Pick<SupportDatabaseRow, 'secret'>, addressId: string, at: string): string => `inlet-test-${at}-${derived(database, `test:${addressId}:${at}`)}`;

/** SU-053: refused where it is known that it cannot come back, before it bounces. What nobody knows, only a test tells. The path of the detail says which it is. */
function assertMayArrive({ name, state, providerTakes: takes, testConnection }: { name: string; state: string; providerTakes: boolean | null; testConnection: boolean }): void {
  const refuse = (code: string, message: string) => {
    throw apiError('connection_not_ready', message, [{ path: 'receivingDomain', code, message }]);
  };
  if (testConnection) refuse('test_connection', `${name} is on the test connection, which receives nothing from outside. Link a receiving domain of a mail provider, and create the address there.`);
  if (state !== 'found') refuse('record_not_found', `The MX record of ${name} was not found, so no mail arrives there yet. Create it as the email database shows it, check it there, then send the test.`);
  if (takes === false) refuse('provider_refuses_mail', `The record of ${name} is right, and the mail provider does not take its mail. Its page in the email database says what to change there. Then send the test.`);
}

/** A message to the address, through the channel. It is a diagnostic one of the email database (EM-205): in no report, and in its log like the others. */
export async function testAddress(ctx: AppContext, principal: Principal, database: SupportDatabaseRow, id: string) {
  const { address, receivingDomain } = await readOne(ctx.db, database.id, id);
  const channel = await channelOf(ctx.db, database);
  if (!channel) throw apiError('connection_not_ready', 'This support database is not linked to an email database any more.');
  if (isHeld(ctx, database) || isHeld(ctx, channel.emailDatabase)) throw apiError('connection_not_ready', 'This support database, or its email database, was restored from a backup, and nothing leaves by email until an Admin has released both.');
  const { emailDatabase, sender, connection, problem } = channel;
  if (problem) throw apiError(problem.code, problem.message);
  if (isSimulated(connection)) {
    const message = 'Replies leave through the test connection, which delivers nothing, so a test never arrives. Choose a sender of a mail provider in the link to the email database.';
    throw apiError('connection_not_ready', message, [{ path: 'sender', code: 'test_connection', message }]);
  }
  assertMayArrive(receivingDomain);
  assertSendRate(ctx, principal);
  const context = await compileContext(ctx, ctx.db, emailDatabase, TEST, { kind: 'transactional', senderId: sender.id });
  const compiled = compileContent(TEST.en!, { ...context, language: 'en' });
  if (!compiled.ok) throw new Error('The test message does not compile.');
  await inDatabase(ctx, database.id, async (tx) => {
    const now = new Date();
    const token = tokenOf(database, id, now.getTime().toString(36));
    const [there] = await tx.update(a).set({ testToken: token, testSentAt: now, testReceivedAt: null }).where(and(eq(a.id, id), eq(a.supportDatabaseId, database.id))).returning({ id: a.id });
    if (!there) throw addressNotFound();
    const { refusal } = await queueMessage(ctx, tx, emailDatabase, {
      causedBy: principal, to: normalizeAddress(address)!, contactId: null, sendingKind: 'diagnostic', stream: 'transactional', language: 'en', content: { inline: { template: compiled.template, sender: context.sender } },
      values: { 'value.address': address, 'value.token': token }, senderId: sender.id, senderAddress: sender.fromAddress, connectionId: connection.id,
    });
    if (refusal) throw apiError('recipient_suppressed', 'This address is suppressed in the linked email database, so nothing can be sent to it. An Admin of that database can lift it.');
    await recordEmailActivity(tx, { databaseId: emailDatabase.id, kind: 'diagnostic_sent', principal, subjectId: connection.id });
  });
  nudgeDelivery(ctx);
  return readOne(ctx.db, database.id, id);
}

/**
 * For whoever deals with a message sent to a support address (services/support/inbound.ts), once the support database is held, and again when
 * it is handed over again. It notes when the last one came, a test in times of its own. `test`: it is Inlet's own, and opens no conversation. Null: the address is gone.
 */
export async function arrivedAt(tx: Db, recipient: string, { subject, receivedAt }: { subject: string | null; receivedAt: Date }): Promise<{ address: SupportAddressRow; test: boolean } | null> {
  const [found] = await tx.select({ address: a, secret: supportDatabases.secret }).from(a).innerJoin(supportDatabases, eq(supportDatabases.id, a.supportDatabaseId)).where(eq(a.address, recipient));
  if (!found) return null;
  const [token, at] = TOKEN.exec((subject ?? '').toLowerCase()) ?? [];
  const test = token !== undefined && token === tokenOf(found, found.address.id, at!);
  const moment = sql`${receivedAt.toISOString()}::timestamptz`;
  const [address] = await tx
    .update(a)
    .set({
      // The clock of a provider may be behind ours.
      ...(test
        ? {
            testReceivedAt: sql`case when ${a.testToken} = ${token} then coalesce(${a.testReceivedAt}, greatest(${a.testSentAt}, ${moment})) else ${a.testReceivedAt} end`,
            testBackAt: sql`greatest(${a.testBackAt}, ${moment}, case when ${a.testToken} = ${token} then coalesce(${a.testReceivedAt}, ${a.testSentAt}) end)`,
          }
        : { lastMailAt: sql`greatest(${a.lastMailAt}, ${moment})` }),
    })
    .where(eq(a.id, found.address.id))
    .returning();
  return address ? { address, test } : null;
}

// --- A fault of the channel (SU-130) -------------------------------------------------------------------------------

/**
 * The worker's pass: announces that a channel has stopped working, once, whatever else fails meanwhile, and once that it works again.
 *
 * ponytail: it looks once a minute at each linked database, and a connection that fails and works again all day is told of each time. Hold back the end, as `announceIncident` of the email side does, if that is ever seen.
 */
export async function watchChannels(ctx: AppContext): Promise<void> {
  for (const { id } of await ctx.db.select({ id: supportDatabases.id }).from(supportDatabases).where(isNotNull(supportDatabases.emailDatabaseId))) {
    await inDatabase(ctx, id, (tx) => watch(tx, id)).catch((error: unknown) => ctx.log.warn({ error: errorName(error), databaseId: id }, 'the email channel of a support database could not be looked at'));
  }
}

async function watch(tx: Db, databaseId: string): Promise<void> {
  const [database] = await tx.select().from(supportDatabases).where(eq(supportDatabases.id, databaseId));
  const channel = database && (await channelOf(tx, database));
  if (!channel) return;
  const [problem = null] = (await problemsOf(tx, databaseId, channel)).all;
  const { channelProblem: known, channelProblemSince: since } = database;
  if ((problem === null) === (known === null)) return;
  // Of two that look at once, one finds it written.
  const moved = await tx
    .update(supportDatabases)
    .set({ channelProblem: problem, channelProblemSince: problem === null ? null : new Date() })
    .where(and(eq(supportDatabases.id, databaseId), sql`${supportDatabases.channelProblem} is not distinct from ${known} and ${supportDatabases.emailDatabaseId} = ${database.emailDatabaseId}`))
    .returning({ id: supportDatabases.id });
  if (moved.length > 0 && (problem !== null || since !== null)) await announceChannel(tx, databaseId, problem);
}
