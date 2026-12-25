import { and, eq, sql, type SQL } from 'drizzle-orm';
import { welcomeContent, welcomeEdition, type Content, type Sender } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailDatabases, emailLists, emailWelcomed, type EmailDatabaseRow, type EmailListRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { afterCommit, atTheEnd, contextOf } from './contacts-transaction.js';
import { contactTemplateValues, freezeContent, readContactValues, type FreezeInput } from './content.js';
import { nudgeDelivery } from './delivery.js';
import { keepRead, senderAt } from './messages.js';
import { messageContent } from './outgoing.js';
import { leavesFrom, queueMessage } from './queue.js';
import { assertMaySendToMany, wouldJoinSql } from './sending-to-many.js';
import type { SubscriptionChange } from './subscriptions.js';
import { inletWords, listWords, ownVersion } from './subscriptions-confirmation.js';
import { addressHash } from './suppressions.js';

/**
 * The welcome message of a list (EM-465): off until somebody switches it on, in Inlet's words until the team publishes its own (`list-confirmation.ts` edits both messages of a
 * list), and sent once for each contact and list, when they become subscribed. Marketing of its list: whether it may be sent, its night and its way out are those of the queue.
 */

export const inletWelcome = (defaultLanguage: string): Content => inletWords(defaultLanguage, welcomeContent(), welcomeEdition);
export const welcomeFreezing = (list: Pick<EmailListRow, 'id' | 'senderId'>, content: Content): FreezeInput => ({ sendingKind: 'welcome', sendingId: list.id, kind: 'marketing', senderId: list.senderId, content });

/** EM-453: the published version, else Inlet's words with the brand and the sender of now. */
const welcomeVersion = async (ctx: AppContext, tx: Db, database: EmailDatabaseRow, list: EmailListRow): Promise<string> =>
  list.welcomeVersionId ?? ownVersion(ctx, tx, database, welcomeFreezing(list, inletWelcome(database.defaultLanguage)));

/** EM-245, as pre-flight asks of an issue and a campaign: marketing says where its sender lives. */
export const NO_POSTAL_ADDRESS = 'The sender of this message has no postal address, which the law of many countries requires in marketing messages. Add one.';
export function assertSigned({ postalAddress }: Pick<Sender, 'postalAddress'>): void {
  if (postalAddress === null) throw apiError('content_invalid', NO_POSTAL_ADDRESS, [{ path: 'sender', code: 'postal_address_missing', message: NO_POSTAL_ADDRESS }]);
}

const contentAt = async (tx: Db, contentVersionId: string, language: string) => (await messageContent(tx, { contentVersionId, inlineContent: null, variant: null, language }))!;

/** EM-150: from now on it is sent, so it has to be one that can be. Whoever is on the list already receives none. The caller holds the list, and writes the switch. */
export async function switchWelcome(ctx: AppContext, tx: Db, database: EmailDatabaseRow, principal: Principal, list: EmailListRow, on: boolean): Promise<void> {
  if (on === list.welcomeOn) return;
  if (on) {
    const [now] = await tx.select().from(emailDatabases).where(eq(emailDatabases.id, database.id));
    assertMaySendToMany(ctx, now!, principal, 'switch on a welcome message', `?tab=people&panel=lists&open=${list.id}`);
    const versionId = list.welcomeVersionId ?? (await freezeContent(ctx, tx, now!, welcomeFreezing(list, inletWelcome(now!.defaultLanguage))));
    const { sender } = await contentAt(tx, versionId, now!.defaultLanguage);
    assertSigned(sender);
    await leavesFrom(tx, database.id, { stream: 'marketing', senderAddress: sender.address });
  }
  await recordEmailActivity(tx, { databaseId: database.id, kind: 'welcome_switched', principal, subjectId: list.id, details: { name: list.name, on } });
}

// --- Sending it -------------------------------------------------------------------

/**
 * EM-465, EM-036: whoever becomes subscribed, by joining the list or another that brings it, by confirming, or because somebody put them there; one of many only when a person asked for it, with their number (EM-024). It is written as
 * the transaction ends: the call has then settled what the contact is, and whatever counts what a key causes does so after the confirmations are written.
 */
export async function welcomeListener(tx: Db, change: SubscriptionChange): Promise<void> {
  if (change.to === 'subscribed' && change.list.welcomeOn && (!change.many || change.welcome)) atTheEnd(tx, () => sendWelcome(tx, change));
}

/** Nobody is kept from joining by a message that cannot be made, such as one whose sender has lost its postal address: the list's page says what is wrong with it. */
async function sendWelcome(tx: Db, change: SubscriptionChange): Promise<void> {
  try {
    await queueWelcome(tx, change);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code === 'email_database_not_found') throw error;
    contextOf(tx).log.warn({ code: error.code, databaseId: change.database.id, listId: change.list.id }, 'a welcome message could not be made, and was not sent');
  }
}

async function queueWelcome(tx: Db, { contact, list: { id: listId }, proof, many }: SubscriptionChange): Promise<void> {
  const ctx = contextOf(tx);
  // As they are now: an import read them when it began.
  const [found] = await tx.select({ database: emailDatabases, list: emailLists }).from(emailLists).innerJoin(emailDatabases, eq(emailDatabases.id, emailLists.emailDatabaseId)).where(eq(emailLists.id, listId));
  if (!found?.list.welcomeOn) return;
  const { database, list } = found;
  // The contact is held, so nobody writes it meanwhile.
  if ((await tx.select().from(emailWelcomed).where(and(eq(emailWelcomed.contactId, contact.id), eq(emailWelcomed.listId, listId)))).length > 0) return;

  const wanted = contact.language ?? proof.language ?? database.defaultLanguage;
  const versionId = await welcomeVersion(ctx, tx, database, list);
  const { template, sender } = await contentAt(tx, versionId, wanted);
  assertSigned(sender);
  const values = keepRead(template, { ...contactTemplateValues((await readContactValues(tx, database.id, contact.id))!), list_name: listWords(database, list, wanted).name });
  const { refusal } = await queueMessage(ctx, tx, database, {
    causedBy: proof.actor, automatic: many ? 'many' : 'one', to: { address: contact.address, key: contact.addressNormalized }, contactId: contact.id, sendingKind: 'welcome', sendingId: listId, stream: 'marketing', listId,
    language: template.language, content: { versionId }, values, senderId: await senderAt(tx, database.id, sender.address), senderAddress: sender.address,
  });
  if (refusal) return;
  await markWelcomed(tx, contact.id, listId);
  afterCommit(tx, () => nudgeDelivery(ctx));
}

/** They need none any more: it was written, whatever becomes of it, or they were on the list before they changed address (EM-023). */
export const markWelcomed = async (tx: Db, contactId: string, listId: string): Promise<void> => void (await tx.insert(emailWelcomed).values({ contactId, listId }).onConflictDoNothing());

// --- How many (EM-151) --------------------------------------------------------------

type Joining = { hash: SQL; listId: SQL | string; /** Where they agreed is stated. Otherwise a list with double opt-in is left out of a write to many. */ agreed: SQL; /** That list, and none it brings. */ alone: SQL };

/** Whether a person put on a list by a write to many would receive a welcome message now, of it or of one it brings (EM-036). What `subscribe` and `queueWelcome` do, as a condition. */
export const wouldBeWelcomedSql = (databaseId: string, { hash, listId, agreed, alone }: Joining): SQL => sql`(
  not exists (select 1 from email_contacts pc where pc.email_database_id = ${databaseId} and pc.address_hash = ${hash} and pc.marketing_paused_until > now())
  and exists (select 1 from email_lists asked join email_lists w on w.id = asked.id or (not ${alone} and w.id = any(asked.also_subscribe_to))
    where asked.id = ${listId} and asked.email_database_id = ${databaseId} and w.email_database_id = ${databaseId} and w.welcome_on and (${agreed} or not (asked.double_opt_in or w.double_opt_in))
      and ${wouldJoinSql(databaseId, { hash, listId: sql`asked.id` })} and ${wouldJoinSql(databaseId, { hash, listId: sql`w.id` })}
      and not exists (select 1 from email_welcomed had join email_contacts hc on hc.id = had.contact_id where hc.email_database_id = ${databaseId} and hc.address_hash = ${hash} and had.list_id = w.id)))`;

export type JoinRequest = { key: string; listId: string; agreed: boolean; alone?: boolean };

/** Of these requests, the addresses that would receive one. A thousand at a time. */
export async function wouldBeWelcomed(db: Db, database: EmailDatabaseRow, requests: readonly JoinRequest[]): Promise<string[]> {
  if (requests.length === 0) return [];
  const rows = requests.map(({ key, listId, agreed, alone = false }) => ({ key, list: listId, hash: addressHash(database, { key }), agreed, alone }));
  const found = await db.execute<{ key: string }>(sql`
    select distinct r.key from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as r (key text, hash text, list text, agreed boolean, alone boolean)
    where ${wouldBeWelcomedSql(database.id, { hash: sql`r.hash`, listId: sql`r.list`, agreed: sql`r.agreed`, alone: sql`r.alone` })}`);
  return found.rows.map(({ key }) => key);
}
