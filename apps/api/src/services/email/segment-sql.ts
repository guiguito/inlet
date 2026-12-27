import { and, eq, isNotNull, sql, type SQL } from 'drizzle-orm';
import { instantOrDay, readSegment, tagKey, type SegmentDefinition, type SegmentProblem, type SegmentRule } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailAttributeKeys, emailContacts, emailEventNames, emailLists, emailSegments, emailSendings, type EmailDatabaseRow } from '../../db/schema.js';
import { daysInMonths, leastDaysInMonths, type OperatorLimits } from '../../env.js';
import { apiError } from '../../lib/errors.js';
import { effectiveEmailRetention } from './databases.js';

/**
 * A segment as one condition over `email_contacts` (EM-061 to EM-064, EM-067). It is checked against
 * the database each time it is used, not only when it is saved: a list or a sending it names may have
 * gone since, and then it answers `segment_invalid`, never a wider audience (EM-037, EM-063).
 *
 * Every value is a bound parameter. A leaf is true, or false or null when it does not hold: the
 * negations, which must be true of a missing value (EM-062), are written `not coalesce(…, false)`.
 */

const DAY_MS = 86_400_000;

type At = { databaseId: string; now: Date };
type Rule<F extends SegmentRule['field']> = Extract<SegmentRule, { field: F }>;

const not = (condition: SQL): SQL => sql`not coalesce(${condition}, false)`;
const any = (conditions: SQL[], how: 'and' | 'or'): SQL => sql`(${sql.join(conditions, sql.raw(` ${how} `))})`;
const ago = (days: number, { now }: At): string => new Date(now.getTime() - days * DAY_MS).toISOString();

// --- Leaves -----------------------------------------------------------------

/** As a condition in a content compares: composed, in lower case. PostgreSQL lowers both sides, so its locale cannot tell them apart. */
const folded = (value: string): SQL => sql`lower(${value.normalize('NFC')}::text)`;
const compared = (column: SQL): SQL => sql`lower(normalize(${column}))`;

/** `value` in lower case already: a column, or `compared` of one. */
function text(value: SQL, rule: { operator: string; value?: unknown }): SQL {
  const given = () => folded(rule.value as string);
  switch (rule.operator) {
    case 'equals': return sql`${value} = ${given()}`;
    case 'not_equals': return not(sql`${value} = ${given()}`);
    case 'one_of': return sql`${value} in (${sql.join((rule.value as string[]).map(folded), sql`, `)})`;
    case 'contains': return sql`strpos(${value}, ${given()}) > 0`;
    case 'not_contains': return not(sql`strpos(${value}, ${given()}) > 0`);
    case 'starts_with': return sql`starts_with(${value}, ${given()})`;
    case 'ends_with': return sql`right(${value}, length(${given()})) = ${given()}`;
    case 'exists': return sql`${value} is not null`;
    case 'not_exists': return sql`${value} is null`;
    default: throw new Error(`The operator ${rule.operator} has no SQL.`);
  }
}

function time(value: SQL, rule: { operator: string; value?: unknown; days?: unknown }, at: At): SQL {
  const given = () => sql`${instantOrDay(rule.value as string)!.toISOString()}::timestamptz`;
  switch (rule.operator) {
    case 'before': return sql`${value} < ${given()}`;
    case 'after': return sql`${value} > ${given()}`;
    case 'within_last': return sql`(${value} >= ${ago(rule.days as number, at)}::timestamptz and ${value} <= ${at.now.toISOString()}::timestamptz)`;
    case 'more_than_ago': return sql`${value} < ${ago(rule.days as number, at)}::timestamptz`;
    default: throw new Error(`The operator ${rule.operator} has no SQL.`);
  }
}

/** Of a few known words, never missing. */
function word(value: SQL, rule: { operator: 'equals' | 'not_equals' | 'one_of'; value: string | string[] }): SQL {
  if (rule.operator === 'one_of') return sql`${value}::text in (${sql.join((rule.value as string[]).map((one) => sql`${one}`), sql`, `)})`;
  return rule.operator === 'equals' ? sql`${value}::text = ${rule.value}` : sql`${value}::text <> ${rule.value}`;
}

const NUMBERS = { greater: '>', greater_or_equal: '>=', less: '<', less_or_equal: '<=' } as const;
/** What `instantOrDay` reads, as a pattern: PostgreSQL would also take `now` and `yesterday`. The one time it cannot hold, an offset past 15:59, matches nothing. */
const INSTANT = String.raw`^\d{4}-\d\d-\d\d([Tt]([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?([Zz]|[+-]\d\d:\d\d))?$`;

function attributeRule(rule: Rule<'attribute'>, at: At): SQL {
  const held = sql`(${emailContacts.attributes} -> ${rule.key}::text)`;
  const content = sql`(${emailContacts.attributes} ->> ${rule.key}::text)`;
  /** Null unless the attribute is of this type: a number compares with a number only (EM-062). */
  const typed = (type: 'string' | 'number', then: SQL) => sql`(case when jsonb_typeof(${held}) = ${sql.raw(`'${type}'`)} then ${then} end)`;
  const equals = (value: string | number | boolean) => (typeof value === 'string' ? sql`${typed('string', compared(content))} = ${folded(value)}` : sql`${held} = ${JSON.stringify(value)}::jsonb`);
  switch (rule.operator) {
    case 'equals': return equals(rule.value);
    case 'not_equals': return not(equals(rule.value));
    case 'one_of': return any(rule.value.map(equals), 'or');
    case 'contains': case 'not_contains': case 'starts_with': case 'ends_with': return text(typed('string', compared(content)), rule);
    case 'exists': return sql`${held} is not null`;
    case 'not_exists': return sql`${held} is null`;
    case 'greater': case 'greater_or_equal': case 'less': case 'less_or_equal':
      return sql`${typed('number', sql`${held}::numeric`)} ${sql.raw(NUMBERS[rule.operator])} ${JSON.stringify(rule.value)}::numeric`;
    default: {
      const whole = sql`(case when length(${content}) = 10 then ${content} || 'T00:00:00Z' else ${content} end)`;
      return time(typed('string', sql`case when ${content} ~ ${INSTANT} and pg_input_is_valid(${whole}, 'timestamptz') then ${whole}::timestamptz end`), rule, at);
    }
  }
}

function tagRule(rule: Rule<'tag'>, at: At): SQL {
  const carries = (...tags: string[]) => sql`exists (select 1 from email_contact_tags t where t.contact_id = ${emailContacts.id} and t.email_database_id = ${at.databaseId}${tags.length === 0 ? sql`` : sql` and t.tag_normalized in (${sql.join(tags.map((tag) => sql`${tagKey(tag)}`), sql`, `)})`})`;
  switch (rule.operator) {
    case 'equals': return carries(rule.value);
    case 'not_equals': return sql`not ${carries(rule.value)}`;
    case 'one_of': return carries(...rule.value);
    case 'exists': return carries();
    case 'not_exists': return sql`not ${carries()}`;
  }
}

const subscription = (listId: string, more: SQL): SQL => sql`exists (select 1 from email_subscriptions s where s.contact_id = ${emailContacts.id} and s.list_id = ${listId}${more})`;

function listRule(rule: Rule<'list'>): SQL {
  const inState = (...states: string[]) => subscription(rule.list, states.length === 0 ? sql`` : sql` and s.state in (${sql.join(states.map((state) => sql`${state}::inlet_email_subscription_state`), sql`, `)})`);
  switch (rule.operator) {
    case 'equals': return inState(rule.value);
    case 'not_equals': return sql`not ${inState(rule.value)}`;
    case 'one_of': return inState(...rule.value);
    case 'exists': return inState();
    case 'not_exists': return sql`not ${inState()}`;
  }
}

// --- Engagement (EM-064) ----------------------------------------------------

type Engagement = Rule<'engagement'>;
const MARKETING = sql`('issue', 'campaign', 'flow')`;
const narrowed = (table: SQL, { list, sending }: Engagement): SQL =>
  sql`${list === undefined ? sql`` : sql` and ${table}.list_id = ${list}`}${sending === undefined ? sql`` : sql` and ${table}.sending_id = ${sending}`}`;

/**
 * From the recipients, which retention leaves (EM-142). A sending without a list is a service campaign or flow, not marketing:
 * it counts where a rule names it, or "received none" of it would hold for those who did.
 */
const received = (rule: Engagement, at: At): SQL => sql`exists (
  select 1 from email_recipients r
  where r.contact_id = ${emailContacts.id} and r.sending_kind in ${MARKETING}${rule.sending === undefined ? sql` and r.list_id is not null` : sql``}${narrowed(sql`r`, rule)}${rule.days === undefined ? sql`` : sql` and r.received_at >= ${ago(rule.days, at)}::timestamptz`})`;

const message = (rule: Engagement, at: At, more: SQL): SQL => sql`exists (
  select 1 from email_messages m
  where m.contact_id = ${emailContacts.id} and m.email_database_id = ${at.databaseId}${rule.sending === undefined ? sql` and m.stream = 'marketing'` : sql``} and m.sending_kind in ${MARKETING} and not m.on_test_connection${narrowed(sql`m`, rule)} and ${more})`;

/**
 * Whether an opening or a click of this contact can be known: they accept individual tracking, and in
 * the window one message tracked individually reached them. Without one, "did not" is not known.
 * Their present choice counts too: from a refusal on, nothing individual is read.
 */
const judged = (rule: Engagement, at: At): SQL =>
  sql`(${emailContacts.trackingChoice} = 'granted' and ${message(rule, at, sql`m.tracked_individually and m.state in ('accepted', 'delivered') and m.accepted_at >= ${ago(rule.days!, at)}::timestamptz`)})`;

/** By the last opening or click of each message, which machines do not count for: read from an index of the messages tracked individually. */
const reacted = (rule: Engagement, at: At, last: 'last_opened_at' | 'last_clicked_at'): SQL =>
  sql`(${emailContacts.trackingChoice} = 'granted' and ${message(rule, at, sql`m.tracked_individually and m.${sql.raw(last)} >= ${ago(rule.days!, at)}::timestamptz`)})`;

function engagementRule(rule: Engagement, at: At): SQL {
  switch (rule.operator) {
    case 'received': return received(rule, at);
    case 'not_received': return sql`not ${received(rule, at)}`;
    case 'opened': return reacted(rule, at, 'last_opened_at');
    case 'clicked': return reacted(rule, at, 'last_clicked_at');
    case 'not_opened': return sql`(${judged(rule, at)} and not ${reacted(rule, at, 'last_opened_at')})`;
    case 'not_clicked': return sql`(${judged(rule, at)} and not ${reacted(rule, at, 'last_clicked_at')})`;
    case 'reached_goal': return message(rule, at, sql`m.goal_reached_at >= ${ago(rule.days, at)}::timestamptz`);
  }
}

// --- Custom events (EM-631) ---------------------------------------------------

function eventRule({ name, operator, days, times }: Rule<'event'>, at: At): SQL {
  const performed = sql`exists (
    select 1 from email_custom_events e where e.contact_id = ${emailContacts.id} and e.email_database_id = ${at.databaseId} and e.name = ${name} and e.occurred_at >= ${ago(days, at)}::timestamptz and e.occurred_at <= ${at.now.toISOString()}::timestamptz offset ${times - 1})`;
  return operator === 'performed' ? performed : sql`not ${performed}`;
}

// --- The registry -----------------------------------------------------------

/** One entry for each field of `segmentRuleSchema`: Release 12 adds its signal rules there and here, and what they need checked in `checkSegment`. */
const FIELDS: { [F in SegmentRule['field']]: (rule: Rule<F>, at: At) => SQL } = {
  address: (rule) => text(sql`${emailContacts.addressNormalized}`, rule),
  addressDomain: (rule) => text(sql`split_part(${emailContacts.addressNormalized}, '@', 2)`, rule),
  firstName: (rule) => text(compared(sql`${emailContacts.firstName}`), rule),
  lastName: (rule) => text(compared(sql`${emailContacts.lastName}`), rule),
  company: (rule) => text(compared(sql`${emailContacts.company}`), rule),
  language: (rule) => text(sql`lower(${emailContacts.language})`, rule),
  timezone: (rule) => text(sql`lower(${emailContacts.timezone})`, rule),
  source: (rule) => word(sql`${emailContacts.source}`, rule),
  trackingChoice: (rule) => word(sql`${emailContacts.trackingChoice}`, rule),
  userId: (rule) => text(sql`${emailContacts.userId}`, rule),
  attribute: attributeRule,
  tag: tagRule,
  list: listRule,
  createdAt: (rule, at) => time(sql`${emailContacts.createdAt}`, rule, at),
  subscribedAt: (rule, at) => subscription(rule.list, sql` and s.state = 'subscribed' and ${time(sql`s.since`, rule, at)}`),
  engagement: engagementRule,
  event: eventRule,
};

const ruleSql = (rule: SegmentRule, at: At): SQL => (FIELDS[rule.field] as (rule: SegmentRule, at: At) => SQL)(rule, at);

/** The condition of a definition that `checkSegment` answered. */
export const segmentSql = (definition: SegmentDefinition, at: At): SQL =>
  any(definition.groups.map((group) => any(group.rules.map((rule) => ruleSql(rule, at)), group.match === 'all' ? 'and' : 'or')), definition.match === 'all' ? 'and' : 'or');

/** EM-064: each rule on opens or clicks with the condition of whom it can judge. */
export function trackedRules(definition: SegmentDefinition, at: At): { path: string; judged: SQL }[] {
  return definition.groups.flatMap((group, g) =>
    group.rules.flatMap((rule, r) => (rule.field === 'engagement' && /opened|clicked/.test(rule.operator) ? [{ path: `groups.${g}.rules.${r}`, judged: judged(rule, at) }] : [])),
  );
}

// --- Checking ---------------------------------------------------------------

const segmentInvalid = (problems: SegmentProblem[]) =>
  apiError('segment_invalid', `This segment cannot be used: ${problems[0]!.message}`, problems.map(({ path, message: words }) => ({ path, code: 'segment_invalid', message: words })));

/**
 * The issue or campaign of this database that has this ID, once it has begun: "received none" of one that has not would
 * hold for everyone. Release 12 adds its flows.
 */
async function begunSending(db: Db, databaseId: string, sendingId: string): Promise<{ listId: string | null } | undefined> {
  return (await db.select({ listId: emailSendings.listId }).from(emailSendings).where(and(eq(emailSendings.id, sendingId), eq(emailSendings.emailDatabaseId, databaseId), isNotNull(emailSendings.audienceSize))))[0];
}

/**
 * EM-063: what a request or a stored segment says, in canonical form, with the lists it names by their
 * ID: a list created later under the same key is another list (EM-037). Or `segment_invalid` with the
 * place of each problem.
 */
export async function checkSegment(db: Db, limits: OperatorLimits, database: EmailDatabaseRow, input: unknown): Promise<SegmentDefinition> {
  const read = readSegment(input);
  if (!read.ok) throw segmentInvalid(read.problems);
  const { definition } = read;
  const rules = definition.groups.flatMap((group, g) => group.rules.map((rule, r) => ({ rule, path: `groups.${g}.rules.${r}` })));
  const uses = (field: SegmentRule['field'][]) => rules.some(({ rule }) => field.includes(rule.field));
  const lists = uses(['list', 'subscribedAt', 'engagement']) ? await db.select({ id: emailLists.id, key: emailLists.key }).from(emailLists).where(eq(emailLists.emailDatabaseId, database.id)) : [];
  const attributes = new Map(uses(['attribute']) ? (await db.select({ key: emailAttributeKeys.key, types: emailAttributeKeys.observedTypes }).from(emailAttributeKeys).where(eq(emailAttributeKeys.emailDatabaseId, database.id))).map(({ key, types }) => [key, types]) : []);
  const events = new Set(uses(['event']) ? (await db.select({ name: emailEventNames.name }).from(emailEventNames).where(eq(emailEventNames.emailDatabaseId, database.id))).map(({ name }) => name) : []);
  const { messageMonths, customEventMonths } = effectiveEmailRetention(database, limits);
  const kept = daysInMonths(messageMonths);
  const eventsKept = leastDaysInMonths(customEventMonths);
  const problems: SegmentProblem[] = [];
  for (const { rule, path } of rules) {
    if (rule.field === 'attribute') {
      const types = attributes.get(rule.key);
      // Typed wrong, `not_equals` on it would hold for everyone. So it would with "3" where every contact has a number.
      if (!types) problems.push({ path: `${path}.key`, message: `No contact has had an attribute named ${rule.key}. See the attributes of this database.` });
      else if ((rule.operator === 'not_equals' || rule.operator === 'not_contains') && !types.some((type) => (type === 'instant' ? 'string' : type) === typeof rule.value)) {
        problems.push({ path: `${path}.value`, message: `This is a ${typeof rule.value === 'string' ? 'text' : typeof rule.value}, and no contact has had one in ${rule.key}, which holds: ${types.map((type) => (type === 'string' ? 'text' : type)).join(', ')}. The rule would hold for everyone.` });
      }
    }
    if ('list' in rule && rule.list !== undefined) {
      const list = lists.find(({ id, key }) => id === rule.list || key === rule.list);
      if (list) rule.list = list.id;
      else problems.push({ path: `${path}.list`, message: `The list ${rule.list} does not exist in this email database.` });
    }
    if (rule.field === 'event') {
      if (!events.has(rule.name)) problems.push({ path: `${path}.name`, message: `No event named ${rule.name} was ever reported here. See the event names of this database.` });
      if (rule.days > eventsKept) problems.push({ path: `${path}.days`, message: `Custom events are kept ${eventsKept} days here. Ask for at most ${eventsKept} days.` });
    }
    if (rule.field !== 'engagement') continue;
    if (rule.sending !== undefined) {
      const sending = await begunSending(db, database.id, rule.sending);
      if (!sending) problems.push({ path: `${path}.sending`, message: `No issue or campaign ${rule.sending} has been sent from this email database.` });
      // Nobody received it under another list, so its negation would hold for everyone.
      else if (rule.list !== undefined && sending.listId !== rule.list) problems.push({ path: `${path}.list`, message: `${rule.sending} was not sent to this list. Name the sending alone.` });
    }
    if (rule.operator !== 'received' && rule.operator !== 'not_received' && rule.days! > kept) problems.push({ path: `${path}.days`, message: `Messages are kept ${kept} days here, and with them what people opened and clicked. Ask for at most ${kept} days.` });
  }
  if (problems.length > 0) throw segmentInvalid(problems);
  return definition;
}

export const segmentNotFound = () => apiError('not_found', 'That segment does not exist in this email database.');

/** The condition of a saved segment, checked again. `now` fixes its windows for a run of several reads. */
export async function savedSegmentSql(db: Db, limits: OperatorLimits, database: EmailDatabaseRow, segmentId: string, now: Date): Promise<SQL> {
  const [segment] = await db.select().from(emailSegments).where(and(eq(emailSegments.id, segmentId), eq(emailSegments.emailDatabaseId, database.id)));
  if (!segment) throw segmentNotFound();
  return segmentSql(await checkSegment(db, limits, database, segment.definition), { databaseId: database.id, now });
}

// --- Bounded reads ----------------------------------------------------------

const READ_TIMEOUT_MS = 20_000;

/**
 * Reads whose cost a request decides: a segment, or what a filter with one matches. In one
 * transaction, each statement within 20 seconds, four times the budget of hub 9.3.
 */
export async function boundedRead<T>(ctx: AppContext, read: (tx: Db) => Promise<T>, timeoutMs = READ_TIMEOUT_MS): Promise<T> {
  try {
    return await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('statement_timeout', ${String(timeoutMs)}, true)`);
      return read(tx);
    });
  } catch (error) {
    if ((error as { cause?: { code?: string } }).cause?.code !== '57014') throw error;
    throw apiError('query_limit_exceeded', 'This took more than 20 seconds and was stopped. Use fewer rules, a shorter window for what people received, opened or clicked, or a narrower filter.');
  }
}
