import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { quietUntil, type FrequencyCap, type QuietHours, type SendingDraft } from '@inlet/shared/email';
import type { Db } from '../../db/index.js';
import { emailContacts, emailNewsletters, emailSendings, type EmailDatabaseRow, type EmailMessageRow } from '../../db/schema.js';

/**
 * How often a person is written to, and when (EM-620 to EM-623): the frequency cap, which ends a message, and quiet hours, which delay it.
 * Both are of the marketing stream, and asked at the attempt (EM-228).
 */

const DAY_MS = 86_400_000;

export const capOf = ({ capMessages, capDays }: Pick<EmailDatabaseRow, 'capMessages' | 'capDays'>): FrequencyCap | null => (capMessages === null || capDays === null ? null : { messages: capMessages, days: capDays });
export const nightOf = ({ quietFrom, quietTo }: Pick<EmailDatabaseRow, 'quietFrom' | 'quietTo'>): QuietHours | null => (quietFrom === null || quietTo === null ? null : { from: quietFrom, to: quietTo });

// --- Stricter (the matrix of 7.2) ------------------------------------------------

/** Whether whoever `after` lets through, `before` did too: no more messages, in no fewer days. Fewer messages in fewer days is neither stricter nor looser, so it is not. */
export const capKept = (before: FrequencyCap | null, after: FrequencyCap | null): boolean => before === null || (after !== null && after.messages <= before.messages && after.days >= before.days);

const around = (minutes: number): number => (minutes + 1_440) % 1_440;
/** Whether every quiet minute of `before` is one of `after`. */
export const nightKept = (before: QuietHours | null, after: QuietHours | null): boolean =>
  before === null || (after !== null && around(before.from - after.from) + around(before.to - before.from) <= around(after.to - after.from));

// --- The cap ----------------------------------------------------------------------

/**
 * EM-620: whether a contact has received as many messages as the cap allows, at `at`: now, or when a sending that is scheduled will leave. A message counts once,
 * at its last attempt, or when a backup was found to have left it in doubt without one, from the moment that attempt is recorded, and whenever it may have left: also one that was unknown and waits to be sent again.
 * What the provider refused does not, nor what left through the test connection, where nobody received anything (EM-202). `own`: a message that is asked about, which does not count for itself.
 */
export const overCapSql = ({ messages, days }: FrequencyCap, contactId: SQL, at: Date, own: SQL = sql`null::text`): SQL<boolean> => sql<boolean>`exists (
  select 1 from email_messages counted where counted.contact_id = ${contactId} and counted.counts_toward_cap and coalesce(counted.last_attempt_at, counted.state_at) > ${new Date(at.getTime() - days * DAY_MS).toISOString()}::timestamptz
    and (counted.state in ('accepted', 'delivered', 'bounced', 'unknown') or (counted.state = 'sending' and counted.batch_id is not null) or counted.repeated_at is not null)
    and not counted.on_test_connection and counted.id is distinct from ${own} offset ${messages - 1})`;

/** The same for a sending as it is written: a campaign, or an issue whose newsletter chose it (EM-474), that is not exempt. */
export async function cappedSql(db: Db, database: EmailDatabaseRow, { stream, capExempt }: Pick<SendingDraft, 'stream' | 'capExempt'>, newsletterId: string | null, contactId: SQL, at: Date, own?: SQL): Promise<SQL<boolean>> {
  const cap = capOf(database);
  if (cap === null || stream !== 'marketing' || capExempt) return sql<boolean>`false`;
  if (newsletterId !== null) {
    const [newsletter] = await db.select({ counts: emailNewsletters.frequencyCap }).from(emailNewsletters).where(eq(emailNewsletters.id, newsletterId));
    if (newsletter?.counts !== true) return sql<boolean>`false`;
  }
  return overCapSql(cap, contactId, at, own);
}

/**
 * Which of these messages the cap ends. It holds their contacts until the transaction ends, in the order of their IDs, and then counts: of two that would leave
 * at the same moment, the second finds the first. So it comes before the sending, the connection and the messages are held. Two messages of one person that are
 * asked about together do not see each other: only one of them may be attempted. Whether the sending is exempt is for the caller to know.
 */
export async function overCap(tx: Db, database: EmailDatabaseRow, messages: readonly Pick<EmailMessageRow, 'id' | 'contactId' | 'sendingId' | 'countsTowardCap'>[]): Promise<Set<string>> {
  const asked = messages.filter(({ contactId, sendingId }) => contactId !== null && sendingId !== null);
  if (asked.length === 0) return new Set();
  const cap = capOf(database);
  const counting = asked.filter(({ countsTowardCap }) => countsTowardCap);
  if (cap !== null && counting.length > 0) await tx.execute(sql`select 1 from email_contacts where id = any(${sql.param([...new Set(counting.map(({ contactId }) => contactId))])}::text[]) order by id for no key update`);
  // A statement of its own, which sees what was committed while the first one waited. `capped`: decided when they were drawn (EM-151), whatever the message counts for.
  const { rows } = await tx.execute<{ id: string }>(sql`
    select r.id from jsonb_to_recordset(${JSON.stringify(asked.map(({ id, contactId, sendingId, countsTowardCap }) => ({ id, contact: contactId, sending: sendingId, counts: countsTowardCap })))}::jsonb) r (id text, contact text, sending text, counts boolean)
    where exists (select 1 from email_audience a where a.sending_id = r.sending and a.contact_id = r.contact and a.capped)${cap === null ? sql`` : sql` or (r.counts and ${overCapSql(cap, sql`r.contact`, new Date(), sql`r.id`)})`}`);
  return new Set(rows.map(({ id }) => id));
}

// --- Quiet hours --------------------------------------------------------------------

/** EM-623. A welcome message is neither: it is marketing, so it waits, and it is no campaign, so it does not count (EM-620). */
const AT_ANY_HOUR: ReadonlySet<EmailMessageRow['sendingKind']> = new Set(['transactional', 'confirmation', 'test', 'diagnostic']);

/** EM-621: of these messages, those for whom it is night, and when it ends. An issue waits when its newsletter chose it (EM-474). */
export async function quietEnds(db: Db, database: EmailDatabaseRow, messages: readonly Pick<EmailMessageRow, 'id' | 'contactId' | 'stream' | 'sendingKind' | 'sendingId'>[], now: Date): Promise<Map<string, Date>> {
  const night = nightOf(database);
  const marketing = night === null ? [] : messages.filter(({ stream, sendingKind, contactId }) => stream === 'marketing' && contactId !== null && !AT_ANY_HOUR.has(sendingKind));
  if (night === null || marketing.length === 0) return new Map();
  const issues = [...new Set(marketing.flatMap(({ sendingKind, sendingId }) => (sendingKind === 'issue' && sendingId !== null ? [sendingId] : [])))];
  const obeying = new Set(issues.length === 0 ? [] : (await db.select({ id: emailSendings.id }).from(emailSendings).innerJoin(emailNewsletters, eq(emailNewsletters.id, emailSendings.newsletterId)).where(and(inArray(emailSendings.id, issues), eq(emailNewsletters.quietHours, true)))).map(({ id }) => id));
  const zones = new Map((await db.select({ id: emailContacts.id, timezone: emailContacts.timezone }).from(emailContacts).where(inArray(emailContacts.id, [...new Set(marketing.map(({ contactId }) => contactId!))]))).map(({ id, timezone }) => [id, timezone ?? database.timezone]));
  const ends = new Map<string, Date | null>();
  const endIn = (timezone: string): Date | null => {
    if (!ends.has(timezone)) ends.set(timezone, quietUntil(now, timezone, night));
    return ends.get(timezone)!;
  };
  return new Map(marketing.flatMap(({ id, contactId, sendingKind, sendingId }) => {
    const until = sendingKind === 'issue' && !obeying.has(sendingId ?? '') ? null : endIn(zones.get(contactId!) ?? database.timezone);
    return until === null ? [] : [[id, until] as const];
  }));
}
