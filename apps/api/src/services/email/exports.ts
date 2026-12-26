import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { blocksToMarkdown, MERGE_TAGS, type Edition } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import {
  emailAttachments,
  emailAttributeKeys,
  emailConsentRecords,
  emailContacts,
  emailCustomEvents,
  emailLists,
  emailMessageEvents,
  emailMessages,
  emailRecipients,
  emailSendings,
  emailSubscriptions,
  emailSuppressions,
  emailTemplates,
  emailTemplateVersions,
  type EmailDatabaseRow,
} from '../../db/schema.js';
import { CSV_BOM, csvRow } from '../../lib/csv.js';
import { apiError } from '../../lib/errors.js';
import { contactNotFound } from './contacts.js';
import { contactsMatching, withTags, type ContactFilter } from './contacts-read.js';
import { attributeCell, consentCell, neutralCell, tagsCell, userIdCell } from './import-cells.js';
import type { RangeInput } from './days.js';
import { INLINE, readReport, REPORT_FIGURES, reportLines, type ReportKind, type ReportLine } from './reports.js';
import { boundedRead } from './segment-sql.js';
import { listIssues } from './issues.js';
import { findSending } from './sending-states.js';
import { grouped, readCursor, writeCursor } from './suppressions.js';

/**
 * Exports (EM-143, EM-005): contacts with their subscriptions and consent, suppressions with the
 * opt-outs, the messages of a sending, everybody an issue or a campaign was for, templates, the issues of a newsletter, and all that is held of one contact. Read a page at a
 * time by a key that never changes, so memory does not grow with the database and nothing is locked:
 * what changes during an export is in it as it was when its page was read.
 *
 * The CSV of contacts and that of suppressions import again without loss (`import-map.ts`,
 * `import-cells.ts`).
 */

export const EXPORTS = ['contacts', 'suppressions', 'messages', 'people', 'templates', 'issues', 'report'] as const;
export type ExportWhat = (typeof EXPORTS)[number];
/** `sending` with the rest: which report, and of when. */
export type ExportFilter = ContactFilter & RangeInput & { sending?: string | undefined; newsletter?: string | undefined; kind?: ReportKind | undefined; test?: boolean | undefined };

type Page<T> = { items: T[]; next: string | null };
/** `read` a page; and in CSV, the columns and what an item has in each, a line or several. */
type Export<T> = { read: (cursor: string | undefined, limit: number) => Promise<Page<T>>; header: () => Promise<string[]>; lines: (item: T) => (string | null | undefined)[][]; tail?: (items: number) => Promise<Record<string, unknown>> };

const iso = (date: Date | null | undefined): string | null => date?.toISOString() ?? null;

// --- Contacts ---------------------------------------------------------------

type ConsentRow = typeof emailConsentRecords.$inferSelect;
const presentConsent = ({ contactId: _, id: __, ...record }: ConsentRow) => record;
const proofCell = (record: ConsentRow | undefined): string | null =>
  record ? consentCell({ source: record.source, at: iso(record.createdAt), placement: record.placement, wording: record.wording, wordingVersion: record.wordingVersion, language: record.language, pageAddress: record.pageAddress, requestedAt: iso(record.requestedAt), reason: record.reason }) : null;

async function peopleOf(db: Db, databaseId: string, contacts: (typeof emailContacts.$inferSelect)[]) {
  if (contacts.length === 0) return [];
  const ids = contacts.map((contact) => contact.id);
  const [subscriptions, consent, suppressions] = [
    grouped(
      await db
        .select({ contactId: emailSubscriptions.contactId, listId: emailLists.id, listKey: emailLists.key, state: emailSubscriptions.state, since: emailSubscriptions.since, source: emailSubscriptions.source })
        .from(emailSubscriptions)
        .innerJoin(emailLists, eq(emailLists.id, emailSubscriptions.listId))
        .where(inArray(emailSubscriptions.contactId, ids))
        .orderBy(asc(emailLists.createdAt), asc(emailLists.id)),
      (row) => row.contactId,
    ),
    grouped(await db.select().from(emailConsentRecords).where(inArray(emailConsentRecords.contactId, ids)).orderBy(asc(emailConsentRecords.id)), (row) => row.contactId),
    grouped(
      await db
        .select({ address: emailSuppressions.addressNormalized, reason: emailSuppressions.reason, note: emailSuppressions.note, source: emailSuppressions.source, createdAt: emailSuppressions.createdAt })
        .from(emailSuppressions)
        .where(and(eq(emailSuppressions.emailDatabaseId, databaseId), inArray(emailSuppressions.addressNormalized, contacts.map((contact) => contact.addressNormalized)), sql`${emailSuppressions.liftedAt} is null`))
        .orderBy(asc(emailSuppressions.reason)),
      (row) => row.address,
    ),
  ];
  return (await withTags(db, databaseId, contacts)).map(({ emailDatabaseId: _, addressNormalized, addressHash: __, formerAddressHashes: ___, suppression: ____, ...contact }) => ({
    ...contact,
    suppressions: (suppressions.get(addressNormalized) ?? []).map(({ address: _____, ...row }) => row),
    subscriptions: (subscriptions.get(contact.id) ?? []).map(({ contactId: _____, ...row }) => row),
    consent: consent.get(contact.id) ?? [],
  }));
}
type ExportedContact = Awaited<ReturnType<typeof peopleOf>>[number];

/** Beside the fields, a column for each attribute key and three for each list, as `import-map.ts` reads them. */
function contactsExport(ctx: AppContext, database: EmailDatabaseRow, filter: ContactFilter): Export<ExportedContact> {
  // The windows of a segment are those of the start, whatever the export takes.
  const startedAt = new Date(ctx.now());
  let lists: { id: string; key: string }[] = [];
  let keys: string[] = [];
  const readPage = async (db: Db, cursor: string | undefined, limit: number): Promise<Page<ExportedContact>> => {
    const after = readCursor(cursor, 2);
    const matching = await contactsMatching(ctx, db, database, filter, startedAt);
    const rows = await db
      .select({ contact: emailContacts, at: sql<string>`${emailContacts.createdAt}::text` })
      .from(emailContacts)
      .where(and(matching, after && sql`(${emailContacts.createdAt}, ${emailContacts.id}) > (${after[0]}::timestamptz, ${after[1]})`))
      .orderBy(asc(emailContacts.createdAt), asc(emailContacts.id))
      .limit(limit + 1);
    const shown = rows.slice(0, limit);
    const last = shown.at(-1);
    return { items: await peopleOf(db, database.id, shown.map(({ contact }) => contact)), next: rows.length > limit && last ? writeCursor(last.at, last.contact.id) : null };
  };
  return {
    read: (cursor, limit) => (filter.segment === undefined ? readPage(ctx.db, cursor, limit) : boundedRead(ctx, (tx) => readPage(tx, cursor, limit))),
    header: async () => {
      lists = await ctx.db.select({ id: emailLists.id, key: emailLists.key }).from(emailLists).where(eq(emailLists.emailDatabaseId, database.id)).orderBy(asc(emailLists.createdAt), asc(emailLists.id));
      keys = (await ctx.db.select({ key: emailAttributeKeys.key }).from(emailAttributeKeys).where(eq(emailAttributeKeys.emailDatabaseId, database.id)).orderBy(asc(emailAttributeKeys.key))).map(({ key }) => key);
      return [
        'address', 'userId', 'firstName', 'lastName', 'company', 'language', 'timezone', 'tags', 'tracking', 'trackingConsent', 'marketingPausedUntil', 'suppressions', 'createdAt',
        // Not imported. A dot, which no attribute has in its key: an attribute named `source` would be overwritten.
        'contact.source', 'contact.lastMessageAt', 'contact.id',
        ...lists.flatMap(({ key }) => [`list.${key}`, `list.${key}.since`, `list.${key}.consent`]),
        ...keys.map((key) => `attribute.${key}`),
      ];
    },
    lines: (contact) => {
      const lastProof = (listId: string | null, state: string) => proofCell(contact.consent.findLast((record) => record.listId === listId && record.state === state));
      const tracking = contact.trackingChoice === 'unknown' ? null : contact.trackingChoice;
      return [[
        contact.address, contact.userId && userIdCell(contact.userId), contact.firstName, contact.lastName, contact.company, contact.language, contact.timezone, tagsCell(contact.tags), tracking, tracking && lastProof(null, tracking), iso(contact.marketingPausedUntil),
        contact.suppressions.map(({ reason }) => reason).join(' '), iso(contact.createdAt), contact.source, iso(contact.lastMessageAt), contact.id,
        ...lists.flatMap(({ id }) => {
          const subscription = contact.subscriptions.find(({ listId }) => listId === id);
          return subscription ? [subscription.state, iso(subscription.since), lastProof(id, subscription.state)] : [null, null, null];
        }),
        ...keys.map((key) => attributeCell(contact.attributes[key])),
      ]];
    },
  };
}

// --- Suppressions and opt-outs ------------------------------------------------

type ExportedStop = { address: string; reason: string; list: string | null; note: string | null; source: string; createdAt: Date };

/**
 * EM-005: whoever must not be written to, for every reason, then those who left one list. An address that
 * was deleted is remembered by its keyed hash alone (EM-057), which nobody can turn back into an address:
 * JSON counts them in `withoutAddress`.
 */
function suppressionsExport(ctx: AppContext, database: EmailDatabaseRow): Export<ExportedStop> {
  const { db } = ctx;
  const suppressed = async (after: string[] | null, limit: number) =>
    db
      .select()
      .from(emailSuppressions)
      .where(and(eq(emailSuppressions.emailDatabaseId, database.id), sql`${emailSuppressions.liftedAt} is null`, after ? sql`(${emailSuppressions.addressNormalized}, ${emailSuppressions.reason}) > (${after[0]}, ${after[1]}::inlet_email_suppression_reason)` : undefined))
      .orderBy(asc(emailSuppressions.addressNormalized), asc(emailSuppressions.reason))
      .limit(limit);
  const left = async (after: string[] | null, limit: number) =>
    (
      await db.execute<{ address: string | null; hash: string; list_id: string; list: string; source: string; created_at: string }>(sql`
        select c.address, o.address_hash as hash, l.id as list_id, l.key as list, o.source, o.created_at
        from email_opt_outs o join email_lists l on l.id = o.subject and l.email_database_id = o.email_database_id
          left join lateral (select address from email_contacts c where c.email_database_id = o.email_database_id and c.address_hash = o.address_hash) c on true
        where o.email_database_id = ${database.id}${after ? sql` and (o.address_hash, o.subject) > (${after[0]}, ${after[1]})` : sql``}
        order by o.address_hash, o.subject limit ${limit}`)
    ).rows;
  return {
    // Two reads in turn. The cursor says in which, and after what.
    read: async (cursor, limit) => {
      const at = readStopCursor(cursor);
      const items: ExportedStop[] = [];
      if (at.part === 'suppressed') {
        const rows = await suppressed(at.after, limit + 1);
        items.push(...rows.slice(0, limit).map(({ address, reason, note, source, createdAt }) => ({ address, reason, list: null, note, source, createdAt })));
        const last = rows[limit - 1];
        return { items, next: rows.length > limit && last ? stopCursor('suppressed', [last.addressNormalized, last.reason]) : stopCursor('left', null) };
      }
      const rows = await left(at.after, limit + 1);
      const shown = rows.slice(0, limit);
      // No contact any more, and yet known: suppressed as well, whose row keeps the address.
      const unknown = shown.filter((row) => row.address === null).map((row) => row.hash);
      const known = new Map(unknown.length === 0 ? [] : (await db.select({ hash: emailSuppressions.addressHash, address: emailSuppressions.address }).from(emailSuppressions).where(and(eq(emailSuppressions.emailDatabaseId, database.id), inArray(emailSuppressions.addressHash, unknown)))).map(({ hash, address }) => [hash, address]));
      for (const row of shown) {
        const address = row.address ?? known.get(row.hash);
        if (address !== undefined) items.push({ address, reason: 'unsubscribed', list: row.list, note: null, source: row.source, createdAt: new Date(row.created_at) });
      }
      const last = shown.at(-1);
      return { items, next: rows.length > limit && last ? stopCursor('left', [last.hash, last.list_id]) : null };
    },
    header: async () => ['address', 'reason', 'list', 'note', 'source', 'createdAt'],
    lines: ({ address, reason, list, note, source, createdAt }) => [[address, reason, list, note, source, iso(createdAt)]],
    tail: async (items) => {
      const all = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from email_opt_outs o where o.email_database_id = ${database.id}
          and (o.subject in ('hard_bounce', 'complaint', 'manual', 'unsubscribed_all') or exists (select 1 from email_lists l where l.id = o.subject and l.email_database_id = ${database.id}))`);
      return { withoutAddress: Math.max(0, all.rows[0]!.n - items) };
    },
  };
}
const stopCursor = (part: 'suppressed' | 'left', after: string[] | null): string => Buffer.from(JSON.stringify([part, ...(after ?? [])]), 'utf8').toString('base64url');
function readStopCursor(cursor: string | undefined): { part: 'suppressed' | 'left'; after: string[] | null } {
  if (cursor === undefined) return { part: 'suppressed', after: null };
  try {
    const [part, ...after] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as string[];
    if ((part === 'suppressed' || part === 'left') && (after.length === 0 || after.length === 2) && after.every((one) => typeof one === 'string') && (part === 'left' || after.length === 0 || /^(hard_bounce|complaint|manual|unsubscribed_all)$/.test(after[1]!))) return { part, after: after.length === 0 ? null : after };
  } catch {
    // Not one of ours.
  }
  throw apiError('validation_failed', 'The cursor is not one a previous page gave.', [{ path: 'cursor', code: 'invalid', message: 'Pass the nextCursor of the previous page.' }]);
}

// --- Messages -----------------------------------------------------------------

/** EM-092: never the content nor the values, which may hold a link that acts for its reader. */
const MESSAGE = {
  id: emailMessages.id, contactId: emailMessages.contactId, address: emailMessages.address, sendingKind: emailMessages.sendingKind, sendingId: emailMessages.sendingId, stream: emailMessages.stream, listId: emailMessages.listId, step: emailMessages.step, wave: emailMessages.wave, variant: emailMessages.variant,
  language: emailMessages.language, subject: emailMessages.subject, labels: emailMessages.labels, critical: emailMessages.critical, onTestConnection: emailMessages.onTestConnection, state: emailMessages.state, stateReason: emailMessages.stateReason, bounceClass: emailMessages.bounceClass, diagnostic: emailMessages.diagnostic, connectionId: emailMessages.connectionId, providerMessageId: emailMessages.providerMessageId,
  createdAt: emailMessages.createdAt, acceptedAt: emailMessages.acceptedAt, deliveredAt: emailMessages.deliveredAt, bouncedAt: emailMessages.bouncedAt, complainedAt: emailMessages.complainedAt, firstOpenedAt: emailMessages.firstOpenedAt, firstClickedAt: emailMessages.firstClickedAt, unsubscribedAt: emailMessages.unsubscribedAt,
};
type ExportedMessage = { [K in keyof typeof MESSAGE]: unknown };

/**
 * As the reports name them: `inline` is every transactional message without a template.
 * ponytail: those have no index of their own, so a page is looked for in the log; where nearly every message has a template,
 * that is the whole log, once an export.
 */
const messagesOf = (sending: string) => (sending === INLINE ? sql`${emailMessages.sendingId} is null and ${emailMessages.sendingKind} = 'transactional'` : eq(emailMessages.sendingId, sending));

async function messagesPage(db: Db, databaseId: string, of: { sending: string } | { contact: string }, cursor: string | undefined, limit: number): Promise<Page<ExportedMessage & { id: string }>> {
  const after = readCursor(cursor, 2);
  const rows = await db
    .select({ message: MESSAGE, at: sql<string>`${emailMessages.createdAt}::text` })
    .from(emailMessages)
    .where(and('sending' in of ? messagesOf(of.sending) : eq(emailMessages.contactId, of.contact), eq(emailMessages.emailDatabaseId, databaseId), after && sql`(${emailMessages.createdAt}, ${emailMessages.id}) > (${after[0]}::timestamptz, ${after[1]})`))
    .orderBy(asc(emailMessages.createdAt), asc(emailMessages.id))
    .limit(limit + 1);
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return { items: shown.map(({ message }) => message), next: rows.length > limit && last ? writeCursor(last.at, last.message.id) : null };
}

const cellOf = (value: unknown): string | null => (value === null || value === undefined ? null : value instanceof Date ? value.toISOString() : Array.isArray(value) ? tagsCell(value as string[]) : String(value));

function messagesExport(ctx: AppContext, database: EmailDatabaseRow, sending: string | undefined): Export<ExportedMessage> {
  if (sending === undefined) throw apiError('validation_failed', 'Name the sending whose messages these are in `sending`: the ID of a template, of a list for its confirmations, of an issue or a campaign, or `inline` for transactional messages without a template.', [{ path: 'sending', code: 'required', message: 'sending is required.' }]);
  return {
    read: (cursor, limit) => messagesPage(ctx.db, database.id, { sending }, cursor, limit),
    header: async () => Object.keys(MESSAGE),
    lines: (message) => [Object.keys(MESSAGE).map((key) => cellOf(message[key as keyof typeof MESSAGE]))],
  };
}

// --- The people of a sending (EM-671) ------------------------------------------------

type ExportedPerson = Record<(typeof PERSON)[number], unknown>;
const PERSON = ['place', 'contactId', 'address', 'userId', 'language', 'variant', 'wave', 'state', 'stateReason', 'acceptedAt', 'deliveredAt', 'bouncedAt', 'bounceClass', 'complainedAt', 'firstOpenedAt', 'firstClickedAt', 'unsubscribedAt', 'goalReachedAt'] as const;

/**
 * Everybody who was drawn, in the order of leaving, with what became of their message: its state, or `held_out`, `deleted` for a contact who is gone, and, once retention has taken the message, `received` for whom
 * it had left to, and null for the others. Those refused at the draw are counted in the report (`leftOut`), and were never of it.
 */
function peopleExport(ctx: AppContext, database: EmailDatabaseRow, sending: string | undefined): Export<ExportedPerson> {
  if (sending === undefined) throw apiError('validation_failed', 'Name the issue or the campaign whose people these are in `sending`.', [{ path: 'sending', code: 'required', message: 'sending is required.' }]);
  return {
    read: async (cursor, limit) => {
      const after = cursor === undefined ? 0 : Number(cursor);
      if (!Number.isSafeInteger(after) || after < 0) throw apiError('validation_failed', 'The cursor is not one a previous page gave.', [{ path: 'cursor', code: 'invalid', message: 'Pass the nextCursor of the previous page.' }]);
      await findSending(ctx.db, database.id, sending);
      const { rows } = await ctx.db.execute<ExportedPerson & { place: number }>(sql`
        select a.place, c.id as "contactId", coalesce(m.address, c.address) as address, c.user_id as "userId", coalesce(m.language, a.language) as language, coalesce(m.variant, a.variant) as variant, m.wave,
          case when a.held_out then 'held_out' when c.id is null then 'deleted' when m.id is not null then m.state::text when r.contact_id is not null then 'received' when a.place > s.staged_place then 'pending' end as state, m.state_reason as "stateReason",
          ${sql.join([['acceptedAt', sql`coalesce(m.accepted_at, r.received_at)`], ['deliveredAt', sql`m.delivered_at`], ['bouncedAt', sql`m.bounced_at`], ['complainedAt', sql`m.complained_at`], ['firstOpenedAt', sql`m.first_opened_at`], ['firstClickedAt', sql`m.first_clicked_at`], ['unsubscribedAt', sql`m.unsubscribed_at`],
            ['goalReachedAt', sql`case when m.id is null then a.goal_reached_at else m.goal_reached_at end`]].map(([name, at]) => sql`to_char(${at as SQL} at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as ${sql.identifier(name as string)}`), sql`, `)}, m.bounce_class as "bounceClass"
        from email_audience a join email_sendings s on s.id = a.sending_id left join email_contacts c on c.id = a.contact_id
          left join email_messages m on m.sending_id = a.sending_id and m.contact_id = a.contact_id and m.sending_kind in ('issue', 'campaign')
          left join email_recipients r on r.contact_id = a.contact_id and r.sending_id = a.sending_id and r.step = ''
        where a.sending_id = ${sending} and a.place > ${after} order by a.place limit ${limit + 1}`);
      const items = rows.slice(0, limit);
      return { items, next: rows.length > limit ? String(items.at(-1)!.place) : null };
    },
    header: async () => [...PERSON],
    lines: (person) => [PERSON.map((name) => cellOf(person[name]))],
  };
}

// --- Templates ----------------------------------------------------------------

const EDITION = ['format', 'subject', 'preheader', 'body', 'plainText'] as const;
const editionCells = (edition: Edition) => [
  edition.format === 'blocks' ? 'markdown' : edition.format, edition.subject, edition.preheader, edition.format === 'blocks' ? blocksToMarkdown(edition.blocks) : edition.format === 'html' ? edition.html : edition.text, 'plainText' in edition ? edition.plainText : null,
];

/** The draft and what is published, whole in JSON, a line for each language in CSV. */
function templatesExport(ctx: AppContext, database: EmailDatabaseRow) {
  const read = async (cursor: string | undefined, limit: number) => {
    const rows = await ctx.db
      .select({ template: emailTemplates, published: emailTemplateVersions.content })
      .from(emailTemplates)
      .leftJoin(emailTemplateVersions, and(eq(emailTemplateVersions.templateId, emailTemplates.id), eq(emailTemplateVersions.number, emailTemplates.publishedVersion)))
      .where(and(eq(emailTemplates.emailDatabaseId, database.id), cursor === undefined ? undefined : sql`${emailTemplates.key} > ${cursor}`))
      .orderBy(asc(emailTemplates.key))
      .limit(limit + 1);
    const shown = rows.slice(0, limit);
    return {
      items: shown.map(({ template: { id, key, name, description, purpose, publishedVersion, draft, createdAt, updatedAt }, published }) => ({ id, key, name, description, purpose, publishedVersion, createdAt, updatedAt, draft, published })),
      next: rows.length > limit ? shown.at(-1)!.template.key : null,
    };
  };
  const definition: Export<Awaited<ReturnType<typeof read>>['items'][number]> = {
    // A body may weigh 512 KB, in each of its languages.
    read: (cursor, limit) => read(cursor, Math.min(limit, 20)),
    header: async () => ['key', 'name', 'description', 'purpose', 'version', 'language', ...EDITION],
    lines: (template) =>
      (['draft', 'published'] as const).flatMap((version) =>
        Object.entries(template[version]?.content ?? {}).map(([language, edition]) => [
          template.key, template.name, template.description, template.purpose, version === 'draft' ? 'draft' : String(template.publishedVersion), language, ...editionCells(edition),
        ]),
      ),
  };
  return definition;
}

// --- The issues of a newsletter ---------------------------------------------------

/** Newest first, without those deleted once sent, each with its figures and what was sent, or is written while it is a draft; a line for each language in CSV. */
function issuesExport(ctx: AppContext, database: EmailDatabaseRow, newsletter: string | undefined) {
  if (newsletter === undefined) throw apiError('validation_failed', 'Name the newsletter whose issues these are in `newsletter`.', [{ path: 'newsletter', code: 'required', message: 'newsletter is required.' }]);
  const read = async (cursor: string | undefined, limit: number) => {
    const { issues, nextCursor } = await listIssues(ctx, database, newsletter, { archived: false }, { cursor, limit });
    const rows = await ctx.db.select({ id: emailSendings.id, draft: emailSendings.draft, version: emailSendings.version }).from(emailSendings).where(inArray(emailSendings.id, issues.map(({ id }) => id)));
    const written = new Map(rows.map(({ id, draft, version }) => [id, (version ?? draft).content]));
    return {
      items: issues.map(({ id, key, name, state, schedule, startedAt, finishedAt, issue, createdAt, figures }) => ({
        id, key, title: name, slug: issue?.slug ?? null, state, public: issue?.public ?? false, scheduledAt: schedule?.at ?? null, startedAt, finishedAt, publishedAt: issue?.publishedAt ?? null, createdAt, figures, content: written.get(id) ?? {},
      })),
      next: nextCursor,
    };
  };
  const definition: Export<Awaited<ReturnType<typeof read>>['items'][number]> = {
    // As heavy as templates.
    read: (cursor, limit) => read(cursor, Math.min(limit, 20)),
    header: async () => ['id', 'key', 'title', 'slug', 'state', 'public', 'scheduledAt', 'startedAt', 'finishedAt', 'publishedAt', 'createdAt', 'language', ...EDITION],
    lines: ({ id, key, title, slug, state, public: open, scheduledAt, startedAt, finishedAt, publishedAt, createdAt, content }) =>
      Object.entries(content).map(([language, edition]) => [id, key, title, slug, state, String(open), iso(scheduledAt), iso(startedAt), iso(finishedAt), iso(publishedAt), iso(createdAt), language, ...editionCells(edition)]),
  };
  return definition;
}

// --- A report -------------------------------------------------------------------

/** EM-143: the figures of a report, a line for the whole and one for each day, language, recipient domain, link and so on. */
function reportExport(ctx: AppContext, database: EmailDatabaseRow, { kind, sending, ...range }: Pick<ExportFilter, 'kind' | 'sending' | 'test' | keyof RangeInput>): Export<ReportLine> {
  const missing = kind === undefined ? 'kind' : sending === undefined ? 'sending' : null;
  if (missing !== null) throw apiError('validation_failed', 'Name the report: its `kind`, and in `sending` the ID of a template, a list, an issue or a campaign, or a label.', [{ path: missing, code: 'required', message: `${missing} is required.` }]);
  return {
    read: async (cursor, limit) => {
      const from = cursor === undefined ? 0 : Number(cursor);
      if (!Number.isInteger(from) || from < 0) throw apiError('validation_failed', 'The cursor is not one a previous page gave.', [{ path: 'cursor', code: 'invalid', message: 'Pass the nextCursor of the previous page.' }]);
      const lines = reportLines(await readReport(ctx, database, kind!, sending!, range));
      return { items: lines.slice(from, from + limit), next: from + limit < lines.length ? String(from + limit) : null };
    },
    header: async () => ['by', 'value', 'name', ...REPORT_FIGURES],
    lines: (line) => [[line.by, line.value, line.name, ...REPORT_FIGURES.map((figure) => cellOf(line[figure]))]],
  };
}

// --- What a route sends -------------------------------------------------------

const PAGE = 500;

const OF_REPORTS = ['kind', 'sending', 'preset', 'from', 'to', 'test'] as const satisfies readonly (keyof ExportFilter)[];
const NARROWED_BY: Partial<Record<ExportWhat, readonly string[]>> = { messages: ['sending'], people: ['sending'], issues: ['newsletter'], report: OF_REPORTS };

function exportOf(ctx: AppContext, database: EmailDatabaseRow, what: ExportWhat, filter: ExportFilter): Export<unknown> {
  // Ignored, one would give more than was asked for.
  const misplaced = Object.keys(filter).find((key) => filter[key as keyof ExportFilter] !== undefined && (what === 'contacts' ? key === 'newsletter' || (OF_REPORTS as readonly string[]).includes(key) : !NARROWED_BY[what]?.includes(key)));
  if (misplaced !== undefined) throw apiError('validation_failed', `\`${misplaced}\` does not narrow an export of ${what}. The filters of a search are for \`contacts\`, \`sending\` for \`messages\` and \`people\`, \`newsletter\` for \`issues\`, and \`sending\` with \`kind\` and a range for \`report\`.`, [{ path: misplaced, code: 'invalid', message: 'Leave it out.' }]);
  switch (what) {
    case 'contacts': return contactsExport(ctx, database, filter) as Export<unknown>;
    case 'suppressions': return suppressionsExport(ctx, database) as Export<unknown>;
    case 'messages': return messagesExport(ctx, database, filter.sending) as Export<unknown>;
    case 'people': return peopleExport(ctx, database, filter.sending) as Export<unknown>;
    case 'templates': return templatesExport(ctx, database) as Export<unknown>;
    case 'issues': return issuesExport(ctx, database, filter.newsletter) as Export<unknown>;
    case 'report': return reportExport(ctx, database, filter) as Export<unknown>;
  }
}

/** One page, for MCP and for programs that follow a cursor. */
export async function exportPage(ctx: AppContext, database: EmailDatabaseRow, what: ExportWhat, filter: ExportFilter, page: { cursor?: string | undefined; limit: number }): Promise<{ items: unknown[]; nextCursor: string | null }> {
  const { items, next } = await exportOf(ctx, database, what, filter).read(page.cursor, page.limit);
  return { items, nextCursor: next };
}

/**
 * The whole, as the text of a file. The first page is read before the answer begins, so that a filter
 * that is wrong is an error and not a file cut short; a failure after that breaks the connection.
 */
export async function exportFile(ctx: AppContext, database: EmailDatabaseRow, what: ExportWhat, format: 'csv' | 'json', filter: ExportFilter): Promise<AsyncGenerator<string>> {
  const definition = exportOf(ctx, database, what, filter);
  const header = format === 'csv' ? await definition.header() : [];
  const first = await definition.read(undefined, PAGE);
  const pages = async function* () {
    for (let page = first; ; page = await definition.read(page.next, PAGE)) {
      yield page.items;
      if (page.next === null) return;
    }
  };
  return format === 'csv' ? csvText(header, pages(), definition.lines) : jsonText({ emailDatabaseId: database.id, exportedAt: new Date() }, { [what]: pages() }, definition.tail);
}

export async function* csvText<T>(header: string[], pages: AsyncIterable<T[]>, lines: Export<T>['lines']): AsyncGenerator<string> {
  yield `${CSV_BOM}${csvRow(header)}\r\n`;
  for await (const items of pages) yield items.flatMap(lines).map((cells) => `${csvRow(cells.map((cell) => (cell ? neutralCell(cell) : cell)))}\r\n`).join('');
}

/** One JSON document with long lists in it, an item a line. */
export async function* jsonText(head: Record<string, unknown>, lists: Record<string, AsyncIterable<unknown[]>>, tail?: (items: number) => Promise<Record<string, unknown>>): AsyncGenerator<string> {
  const fields = (of: Record<string, unknown>) => Object.entries(of).map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`);
  yield `{${fields(head).join(',')}`;
  let count = 0;
  for (const [key, pages] of Object.entries(lists)) {
    yield `,${JSON.stringify(key)}:[`;
    let first = true;
    for await (const items of pages) {
      if (items.length === 0) continue;
      yield `${first ? '' : ','}\n${items.map((item) => JSON.stringify(item)).join(',\n')}`;
      first = false;
      count += items.length;
    }
    yield ']';
  }
  if (tail) yield `,${fields(await tail(count)).join(',')}`;
  yield '}\n';
}

/**
 * EM-143: everything held of one contact, to answer a request for access: its fields, its lists, each
 * consent, its suppressions and those lifted since, what it received, what a backend reported of it, and its messages with their events,
 * their attachments' names and the values they were written with. Not the links that act for the person
 * (EM-092): whoever is sent this document could use them. Nor the values of a message that holds a secret,
 * which the log does not show either while it waits (EM-078).
 */
export async function exportContact(ctx: AppContext, database: EmailDatabaseRow, contactId: string): Promise<AsyncGenerator<string>> {
  const { db } = ctx;
  const [row] = await db.select().from(emailContacts).where(and(eq(emailContacts.id, contactId), eq(emailContacts.emailDatabaseId, database.id)));
  if (!row) throw contactNotFound();
  const [contact] = await peopleOf(db, database.id, [row]);
  const history = await db
    .select({ reason: emailSuppressions.reason, note: emailSuppressions.note, source: emailSuppressions.source, createdAt: emailSuppressions.createdAt, liftedAt: emailSuppressions.liftedAt })
    .from(emailSuppressions)
    .where(and(eq(emailSuppressions.emailDatabaseId, database.id), eq(emailSuppressions.addressNormalized, row.addressNormalized)))
    .orderBy(asc(emailSuppressions.reason));
  const received = await db.select({ sendingKind: emailRecipients.sendingKind, sendingId: emailRecipients.sendingId, step: emailRecipients.step, listId: emailRecipients.listId, receivedAt: emailRecipients.receivedAt }).from(emailRecipients).where(eq(emailRecipients.contactId, contactId)).orderBy(asc(emailRecipients.receivedAt));
  const messages = async function* () {
    for (let cursor: string | undefined; ; ) {
      const page = await messagesPage(db, database.id, { contact: contactId }, cursor, 100);
      const ids = page.items.map((message) => message.id);
      const [values, events, attachments] =
        ids.length === 0
          ? [[], [], []]
          : [
              await db.select({ id: emailMessages.id, values: emailMessages.values }).from(emailMessages).where(and(inArray(emailMessages.id, ids), eq(emailMessages.storeContent, true))),
              await db.select({ messageId: emailMessageEvents.messageId, type: emailMessageEvents.type, occurredAt: emailMessageEvents.occurredAt, bounceClass: emailMessageEvents.bounceClass, machine: emailMessageEvents.machine, linkId: emailMessageEvents.linkId, diagnostic: emailMessageEvents.diagnostic }).from(emailMessageEvents).where(inArray(emailMessageEvents.messageId, ids)).orderBy(asc(emailMessageEvents.occurredAt)),
              await db.select({ messageId: emailAttachments.messageId, filename: emailAttachments.filename, contentType: emailAttachments.contentType, bytes: emailAttachments.bytes }).from(emailAttachments).where(inArray(emailAttachments.messageId, ids)).orderBy(asc(emailAttachments.position)),
            ];
      const of = <T extends { messageId: string | null }>(rows: T[], id: string) => rows.filter((one) => one.messageId === id).map(({ messageId: _, ...one }) => one);
      yield page.items.map((message) => ({
        ...message,
        values: withoutActing(values.find((one) => one.id === message.id)?.values ?? null),
        events: of(events, message.id),
        attachments: of(attachments, message.id),
      }));
      if (page.next === null) return;
      cursor = page.next;
    }
  };
  const customEvents = async function* () {
    const e = emailCustomEvents;
    for (let after: { at: string; id: string } | undefined; ; ) {
      const rows = await db
        .select({ id: e.id, at: sql<string>`${e.occurredAt}::text`, event: { eventId: e.eventId, name: e.name, params: e.params, occurredAt: e.occurredAt } })
        .from(e)
        .where(and(eq(e.contactId, contactId), eq(e.emailDatabaseId, database.id), after && sql`(${e.occurredAt}, ${e.id}) > (${after.at}::timestamptz, ${after.id}::uuid)`))
        .orderBy(asc(e.occurredAt), asc(e.id))
        .limit(PAGE);
      yield rows.map(({ event }) => event);
      if (rows.length < PAGE) return;
      after = rows.at(-1);
    }
  };
  const { consent, ...fields } = contact!;
  return jsonText({ emailDatabaseId: database.id, exportedAt: new Date(), contact: { ...fields, suppressions: history }, consent: consent.map(presentConsent), received }, { messages: messages(), customEvents: customEvents() });
}

const withoutActing = (values: Record<string, unknown> | null) => values && Object.fromEntries(Object.entries(values).filter(([tag]) => MERGE_TAGS[tag]?.link !== true));
