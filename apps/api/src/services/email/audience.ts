import { randomBytes } from 'node:crypto';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { completeLanguages, compileContent, groupSizes, mostRecipients, resolveLanguage, tagKey, type CompiledTemplate, type SendingDraft } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailContacts, emailContentVersions, emailDatabases, emailImports, emailLists, emailSendings, type EmailContentVersionRow, type EmailDatabaseRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { cappedSql } from './cap.js';
import { compileContext, variantsOf } from './content.js';
import { editionFor } from './outgoing.js';
import { boundedRead, checkSegment, savedSegmentSql, segmentSql } from './segment-sql.js';
import { readRefusal, refusalSql, type Refusal } from './suppressions.js';

/**
 * Who a sending is for (EM-601 to EM-604): one condition over `email_contacts`, which `countAudience` counts for
 * whoever writes or confirms it, and `drawAudience` turns once into `email_audience` when it starts.
 */

// --- The condition ------------------------------------------------------------

/** What is said of a part of the audience, with the place of that part in the draft before its own. */
export async function at<T>(path: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    throw apiError(error.code, error.message, (error.details ?? [{ code: error.code, message: error.message }]).map((detail) => ({ ...detail, path: detail.path ? `${path}.${detail.path}` : path })));
  }
}

const refused = (code: 'not_found' | 'validation_failed', path: string, message: string) => apiError(code, message, [{ path, code, message }]);

/** By its ID alone: a list created later under the key of one that has gone is another list (EM-037). */
async function listNamed(db: Db, databaseId: string, listId: string, path: string): Promise<string> {
  const [list] = await db.select({ id: emailLists.id }).from(emailLists).where(and(eq(emailLists.id, listId), eq(emailLists.emailDatabaseId, databaseId)));
  if (!list) throw refused('not_found', path, `The list ${listId} does not exist in this email database. Choose another one.`);
  return list.id;
}

/** EM-218: a sending, with the one that it takes its audience from when it follows one, and whom of it. */
export type Follows = Pick<typeof emailSendings.$inferSelect, 'id' | 'newsletterId' | 'followsId' | 'followsWhat'>;
export const FOLLOWS_NOBODY: Follows = { id: '', newsletterId: null, followsId: null, followsWhat: null };

/** A sending and those it follows, the nearest first. */
async function ancestry(db: Db, databaseId: string, id: string): Promise<string[]> {
  const { rows } = await db.execute<{ id: string }>(sql`
    with recursive above as (
      select id, follows_id, 0 as depth from email_sendings where id = ${id} and email_database_id = ${databaseId}
      union all select s.id, s.follows_id, a.depth + 1 from email_sendings s join above a on s.id = a.follows_id where s.email_database_id = ${databaseId}
    ) select id from above order by depth`);
  return rows.map((row) => row.id);
}

/**
 * EM-218: those a sending left, by the message each has or has not of it. Never whom one further up reached, unless its message says that they did not get it: once that has expired, they count as reached; nor anybody drawn for another follow-up of
 * the same first one, whatever became of their message: that is for a follow-up of that one. So two of one kind share nobody. `own` is the sending
 * asked about, which may be drawn already. When what it follows is gone nobody can be told apart, and it is refused.
 */
async function leftBySql(db: Db, databaseId: string, own: string, followsId: string, what: NonNullable<Follows['followsWhat']>): Promise<SQL> {
  const [first] = await db.select().from(emailSendings).where(and(eq(emailSendings.id, followsId), eq(emailSendings.emailDatabaseId, databaseId)));
  if (!first || first.startedAt === null || first.audienceSize === null) throw refused('not_found', 'followsId', 'The issue or campaign that this one follows does not exist any more, so nobody can tell whom it left.');
  const above = await ancestry(db, databaseId, followsId);
  const others = (await withFollowUps(db, databaseId, [above.at(-1)!])).filter((id) => id !== own && !above.includes(id));
  const drawn = (ids: readonly string[], more = sql``) => sql`exists (select 1 from email_audience a where a.contact_id = ${emailContacts.id} and a.sending_id = any(${sql.param([...ids])}::text[])${more})`;
  const message = (is: SQL) => sql`exists (select 1 from email_messages m where m.sending_id = ${followsId} and m.contact_id = ${emailContacts.id} and m.sending_kind in ('issue', 'campaign') and ${is})`;
  const since = sql`${first.startedAt.toISOString()}::timestamptz`;
  const left = {
    capped: () => message(sql`m.state = 'skipped' and m.state_reason = 'frequency_cap'`),
    joined_since: () => sql`${first.listId === null ? sql`${emailContacts.createdAt} > ${since}` : sql`exists (select 1 from email_subscriptions s where s.contact_id = ${emailContacts.id} and s.list_id = ${first.listId} and s.state = 'subscribed' and s.since > ${since})`} and not ${drawn(above)}`,
    // Canceled, or not made yet when it was stopped.
    not_released: () => sql`(${message(sql`m.state = 'canceled'`)} or ${drawn([followsId], sql` and not a.held_out and a.place > ${first.stagedPlace}`)})`,
    not_received: () => message(sql`m.state in ('failed', 'unknown')`),
  }[what]();
  // Of the one it follows the message itself says it: whoever the provider took it for and gave up is among its recipients, and did not receive it.
  const reached = above.filter((id) => id !== followsId);
  return sql`(${left} and not exists (select 1 from email_recipients r where r.contact_id = ${emailContacts.id} and r.sending_id = any(${sql.param(reached)}::text[])
    and not exists (select 1 from email_messages m where m.sending_id = r.sending_id and m.contact_id = r.contact_id and m.sending_kind in ('issue', 'campaign') and m.state in ('failed', 'canceled', 'skipped'))) and not ${drawn(others)})`;
}

/** These sendings, those that follow them, and so on (EM-218). */
export async function withFollowUps(db: Db, databaseId: string, sendingIds: readonly string[]): Promise<string[]> {
  const known = new Set((await db.select({ id: emailSendings.id }).from(emailSendings).where(and(eq(emailSendings.emailDatabaseId, databaseId), inArray(emailSendings.id, [...sendingIds])))).map(({ id }) => id));
  const gone = sendingIds.findIndex((id) => !known.has(id));
  if (gone !== -1) throw refused('not_found', `audience.exclude.sendings.${gone}`, `The issue or campaign ${sendingIds[gone]} does not exist in this email database. Take it out of what is excluded, or choose another one.`);
  const { rows } = await db.execute<{ id: string }>(sql`
    with recursive family as (
      select id from email_sendings where id = any(${sql.param([...known])}::text[])
      union select s.id from email_sendings s join family f on s.follows_id = f.id where s.email_database_id = ${databaseId}
    ) select id from family`);
  return rows.map(({ id }) => id);
}

const subscribedTo = (listId: string): SQL => sql`exists (select 1 from email_subscriptions s where s.contact_id = ${emailContacts.id} and s.list_id = ${listId} and s.state = 'subscribed')`;

/**
 * EM-601, EM-602: the condition over `email_contacts`, before any suppression. Whatever it names that has gone, or is
 * another database's, is refused with its place in the draft: nothing here is ever left out of the condition, since
 * each part that is would make the audience wider (EM-037, EM-603). `follows` is asked of every caller for the same reason.
 */
export async function audienceSql(ctx: AppContext, db: Db, database: EmailDatabaseRow, draft: Pick<SendingDraft, 'stream' | 'listId' | 'audience'>, { id: own, followsId, followsWhat }: Follows, now: Date): Promise<SQL> {
  const { stream, listId, audience } = draft;
  const { limits } = ctx.env;
  const saved = (path: string, segmentId: string) => at(path, () => savedSegmentSql(db, limits, database, segmentId, now));
  const carries = (tags: readonly string[]) => sql`exists (select 1 from email_contact_tags t where t.contact_id = ${emailContacts.id} and t.email_database_id = ${database.id} and t.tag_normalized = any(${sql.param(tags.map(tagKey))}::text[]))`;
  const parts: SQL[] = [sql`${emailContacts.emailDatabaseId} = ${database.id}`];

  if (stream === 'marketing') {
    if (listId === null) throw refused('validation_failed', 'listId', 'Choose the list whose subscribers receive this.');
    parts.push(subscribedTo(await listNamed(db, database.id, listId, 'listId')));
  } else {
    // A list that did nothing would be read as one that narrows.
    if (listId !== null) throw refused('validation_failed', 'listId', 'A service campaign goes to people whatever their lists. Take the list out, or narrow it by a segment.');
    parts.push(sql`(not exists (select 1 from email_subscriptions s where s.contact_id = ${emailContacts.id} and s.state = 'pending') or exists (select 1 from email_subscriptions s where s.contact_id = ${emailContacts.id} and s.state <> 'pending'))`);
  }

  if (audience.segmentId !== undefined) parts.push(await saved('audience.segmentId', audience.segmentId));
  if (audience.rules !== undefined) parts.push(segmentSql(await at('audience.rules', () => checkSegment(db, limits, database, audience.rules)), { databaseId: database.id, now }));
  if (audience.tags.length > 0) parts.push(carries(audience.tags));

  if (followsId !== null && followsWhat !== null) parts.push(await leftBySql(db, database.id, own, followsId, followsWhat));

  const { exclude } = audience;
  const out: SQL[] = [];
  for (const [i, id] of exclude.lists.entries()) out.push(subscribedTo(await listNamed(db, database.id, id, `audience.exclude.lists.${i}`)));
  for (const [i, id] of exclude.segments.entries()) out.push(await saved(`audience.exclude.segments.${i}`, id));
  if (exclude.tags.length > 0) out.push(carries(exclude.tags));
  if (exclude.sendings.length > 0) {
    // From the recipients, which outlive the messages (EM-142).
    out.push(sql`exists (select 1 from email_recipients r where r.contact_id = ${emailContacts.id} and r.sending_id = any(${sql.param(await withFollowUps(db, database.id, exclude.sendings))}::text[]))`);
  }
  if (exclude.imports.length > 0) {
    const known = new Set((await db.select({ id: emailImports.id }).from(emailImports).where(and(eq(emailImports.emailDatabaseId, database.id), inArray(emailImports.id, exclude.imports)))).map(({ id }) => id));
    const gone = exclude.imports.findIndex((id) => !known.has(id));
    if (gone !== -1) throw refused('not_found', `audience.exclude.imports.${gone}`, `The import ${exclude.imports[gone]} does not exist in this email database. Take it out of what is excluded, or choose another one.`);
    out.push(sql`exists (select 1 from email_consent_records r where r.contact_id = ${emailContacts.id} and r.import_id = any(${sql.param(exclude.imports)}::text[]))`);
  }
  if (exclude.domains.length > 0) out.push(sql`split_part(${emailContacts.addressNormalized}, '@', 2) = any(${sql.param(exclude.domains)}::text[])`);
  // A rule may be neither true nor false of somebody (`segment-sql.ts`): it does not hold then, and they are not left out.
  parts.push(...out.map((condition) => sql`not coalesce(${condition}, false)`));
  return sql`(${sql.join(parts, sql` and `)})`;
}

/** Why each contact of the condition may not receive it now, or null. */
const refusalOf = (databaseId: string, stream: 'marketing' | 'service', listId: string | null): SQL<string | null> =>
  refusalSql({ databaseId, addressHash: sql`${emailContacts.addressHash}`, contactId: sql`${emailContacts.id}`, pausedUntil: sql`${emailContacts.marketingPausedUntil}`, stream: sql`${stream}::text`, critical: sql`false`, listId: sql`${listId}::text` });

// --- Counting -----------------------------------------------------------------

export type LeftOut = Record<Refusal['reason'] | 'held_out', number>;
export type AudienceCount = {
  /** EM-151: who would receive it now, or at the time that was asked about: those over the frequency cap then are left out, and drawn all the same (`drawAudience`). The number a person confirms, and there is no other. */
  recipients: number;
  /** Everybody the list, the segment, the tags and the exclusions leave. */
  matched: number;
  /** Why the others would not: with `recipients` they sum to `matched`. */
  leftOut: LeftOut;
  /** Who may receive it by the language they read, and the edition they get. Those held out are among them, since nobody is drawn yet. */
  languages: { language: string; people: number; edition: string }[];
  /** EM-251: how many of those of each language agreed to be tracked individually. */
  agreed: Record<string, number>;
  /** By merge tag without a fallback, how many of them have nothing to put there. */
  emptyValues: Record<string, number>;
};

/** The column a merge tag about the contact reads, as text. */
function columnOf(ref: string): SQL | null {
  if (ref.startsWith('attr.')) return sql`(${emailContacts.attributes} ->> ${ref.slice('attr.'.length)}::text)`;
  const columns = { first_name: emailContacts.firstName, last_name: emailContacts.lastName, company: emailContacts.company, language: emailContacts.language };
  return Object.hasOwn(columns, ref) ? sql`${columns[ref as keyof typeof columns]}` : null;
}

/** Of each edition of a draft, in both versions of a test, the tags without a fallback. One that does not compile has none: pre-flight says what is wrong with it. */
async function unprotected(ctx: AppContext, db: Db, database: EmailDatabaseRow, { stream, content, test }: SendingDraft): Promise<Map<string, Set<string>>> {
  const versions = [content, variantsOf(content, test)?.b ?? {}];
  const found = new Map<string, Set<string>>();
  // Neither the sender nor the brand: they change no tag about the contact, and one that has gone is for pre-flight to say.
  const context = await compileContext(ctx, db, database, {}, { kind: stream });
  for (const version of versions) {
    for (const language of completeLanguages(version)) {
      const compiled = compileContent(version[language]!, { ...context, language });
      found.set(language, new Set([...(found.get(language) ?? []), ...(compiled.ok ? compiled.template.withoutFallback : [])]));
    }
  }
  return found;
}

/**
 * EM-601, EM-151: how many people a draft, saved or not, would reach now, who is left out and why, and what they read.
 * The one function that computes the number a person confirms. `at`: when it is to leave, if that is later. The cap is asked for then,
 * since whoever has had enough this week has not next week; everything else is of now.
 */
export async function countAudience(ctx: AppContext, database: EmailDatabaseRow, draft: SendingDraft, follows: Follows, at: Date | null = null): Promise<AudienceCount> {
  return boundedRead(ctx, async (tx) => {
    const condition = await audienceSql(ctx, tx, database, draft, follows, new Date(ctx.now()));
    const capped = await cappedSql(tx, database, draft, follows.newsletterId, sql`${emailContacts.id}`, new Date(Math.max(ctx.now(), at?.getTime() ?? 0)));
    const editions = await unprotected(ctx, tx, database, draft);
    const refs = [...new Set([...editions.values()].flatMap((all) => [...all]))].flatMap((ref) => (columnOf(ref) ? [{ ref, column: columnOf(ref)! }] : []));
    const { rows } = await tx.execute<{ language: string; refusal: string | null; capped: boolean; people: number; agreed: number; empty: number[] }>(sql`
      select language, refusal, refusal is null and capped as capped, count(*)::int as people, count(*) filter (where agreed)::int as agreed, array[${sql.join(refs.map((_, i) => sql`count(*) filter (where ${sql.identifier(`empty_${i}`)})::int`), sql`, `)}]::int[] as empty from (
        select coalesce(${emailContacts.language}, ${database.defaultLanguage}::text) as language, ${refusalOf(database.id, draft.stream, draft.listId)} as refusal, ${capped} as capped, ${emailContacts.trackingChoice} = 'granted' as agreed
          ${sql.join(refs.map(({ column }, i) => sql`, coalesce(${column}, '') = '' as ${sql.identifier(`empty_${i}`)}`))}
        from email_contacts where ${condition}) matched
      group by 1, 2, 3`);

    const leftOut: LeftOut = { suppressed: 0, not_subscribed: 0, marketing_paused: 0, contact_deleted: 0, frequency_cap: 0, held_out: 0 };
    const languages = new Map<string, number>();
    const emptyValues: Record<string, number> = {};
    const agreed: Record<string, number> = {};
    let [matched, eligible] = [0, 0];
    for (const { language, refusal, capped: over, people, agreed: tracked, empty } of rows) {
      matched += people;
      const why = readRefusal(refusal);
      if (why) {
        leftOut[why.reason] += people;
        continue;
      }
      if (over) {
        leftOut.frequency_cap += people;
        continue;
      }
      eligible += people;
      languages.set(language, people);
      agreed[language] = tracked;
      const read = editions.get(resolveLanguage(language, [...editions.keys()], database.defaultLanguage));
      refs.forEach(({ ref }, i) => {
        if (read?.has(ref) && empty[i]! > 0) emptyValues[ref] = (emptyValues[ref] ?? 0) + empty[i]!;
      });
    }
    leftOut.held_out = groupSizes(eligible, { holdoutPercent: draft.holdoutPercent, sharePercent: 0, splitPercent: 0 }).heldOut;
    return {
      recipients: eligible - leftOut.held_out,
      matched,
      leftOut,
      languages: [...languages].map(([language, people]) => ({ language, people, edition: resolveLanguage(language, [...editions.keys()], database.defaultLanguage) })).sort((a, b) => b.people - a.people || (a.language < b.language ? -1 : 1)),
      agreed,
      emptyValues,
    };
  });
}

// --- Who is gone since ----------------------------------------------------------

/**
 * EM-021, EM-146, EM-626: a contact who is deleted or erased stays a place, in their group, with the times of it, and is nobody: the mark is made at random. Without their rows a list that is cleaned of
 * those who bounced, whom only one group has, would show an effect. The caller holds the contact, which a draw does too, so none is written after.
 */
export async function forgetAudience(tx: Db, contactId: string): Promise<void> {
  await tx.execute(sql`update email_audience set contact_id = 'gone_' || gen_random_uuid() where contact_id = ${contactId}`);
}

/** Of rows of the audience, those whose contact is still there. A wave is a number of these. */
export const stillThere = (contactId: SQL): SQL => sql`not starts_with(${contactId}, 'gone_')`;

// --- The draw (EM-604, Email Campaigns A.1) -------------------------------------

type Sending = typeof emailSendings.$inferSelect;

/** Somebody updated, unscheduled or stopped a sending while its audience was drawn. Nothing of the draw is kept: read the sending again. */
export class SendingChanged extends ApiError {
  constructor() {
    super('sending_state_conflict', 'This sending was changed while its audience was drawn. Nothing was drawn. Look at it again.');
  }
}
const FROZEN = ['state', 'versionRevision', 'contentVersionId', 'audienceSize', 'confirmedCount'] as const satisfies readonly (keyof Sending)[];

/**
 * For each language contacts have, '' for those without one: the edition they read, and the version of a test they may
 * get of it. `ab` is either; `a` or `b` the only one that has their language (EM-617); '' that there is one version.
 */
function editionsOf(version: Pick<EmailContentVersionRow, 'compiled' | 'defaultLanguage'>, languages: readonly string[]): { language: string; edition: string; variants: string }[] {
  const wanted = Object.keys(version.compiled);
  return languages.map((language) => {
    const found = wanted.map((variant) => editionFor(version, variant, language || null)).filter((one): one is { variant: string; template: CompiledTemplate } => one !== null);
    if (found.length === 0) throw new Error('A content version has no edition in its default language.');
    return { language, edition: found[0]!.template.language, variants: [...new Set(found.map(({ variant }) => variant))].sort().join('') };
  });
}

/** `size`: everybody drawn. `recipients`: of those, who would receive it now, to compare with the number confirmed; null when they were drawn before, and compared. */
export type Drawn = { size: number; recipients: number | null };

/**
 * Writes everybody a sending is for into `email_audience`, once, and answers how many. Asked again, or after a crash,
 * it answers what was drawn. The caller has frozen `version` and `content_version_id`; when a change of them, or of
 * the state, is committed meanwhile it throws `SendingChanged`, and the caller's transaction is to be rolled back. It takes its locks in the order
 * of `contacts-transaction.ts`, the sending last, so call it before `state` is changed in the same transaction, or in
 * one of its own.
 *
 * Everybody eligible has a rank by each of four hashes of the salt and their ID. The lowest by `holdout` are held out;
 * of the others who can take part the lowest by `test` are the test, and of those the lowest by `variant` get A. A test that
 * rounds to nobody is none: everybody gets A, or the only version their language has, and `test_size` is 0. Then `place`, from 1:
 * the test, then everyone else, each in the order of the hash `place`.
 *
 * Those held out keep the place they would have had, so `place` counts them too: a wave of n people who receive
 * something is not n places. `waveEnd` says which place it ends at. They are of the test when the draw of the test
 * reaches them, so that it ends at one place, `test_size`, that has the same meaning for both groups.
 *
 * Those over the frequency cap are drawn too, since their turn may come days later, and are skipped at their attempt if they are over it then (EM-622). They
 * are held out in the same share as the others, by a rank of their own, so that the people who receive it are exactly as many as `countAudience` said. The number
 * confirmed leaves them out: `capped` marks, by their places, those of them who would make more than it allows (EM-151) if the cap freed them, and who are skipped whatever it says by then.
 */
export async function drawAudience(ctx: AppContext, tx: Db, sending: Pick<Sending, 'id'>, now: Date): Promise<Drawn> {
  // One at a time, by a lock that is in nobody's order: of it and of all that follow the same first one, so that the second finds whom the other drew.
  const [asked] = await tx.select({ databaseId: emailSendings.emailDatabaseId }).from(emailSendings).where(eq(emailSendings.id, sending.id));
  const first = asked ? (await ancestry(tx, asked.databaseId, sending.id)).at(-1)! : sending.id;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${first}, 0))`);
  const [row] = await tx.select({ sending: emailSendings, database: emailDatabases }).from(emailSendings).innerJoin(emailDatabases, eq(emailDatabases.id, emailSendings.emailDatabaseId)).where(eq(emailSendings.id, sending.id)).for('key share', { of: emailDatabases });
  if (!row) throw apiError('not_found', 'That sending does not exist.');
  const { database, sending: read } = row;
  const { audienceSize, version, contentVersionId, confirmedCount, salt: given } = read;
  if (audienceSize !== null) return { size: audienceSize, recipients: null };
  const [content] = contentVersionId === null ? [] : await tx.select({ compiled: emailContentVersions.compiled, defaultLanguage: emailContentVersions.defaultLanguage }).from(emailContentVersions).where(eq(emailContentVersions.id, contentVersionId));
  if (version === null || !content) throw new Error(`The sending ${sending.id} is drawn before its version is frozen.`);

  const condition = await audienceSql(ctx, tx, database, version, read, now);
  const spoken = await tx.execute<{ language: string }>(sql`select distinct language from email_contacts where email_database_id = ${database.id} and language is not null`);
  const editions = editionsOf(content, ['', ...spoken.rows.map(({ language }) => language)]);
  const [byDefault] = editions;
  const over = await cappedSql(tx, database, version, read.newsletterId, sql`m.id`, now);
  const salt = given ?? randomBytes(16).toString('hex');
  const hash = (word: string) => sql`sha256(convert_to(${`${salt}:${word}:`}::text || id, 'UTF8'))`;
  // The rounding of `groupSizes`, on numbers only this statement knows: a half goes up.
  const share = (people: SQL, percent: number) => sql`((${people} * ${percent}::int + 50) / 100)`;
  const { rows: [drawn] } = await tx.execute<{ size: number; held_out: number; test_size: number; recipients: number; refused: Record<string, number> | null }>(sql`
    with matched as materialized (
      -- Held in the order of their IDs, as whoever writes about people holds them: the foreign key would take them in the order drawn.
      select email_contacts.id, coalesce(e.edition, ${byDefault!.edition}::text) as edition, coalesce(e.variants, ${byDefault!.variants}::text) as variants,
        ${refusalOf(database.id, version.stream, version.listId)} as refusal
      from email_contacts left join jsonb_to_recordset(${JSON.stringify(editions)}::jsonb) as e (language text, edition text, variants text) on e.language = coalesce(email_contacts.language, '')
      where ${condition} order by email_contacts.id for key share of email_contacts
    ), judged as (
      select id, edition, variants, ${over} as over_cap from matched m where refusal is null
    ), eligible as (
      select *, count(*) over (partition by over_cap) as people, row_number() over (partition by over_cap order by ${hash('holdout')}) as holdout_rank from judged
    ), grouped as (
      select *, holdout_rank <= ${share(sql`people`, version.holdoutPercent)} as held_out from eligible
    ), counted as (
      select *, count(*) filter (where not held_out and variants = 'ab') over () as testable,
        count(*) filter (where not held_out and variants = 'ab') over (order by ${hash('test')} rows unbounded preceding) as test_rank
      from grouped
    ), sized as (
      select *, ${share(sql`testable`, version.test?.sharePercent ?? 0)} as test from counted
    ), tested as (
      -- Somebody held out is of the test when the next of the others would be.
      select *, variants = 'ab' and test > 0 and (case when held_out then test_rank < test or test = testable else test_rank <= test end) as in_test from sized
    ), split as (
      select *, count(*) filter (where in_test and not held_out) over (order by ${hash('variant')} rows unbounded preceding) as variant_rank from tested
    ), placed as (
      select *, row_number() over (order by in_test desc, ${hash('place')}) as place from split
    ), confirmed as (
      select *, count(*) filter (where over_cap and not held_out) over (order by place) as over_rank, count(*) filter (where not over_cap and not held_out) over () as recipients from placed
    ), kept as (
      insert into email_audience (sending_id, contact_id, place, held_out, in_test, capped, variant, language)
      select ${sending.id}, id, place, held_out, in_test, coalesce(over_cap and not held_out and recipients + over_rank > ${confirmedCount === null ? null : mostRecipients(confirmedCount)}::int, false),
        case when held_out or variants = '' then null when in_test then case when variant_rank <= ${share(sql`test`, version.test?.splitPercent ?? 0)} then 'a' else 'b' end when variants <> 'ab' then variants when test = 0 then 'a' end,
        edition
      from confirmed returning held_out, in_test
    )
    select count(*)::int as size, count(*) filter (where held_out)::int as held_out, count(*) filter (where in_test)::int as test_size, (select count(*)::int from placed where not over_cap and not held_out) as recipients,
      (select jsonb_object_agg(refusal, people) from (select refusal, count(*) as people from matched where refusal is not null group by refusal) r) as refused
    from kept`);
  const leftOut: Record<string, number> = {};
  for (const [refusal, people] of Object.entries(drawn!.refused ?? {})) {
    const { reason } = readRefusal(refusal)!;
    leftOut[reason] = (leftOut[reason] ?? 0) + people;
  }
  // After the contacts, in the order of locks, so only now can it be held.
  const [held] = await tx.select().from(emailSendings).where(eq(emailSendings.id, sending.id)).for('no key update');
  if (!held || FROZEN.some((field) => held[field] !== read[field])) throw new SendingChanged();
  await tx.update(emailSendings).set({ salt, audienceSize: drawn!.size, heldOut: drawn!.held_out, testSize: drawn!.test_size, leftOut, stagedPlace: 0, stagedAt: null }).where(eq(emailSendings.id, sending.id));
  return { size: drawn!.size, recipients: drawn!.recipients };
}

/**
 * EM-614: the last place of a wave of `people` who receive something, after the place `after` and no further than
 * `upTo`: `test_size` while a test has no winner, else `audience_size`, as when `test_size` is 0 and there is no test. A wave is then the places from `after + 1` to
 * it. Those held out just behind its last person start with it (EM-626), so nobody is left behind the last wave. Of who
 * is still there: a contact deleted since makes no wave smaller.
 */
export async function waveEnd(db: Db, sendingId: string, { after, upTo, people }: { after: number; upTo: number; people: number }): Promise<number> {
  const { rows } = await db.execute<{ place: number }>(sql`
    select place from email_audience where sending_id = ${sendingId} and place > ${after} and place <= ${upTo} and not held_out and ${stillThere(sql`contact_id`)} order by place offset ${people} limit 1`);
  return rows[0] ? rows[0].place - 1 : upTo;
}
