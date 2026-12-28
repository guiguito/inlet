import { sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { namesSql } from '../email/erasure.js';
import { mailWrittenBy } from '../email/inbound/mail.js';
import { forgetRecipient } from '../email/states.js';
import { mailRows, purgeMail } from './files.js';
import { placeOf } from './inbound.js';
import { countsSql } from './timeline.js';

/**
 * What a deletion leaves of mail (SU-004, SU-018, SU-142): the messages sent for a conversation, in the log of the email database; and, of somebody whose address is
 * erased, what came from it in conversations that are somebody else's and stay.
 *
 * **Locks**, after every conversation: the email databases, the ledger, then messages and counters, all of a transaction in one statement each. Whoever deals with a mail or
 * releases a reply takes them in this order too, with one conversation in hand.
 */

const texts = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;

// --- What was sent ---------------------------------------------------------------------------------------------

/** Any of the project: a support database may have been linked to another one before. Whoever deletes one takes it alone, then its ledger, so it comes before the ledger here too. */
export const holdEmailDatabases = (tx: Db, databaseId: string) =>
  tx.execute(sql`select id from email_databases where project_id = (select project_id from support_databases where id = ${databaseId}) order by id for key share`);

/** Of whole conversations: replies and acknowledgements, to whomever they went. */
export const emailsOf = async (tx: Db, conversationIds: readonly string[]): Promise<string[]> =>
  (await tx.execute<{ id: string }>(sql`select message_id as id from support_emails where conversation_id = any(${texts(conversationIds)})`)).rows.map(({ id }) => id);

/** SU-018: they lose their address, what the provider said and its payloads, and what waits is withdrawn. Before their rows of `support_emails` go. */
export async function forgetEmails(tx: Db, messageIds: readonly string[], reason: 'conversation_deleted' | 'support_database_deleted'): Promise<void> {
  if (messageIds.length > 0) await forgetRecipient(tx, sql`false`, { ids: messageIds, reason });
}

/** Of a support database that is being deleted: what it sent, and the tests of its addresses that wait (SU-053), which are messages of the email database. */
const sentBy = (databaseId: string, most: SQL) => sql`
  select id from (
    select m.id from support_emails x join email_messages m on m.id = x.message_id where x.support_database_id = ${databaseId} and not m.address_removed
    union select m.id from support_addresses a join email_messages m on m.address_normalized = a.address and m.sending_kind = 'diagnostic' and m.state in ('pending', 'queued', 'sending') and not m.address_removed
     where a.support_database_id = ${databaseId}
  ) sent order by id ${most}`;
const FORGOTTEN_AT_ONCE = 1_000;

/**
 * Before the deletion, and apart from it: whoever withdraws messages holds their counters until the end, and the cascade may take a minute, which every other reply through that
 * email database would wait for. A deletion that then fails is asked for again.
 */
export async function forgetEmailsOfDatabase(ctx: AppContext, databaseId: string): Promise<void> {
  for (let more = true; more; ) more = await ctx.db.transaction((tx) => forgetSentBy(tx, databaseId, sql`limit ${FORGOTTEN_AT_ONCE}`));
}
/** In the transaction of the deletion, which holds the database: what was sent since. */
export async function forgetSentBy(tx: Db, databaseId: string, most: SQL = sql``): Promise<boolean> {
  await holdEmailDatabases(tx, databaseId);
  const { rows } = await tx.execute<{ id: string }>(sentBy(databaseId, most));
  await forgetEmails(tx, rows.map(({ id }) => id), 'support_database_deleted');
  return rows.length > 0;
}

// --- What an address left in the conversations of others (SU-142) ------------------------------------------------

/** One conversation that stays. */
export type Trace = {
  conversationId: string;
  /** Rows of whom a member added, by this address. */
  participantIds: string[];
  /** What came from the address, whoever it was taken for. */
  entryIds: string[];
  /** What others wrote below which their mail program quotes it. */
  quotingIds: string[];
  /** What others sent it a copy of: its original names it, and nothing else does once `cc` is written again. */
  copiedIds: string[];
};

/**
 * Where it takes part, wrote, stands in copy, or was written to, `except` those that go whole.
 *
 * ponytail: the copies are looked for in all that came by email here, by the index of the senders: a second for some hundred thousand messages. An index on `cc` if that is ever felt.
 */
export async function conversationsBeside(db: Db, databaseId: string, key: string, except: readonly string[]): Promise<string[]> {
  const { rows } = await db.execute<{ id: string }>(sql`
    select id from (
      select conversation_id as id from support_participants where support_database_id = ${databaseId} and lower(email) = ${key} and added_at is not null
      union select conversation_id from support_entries where support_database_id = ${databaseId} and sender_address = ${key}
      union select conversation_id from support_entries where support_database_id = ${databaseId} and sender_address is not null and cc @> ${texts([key])}
      union select x.conversation_id from email_messages m join support_emails x on x.message_id = m.id where m.address_normalized = ${key} and x.support_database_id = ${databaseId} and x.conversation_id is not null
    ) beside where id <> all(${texts(except)}) order by id`);
  return rows.map(({ id }) => id);
}

/** Shorter lines are in many a letter, such as a greeting. */
const LINE_MIN = 20;
const LINES_MAX = 200;

export async function traceIn(db: Db, conversationId: string, key: string): Promise<Trace> {
  const { rows: participants } = await db.execute<{ id: string }>(sql`select id from support_participants where conversation_id = ${conversationId} and lower(email) = ${key} and added_at is not null`);
  const participantIds = participants.map(({ id }) => id);
  const { rows: entries } = await db.execute<{ id: string; text: string }>(sql`
    select id, text from support_entries where conversation_id = ${conversationId} and kind = 'message' and (sender_address = ${key} or participant_id = any(${texts(participantIds)}))`);
  const entryIds = entries.map(({ id }) => id);
  const lines = [...new Set(entries.flatMap(({ text }) => text.split('\n').map((line) => line.trim())).filter((line) => line.length >= LINE_MIN))].slice(0, LINES_MAX);
  const { rows: quoting } = await db.execute<{ id: string }>(sql`
    select id from support_entries where conversation_id = ${conversationId} and folded_text is not null and id <> all(${texts(entryIds)})
       and (${namesSql(sql`folded_text`, [key])} or exists (select 1 from unnest(${texts(lines)}) as l (line) where position(l.line in folded_text) > 0))`);
  const { rows: copied } = await db.execute<{ id: string }>(sql`select id from support_entries where conversation_id = ${conversationId} and cc @> ${texts([key])} and id <> all(${texts(entryIds)})`);
  return { conversationId, participantIds, entryIds, quotingIds: quoting.map(({ id }) => id), copiedIds: copied.map(({ id }) => id) };
}

/**
 * Rows of the ledger: `erased`, of what the conversations hold and of what came from the address and waits, or made nothing here; `without`, of the mail of others that quotes it or was sent to it in copy.
 * That of another support database stays, whatever it holds.
 */
export async function mailToForget(db: Db, databaseId: string, key: string | null, wholeIds: readonly string[], traces: readonly Trace[]): Promise<{ erased: string[]; without: string[] }> {
  const rowsOf = async (query: SQL) => (await db.execute<{ id: string }>(query)).rows.map(({ id }) => id);
  const entries = (ids: readonly string[]) => sql`select unnest(${texts(ids)})`;
  const isLeft = (rows: SQL) => sql`select id from email_inbound_mail where id in (${rows}) and outcome is distinct from 'erased'`;
  const erased = [
    ...(await rowsOf(isLeft(mailRows(sql`select id from support_entries where conversation_id = any(${texts(wholeIds)})`, databaseId)))),
    ...(await rowsOf(isLeft(mailRows(entries(traces.flatMap(({ entryIds }) => entryIds)), databaseId)))),
    ...(key === null ? [] : await writtenTo(db, databaseId, key)),
  ];
  const without = await rowsOf(mailRows(entries(traces.flatMap(({ quotingIds, copiedIds }) => [...quotingIds, ...copiedIds])), databaseId));
  return { erased: [...new Set(erased)], without };
}

/** What this address sent to this support database: dealt with, or on its way to a conversation. */
async function writtenTo(db: Db, databaseId: string, key: string): Promise<string[]> {
  const { rows } = await db.execute<{ id: string; recipient: string }>(sql`
    select id, recipient, consumer_database_id from email_inbound_mail
     where email_database_id in (select id from email_databases where project_id = (select project_id from support_databases where id = ${databaseId}))
       and (consumer_database_id = ${databaseId} or state in ('stored', 'fetched')) and ${namesSql(sql`notice::text`, [key])}`);
  if (rows.length === 0) return [];
  const { ids } = await mailWrittenBy(db, [key], sql`id = any(${texts(rows.map(({ id }) => id))})`);
  const theirs: string[] = [];
  for (const { id, recipient, consumer_database_id: taken } of rows as { id: string; recipient: string; consumer_database_id: string | null }[]) {
    if (ids.includes(id) && (taken ?? (await placeOf(db, recipient))?.databaseId) === databaseId) theirs.push(id);
  }
  return theirs;
}

/** The emails of a conversation that stays that went to the address. */
export async function emailsTo(db: Db, key: string, traces: readonly Trace[]): Promise<string[]> {
  if (traces.length === 0) return [];
  const { rows } = await db.execute<{ id: string }>(sql`
    select x.message_id as id from support_emails x left join email_messages m on m.id = x.message_id
     where x.conversation_id = any(${texts(traces.map(({ conversationId }) => conversationId))}) and (m.address_normalized = ${key} or x.participant_id = any(${texts(traces.flatMap(({ participantIds }) => participantIds))}))`);
  return rows.map(({ id }) => id);
}

/** What mail quotes is a copy that a program made of what they wrote, and its HTML and original are two more. What whoever sent it wrote themselves stays, as text. */
const QUOTED = JSON.stringify([{ name: 'What it quotes', reason: 'erased' }]);

/** As that of a mail without one (inbound.ts). */
const NO_SUBJECT = 'No subject';

/**
 * Under the lock of the conversation, once its mail and `emailIds`, those that went to the address, are forgotten. The conversation keeps its state: it is the team's to say whose turn it is.
 * Answers the files that went, and whether the application of the person shows it otherwise now.
 */
export async function takeOut(tx: Db, databaseId: string, key: string, { conversationId, participantIds, entryIds, quotingIds }: Trace, emailIds: readonly string[]): Promise<{ storageKeys: string[]; shown: boolean }> {
  const ids = texts(entryIds);
  const { rows: files } = await tx.execute<{ storage_key: string }>(sql`insert into storage_purge_queue (storage_key) select storage_key from support_attachments where entry_id = any(${ids}) returning storage_key`);
  await purgeMail(tx, sql`select unnest(${texts([...entryIds, ...quotingIds])})`, databaseId);
  await tx.execute(sql`update support_entries set folded_text = null, html_key = null, left_out = coalesce(left_out, '[]'::jsonb) || ${QUOTED}::jsonb where id = any(${texts(quotingIds)})`);
  await tx.execute(sql`update support_entries set cc = array_remove(cc, ${key}) where conversation_id = ${conversationId} and cc @> ${texts([key])}`);
  // Where a member has given the person another address since, they had begun it from this one: its subject and their name are of what goes.
  const { rows: begun } = await tx.execute<{ subject: string }>(sql`
    update support_conversations c set subject = ${NO_SUBJECT} from support_conversations was where was.id = c.id and c.id = ${conversationId} and c.source = 'email' and c.subject <> ${NO_SUBJECT}
       and exists (select 1 from support_entries e where e.id = any(${ids}) and (e.details ->> 'subject' = c.subject or starts_with(e.text, c.subject))) returning was.subject`);
  for (const { subject } of begun) {
    await tx.execute(sql`update support_emails set subject = replace(subject, ${subject}, ${NO_SUBJECT}) where conversation_id = ${conversationId}`);
    for (const end of ['from', 'to']) await tx.execute(sql`update support_entries set details = jsonb_set(details, array[${end}], to_jsonb(${NO_SUBJECT}::text)) where conversation_id = ${conversationId} and activity_kind = 'subject_changed' and details ->> ${end} = ${subject}`);
  }
  await tx.execute(sql`update support_participants set name = null where conversation_id = ${conversationId} and added_at is null and id in (select participant_id from support_entries where id = any(${ids}))`);
  const { rows: gone } = await tx.execute<{ client_position: number | null }>(sql`delete from support_entries where id = any(${ids}) returning client_position`);
  // Whoever had the address before a member gave another one keeps their row, and the thread of what was sent there names what they wrote from it.
  await tx.execute(sql`delete from support_emails where participant_id = any(${texts(participantIds)})`);
  await tx.execute(sql`update support_emails set headers = '[]' where message_id = any(${texts(emailIds)})`);
  await tx.execute(sql`delete from support_participants where id = any(${texts(participantIds)})`);
  const shown = gone.some(({ client_position: at }) => at !== null);
  if (gone.length > 0) {
    const counted = (which: SQL) => sql`(select ${which}(m.created_at) from support_entries m where m.conversation_id = c.id and m.kind = 'message' and ${countsSql('m')}`;
    await tx.execute(sql`
      update support_conversations c set last_person_at = ${counted(sql`max`)}), awaiting_since = case when c.awaiting_since is not null then ${counted(sql`min`)} and m.created_at >= c.awaiting_since) end,
        client_epoch = c.client_epoch + ${shown ? 1 : 0}
       where c.id = ${conversationId}`);
  }
  return { storageKeys: files.map((row) => row.storage_key), shown };
}
