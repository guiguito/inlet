import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { NEXT_SENDING_STATE, utmOf, type HeldDetails, type HeldReason, type SegmentDefinition, type SendingDraft, type SendingState, type SendingVersion } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailAudience, emailLists, emailNewsletters, emailSegments, emailSendings, emailWaves, type EmailDatabaseRow, type EmailNewsletterRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { audienceSql } from './audience.js';
import { freezeContent, readIn, variantsOf, type FreezeInput } from './content.js';
import { sendingMoved } from './sending-notices.js';
import { forgetMessagesOf } from './states.js';

/**
 * The states of an issue or a campaign (EM-217), and the only module that writes one. A change says the states it leaves,
 * and the database decides: of two people, or a person and the runner, one succeeds and the other finds nobody to move.
 *
 * Locks: database, contacts, the sending, then its connection, its messages and their counters.
 */

export type SendingRow = typeof emailSendings.$inferSelect;
type Columns = Partial<typeof emailSendings.$inferInsert>;

/**
 * Changes a sending that is in one of these states, and in the condition `and` when there is one. Null when it is not any
 * more: read it again, and say so. A move that EM-217 does not have is a fault of the caller and throws. What was said
 * of a hold or a pause goes with it.
 */
export async function moveSending(tx: Db, id: string, from: readonly SendingState[], patch: Columns, where?: SQL): Promise<SendingRow | null> {
  const to = patch.state;
  for (const state of from) if (to !== undefined && to !== state && !NEXT_SENDING_STATE[state].includes(to)) throw new Error(`A sending cannot go from ${state} to ${to}.`);
  const [row] = await tx
    .update(emailSendings)
    .set({
      ...(to !== undefined && to !== 'held' ? { heldReason: null, heldAt: null, heldDetails: null } : {}),
      ...(to !== undefined && to !== 'paused' ? { pausedBy: null, pausedUntil: null, pausedFigures: null } : {}),
      ...patch,
      updatedAt: new Date(),
    })
    .where(and(eq(emailSendings.id, id), inArray(emailSendings.state, [...from]), where))
    .returning();
  return row ?? null;
}

const notFound = () => apiError('not_found', 'That issue or campaign does not exist.');

/** One of this database. To change it, `lock` it, after the database. */
export async function findSending(db: Db, databaseId: string, id: string, lock = false): Promise<SendingRow> {
  const query = db.select().from(emailSendings).where(and(eq(emailSendings.id, id), eq(emailSendings.emailDatabaseId, databaseId)));
  const [row] = lock ? await query.for('no key update') : await query;
  if (!row) throw notFound();
  return row;
}

/** One newsletter of this database. To change it, `lock` it, after the database. */
export async function findNewsletter(db: Db, databaseId: string, id: string, lock = false): Promise<EmailNewsletterRow> {
  const query = db.select().from(emailNewsletters).where(and(eq(emailNewsletters.id, id), eq(emailNewsletters.emailDatabaseId, databaseId)));
  const [row] = lock ? await query.for('no key update') : await query;
  if (!row) throw apiError('not_found', 'That newsletter does not exist.');
  return row;
}

export const wordOf = ({ kind }: Pick<SendingRow, 'kind'>): 'issue' | 'campaign' => (kind === 'issue' ? 'issue' : 'campaign');

/** EM-217: refused, naming the state it is in. `what` follows "it cannot". */
export const stateConflict = (sending: Pick<SendingRow, 'kind' | 'state'>, what: string) =>
  apiError('sending_state_conflict', `This ${wordOf(sending)} is ${sending.state === 'draft' ? 'a draft' : sending.state}, so it cannot ${what}.`);

// --- What may leave (EM-228) ---------------------------------------------------

/** EM-217: a hold for one of these lets what was released go on. Every other stops it, one that nobody has named yet included. */
const GOES_ON: readonly HeldReason[] = ['wave_held', 'events_missing'];

export const maySend = ({ state, heldReason }: Pick<SendingRow, 'state' | 'heldReason'>): boolean => state === 'sending' || goesOnHeld({ state, heldReason });

/** Held by nothing but its next wave: what was released goes on, and a person may release more. */
export const goesOnHeld = ({ state, heldReason }: Pick<SendingRow, 'state' | 'heldReason'>): boolean => state === 'held' && heldReason !== null && GOES_ON.includes(heldReason);
/** The same in SQL, of a row `s`. */
export const goesOnHeldSql = sql`(s.state = 'held' and coalesce(s.held_reason = any(${sql.param([...GOES_ON])}::text[]), false))`;

/** What is not over, by its partial index: a stopped one is, once its last message is canceled. */
export const openSendingsSql = sql`finished_at is null and state <> 'draft'`;

/** Of a database, the sendings whose messages the claim passes over: those that `maySend` refuses, once they may have some. */
export async function heldSendings(db: Db, databaseId: string): Promise<string[]> {
  const { rows } = await db.execute<{ id: string }>(sql`
    select s.id from email_sendings s where s.email_database_id = ${databaseId} and ${openSendingsSql} and s.audience_size is not null and not (s.state = 'sending' or ${goesOnHeldSql})`);
  return rows.map(({ id }) => id).sort();
}

// --- What an issue takes from its newsletter (EM-470, EM-474) -----------------------

/**
 * A draft as it would be sent: that of an issue with the list, the sender, the brand and the choices of its newsletter as they are now. A campaign's is as it is
 * written. Whatever checks, counts, shows or freezes what is written asks it, so that all of them see the same.
 */
export async function withNewsletter(db: Db, sending: Pick<SendingRow, 'newsletterId'>, draft: SendingDraft): Promise<SendingVersion> {
  if (sending.newsletterId === null) return draft;
  const [newsletter] = await db.select().from(emailNewsletters).where(eq(emailNewsletters.id, sending.newsletterId));
  if (!newsletter) throw notFound();
  const { listId, senderId, brandId, defaultLanguage, frequencyCap, quietHours } = newsletter;
  return { ...draft, stream: 'marketing', listId, senderId, brandId, newsletter: { defaultLanguage, frequencyCap, quietHours } };
}

/** The other way: what a person wrote of a version, as a draft holds it. That of an issue names nothing its newsletter gives. */
export function writtenOf(kind: SendingRow['kind'], { newsletter, list, ...draft }: SendingVersion): SendingDraft {
  return kind === 'issue' ? { ...draft, stream: 'marketing', listId: null, senderId: null, brandId: null } : draft;
}

/** The names of the list of a sending as they are now, for its version to keep: a rename changes nothing that leaves (EM-472). */
export async function listNames(db: Db, database: EmailDatabaseRow, listId: string | null): Promise<Pick<SendingVersion, 'list'>> {
  const [list] = listId === null ? [] : await db.select({ name: emailLists.name, translations: emailLists.translations }).from(emailLists).where(and(eq(emailLists.id, listId), eq(emailLists.emailDatabaseId, database.id)));
  if (!list) return {};
  return { list: { language: database.defaultLanguage, names: { ...Object.fromEntries(Object.entries(list.translations).map(([language, { name }]) => [language, name])), [database.defaultLanguage]: list.name } } };
}

// --- Freezing (EM-453, EM-472) ---------------------------------------------------

/** What a draft is frozen with. */
export const freezingOfSending = (sending: Pick<SendingRow, 'id' | 'kind' | 'key' | 'slug'>, draft: SendingDraft): FreezeInput => ({
  sendingKind: sending.kind, sendingId: sending.id, kind: draft.stream, senderId: draft.senderId, senderName: draft.senderName, brandId: draft.brandId,
  content: draft.content, variants: variantsOf(draft.content, draft.test), linkParams: utmOf(draft.links, campaignOf(sending)), strictest: draft.tracking ?? undefined,
});

/** The lists that rules name. `checkSegment` has turned them into IDs. */
const listsIn = (definition: SegmentDefinition): string[] => definition.groups.flatMap(({ rules }) => rules.flatMap((rule) => ('list' in rule && rule.list !== undefined ? [rule.list] : [])));

export type Frozen = Pick<SendingRow, 'version' | 'versionRevision' | 'contentVersionId' | 'stream' | 'listId' | 'segmentIds'>;

/**
 * The draft as it is, with the brand, the sender and the layout of now, for `moveSending` to write. The segments and
 * every list that the audience names, in a rule or an exclusion too, are held until the transaction ends: their deletion comes before,
 * and is refused here with its place in the draft, or after, and finds that they are used (EM-037, EM-068).
 */
export async function freezeSending(ctx: AppContext, tx: Db, database: EmailDatabaseRow, sending: SendingRow): Promise<Frozen> {
  const draft = await withNewsletter(tx, sending, sending.draft);
  const { audience } = draft;
  const segmentIds = [...new Set([...(audience.segmentId === undefined ? [] : [audience.segmentId]), ...audience.exclude.segments])].sort();
  const segments = segmentIds.length === 0 ? [] : await tx.select({ definition: emailSegments.definition }).from(emailSegments).where(and(eq(emailSegments.emailDatabaseId, database.id), inArray(emailSegments.id, segmentIds))).orderBy(emailSegments.id).for('key share');
  const listIds = [...new Set([...(draft.listId === null ? [] : [draft.listId]), ...audience.exclude.lists, ...[...(audience.rules ? [audience.rules] : []), ...segments.map(({ definition }) => definition)].flatMap(listsIn)])].sort();
  if (listIds.length > 0) await tx.select({ id: emailLists.id }).from(emailLists).where(and(eq(emailLists.emailDatabaseId, database.id), inArray(emailLists.id, listIds))).orderBy(emailLists.id).for('key share');
  // Read again now that nothing of it can go: whatever has gone is refused.
  await audienceSql(ctx, tx, database, draft, sending, new Date());
  const contentVersionId = await freezeContent(ctx, tx, readIn(database, draft), freezingOfSending(sending, draft));
  return { version: { ...draft, ...(await listNames(tx, database, draft.listId)) }, versionRevision: sending.revision, contentVersionId, stream: draft.stream, listId: draft.listId, segmentIds };
}

/** EM-606: what `utm_campaign` is when nobody chose it. */
export const campaignOf = ({ id, key, slug }: Pick<SendingRow, 'id' | 'key' | 'slug'>): string => key ?? slug ?? id;

/** Whose act makes messages of it leave, now or later: the last one's (EM-153). Not who only pauses, holds or stops it. */
export const startedBy = (principal: Principal): Pick<SendingRow, 'startedByUserId' | 'startedByCredentialId'> => {
  const { userId, credentialId } = actorOf(principal);
  return { startedByUserId: userId, startedByCredentialId: credentialId };
};

/** The same of an act that lets more of one under way leave: failures sent again, another plan, an end to a pause. A key's makes the rest its own; a person's does not take it from the key that began it, which confirming or resuming does. */
export const startedByKey = (principal: Principal): Partial<ReturnType<typeof startedBy>> => (principal.kind === 'credential' ? startedBy(principal) : {});

// --- Holding and going back --------------------------------------------------------

/** What Inlet itself found: nothing more is released until a person decides (EM-217). One whose next wave is on hold already is held for this instead, and goes back to that: not one that was held for something else since it was read, which only a person may end. Null when it is no longer as it was read. The caller holds the database, which the activity refers to. */
export async function holdSending(tx: Db, sending: SendingRow, reason: HeldReason, details: HeldDetails, where?: SQL): Promise<SendingRow | null> {
  const why = sending.heldReason === 'wave_held' ? { ...details, waveHeld: true as const } : details;
  const held = await moveSending(tx, sending.id, ['scheduled', 'sending', ...(goesOnHeld(sending) ? (['held'] as const) : [])], { state: 'held', heldReason: reason, heldAt: new Date(), heldDetails: why }, and(where, sql`${emailSendings.heldReason} is not distinct from ${sending.heldReason}`));
  if (held) await sendingMoved(tx, held, { kind: 'sending_held', principal: null, details: { reason, ...why } });
  return held;
}

/** What to keep of one that is held whatever it was doing (EM-153, section 11): what it goes back to once somebody confirms it, and the pause that it does not go back to, for them to read first. */
export const heldFrom = ({ state, heldReason, heldDetails, pausedBy, pausedUntil, pausedFigures }: SendingRow): HeldDetails => ({
  ...(heldReason === 'events_missing' ? { ...heldDetails, eventsMissing: true } : heldReason === 'key_sending_off' ? heldDetails : {}),
  ...(heldReason === 'wave_held' || pausedFigures?.waveHeld ? { waveHeld: true } : {}),
  ...(pausedBy === 'guard' ? { guard: true } : {}),
  ...(state === 'paused' && pausedBy !== null ? { paused: { by: pausedBy, until: pausedUntil?.toISOString() ?? null, figures: pausedFigures } } : {}),
});

/** EM-217, EM-605: whether one of its messages left, or may have. By the contacts it reached too, which outlive its messages (EM-142): an event may have proved it late, of a sending that had failed. `but`: messages `m` that do not count. */
export async function hasLeft(db: Db, sendingId: string, but: SQL = sql`false`): Promise<boolean> {
  const { rows } = await db.execute<{ left: boolean }>(sql`
    select exists (select 1 from email_messages m where m.sending_id = ${sendingId} and not ${but} and (m.state in ('accepted', 'delivered', 'bounced', 'unknown') or coalesce(m.accepted_at, m.delivered_at, m.bounced_at, m.repeated_at) is not null or (m.state = 'sending' and m.batch_id is not null)))
      or exists (select 1 from email_recipients where sending_id = ${sendingId}) as left`);
  return rows[0]!.left;
}

export const OVER: readonly SendingState[] = ['sent', 'stopped', 'failed'];
/** EM-477, EM-605: whoever may write it may delete it, with whatever is left of it. Said on its page too, so that this decides alone. */
export const isUnsent = async (db: Db, { id, state }: SendingRow): Promise<boolean> => ['draft', 'scheduled', 'held', 'failed'].includes(state) && !(await hasLeft(db, id));

export const alreadyLeft = (sending: SendingRow, what: string) =>
  apiError('sending_state_conflict', `Some messages of this ${wordOf(sending)} have left, or may have, so it cannot ${what}. Stop it, and send another to those it did not reach.`);

const NOT_DRAWN = {
  salt: null, audienceSize: null, heldOut: 0, testSize: 0, leftOut: {}, stagedPlace: 0, stagedAt: null, releasedPlace: 0, nextWaveAt: null,
  winner: null, winnerBy: null, winnerAt: null, guardSince: null, guardCause: null, goalUntil: null, goalFigures: null, goalRefreshedAt: null, startedAt: null, finishedAt: null,
} as const satisfies Columns;
const NOT_FROZEN = { changesId: null, version: null, versionRevision: null, contentVersionId: null, stream: null, listId: null, segmentIds: [] as string[], scheduledAt: null, scheduledLocal: null, scheduledTimezone: null, confirmedCount: null, startedByUserId: null, startedByCredentialId: null } satisfies Columns;

/**
 * Takes back who was drawn, with their messages and waves, and answers the columns to write with it: the next draw is another. Refused when one
 * has left. The caller holds the sending, so that no attempt begins meanwhile (`recordAttempt`).
 *
 * ponytail: in one transaction, a thousand messages at a time. It is rare: who is held at its time has none yet.
 */
export async function clearDraw(tx: Db, sending: SendingRow, what: string): Promise<typeof NOT_DRAWN> {
  if (sending.audienceSize !== null) {
    if (await hasLeft(tx, sending.id)) throw alreadyLeft(sending, what);
    await forgetMessagesOf(tx, sending.id);
    await tx.delete(emailWaves).where(eq(emailWaves.sendingId, sending.id));
    await tx.delete(emailAudience).where(eq(emailAudience.sendingId, sending.id));
  }
  return NOT_DRAWN;
}

/** EM-217, EM-472: what was typed stays, and nothing of what was frozen. The caller holds it. */
export const backToDraft = async (tx: Db, sending: SendingRow): Promise<SendingRow | null> =>
  moveSending(tx, sending.id, ['scheduled', 'held', 'failed'], { ...(await clearDraw(tx, sending, 'go back to being a draft')), ...NOT_FROZEN, state: 'draft' });

/** What a person reads of a problem: each failed check once. */
export const problemsOf = (error: { message: string; details?: readonly { path?: string | undefined; message: string }[] | undefined }, check: string): { check: string; message: string }[] =>
  (error.details?.length ? error.details : [{ message: error.message }]).slice(0, 20).map(({ message }) => ({ check, message }));

export const versionOf = (sending: Pick<SendingRow, 'id' | 'version'>): SendingVersion => {
  if (sending.version === null) throw new Error(`The sending ${sending.id} has no version.`);
  return sending.version;
};
