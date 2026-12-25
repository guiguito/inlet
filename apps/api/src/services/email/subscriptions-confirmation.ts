import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { confirmationContent, confirmationEdition, RENDERER_VERSION, resolveLanguage, type Content, type Edition } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailConfirmations, emailContacts, emailContentVersions, emailDatabases, emailLists, emailMessages, emailSubscriptions, type EmailContactRow, type EmailDatabaseRow, type EmailListRow, type EmailMessageRow } from '../../db/schema.js';
import { canonicalJson, sha256 } from '../../lib/crypto.js';
import { apiError } from '../../lib/errors.js';
import { Lru } from '../../lib/lru.js';
import { waitsForPerson } from './automatic.js';
import type { Proof } from './consent.js';
import { afterCommit, contactTransaction, contextOf, noteOf } from './contacts-transaction.js';
import { removeContact } from './contacts.js';
import { compileContext, contactTemplateValues, defaultSender, freezeContent, readContactValues, type FreezeInput } from './content.js';
import { lockEmailDatabase } from './databases.js';
import { nudgeDelivery } from './delivery.js';
import { assertSendRate, keepRead } from './messages.js';
import { messageContent } from './outgoing.js';
import { confirmSecret } from './public-tokens.js';
import { queueMessage } from './queue.js';
import { cancelation, cancelConfirmations, changeMessages } from './states.js';
import { subscriptionChanged } from './subscriptions.js';

/**
 * Asking a person to confirm (EM-032, EM-033, EM-035): the message, the limits on it, and what becomes of a
 * subscription nobody confirms. What the message says is `list-confirmation.ts`, and the page its link opens
 * is in `public-email/`.
 */

/** EM-035. */
const LINK_DAYS = 7;
const PENDING_DAYS = 30;
const PER_DAY = 3;
/** EM-032. */
const RECONFIRMATION_DAYS = 30;
const DAY = 86_400_000;

export type ConfirmationRequest = {
  database: EmailDatabaseRow;
  /** Its row is locked, and its address is the one to confirm. */
  contact: EmailContactRow;
  list: EmailListRow;
  /** What the record of the confirmation will say; `actor.credentialId` is the key that asked (EM-032, EM-079). */
  proof: Proof;
  /** The person had left the list, or everything: at most once in 30 days when somebody else asks (EM-032). */
  returning: boolean;
  /** One of a sending to many, whose number was confirmed (EM-024): the queue decides on its pace, and it waits for a person when a key asked and may not any more. */
  many?: boolean;
};

/**
 * EM-035: whether an address may not be asked again yet, one confirmation an hour and three a day in the email
 * database, whoever asks and whatever the list. One that still waits to leave counts whatever its age, so that
 * several never arrive together, and those of a contact who was deleted since count too. Not one that waits for a person (EM-153): it may
 * never leave, and must not silence whoever asks for themselves. Exact for a count of many (EM-151).
 */
export const askedLatelySql = (databaseId: string, person: { key: SQL | string; hash: SQL | string }): SQL => {
  const asked = sql`from email_messages m where m.address_normalized = ${person.key} and m.email_database_id = ${databaseId} and m.sending_kind = 'confirmation' and m.state not in ('skipped', 'canceled') and not (m.state = 'pending' and m.wait_reason is not distinct from 'automatic_held')`;
  const left = sql`greatest(m.created_at, m.first_attempt_at)`;
  const gone = sql`from email_confirmations_sent g where g.email_database_id = ${databaseId} and g.address_hash = ${person.hash}`;
  return sql`(exists (select 1 ${asked} and (m.state in ('pending', 'queued', 'sending') or ${left} > now() - interval '1 hour')) or exists (select 1 ${gone} and g.sent_at > now() - interval '1 hour')
    or (select count(*) ${asked} and ${left} > now() - interval '1 day') + (select count(*) ${gone} and g.sent_at > now() - interval '1 day') >= ${PER_DAY})`;
};

/**
 * The one place that asks a person to confirm, in the transaction that made the subscription `pending`. The
 * limits of EM-035 send nothing and say nothing; that of EM-032 throws `contact_unsubscribed`, and the ceilings
 * of a key `rate_limit_exceeded` (EM-079). A key that asks people to come back counts toward EM-153 as well, and beyond it the message waits for a person: one at a time, which gives way to the next that may leave. The caller has checked that no suppression stops the message (EM-051).
 */
export async function requestConfirmation(tx: Db, { database, contact, list, proof, returning, many = false }: ConfirmationRequest): Promise<void> {
  const ctx = contextOf(tx);
  const { actor } = proof;
  const subscription = and(eq(emailSubscriptions.contactId, contact.id), eq(emailSubscriptions.listId, list.id));
  const byAnother = actor.userId !== null || actor.credentialId !== null;
  if (returning && byAnother) {
    const [held] = await tx.select({ at: emailSubscriptions.reconfirmationAt }).from(emailSubscriptions).where(subscription);
    if (held?.at && Date.now() - held.at.getTime() < RECONFIRMATION_DAYS * DAY) {
      throw apiError('contact_unsubscribed', `The contact ${contact.id} left ${list.name} and was asked to come back on ${held.at.toISOString().slice(0, 10)}. They can be asked once in ${RECONFIRMATION_DAYS} days.`);
    }
  }
  const limited = await tx.execute<{ lately: boolean }>(sql`select ${askedLatelySql(database.id, { key: contact.addressNormalized, hash: contact.addressHash })} as lately`);
  if (limited.rows[0]!.lately) return;
  if (actor.credentialId && !many) assertSendRate(ctx, actor);
  const automatic = many ? 'many' : returning ? 'one' : undefined;
  const waiting = (await tx.select({ id: emailMessages.id, listId: emailMessages.listId }).from(emailMessages).where(and(eq(emailMessages.contactId, contact.id), sql`${emailMessages.sendingKind} = 'confirmation' and ${emailMessages.state} = 'pending' and ${emailMessages.waitReason} = 'automatic_held'`)));
  if (waiting.length > 0 && automatic && (await waitsForPerson(tx, database, actor.credentialId, contact.addressHash, many))) {
    // One question at a time for a person, or releasing them would send two at once (EM-035). About another list, nothing is written, as within the hour after a confirmation.
    if (waiting.some(({ listId }) => listId === list.id)) noteOf(tx).automaticMessagesHeld += 1;
    return;
  }

  const sender = (await defaultSender(tx, database.id, 'transactional'))!;
  const versionId = await confirmationVersion(ctx, tx, database, list, sender.fromAddress);
  const wanted = contact.language ?? proof.language ?? database.defaultLanguage;
  const { template } = (await messageContent(tx, { contentVersionId: versionId, inlineContent: null, variant: null, language: wanted }))!;
  const values = keepRead(template, { ...contactTemplateValues((await readContactValues(tx, database.id, contact.id))!), list_name: listWords(database, list, wanted).name });
  const id = newId('emailMessage');
  const { state, refusal } = await queueMessage(ctx, tx, database, {
    id, causedBy: actor, automatic, to: { address: contact.address, key: contact.addressNormalized }, contactId: contact.id, sendingKind: 'confirmation', sendingId: list.id, stream: 'transactional', listId: list.id,
    language: template.language, content: { versionId }, values, senderId: sender.id, senderAddress: sender.fromAddress,
  });
  if (refusal) return;
  await changeMessages(tx, waiting.map((message) => message.id), (message) => (message.state === 'pending' ? cancelation(message, 'asked_again') : null));
  await tx.insert(emailConfirmations).values({
    contactId: contact.id, listId: list.id, messageId: id, secretHash: sha256(confirmSecret(database, id)), expiresAt: new Date(Date.now() + LINK_DAYS * DAY),
    source: proof.source, placement: proof.placement ?? null, wordingVersion: proof.wordingVersion ?? null, wording: proof.wording ?? null, language: proof.language ?? null, pageAddress: proof.pageAddress ?? null, trackingWording: proof.trackingWording ?? null, issueId: proof.issueId ?? null,
  });
  // Of one that waits, once it is released.
  if (returning && byAnother && state !== 'pending') await tx.update(emailSubscriptions).set({ reconfirmationAt: new Date() }).where(subscription);
  afterCommit(tx, () => nudgeDelivery(ctx));
}

/** Held ones that a person lets go, whose contacts the caller holds: the question is asked now. So the 30 days of EM-032 begin for whoever had left, and those of EM-035 for whoever is `pending`. */
export async function confirmationsReleased(tx: Db, messages: readonly string[]): Promise<void> {
  if (messages.length === 0) return;
  await tx.execute(sql`
    update email_subscriptions s set since = case when s.state = 'pending' then now() else s.since end,
      reconfirmation_at = case when exists (select 1 from email_opt_outs o where o.email_database_id = c.email_database_id and o.address_hash = c.address_hash and o.subject in (s.list_id, 'unsubscribed_all')) then now() else s.reconfirmation_at end
    from email_messages m join email_contacts c on c.id = m.contact_id where m.id = any(${sql.param([...messages])}::text[]) and s.contact_id = m.contact_id and s.list_id = m.list_id`);
}

/**
 * EM-035: the seven days of a link begin when its message leaves, however long it waited. The secret stays the
 * message's own, so that a repeat of the request has the same bytes. Before the messages are locked.
 */
export async function renewConfirmations(tx: Db, database: EmailDatabaseRow, messages: readonly Pick<EmailMessageRow, 'id' | 'sendingKind'>[], now: Date): Promise<void> {
  const hashes = messages.flatMap(({ id, sendingKind }) => (sendingKind === 'confirmation' ? [sha256(confirmSecret(database, id))] : []));
  if (hashes.length > 0) await tx.update(emailConfirmations).set({ expiresAt: new Date(now.getTime() + LINK_DAYS * DAY) }).where(and(inArray(emailConfirmations.secretHash, hashes), isNull(emailConfirmations.usedAt)));
}

// --- What the message is made of ------------------------------------------------

/** The name and the description of a list in the nearest language the team wrote (EM-030). */
export function listWords(database: Pick<EmailDatabaseRow, 'defaultLanguage'>, list: Pick<EmailListRow, 'name' | 'description' | 'translations'>, wanted: string | null): { name: string; description: string; language: string } {
  const language = resolveLanguage(wanted, [database.defaultLanguage, ...Object.keys(list.translations)], database.defaultLanguage);
  return { ...(list.translations[language] ?? { name: list.name, description: list.description }), language };
}

/** Inlet's own words (EM-464), in English under a default language that Inlet does not speak. */
export const inletWords = (defaultLanguage: string, content: Content, edition: (language: string) => Edition): Content => ({ ...content, ...(Object.hasOwn(content, defaultLanguage) ? {} : { [defaultLanguage]: edition(defaultLanguage) }) });
export const inletConfirmation = (defaultLanguage: string): Content => inletWords(defaultLanguage, confirmationContent(), confirmationEdition);

/** What a confirmation of a list is frozen from. */
export const freezingOf = (list: Pick<EmailListRow, 'id' | 'senderId'>, content: Content): FreezeInput => ({ sendingKind: 'confirmation', sendingId: list.id, kind: 'confirmation', listSenderId: list.senderId, content });

/** The version of Inlet's words by what they are compiled with: eighteen languages are not compiled for each person. */
const own = new Lru<string, string>(1_000);

/** EM-453: the published version, else Inlet's words with the brand and the sender of now. */
async function confirmationVersion(ctx: AppContext, tx: Db, database: EmailDatabaseRow, list: EmailListRow, address: string): Promise<string> {
  return list.confirmationVersionId !== null ? leavingFrom(tx, list.confirmationVersionId, address) : ownVersion(ctx, tx, database, freezingOf(list, inletConfirmation(database.defaultLanguage)));
}

/** The content version of Inlet's own words, for a message of a list. */
export async function ownVersion(ctx: AppContext, tx: Db, database: EmailDatabaseRow, input: FreezeInput): Promise<string> {
  const { sender, brand } = await compileContext(ctx, tx, database, {}, input);
  const key = canonicalJson([database.id, input.sendingKind, input.sendingId, database.defaultLanguage, RENDERER_VERSION, sender, brand, sha256(canonicalJson(input.content))]);
  const known = own.get(key);
  if (known) return known;
  const id = await freezeContent(ctx, tx, database, input);
  afterCommit(tx, () => own.set(key, id));
  return id;
}

/**
 * EM-033: what was published says who writes, and the stream from which address, which may have changed since with
 * its connection. Then the same content leaves from the address that is verified now.
 */
async function leavingFrom(tx: Db, versionId: string, address: string): Promise<string> {
  const [version] = await tx.select().from(emailContentVersions).where(eq(emailContentVersions.id, versionId));
  if (version!.sender.address === address) return versionId;
  const hash = sha256(canonicalJson([version!.hash, address]));
  await tx.insert(emailContentVersions).values({ ...version!, id: newId('emailContentVersion'), hash, sender: { ...version!.sender, address }, createdAt: new Date() }).onConflictDoNothing();
  const [same] = await tx.select({ id: emailContentVersions.id }).from(emailContentVersions).where(and(eq(emailContentVersions.emailDatabaseId, version!.emailDatabaseId), eq(emailContentVersions.hash, hash)));
  return same!.id;
}

// --- Nobody confirmed -------------------------------------------------------------

/**
 * EM-035: a subscription left `pending` for 30 days goes, and with it a contact that a subscribe form created
 * and that has nothing else. Nothing else goes, since a team that wrote a contact expects to find it. Not one whose question
 * still waits for a person (EM-153): nobody has asked them yet.
 */
const notAsked = (contactId: SQL, listId: SQL): SQL => sql`exists (select 1 from email_messages m where m.contact_id = ${contactId} and m.list_id = ${listId} and m.sending_kind = 'confirmation' and m.state = 'pending' and m.wait_reason = 'automatic_held')`;
export async function forgetUnconfirmed(ctx: AppContext, stopping: () => boolean = () => false): Promise<number> {
  let forgotten = 0;
  for (;;) {
    const due = await ctx.db.execute<{ contact: string; list: string; database: string }>(sql`
      select s.contact_id as contact, l.id as list, l.email_database_id as database from email_lists l
      cross join lateral (select p.contact_id from email_subscriptions p where p.list_id = l.id and p.state = 'pending' and p.since < now() - make_interval(days => ${PENDING_DAYS}) and not ${notAsked(sql`p.contact_id`, sql`p.list_id`)} order by p.since limit 500) s limit 500`);
    if (due.rows.length === 0) return forgotten;
    for (const { contact, list, database } of due.rows) {
      if (stopping()) return forgotten;
      await contactTransaction(ctx, (tx) => forgetPending(tx, database, contact, list)).catch((error: unknown) => {
        // Its email database was deleted meanwhile.
        if ((error as { code?: unknown }).code !== 'email_database_not_found') throw error;
      });
      forgotten += 1;
    }
  }
}

async function forgetPending(tx: Db, databaseId: string, contactId: string, listId: string): Promise<void> {
  await lockEmailDatabase(tx, databaseId);
  const [contact] = await tx.select().from(emailContacts).where(eq(emailContacts.id, contactId)).for('update');
  const [found] = await tx
    .select({ database: emailDatabases, list: emailLists, subscription: emailSubscriptions })
    .from(emailSubscriptions)
    .innerJoin(emailLists, eq(emailLists.id, emailSubscriptions.listId))
    .innerJoin(emailDatabases, eq(emailDatabases.id, emailLists.emailDatabaseId))
    .where(and(eq(emailSubscriptions.contactId, contactId), eq(emailSubscriptions.listId, listId), eq(emailSubscriptions.state, 'pending'), sql`${emailSubscriptions.since} < now() - make_interval(days => ${PENDING_DAYS}) and not ${notAsked(sql`${emailSubscriptions.contactId}`, sql`${emailSubscriptions.listId}`)}`));
  if (!contact || !found) return;
  const { database, list, subscription } = found;
  await tx.delete(emailConfirmations).where(and(eq(emailConfirmations.contactId, contactId), eq(emailConfirmations.listId, listId)));
  await cancelConfirmations(tx, contactId, listId, 'not_confirmed');
  await subscriptionChanged(tx, { database, contact, list, to: null, proof: { source: subscription.source, actor: { userId: null, credentialId: null }, placement: `Not confirmed within ${PENDING_DAYS} days` } });
  if (contact.source !== 'public_page' || contact.userId !== null || Object.keys(contact.attributes).length > 0) return;
  const more = await tx.execute<{ more: boolean }>(sql`
    select exists (select 1 from email_contact_tags where contact_id = ${contactId}) or exists (select 1 from email_subscriptions where contact_id = ${contactId})
      or exists (select 1 from email_messages where contact_id = ${contactId} and sending_kind <> 'confirmation') as more`);
  if (!more.rows[0]!.more) await removeContact(tx, contact);
}
