import { buffer } from 'node:stream/consumers';
import { domainToASCII } from 'node:url';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { newId, sanitizeText } from '@inlet/shared';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../../context.js';
import type { Db } from '../../../db/index.js';
import { emailConnections, emailInboundMail, emailIncidents, emailReceivingDomains, type EmailConnectionRow } from '../../../db/schema.js';
import { enqueuePurge } from '../../purge.js';
import { lockEmailDatabase } from '../databases.js';
import { releasedSql } from '../hold.js';
import { receivingProblem, receivingRecovered } from '../notices.js';
import { callSignal, capabilitiesOf, clientOf, errorName } from '../provider-clients.js';
import { ReceivingFailure, verified, type ReceivedNotice, type Verdicts } from '../providers/contract.js';
import { readMail, UnreadableMail, type ReadMail } from './read.js';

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
  /** Again after a stop too, as `take`. */
  lost: (ctx: AppContext, mail: LostMail, reason: LostReason) => Promise<void>;
};
const consumers = new Map<string, MailConsumer>();
export const registerConsumer = (consumer: MailConsumer): void => void consumers.set(consumer.name, consumer);

/** Held until the transaction ends. False once it was dealt with, or its sender erased meanwhile: the consumer then writes nothing. */
export async function stillWaits(tx: Db, id: string): Promise<boolean> {
  return (await tx.execute(sql`select 1 from email_inbound_mail where id = ${id} and state in ('stored', 'fetched') for update`)).rows.length > 0;
}

// --- Taking notice --------------------------------------------------------------------------------

const ROWS = 500;

/** SU-054: committed when it returns, and once for each message and recipient. What is for no receiving domain of this connection is left alone. Answers how many are new. */
export async function storeNotices(ctx: AppContext, connection: Pick<EmailConnectionRow, 'id' | 'emailDatabaseId'>, notices: readonly ReceivedNotice[]): Promise<number> {
  if (notices.length === 0) return 0;
  return ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, connection.emailDatabaseId);
    const registered = new Set((await tx.select({ name: emailReceivingDomains.name }).from(emailReceivingDomains).where(eq(emailReceivingDomains.connectionId, connection.id))).map(({ name }) => name));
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

const LEASE = sql`now() + interval '5 minutes'`;
/** The ten seconds of other calls are short for 40 MB. */
const FETCH_LIMIT_MS = 60_000;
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
 * ponytail: one queue for all connections, so a provider that hangs holds the others for a minute at each try. One for each connection, with a turn for the reading, if that is ever felt.
 */
export async function takeMail(ctx: AppContext, stopping: () => boolean = () => false, signal?: AbortSignal): Promise<number> {
  let dealt = 0;
  // Without any consumer nothing could be claimed, and all of it would be deleted.
  while (!stopping() && consumers.size > 0) {
    const leased = await lease(ctx);
    if (leased === null) break;
    await deal(ctx, leased.message, leased.ids, signal);
    dealt += 1;
  }
  return dealt;
}

async function lease(ctx: AppContext): Promise<{ message: Message; ids: string[] } | null> {
  const open = sql`(m.state in ('stored', 'fetched') or m.forgotten_at is null) and m.next_attempt_at <= now()`;
  const { rows } = await ctx.db.execute<Message & { id: string }>(sql`
    with due as (
      select m.connection_id, m.provider_message_id from email_inbound_mail m join email_databases d on d.id = m.email_database_id
      where ${open} and ${releasedSql(ctx.env.INLET_EMAIL_HOLD)} order by m.next_attempt_at limit 1 for update of m skip locked
    ), mine as (
      select m.id from email_inbound_mail m join due on due.connection_id = m.connection_id and due.provider_message_id = m.provider_message_id
      where ${open} order by m.id limit ${AT_ONCE} for update of m skip locked
    )
    update email_inbound_mail m set attempts = least(m.attempts + 1, 30000), next_attempt_at = ${LEASE} from mine where m.id = mine.id
    returning m.id, m.email_database_id as "emailDatabaseId", m.connection_id as "connectionId", m.provider_message_id as "providerMessageId"`);
  const [first] = rows;
  return first ? { message: first, ids: rows.map(({ id }) => id) } : null;
}

async function deal(ctx: AppContext, message: Message, ids: string[], stopping?: AbortSignal): Promise<void> {
  const mine = (state: Row['state']) => ctx.db.select().from(emailInboundMail).where(and(inArray(emailInboundMail.id, ids), eq(emailInboundMail.state, state))).orderBy(asc(emailInboundMail.id));
  /** What fails is tried again by itself, and holds back none of the other steps. */
  const trying = async (rows: readonly string[], work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      if (!stopping?.aborted) ctx.log.warn({ error: errorName(error), connectionId: message.connectionId }, 'mail that arrived could not be dealt with, it is tried again');
      await again(ctx, rows, error, stopping?.aborted === true);
    }
  };

  const [connection] = await ctx.db.select().from(emailConnections).where(eq(emailConnections.id, message.connectionId));
  let original: Buffer | undefined;
  await trying(ids, async () => {
    await decide(ctx, message, ids);
    const waiting = await mine('stored');
    if (waiting.length === 0) return;
    // Nothing can fetch it any more. The connection may go while its mail waits: it is often deleted because it does not answer, which would keep it for a day.
    if (!connection) return giveUp(ctx, message, undefined, waiting, { code: 'connection_deleted', message: 'The connection that received it was deleted before Inlet had fetched it.' });
    const late = waiting.filter(tired);
    if (late.length > 0) await giveUp(ctx, message, connection, late, { code: 'not_fetched', message: `Inlet tried for 24 hours to get it from the provider. ${late[0]!.problem ?? ''}`.trim() });
    const rows = waiting.filter((row) => !late.includes(row));
    if (rows.length === 0) return;
    try {
      original = await fetchOriginal(ctx, connection, rows, stopping);
    } catch (error) {
      if (!(error instanceof ReceivingFailure) || error.reason === 'denied') throw error;
      await giveUp(ctx, message, connection, rows, { code: error.reason, message: error.message });
    }
  });

  let read: ReadMail | null | undefined;
  for (const row of await mine('fetched')) {
    if (stopping?.aborted) {
      await again(ctx, [row.id], null, true);
      continue;
    }
    await trying([row.id], async () => {
      if (tired(row)) return giveUp(ctx, message, connection, [row], { code: 'not_taken', message: `Inlet has it, and could not add it to a conversation for 24 hours. ${row.problem ?? ''}`.trim() });
      original ??= await storedOriginal(ctx, row);
      if (read === undefined) read = await readMail(original).catch((error: unknown) => {
        if (error instanceof UnreadableMail) return null;
        throw error;
      });
      await handOver(ctx, connection, row, original, read);
    });
  }
  await trying(ids, () => forget(ctx, message, connection));
}

/** 2 seconds, doubled, up to an hour. `interrupted` by the end of the process: it counts for nothing, and the next one begins with it. */
async function again(ctx: AppContext, ids: readonly string[], error: unknown, interrupted = false): Promise<void> {
  const these = sql`id = any(${sql.param([...ids])}::text[]) and (state in ('stored', 'fetched') or forgotten_at is null)`;
  if (interrupted) await ctx.db.execute(sql`update email_inbound_mail set attempts = greatest(attempts - 1, 0), next_attempt_at = now() where ${these}`);
  else await ctx.db.execute(sql`update email_inbound_mail set problem = ${wordsOf(error)}, next_attempt_at = now() + make_interval(secs => least(3600, power(2, least(attempts, 12)))) where ${these}`);
}

/** What an adapter said in its own words. Those of a library or of a consumer may quote an address, a reply address included, so they are neither kept nor logged. */
class NotFetched extends Error {
  override name = 'NotFetched';
}
const isOfAdapter = (error: unknown): error is Error => error instanceof Error && error.constructor === Error && !('code' in error) && error.cause === undefined;
const wordsOf = (error: unknown): string => sanitizeText((error instanceof ReceivingFailure || error instanceof NotFetched ? error.message : `It failed with ${errorName(error)}.`).slice(0, 500));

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
    const over = { state: 'done' as const, attempts: 0, problem: null, storageKey: null, nextAttemptAt: new Date() };
    // Told of again for another recipient, after its sender was erased (EM-146).
    if (all.some(({ outcome }) => outcome === ERASED)) {
      await tx.update(emailInboundMail).set({ ...over, outcome: ERASED, notice: WITHOUT_NAMES }).where(inArray(emailInboundMail.id, idsOf(mine)));
      return;
    }
    const registered = (await tx.select({ name: emailReceivingDomains.name }).from(emailReceivingDomains).where(eq(emailReceivingDomains.connectionId, message.connectionId))).map(({ name }) => name);
    const wanted: Row[] = [];
    const unknown = new Map<string, number>();
    for (const row of mine) {
      const consumer = row.consumer ?? (await claimedBy(tx, row.recipient));
      if (consumer !== null) {
        if (row.consumer === null) await tx.update(emailInboundMail).set({ consumer }).where(eq(emailInboundMail.id, row.id));
        wanted.push(row);
        continue;
      }
      const domain = domainOf(row.recipient);
      // Its domain was deleted here meanwhile: what the provider has of it is not ours to delete.
      const ours = registered.includes(domain);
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
  const limit = AbortSignal.timeout(FETCH_LIMIT_MS);
  const { original, verdicts } = await receiveOf(ctx, connection).fetch(noticeOf(rows[0]!), stopping ? AbortSignal.any([limit, stopping]) : limit).catch((error: unknown) => {
    throw isOfAdapter(error) ? new NotFetched(error.message) : error;
  });
  const storageKey = (await ctx.db.select({ key: emailInboundMail.storageKey }).from(emailInboundMail).where(eq(emailInboundMail.id, rows[0]!.id)))[0]?.key;
  // Erased, or the email database deleted, while it came.
  if (!storageKey) return original;
  await ctx.storage.putBound(storageKey, original, 'message/rfc822');
  const kept = await ctx.db.transaction(async (tx) => {
    const updated = await tx
      .update(emailInboundMail)
      .set({ state: 'fetched', verdicts, bytes: original.length, attempts: 0, problem: null })
      .where(and(inArray(emailInboundMail.id, idsOf(rows)), eq(emailInboundMail.state, 'stored'), eq(emailInboundMail.storageKey, storageKey)))
      .returning({ id: emailInboundMail.id });
    if (updated.length > 0) await endReceivingProblem(tx, connection, 'mail_lost');
    return updated.length > 0;
  });
  // Its deletion may have been carried out before the upload.
  if (!kept && (await ctx.db.$count(emailInboundMail, eq(emailInboundMail.storageKey, storageKey))) === 0) await ctx.storage.delete(storageKey);
  return original;
}

async function storedOriginal(ctx: AppContext, { storageKey }: Row): Promise<Buffer> {
  const object = storageKey === null ? null : await ctx.storage.get(storageKey);
  if (!object) throw new Error('The original is not in the storage of Inlet.');
  return buffer(object.stream);
}

async function handOver(ctx: AppContext, connection: EmailConnectionRow | undefined, row: Row, original: Buffer, read: ReadMail | null): Promise<void> {
  const { id, emailDatabaseId, recipient, receivedAt, storageKey, verdicts } = row;
  const { outcome, databaseId = null } = await consumerOf(row).take(ctx, {
    id, emailDatabaseId, recipient, receivedAt, original, read, storageKey: storageKey!, verdicts: verdicts!, returnPath: noticeOf(row).returnPath,
    // Without its connection nobody knows any more what its verdicts say.
    verified: connection !== undefined && read !== null && verified(verdicts!, capabilitiesOf(connection), read),
  });
  await ctx.db.update(emailInboundMail).set({ state: 'done', outcome: outcome.slice(0, 100), consumerDatabaseId: databaseId, attempts: 0, problem: null, nextAttemptAt: new Date() }).where(and(eq(emailInboundMail.id, id), eq(emailInboundMail.state, 'fetched')));
}

function consumerOf({ consumer }: Row): MailConsumer {
  const found = consumers.get(consumer ?? '');
  if (!found) throw new Error('What takes this mail is not part of this server.');
  return found;
}

/** SU-054. What Inlet never stored stays at the provider, where a person may still find it. */
async function giveUp(ctx: AppContext, message: Message, connection: EmailConnectionRow | undefined, rows: readonly Row[], reason: LostReason): Promise<void> {
  for (const row of rows) {
    const { id, emailDatabaseId, recipient, receivedAt } = row;
    const { returnPath, from, subject } = noticeOf(row);
    const stored = isStored(row);
    await consumerOf(row).lost(ctx, { id, emailDatabaseId, recipient, receivedAt, returnPath, from, subject, stored }, reason);
    await ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, emailDatabaseId);
      const all = await holdAll(tx, message);
      const now = new Date();
      const [failed] = await tx
        .update(emailInboundMail)
        .set({ state: 'failed', problem: reason.message.slice(0, 500), attempts: 0, nextAttemptAt: now, ...(stored ? {} : { storageKey: null, notice: null, forgottenAt: now }) })
        .where(and(eq(emailInboundMail.id, id), inArray(emailInboundMail.state, ['stored', 'fetched'])))
        .returning({ id: emailInboundMail.id });
      if (!failed) return;
      if (!stored) {
        await tx.update(emailInboundMail).set({ forgottenAt: now, notice: null }).where(and(inArray(emailInboundMail.id, idsOf(all)), eq(emailInboundMail.state, 'done'), sql`${emailInboundMail.forgottenAt} is null`));
        await releaseOriginals(tx, [row.storageKey]);
      }
      if (connection) await receivingProblem(tx, connection, { code: 'mail_lost', message: `A message was given up. ${reason.message}` });
    });
  }
}

/** Deletes the provider's copy, once no recipient of ours needs it. */
async function forget(ctx: AppContext, message: Message, connection: EmailConnectionRow | undefined): Promise<void> {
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
    await receiveOf(ctx, connection).forget(noticeOf(first), callSignal()).catch((error: unknown) => {
      if (!(error instanceof ReceivingFailure && error.reason === 'gone')) throw error;
    });
  } else if (connection && !given) ctx.log.warn({ connectionId: connection.id }, 'the copy of a message that Inlet has could not be deleted at a mail provider, and stays there');
  // The notice says who wrote for as long as the original is here, so that an erasure finds both.
  await ctx.db.update(emailInboundMail).set({ forgottenAt: new Date(), notice: sql`case when ${emailInboundMail.storageKey} is null then null else ${emailInboundMail.notice} end` }).where(inArray(emailInboundMail.id, idsOf(left)));
}

// --- The incident of a connection ---------------------------------------------------------------------

/** One that is over: reading at the first success, and lost mail after a day, so that somebody sees it. */
export async function endReceivingProblem(tx: Db, connection: Pick<EmailConnectionRow, 'id' | 'emailDatabaseId'>, code: 'mail_unreadable' | 'mail_lost'): Promise<void> {
  const open = and(eq(emailIncidents.emailDatabaseId, connection.emailDatabaseId), eq(emailIncidents.kind, 'receiving'), eq(emailIncidents.subject, connection.id), sql`${emailIncidents.closedAt} is null and ${emailIncidents.figures} ->> 'code' = ${code}`, code === 'mail_lost' ? sql`${emailIncidents.openedAt} < now() - interval '1 day'` : undefined);
  if ((await tx.$count(emailIncidents, open)) > 0) await receivingRecovered(tx, connection);
}

// --- Letting go --------------------------------------------------------------------------------------------

/** SU-140. */
const KEPT_DAYS = 30;

/** Called in the transaction that took these keys off some rows, after it did: what no row names any more is deleted. */
export async function releaseOriginals(tx: Db, keys: readonly (string | null)[]): Promise<void> {
  const given = [...new Set(keys.flatMap((key) => key ?? []))].sort();
  if (given.length === 0) return;
  // Two that let go of the last two rows of a message would each still see the other's.
  for (const key of given) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const named = new Set((await tx.select({ key: emailInboundMail.storageKey }).from(emailInboundMail).where(inArray(emailInboundMail.storageKey, given))).map(({ key }) => key));
  await enqueuePurge(tx, given.filter((key) => !named.has(key)));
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

/** The messages written from one of these addresses, among the rows whose notice names one. */
export async function mailWrittenBy(db: Db, keys: readonly string[], naming: ReturnType<typeof sql>): Promise<{ ids: string[]; messages: number }> {
  const rows = await db.select().from(emailInboundMail).where(naming).orderBy(asc(emailInboundMail.id));
  const theirs = rows.filter(({ notice }) => [...addressesOf(notice?.from ?? null), ...addressesOf(notice?.returnPath ?? null)].some((key) => keys.includes(key)));
  return { ids: idsOf(theirs), messages: new Set(theirs.map(({ connectionId, providerMessageId }) => `${connectionId} ${providerMessageId}`)).size };
}

/** EM-146: neither handed over any more nor kept. The rows stay, without a name, so that the provider's copy goes too and nothing told again brings it back. */
export async function eraseMail(tx: Db, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const held = await tx.select().from(emailInboundMail).where(inArray(emailInboundMail.id, [...ids])).orderBy(asc(emailInboundMail.id)).for('update');
  await tx
    .update(emailInboundMail)
    .set({ state: 'done', outcome: ERASED, storageKey: null, verdicts: null, problem: null, attempts: 0, nextAttemptAt: new Date(), notice: sql`case when ${emailInboundMail.forgottenAt} is null then ${WITHOUT_NAMES} end` })
    .where(inArray(emailInboundMail.id, idsOf(held)));
  await releaseOriginals(tx, held.map(({ storageKey }) => storageKey));
}
