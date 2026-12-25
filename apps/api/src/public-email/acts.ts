import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { contactNameSchema, WORDS_LANGUAGES } from '@inlet/shared/email';
import type { AppContext } from '../context.js';
import type { Db } from '../db/index.js';
import {
  emailConfirmations, emailConsentRecords, emailContacts, emailCounters, emailDatabases, emailLists, emailMessageEvents, emailOptOuts, emailSubscriptions,
  type EmailContactRow, type EmailDatabaseRow, type EmailListRow,
} from '../db/schema.js';
import { sha256 } from '../lib/crypto.js';
import { chooseTracking, type Proof } from '../services/email/consent.js';
import { contactTransaction, contextOf, lockAddress } from '../services/email/contacts-transaction.js';
import { UNSUBSCRIBED_FOR, type Figure, type Tally, type UnsubscribeReason } from '../services/email/counters.js';
import { lockEmailDatabase } from '../services/email/databases.js';
import { forgetInEventStore } from '../services/email/event-store.js';
import { databaseOfLinkToken, readLinkToken, type LinkPurpose, type LinkSubject } from '../services/email/public-tokens.js';
import { lockMessages, recordMessageEvents, writeMessages } from '../services/email/states.js';
import { requestConfirmation } from '../services/email/subscriptions-confirmation.js';
import { leaveByLink, leaveEverything, listsBroughtBy, personJoins, personLeaves } from '../services/email/subscriptions.js';
import { endSuppression, heldAddress, lockHolders, optOutsOf } from '../services/email/suppressions.js';

/**
 * What a person does on a public page (EM-035, EM-040 to EM-045). The link is the authority: whoever holds it acts
 * for the person it was sent to, and nothing else about a request counts, a session of Inlet included.
 *
 * A link sent to an address that is no longer the contact's may leave, and nothing more: whoever reads that
 * mailbox now may be somebody else.
 */

export const NOBODY = { userId: null, credentialId: null } as const;

// --- Links ----------------------------------------------------------------------

export type OpenLink = {
  database: EmailDatabaseRow;
  link: LinkSubject;
  /** Whoever has the address the link was sent to. */
  contact: EmailContactRow | null;
  /** Nobody has it, and a contact had: the link leaves for them, and does nothing else. */
  former: boolean;
};

async function databaseRow(db: Db, id: string): Promise<EmailDatabaseRow | null> {
  const [row] = await db.select().from(emailDatabases).where(eq(emailDatabases.id, id));
  return row ?? null;
}

/** The database a token names, whose secret it is then checked with. Not believed yet, and PostgreSQL refuses a null character. */
export async function databaseOf(ctx: AppContext, token: string): Promise<EmailDatabaseRow | null> {
  const id = databaseOfLinkToken(token);
  return id && /^eml_\w{1,40}$/.test(id) ? databaseRow(ctx.db, id) : null;
}

/** What a link of a message leads to, or null when Inlet did not write it for this purpose. */
export async function openLink(ctx: AppContext, purpose: Exclude<LinkPurpose, 'web'>, token: string): Promise<OpenLink | null> {
  const database = await databaseOf(ctx, token);
  const link = database && readLinkToken(database, purpose, token);
  if (!database || !link) return null;
  const holders = await ctx.db.select().from(emailContacts).where(heldAddress(database.id, link.addressHash));
  const contact = holders.find(({ addressHash }) => addressHash === link.addressHash) ?? null;
  return { database, link, contact, former: contact === null && holders.length > 0 };
}

/** The transaction of an act: the database first, then the address, then whoever has it, or had it. */
const acting = <T>(ctx: AppContext, { database, link }: Pick<OpenLink, 'database' | 'link'>, act: (tx: Db, contact: EmailContactRow | null, former: boolean) => Promise<T>): Promise<T> =>
  contactTransaction(ctx, async (tx) => {
    await lockEmailDatabase(tx, database.id);
    await lockAddress(tx, link.addressHash);
    const holders = await lockHolders(tx, database.id, link.addressHash);
    const contact = holders.find(({ addressHash }) => addressHash === link.addressHash) ?? null;
    return act(tx, contact, contact === null && holders.length > 0);
  });

export const listOf = async (db: Db, databaseId: string, listId: string): Promise<EmailListRow | null> =>
  (await db.select().from(emailLists).where(and(eq(emailLists.id, listId), eq(emailLists.emailDatabaseId, databaseId))))[0] ?? null;

const stateOn = async (db: Db, contactId: string, listId: string) =>
  (await db.select({ state: emailSubscriptions.state }).from(emailSubscriptions).where(and(eq(emailSubscriptions.contactId, contactId), eq(emailSubscriptions.listId, listId))))[0]?.state ?? null;

// --- Unsubscribing (EM-041 to EM-045) ----------------------------------------------

const optedOut = async (db: Db, databaseId: string, hash: string, subject: string): Promise<boolean> =>
  (await db.select({ subject: emailOptOuts.subject }).from(emailOptOuts).where(and(eq(emailOptOuts.emailDatabaseId, databaseId), eq(emailOptOuts.addressHash, hash), eq(emailOptOuts.subject, subject)))).length > 0;

/** Whether the person has left already what this link leaves. */
export const hasLeft = async (ctx: AppContext, { database, link, contact }: OpenLink): Promise<boolean> =>
  (await optedOut(ctx.db, database.id, link.addressHash, link.listId ?? 'unsubscribed_all')) || (contact !== null && link.listId !== null && (await stateOn(ctx.db, contact.id, link.listId)) === 'unsubscribed');

/** EM-041, EM-042: the act of a one-click `POST`, and of the button of the page. Repeated, it changes nothing. */
export async function leave(ctx: AppContext, { database, link }: OpenLink, proof: Proof): Promise<void> {
  if (link.test) return;
  await contactTransaction(ctx, async (tx) => {
    await lockEmailDatabase(tx, database.id);
    const { left } = await leaveByLink(tx, database, { contactId: link.contactId ?? '', addressHash: link.addressHash, listId: link.listId }, proof);
    if (left) await countUnsubscribe(tx, database, link, { left: new Date() });
  });
}

/** What an undo may give back: a list anybody may join, or one this very unsubscribe ended. Not a private list the team had taken them off. */
export async function mayReturn(db: Db, contact: EmailContactRow, list: EmailListRow): Promise<boolean> {
  if ((await stateOn(db, contact.id, list.id)) !== 'unsubscribed') return false;
  if (list.public) return true;
  const [last, before] = await db.select({ state: emailConsentRecords.state }).from(emailConsentRecords).where(and(eq(emailConsentRecords.contactId, contact.id), eq(emailConsentRecords.listId, list.id))).orderBy(desc(emailConsentRecords.id)).limit(2);
  return last?.state === 'unsubscribed' && before?.state === 'subscribed';
}

/**
 * EM-044: one press to undo, which gives back the list of the link or, for `everything`, those that leaving it ended.
 * Answers whether they are back where they were: not when a contact had this address and has another.
 */
export async function undoLeaving(ctx: AppContext, open: OpenLink, what: { listId: string } | { everything: readonly string[] }, proof: Proof): Promise<boolean> {
  const { database, link } = open;
  if (link.test) return true;
  return acting(ctx, open, async (tx, contact, former) => {
    if (former) return false;
    const everything = 'everything' in what;
    let undone = false;
    if (!contact) {
      // Nobody has the address: what is remembered of it is forgotten, and nobody is subscribed.
      const forgotten = await tx.delete(emailOptOuts).where(and(eq(emailOptOuts.emailDatabaseId, database.id), eq(emailOptOuts.addressHash, link.addressHash), eq(emailOptOuts.subject, everything ? 'unsubscribed_all' : what.listId))).returning({ subject: emailOptOuts.subject });
      undone = forgotten.length > 0;
    } else {
      for (const id of everything ? [...new Set(what.everything)].sort() : [what.listId]) {
        const list = await listOf(tx, database.id, id);
        if (!list || !(await mayReturn(tx, contact, list))) continue;
        await personJoins(tx, { database, contact, list, proof, alone: true });
        undone = true;
      }
      // They were on no list, or on none they may join again: they receive no less than before.
      if (everything && !undone) undone = await endSuppression(tx, database.id, { key: contact.addressNormalized, hash: contact.addressHash }, 'unsubscribed_all', NOBODY);
    }
    if (undone) await countUnsubscribe(tx, database, link, { left: null });
    // A second press finds it done.
    return undone || everything || !contact || (await stateOn(tx, contact.id, what.listId)) === 'subscribed';
  });
}

/** EM-044: optional, with the consent record of the unsubscribe and the figures of its sending. */
export async function giveReason(ctx: AppContext, open: OpenLink, reason: UnsubscribeReason): Promise<void> {
  const { database, link } = open;
  if (link.test || link.messageId === null) return;
  await acting(ctx, open, async (tx, contact) => {
    const c = emailConsentRecords;
    const through = sql`${c.contactId} = ${contact?.id ?? ''} and ${c.messageId} = ${link.messageId} and ${c.state} = 'unsubscribed'`;
    const [last] = await tx.select({ at: c.createdAt, reason: c.reason }).from(c).where(through).orderBy(desc(c.id)).limit(1);
    // Every list that one press left.
    if (last) await tx.update(c).set({ reason }).where(and(through, sql`date_trunc('milliseconds', ${c.createdAt}) = ${last.at.toISOString()}::timestamptz`));
    await countUnsubscribe(tx, database, link, { reason, was: (last?.reason ?? null) as UnsubscribeReason | null, at: last?.at ?? null });
  });
}

/**
 * EM-045: an unsubscribe counts for the sending whose message carried the link, once, and no longer when it is
 * undone. The message says so while it is there. Once retention has removed it, the counters of its sending are
 * moved by themselves.
 */
async function countUnsubscribe(tx: Db, database: EmailDatabaseRow, link: LinkSubject, change: { left: Date | null } | { reason: UnsubscribeReason; was: UnsubscribeReason | null; at: Date | null }): Promise<void> {
  if (link.messageId === null) return;
  const [message] = await lockMessages(tx, [link.messageId]);
  if (message) {
    if (message.emailDatabaseId !== database.id) return;
    if ('reason' in change) {
      if (message.unsubscribedAt !== null) await writeMessages(tx, [{ before: message, patch: { unsubscribeReason: change.reason } }]);
    } else if (change.left && message.unsubscribedAt === null) {
      await recordMessageEvents(tx, [{ emailDatabaseId: database.id, messageId: message.id, type: 'unsubscribed', occurredAt: change.left }]);
      await writeMessages(tx, [{ before: message, patch: { unsubscribedAt: change.left } }]);
    } else if (!change.left && message.unsubscribedAt !== null) {
      const gone = await tx.delete(emailMessageEvents).where(and(eq(emailMessageEvents.messageId, message.id), eq(emailMessageEvents.type, 'unsubscribed'))).returning({ id: emailMessageEvents.id, copied: emailMessageEvents.copiedToEventStore });
      // EM-107: its copy goes too, or one that is on its way there.
      for (const { id, copied } of gone) if (copied || contextOf(tx).eventStore) await forgetInEventStore(tx, database, 'event', id);
      await writeMessages(tx, [{ before: message, patch: { unsubscribedAt: null, unsubscribeReason: null } }]);
    }
    return;
  }
  const c = emailCounters;
  const [sending] = link.sendingId === null ? [] : await tx.select({ sendingKind: c.sendingKind, stream: c.stream, variant: c.variant, onTestConnection: c.onTestConnection }).from(c).where(and(eq(c.emailDatabaseId, database.id), eq(c.sendingId, link.sendingId), eq(c.dimension, 'total'))).limit(1);
  if (!sending) return;
  const tally = (figure: Figure, n: number, at: Date): Tally => ({ ...sending, emailDatabaseId: database.id, sendingId: link.sendingId, at, figure, n });
  if ('reason' in change) {
    if (change.at && change.reason !== change.was) await writeMessages(tx, [], [tally(UNSUBSCRIBED_FOR[change.reason], 1, change.at), ...(change.was ? [tally(UNSUBSCRIBED_FOR[change.was], -1, change.at)] : [])]);
  } else if (change.left) await writeMessages(tx, [], [tally('unsubscribed', 1, change.left)]);
  else {
    // What is taken back is what this link's unsubscribe added, on its day.
    const r = emailConsentRecords;
    const [ended] = await tx.select({ id: r.id, at: r.createdAt, reason: r.reason }).from(r).innerJoin(emailContacts, eq(emailContacts.id, r.contactId)).where(and(eq(emailContacts.emailDatabaseId, database.id), eq(emailContacts.addressHash, link.addressHash), eq(r.messageId, link.messageId), eq(r.state, 'unsubscribed'))).orderBy(desc(r.id)).limit(1);
    // Once, though the lists that one press left come back by several.
    const before = ended && (await tx.$count(r, and(eq(r.messageId, link.messageId), eq(r.placement, 'undo'), gt(r.id, ended.id), sql`${r.createdAt} < now()`)));
    if (ended && before === 0) await writeMessages(tx, [], [tally('unsubscribed', -1, ended.at), ...(ended.reason ? [tally(UNSUBSCRIBED_FOR[ended.reason as UnsubscribeReason], -1, ended.at)] : [])]);
  }
}

// --- The preference centre (EM-040) --------------------------------------------------

export type ShownList = { list: EmailListRow; state: 'pending' | 'subscribed' | 'unsubscribed' | null };

/** The public lists, and any private one they are on. */
export async function shownLists(db: Db, database: EmailDatabaseRow, contact: EmailContactRow | null): Promise<ShownList[]> {
  const rows = await db
    .select({ list: emailLists, state: emailSubscriptions.state })
    .from(emailLists)
    .leftJoin(emailSubscriptions, and(eq(emailSubscriptions.listId, emailLists.id), eq(emailSubscriptions.contactId, contact?.id ?? '')))
    .where(eq(emailLists.emailDatabaseId, database.id))
    .orderBy(emailLists.createdAt, emailLists.id);
  return rows.filter(({ list, state }) => list.public || state === 'subscribed' || state === 'pending');
}

export class NotAccepted extends Error {}

const only = <T extends string>(value: string | null, allowed: readonly T[]): T | null => allowed.find((one) => one === value) ?? null;

/** What a form of the preference centre changes, or null when it was not touched: each choice comes with what the page showed. */
const touched = (form: URLSearchParams, name: string): string | null => {
  const value = form.get(name);
  return value === null || value === (form.get(`was.${name}`) ?? '') ? null : value;
};
/** The lists a form ticks, or unticks. */
const listsOf = (form: URLSearchParams, ticked: boolean): string[] =>
  [...form.keys()].flatMap((name) => (name.startsWith('was.list.') && (form.get(name) === '1') !== ticked && form.has(name.slice(4)) === ticked ? [name.slice(9)] : []));
export const leavesList = (form: URLSearchParams): boolean => listsOf(form, false).length > 0;
/** Whether it joins a list or agrees to tracking: what a link may do so many times in an hour. */
export const asksBack = (form: URLSearchParams): boolean => touched(form, 'tracking') === 'granted' || listsOf(form, true).length > 0;
export const onlyLeaves = (form: URLSearchParams): boolean => leavesList(form) && !asksBack(form) && ['first_name', 'language', 'pause', 'tracking'].every((name) => touched(form, name) === null);

/**
 * Saves what the person touched and nothing else, so a page opened yesterday, or in another window, undoes nothing done
 * since. Past a limit, a part of it: `taking` joins no list and agrees to nothing, `leaving` leaves lists alone. A list
 * is left in any case.
 */
export async function savePreferences(ctx: AppContext, open: OpenLink, form: URLSearchParams, part: 'all' | 'taking' | 'leaving', proofOf: (wording?: string) => Proof, trackingWords: string): Promise<void> {
  const { database, link } = open;
  if (link.test) return;
  const chosen = (name: string): string | null => (part === 'leaving' ? null : touched(form, name));
  const name = chosen('first_name');
  const firstName = name === null ? undefined : contactNameSchema.safeParse(name);
  const language = chosen('language');
  if (firstName?.success === false || (language !== null && !(WORDS_LANGUAGES as string[]).includes(language))) throw new NotAccepted();
  const pause = only(chosen('pause'), ['none', '30', '90']);
  const tracking = only(chosen('tracking'), part === 'all' ? ['granted', 'refused'] : ['refused']);
  const [joined, dropped] = [new Set(listsOf(form, true)), new Set(listsOf(form, false))];

  await acting(ctx, open, async (tx, contact) => {
    if (!contact) return;
    let left = false;
    for (const { list, state } of await shownLists(tx, database, contact)) {
      const people = { database, contact, list, proof: proofOf() };
      // On a private list the team had asked them, and the address is theirs: that is the answer.
      if (joined.has(list.id) && part === 'all' && (list.public || state === 'pending')) await personJoins(tx, { ...people, alone: true });
      else if (dropped.has(list.id)) left = (await personLeaves(tx, people)) || left;
    }
    if (tracking) await chooseTracking(tx, contact, tracking, proofOf(trackingWords));
    const set = {
      ...(firstName ? { firstName: firstName.data ?? null } : {}),
      ...(language === null ? {} : { language }),
      ...(pause === null ? {} : { marketingPausedUntil: pause === 'none' ? null : new Date(Date.now() + Number(pause) * 86_400_000) }),
    };
    if (Object.keys(set).length > 0) await tx.update(emailContacts).set({ ...set, updatedAt: new Date() }).where(eq(emailContacts.id, contact.id));
    if (left) await countUnsubscribe(tx, database, link, { left: new Date() });
  });
}

/** The lists that their last unsubscribe ended: who presses the button twice reads the second answer, and undoes the first. */
const endedLast = async (tx: Db, contactId: string): Promise<string[]> =>
  (await tx.execute<{ id: string }>(sql`
    select r.list_id as id from email_consent_records r
    where r.contact_id = ${contactId} and r.state = 'unsubscribed' and r.created_at = (select max(created_at) from email_consent_records where contact_id = ${contactId} and list_id is not null)
      and (select b.state from email_consent_records b where b.contact_id = r.contact_id and b.list_id = r.list_id and b.id < r.id order by b.id desc limit 1) = 'subscribed'`)).rows.map(({ id }) => id);

/** EM-043. Answers the lists it ended, for an undo. */
export async function leaveAll(ctx: AppContext, open: OpenLink, proof: Proof): Promise<string[]> {
  const { database, link } = open;
  if (link.test) return [];
  if (!open.contact) {
    await leave(ctx, { ...open, link: { ...link, listId: null } }, proof);
    return [];
  }
  return acting(ctx, open, async (tx, contact) => {
    if (!contact) return [];
    const { ended, left } = await leaveEverything(tx, database, contact, proof);
    if (left) await countUnsubscribe(tx, database, link, { left: new Date() });
    return left ? ended : endedLast(tx, contact.id);
  });
}

// --- Confirming (EM-035) ------------------------------------------------------------

export type OpenConfirmation = {
  database: EmailDatabaseRow;
  contact: EmailContactRow;
  list: EmailListRow;
  confirmation: typeof emailConfirmations.$inferSelect;
  /** `open`: a press confirms. `expired`: another message may be asked for. `over`: used, or no longer asked. */
  state: 'open' | 'expired' | 'confirmed' | 'over';
};

const readConfirmationRow = async (db: Db, secret: string, lock = false): Promise<OpenConfirmation | null> => {
  const query = db
    .select({ confirmation: emailConfirmations, contact: emailContacts, list: emailLists, database: emailDatabases, subscription: emailSubscriptions.state })
    .from(emailConfirmations)
    .innerJoin(emailContacts, eq(emailContacts.id, emailConfirmations.contactId))
    .innerJoin(emailLists, eq(emailLists.id, emailConfirmations.listId))
    .innerJoin(emailDatabases, eq(emailDatabases.id, emailLists.emailDatabaseId))
    .leftJoin(emailSubscriptions, and(eq(emailSubscriptions.contactId, emailConfirmations.contactId), eq(emailSubscriptions.listId, emailConfirmations.listId)))
    .where(eq(emailConfirmations.secretHash, sha256(secret)));
  const [row] = lock ? await query.for('update', { of: emailConfirmations }) : await query;
  if (!row) return null;
  const { subscription, ...found } = row;
  const { usedAt, expiresAt } = found.confirmation;
  // The team may have taken them off meanwhile, which ends the question.
  const asked = subscription === 'pending' || subscription === 'unsubscribed';
  const state = usedAt !== null ? (subscription === 'subscribed' ? 'confirmed' : 'over') : !asked ? (subscription === 'subscribed' ? 'confirmed' : 'over') : expiresAt <= new Date() ? 'expired' : 'open';
  return { ...found, state };
};
export const openConfirmation = (ctx: AppContext, secret: string): Promise<OpenConfirmation | null> => readConfirmationRow(ctx.db, secret);

/** The list, and of those it brings (EM-036) the ones they will be on, or are once it is confirmed: what the page names, and the proof. */
export async function listsConfirmed(db: Db, { database, contact, list }: OpenConfirmation, confirmed: boolean): Promise<EmailListRow[]> {
  // Whoever had left everything comes back to one list alone (EM-043).
  if (!confirmed && (await optedOut(db, database.id, contact.addressHash, 'unsubscribed_all'))) return [list];
  const brought = (await listsBroughtBy(db, database, contact, list)).filter(({ state }) => !confirmed || state === 'subscribed');
  return [list, ...brought.map((one) => one.list).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())];
}

/** The contact held first, as everywhere, then the confirmation as it is now. */
async function heldConfirmation(tx: Db, { contact, database }: OpenConfirmation, secret: string): Promise<OpenConfirmation | null> {
  await lockEmailDatabase(tx, database.id);
  await tx.select({ id: emailContacts.id }).from(emailContacts).where(eq(emailContacts.id, contact.id)).for('update');
  return readConfirmationRow(tx, secret, true);
}

/** EM-035, EM-036: once, for the list and those the page named. What follows is the person's, whoever had asked (EM-153). */
export const confirm = (ctx: AppContext, open: OpenConfirmation, secret: string, shown: { wording: string; language: string; pageAddress: string; /** Its box for individual tracking, where it had one, was ticked. */ tracking: boolean }): Promise<OpenConfirmation['state']> =>
  contactTransaction(ctx, async (tx) => {
    const now = await heldConfirmation(tx, open, secret);
    if (now?.state !== 'open') return now?.state ?? 'over';
    const { confirmation, contact, list, database } = now;
    await tx.update(emailConfirmations).set({ usedAt: new Date() }).where(and(eq(emailConfirmations.id, confirmation.id), isNull(emailConfirmations.usedAt)));
    await personJoins(tx, {
      database, contact, list,
      proof: {
        source: confirmation.source, actor: NOBODY, placement: confirmation.placement, wordingVersion: confirmation.wordingVersion, wording: confirmation.wording ?? shown.wording, language: confirmation.language ?? shown.language,
        pageAddress: confirmation.pageAddress ?? shown.pageAddress, requestedAt: confirmation.requestedAt, messageId: confirmation.messageId, issueId: confirmation.issueId,
      },
    });
    // EM-463, EM-032: their own tick, beside these words, and nothing less: a refusal ends by it alone.
    if (shown.tracking && confirmation.trackingWording !== null) {
      const { source, placement, wordingVersion, language, pageAddress, requestedAt, messageId } = confirmation;
      await chooseTracking(tx, contact, 'granted', { source, actor: NOBODY, placement, wordingVersion, wording: confirmation.trackingWording, language, pageAddress, requestedAt, messageId });
    }
    return 'confirmed';
  });

/** EM-035: another message, within the limits, which the answer never tells. */
export const askAgain = (ctx: AppContext, open: OpenConfirmation, secret: string): Promise<void> =>
  contactTransaction(ctx, async (tx) => {
    const now = await heldConfirmation(tx, open, secret);
    if (now?.state !== 'expired') return;
    const { confirmation, contact, list, database } = now;
    const { source, placement, wordingVersion, wording, language, pageAddress, trackingWording, issueId } = confirmation;
    // EM-051: suppressed since. The page does not tell, as past the limits.
    const { reason } = await optOutsOf(tx, database.id, contact.addressHash);
    if (reason !== null && reason !== 'unsubscribed_all') return;
    await requestConfirmation(tx, { database, contact, list, returning: true, proof: { source, actor: NOBODY, placement, wordingVersion, wording, language, pageAddress, trackingWording, issueId } });
  });
