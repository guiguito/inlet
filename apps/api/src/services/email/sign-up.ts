import { and, eq, sql } from 'drizzle-orm';
import { alreadySubscribedEdition, WORDS_LANGUAGES, type NormalizedAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailContacts, emailLists, emailSubscriptions, type EmailContactRow, type EmailDatabaseRow, type EmailNewsletterRow } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { chooseTracking, type Proof } from './consent.js';
import { afterCommit, contactTransaction, lockAddress } from './contacts-transaction.js';
import { writeContact } from './contacts.js';
import { lockEmailDatabase } from './databases.js';
import { nudgeDelivery } from './delivery.js';
import { senderAt } from './messages.js';
import { messageContent } from './outgoing.js';
import { queueMessage } from './queue.js';
import { inletWords, listWords, ownVersion } from './subscriptions-confirmation.js';
import { addressHash, optOutsOf } from './suppressions.js';

/**
 * What a subscribe form asks for (EM-462): whoever has the address, in one transaction, and never told to whoever filled the form.
 *
 * A form proves nothing of who filled it. So it writes a name and a language on a contact that it creates and on no other, never turns a refusal of tracking
 * into an agreement, and what it does to somebody who is subscribed is to tell them.
 */

export type SignUp = {
  address: NormalizedAddress;
  firstName: string | null;
  /** The one chosen, for somebody who is no contact yet. */
  language: string | null;
  /** EM-463: the words beside the box, when it was ticked. */
  trackingWording: string | null;
  proof: Proof;
};

/** A list or an email database deleted meanwhile, whoever asks. */
const GONE: readonly string[] = ['not_found', 'email_database_not_found'];

export async function signUp(ctx: AppContext, database: EmailDatabaseRow, newsletter: EmailNewsletterRow, asked: SignUp): Promise<void> {
  try {
    await contactTransaction(ctx, (tx) => write(tx, ctx, database, newsletter, asked));
  } catch (error) {
    if (!(error instanceof ApiError) || GONE.includes(error.code)) throw error;
    // An answer that said so would say something of the address. A suppressed one receives nothing, and that is no fault; anything else is for the operator to read.
    if (error.code !== 'recipient_suppressed') ctx.log.error({ code: error.code, databaseId: database.id, newsletterId: newsletter.id }, 'somebody could not be subscribed by the page of a newsletter');
  }
}

async function write(tx: Db, ctx: AppContext, database: EmailDatabaseRow, newsletter: EmailNewsletterRow, { address, firstName, language, trackingWording, proof }: SignUp): Promise<void> {
  const { listId } = newsletter;
  await lockEmailDatabase(tx, database.id);
  await lockAddress(tx, addressHash(database, address));
  const find = async () => (await tx.select().from(emailContacts).where(and(eq(emailContacts.emailDatabaseId, database.id), eq(emailContacts.addressNormalized, address.key))).for('update'))[0];
  const known = await find();
  if (known) {
    const [on] = await tx.select({ state: emailSubscriptions.state }).from(emailSubscriptions).where(and(eq(emailSubscriptions.contactId, known.id), eq(emailSubscriptions.listId, listId)));
    if (on?.state === 'subscribed') return tellSubscribed(ctx, tx, database, newsletter, known, proof);
  }
  const { subscriptions } = await writeContact(tx, ctx, database, { address: address.address, ...(known ? {} : { firstName, language }), subscriptions: [{ list: listId, state: 'subscribed', askAgain: true }] }, { proof: { ...proof, trackingWording }, many: false });
  // Where a confirmation is asked, it is agreed to with it.
  if (trackingWording === null || subscriptions[0]?.state !== 'subscribed') return;
  const contact = (await find())!;
  if (contact.trackingChoice !== 'refused') await chooseTracking(tx, contact, 'granted', { ...proof, wording: trackingWording });
}

/** EM-462: a service message, once a day for an address and a list, with a link to the preferences. */
async function tellSubscribed(ctx: AppContext, tx: Db, database: EmailDatabaseRow, { listId, brandId }: EmailNewsletterRow, contact: EmailContactRow, proof: Proof): Promise<void> {
  if ((await optOutsOf(tx, database.id, contact.addressHash)).reason !== null) return;
  // The contact is held, so of two at once the second finds the first.
  const told = await tx.execute(sql`
    select 1 from email_messages where email_database_id = ${database.id} and address_normalized = ${contact.addressNormalized} and sending_kind = 'already_subscribed' and list_id = ${listId}
      and state not in ('skipped', 'canceled') and created_at > now() - interval '1 day' limit 1`);
  if (told.rows.length > 0) return;
  const [list] = await tx.select().from(emailLists).where(eq(emailLists.id, listId));
  const edition = (language: string) => alreadySubscribedEdition(language, listWords(database, list!, language).name);
  const versionId = await ownVersion(ctx, tx, database, {
    sendingKind: 'already_subscribed', sendingId: listId, kind: 'service', senderId: list!.senderId, brandId,
    content: inletWords(database.defaultLanguage, Object.fromEntries(WORDS_LANGUAGES.map((language) => [language, edition(language)])), edition),
  });
  const { template, sender } = (await messageContent(tx, { contentVersionId: versionId, inlineContent: null, variant: null, language: contact.language ?? proof.language ?? database.defaultLanguage }))!;
  await queueMessage(ctx, tx, database, {
    causedBy: null, to: { address: contact.address, key: contact.addressNormalized }, contactId: contact.id, sendingKind: 'already_subscribed', sendingId: listId, stream: 'service', listId,
    language: template.language, content: { versionId }, values: {}, senderId: await senderAt(tx, database.id, sender.address), senderAddress: sender.address,
  });
  afterCommit(tx, () => nudgeDelivery(ctx));
}
