import { createHmac } from 'node:crypto';
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { tagsSchema } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailActivity, emailContacts, emailSegments, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError, ApiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { recordEmailActivity } from './activity.js';
import { requestProof } from './consent.js';
import { contactFilterSchema, contactsMatching } from './contacts-read.js';
import { contactsWritten, noted } from './contacts-transaction.js';
import { changeContact, contactsRemoved, removeContact, type WrittenBy } from './contacts.js';
import { wouldBeWelcomedSql } from './list-welcome.js';
import { findList } from './lists.js';
import { boundedRead } from './segment-sql.js';
import { assertAsked, wouldBeAskedSql } from './sending-to-many.js';

/**
 * One change to many contacts (EM-022, EM-024): those selected, or all that a filter matches. The first
 * request states how many there are and changes nothing; repeated with that number, it begins. Each
 * request then writes a bounded batch, each contact in a transaction of its own, and answers a cursor
 * until none is left. A run that stops half-way is a run whose cursor was not sent back: the activity
 * shows how far it went, and sending the cursor again goes on.
 */

const BATCH = 500;
/** Those of one batch that were refused, in the answer; the rest are counted. */
const REFUSED_SHOWN = 100;

const stated = z.string().trim().min(1).max(500);
const list = z.string().min(1).max(100).describe('The ID or the key of a list.');
export const bulkActionSchema = z.discriminatedUnion('do', [
  z.strictObject({ do: z.enum(['add_tags', 'remove_tags']), tags: tagsSchema.refine((tags) => tags.length > 0, 'Give at least one tag.') }),
  z.strictObject({ do: z.literal('subscribe'), list, consent: stated.optional().describe('Where these people agreed, in your words: kept as the proof on each (EM-018). Needed unless `sendConfirmations` asks each of them.') }),
  z.strictObject({ do: z.literal('unsubscribe'), list }).describe('They asked you to leave: only they can come back.'),
  z.strictObject({ do: z.literal('take_off'), list }).describe('A correction of yours: they can be put back.'),
  z.strictObject({ do: z.literal('delete') }),
]);
export const bulkSchema = z
  .object({
    contactIds: z.array(z.string().min(1).max(64)).min(1).max(1_000).optional().describe('The contacts selected.'),
    filter: contactFilterSchema.strict().optional().describe('Or everything these filters match, as `POST /contacts/search` takes them. `{}` is every contact.'),
    action: bulkActionSchema,
    confirmContactCount: z.int().min(0).optional().describe('The number the first request answered. Without it nothing is changed.'),
    cursor: z.string().max(2_000).optional().describe('The `nextCursor` of the previous batch, with the same body.'),
    sendConfirmations: z.boolean().optional().describe('EM-024, of `subscribe`: in place of `consent`, ask each person to confirm by message. A sending to many: state its number in `confirmRecipientCount`.'),
    sendWelcome: z.boolean().optional().describe('EM-024, of `subscribe` with a `consent`: send those it subscribes the welcome message of the list, and of the lists it brings, where it is on. A sending to many too.'),
    confirmRecipientCount: z.int().min(0).optional().describe('EM-151: the `recipients` of the first request.'),
  })
  .refine((body) => (body.contactIds === undefined) !== (body.filter === undefined), 'Send `contactIds` or `filter`, one of the two.')
  .refine((body) => !body.sendConfirmations || body.action.do === 'subscribe', { path: ['sendConfirmations'], message: 'Only `subscribe` asks people to confirm.' })
  .refine((body) => !body.sendWelcome || (body.action.do === 'subscribe' && !body.sendConfirmations), { path: ['sendWelcome'], message: 'Only `subscribe` with a `consent` welcomes people. Those who are asked to confirm are welcomed once they have.' })
  .refine((body) => body.action.do !== 'subscribe' || (body.action.consent === undefined) === Boolean(body.sendConfirmations), { path: ['action', 'consent'], message: 'Say in `consent` where these people agreed, or ask each of them with `sendConfirmations`: one of the two.' });
type BulkInput = z.infer<typeof bulkSchema>;
type Action = BulkInput['action'];

/**
 * Where a run is: its entry in the activity, when it began, the last contact dealt with, how many were and
 * how many of them were refused, and a signature: the number was confirmed, by this person, for this request.
 * How many were changed is in the entry alone, since a batch asked for twice changes nobody twice.
 */
const cursorSchema = z.strictObject({
  run: z.int(),
  began: z.iso.datetime(),
  at: z.string().max(40),
  id: z.string().max(64),
  done: z.int().min(0),
  refused: z.int().min(0),
  mac: z.string(),
});
type Cursor = z.infer<typeof cursorSchema>;

export type BulkAnswer = {
  contacts: number;
  /** EM-151: with `sendConfirmations` or `sendWelcome`, those who would receive a message now. */
  recipients: number | null;
  /** False: the count was answered and nothing changed. */
  started: boolean;
  changed: number;
  unchanged: number;
  refused: number;
  refusals: { contactId: string; code: string; message: string }[];
  /** EM-153, of this batch: a key asked, and key sending was turned off since. */
  automaticMessagesHeld: number;
  nextCursor: string | null;
};

/**
 * What the request means besides its words: who asks, which list its key names and what its segment says
 * now. The number was confirmed for these, so a run does not go on with others.
 */
async function meaningOf(db: Db, database: EmailDatabaseRow, principal: Principal, { filter, action }: BulkInput) {
  // A list that is gone is refused as a whole before anything is counted, not once for each contact.
  const target = 'list' in action ? (await findList(db, database.id, action.list)).id : null;
  const list = filter?.list === undefined ? null : (await findList(db, database.id, filter.list)).id;
  const [segment] = filter?.segment === undefined ? [] : await db.select({ definition: emailSegments.definition }).from(emailSegments).where(and(eq(emailSegments.id, filter.segment), eq(emailSegments.emailDatabaseId, database.id)));
  return { target, signed: [actorOf(principal), target, list, segment?.definition ?? null] };
}

function sign(database: EmailDatabaseRow, { contactIds, filter, action, confirmContactCount, sendConfirmations, sendWelcome, confirmRecipientCount }: BulkInput, meaning: unknown, { mac: _, ...cursor }: Omit<Cursor, 'mac'> & { mac?: string }): string {
  const sorted = (fields: object | undefined) => fields && Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHmac('sha256', database.signingSecret).update(`bulk:${JSON.stringify([database.id, contactIds, sorted(filter), sorted(action), confirmContactCount, sendConfirmations, sendWelcome, confirmRecipientCount, meaning, sorted(cursor)])}`).digest('base64url');
}

const badCursor = () => apiError('validation_failed', 'The cursor is not one the previous batch of this request gave you, or its segment or list has changed since. Send the same body with it, or begin again without it and confirm the number.', [{ path: 'cursor', code: 'invalid', message: 'Pass the nextCursor of the previous batch.' }]);

function readRun(database: EmailDatabaseRow, input: BulkInput, meaning: unknown): Omit<Cursor, 'mac'> | null {
  if (input.cursor === undefined) return null;
  try {
    const { mac, ...cursor } = cursorSchema.parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')));
    if (mac === sign(database, input, meaning, cursor)) return cursor;
  } catch {
    // Not one of ours.
  }
  throw badCursor();
}

const figuresSchema = z.object({ changed: z.int(), unchanged: z.int(), refused: z.int(), finished: z.boolean() });

/** The caller has checked the role: a Creator, and for `delete` an Admin (7.2). */
export async function bulkEdit(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, input: BulkInput): Promise<BulkAnswer> {
  const { action, confirmContactCount: confirmed, sendConfirmations: confirm = false, sendWelcome: welcome = false, confirmRecipientCount } = input;
  const { target, signed } = await meaningOf(ctx.db, database, principal, input);
  let run = readRun(database, input, signed);
  const began = run ? new Date(run.began) : new Date(ctx.now());
  const matching = async (db: Db): Promise<SQL> => {
    const chosen = input.filter ? await contactsMatching(ctx, db, database, input.filter, began) : and(eq(emailContacts.emailDatabaseId, database.id), inArray(emailContacts.id, input.contactIds!))!;
    // Not a contact created since: the number confirmed did not hold it.
    return and(chosen, sql`${emailContacts.createdAt} <= ${began.toISOString()}::timestamptz`)!;
  };

  if (!run) {
    const contacts = await boundedRead(ctx, async (tx) => tx.$count(emailContacts, await matching(tx)));
    const [key, hash, listId] = [sql`${emailContacts.addressNormalized}`, sql`${emailContacts.addressHash}`, target!];
    const receives = confirm ? wouldBeAskedSql(database.id, { key, hash, listId }) : welcome ? wouldBeWelcomedSql(database.id, { hash, listId, agreed: sql`true`, alone: sql`false` }) : null;
    const recipients = receives && (await boundedRead(ctx, async (tx) => tx.$count(emailContacts, and(await matching(tx), receives))));
    const none = { contacts, recipients, started: false, changed: 0, unchanged: 0, refused: 0, refusals: [], automaticMessagesHeld: 0, nextCursor: null };
    if (confirmed === undefined) return none;
    if (confirmed !== contacts) {
      throw apiError('recipient_count_mismatch', `This now concerns ${contacts.toLocaleString('en-US')} contacts, not ${confirmed.toLocaleString('en-US')}. Nothing was changed. Check, then send \`confirmContactCount: ${contacts}\`.`, [{ path: 'confirmContactCount', code: 'recipient_count_mismatch', message: String(contacts) }]);
    }
    if (recipients !== null) assertAsked(ctx, database, principal, input, confirmRecipientCount, recipients);
    if (contacts === 0) return { ...none, started: true };
    const entry = await recordEmailActivity(ctx.db, { databaseId: database.id, kind: 'contacts_bulk', principal, ...(target ? { subjectId: target } : {}), details: { action: action.do, contacts, ...(recipients === null ? {} : { [confirm ? 'confirmations' : 'welcomes']: recipients }), changed: 0, unchanged: 0, refused: 0, finished: false } });
    run = { run: entry, began: began.toISOString(), at: '0001-01-01 00:00:00+00', id: '', done: 0, refused: 0 };
  }

  const { run: entry, at, id: afterId, done, refused: refusedBefore } = run;
  const cursorOf = (cursor: Omit<Cursor, 'mac'>) => Buffer.from(JSON.stringify({ ...cursor, mac: sign(database, input, signed, cursor) }), 'utf8').toString('base64url');
  const contacts = confirmed!;
  const recipients = confirmRecipientCount ?? null;
  const ofRun = and(eq(emailActivity.id, entry), eq(emailActivity.emailDatabaseId, database.id), eq(emailActivity.kind, 'contacts_bulk'));
  const [kept] = await ctx.db.select({ details: emailActivity.details }).from(emailActivity).where(ofRun);
  const { finished, ...final } = figuresSchema.parse(kept?.details);
  // An answer that was lost, asked for again: whoever matches by now was not in the number.
  if (finished) return { contacts, recipients, started: true, ...final, refusals: [], automaticMessagesHeld: 0, nextCursor: null };
  const rows = await boundedRead(ctx, async (tx) =>
    tx
      .select({ id: emailContacts.id, at: sql<string>`${emailContacts.createdAt}::text` })
      .from(emailContacts)
      .where(and(await matching(tx), sql`(${emailContacts.createdAt}, ${emailContacts.id}) > (${at}::timestamptz, ${afterId})`))
      .orderBy(asc(emailContacts.createdAt), asc(emailContacts.id))
      // Never more than was confirmed, whatever began to match since.
      .limit(Math.max(0, Math.min(BATCH + 1, contacts - done))),
  );
  const proof = { ...requestProof(principal), source: 'bulk' as const };
  const refusals: BulkAnswer['refusals'] = [];
  let [dealt, changed, refused, automaticMessagesHeld, more, broken] = [0, 0, 0, 0, false, true];
  /** The number changed is added to what the entry has, so that it is true whatever was asked twice or broke off. */
  const record = async () => {
    const total = sql`(${emailActivity.details} ->> 'changed')::int + ${changed}`;
    const [row] = await ctx.db
      .update(emailActivity)
      .set({ details: sql`${emailActivity.details} || jsonb_build_object('changed', ${total}, 'refused', ${refusedBefore + refused}::int, 'unchanged', greatest(0, ${done + dealt - refusedBefore - refused}::int - (${total})), 'finished', ${!more && !broken}::boolean)` })
      .where(ofRun)
      .returning({ details: emailActivity.details });
    return figuresSchema.parse(row?.details);
  };
  try {
    for (const { id } of rows) {
      more = dealt === BATCH;
      // As many as were confirmed have been changed already, by batches asked for twice.
      if (more || final.changed + changed >= contacts) break;
      try {
        const { answer: outcome, automaticMessagesHeld: held } = await noted(ctx, (tx) => applyTo(tx, database, id, action, target, { proof, many: true, confirm, welcome }));
        automaticMessagesHeld += held;
        if (outcome === 'removed') contactsRemoved(database.id, 1);
        if (outcome !== 'unchanged') changed += 1;
      } catch (error) {
        if (!(error instanceof ApiError) || error.code === 'email_database_not_found') throw error;
        refused += 1;
        if (refusals.length < REFUSED_SHOWN) refusals.push({ contactId: id, code: error.code, message: error.message });
      }
      dealt += 1;
    }
    broken = false;
  } finally {
    if (broken) await record().catch(() => undefined);
  }
  const last = rows[dealt - 1];
  const { finished: _, ...figures } = await record();
  await contactsWritten(ctx, changed);
  return { contacts, recipients, started: true, ...figures, refusals, automaticMessagesHeld, nextCursor: more && last ? cursorOf({ run: entry, began: run.began, at: last.at, id: last.id, done: done + dealt, refused: refusedBefore + refused }) : null };
}

async function applyTo(tx: Db, database: EmailDatabaseRow, contactId: string, action: Action, listId: string | null, by: WrittenBy): Promise<'changed' | 'unchanged' | 'removed'> {
  const [contact] = await tx.select().from(emailContacts).where(and(eq(emailContacts.id, contactId), eq(emailContacts.emailDatabaseId, database.id))).for('update');
  // Deleted since the batch was read.
  if (!contact) return 'unchanged';
  if (action.do === 'delete') {
    await removeContact(tx, contact);
    return 'removed';
  }
  const states = { subscribe: 'subscribed', unsubscribe: 'unsubscribed', take_off: 'removed' } as const;
  const { outcome, subscriptions } =
    'tags' in action
      ? await changeContact(tx, database, contact, { tags: action.do === 'add_tags' ? { add: action.tags } : { remove: action.tags } }, by)
      : await changeContact(tx, database, contact, { subscriptions: [{ list: listId!, state: states[action.do], ...('consent' in action && action.consent !== undefined ? { consent: action.consent } : {}) }] }, by);
  const refused = subscriptions[0]?.error;
  if (refused) throw apiError(refused.code, refused.message);
  return outcome === 'unchanged' ? 'unchanged' : 'changed';
}
