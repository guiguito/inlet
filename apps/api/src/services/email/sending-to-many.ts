import { sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import type { SendingDraft } from '@inlet/shared/email';
import type { EmailDatabaseRow } from '../../db/schema.js';
import { apiError, errors } from '../../lib/errors.js';
import { emailDatabaseRoleOf, type Principal } from '../access.js';
import { pageOf } from '../email-slack-message.js';
import { effectiveEmailKeyLimits } from './databases.js';
import { askedLatelySql } from './subscriptions-confirmation.js';
import { addressHash } from './suppressions.js';

/**
 * Sending to many (EM-024, EM-150, EM-151): the one question whether this caller may, and the number they
 * confirm: confirmations asked for in a batch, a bulk action or an import, the publication of a confirmation
 * message, and every act that makes an issue or a campaign leave (`sending-acts.ts`).
 */

/** Refused to a key while key sending is off. `what` follows "A key cannot"; `where` is the page on which a person can do it. */
export function assertMaySendToMany(ctx: AppContext, database: Pick<EmailDatabaseRow, 'id' | 'keySending'>, principal: Principal, what: string, where: string): void {
  if (principal.kind !== 'credential' || database.keySending) return;
  const page = `${ctx.env.INLET_PUBLIC_URL.replace(/\/+$/, '')}/email-databases/${database.id}${where}`;
  throw apiError('key_sending_disabled', `A key cannot ${what} while key sending is off in this email database. A person can do it at ${page}, and a signed-in Admin can turn key sending on in Settings, Keys and agents.`, [{ path: 'url', code: 'key_sending_disabled', message: page }]);
}

/** Where a person does it: the page of that issue or campaign. */
export const sendingPage = ({ id, kind }: { id: string; kind: string }): string => `?${pageOf(kind, id)}`;

/** EM-602: what a person states before a service message goes to many. */
export const PROMOTES_NOTHING = 'This message concerns how these people use the product and promotes nothing.';

/**
 * EM-150, EM-602: whether this caller may make this issue or campaign leave. One on the service stream is a signed-in Admin's
 * alone, whatever key sending allows, once they have stated what it is.
 */
export async function assertMaySend(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, sending: { id: string; kind: string; version: SendingDraft | null; draft: SendingDraft }, what: string, promotesNothing?: boolean): Promise<void> {
  // Either may be what leaves: the version that was frozen, or the draft that takes its place.
  if (sending.draft.stream === 'service' || sending.version?.stream === 'service') {
    if (principal.kind === 'credential') throw apiError('insufficient_scope', 'Only a signed-in Admin sends a service campaign, whether key sending is on or off. An API key cannot.');
    if ((await emailDatabaseRoleOf(ctx.db, principal, database)) !== 'admin') throw errors.forbidden('Only an Admin can send a service campaign: it reaches people whatever they subscribed to.');
    if (promotesNothing !== true) throw apiError('validation_failed', `Confirm this with promotesNothing: true. "${PROMOTES_NOTHING}"`, [{ path: 'promotesNothing', code: 'required', message: PROMOTES_NOTHING }]);
  }
  assertMaySendToMany(ctx, database, principal, what, sendingPage(sending));
}

/** EM-151: the exact number of people it is meant for now, repeated by whoever asks. */
export function assertRecipientCount(confirmed: number | undefined, recipients: number): void {
  if (confirmed === recipients) return;
  const people = `${recipients.toLocaleString('en-US')} ${recipients === 1 ? 'person' : 'people'}`;
  throw apiError('recipient_count_mismatch', `This would send a message to ${people}${confirmed === undefined ? '' : `, not ${confirmed.toLocaleString('en-US')}`}. Nothing was sent or changed. Check, then send \`confirmRecipientCount: ${recipients}\`.`, [{ path: 'confirmRecipientCount', code: 'recipient_count_mismatch', message: String(recipients) }]);
}

/** EM-024: what a write to many contacts may send when somebody asks for it. */
export type AskedOfMany = { sendConfirmations?: boolean | undefined; sendWelcome?: boolean | undefined };

/** Both, for the confirmations and the welcome messages of a write to many contacts. A key's confirmations are bounded by the addresses it may reach in a day too (EM-079), which is said before a file is half read. */
export function assertAsked(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, what: AskedOfMany, confirmed: number | undefined, recipients: number, asked = what.sendConfirmations ? recipients : 0): void {
  assertMaySendToMany(ctx, database, principal, what.sendConfirmations ? 'ask many people at once to confirm' : 'send a welcome message to many people at once', '?tab=people');
  assertRecipientCount(confirmed, recipients);
  const { addressesPerDay } = effectiveEmailKeyLimits(database, ctx.env.limits);
  if (principal.kind === 'credential' && asked > addressesPerDay) {
    throw apiError('rate_limit_exceeded', `A key writes to at most ${addressesPerDay.toLocaleString('en-US')} different addresses a day (keyLimits.addressesPerDay), and this would write to ${asked.toLocaleString('en-US')}. Cut it in several days, or have a signed-in Admin raise the ceiling.`);
  }
}

/** Whether a person can be put on a list by somebody else, and is not on it: neither subscribed nor gone, and not suppressed. */
export const wouldJoinSql = (databaseId: string, person: { hash: SQL; listId: SQL | string }): SQL => sql`(
  not exists (select 1 from email_opt_outs o where o.email_database_id = ${databaseId} and o.address_hash = ${person.hash} and o.subject in (${person.listId}, 'hard_bounce', 'complaint', 'manual', 'unsubscribed_all'))
  and not exists (select 1 from email_subscriptions s join email_contacts sc on sc.id = s.contact_id where sc.email_database_id = ${databaseId} and sc.address_hash = ${person.hash} and s.list_id = ${person.listId} and s.state in ('subscribed', 'unsubscribed')))`;

/** Whether a person would be asked to confirm now: they can join, and were not asked lately. */
export const wouldBeAskedSql = (databaseId: string, person: { key: SQL; hash: SQL; listId: SQL | string }): SQL => sql`(${wouldJoinSql(databaseId, person)} and not ${askedLatelySql(databaseId, person)})`;

/** Of these requests, the addresses that would receive a confirmation. A thousand at a time. */
export async function wouldBeAsked(db: Db, database: EmailDatabaseRow, requests: readonly { key: string; listId: string }[]): Promise<string[]> {
  if (requests.length === 0) return [];
  const rows = requests.map(({ key, listId }) => ({ key, list: listId, hash: addressHash(database, { key }) }));
  const found = await db.execute<{ key: string }>(sql`
    select distinct r.key from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as r (key text, hash text, list text)
    where ${wouldBeAskedSql(database.id, { key: sql`r.key`, hash: sql`r.hash`, listId: sql`r.list` })}`);
  return found.rows.map(({ key }) => key);
}
