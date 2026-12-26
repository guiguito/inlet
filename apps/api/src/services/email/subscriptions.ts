import { and, eq, inArray } from 'drizzle-orm';
import type { NormalizedAddress } from '@inlet/shared/email';
import type { Db } from '../../db/index.js';
import {
  emailLists,
  emailOptOuts,
  emailSubscriptions,
  type EmailContactRow,
  type EmailDatabaseRow,
  type EmailListRow,
  type EmailSubscriptionRow,
} from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { recordConsent, type Proof } from './consent.js';
import { announce, countDay, lockAddress } from './contacts-transaction.js';
import { welcomeListener } from './list-welcome.js';
import { conversionListener } from './page-figures.js';
import { cancelConfirmations } from './states.js';
import { requestConfirmation } from './subscriptions-confirmation.js';
import { addressHash, endSuppression, lockHolders, optOutsOf, putInForce, SUPPRESSION_REASONS, writeSuppression } from './suppressions.js';
import { subscriptionEvent } from './webhook-events.js';

/**
 * Who is on which list (EM-030 to EM-036, EM-043, EM-057). `subscriptionChanged` is the only place
 * that writes a subscription. Around it stand the acts: `subscribe` for a user, a key, an import, a
 * bulk action or a subscribe form, which never undoes an unsubscribe; `personJoins`, `personLeaves`
 * and `leaveEverything` for the person's own; `takeOff` for the team's corrections.
 *
 * Every function here works in the caller's transaction, which holds the contact's row
 * (`contacts-transaction.ts`).
 */

export type SubscriptionState = EmailSubscriptionRow['state'];
type People = { database: EmailDatabaseRow; contact: EmailContactRow; list: EmailListRow };

export type SubscriptionChange = People & {
  /** Null: the contact was not on the list. */
  from: SubscriptionState | null;
  /** Null: the team took it off (EM-031). */
  to: SubscriptionState | null;
  /** `actor.credentialId` is the key whose call caused it, and what follows from it (EM-153). */
  proof: Proof;
  /** EM-036: the list whose "Also subscribe to" added this one. */
  viaListId: string | null;
  /** EM-024: one of a batch, an import or a bulk action, which start no welcome message and no flow. */
  many: boolean;
  /** One of these all the same: a person asked for the welcome messages of many, and stated their number. */
  welcome: boolean;
};

/**
 * What else happens when a subscription changes, in its transaction: outbound webhooks (EM-131),
 * the welcome message (EM-465), and the figures of the page that brought them (EM-480). Flows (Release 12) add their function here.
 */
export const subscriptionListeners: ((tx: Db, change: SubscriptionChange) => Promise<void>)[] = [
  async (tx, change) => {
    const event = subscriptionEvent(change);
    if (event) announce(tx, change.database.id, event);
  },
  (tx, change) => welcomeListener(tx, change),
  (tx, change) => conversionListener(tx, change),
];

const stateOf = async (tx: Db, contactId: string, listId: string): Promise<SubscriptionState | null> => {
  const [row] = await tx.select({ state: emailSubscriptions.state }).from(emailSubscriptions).where(and(eq(emailSubscriptions.contactId, contactId), eq(emailSubscriptions.listId, listId)));
  return row?.state ?? null;
};

/**
 * The single place where a subscription starts, ends or is taken off: the row, its consent record
 * (EM-034), the opt-out of who left (EM-057), the day's figures (EM-104), the listeners. It decides
 * nothing: whether the change is allowed was settled by the act that calls it. Answers whether
 * anything changed.
 */
export async function subscriptionChanged(tx: Db, change: Omit<SubscriptionChange, 'from' | 'viaListId' | 'many' | 'welcome'> & { viaListId?: string | null; many?: boolean; welcome?: boolean; since?: Date }): Promise<boolean> {
  const { database, contact, list, to, proof, viaListId = null, many = false, welcome = false, since = new Date() } = change;
  if (to === 'unsubscribed') {
    await tx.insert(emailOptOuts).values({ emailDatabaseId: database.id, addressHash: contact.addressHash, subject: list.id, source: proof.source }).onConflictDoNothing();
    // A question that has not left yet would ask them to come back, though nothing changes below for whoever had left already.
    await cancelConfirmations(tx, contact.id, list.id, 'not_subscribed');
  }
  const from = await stateOf(tx, contact.id, list.id);
  if (from === to) return false;
  if (to === null) {
    await tx.delete(emailSubscriptions).where(and(eq(emailSubscriptions.contactId, contact.id), eq(emailSubscriptions.listId, list.id)));
  } else {
    const row = { state: to, since, source: proof.source };
    await tx
      .insert(emailSubscriptions)
      .values({ contactId: contact.id, listId: list.id, ...row })
      .onConflictDoUpdate({ target: [emailSubscriptions.contactId, emailSubscriptions.listId], set: row });
  }
  await recordConsent(tx, { contactId: contact.id, listId: list.id, viaListId, state: to ?? 'removed' }, proof);
  // Only a subscription gained or lost counts: not a confirmation asked, nor one never given.
  if (to === 'subscribed' || from === 'subscribed') {
    countDay(tx, list.id, to === 'subscribed' ? 'subscribed' : to === 'unsubscribed' ? 'unsubscribed' : 'removed');
  }
  for (const listener of subscriptionListeners) await listener(tx, { database, contact, list, from, to, proof, viaListId, many, welcome });
  return true;
}

// --- Asked by somebody else -------------------------------------------------

const leftMessage = (contact: EmailContactRow, list: EmailListRow) =>
  `The contact ${contact.id} left ${list.name}, and only they can come back: from their preference centre, or by confirming. For one contact at a time, \`askAgain\` sends them a new confirmation message.`;

/**
 * EM-031 to EM-033, EM-018, EM-024: a user, a key, an import, a bulk action or a subscribe form asks
 * for a subscription. Answers the state it left; refuses with `contact_unsubscribed`,
 * `recipient_suppressed` or, for many at once, a consent that was not stated. Nothing is written
 * before a refusal.
 *
 * `consent` says where the person already agreed, and so replaces the confirmation. `askAgain`
 * asks a person who left to confirm; a subscribe form always passes it (EM-032).
 *
 * For an import of what an export wrote: `alone` joins this list and none it brings, since the file says
 * itself which others the contact is on, and `since` is when they subscribed. `confirm`: a sending to many
 * whose number was confirmed asks each person, whatever the setting of the list (EM-024). `welcome`: one
 * that sends those it subscribes the welcome message.
 */
export async function subscribe(tx: Db, input: People & { proof: Proof; consent?: string | undefined; askAgain?: boolean | undefined; many?: boolean; alone?: boolean; since?: Date; confirm?: boolean; welcome?: boolean }): Promise<SubscriptionState> {
  const { contact, list, proof, consent, askAgain = false, many = false, alone = false, since, confirm = false, welcome = false, database } = input;
  const state = await stateOf(tx, contact.id, list.id);
  if (state === 'subscribed') return state;
  const optOuts = await optOutsOf(tx, database.id, contact.addressHash);
  if (optOuts.reason !== null && optOuts.reason !== 'unsubscribed_all') {
    throw apiError('recipient_suppressed', `The contact ${contact.id} is suppressed (${optOuts.reason}) and receives nothing. Lift the suppression first.`, [{ path: 'reason', code: optOuts.reason, message: optOuts.reason }]);
  }
  if (state === 'unsubscribed' || optOuts.lists.has(list.id) || optOuts.reason === 'unsubscribed_all') {
    if (!askAgain || many) throw apiError('contact_unsubscribed', leftMessage(contact, list));
    // On a list they never were on, `pending` is the trace of the question; on the one they left, they remain gone.
    if (state === null) await subscriptionChanged(tx, { database, contact, list, to: 'pending', proof });
    await requestConfirmation(tx, { database, contact, list, proof, returning: true });
    return state ?? 'pending';
  }
  if ((list.doubleOptIn || confirm) && consent === undefined) {
    if (many && !confirm) {
      const message = `${list.name} asks for a confirmation, which a write to many contacts does not send. State in \`consent\` where these people agreed, or pass \`sendConfirmations\` to ask each of them.`;
      throw apiError('validation_failed', message, [{ path: 'consent', code: 'required', message }]);
    }
    await subscriptionChanged(tx, { database, contact, list, to: 'pending', proof });
    await requestConfirmation(tx, { database, contact, list, proof, returning: false, many });
    return 'pending';
  }
  if (alone) await subscriptionChanged(tx, { database, contact, list, to: 'subscribed', proof, many, welcome, ...(since ? { since } : {}) });
  else await becomesSubscribed(tx, { database, contact, list, proof, confirmed: consent !== undefined, many, welcome });
  return 'subscribed';
}

/**
 * The subscription, then the lists it brings (EM-036): not those the person left, and no further
 * ones. `confirmed`: the address is known to be the person's, which covers the lists named. Without
 * it, one that asks for a confirmation asks for its own, or is left out when many are written.
 */
async function becomesSubscribed(tx: Db, input: People & { proof: Proof; confirmed: boolean; many: boolean; welcome?: boolean }): Promise<void> {
  const { database, contact, list, proof, confirmed, many, welcome = false } = input;
  if (!(await subscriptionChanged(tx, { database, contact, list, to: 'subscribed', proof, many, welcome }))) return;
  for (const { list: other, state } of await listsBroughtBy(tx, database, contact, list)) {
    if (state === 'subscribed') continue;
    if (confirmed || !other.doubleOptIn) {
      await subscriptionChanged(tx, { database, contact, list: other, to: 'subscribed', proof, viaListId: list.id, many, welcome });
    } else if (!many) {
      await subscriptionChanged(tx, { database, contact, list: other, to: 'pending', proof, viaListId: list.id });
      await requestConfirmation(tx, { database, contact, list: other, proof, returning: false });
    }
  }
}

/** EM-036: the lists this one adds its new subscribers to, without those the person left, and what the contact is on each. */
export async function listsBroughtBy(tx: Db, database: EmailDatabaseRow, contact: EmailContactRow, list: EmailListRow): Promise<{ list: EmailListRow; state: SubscriptionState | null }[]> {
  if (list.alsoSubscribeTo.length === 0) return [];
  const { lists: left } = await optOutsOf(tx, database.id, contact.addressHash);
  const also = await tx
    .select({ list: emailLists, state: emailSubscriptions.state })
    .from(emailLists)
    .leftJoin(emailSubscriptions, and(eq(emailSubscriptions.listId, emailLists.id), eq(emailSubscriptions.contactId, contact.id)))
    .where(and(eq(emailLists.emailDatabaseId, database.id), inArray(emailLists.id, list.alsoSubscribeTo)))
    .orderBy(emailLists.id);
  return also.filter(({ list: { id }, state }) => !left.has(id) && state !== 'unsubscribed');
}

/** EM-031: the team's correction. The contact can be put back; one who left has left, and stays so. */
export async function takeOff(tx: Db, input: People & { proof: Proof; many?: boolean }): Promise<SubscriptionState | null> {
  const state = await stateOf(tx, input.contact.id, input.list.id);
  if (state === null || state === 'unsubscribed') return state;
  await subscriptionChanged(tx, { ...input, to: null });
  return null;
}

// --- The person's own acts --------------------------------------------------

/**
 * EM-032, EM-043, EM-057: the person confirms, joins from their preference centre or undoes their
 * unsubscribe. The one way back: it forgets the opt-out of this list and, when they had left
 * everything, lifts that and joins this list alone. The page has proved the address is theirs.
 *
 * `alone`: this list and none it brings (EM-036), for a page that did not name them: an undo, or a
 * preference centre, where saving one choice changes nothing else (EM-040).
 */
export async function personJoins(tx: Db, input: People & { proof: Proof; alone?: boolean }): Promise<void> {
  const { database, contact, list, proof, alone = false } = input;
  await tx.delete(emailOptOuts).where(and(eq(emailOptOuts.emailDatabaseId, database.id), eq(emailOptOuts.addressHash, contact.addressHash), eq(emailOptOuts.subject, list.id)));
  const returning = await endSuppression(tx, database.id, { key: contact.addressNormalized, hash: contact.addressHash }, 'unsubscribed_all', proof.actor);
  if (returning || alone) await subscriptionChanged(tx, { database, contact, list, to: 'subscribed', proof });
  else await becomesSubscribed(tx, { database, contact, list, proof, confirmed: true, many: false });
}

/** The person leaves one list: on a page, in their mail client, by a complaint, or by a request the team records (EM-031). */
export async function personLeaves(tx: Db, input: People & { proof: Proof; many?: boolean; since?: Date }): Promise<boolean> {
  return subscriptionChanged(tx, { ...input, to: 'unsubscribed' });
}

/** EM-043. Answers the lists it ended, which an undo gives back one by one with `personJoins`, and whether they had not left everything yet. */
export async function leaveEverything(tx: Db, database: EmailDatabaseRow, contact: EmailContactRow, proof: Proof, note?: string): Promise<{ ended: string[]; left: boolean }> {
  const ended = await endSubscriptions(tx, database, contact, proof);
  const suppressed = await writeSuppression(tx, database, leftEverything({ address: contact.address, key: contact.addressNormalized }, proof, note), contact.addressHash, true);
  return { ended, left: suppressed || ended.length > 0 };
}

const leftEverything = (address: NormalizedAddress, proof: Proof, note?: string) => ({
  address,
  reason: 'unsubscribed_all' as const,
  source: proof.source,
  actor: proof.actor,
  note: note ?? null,
  ...(proof.messageId ? { messageId: proof.messageId } : {}),
});

/**
 * EM-018, EM-031, EM-055, EM-056: the team, or a file it imports, records that whoever has this
 * address left everything. As a link does, it acts on the contact of the address, or on those whose
 * address it was, and is remembered when there is none.
 */
export async function recordLeftEverything(tx: Db, database: EmailDatabaseRow, address: NormalizedAddress, proof: Proof, note?: string): Promise<void> {
  const hash = addressHash(database, address);
  await lockAddress(tx, hash);
  const holders = await lockHolders(tx, database.id, hash);
  for (const contact of holders) await leaveEverything(tx, database, contact, proof, note);
  if (!holders.some((contact) => contact.addressHash === hash)) await writeSuppression(tx, database, leftEverything(address, proof, note), hash, false);
}

async function endSubscriptions(tx: Db, database: EmailDatabaseRow, contact: EmailContactRow, proof: Proof): Promise<string[]> {
  const held = await tx
    .select({ list: emailLists, state: emailSubscriptions.state })
    .from(emailSubscriptions)
    .innerJoin(emailLists, eq(emailLists.id, emailSubscriptions.listId))
    .where(eq(emailSubscriptions.contactId, contact.id))
    .orderBy(emailLists.id);
  for (const { list } of held) await subscriptionChanged(tx, { database, contact, list, to: 'unsubscribed', proof });
  return held.filter(({ state }) => state === 'subscribed').map(({ list }) => list.id);
}

/**
 * EM-042, EM-023, EM-057: an unsubscribe through a link, which carries the contact's ID and the hash
 * of the address it was sent to. It acts on that contact whatever its address has become, on whoever
 * holds the address now, and is remembered when there is neither. `listId` null leaves everything.
 * A list since deleted is left already. Answers the contacts it found, and whether somebody left who had not:
 * the same link used again changes nothing, and counts once (EM-045).
 */
export async function leaveByLink(tx: Db, database: EmailDatabaseRow, link: { contactId: string; addressHash: string; listId: string | null }, proof: Proof): Promise<{ contacts: EmailContactRow[]; left: boolean }> {
  await lockAddress(tx, link.addressHash);
  const contacts = await lockHolders(tx, database.id, link.addressHash, link.contactId);
  const [list] = link.listId === null ? [] : await tx.select().from(emailLists).where(and(eq(emailLists.id, link.listId), eq(emailLists.emailDatabaseId, database.id)));
  if (link.listId !== null && !list) return { contacts, left: false };
  const remembered = await tx.insert(emailOptOuts).values({ emailDatabaseId: database.id, addressHash: link.addressHash, subject: list?.id ?? 'unsubscribed_all', source: proof.source }).onConflictDoNothing().returning({ subject: emailOptOuts.subject });
  let left = remembered.length > 0;
  for (const contact of contacts) {
    if (list) left = (await personLeaves(tx, { database, contact, list, proof })) || left;
    else left = (await leaveEverything(tx, database, contact, proof)).left || left;
  }
  return { contacts, left };
}

// --- What an address takes back ---------------------------------------------

/**
 * EM-057: a contact created at an address, or moved to it, takes back what that address had left:
 * its lists read `unsubscribed`, and its suppressions can be read again, even after an erasure.
 */
export async function takeBackOptOuts(tx: Db, database: EmailDatabaseRow, contact: EmailContactRow): Promise<void> {
  const kept = await tx.select().from(emailOptOuts).where(and(eq(emailOptOuts.emailDatabaseId, database.id), eq(emailOptOuts.addressHash, contact.addressHash)));
  if (kept.length === 0) return;
  const bySubject = new Map(kept.map((row) => [row.subject, row]));
  const left = ({ source }: (typeof kept)[number]): Proof => ({ source, actor: { userId: null, credentialId: null }, placement: 'Left before, at this address' });
  const lists = await tx.select().from(emailLists).where(and(eq(emailLists.emailDatabaseId, database.id), inArray(emailLists.id, [...bySubject.keys()]))).orderBy(emailLists.id);
  for (const list of lists) {
    const optOut = bySubject.get(list.id)!;
    await subscriptionChanged(tx, { database, contact, list, to: 'unsubscribed', proof: left(optOut), since: optOut.createdAt });
  }
  const everything = bySubject.get('unsubscribed_all');
  if (everything) await endSubscriptions(tx, database, contact, left(everything));
  const reasons = SUPPRESSION_REASONS.flatMap((reason) => bySubject.get(reason) ?? []);
  await putInForce(
    tx,
    reasons.map(({ subject, source, createdAt }) => ({
      emailDatabaseId: database.id,
      address: contact.address,
      addressNormalized: contact.addressNormalized,
      addressHash: contact.addressHash,
      reason: subject as (typeof SUPPRESSION_REASONS)[number],
      source,
      createdAt,
    })),
  );
}
