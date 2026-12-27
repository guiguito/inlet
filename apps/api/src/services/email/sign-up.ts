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
 * A form proves nothing of who filled it. So it writes a name, a language and an agreement to tracking on a contact that it creates and on no other, and what it does to somebody who is subscribed is to tell them. Nor does it hold up anybody else: a few are written at a time, and none waits long.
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

/** Of the ten connections of the process, those that forms may hold, and how many forms may wait for one. A form takes some milliseconds, so forty are no wait to speak of. */
const [AT_ONCE, WAITING_MOST] = [3, 40];
/** For one lock: shorter than a beat, so that an address somebody is writing at this moment is not told by the time either. */
const LOCK_TIMEOUT = '300ms';
const BEAT_MS = 400;

let running = 0;
const waiting: (() => void)[] = [];
/** To be asked before anything else is done for a form: whoever comes now is told to try again, whatever the address. */
export const tooManySignUps = (): boolean => running >= AT_ONCE && waiting.length >= WAITING_MOST;

/** A place, before a connection is taken: at once, or when one is given back, in the order they came. */
async function place(): Promise<() => void> {
  if (running < AT_ONCE) running += 1;
  else await new Promise<void>((resolve) => void waiting.push(resolve));
  return leave;
}
function leave(): void {
  const next = waiting.shift();
  if (next) next();
  else running -= 1;
}

// --- What went wrong -------------------------------------------------------------

const codeOf = (error: unknown): string => {
  const { code, cause } = error as { code?: unknown; cause?: { code?: unknown } };
  return String(cause?.code ?? code ?? '');
};
/** Somebody else was writing the same person: a lock that was not given in time, or a deadlock. */
const metALock = (error: unknown): boolean => ['55P03', '40P01'].includes(codeOf(error));
/** The server itself, whoever asks: no connection, no resources, shutting down, or read only. */
const isServerDown = (error: unknown): boolean => /^(?:(?:08|53|57)\w{3}|25006|E[A-Z]{4,})$/.test(codeOf(error)) || /^Connection terminated/.test(String(((error as { cause?: Error }).cause ?? (error as Error)).message));

// --- Another try, after the answer ---------------------------------------------------

/** The wait before each. Tests shorten them. In memory, so a server that stops drops them. */
export const signUpRetries = { delaysMs: [1_000, 5_000, 20_000], most: 100 };
/** One for an address and a list. */
const again = new Map<string, NodeJS.Timeout>();

type Asked = { ctx: AppContext; database: EmailDatabaseRow; newsletter: EmailNewsletterRow; asked: SignUp };
const keyOf = ({ newsletter, asked }: Asked): string => `${newsletter.listId} ${asked.address.key}`;
const factsOf = ({ database, newsletter }: Asked, error: unknown) => ({ code: codeOf(error), databaseId: database.id, newsletterId: newsletter.id });
const lost = (one: Asked, error: unknown): void => one.ctx.log.error(factsOf(one, error), 'somebody could not be subscribed by the page of a newsletter: their contact was being written for too long');

function tryLater(one: Asked, error: unknown): void {
  if (again.has(keyOf(one))) return;
  if (again.size >= signUpRetries.most) return lost(one, error);
  one.ctx.log.warn(factsOf(one, error), 'a sign-up by the page of a newsletter waits for somebody who is writing the same contact');
  nextTry(one, 0, error);
}

function nextTry(one: Asked, turn: number, error: unknown): void {
  const key = keyOf(one);
  const delay = signUpRetries.delaysMs[turn];
  if (delay === undefined) {
    again.delete(key);
    return lost(one, error);
  }
  const timer = setTimeout(async () => {
    // Visitors come first: without a free place, this turn is over.
    if (running >= AT_ONCE) return nextTry(one, turn + 1, error);
    running += 1;
    try {
      await contactTransaction(one.ctx, (tx) => write(tx, one));
      again.delete(key);
    } catch (failure) {
      // Written by a later form, or dropped with the server, meanwhile.
      if (again.get(key) !== timer) return;
      if (metALock(failure)) return nextTry(one, turn + 1, failure);
      again.delete(key);
      report(one, failure);
    } finally {
      leave();
    }
  }, delay);
  timer.unref();
  again.set(key, timer);
}

/** As the server stops. */
export function stopSignUps(ctx: AppContext): void {
  if (again.size === 0) return;
  for (const timer of again.values()) clearTimeout(timer);
  ctx.log.error({ dropped: again.size }, 'sign-ups by the pages of newsletters were still waiting for another try, and are dropped');
  again.clear();
}

/** A suppressed address receives nothing, and that is no fault. Anything else is for the operator to read. */
function report(one: Asked, error: unknown): void {
  if (error instanceof ApiError && error.code === 'recipient_suppressed') return;
  one.ctx.log.error({ err: error, ...factsOf(one, error) }, 'somebody could not be subscribed by the page of a newsletter');
}

// --- A form ------------------------------------------------------------------------

/** What is missing until a whole number of beats, at least one. */
const untilBeat = (ms: number): number => BEAT_MS - (ms % BEAT_MS);

/**
 * Settles on a beat, whatever was done. False when the server itself failed, whoever asks: nothing was written. Any other failure is told to the operator alone,
 * since an answer that told it would say something of the address, and one that met a lock is written after the answer. The wait for a place and the work are rounded
 * up each by itself, or what the one leaves of a beat would show in the other. `asked` null: a program filled the form, and nothing is done for as long.
 */
export async function signUp(ctx: AppContext, database: EmailDatabaseRow, newsletter: EmailNewsletterRow, asked: SignUp | null): Promise<boolean> {
  const came = performance.now();
  const queued = running >= AT_ONCE;
  const giveBack = await place();
  const began = performance.now();
  const one = asked && { ctx, database, newsletter, asked };
  try {
    if (one) {
      await contactTransaction(ctx, (tx) => write(tx, one));
      // Whatever an earlier form of theirs still waited for is done.
      clearTimeout(again.get(keyOf(one)));
      again.delete(keyOf(one));
    }
    return true;
  } catch (error) {
    if (metALock(error)) tryLater(one!, error);
    else report(one!, error);
    return !isServerDown(error);
  } finally {
    giveBack();
    await new Promise((resolve) => setTimeout(resolve, untilBeat(performance.now() - began) + (queued ? untilBeat(began - came) : 0)));
  }
}

async function write(tx: Db, { ctx, database, newsletter, asked: { address, firstName, language, trackingWording, proof } }: Asked): Promise<void> {
  const { listId } = newsletter;
  await tx.execute(sql.raw(`set local lock_timeout = '${LOCK_TIMEOUT}'`));
  await lockEmailDatabase(tx, database.id);
  await lockAddress(tx, addressHash(database, address));
  const find = async () => (await tx.select().from(emailContacts).where(and(eq(emailContacts.emailDatabaseId, database.id), eq(emailContacts.addressNormalized, address.key))).for('update'))[0];
  const known = await find();
  if (known) {
    const [on] = await tx.select({ state: emailSubscriptions.state }).from(emailSubscriptions).where(and(eq(emailSubscriptions.contactId, known.id), eq(emailSubscriptions.listId, listId)));
    if (on?.state === 'subscribed') return tellSubscribed(ctx, tx, database, newsletter, known, proof);
  }
  const { subscriptions } = await writeContact(tx, ctx, database, { address: address.address, ...(known ? {} : { firstName, language }), subscriptions: [{ list: listId, state: 'subscribed', askAgain: true }] }, { proof: { ...proof, trackingWording }, many: false });
  // Where a confirmation is asked, its page asks for this again. Where none is, only of a contact that this form creates: another's may be anybody's.
  if (trackingWording !== null && !known && subscriptions[0]?.state === 'subscribed') await chooseTracking(tx, (await find())!, 'granted', { ...proof, wording: trackingWording });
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
