import { addAbortSignal } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { domainToASCII } from 'node:url';
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { addressParser } from 'postal-mime';
import { newId, sanitizeText } from '@inlet/shared';
import { normalizeAddress } from '@inlet/shared/email';
import { isAnyOf } from '../../../db/any.js';
import type { AppContext } from '../../../context.js';
import type { Db } from '../../../db/index.js';
import { emailConnections, emailInboundMail, emailIncidents, emailReceivingDomains, type EmailConnectionRow } from '../../../db/schema.js';
import { enqueuePurge, UPLOADS_OVER } from '../../purge.js';
import { lockEmailDatabase } from '../databases.js';
import { releasedSql } from '../hold.js';
import { receivingProblem, receivingRecovered, receivingSubject, type ReceivingTrouble } from '../notices.js';
import { capabilitiesOf, clientOf, errorName } from '../provider-clients.js';
import { ReceivingFailure, verified, type ReceivedEvent, type ReceivedNotice, type Verdicts } from '../providers/contract.js';
import { readMail, UnreadableMail, type ReadMail } from './read.js';
import { timeLimit } from '../../../lib/time-limit.js';

/**
 * The ledger of what arrived (SU-054, EM-247): a row for each recipient of ours, and one original for each message.
 *
 * The provider deletes what Inlet took, so the order is: the notice is committed, then the provider's queue forgets it; the original
 * is in our storage, then it is committed on the rows; and only when no recipient still needs the provider's copy is that deleted.
 * A stop at any point repeats a step. A consumer may therefore be given one mail twice, and knows it by its ID.
 */

// --- Who takes it ------------------------------------------------------------------------------

export type InboundMail = {
  /** The same each time this mail is handed over: what is made of it is made once for this ID. */
  id: string;
  emailDatabaseId: string;
  /** Normalised, of the envelope. It may be a reply address, which no log, error or answer shows (SU-067). */
  recipient: string;
  /** `''` for an empty one, null when the provider does not tell. */
  returnPath: string | null;
  /** SU-055. False for one that cannot be read. */
  verified: boolean;
  verdicts: Verdicts;
  original: Buffer;
  /** Null when it cannot be read (`UnreadableMail`). Read here, once for all its recipients: it takes a second and 0.7 GB at worst. */
  read: ReadMail | null;
  /** The original is the ledger's, for 30 days: keep `id` and not this. */
  storageKey: string;
  receivedAt: Date;
};
/** What was told of a mail that is given up: enough for an entry that says so. `from` and `subject` are the sender's words. `stored`: the original is here for 30 days all the same. */
export type LostMail = Pick<InboundMail, 'id' | 'emailDatabaseId' | 'recipient' | 'returnPath' | 'receivedAt'> & { from: string | null; subject: string | null; stored: boolean };
export type LostReason = { code: 'gone' | 'too_large' | 'connection_deleted' | 'not_fetched' | 'not_taken'; message: string };

export type MailConsumer = {
  /** Kept with each mail it claims. Never change it. */
  name: string;
  /** Whether an address is one of its own. Asked once for each mail, before anything of it is read. It takes no lock. */
  claims: (tx: Db, recipient: string) => Promise<boolean>;
  /** Again after a stop, or when it threw. Its transaction calls `stillWaits` after its own locks. `databaseId`: which of its databases took it. */
  take: (ctx: AppContext, mail: InboundMail) => Promise<{ outcome: string; databaseId?: string }>;
  /**
   * Again after a stop too, as `take`, and `stillWaits` is asked as there. When nobody could say for a day whose a mail is, as `claims` threw,
   * every consumer is given it: one that is not its own is left alone, before `stillWaits` is asked, which ends it. What fails is thrown, and it comes again.
   */
  lost: (ctx: AppContext, mail: LostMail, reason: LostReason) => Promise<void>;
};
const consumers = new Map<string, MailConsumer>();
export const registerConsumer = (consumer: MailConsumer): void => void consumers.set(consumer.name, consumer);

/**
 * Held until the transaction ends. False once it was dealt with, stored after all, or its sender erased: the consumer then writes nothing. For a
 * mail that is lost it also ends it here, so that the entry and the end are one: another worker could otherwise still get it in between.
 */
export async function stillWaits(tx: Db, mail: Pick<InboundMail, 'id'> | LostMail): Promise<boolean> {
  if ('stored' in mail) return endLost(tx, mail);
  return (await tx.execute(sql`select 1 from email_inbound_mail where id = ${mail.id} and state = 'fetched' for update`)).rows.length > 0;
}

// --- Taking notice --------------------------------------------------------------------------------

const ROWS = 500;

/** SU-054: committed when it returns, and once for each message and recipient. What is for no receiving domain of this connection is left alone. Answers how many are new. */
export async function storeNotices(ctx: AppContext, connection: Pick<EmailConnectionRow, 'id' | 'emailDatabaseId'>, notices: readonly ReceivedNotice[]): Promise<number> {
  if (notices.length === 0) return 0;
  return ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, connection.emailDatabaseId);
    const registered = await registeredOn(tx, connection.id);
    const text = (value: string | null, most: number) => (value === null ? null : sanitizeText(value.slice(0, most)));
    const rows = notices.flatMap(({ providerMessageId, recipients, receivedAt, returnPath, from, subject, locator }) =>
      recipients.flatMap((written) => {
        const recipient = keyOf(written);
        if (!registered.has(domainOf(recipient))) return [];
        const notice = { returnPath: text(returnPath, 1_000), from: text(from, 1_000), subject: text(subject, 2_000), locator };
        return [{ id: newId('emailInboundMail'), emailDatabaseId: connection.emailDatabaseId, connectionId: connection.id, providerMessageId, recipient, notice, receivedAt }];
      }),
    );
    // In one order: two that bring the same would otherwise wait for each other.
    const order = ({ providerMessageId, recipient }: (typeof rows)[number]) => `${providerMessageId} ${recipient}`;
    rows.sort((a, b) => (order(a) < order(b) ? -1 : 1));
    const last = new Map<string, Date>();
    let stored = 0;
    for (let at = 0; at < rows.length; at += ROWS) {
      const added = await tx.insert(emailInboundMail).values(rows.slice(at, at + ROWS)).onConflictDoNothing().returning({ recipient: emailInboundMail.recipient, receivedAt: emailInboundMail.receivedAt });
      stored += added.length;
      for (const { recipient, receivedAt } of added) {
        const name = domainOf(recipient);
        if (receivedAt > (last.get(name) ?? new Date(0))) last.set(name, receivedAt);
      }
    }
    for (const [name, at] of [...last].sort()) {
      await tx.execute(sql`update email_receiving_domains set last_mail_at = greatest(last_mail_at, ${at.toISOString()}::timestamptz) where connection_id = ${connection.id} and name = ${name}`);
    }
    return stored;
  });
}

/** A post for a domain that the settings of the connection still name and that was deleted here is as one for none of ours: its event is stored, and counted once. */
export async function forRegistered(db: Db, connectionId: string, events: readonly ReceivedEvent[]): Promise<ReceivedEvent[]> {
  if (!events.some(({ notice }) => notice)) return [...events];
  const registered = await registeredOn(db, connectionId);
  return events.map((event) => (event.notice && !event.notice.recipients.some((one) => registered.has(domainOf(keyOf(one)))) ? { ...event, notice: null } : event));
}

/** One that Inlet could write to nobody at is at our domain all the same: it is counted with those that nobody uses. */
function keyOf(written: string): string {
  const known = normalizeAddress(written);
  if (known) return known.key;
  const text = sanitizeText(written).trim().toLowerCase();
  const at = text.lastIndexOf('@');
  return `${text.slice(0, Math.max(0, at)).slice(0, 320)}@${domainToASCII(text.slice(at + 1))}`;
}
const domainOf = (key: string): string => key.slice(key.lastIndexOf('@') + 1);

// --- Dealing with it --------------------------------------------------------------------------------

type Row = typeof emailInboundMail.$inferSelect;
type Message = { emailDatabaseId: string; connectionId: string; providerMessageId: string };

/** The ten seconds of other calls are short for 40 MB. Of a fetch, and of each use of the storage. Tests shorten it. */
export const mailTimings = { limitMs: 60_000 };
const FORGET_LIMIT_MS = 10_000;
/** 2 seconds, doubled, up to an hour. */
const waitAfter = (attempts: SQL): SQL => sql`make_interval(secs => least(3600, power(2, least(${attempts}, 12))))`;
const GIVE_UP_MS = 24 * 3_600_000;
/** The doubled waits up to one hour. What waited a day because the server was off or held is still tried this often. */
const TRIES_MIN = 12;
/** A message may be told of twice, for two of our domains. One that nobody claimed by the first is deleted after the second had time to come. */
const UNREAD_WAITS_MS = 3_600_000;
/** Of the recipients of one message. */
const AT_ONCE = 100;

const tired = ({ attempts, createdAt }: Row): boolean => attempts > TRIES_MIN && Date.now() - createdAt.getTime() > GIVE_UP_MS;
const isStored = ({ state, storageKey }: Row): boolean => state !== 'stored' && storageKey !== null;
const ofMessage = ({ connectionId, providerMessageId }: Message) => and(eq(emailInboundMail.connectionId, connectionId), eq(emailInboundMail.providerMessageId, providerMessageId));
const idsOf = (rows: readonly Row[]): string[] => rows.map(({ id }) => id);

/**
 * The worker's pass: one message after the other, since reading one may take 0.7 GB. Answers how many. While an email database is held
 * nothing of it is fetched or deleted at the provider: the server this backup is of has it to take.
 *
 * ponytail: one queue for all connections. A provider that hangs holds the others for one limit, a minute, and then all of its mail that is due waits (`stalled`);
 * what arrives for it meanwhile costs another. One queue for each connection, with a turn for the reading, if that is ever felt.
 */
export async function takeMail(ctx: AppContext, stopping: () => boolean = () => false, signal?: AbortSignal): Promise<number> {
  let dealt = 0;
  // Without any consumer nothing could be claimed, and all of it would be deleted.
  while (!stopping() && consumers.size > 0) {
    const leased = await lease(ctx);
    if (leased === null) break;
    await deal(ctx, leased.message, leased.leases, signal);
    dealt += 1;
  }
  return dealt;
}

/** `until` tells this lease from a later one: who comes back after it ended puts nothing off. */
type Lease = { id: string; until: string };

/** Five minutes, or the wait after a failure where that is longer: one whose reading ends the process has then failed like any other. */
async function lease(ctx: AppContext): Promise<{ message: Message; leases: Lease[] } | null> {
  const open = sql`(m.state in ('stored', 'fetched') or m.forgotten_at is null) and m.next_attempt_at <= now()`;
  const { rows } = await ctx.db.execute<Message & Lease>(sql`
    with due as (
      select m.connection_id, m.provider_message_id from email_inbound_mail m join email_databases d on d.id = m.email_database_id
      where ${open} and ${releasedSql(ctx.env.INLET_EMAIL_HOLD)} order by m.next_attempt_at limit 1 for update of m skip locked
    ), mine as (
      select m.id from email_inbound_mail m join due on due.connection_id = m.connection_id and due.provider_message_id = m.provider_message_id
      where ${open} order by m.id limit ${AT_ONCE} for update of m skip locked
    )
    update email_inbound_mail m set attempts = least(m.attempts + 1, 30000), next_attempt_at = now() + greatest(interval '5 minutes', ${waitAfter(sql`m.attempts + 1`)}) from mine where m.id = mine.id
    returning m.id, m.next_attempt_at::text as until, m.email_database_id as "emailDatabaseId", m.connection_id as "connectionId", m.provider_message_id as "providerMessageId"`);
  const [first] = rows;
  return first ? { message: first, leases: rows.map(({ id, until }) => ({ id, until })) } : null;
}

async function deal(ctx: AppContext, message: Message, leases: readonly Lease[], stopping?: AbortSignal): Promise<void> {
  const ids = leases.map(({ id }) => id);
  const mine = (state: Row['state']) => ctx.db.select().from(emailInboundMail).where(and(inArray(emailInboundMail.id, ids), eq(emailInboundMail.state, state))).orderBy(asc(emailInboundMail.id));
  /** What fails is tried again by itself, and holds back none of the other steps. */
  const trying = async (rows: readonly string[], work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      if (!stopping?.aborted) ctx.log.warn({ error: errorName(error), connectionId: message.connectionId }, 'mail that arrived could not be dealt with, it is tried again');
      await again(ctx, message.connectionId, leases.filter(({ id }) => rows.includes(id)), error, stopping?.aborted === true);
    }
  };

  const [connection] = await ctx.db.select().from(emailConnections).where(eq(emailConnections.id, message.connectionId));
  let original: Buffer | undefined;
  await trying(ids, async () => {
    try {
      await decide(ctx, message, ids);
    } catch (error) {
      // Whose they are cannot be said, and that has its end too.
      const late = (await mine('stored')).filter((row) => row.consumer === null && tired(row));
      if (late.length === 0) throw error;
      await giveUp(ctx, late, { code: 'not_fetched', message: 'For 24 hours Inlet could not find out whose it is, so it was not taken from the provider.' });
      return;
    }
    const waiting = await mine('stored');
    if (waiting.length === 0) return;
    // Nothing can fetch it any more. The connection may go while its mail waits: it is often deleted because it does not answer, which would keep it for a day.
    if (!connection) return giveUp(ctx, waiting, { code: 'connection_deleted', message: 'The connection that received it was deleted before Inlet had fetched it.' });
    const late = waiting.filter(tired);
    if (late.length > 0) await giveUp(ctx, late, { code: 'not_fetched', message: `Inlet tried for 24 hours to get it from the provider. ${late[0]!.problem ?? ''}`.trim() });
    const rows = waiting.filter((row) => !late.includes(row));
    if (rows.length === 0) return;
    try {
      original = await fetchOriginal(ctx, connection, rows, stopping);
    } catch (error) {
      if (!(error instanceof ReceivingFailure) || error.reason === 'denied') throw error;
      await giveUp(ctx, rows, { code: error.reason, message: error.message });
    }
  });

  let read: ReadMail | null | undefined;
  for (const row of await mine('fetched')) {
    if (stopping?.aborted) {
      await again(ctx, message.connectionId, leases.filter(({ id }) => id === row.id), null, true);
      continue;
    }
    await trying([row.id], async () => {
      if (tired(row)) return giveUp(ctx, [row], { code: 'not_taken', message: `Inlet has it, and could not add it to a conversation for 24 hours. ${row.problem ?? ''}`.trim() });
      original ??= await storedOriginal(ctx, row, stopping);
      if (read === undefined) read = await readMail(original).catch((error: unknown) => {
        if (error instanceof UnreadableMail) return null;
        throw error;
      });
      await handOver(ctx, connection, row, original, read);
    });
  }
  await trying(ids, () => forget(ctx, message, connection, stopping));
}

/** No sooner than the rest of its connection, when that hangs: each message would otherwise come back alone, for a limit of its own. `interrupted` by the end of the process: it counts for nothing, and the next one begins with it. */
async function again(ctx: AppContext, connectionId: string, leases: readonly Lease[], error: unknown, interrupted = false): Promise<void> {
  const these = sql`(id, next_attempt_at) in (select * from unnest(${sql.param(leases.map(({ id }) => id))}::text[], ${sql.param(leases.map(({ until }) => until))}::timestamptz[])) and (state in ('stored', 'fetched') or forgotten_at is null)`;
  if (interrupted) await ctx.db.execute(sql`update email_inbound_mail set attempts = greatest(attempts - 1, 0), next_attempt_at = now() where ${these}`);
  else await ctx.db.execute(sql`update email_inbound_mail set problem = ${wordsOf(error)}, next_attempt_at = now() + ${waitAfter(sql`greatest(attempts, ${hangs.get(connectionId) ?? 0}::int)`)} where ${these}`);
}

/** How often each provider reached its limit in a row, by connection. In memory: after a start it begins again with short waits. */
const hangs = new Map<string, number>();
/** By the doubled waits, a little over two hours. */
const HANGS_TOLD = 13;
/** As a start does. For tests. */
export const forgetHangs = (): void => hangs.clear();

/**
 * A provider reached its limit: all of its messages that are due wait, in one statement, or the others would wait for a limit of each. It is no try of
 * theirs, or a backlog would be given up without having been asked for. The wait is of the connection, and doubles until the provider answers.
 */
async function stalled(ctx: AppContext, connectionId: string, of: SQL): Promise<void> {
  const inARow = (hangs.get(connectionId) ?? 0) + 1;
  hangs.set(connectionId, inARow);
  await ctx.db.execute(sql`update email_inbound_mail set next_attempt_at = now() + ${waitAfter(sql`${inARow}::int`)} where connection_id = ${connectionId} and ${of} and next_attempt_at <= now()`);
  // Its mail is tried less often than once an hour each, so none may be given up for days. Asked again at each one, since the incident outlives the count.
  if (inARow >= HANGS_TOLD) await openReceivingProblem(ctx, connectionId, 'hanging', { code: 'mail_hanging', message: `The provider tells of mail and does not hand it over: ${inARow} requests in a row had no answer in time. Look at its status and at the connection. The mail waits there, and Inlet goes on asking.` });
}

/** Whatever it said, it hangs no more. The incident may be of before a restart, so it is asked for each time. */
async function answered(ctx: AppContext, connection: Pick<EmailConnectionRow, 'id' | 'emailDatabaseId'>): Promise<void> {
  hangs.delete(connection.id);
  await ctx.db.transaction((tx) => receivingRecovered(tx, connection, 'hanging'));
}

/** No longer than its limit, nor than the process, also where `work` does not listen to its signal. */
export async function within<T>(limitMs: number, stopping: AbortSignal | undefined, who: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = timeLimit(limitMs, stopping);
  return new Promise<T>((resolve, reject) => {
    const over = () => reject(new TooLate(`${who} did not answer in time.`));
    if (signal.aborted) return over();
    signal.addEventListener('abort', over, { once: true });
    work(signal).then(resolve, reject).finally(() => signal.removeEventListener('abort', over));
  });
}

/** What an adapter said in its own words. Those of a library or of a consumer may quote an address, a reply address included, so they are neither kept nor logged. */
class NotFetched extends Error {
  override name = 'NotFetched';
}
class TooLate extends Error {
  override name = 'TooLate';
}
const isOfAdapter = (error: unknown): error is Error => error instanceof Error && error.constructor === Error && !('code' in error) && error.cause === undefined;
const wordsOf = (error: unknown): string => sanitizeText((error instanceof ReceivingFailure || error instanceof NotFetched || error instanceof TooLate ? error.message : `It failed with ${errorName(error)}.`).slice(0, 500));

/** The message's rows, held in one order. */
const holdAll = (tx: Db, message: Message): Promise<Row[]> => tx.select().from(emailInboundMail).where(ofMessage(message)).orderBy(asc(emailInboundMail.id)).for('update');

/**
 * Before anything of it is read: whose it is (EM-247), and where its original goes. The key is written before the upload, so that
 * whatever deletes the row deletes the object, and a second try writes over the first.
 */
async function decide(ctx: AppContext, message: Message, ids: readonly string[]): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, message.emailDatabaseId);
    const all = await holdAll(tx, message);
    const mine = all.filter(({ id, state }) => state === 'stored' && ids.includes(id));
    if (mine.length === 0) return;
    const over = { state: 'done' as const, attempts: 0, problem: null, storageKey: null };
    // Told of again for another recipient, after its sender was erased (EM-146).
    if (all.some(({ outcome }) => outcome === ERASED)) {
      await tx.update(emailInboundMail).set({ ...over, outcome: ERASED, notice: WITHOUT_NAMES }).where(inArray(emailInboundMail.id, idsOf(mine)));
      return;
    }
    const registered = await registeredOn(tx, message.connectionId);
    const wanted: Row[] = [];
    const unknown = new Map<string, number>();
    for (const row of mine) {
      const consumer = row.consumer ?? (await claimedBy(tx, row.recipient));
      if (consumer !== null) {
        // Its tries to be fetched begin here: those before were of whoever could not say whose it is.
        if (row.consumer === null) await tx.update(emailInboundMail).set({ consumer, attempts: 1 }).where(eq(emailInboundMail.id, row.id));
        wanted.push(row);
        continue;
      }
      const domain = domainOf(row.recipient);
      // Its domain was deleted here meanwhile: what the provider has of it is not ours to delete.
      const ours = registered.has(domain);
      await tx.update(emailInboundMail).set({ ...over, ...(ours ? {} : { forgottenAt: new Date(), notice: null }) }).where(eq(emailInboundMail.id, row.id));
      if (ours) unknown.set(domain, (unknown.get(domain) ?? 0) + 1);
    }
    for (const [name, n] of [...unknown].sort()) await tx.update(emailReceivingDomains).set({ unknownMail: sql`${emailReceivingDomains.unknownMail} + ${n}` }).where(and(eq(emailReceivingDomains.connectionId, message.connectionId), eq(emailReceivingDomains.name, name)));
    if (wanted.length === 0) return;
    const has = all.find(isStored);
    const set = has
      ? { state: 'fetched' as const, attempts: 0, problem: null, storageKey: has.storageKey, bytes: has.bytes, verdicts: has.verdicts }
      : { storageKey: all.find(({ storageKey }) => storageKey !== null)?.storageKey ?? `email/${message.emailDatabaseId}/inbound/${wanted[0]!.id}.eml` };
    await tx.update(emailInboundMail).set(set).where(inArray(emailInboundMail.id, idsOf(wanted)));
  });
}

const registeredOn = async (db: Db, connectionId: string): Promise<Set<string>> =>
  new Set((await db.select({ name: emailReceivingDomains.name }).from(emailReceivingDomains).where(eq(emailReceivingDomains.connectionId, connectionId))).map(({ name }) => name));

async function claimedBy(tx: Db, recipient: string): Promise<string | null> {
  for (const consumer of consumers.values()) if (await consumer.claims(tx, recipient)) return consumer.name;
  return null;
}

const noticeOf = ({ notice, providerMessageId, recipient, receivedAt }: Row): ReceivedNotice => {
  if (notice === null) throw new Error('Nothing is known of this message any more.');
  return { ...notice, providerMessageId, recipients: [recipient], receivedAt };
};

function receiveOf(ctx: AppContext, connection: EmailConnectionRow) {
  const { receive } = clientOf(ctx, connection);
  if (!receive) throw new Error('This connection does not receive mail.');
  return receive;
}

/** In our storage, and then on the rows. */
async function fetchOriginal(ctx: AppContext, connection: EmailConnectionRow, rows: readonly Row[], stopping?: AbortSignal): Promise<Buffer> {
  const receive = receiveOf(ctx, connection);
  const { original, verdicts } = await within(mailTimings.limitMs, stopping, 'The provider', (signal) => receive.fetch(noticeOf(rows[0]!), signal)).catch(async (error: unknown) => {
    if (!stopping?.aborted) await (error instanceof TooLate ? stalled(ctx, connection.id, sql`state = 'stored'`) : answered(ctx, connection));
    throw isOfAdapter(error) ? new NotFetched(error.message) : error;
  });
  await answered(ctx, connection);
  const [now] = await ctx.db.select({ key: emailInboundMail.storageKey, state: emailInboundMail.state }).from(emailInboundMail).where(eq(emailInboundMail.id, rows[0]!.id));
  // Erased, or the email database deleted, while it came; or another worker has stored it.
  if (!now?.key || now.state !== 'stored') return original;
  const storageKey = now.key;
  await within(mailTimings.limitMs, stopping, 'The storage of Inlet', (signal) => ctx.storage.putBound(storageKey, original, 'message/rfc822', signal));
  const kept = await ctx.db.transaction(async (tx) => {
    const updated = await tx
      .update(emailInboundMail)
      .set({ state: 'fetched', verdicts, bytes: original.length, attempts: 0, problem: null })
      .where(and(inArray(emailInboundMail.id, idsOf(rows)), eq(emailInboundMail.state, 'stored'), eq(emailInboundMail.storageKey, storageKey)))
      .returning({ id: emailInboundMail.id });
    if (updated.length > 0) await endLostProblem(tx, connection);
    return updated.length > 0;
  });
  // Whoever took the key off purges it again once no upload can still arrive. This is for one that was held up for longer than that.
  if (!kept) await ctx.db.transaction((tx) => releaseOriginals(tx, [storageKey]));
  return original;
}

const storedOriginal = (ctx: AppContext, { storageKey }: Row, stopping?: AbortSignal): Promise<Buffer> =>
  within(mailTimings.limitMs, stopping, 'The storage of Inlet', async (signal) => {
    const object = storageKey === null ? null : await ctx.storage.get(storageKey, signal);
    if (!object) throw new Error('The original is not in the storage of Inlet.');
    return buffer(addAbortSignal(signal, object.stream));
  });

async function handOver(ctx: AppContext, connection: EmailConnectionRow | undefined, row: Row, original: Buffer, read: ReadMail | null): Promise<void> {
  const { id, emailDatabaseId, recipient, receivedAt, storageKey } = row;
  // Asked again: the recipient before this one may have found a virus (`dropInfected`).
  const [now] = await ctx.db.select({ verdicts: emailInboundMail.verdicts }).from(emailInboundMail).where(eq(emailInboundMail.id, id));
  const verdicts = now?.verdicts ?? row.verdicts;
  const { outcome, databaseId = null } = await consumerNamed(row.consumer).take(ctx, {
    id, emailDatabaseId, recipient, receivedAt, original, read, storageKey: storageKey!, verdicts: verdicts!, returnPath: noticeOf(row).returnPath,
    // Without its connection nobody knows any more what its verdicts say.
    verified: connection !== undefined && read !== null && verified(verdicts!, capabilitiesOf(connection), read),
  });
  await ctx.db.transaction(async (tx) => {
    const { rowCount } = await tx.update(emailInboundMail).set({ state: 'done', outcome: outcome.slice(0, 100), consumerDatabaseId: databaseId, attempts: 0, problem: null }).where(and(eq(emailInboundMail.id, id), eq(emailInboundMail.state, 'fetched')));
    // Of no database, as when whoever it was for is gone since it was claimed: nobody could ever open it.
    if (rowCount && databaseId === null) {
      await deleteOriginals(tx, sql`select ${id}::text`);
      await forgetReplyAddresses(tx, sql`select ${id}::text`);
    }
  });
}

function consumerNamed(name: string | null): MailConsumer {
  const found = consumers.get(name ?? '');
  if (!found) throw new Error('What takes this mail is not part of this server.');
  return found;
}

/** SU-054. The rows were read before a call that may have taken long: another worker may have stored the message since, and then nothing is given up. */
async function giveUp(ctx: AppContext, rows: readonly Row[], reason: LostReason): Promise<void> {
  for (const row of rows) {
    const { id, emailDatabaseId, recipient, receivedAt } = row;
    const { returnPath, from, subject } = noticeOf(row);
    const mail: LostMail = { id, emailDatabaseId, recipient, receivedAt, returnPath, from, subject, stored: isStored(row) };
    const waits = await ctx.db.transaction(async (tx) => {
      const held = await holdLost(tx, mail);
      if (held) await tx.update(emailInboundMail).set({ problem: reason.message.slice(0, 500) }).where(eq(emailInboundMail.id, id));
      return held !== null;
    });
    if (!waits) continue;
    // Where nobody claimed it, all of them are told. When one could not write it, it may be the one it is for: it is not ended, and they are told again.
    const told = await Promise.allSettled((row.consumer === null ? [...consumers.keys()] : [row.consumer]).map(async (name) => consumerNamed(name).lost(ctx, mail, reason)));
    for (const one of told) {
      if (one.status === 'fulfilled') continue;
      await openReceivingProblem(ctx, row.connectionId, 'lost', { code: 'mail_lost', message: `A message is given up, and that could not be written in a conversation yet. ${reason.message}` });
      throw one.reason;
    }
    // One that had nothing to write did not end it.
    await ctx.db.transaction((tx) => endLost(tx, mail));
  }
}

/** The rows of its message, held, while it waits as it did when it was given up; null otherwise. Another recipient's original is its own too. */
async function holdLost(tx: Db, { id, stored }: LostMail): Promise<{ row: Row; all: Row[] } | null> {
  const [found] = await tx.select().from(emailInboundMail).where(eq(emailInboundMail.id, id));
  if (!found) return null;
  const all = await holdAll(tx, found);
  const row = all.find((one) => one.id === id);
  return row && row.state === (stored ? 'fetched' : 'stored') && (stored || !all.some(isStored)) ? { row, all } : null;
}

/** What Inlet never stored stays at the provider, where a person may still find it. */
async function endLost(tx: Db, mail: LostMail): Promise<boolean> {
  await lockEmailDatabase(tx, mail.emailDatabaseId);
  const [connection] = await tx
    .select({ id: emailConnections.id, emailDatabaseId: emailConnections.emailDatabaseId, name: emailConnections.name })
    .from(emailConnections)
    .where(sql`${emailConnections.id} = (select connection_id from email_inbound_mail where id = ${mail.id})`)
    .for('key share');
  const held = await holdLost(tx, mail);
  if (!held) return false;
  const { row, all } = held;
  const now = new Date();
  await tx.update(emailInboundMail).set({ state: 'failed', attempts: 0, ...(mail.stored ? {} : { storageKey: null, notice: null, forgottenAt: now }) }).where(eq(emailInboundMail.id, row.id));
  if (!mail.stored) {
    await tx.update(emailInboundMail).set({ forgottenAt: now, notice: null }).where(and(inArray(emailInboundMail.id, idsOf(all)), eq(emailInboundMail.state, 'done'), sql`${emailInboundMail.forgottenAt} is null`));
    await releaseOriginals(tx, [row.storageKey], true);
  }
  // A connection that was deleted meanwhile has no incident any more, and nobody would close it.
  if (connection) await receivingProblem(tx, connection, 'lost', { code: 'mail_lost', message: `A message was given up. ${row.problem ?? ''}`.trim() });
  return true;
}

/** Deletes the provider's copy, once no recipient of ours needs it. */
async function forget(ctx: AppContext, message: Message, connection: EmailConnectionRow | undefined, stopping?: AbortSignal): Promise<void> {
  const all = await ctx.db.select().from(emailInboundMail).where(ofMessage(message)).orderBy(asc(emailInboundMail.id));
  const left = all.filter(({ forgottenAt, state }) => forgottenAt === null && state !== 'stored');
  const [first] = left;
  // One that still waits for its original does this for all of them when it has it.
  if (!first) return;
  const later = (seconds: number) => ctx.db.execute(sql`update email_inbound_mail set next_attempt_at = now() + make_interval(secs => ${seconds}) where id = any(${sql.param(idsOf(left.filter(({ state }) => state !== 'fetched')))}::text[])`);
  if (all.some(({ state }) => state === 'stored')) return void (await later(3_600));
  // One of them was given up and never stored: a person may still find it there.
  const given = all.some(({ state }) => state === 'failed') && !all.some(isStored);
  if (!given && all.every(({ consumer, outcome }) => consumer === null && outcome === null)) {
    const wait = Math.max(...all.map(({ createdAt }) => createdAt.getTime())) + UNREAD_WAITS_MS - Date.now();
    if (wait > 0) return void (await later(Math.ceil(wait / 1_000)));
  }
  if (connection && !given && !tired(first)) {
    const receive = receiveOf(ctx, connection);
    await within(FORGET_LIMIT_MS, stopping, 'The provider', (signal) => receive.forget(noticeOf(first), signal)).catch(async (error: unknown) => {
      if (error instanceof TooLate) {
        if (!stopping?.aborted) await stalled(ctx, connection.id, sql`state in ('done', 'failed') and forgotten_at is null`);
        throw error;
      }
      if (!(error instanceof ReceivingFailure && error.reason === 'gone')) {
        await answered(ctx, connection);
        throw error;
      }
    });
    await answered(ctx, connection);
  } else if (connection && !given) ctx.log.warn({ connectionId: connection.id }, 'the copy of a message that Inlet has could not be deleted at a mail provider, and stays there');
  // The notice says who wrote for as long as the original is here, so that an erasure finds both.
  await ctx.db.update(emailInboundMail).set({ forgottenAt: new Date(), notice: sql`case when ${emailInboundMail.storageKey} is null then null else ${emailInboundMail.notice} end` }).where(inArray(emailInboundMail.id, idsOf(left)));
}

// --- The incident of a connection ---------------------------------------------------------------------

/** Not for a connection that was deleted meanwhile: nobody would close it. */
export async function openReceivingProblem(ctx: AppContext, connectionId: string, about: ReceivingTrouble, reason: { code: string; message: string }): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    const [connection] = await tx.select({ id: emailConnections.id, emailDatabaseId: emailConnections.emailDatabaseId, name: emailConnections.name }).from(emailConnections).where(eq(emailConnections.id, connectionId)).for('key share');
    if (connection) await receivingProblem(tx, connection, about, reason);
  });
}

/** Lost mail is over once another message was had, and after a day at the soonest, so that somebody sees it. */
async function endLostProblem(tx: Db, connection: Pick<EmailConnectionRow, 'id' | 'emailDatabaseId'>): Promise<void> {
  const old = and(eq(emailIncidents.emailDatabaseId, connection.emailDatabaseId), eq(emailIncidents.kind, 'receiving'), eq(emailIncidents.subject, receivingSubject(connection.id, 'lost')), sql`${emailIncidents.closedAt} is null and ${emailIncidents.openedAt} < now() - interval '1 day'`);
  if ((await tx.$count(emailIncidents, old)) > 0) await receivingRecovered(tx, connection, 'lost');
}

// --- Letting go --------------------------------------------------------------------------------------------

/** SU-140. */
const KEPT_DAYS = 30;

/** Called in the transaction that took these keys off some rows, after it did: what no row names any more is deleted. `uploading`: of a row in state `stored`, whose original may be on its way (`enqueuePurge`). */
export async function releaseOriginals(tx: Db, keys: readonly (string | null)[], uploading = false): Promise<void> {
  const given = [...new Set(keys.flatMap((key) => key ?? []))].sort();
  if (given.length === 0) return;
  // Two that let go of the last two rows of a message would each still see the other's.
  for (const key of given) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const named = new Set((await tx.select({ key: emailInboundMail.storageKey }).from(emailInboundMail).where(isAnyOf(emailInboundMail.storageKey, given))).map(({ key }) => key));
  await enqueuePurge(tx, given.filter((key) => !named.has(key)), uploading);
}

/** What is left of a row whose original goes before its 30 days: without a name in it, and with what the provider's copy is deleted by. Whatever its state, it is over. */
const WITHOUT_ORIGINAL = () => ({ state: 'done' as const, attempts: 0, problem: null, storageKey: null, notice: sql`case when ${emailInboundMail.forgottenAt} is null then ${WITHOUT_NAMES} end` });

/**
 * SU-060: a virus was found in the original of this mail, which goes at once, whichever rows name it: one message has one original for all its
 * recipients. A recipient that still waits has their entry first. Their row then says that a virus was found, as if by the provider, so that nothing
 * but the text is kept and the last of them ends it, even if the scanner is away by then. `made`: by the consumer that has just taken `id`, whose mail ends with this.
 */
export async function dropInfected(tx: Db, id: string, made?: { outcome: string; databaseId?: string }): Promise<void> {
  const m = emailInboundMail;
  const [mail] = await tx.select({ key: m.storageKey }).from(m).where(eq(m.id, id));
  if (!mail?.key) return;
  // In the order of everybody who holds several (`holdAll`, `deleteOriginals`).
  const held = await tx.select({ id: m.id, state: m.state }).from(m).where(eq(m.storageKey, mail.key)).orderBy(asc(m.id)).for('update');
  const waiting = held.filter((row) => row.id !== id && row.state === 'fetched').map((row) => row.id);
  if (waiting.length > 0) await tx.update(m).set({ verdicts: sql`${m.verdicts} || '{"virus":"fail"}'::jsonb` }).where(inArray(m.id, waiting));
  await tx.update(m).set(WITHOUT_ORIGINAL()).where(inArray(m.id, held.flatMap((row) => (waiting.includes(row.id) ? [] : [row.id]))));
  if (made) await tx.update(m).set({ outcome: made.outcome.slice(0, 100), consumerDatabaseId: made.databaseId ?? null }).where(eq(m.id, id));
  await releaseOriginals(tx, [mail.key]);
}

const IS_REPLY_ADDRESS = sql`recipient ~ '^r[a-z2-7]{26}@'`;
/** Whether mail was for the reply address of one of these rows of `support_participants` (SU-067), which has a hash of it alone. */
export const isFor = (participants: SQL) =>
  sql`(${IS_REPLY_ADDRESS} and encode(sha256(convert_to(split_part(recipient, '@', 1), 'UTF8')), 'hex') in (select reply_hash from support_participants where ${participants} and reply_hash is not null))`;

/**
 * SU-067, SU-142: the reply addresses of whoever goes, written over in the rows that `ids` yields. That of somebody who stays, and a support address, are what a notice that is
 * told again is known by. `participants`: those who go; without them, all: nobody has these addresses any more. Before their rows go, and with those of `ids` held.
 */
export async function forgetReplyAddresses(tx: Db, ids: SQL, participants?: SQL): Promise<void> {
  await tx.execute(sql`update email_inbound_mail set recipient = 'gone-' || id || substring(recipient from '@.*$') where id in (${ids}) and ${participants ? isFor(participants) : IS_REPLY_ADDRESS}`);
}

/**
 * With what was made of them (SU-004, SU-018): the originals of the rows that `ids` yields, each unless another row names it. In statements for all
 * of them, since a database may have received a hundred thousand, and no lock for each key would hold those. Every row that names one of them is
 * locked instead, in one order: whoever else lets go of one has done so by then, or waits. The conversations are locked before.
 */
export async function deleteOriginals(tx: Db, ids: SQL): Promise<void> {
  const keys = sql`select storage_key from email_inbound_mail where id in (${ids}) and storage_key is not null`;
  await tx.execute(sql`select count(*) from (select id from email_inbound_mail where id in (select id from email_inbound_mail where storage_key in (${keys}) union (${ids})) order by id for update) held`);
  await tx.execute(sql`
    insert into storage_purge_queue (storage_key)
    select distinct mine.storage_key from email_inbound_mail mine where mine.id in (${ids}) and mine.storage_key is not null
       and not exists (select 1 from email_inbound_mail other where other.storage_key = mine.storage_key and other.id not in (${ids}))`);
  await tx.update(emailInboundMail).set(WITHOUT_ORIGINAL()).where(sql`${emailInboundMail.id} in (${ids})`);
}

/** What is not dealt with stays, however old: an email database may be held for longer. */
export async function forgetOldMail(db: Db, databaseId: string, most: number): Promise<number> {
  return db.transaction(async (tx) => {
    const { rows } = await tx.execute<{ key: string | null }>(sql`
      delete from email_inbound_mail where id in (
        select id from email_inbound_mail where email_database_id = ${databaseId} and created_at < now() - make_interval(days => ${KEPT_DAYS}) and state in ('done', 'failed') and forgotten_at is not null
        order by created_at limit ${most} for update skip locked) returning storage_key as key`);
    await releaseOriginals(tx, rows.map(({ key }) => key));
    return rows.length;
  });
}

// --- Erasing --------------------------------------------------------------------------------------------------

const ERASED = 'erased';
const WITHOUT_NAMES = sql`jsonb_build_object('returnPath', null, 'from', null, 'subject', null, 'locator', ${emailInboundMail.notice} -> 'locator')`;

/** The addresses of a `From` header, without the name before them, which may be written like somebody else's address. */
const addressesOf = (text: string | null): string[] => {
  const bare = (text ?? '').replace(/"(?:[^"\\]|\\.)*"/g, '');
  return (bare.includes('<') ? [...bare.matchAll(/<([^<>]*)>/g)].map(([, one]) => one!) : bare.split(',')).flatMap((one) => normalizeAddress(one)?.key ?? []);
};

/** The name before the address, as their mail program wrote it. */
export const nameIn = (from: string | null): string | null => (from === null ? null : addressParser(from, { flatten: true })[0]?.name.trim() || null);

/** The messages written from one of these addresses, among the rows whose notice names one. */
export async function mailWrittenBy(db: Db, keys: readonly string[], naming: ReturnType<typeof sql>): Promise<{ ids: string[]; messages: number }> {
  const rows = await db.select().from(emailInboundMail).where(naming).orderBy(asc(emailInboundMail.id));
  const theirs = rows.filter(({ notice }) => [...addressesOf(notice?.from ?? null), ...addressesOf(notice?.returnPath ?? null)].some((key) => keys.includes(key)));
  return { ids: idsOf(theirs), messages: new Set(theirs.map(({ connectionId, providerMessageId }) => `${connectionId} ${providerMessageId}`)).size };
}

/** With the rows that share an original with one of these, which whoever lets go of originals holds too, all in one order. */
export const withSiblings = (ids: readonly string[]) => sql`
  select id from email_inbound_mail where id = any(${sql.param([...ids])}::text[])
  union select id from email_inbound_mail where storage_key in (select storage_key from email_inbound_mail where id = any(${sql.param([...ids])}::text[]) and storage_key is not null)`;

/**
 * EM-146: neither handed over any more nor kept. The rows stay, without a name, so that the provider's copy goes too and nothing told again brings it back.
 * Every row that names one of the originals is locked, as in `deleteOriginals`, and there is no lock for each key: a person may have written twenty thousand.
 * `skipLocked`: for a caller who has messages or counters in hand already, which whoever deals with one of these may be waiting for. A message is then passed over whole.
 */
export async function eraseMail(tx: Db, ids: readonly string[], skipLocked = false): Promise<void> {
  if (ids.length === 0) return;
  const { rows: all } = skipLocked ? await tx.execute<{ id: string; storage_key: string | null }>(sql`select id, storage_key from email_inbound_mail where id in (${withSiblings(ids)})`) : { rows: [] };
  const { rows: held } = await tx.execute<{ id: string; state: string; storage_key: string | null }>(sql`select id, state, storage_key from email_inbound_mail where id in (${withSiblings(ids)}) order by id for update ${skipLocked ? sql`skip locked` : sql``}`);
  const inHand = new Set(held.map(({ id }) => id));
  const elsewhere = new Set(all.flatMap(({ id, storage_key: key }) => (key === null || inHand.has(id) ? [] : [key])));
  const asked = new Set(ids);
  const mine = held.filter(({ id, storage_key: key }) => asked.has(id) && (key === null || !elsewhere.has(key)));
  await tx
    .update(emailInboundMail)
    .set({ state: 'done', outcome: ERASED, storageKey: null, verdicts: null, problem: null, attempts: 0, nextAttemptAt: new Date(), notice: sql`case when ${emailInboundMail.forgottenAt} is null then ${WITHOUT_NAMES} end` })
    .where(sql`${emailInboundMail.id} = any(${sql.param(mine.map(({ id }) => id))}::text[])`);
  const purge = async (rows: typeof mine, at: SQL) => {
    const keys = [...new Set(rows.flatMap(({ storage_key: key }) => key ?? []))];
    if (keys.length > 0) await tx.execute(sql`
      insert into storage_purge_queue (storage_key, next_attempt_at)
      select key, ${at} from unnest(${sql.param(keys)}::text[]) as gone (key) where not exists (select 1 from email_inbound_mail m where m.storage_key = gone.key)`);
  };
  await purge(mine, sql`now()`);
  // Its upload may be under way (`enqueuePurge`).
  await purge(mine.filter(({ state }) => state === 'stored'), UPLOADS_OVER);
}
