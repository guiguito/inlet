import { and, asc, count, desc, eq, inArray, isNotNull, isNull, min, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { languageSchema, tagKey, tagSchema, type NormalizedAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import {
  emailAttributeKeys,
  emailConsentRecords,
  emailContacts,
  emailContactTags,
  emailDatabases,
  emailLists,
  emailMessages,
  emailSourceEnum,
  emailSubscriptions,
  emailSubscriptionStateEnum,
  emailSuppressionReasonEnum,
  type EmailContactRow,
  type EmailDatabaseRow,
} from '../../db/schema.js';
import { listAccessibleEmailDatabaseIds, type Principal } from '../access.js';
import { usageProfilesOfUser } from '../analytics-profiles.js';
import { findIdentityLinks } from '../identity-links.js';
import { apiError } from '../../lib/errors.js';
import { contactNotFound } from './contacts.js';
import { findList } from './lists.js';
import { boundedRead, savedSegmentSql } from './segment-sql.js';
import { grouped, likePattern, readCursor, suppressionsOf, writeCursor } from './suppressions.js';

/** Reading contacts: search and filters (EM-019), one contact and its timeline (EM-020), tags and attributes (EM-015). */

// --- Search -----------------------------------------------------------------

export const contactFilterSchema = z.object({
  search: z.string().trim().min(1).max(254).optional().describe('Any part of the address, the name, the company or the user ID, whatever its case.'),
  list: z.string().min(1).max(100).optional().describe('The ID or the key of a list the contact is on, in the state `subscription`.'),
  subscription: z.enum(emailSubscriptionStateEnum.enumValues).optional().describe('With `list`; any state when left out.'),
  tag: tagSchema.optional(),
  language: languageSchema.optional().describe('`fr` also finds `fr-CA`.'),
  suppression: z.enum([...emailSuppressionReasonEnum.enumValues, 'any', 'none']).optional().describe('Suppressed for this reason, for any, or for none.'),
  source: z.enum(emailSourceEnum.enumValues).optional().describe('How the contact was created.'),
  segment: z.string().min(1).max(64).optional().describe('The ID of a segment the contact is in.'),
});
export type ContactFilter = z.infer<typeof contactFilterSchema>;

const FIELDS = sql`lower(concat_ws(E'\n', ${emailContacts.address}, concat_ws(' ', ${emailContacts.firstName}, ${emailContacts.lastName}), ${emailContacts.company}, ${emailContacts.userId}))`;

/**
 * EM-019 as one condition over `email_contacts`, for the list, its count and whatever acts on what a
 * filter matches. With a segment, read it in `boundedRead`; `now` fixes the segment's windows for a run
 * of several reads.
 */
export async function contactsMatching(ctx: AppContext, db: Db, database: EmailDatabaseRow, filter: ContactFilter, now = new Date(ctx.now())): Promise<SQL> {
  const databaseId = database.id;
  // Alone it would be no condition at all, and everyone would match.
  if (filter.subscription !== undefined && filter.list === undefined) throw apiError('validation_failed', 'Name in `list` the list whose subscription this is.', [{ path: 'list', code: 'required', message: 'list is required with subscription.' }]);
  const list = filter.list === undefined ? undefined : await findList(db, databaseId, filter.list);
  const suppressed = (reason?: string) =>
    sql`exists (select 1 from email_suppressions s where s.email_database_id = ${databaseId} and s.address_normalized = ${emailContacts.addressNormalized} and s.lifted_at is null${reason === undefined ? sql`` : sql` and s.reason = ${reason}`})`;
  return and(
    eq(emailContacts.emailDatabaseId, databaseId),
    filter.search === undefined ? undefined : sql`${FIELDS} like ${likePattern(filter.search)}`,
    list && sql`exists (select 1 from email_subscriptions s where s.contact_id = ${emailContacts.id} and s.list_id = ${list.id}${filter.subscription ? sql` and s.state = ${filter.subscription}` : sql``})`,
    filter.tag === undefined ? undefined : sql`exists (select 1 from email_contact_tags t where t.email_database_id = ${databaseId} and t.tag_normalized = ${tagKey(filter.tag)} and t.contact_id = ${emailContacts.id})`,
    filter.language === undefined ? undefined : sql`(${emailContacts.language} = ${filter.language} or starts_with(${emailContacts.language}, ${`${filter.language}-`}))`,
    filter.source && eq(emailContacts.source, filter.source),
    filter.suppression && (filter.suppression === 'none' ? sql`not ${suppressed()}` : suppressed(filter.suppression === 'any' ? undefined : filter.suppression)),
    filter.segment === undefined ? undefined : await savedSegmentSql(db, ctx.env.limits, database, filter.segment, now),
  )!;
}

export type ContactSort = 'created' | 'lastMessage';

/** Newest first. Contacts never written to come last when sorted by their last message. */
export const searchContacts = (ctx: AppContext, database: EmailDatabaseRow, filter: ContactFilter, page: ContactPage) =>
  filter.segment === undefined ? searchIn(ctx, ctx.db, database, filter, page) : boundedRead(ctx, (tx) => searchIn(ctx, tx, database, filter, page));

type ContactPage = { sort: ContactSort; cursor?: string | undefined; limit: number };

async function searchIn(ctx: AppContext, db: Db, database: EmailDatabaseRow, filter: ContactFilter, page: ContactPage) {
  const matching = await contactsMatching(ctx, db, database, filter);
  const column = page.sort === 'created' ? emailContacts.createdAt : emailContacts.lastMessageAt;
  const after = readCursor(page.cursor, 2);
  // Each order is that of its index, read backwards.
  const order = page.sort === 'created' ? sql`${column} desc, ${emailContacts.id} desc` : sql`${column} desc nulls last, ${emailContacts.id} desc`;
  const read = (where: SQL | undefined, limit: number) =>
    db.select({ contact: emailContacts, at: sql<string | null>`${column}::text` }).from(emailContacts).where(and(matching, where)).orderBy(order).limit(limit);
  const wanted = page.limit + 1;
  const inNulls = after !== undefined && after[0] === null;
  const rows = inNulls ? [] : await read(and(page.sort === 'created' ? undefined : isNotNull(column), after && sql`(${column}, ${emailContacts.id}) < (${after[0]}::timestamptz, ${after[1]})`), wanted);
  // Those never written to are a second read: a row comparison finds no null, and an `or` would walk the index from its start.
  if (page.sort === 'lastMessage' && rows.length < wanted) rows.push(...(await read(and(isNull(column), inNulls ? sql`${emailContacts.id} < ${after[1]}` : undefined), wanted - rows.length)));
  const total = await db.$count(emailContacts, matching);
  const shown = rows.slice(0, page.limit);
  const last = shown.at(-1);
  return { contacts: await withTags(db, database.id, shown.map((row) => row.contact)), total, nextCursor: rows.length > page.limit && last ? writeCursor(last.at, last.contact.id) : null };
}

/** What every answer about a contact holds: its fields, its tags and the strongest suppression in force. */
export async function withTags(db: Db, databaseId: string, contacts: EmailContactRow[]) {
  if (contacts.length === 0) return [];
  const tags = grouped(await db.select().from(emailContactTags).where(inArray(emailContactTags.contactId, contacts.map((contact) => contact.id))).orderBy(asc(emailContactTags.tagNormalized)), (row) => row.contactId);
  const suppressions = await suppressionsOf(db, databaseId, contacts.map((contact) => contact.addressNormalized));
  return contacts.map((contact) => ({ ...contact, tags: (tags.get(contact.id) ?? []).map((row) => row.tag), suppression: suppressions.get(contact.addressNormalized)?.[0]?.reason ?? null }));
}

// --- One contact ------------------------------------------------------------

async function contactRow(db: Db, databaseId: string, contactId: string): Promise<EmailContactRow> {
  const [contact] = await db.select().from(emailContacts).where(and(eq(emailContacts.id, contactId), eq(emailContacts.emailDatabaseId, databaseId)));
  if (!contact) throw contactNotFound();
  return contact;
}

const CONSENT_SHOWN = 200;

/** EM-020: its fields, its subscriptions, the consent behind them and its tracking choice, its suppressions. Flows join it with Release 12. */
export async function readContact(ctx: AppContext, databaseId: string, contactId: string) {
  const [contact] = await withTags(ctx.db, databaseId, [await contactRow(ctx.db, databaseId, contactId)]);
  const [subscriptions, consent, suppressions] = await Promise.all([
    ctx.db
      .select({ listId: emailLists.id, listKey: emailLists.key, listName: emailLists.name, public: emailLists.public, state: emailSubscriptions.state, since: emailSubscriptions.since, source: emailSubscriptions.source })
      .from(emailSubscriptions)
      .innerJoin(emailLists, eq(emailLists.id, emailSubscriptions.listId))
      .where(eq(emailSubscriptions.contactId, contactId))
      .orderBy(asc(emailLists.createdAt), asc(emailLists.id)),
    ctx.db.select().from(emailConsentRecords).where(eq(emailConsentRecords.contactId, contactId)).orderBy(desc(emailConsentRecords.createdAt), desc(emailConsentRecords.id)).limit(CONSENT_SHOWN),
    suppressionsOf(ctx.db, databaseId, [contact!.addressNormalized]),
  ]);
  return { ...contact!, subscriptions, consent, suppressions: suppressions.get(contact!.addressNormalized) ?? [] };
}

/**
 * EM-020: what the project's other databases hold for the contact's user ID, those the reader may
 * open only. Asked apart from the contact, because the analytics profile comes from the event store:
 * it is left out while that does not answer.
 */
export async function contactLinks(ctx: AppContext, principal: Principal, database: EmailDatabaseRow, contactId: string) {
  const { userId } = await contactRow(ctx.db, database.id, contactId);
  if (userId === null) return { userId, crashGroups: [], submissions: [], truncated: { crashGroups: false, submissions: false }, profiles: [] };
  const [links, { profiles }] = await Promise.all([findIdentityLinks(ctx, principal, database.projectId, { installationIds: [], userIds: [userId] }), usageProfilesOfUser(ctx, principal, database.projectId, userId)]);
  return { userId, ...links, profiles };
}

/** Hub 8.1, the other way round: who a user ID is, in the email databases of a project that the caller may open. */
export async function contactsOfUser(ctx: AppContext, principal: Principal, projectId: string, userId: string) {
  const readable = await listAccessibleEmailDatabaseIds(ctx.db, principal);
  if (readable.length === 0) return [];
  return ctx.db
    .select({ emailDatabaseId: emailDatabases.id, emailDatabaseName: emailDatabases.name, contactId: emailContacts.id })
    .from(emailContacts)
    .innerJoin(emailDatabases, eq(emailDatabases.id, emailContacts.emailDatabaseId))
    .where(and(eq(emailContacts.userId, userId), eq(emailDatabases.projectId, projectId), inArray(emailDatabases.id, readable)))
    .orderBy(asc(emailDatabases.name), asc(emailDatabases.id));
}

const MESSAGES_SHOWN = 5;

/**
 * Customer Support SU-101: who a person is in each email database of a project that the caller may open, with their last messages and
 * whether they are suppressed. `ways` in the order they are trusted: the contact is that of the first which finds one, and never one
 * joined from two. An address that is no contact has messages and suppressions too (EM-070, EM-050).
 */
export async function emailOfPerson(ctx: AppContext, principal: Principal, projectId: string, person: { userId: string | null; address: NormalizedAddress | null }, ways: readonly ('user' | 'address')[]) {
  const readable = await listAccessibleEmailDatabaseIds(ctx.db, principal);
  if (readable.length === 0) return [];
  const databases = await ctx.db
    .select({ id: emailDatabases.id, name: emailDatabases.name })
    .from(emailDatabases)
    .where(and(eq(emailDatabases.projectId, projectId), inArray(emailDatabases.id, readable)))
    .orderBy(asc(emailDatabases.name), asc(emailDatabases.id));
  const { userId, address } = person;
  const c = emailContacts;
  const m = emailMessages;
  const all = [];
  // One query after the other: the context panel asks on one connection.
  for (const database of databases) {
    const found =
      userId === null && address === null
        ? []
        : await ctx.db
            .select({ id: c.id, address: c.address, key: c.addressNormalized, userId: c.userId })
            .from(c)
            .where(and(eq(c.emailDatabaseId, database.id), or(userId === null ? undefined : eq(c.userId, userId), address ? eq(c.addressNormalized, address.key) : undefined)));
    const matches = (way: 'user' | 'address', contact: (typeof found)[number]) => (way === 'user' ? userId !== null && contact.userId === userId : contact.key === address?.key);
    const contact = ways.flatMap((way) => found.filter((one) => matches(way, one)))[0];
    const key = contact?.key ?? address?.key;
    if (key === undefined) {
      all.push({ ...database, contact: null, messages: [], suppressed: false, by: [] });
      continue;
    }
    const messages = await ctx.db
      .select({ id: m.id, sendingKind: m.sendingKind, subject: m.subject, state: m.state, storeContent: m.storeContent, contentRemovedAt: m.contentRemovedAt, at: m.createdAt })
      .from(m)
      .where(and(eq(m.emailDatabaseId, database.id), contact ? eq(m.contactId, contact.id) : eq(m.addressNormalized, key)))
      // By a sum, as `linkedSubmissions`: by the column, PostgreSQL may read the log back from the latest message of anybody.
      .orderBy(sql`${m.createdAt} + interval '0' desc`, desc(m.id))
      .limit(MESSAGES_SHOWN);
    const suppressed = (await suppressionsOf(ctx.db, database.id, [key])).has(key);
    const by = contact ? ways.filter((way) => matches(way, contact)) : messages.length > 0 || suppressed ? (['address'] as const) : [];
    all.push({ ...database, contact: contact ? { id: contact.id, address: contact.address } : null, messages, suppressed, by: [...by] });
  }
  return all;
}

export type TimelineEntry = {
  at: Date;
  /** `event`: of a message. `custom_event`: one a backend reported (EM-630). Flow steps join them with Release 12. */
  kind: 'message' | 'event' | 'subscription' | 'tracking' | 'custom_event';
  details: Record<string, unknown>;
};

/** EM-020: messages, what happened to them, what the contact agreed to, and what they did, newest first. */
export async function contactTimeline(ctx: AppContext, databaseId: string, contactId: string, page: { cursor?: string | undefined; limit: number }): Promise<{ timeline: TimelineEntry[]; nextCursor: string | null }> {
  await contactRow(ctx.db, databaseId, contactId);
  const after = readCursor(page.cursor, 2);
  const limit = page.limit + 1;
  // Each source gives its newest, so the page is the newest of them all. `key` breaks ties.
  const newest = (source: SQL) => sql`(select * from (${source}) as source (at, key, kind, details) where ${after ? sql`(at, key) < (${after[0]}::timestamptz, ${after[1]} collate "C")` : sql`true`} order by at desc, key desc limit ${limit})`;
  const found = await ctx.db.execute<{ at: string; key: string; kind: TimelineEntry['kind']; details: Record<string, unknown> }>(sql`
    select at::text as at, key, kind, details from (
      ${newest(sql`
        select created_at, id collate "C", 'message',
          jsonb_build_object('messageId', id, 'sendingKind', sending_kind, 'stream', stream, 'subject', subject, 'state', state, 'stateReason', state_reason, 'storeContent', store_content, 'contentRemovedAt', content_removed_at,
            'sendingName', (select s.name from email_sendings s where s.id = email_messages.sending_id))
        from email_messages where contact_id = ${contactId} and email_database_id = ${databaseId}`)}
      union all ${newest(sql`
        select e.occurred_at, e.id::text collate "C", 'event',
          jsonb_build_object('messageId', e.message_id, 'type', e.type, 'bounceClass', e.bounce_class, 'machine', e.machine, 'count', e.count, 'linkId', e.link_id, 'diagnostic', e.diagnostic)
        from email_messages m join email_message_events e on e.message_id = m.id
        where m.contact_id = ${contactId} and m.email_database_id = ${databaseId}`)}
      union all ${newest(sql`
        select c.created_at, lpad(c.id::text, 20, '0') collate "C", case when c.list_id is null then 'tracking' else 'subscription' end,
          jsonb_build_object('listId', c.list_id, 'listName', l.name, 'state', c.state, 'source', c.source, 'placement', c.placement, 'reason', c.reason, 'messageId', c.message_id)
        from email_consent_records c left join email_lists l on l.id = c.list_id
        where c.contact_id = ${contactId}`)}
      union all ${newest(sql`
        select occurred_at, id::text collate "C", 'custom_event', jsonb_build_object('eventId', event_id, 'name', name, 'params', params)
        from email_custom_events where contact_id = ${contactId} and email_database_id = ${databaseId}`)}
    ) as entries order by at desc, key desc limit ${limit}`);
  const shown = found.rows.slice(0, page.limit);
  const last = shown.at(-1);
  return {
    timeline: shown.map(({ at, kind, details }) => ({ at: new Date(at), kind, details })),
    nextCursor: found.rows.length > page.limit && last ? writeCursor(last.at, last.key) : null,
  };
}

// --- What contacts carry ----------------------------------------------------

export const readAttributeKeys = (db: Db, databaseId: string) =>
  db.select({ key: emailAttributeKeys.key, types: emailAttributeKeys.observedTypes, firstSeenAt: emailAttributeKeys.firstSeenAt }).from(emailAttributeKeys).where(eq(emailAttributeKeys.emailDatabaseId, databaseId)).orderBy(asc(emailAttributeKeys.key));

/** By name, with how many contacts carry each. */
export async function readTags(db: Db, databaseId: string, page: { after?: string | undefined; limit: number }) {
  const rows = await db
    .select({ tag: min(emailContactTags.tag), key: emailContactTags.tagNormalized, contacts: count() })
    .from(emailContactTags)
    .where(and(eq(emailContactTags.emailDatabaseId, databaseId), page.after === undefined ? undefined : sql`${emailContactTags.tagNormalized} > ${page.after}`))
    .groupBy(emailContactTags.tagNormalized)
    .orderBy(asc(emailContactTags.tagNormalized))
    .limit(page.limit + 1);
  const shown = rows.slice(0, page.limit);
  return { tags: shown.map(({ tag, contacts }) => ({ tag: tag!, contacts })), nextCursor: rows.length > page.limit ? shown.at(-1)!.key : null };
}
