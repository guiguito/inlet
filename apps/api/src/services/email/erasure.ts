import { domainToUnicode } from 'node:url';
import { and, eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import { normalizeAddress, slugOf, type NormalizedAddress, type SegmentDefinition, type SegmentRule, type SendingDraft } from '@inlet/shared/email';
import { isAnyOf } from '../../db/any.js';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailContacts, emailCustomEvents, emailImports, emailSegments, emailSendings, emailSuppressions, type EmailContactRow, type EmailDatabaseRow, type EmailImportRow, type EmailTemplateContent } from '../../db/schema.js';
import { enqueuePurge } from '../purge.js';
import type { Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { removeContact } from './contacts.js';
import { afterCommit, lockAddress } from './contacts-transaction.js';
import { lockEmailDatabase } from './databases.js';
import { forgetInEventStore } from './event-store.js';
import { deleteOriginals, eraseMail, forgetReplyAddresses, isFor, mailWrittenBy, withSiblings } from './inbound/mail.js';
import { readCsv, readUtf8 } from './import-csv.js';
import { firstFree } from './issue-pages.js';
import { forgetContentVersions } from './outgoing.js';
import { processEvents } from './provider-events.js';
import { forgetRecipient } from './states.js';
import { addressHash, heldAddress } from './suppressions.js';
import { forgetTrackedLinks } from './tracked-links.js';
import { deliveriesAbout } from './webhook-events.js';

/**
 * The project's erasure in an email database (EM-145, EM-146, Foundations FD-033): a user ID, or an address, contact or not.
 *
 * The person is the contact who has the user ID or the address, else the one who had the address before (EM-023), with every
 * address Inlet can tell was theirs. All of it goes but the keyed hashes of what they left or are suppressed for (EM-057),
 * and for a day the times of the confirmations sent to them (EM-035). Messages stay in the counts and name nobody.
 *
 * What a later piece stores about a person is added to `eraseFromEmail` and to `email-erasure.test.ts`, which looks for the
 * address, the user ID and the contact ID in every column of every table.
 */

export type EmailErasureSubject = { kind: 'user'; id: string } | { kind: 'address'; address: NormalizedAddress };
export type EmailErasureCounts = { contacts: number; messages: number; suppressions: number; webhookDeliveries: number; importFiles: number; /** EM-631. */ customEvents: number; /** Messages they wrote, waiting or with their original here (SU-054). */ receivedMail: number };

type Person = {
  contacts: EmailContactRow[];
  /** Addresses that are theirs, and their former ones, which somebody else may have written to since. */
  keys: string[];
  formerKeys: string[];
  hashes: string[];
  userIds: string[];
};

async function findPerson(db: Db, database: EmailDatabaseRow, subject: EmailErasureSubject, hold = false): Promise<Person> {
  const asked = subject.kind === 'address' ? { key: subject.address.key, hash: addressHash(database, subject.address) } : null;
  const query = db.select().from(emailContacts).where(asked ? heldAddress(database.id, asked.hash) : and(eq(emailContacts.emailDatabaseId, database.id), eq(emailContacts.userId, (subject as { id: string }).id))).orderBy(emailContacts.id);
  const found = await (hold ? query.for('update') : query);
  // Once somebody else has the address, it is theirs (`lockHolders`).
  const held = found.some((contact) => contact.addressHash === asked?.hash);
  const contacts = found.filter((contact) => asked === null || !held || contact.addressHash === asked.hash);
  const ids = contacts.map(({ id }) => id);
  const present = contacts.map(({ addressHash: hash }) => hash);
  const given = [...new Set(contacts.flatMap(({ formerAddressHashes }) => formerAddressHashes))].filter((hash) => hash !== asked?.hash && !present.includes(hash));
  // A former address that another contact has now is that person's.
  const taken = given.length === 0 ? [] : await db.select({ hash: emailContacts.addressHash }).from(emailContacts).where(and(eq(emailContacts.emailDatabaseId, database.id), inArray(emailContacts.addressHash, given)));
  const former = given.filter((hash) => !taken.some((other) => other.hash === hash));
  // Kept as hashes only. In the clear, they are in the messages sent there and in the suppressions.
  const written = former.length === 0 ? [] : (await db.execute<{ key: string }>(sql`
    select distinct address_normalized as key from email_messages where contact_id = any(${sql.param(ids)}::text[]) and address_normalized is not null
    union select address_normalized from email_suppressions where email_database_id = ${database.id} and address_hash = any(${sql.param(former)}::text[])`)).rows;
  return {
    contacts,
    keys: [...new Set([...(asked ? [asked.key] : []), ...contacts.map(({ addressNormalized }) => addressNormalized)])],
    formerKeys: written.flatMap(({ key }) => (former.includes(addressHash(database, { key })) ? [key] : [])),
    hashes: [...new Set([...(asked ? [asked.hash] : []), ...present, ...former])],
    userIds: [...new Set([...(subject.kind === 'user' ? [subject.id] : []), ...contacts.flatMap(({ userId }) => userId ?? [])])],
  };
}

const texts = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;
const contactIds = ({ contacts }: Person) => contacts.map(({ id }) => id);

/** Their messages, the tests that show their values to somebody else, and all that were sent to an address of theirs, whoever had it then. Each branch by an index. */
const messagesOf = (databaseId: string, person: Person): SQL => sql`(contact_id = any(${texts(contactIds(person))}) or shows_contact_id = any(${texts(contactIds(person))})
  or (address_normalized = any(${texts(person.keys)}) and email_database_id = ${databaseId})
  or (address_normalized = any(${texts(person.formerKeys)}) and email_database_id = ${databaseId} and contact_id is null))`;
const suppressionsOf = (databaseId: string, { hashes, keys }: Person): SQL => sql`email_database_id = ${databaseId} and (address_hash = any(${texts(hashes)}) or address_normalized = any(${texts(keys)}))`;
const deliveriesOf = (databaseId: string, person: Person): SQL => deliveriesAbout(databaseId, { hashes: person.hashes, contactIds: contactIds(person), userIds: person.userIds });

// --- Addresses in a text ------------------------------------------------------------

/** As it may be written: its domain in its own letters too, as it stands in a link, and in base64. */
const formsOf = (key: string): string[] => {
  const at = key.lastIndexOf('@') + 1;
  return [...new Set([key, `${key.slice(0, at)}${domainToUnicode(key.slice(at))}`, encodeURIComponent(key), Buffer.from(key).toString('base64').replace(/=+$/, '')])];
};

/**
 * The address whole: neither the end of a longer one nor the start of a longer domain. In the name of a file its extension follows. Written
 * for JavaScript and for PostgreSQL alike. An address may hold any of `'=/&{` too, but in a text they stand before one, as in
 * `user='ada@example.com'`: only the apostrophe of a name is read as part of it.
 */
function addressPattern(keys: readonly string[], inFilename = false): string {
  return `(?:(?<=%[0-9a-f][0-9a-f])|(?<![a-z0-9._+-]|[a-z0-9]'))(?:${keys.flatMap(formsOf).map((form) => form.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')).join('|')})(?![a-z0-9-]${inFilename ? '' : '|\\.[a-z0-9]'})`;
}

/** Whether a column names one of them. Their letters are looked for first: over a hundred thousand notes the pattern alone takes seconds, seventy times as long. */
export const namesSql = (text: SQL, keys: readonly string[], inFilename = false): SQL =>
  sql`case when lower(${text}) like any(${texts(keys.flatMap(formsOf).map((form) => `%${form.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`))}) then ${text} ~* ${addressPattern(keys, inFilename)} else false end`;

/** What they wrote to a receiving domain (EM-247): the notices that name them, by their `From` or their return path. */
const mailOf = (db: Db, databaseId: string, person: Person) => {
  const keys = [...person.keys, ...person.formerKeys];
  return keys.length === 0 ? { ids: [], messages: 0 } : mailWrittenBy(db, keys, sql`email_database_id = ${databaseId} and ${namesSql(sql`notice::text`, keys)}`);
};

// --- Imported files -------------------------------------------------------------------

/** Those whose file names the person. ponytail: each file is read whole, a second for some hundred thousand lines, and they go after seven days. */
async function filesNaming(ctx: AppContext, database: EmailDatabaseRow, person: Person, files: readonly EmailImportRow[]): Promise<string[]> {
  const named: string[] = [];
  for (const file of files) if (await fileNames(ctx, database, person, file)) named.push(file.id);
  return named;
}

const filesOf = (db: Db, databaseId: string): Promise<EmailImportRow[]> => db.select().from(emailImports).where(and(eq(emailImports.emailDatabaseId, databaseId), isNotNull(emailImports.fileKey)));

async function fileNames(ctx: AppContext, database: EmailDatabaseRow, person: Person, file: EmailImportRow): Promise<boolean> {
  const object = file.fileKey === null ? null : await ctx.storage.get(file.fileKey);
  if (!object) return false;
  const address = person.keys.length + person.formerKeys.length === 0 ? null : new RegExp(addressPattern([...person.keys, ...person.formerKeys]), 'i');
  const hashes = new Set(person.hashes);
  // Until somebody said what the columns are, a cell that is the ID may be one.
  const columns = file.mapping?.columns.flatMap(({ to, column }) => (to === 'userId' ? [column] : []));
  let seen = false;
  /** The text as it comes, for a line that is no record too. */
  const watched = async function* (text: AsyncIterable<string>) {
    let tail = '';
    for await (const part of text) {
      seen ||= address?.test(tail + part) ?? false;
      tail = (tail + part).slice(-400);
      yield part;
    }
  };
  try {
    for await (const { cells = [] } of readCsv(watched(readUtf8(object.stream)), file.separator)) {
      seen ||= cells.some((cell, column) => {
        const text = cell.trim();
        if (person.userIds.includes(text) && (columns === undefined || columns.includes(column))) return true;
        const key = hashes.size > 0 && text.includes('@') ? normalizeAddress(text)?.key : undefined;
        return key !== undefined && hashes.has(addressHash(database, { key }));
      });
      if (seen) return true;
    }
    return seen;
  } finally {
    object.stream.destroy();
  }
}

// --- Preview ------------------------------------------------------------------------------

export async function previewEmailErasure(ctx: AppContext, database: EmailDatabaseRow, subject: EmailErasureSubject): Promise<{ counts: EmailErasureCounts; userIds: string[]; /** Of the contacts that go, by their keys. */ addresses: string[]; note: string | null }> {
  const person = await findPerson(ctx.db, database, subject);
  const { rows } = await ctx.db.execute<Omit<EmailErasureCounts, 'contacts' | 'importFiles' | 'receivedMail'>>(sql`select
    (select count(*) from email_messages where ${messagesOf(database.id, person)})::int as messages,
    (select count(*) from email_suppressions where ${suppressionsOf(database.id, person)})::int as suppressions,
    (select count(*) from email_webhook_deliveries where ${deliveriesOf(database.id, person)})::int as "webhookDeliveries",
    (select count(*) from email_custom_events where contact_id = any(${texts(contactIds(person))}))::int as "customEvents"`);
  const moved = subject.kind === 'address' && person.contacts.length > 0 && !person.contacts.some(({ addressNormalized }) => addressNormalized === subject.address.key);
  return {
    counts: { contacts: person.contacts.length, ...rows[0]!, importFiles: (await filesNaming(ctx, database, person, await filesOf(ctx.db, database.id))).length, receivedMail: (await mailOf(ctx.db, database.id, person)).messages },
    userIds: person.contacts.flatMap(({ userId }) => userId ?? []),
    addresses: person.contacts.map(({ addressNormalized }) => addressNormalized),
    note: moved ? `This address belonged to ${person.contacts.length === 1 ? 'a contact who has' : `${person.contacts.length} contacts who have`} another one now. The erasure takes ${person.contacts.length === 1 ? 'that contact' : 'them'} too.` : null,
  };
}

// --- Erasing --------------------------------------------------------------------------------

export type EmailErasurePlan = { database: EmailDatabaseRow; subject: EmailErasureSubject; /** Imports whose file was read, and those that name the person. */ read: string[]; naming: string[] };

/**
 * Before the transaction, what takes time: reading the imported files, and what a provider reported and no message has yet.
 * Those events are processed first, since one may say that the address bounced for good, which has to be remembered.
 */
export async function prepareEmailErasure(ctx: AppContext, database: EmailDatabaseRow, subject: EmailErasureSubject): Promise<EmailErasurePlan> {
  const person = await findPerson(ctx.db, database, subject);
  const files = await filesOf(ctx.db, database.id);
  const naming = await filesNaming(ctx, database, person, files);
  const keys = [...person.keys, ...person.formerKeys];
  if (keys.length > 0) {
    // ponytail: the events that wait are read whole. Beside an account that serves many applications they may be a gigabyte.
    const waiting = sql`email_database_id = ${database.id} and processed_at is null and payload is not null and ${namesSql(sql`payload::text`, keys)}`;
    for (let round = 0; round < 20; round += 1) {
      const { rows } = await ctx.db.execute(sql`select 1 from email_provider_events where ${waiting} and attempts = 0 limit 1`);
      if (rows.length === 0) break;
      await processEvents(ctx);
    }
    await ctx.db.execute(sql`update email_provider_events set payload = null where ${waiting} and attempts > 0`);
  }
  return { database, subject, read: files.map(({ id }) => id), naming };
}

/** Rows of the ledger that support gives beside those of the plans: `erased`, of the person; `without`, of somebody else, whose original quotes them. `participantIds`: whoever goes, and their reply addresses with them, whoever wrote there. */
export type ReceivedMail = { erased: readonly string[]; without: readonly string[]; participantIds: readonly string[] };
const among = (participantIds: readonly string[]) => sql`id = any(${texts(participantIds)})`;

/**
 * What the ledger holds of the person, before anything else of the email databases: whoever deals with a mail holds its row, and then asks for messages and counters
 * (services/support/inbound.ts). All of the rows are held in one statement and one order. Answers how many messages went of each plan, and whether any row did: what was made of it
 * while this waited is there now, so support looks again.
 */
export async function eraseReceivedMail(tx: Db, plans: readonly EmailErasurePlan[], { erased, without, participantIds }: ReceivedMail): Promise<{ found: boolean; messages: Map<string, number> }> {
  const theirs = new Set(erased);
  const named = new Set(without);
  const messages = new Map<string, number>();
  const cleaned: { databaseId: string; keys: string[] }[] = [];
  for (const { database: { id: databaseId }, subject, database } of plans) {
    await lockEmailDatabase(tx, databaseId);
    const person = await findPerson(tx, database, subject);
    const keys = [...person.keys, ...person.formerKeys];
    const mail = await mailOf(tx, databaseId, person);
    messages.set(databaseId, mail.messages);
    for (const id of mail.ids) theirs.add(id);
    if (keys.length === 0) continue;
    cleaned.push({ databaseId, keys });
    for (const { id } of (await tx.execute<{ id: string }>(sql`select id from email_inbound_mail where email_database_id = ${databaseId} and ${namesSql(sql`concat_ws(' ', notice::text, problem)`, keys)}`)).rows) named.add(id);
  }
  // What waits for one of them is dealt with, and finds nobody.
  if (participantIds.length > 0) for (const { id } of (await tx.execute<{ id: string }>(sql`
    select id from email_inbound_mail where email_database_id in (select e.id from email_databases e where e.project_id in (select s.project_id from support_databases s where s.id in (select support_database_id from support_participants where ${among(participantIds)})))
       and state in ('done', 'failed') and ${isFor(among(participantIds))}`)).rows) named.add(id);
  const all = [...new Set([...theirs, ...named])];
  if (all.length === 0) return { found: false, messages };
  await tx.execute(sql`select id from email_inbound_mail where id in (${withSiblings(all)}) order by id for update`);
  await eraseMail(tx, [...theirs]);
  const others = without.filter((id) => !theirs.has(id));
  if (others.length > 0) await deleteOriginals(tx, sql`select unnest(${texts(others)})`);
  if (participantIds.length > 0) await forgetReplyAddresses(tx, sql`select unnest(${texts(all)})`, among(participantIds));
  // Of the mail of others: its subject, and why it could not be had.
  for (const { databaseId, keys } of cleaned) {
    await forgetIn(tx, databaseId, keys)('email_inbound_mail', 'notice', true);
    await forgetIn(tx, databaseId, keys)('email_inbound_mail', 'problem');
  }
  return { found: theirs.size > 0, messages };
}

/** In a `contactTransaction`, with the record of the erasure, after `eraseReceivedMail`, whose figure is `receivedMail`. `contactsRemoved` once it has committed. `support`: the messages of conversations that go, of any email database. */
export async function eraseFromEmail(ctx: AppContext, tx: Db, principal: Principal, { database, subject, read, naming }: EmailErasurePlan, receivedMail: number, support: { ids: readonly string[]; reason: string; participantIds: readonly string[] }): Promise<EmailErasureCounts> {
  const databaseId = database.id;
  await lockEmailDatabase(tx, databaseId);
  // The addresses first, as every write about people: an import or a page that is making them a contact again ends before, or begins after.
  for (const hash of [...(await findPerson(tx, database, subject)).hashes].sort()) await lockAddress(tx, hash);
  const person = await findPerson(tx, database, subject, true);
  const { contacts, hashes } = person;
  const ids = contactIds(person);
  const keys = [...person.keys, ...person.formerKeys];

  // What the queue holds before messages (`recordAttempt`) is written before them here too.
  const rekeyed = keys.length > 0 ? await forgetBeforeMessages(tx, databaseId, keys) : [];
  const customEvents = await tx.$count(emailCustomEvents, isAnyOf(emailCustomEvents.contactId, ids));

  for (const key of keys) await tx.execute(sql`update email_messages set reply_to = null where lower(reply_to) = ${key} and reply_to is not null and email_database_id = ${databaseId}`);
  // Their messages of any time, and those on their way: an attempt that has begun finds no address, and its batch is not repeated (EM-224).
  const { rows: ofSupport } = await tx.execute<{ id: string }>(sql`select id from email_messages where id = any(${texts(support.ids)}) and email_database_id = ${databaseId}`);
  const alone = ofSupport.length === 0 ? 0 : (await tx.execute<{ n: number }>(sql`select count(*)::int as n from email_messages where id = any(${texts(ofSupport.map(({ id }) => id))}) and not ${messagesOf(databaseId, person)}`)).rows[0]!.n;
  const messages = (await forgetRecipient(tx, messagesOf(databaseId, person), { ids: ofSupport.map(({ id }) => id), reason: support.reason })) - alone;
  for (const contact of contacts) {
    await removeContact(tx, contact, true);
    await forgetInEventStore(tx, database, 'erasure', contact.id);
  }
  const removed = async (statement: SQL) => (await tx.execute(statement)).rowCount ?? 0;
  const suppressions = await removed(sql`delete from ${emailSuppressions} where ${suppressionsOf(databaseId, person)}`);
  const webhookDeliveries = await removed(sql`delete from email_webhook_deliveries where ${deliveriesOf(databaseId, person)}`);
  if (keys.length > 0) await forgetInDeliveries(tx, databaseId, keys, rekeyed);

  // An import that runs finds its file gone at the next line, and writes nothing of the one it is at.
  const since = (await filesOf(tx, databaseId)).filter(({ id }) => !read.includes(id));
  const files = [...naming, ...(await filesNaming(ctx, database, person, since))];
  if (files.length > 0) {
    const held = await tx.select({ fileKey: emailImports.fileKey }).from(emailImports).where(and(isAnyOf(emailImports.id, files), isNotNull(emailImports.fileKey))).orderBy(emailImports.id).for('update');
    await enqueuePurge(tx, held.flatMap(({ fileKey }) => fileKey ?? []));
    await tx.execute(sql`delete from email_import_problems where import_id = any(${texts(files)})`);
    await tx.update(emailImports).set({ fileKey: null, filesDeletedAt: new Date() }).where(isAnyOf(emailImports.id, files));
  }

  // The ceilings of a key count people, not who they are (EM-079).
  await tx.execute(sql`update email_key_reach set address_hash = 'erased:' || gen_random_uuid() where email_database_id = ${databaseId} and address_hash = any(${texts(hashes)})`);
  // Another contact who had the address before it was theirs forgets it as well.
  for (const hash of hashes) await tx.execute(sql`update email_contacts set former_address_hashes = array_remove(former_address_hashes, ${hash}) where former_address_hashes <> '{}' and former_address_hashes @> array[${hash}]::text[] and email_database_id = ${databaseId}`);
  await tx.execute(sql`update email_activity set subject_id = null where email_database_id = ${databaseId} and subject_id = any(${texts(ids)})`);
  // A key of a request often names who it is for: of any request an address, and of a request about them their user ID.
  await tx.execute(sql`
    delete from email_idempotency_keys k where k.email_database_id = ${databaseId} and (
      exists (select 1 from unnest(${texts([...keys.flatMap(formsOf), ...ids])}) as named (part) where position(lower(named.part) in lower(k.key)) > 0)
      or exists (select 1 from unnest(${texts(person.userIds)}) as named (part) join email_messages m on m.id = k.message_id where m.address_removed and position(named.part in k.key) > 0))`);
  // What was told of since. One that somebody deals with at this moment came after the erasure had begun.
  const later = (await mailOf(tx, databaseId, person)).ids;
  await eraseMail(tx, later, true);
  if (later.length > 0 && support.participantIds.length > 0) await forgetReplyAddresses(tx, sql`select id from (select id from email_inbound_mail where id = any(${texts(later)}) order by id for update skip locked) free`, among(support.participantIds));
  if (keys.length > 0) await forgetInTexts(tx, databaseId, keys);
  if (contacts.length > 0) await recordEmailActivity(tx, { databaseId, kind: 'contact_deleted', principal, details: { contacts: contacts.length, erased: true } });
  return { contacts: contacts.length, messages, suppressions, webhookDeliveries, importFiles: files.length, customEvents, receivedMail };
}

const GONE = '[erased]';

type Forget = (table: string, column: string, json?: boolean, inFilename?: boolean) => Promise<unknown>;
const forgetIn = (tx: Db, databaseId: string, keys: readonly string[]): Forget => (table, column, json = false, inFilename = false) => {
  const [name, field] = [sql.identifier(table), sql.identifier(column)];
  const text = json ? sql`${field}::text` : sql`${field}`;
  const without = sql`regexp_replace(${text}, ${addressPattern(keys, inFilename)}, ${GONE}, 'gi')`;
  return tx.execute(sql`update ${name} set ${field} = ${json ? sql`${without}::jsonb` : without} where email_database_id = ${databaseId} and ${namesSql(text, keys, inFilename)}`);
};

/** The issues and campaigns, then the connections: the queue holds both when it takes messages. */
async function forgetBeforeMessages(tx: Db, databaseId: string, keys: readonly string[]): Promise<Rekeyed[]> {
  const rekeyed = await forgetInSendings(tx, databaseId, keys);
  await forgetIn(tx, databaseId, keys)('email_connections', 'state_reasons', true);
  await forgetIn(tx, databaseId, keys)('email_connections', 'suppressions_problem');
  return rekeyed;
}

/** An issue or a campaign whose key or web address was made of a name that held the address, and what they are now. */
type Rekeyed = { id: string; key: string | null; slug: string | null };

/** The address as `slugOf` writes it in a key or a web address: whole, or, where the name was too long, cut at its end. `cut` holds something of the domain, since a word such as `news` alone ends many a name; `short` may end with the part before the `@`, for a name that held the address. */
function slugPatterns(keys: readonly string[]): { whole: string; cut: string; short: string } {
  const forms = [...new Set(keys.flatMap((key) => formsOf(key).slice(0, 2)))].map((form) => ({ form: slugOf(form, ''), local: slugOf(form.slice(0, form.lastIndexOf('@')), '') })).filter(({ form, local }) => form !== '' && local !== '');
  const cutTo = (more: number) => `(^|-)(?:${forms.flatMap(({ form, local }) => Array.from({ length: Math.max(0, form.length - local.length - more) }, (_, i) => form.slice(0, form.length - 1 - i))).join('|') || ' '})(?=(?:-[0-9]+)?$)`;
  // An address without a Latin letter is in none: neither has a space.
  return { whole: `(^|-)(?:${forms.map(({ form }) => form).join('|') || ' '})(?=-|$)`, cut: cutTo(2), short: cutTo(0) };
}
/** Shorter ones were not cut: `freeKey` keeps 56 characters and `firstFree` some 62, without a dash at their end. */
const CUT_FROM = { key: 55, slug: 60 };

/**
 * EM-146: the name, the rules of the audience and the value a goal asks for, in what is written and in the version, which stay equal where they were. What they say to everybody is the team's, as of a template.
 *
 * The key of a campaign and the web address of an issue were made of the name, so they are written again as it is, `offer-for-erased`; so is the `utm_campaign` that was made of either, in the links of what was frozen.
 * A public address that somebody has shared answers 404 from then on, though EM-470 never changes one otherwise: a redirect would have to keep the old one, which names the person. The page is at its new address, in the archive and in the feed.
 * A letter or two that a cut left of the address stay, since they name nobody.
 */
async function forgetInSendings(tx: Db, databaseId: string, keys: readonly string[]): Promise<Rekeyed[]> {
  const s = emailSendings;
  const named = sql`concat_ws(' ', ${s.name}, ${sql.join([s.draft, s.version].flatMap((held) => ['name', 'audience', 'goal'].map((part) => sql`(${held} -> ${part}::text)::text`)), sql`, `)})`;
  const { whole, cut, short } = slugPatterns(keys);
  const madeOf = (['key', 'slug'] as const).map((column) => sql`${s[column]} ~ ${whole} or (length(${s[column]}) >= ${CUT_FROM[column]} and ${s[column]} ~ ${cut})`);
  const found = await tx.select({ id: s.id, name: s.name, draft: s.draft, version: s.version, key: s.key, slug: s.slug, newsletterId: s.newsletterId }).from(s)
    .where(and(eq(s.emailDatabaseId, databaseId), sql`(${namesSql(named, keys)} or ${sql.join(madeOf, sql` or `)})`)).orderBy(s.id).for('no key update');
  if (found.length === 0) return [];
  const naming = new RegExp(addressPattern(keys), 'gi');
  const others = await namedByOthers(tx, databaseId, keys);
  const without = <T extends SendingDraft>(held: T): T => {
    const { name, audience, goal } = held;
    return {
      ...held, name: name.replace(naming, GONE), audience: audience.rules ? { ...audience, rules: rulesWithout(audience.rules, keys, others) } : audience,
      goal: typeof goal?.param?.value === 'string' ? { ...goal, param: { ...goal.param, value: goal.param.value.replace(naming, GONE) } } : goal,
    };
  };
  const rekeyed: Rekeyed[] = [];
  /** The one it has, or the first free one without the address: of the email database for a key, and of the newsletter for a web address. */
  const again = async (column: 'key' | 'slug', held: string | null, named: boolean, inNewsletter: string | null): Promise<string | null> => {
    if (held === null) return null;
    const next = held.replace(new RegExp(whole, 'g'), '$1erased');
    const stem = next === held && held.length >= CUT_FROM[column] ? held.replace(new RegExp(named ? short : cut), '$1erased') : next;
    if (stem === held) return held;
    const taken = await tx.select({ one: s[column] }).from(s).where(and(eq(s.emailDatabaseId, databaseId), inNewsletter === null ? undefined : eq(s.newsletterId, inNewsletter), isNotNull(s[column])));
    return firstFree(stem, new Set(taken.map(({ one }) => one!)));
  };
  for (const { id, name, draft, version, key, slug, newsletterId } of found) {
    const nameless = name.replace(naming, GONE);
    const made = { key: await again('key', key, nameless !== name, null), slug: await again('slug', slug, nameless !== name, newsletterId) };
    await tx.update(s).set({ name: nameless, draft: without(draft), version: version && without(version), ...made }).where(eq(s.id, id));
    if (made.key === key && made.slug === slug) continue;
    rekeyed.push({ id, ...made });
    await forgetInLinks(tx, id, (key ?? slug)!, (made.key ?? made.slug)!);
  }
  return rekeyed;
}

/** EM-606: the `utm_campaign` made of the key, in what was frozen of an issue or a campaign and in the links it leads to. A batch that nobody answered for and that holds one of them is not repeated: it would not be the same (EM-224). */
async function forgetInLinks(tx: Db, sendingId: string, from: string, to: string): Promise<void> {
  const without = (text: SQL) => sql`regexp_replace(${text}, ${`utm_campaign=${from}(?![a-z0-9-])`}, ${`utm_campaign=${to}`}, 'g')`;
  const ours = sql`select id from email_content_versions where sending_id = ${sendingId} and link_params ->> 'utm_campaign' = ${from}`;
  await tx.execute(sql`update email_links set url = ${without(sql`url`)} where content_version_id in (${ours})`);
  await tx.execute(sql`update email_content_versions set compiled = ${without(sql`compiled::text`)}::jsonb, link_params = jsonb_set(link_params, '{utm_campaign}', to_jsonb(${to}::text)) where id in (${ours})`);
  // Both are kept in memory, and one under way goes on sending from there.
  afterCommit(tx, () => (forgetContentVersions(), forgetTrackedLinks()));
}

/** Those about an issue or a campaign are about nobody and stay, with its name, which one that waits would take along. */
async function forgetInDeliveries(tx: Db, databaseId: string, keys: readonly string[], rekeyed: readonly Rekeyed[]): Promise<void> {
  for (const { id, key } of rekeyed) {
    if (key !== null) await tx.execute(sql`update email_webhook_deliveries d set data = jsonb_set(d.data, '{key}', to_jsonb(${key}::text)) from email_webhook_endpoints e where e.id = d.endpoint_id and e.email_database_id = ${databaseId} and d.event like 'sending.%' and d.data ->> 'sendingId' = ${id}`);
  }
  const without = (text: SQL) => sql`regexp_replace(${text}, ${addressPattern(keys)}, ${GONE}, 'gi')`;
  await tx.execute(sql`update email_webhook_deliveries d set data = ${without(sql`d.data::text`)}::jsonb, response_text = ${without(sql`d.response_text`)} from email_webhook_endpoints e
    where e.id = d.endpoint_id and e.email_database_id = ${databaseId} and d.event like 'sending.%' and ${namesSql(sql`concat_ws(' ', d.data::text, d.response_text)`, keys)}`);
}

/** Whether the address of somebody else holds one of these, which "does not contain" left out as well. */
const namedByOthers = async (tx: Db, databaseId: string, keys: readonly string[]): Promise<boolean> =>
  (await tx.execute(sql`select 1 from email_contacts c where c.email_database_id = ${databaseId} and c.address_normalized <> all(${texts(keys)}) and exists (select 1 from unnest(${texts(keys)}) as named (part) where position(named.part in c.address_normalized) > 0) limit 1`)).rows.length > 0;
const rulesWithout = (definition: SegmentDefinition, keys: readonly string[], others: boolean): SegmentDefinition => ({ ...definition, groups: definition.groups.map((group) => ({ ...group, rules: group.rules.map((rule) => ruleWithout(rule, keys, others)) })) });

/** Where a person or a provider may have written the address in words, and the rules of segments that name it. */
async function forgetInTexts(tx: Db, databaseId: string, keys: readonly string[]): Promise<void> {
  const forget = forgetIn(tx, databaseId, keys);
  await forget('email_suppressions', 'note');
  await forget('email_activity', 'details', true);
  await forget('email_incidents', 'figures', true);
  for (const column of ['reason', 'pause_reason', 'bulk_pause_reason']) await forget('email_domains', column);
  await forget('email_imports', 'filename', false, true);
  await forget('email_segments', 'name');
  await forget('email_segments', 'description');

  await forgetLabels(tx, databaseId, keys);
  await forgetExamples(tx, databaseId, keys);

  const segments = await tx.select().from(emailSegments).where(and(eq(emailSegments.emailDatabaseId, databaseId), namesSql(sql`${emailSegments.definition}::text`, keys))).orderBy(emailSegments.id).for('update');
  if (segments.length === 0) return;
  const others = await namedByOthers(tx, databaseId, keys);
  for (const { id, definition } of segments) {
    await tx.update(emailSegments).set({ definition: rulesWithout(definition, keys, others) }).where(eq(emailSegments.id, id));
  }
}

/** Labels of messages, and of the figures they are counted by, which move together under a name of their own: every figure stays (EM-080). The counters know each label in use. */
async function forgetLabels(tx: Db, databaseId: string, keys: readonly string[]): Promise<void> {
  const { rows } = await tx.execute<{ label: string; without: string }>(sql`
    select label, regexp_replace(label, ${addressPattern(keys)}, '[erased-' || substr(gen_random_uuid()::text, 1, 8) || ']', 'gi') as without
    from (select distinct value as label from email_counters where email_database_id = ${databaseId} and dimension = 'label' and ${namesSql(sql`value`, keys)}) used order by label`);
  for (const { label, without } of rows) {
    await tx.execute(sql`update email_messages set labels = array_replace(labels, ${label}, ${without}) where labels <> '{}' and labels @> array[${label}]::text[] and email_database_id = ${databaseId}`);
    await tx.execute(sql`update email_counters set value = ${without} where email_database_id = ${databaseId} and dimension = 'label' and value = ${label}`);
    await tx.execute(sql`update email_webhook_endpoints set labels = array_replace(labels, ${label}, ${without}) where email_database_id = ${databaseId} and ${label} = any(labels)`);
  }
}

/** The example of a value of a template, where somebody pasted what they had at hand. What a template says is the team's, and is not touched. */
async function forgetExamples(tx: Db, databaseId: string, keys: readonly string[]): Promise<void> {
  const naming = new RegExp(addressPattern(keys), 'gi');
  const without = <T extends EmailTemplateContent>(held: T): T => ({ ...held, values: held.values.map((value) => (typeof value.example === 'string' ? { ...value, example: value.example.replace(naming, GONE) } : value)) });
  const drafts = await tx.execute<{ id: string; held: EmailTemplateContent }>(sql`select id, draft as held from email_templates where email_database_id = ${databaseId} and ${namesSql(sql`(draft -> 'values')::text`, keys)} order by id for update`);
  for (const { id, held } of drafts.rows) await tx.execute(sql`update email_templates set draft = ${JSON.stringify(without(held))}::jsonb where id = ${id}`);
  const versions = await tx.execute<{ id: string; number: number; held: EmailTemplateContent }>(sql`
    select v.template_id as id, v.number, v.content as held from email_template_versions v join email_templates t on t.id = v.template_id where t.email_database_id = ${databaseId} and ${namesSql(sql`(v.content -> 'values')::text`, keys)} order by 1, 2`);
  for (const { id, number, held } of versions.rows) await tx.execute(sql`update email_template_versions set content = ${JSON.stringify(without(held))}::jsonb where template_id = ${id} and number = ${number}`);
}

/**
 * A rule about an address nobody has any more, as RC-100 leaves one in a config database: it holds for whom it held without them,
 * and never for more (EM-063). Every contact has an address, so `not_exists` is nobody and `exists` everybody. `within`: the
 * address of another contact holds this one, whom "does not contain" left out too, and nobody is then all that is sure.
 */
export function ruleWithout(rule: SegmentRule, keys: readonly string[], within: boolean): SegmentRule {
  if (rule.field !== 'address' || !('value' in rule)) return rule;
  if (rule.operator === 'one_of') {
    const left = rule.value.filter((value) => !keys.includes(value));
    return left.length === rule.value.length ? rule : left.length > 0 ? { ...rule, value: left } : { field: 'address', operator: 'not_exists' };
  }
  const whole = rule.operator === 'equals' || rule.operator === 'not_equals';
  if (whole ? !keys.includes(rule.value) : !new RegExp(addressPattern(keys), 'i').test(rule.value)) return rule;
  return { field: 'address', operator: rule.operator === 'not_equals' || (rule.operator === 'not_contains' && !within) ? 'exists' : 'not_exists' };
}
