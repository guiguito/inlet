import { and, asc, count, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { newId, type ErrorCode, type ErrorDetail } from '@inlet/shared';
import {
  attributesPatchSchema,
  attributesSchema,
  attributeType,
  CONTACT_LIMITS,
  contactNameSchema,
  contactUserIdSchema,
  languageSchema,
  mergeAttributes,
  normalizeAddress,
  tagKey,
  tagSchema,
  tagsSchema,
  timezoneSchema,
  type Attributes,
  type NormalizedAddress,
} from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailAttributeKeys, emailConfirmations, emailContacts, emailContactTags, emailCustomEvents, emailLists, emailOptOuts, emailSubscriptions, emailSuppressions, type EmailContactRow, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError, ApiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { forgetAudience } from './audience.js';
import { chooseTracking, requestProof, type Proof } from './consent.js';
import { announce, contactsWritten, contactTransaction, countDay, lockAddress, noted } from './contacts-transaction.js';
import { markWelcomed, wouldBeWelcomed } from './list-welcome.js';
import { findList } from './lists.js';
import { assertAsked, wouldBeAsked, type AskedOfMany } from './sending-to-many.js';
import { personLeaves, subscribe, subscriptionChanged, takeBackOptOuts, takeOff, type SubscriptionState } from './subscriptions.js';
import { requestConfirmation } from './subscriptions-confirmation.js';
import { queueClickRemoval } from './analytics-link.js';
import { followContact, forgetRecipient } from './states.js';
import { addressHash, optOutsOf, putInForce, readAddress } from './suppressions.js';
import { personOf } from './webhook-events.js';

/** Contacts: created, changed, moved to another address and deleted (EM-010 to EM-016, EM-021, EM-023, EM-024). */

// --- What a request says ----------------------------------------------------

const statedConsent = z.string().trim().min(1).max(500);
export const subscriptionRequestSchema = z.object({
  state: z
    .enum(['subscribed', 'unsubscribed', 'removed'])
    .default('subscribed')
    .describe('`unsubscribed` records that the person asked to leave: only they can come back. `removed` takes them off as a correction of yours: they can be put back.'),
  consent: statedConsent.optional().describe('Where the person already agreed and confirmed their address, in your words. Kept as the proof; no confirmation message is sent (EM-033).'),
  askAgain: z.boolean().optional().describe('For a person who left: send them a message asking them to confirm, at most once in 30 days, instead of refusing (EM-032). One contact at a time.'),
});

const fields = {
  userId: contactUserIdSchema.nullable().optional().describe('Your own ID of this person, the one you give the SDK.'),
  moveUserId: z.boolean().optional().describe('Take the user ID from the contact that holds it (EM-012).'),
  firstName: contactNameSchema.nullable().optional(),
  lastName: contactNameSchema.nullable().optional(),
  company: contactNameSchema.nullable().optional(),
  language: languageSchema.nullable().optional().describe('BCP 47, such as fr or fr-CA.'),
  timezone: timezoneSchema.nullable().optional().describe('An IANA name, such as Europe/Paris.'),
  attributes: attributesPatchSchema.optional().describe('Merged key by key; null removes a key. Strings, numbers, booleans and RFC 3339 instants.'),
  tags: z
    .object({ set: tagsSchema.optional(), add: tagsSchema.optional(), remove: z.array(tagSchema).max(1_000).optional() })
    .refine((tags) => tags.set === undefined || (tags.add === undefined && tags.remove === undefined), 'Use `set` alone, or `add` and `remove`.')
    .optional()
    .describe('`set` replaces them all; `add` and `remove` change some.'),
  subscriptions: z
    .array(subscriptionRequestSchema.extend({ list: z.string().min(1).max(100).describe('The ID or the key of a list.') }))
    .max(100)
    .optional()
    .describe('Only what is named here changes a subscription.'),
  tracking: z
    .object({ choice: z.enum(['granted', 'refused']), consent: statedConsent.optional() })
    .refine((tracking) => tracking.choice === 'refused' || tracking.consent !== undefined, { path: ['consent'], message: 'Say where the person agreed to be tracked individually.' })
    .optional()
    .describe('The person’s choice about individual opens and clicks (EM-251). `granted` needs `consent`: where they agreed.'),
};
const address = z.string().max(1_000);

export const contactUpsertSchema = z
  .object({
    address: address.optional().describe('Finds the contact, or creates it. Capitals do not matter.'),
    changeAddress: z.boolean().optional().describe('With a `userId`: `address` is the person’s new one (EM-023).'),
    ...fields,
  })
  .refine((contact) => contact.address !== undefined || typeof contact.userId === 'string', 'Give an address, a user ID or both.')
  .refine((contact) => !(contact.changeAddress && contact.moveUserId), 'Change the address or move the user ID, not both.');
export const contactPatchSchema = z
  .object({ address: address.optional().describe('A new address for this contact (EM-023).'), ...fields })
  .refine((patch) => Object.values(patch).some((value) => value !== undefined), 'Send at least one change.');

type Changes = Omit<z.infer<typeof contactPatchSchema>, 'address'>;

/** `confirm`, `welcome`: one of a sending to many that asks each person to confirm, or welcomes those it subscribes (EM-024). */
export type WrittenBy = { proof: Proof; many: boolean; confirm?: boolean; welcome?: boolean };
export type SubscriptionAnswer = { listId: string; listKey: string; state: SubscriptionState | null; error?: { code: ErrorCode; message: string } };
export type ContactOutcome = 'created' | 'updated' | 'unchanged';
export type WrittenContact = { outcome: ContactOutcome; contactId: string; subscriptions: SubscriptionAnswer[] };

/** EM-153: what a call about one contact answers, with how many of the messages it caused wait for a person. */
type Told<T> = T & { automaticMessagesHeld: number };
async function forOne<T extends object>(ctx: AppContext, work: (tx: Db) => Promise<T>): Promise<Told<T>> {
  const { answer, automaticMessagesHeld } = await noted(ctx, work);
  return { ...answer, automaticMessagesHeld };
}

// --- Which contact ----------------------------------------------------------

const conflict = (code: 'user_id_taken' | 'contact_conflict' | 'address_change_required', path: string, message: string, contactIds: string[]) =>
  apiError(code, message, contactIds.map((id) => ({ path, code, message: id })));

/** The contacts a request may concern, locked in one order. */
const lockContacts = (tx: Db, databaseId: string, by: { id?: string; key?: string | undefined; userId?: string | null | undefined }) =>
  tx
    .select()
    .from(emailContacts)
    .where(
      and(
        eq(emailContacts.emailDatabaseId, databaseId),
        sql`(${sql.join([
          ...(by.id === undefined ? [] : [eq(emailContacts.id, by.id)]),
          ...(by.key === undefined ? [] : [eq(emailContacts.addressNormalized, by.key)]),
          ...(typeof by.userId === 'string' ? [eq(emailContacts.userId, by.userId)] : []),
        ], sql` or `)})`,
      ),
    )
    .orderBy(asc(emailContacts.id))
    .for('update');

export const contactNotFound = () => apiError('not_found', 'That contact does not exist.');

/**
 * EM-014, EM-012, EM-023: creates or updates the contact of an address, of a user ID, or of both when
 * they agree. `many`: one of a batch or an import (EM-024): a subscription that is refused is answered
 * and the contact written, no address changes, and nothing is sent. Otherwise a refusal writes nothing.
 */
export async function writeContact(tx: Db, ctx: AppContext, database: EmailDatabaseRow, input: z.infer<typeof contactUpsertSchema>, by: WrittenBy): Promise<WrittenContact> {
  const { address: given, changeAddress, ...changes } = input;
  const wanted = given === undefined ? undefined : readAddress(given);
  if (wanted) await lockAddress(tx, addressHash(database, wanted));
  const found = await lockContacts(tx, database.id, { key: wanted?.key, userId: changes.userId });
  const byAddress = wanted && found.find((contact) => contact.addressNormalized === wanted.key);
  const byUser = typeof changes.userId === 'string' ? found.find((contact) => contact.userId === changes.userId) : undefined;

  if (byAddress && byUser && byAddress.id !== byUser.id && !changes.moveUserId) {
    throw conflict('contact_conflict', 'userId', `The address belongs to the contact ${byAddress.id} and the user ID to ${byUser.id}. Contacts are not merged. To give the user ID to the first, send \`moveUserId: true\`.`, [byAddress.id, byUser.id]);
  }
  if (wanted && byUser && !byAddress && !changes.moveUserId) {
    if (!changeAddress || by.many) {
      const how = by.many ? 'An address changes one contact at a time, and not in a batch.' : 'If this is their new address, send `changeAddress: true`; if it is somebody else, `moveUserId: true` gives them the user ID.';
      throw conflict('address_change_required', 'address', `That user ID belongs to the contact ${byUser.id}, which has another address. ${how}`, [byUser.id]);
    }
    return change(tx, database, byUser, wanted, changes, by, byUser);
  }
  const known = byAddress ?? (wanted ? undefined : byUser);
  if (known) return change(tx, database, known, undefined, changes, by, byUser);
  if (!wanted) throw apiError('not_found', 'No contact has that user ID. Give an address to create one.');

  await takePlace(tx, database.id, ctx.env.limits.emailContactsMax);
  const [contact] = await tx
    .insert(emailContacts)
    .values({ id: newId('emailContact'), emailDatabaseId: database.id, address: wanted.address, addressNormalized: wanted.key, addressHash: addressHash(database, wanted), source: by.proof.source })
    .returning();
  announce(tx, database.id, { event: 'contact.created', occurredAt: contact!.createdAt, person: { ...personOf(contact!), userId: changes.userId ?? null }, data: { source: by.proof.source } });
  await takeBackOptOuts(tx, database, contact!);
  return { ...(await change(tx, database, contact!, undefined, changes, by, byUser)), outcome: 'created' };
}

/** EM-021, EM-023: changes one contact named by its ID, its address included. */
export async function patchContact(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, contactId: string, patch: z.infer<typeof contactPatchSchema>): Promise<Told<WrittenContact>> {
  const { address: given, ...changes } = patch;
  const next = given === undefined ? undefined : readAddress(given);
  return forOne(ctx, async (tx) => {
    if (next) await lockAddress(tx, addressHash(database, next));
    const found = await lockContacts(tx, database.id, { id: contactId, key: next?.key, userId: changes.userId });
    const contact = found.find((row) => row.id === contactId);
    if (!contact) throw contactNotFound();
    const there = next && found.find((row) => row.addressNormalized === next.key && row.id !== contactId);
    if (there) throw conflict('contact_conflict', 'address', `The contact ${there.id} already has that address, so ${contactId} cannot take it. Contacts are not merged.`, [contactId, there.id]);
    return change(tx, database, contact, next, changes, { proof: requestProof(principal), many: false }, found.find((row) => typeof changes.userId === 'string' && row.userId === changes.userId));
  });
}

/** One contact at a time, by a user or a key. */
export const upsertContact = (ctx: AppContext, database: EmailDatabaseRow, principal: Principal, input: z.infer<typeof contactUpsertSchema>): Promise<Told<WrittenContact>> =>
  forOne(ctx, (tx) => writeContact(tx, ctx, database, input, { proof: requestProof(principal), many: false }));

// --- Its changes ------------------------------------------------------------

/** EM-251: under an ID they no longer have, the clicks copied to the linked analytics database would be found by no withdrawal. They go now. */
const loseUserId = async (tx: Db, { emailDatabaseId, userId, trackingChoice }: EmailContactRow): Promise<void> => {
  if (userId !== null && trackingChoice === 'granted') await queueClickRemoval(tx, emailDatabaseId, userId);
};

async function change(tx: Db, database: EmailDatabaseRow, before: EmailContactRow, next: NormalizedAddress | undefined, changes: Changes, by: WrittenBy, holder: EmailContactRow | undefined): Promise<WrittenContact> {
  let contact = before;
  const set: Partial<EmailContactRow> = {};
  for (const field of ['firstName', 'lastName', 'company', 'language', 'timezone', 'userId'] as const) {
    if (changes[field] !== undefined && changes[field] !== contact[field]) set[field] = changes[field];
  }
  if (set.userId && holder && holder.id !== contact.id) {
    if (!changes.moveUserId) {
      throw conflict('user_id_taken', 'userId', `That user ID belongs to the contact ${holder.id}. To take it from them, send \`moveUserId: true\`.`, [holder.id]);
    }
    await tx.update(emailContacts).set({ userId: null, updatedAt: new Date() }).where(eq(emailContacts.id, holder.id));
    await loseUserId(tx, holder);
  }
  if (changes.attributes) {
    const attributes = await mergedAttributes(tx, database.id, contact.attributes, changes.attributes);
    if (attributes) set.attributes = attributes;
  }
  // Capitals are no change of address, and EM-011 keeps them as last given for this contact.
  if (next && next.key === contact.addressNormalized && next.address !== contact.address) set.address = next.address;

  if (set.userId !== undefined) await loseUserId(tx, before);

  let changed = Object.keys(set).length > 0;
  if (changed) [contact] = (await tx.update(emailContacts).set({ ...set, updatedAt: new Date() }).where(eq(emailContacts.id, contact.id)).returning()) as [EmailContactRow];
  if (next && next.key !== contact.addressNormalized) {
    contact = await moveAddress(tx, database, contact, next, by.proof);
    changed = true;
  }
  if (changes.tags && (await changeTags(tx, contact, changes.tags))) changed = true;
  if (changes.tracking) {
    const { choice, consent } = changes.tracking;
    if (await chooseTracking(tx, contact, choice, { ...by.proof, placement: consent ?? by.proof.placement ?? null })) changed = true;
  }
  const subscriptions: SubscriptionAnswer[] = [];
  for (const request of changes.subscriptions ?? []) {
    const answer = await changeSubscription(tx, database, contact, request, by);
    subscriptions.push(answer.subscription);
    changed ||= answer.changed;
  }
  return { outcome: changed ? 'updated' : 'unchanged', contactId: contact.id, subscriptions };
}

/** The same changes to one contact whose row the caller holds: a bulk action. */
export const changeContact = (tx: Db, database: EmailDatabaseRow, contact: EmailContactRow, changes: { tags?: Changes['tags']; subscriptions?: (Pick<SubscriptionRequest, 'state' | 'consent'> & { list: string })[] }, by: WrittenBy): Promise<WrittenContact> =>
  change(tx, database, contact, undefined, changes, by, undefined);

type SubscriptionRequest = z.infer<typeof subscriptionRequestSchema>;

/** EM-031 to EM-033: one line of `subscriptions`, or the request of the route that changes one. */
async function changeSubscription(tx: Db, database: EmailDatabaseRow, contact: EmailContactRow, request: SubscriptionRequest & { list: string }, by: WrittenBy): Promise<{ changed: boolean; subscription: SubscriptionAnswer }> {
  const { many, confirm = false, welcome = false } = by;
  const list = await findList(tx, database.id, request.list).catch((error: unknown) => {
    if (many && error instanceof ApiError) return error;
    throw error;
  });
  if (list instanceof ApiError) return { changed: false, subscription: { listId: request.list, listKey: request.list, state: null, error: { code: list.code, message: list.message } } };
  const read = async () => (await tx.select({ state: emailSubscriptions.state }).from(emailSubscriptions).where(and(eq(emailSubscriptions.contactId, contact.id), eq(emailSubscriptions.listId, list.id))))[0]?.state ?? null;
  const before = await read();
  const proof = { ...by.proof, placement: request.consent ?? by.proof.placement ?? null };
  try {
    if (request.state === 'unsubscribed') await personLeaves(tx, { database, contact, list, proof, many });
    else if (request.state === 'removed') await takeOff(tx, { database, contact, list, proof, many });
    else await subscribe(tx, { database, contact, list, proof, consent: request.consent, askAgain: request.askAgain, many, confirm, welcome });
  } catch (error) {
    // EM-024: refused for this list, and the contact is written. Past a key's ceiling it is not, or the
    // subscription would wait for a message that never left (EM-079).
    if (!many || !(error instanceof ApiError) || error.code === 'rate_limit_exceeded') throw error;
    return { changed: false, subscription: { listId: list.id, listKey: list.key, state: before, error: { code: error.code, message: error.message } } };
  }
  const state = await read();
  return { changed: state !== before, subscription: { listId: list.id, listKey: list.key, state } };
}

/** The route that names a list and one contact, who exists already. */
export async function setSubscription(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, listId: string, who: ContactRef, request: SubscriptionRequest): Promise<Told<{ contactId: string; subscription: SubscriptionAnswer }>> {
  return forOne(ctx, async (tx) => {
    const contact = await holdContact(tx, database.id, who);
    if (!contact) throw contactNotFound();
    const { subscription } = await changeSubscription(tx, database, contact, { ...request, list: listId }, { proof: requestProof(principal), many: false });
    return { contactId: contact.id, subscription };
  });
}

/** Exactly one of the three. */
export type ContactRef = { contactId?: string | undefined; address?: string | undefined; userId?: string | undefined };
const refOf = (who: ContactRef) => (who.contactId !== undefined ? { id: who.contactId } : who.address !== undefined ? { key: readAddress(who.address).key } : { userId: who.userId! });

/** The contact a request names, held until the transaction ends. */
export async function holdContact(tx: Db, databaseId: string, who: ContactRef): Promise<EmailContactRow | null> {
  return (await lockContacts(tx, databaseId, refOf(who)))[0] ?? null;
}

/** POST /contacts/find: by address, user ID or ID, all in the body. */
export async function findContact(ctx: AppContext, database: EmailDatabaseRow, who: ContactRef): Promise<string> {
  const ref: { id?: string; key?: string; userId?: string } = refOf(who);
  const [found] = await ctx.db
    .select({ id: emailContacts.id })
    .from(emailContacts)
    .where(and(eq(emailContacts.emailDatabaseId, database.id), ref.id !== undefined ? eq(emailContacts.id, ref.id) : ref.key !== undefined ? eq(emailContacts.addressNormalized, ref.key) : eq(emailContacts.userId, ref.userId!)));
  if (!found) throw contactNotFound();
  return found.id;
}

/** EM-015. Null when the request changes nothing. */
async function mergedAttributes(tx: Db, databaseId: string, current: Attributes, patch: z.infer<typeof attributesPatchSchema>): Promise<Attributes | null> {
  if (Object.entries(patch).every(([key, value]) => (Object.hasOwn(current, key) ? current[key] === value : value === null))) return null;
  const merged = attributesSchema.safeParse(mergeAttributes(current, patch));
  if (!merged.success) {
    const message = merged.error.issues[0]!.message;
    throw apiError('validation_failed', `The contact would hold too much. ${message}`, [{ path: 'attributes', code: 'too_big', message }]);
  }
  await observeAttributes(tx, databaseId, patch);
  return merged.data;
}

/**
 * EM-015: the keys of the database, with the types seen. A key already known with its type costs one
 * indexed read; a new one is counted and added under a lock, which happens 500 times at most.
 * ponytail: a key nobody carries any more keeps its place; counting them reads every contact.
 */
async function observeAttributes(tx: Db, databaseId: string, patch: z.infer<typeof attributesPatchSchema>): Promise<void> {
  const seen = Object.entries(patch).flatMap(([key, value]) => (value === null ? [] : [{ key, type: attributeType(value) }]));
  if (seen.length === 0) return;
  const read = () => tx.select().from(emailAttributeKeys).where(and(eq(emailAttributeKeys.emailDatabaseId, databaseId), inArray(emailAttributeKeys.key, seen.map(({ key }) => key))));
  const missing = (known: Awaited<ReturnType<typeof read>>) => seen.filter(({ key, type }) => !known.find((row) => row.key === key)?.observedTypes.includes(type));
  if (missing(await read()).length === 0) return;

  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inlet.email_attribute_keys ${databaseId}`}, 0))`);
  const known = await read();
  const added = seen.filter(({ key }) => !known.some((row) => row.key === key));
  const [held] = await tx.select({ keys: count() }).from(emailAttributeKeys).where(eq(emailAttributeKeys.emailDatabaseId, databaseId));
  if (added.length > 0 && held!.keys + added.length > CONTACT_LIMITS.distinctAttributeKeys) {
    throw apiError('email_limit_reached', `An email database holds at most ${CONTACT_LIMITS.distinctAttributeKeys} different attribute keys, and this one has ${held!.keys}. ${added[0]!.key} would be a new one.`, [{ path: `attributes.${added[0]!.key}`, code: 'email_limit_reached', message: `At most ${CONTACT_LIMITS.distinctAttributeKeys} keys.` }]);
  }
  for (const { key, type } of missing(known)) {
    await tx
      .insert(emailAttributeKeys)
      .values({ emailDatabaseId: databaseId, key, observedTypes: [type] })
      .onConflictDoUpdate({ target: [emailAttributeKeys.emailDatabaseId, emailAttributeKeys.key], set: { observedTypes: sql`array_append(${emailAttributeKeys.observedTypes}, ${type})` } });
  }
}

async function changeTags(tx: Db, contact: EmailContactRow, tags: NonNullable<Changes['tags']>): Promise<boolean> {
  const rows = await tx.select().from(emailContactTags).where(eq(emailContactTags.contactId, contact.id));
  const current = new Map(rows.map((row) => [row.tagNormalized, row.tag]));
  const next = new Map(tags.set ? [] : current);
  for (const tag of tags.remove ?? []) next.delete(tagKey(tag));
  // A tag already there keeps the way it was first written.
  for (const tag of tags.set ?? tags.add ?? []) next.set(tagKey(tag), current.get(tagKey(tag)) ?? tag);
  if (next.size > CONTACT_LIMITS.tags) {
    throw apiError('validation_failed', `A contact has at most ${CONTACT_LIMITS.tags} tags, and this one would have ${next.size}.`, [{ path: 'tags', code: 'too_big', message: `At most ${CONTACT_LIMITS.tags} tags.` }]);
  }
  const gone = [...current.keys()].filter((key) => !next.has(key));
  const added = [...next].filter(([key]) => !current.has(key));
  if (gone.length > 0) await tx.delete(emailContactTags).where(and(eq(emailContactTags.contactId, contact.id), inArray(emailContactTags.tagNormalized, gone)));
  if (added.length > 0) await tx.insert(emailContactTags).values(added.map(([tagNormalized, tag]) => ({ contactId: contact.id, tagNormalized, tag, emailDatabaseId: contact.emailDatabaseId })));
  return gone.length + added.length > 0;
}

/**
 * EM-023: the contact moves to an address nobody holds, whose lock and its own row the caller has.
 * What the old address left or is suppressed for, a hard bounce apart, follows; what the new one had
 * left applies too. Lists that ask for a confirmation ask the new address. The links of confirmations sent to
 * the old one die, those that were used included: their page leads to the preferences of the present address.
 * Messages not yet sent follow, except transactional ones.
 */
async function moveAddress(tx: Db, database: EmailDatabaseRow, before: EmailContactRow, next: NormalizedAddress, proof: Proof): Promise<EmailContactRow> {
  const hash = addressHash(database, next);
  const former = [...new Set([...before.formerAddressHashes, before.addressHash])].filter((known) => known !== hash);
  const [contact] = (await tx
    .update(emailContacts)
    .set({ address: next.address, addressNormalized: next.key, addressHash: hash, formerAddressHashes: former, updatedAt: new Date() })
    .where(eq(emailContacts.id, before.id))
    .returning()) as [EmailContactRow];

  const kept = await tx
    .select()
    .from(emailSuppressions)
    .where(and(eq(emailSuppressions.emailDatabaseId, database.id), eq(emailSuppressions.addressNormalized, before.addressNormalized), isNull(emailSuppressions.liftedAt), ne(emailSuppressions.reason, 'hard_bounce')));
  await putInForce(tx, kept.map((row) => ({ ...row, address: next.address, addressNormalized: next.key, addressHash: hash, providerEntryRemovedAt: null })));
  await tx.execute(sql`
    insert into ${emailOptOuts} (email_database_id, address_hash, subject, source, created_at)
    select email_database_id, ${hash}, subject, source, created_at from ${emailOptOuts}
    where email_database_id = ${database.id} and address_hash = ${before.addressHash} and subject <> 'hard_bounce'
    on conflict do nothing`);
  await takeBackOptOuts(tx, database, contact);

  await tx.delete(emailConfirmations).where(eq(emailConfirmations.contactId, contact.id));
  await followContact(tx, contact.id, next);

  const { reason } = await optOutsOf(tx, database.id, hash);
  const toConfirm = await tx
    .select({ list: emailLists, state: emailSubscriptions.state })
    .from(emailSubscriptions)
    .innerJoin(emailLists, eq(emailLists.id, emailSubscriptions.listId))
    .where(and(eq(emailSubscriptions.contactId, contact.id), inArray(emailSubscriptions.state, ['subscribed', 'pending']), eq(emailLists.doubleOptIn, true)))
    .orderBy(emailLists.id);
  for (const { list, state } of toConfirm) {
    // EM-465: confirming another address is not joining.
    if (state === 'subscribed') await markWelcomed(tx, contact.id, list.id);
    await subscriptionChanged(tx, { database, contact, list, to: 'pending', proof });
    if (reason === null || reason === 'unsubscribed_all') await requestConfirmation(tx, { database, contact, list, proof, returning: false });
  }
  return contact;
}

// --- Many at once -----------------------------------------------------------

export const CONTACT_BATCH_MAX = 1_000;

export type BatchItem = { index: number } & ((WrittenContact & { error?: undefined }) | { outcome: 'refused'; error: { code: ErrorCode; message: string; details?: ErrorDetail[] } });

/** What a batch may ask besides: that each person who joins a list without a stated consent is asked to confirm, and that those who join are welcomed (EM-024, EM-151). */
export type BatchAsks = AskedOfMany & { confirmRecipientCount?: number | undefined };

/**
 * EM-016, EM-024: each contact succeeds or fails alone, in the order given, so the last word on an
 * address wins. By itself it sends nothing, starts nothing and changes no address.
 */
export async function upsertContacts(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, contacts: readonly unknown[], { sendConfirmations: confirm = false, sendWelcome: welcome = false, confirmRecipientCount }: BatchAsks = {}): Promise<{ results: BatchItem[]; counts: Record<ContactOutcome | 'refused', number>; automaticMessagesHeld: number }> {
  const results: BatchItem[] = [];
  let automaticMessagesHeld = 0;
  const counts = { created: 0, updated: 0, unchanged: 0, refused: 0 };
  const proof = requestProof(principal);
  const read = contacts.map((raw) => contactUpsertSchema.safeParse(raw));
  if (confirm || welcome) {
    const requests = await joining(ctx, database, read.flatMap(({ data }) => data ?? []));
    const asked = confirm ? await wouldBeAsked(ctx.db, database, requests.filter(({ agreed }) => !agreed)) : [];
    // Those who are asked are welcomed once they confirm.
    const welcomed = welcome ? await wouldBeWelcomed(ctx.db, database, requests.filter(({ agreed }) => agreed || !confirm)) : [];
    assertAsked(ctx, database, principal, { sendConfirmations: confirm, sendWelcome: welcome }, confirmRecipientCount, new Set([...asked, ...welcomed]).size, asked.length);
  }
  for (const [index, parsed] of read.entries()) {
    try {
      if (!parsed.success) {
        throw apiError('validation_failed', 'This contact is not valid.', parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code, message: issue.message })));
      }
      const { answer, automaticMessagesHeld: held } = await noted(ctx, (tx) => writeContact(tx, ctx, database, parsed.data, { proof, many: true, confirm, welcome }));
      automaticMessagesHeld += held;
      results.push({ index, ...answer });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      results.push({ index, outcome: 'refused', error: error.toBody().error });
    }
    counts[results.at(-1)!.outcome] += 1;
  }
  if (counts.created + counts.updated > 0) {
    await contactTransaction(ctx, (tx) => recordEmailActivity(tx, { databaseId: database.id, kind: 'contacts_batch', principal, details: { ...counts, ...(confirm || welcome ? { [confirm ? 'confirmations' : 'welcomes']: confirmRecipientCount } : {}) } }));
    await contactsWritten(ctx, counts.created + counts.updated);
  }
  return { results, counts, automaticMessagesHeld };
}

/** Who of a batch asks to join a list, by address. `agreed`: where they did is stated. */
async function joining(ctx: AppContext, database: EmailDatabaseRow, contacts: z.infer<typeof contactUpsertSchema>[]): Promise<{ key: string; listId: string; agreed: boolean }[]> {
  const lists = await ctx.db.select({ id: emailLists.id, key: emailLists.key }).from(emailLists).where(eq(emailLists.emailDatabaseId, database.id));
  const byUser = contacts.flatMap(({ address: given, userId }) => (given === undefined && typeof userId === 'string' ? [userId] : []));
  const known = byUser.length === 0 ? [] : await ctx.db.select({ userId: emailContacts.userId, key: emailContacts.addressNormalized }).from(emailContacts).where(and(eq(emailContacts.emailDatabaseId, database.id), inArray(emailContacts.userId, byUser)));
  return contacts.flatMap(({ address: given, userId, subscriptions = [] }) => {
    const key = given === undefined ? known.find((contact) => contact.userId === userId)?.key : normalizeAddress(given)?.key;
    return key === undefined ? [] : subscriptions.flatMap(({ list: ref, state, consent }) => {
      const list = state === 'subscribed' ? lists.find((one) => one.id === ref || one.key === ref) : undefined;
      return list ? [{ key, listId: list.id, agreed: consent !== undefined }] : [];
    });
  });
}

// --- Deletion ---------------------------------------------------------------

/**
 * EM-021: the contact, its subscriptions, consent, tags and custom events go; its messages stay in the counts without
 * its address, what they said or what the provider said of it; what had not left is skipped. Its
 * place in the audience of a sending stays too, and is nobody's (`forgetAudience`). Its
 * suppressions and opt-outs remain, so an address that left cannot be brought back by an import.
 */
export async function deleteContact(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, contactId: string): Promise<void> {
  await contactTransaction(ctx, async (tx) => {
    const [contact] = await lockContacts(tx, database.id, { id: contactId });
    if (!contact) throw contactNotFound();
    await removeContact(tx, contact);
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'contact_deleted', principal, details: { contacts: 1 } });
  });
  contactsRemoved(database.id, 1);
}

/** One contact, whose row the caller holds. A bulk deletion calls it for each, then `contactsRemoved`. `erased`: nobody is told, since the news would hold what must go (EM-146). */
export async function removeContact(tx: Db, contact: EmailContactRow, erased = false): Promise<void> {
  await forgetRecipient(tx, contact.id);
  const subscribed = await tx.select({ listId: emailSubscriptions.listId }).from(emailSubscriptions).where(and(eq(emailSubscriptions.contactId, contact.id), eq(emailSubscriptions.state, 'subscribed')));
  for (const { listId } of subscribed) countDay(tx, listId, 'removed');
  await forgetAudience(tx, contact.id);
  // No foreign key does it. Whoever reports one holds the contact, so none comes after.
  await tx.delete(emailCustomEvents).where(eq(emailCustomEvents.contactId, contact.id));
  await tx.delete(emailContacts).where(eq(emailContacts.id, contact.id));
  if (!erased) announce(tx, contact.emailDatabaseId, { event: 'contact.deleted', occurredAt: new Date(), person: personOf(contact), data: {} });
}

// --- How many a database holds (EM-007) -------------------------------------

/**
 * Counting a million rows takes a tenth of a second, so it is done once per database and process, and
 * again when the figure reaches the limit. In between, creations add to it and deletions take from
 * it; a creation that failed leaves it too high, which the next count corrects.
 * ponytail: contacts being created while the count runs can pass the limit by as many.
 */
const held = new Map<string, { contacts: number; countedAt: number }>();
const RECOUNT_MS = 10_000;

async function takePlace(tx: Db, databaseId: string, max: number): Promise<void> {
  let known = held.get(databaseId);
  if (!known || (known.contacts >= max && Date.now() - known.countedAt > RECOUNT_MS)) {
    known = { contacts: await tx.$count(emailContacts, eq(emailContacts.emailDatabaseId, databaseId)), countedAt: Date.now() };
    held.set(databaseId, known);
  }
  if (known.contacts >= max) throw apiError('email_limit_reached', `This email database holds ${max.toLocaleString('en-US')} contacts, the most this deployment allows (INLET_EMAIL_CONTACTS_MAX).`);
  known.contacts += 1;
}

/** Tells the count that contacts have gone. */
export function contactsRemoved(databaseId: string, contacts: number): void {
  const known = held.get(databaseId);
  if (known) known.contacts = Math.max(0, known.contacts - contacts);
}
