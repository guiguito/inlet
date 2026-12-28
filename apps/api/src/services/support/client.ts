import { and, asc, desc, eq, gt, isNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ANALYTICS_LIMITS, ANALYTICS_PLATFORMS, canonicalLocale, CONFIG_ATTRIBUTE_KEY_PATTERN, CONFIG_CONTEXT_LIMITS, identityUuidSchema, isId, isPlaceholderUserId, sanitizeText } from '@inlet/shared';
import { emailAddressSchema, normalizeAddress } from '@inlet/shared/email';
import { clientState, subjectFrom, SUPPORT_LIMITS, type ClientAttachment, type ClientConversation, type ClientEntry, type ClientList, type ClientRead, type NotModified } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportConversations, supportDevices, supportEntries, supportParticipants, type ReplyUndo, type SupportConversationRow, type SupportEntryRow, type SupportParticipantRow } from '../../db/schema.js';
import { payloadHash } from '../../lib/crypto.js';
import { apiError } from '../../lib/errors.js';
import { holdsNow, releaseOpening, spend, type Undo } from './client-limits.js';
import { cancelRead, followAddresses } from './deliveries.js';
import { conversationKey, isCurrent, listKey, personSees, remember, type Owner } from './live.js';
import { announceConversation, announceHeld, announceMessage } from './notices.js';
import { authorKey, blockValues, claimDevice, deviceOwner, holdDevice, newDevice, replaceSecret, type SupportProof } from './proof.js';
import { rate, ratingFacts, ratingOf, type RatingInput } from './ratings.js';
import { appendEntry, applyCause, attachmentsSql, createConversation, endOf, isFull, lockConversation, shareDatabase, toldState, unseenIn, type NewConversation } from './timeline.js';
import { blockedSql, isBlocked, refuseBlocked, trimHeld } from './triage.js';
import { stateToTell } from './undo.js';
import { queueSupportEvents, standingsOf, tellChanges } from './webhook-events.js';

/**
 * What a person does from the application (SU-030 to SU-040, SU-125): open, list, read, send, mark as read, rate.
 *
 * Everything here starts from the owner of the request (`proofOf`), and a conversation that is not
 * theirs is `conversation_not_found`, as one that does not exist: found by one query that asks for both
 * at once, before any lock, so that a stranger neither waits for it nor makes anybody wait.
 *
 * What is returned is chosen column by column, and ordered and numbered by what the person can see: the
 * time or the position of a note would tell of it as well as its text (SU-039).
 */

// --- What a client sends (sections 9.1 and 9.2) ------------------------------------------------

const short = (max: number) => z.string().overwrite(sanitizeText).max(max).nullish();
/** What is shown on one line. */
export const oneLine = (value: string) => sanitizeText(value).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
const line = (max: number) =>
  z
    .string()
    .overwrite(oneLine)
    .max(max)
    .nullish();
const A = ANALYTICS_LIMITS;

/** Section 9.2, at the bounds of UX Analytics 9.1. No address, country, page or user agent: a field that is not here is refused. */
const contextSchema = z.strictObject({
  platform: z.enum(ANALYTICS_PLATFORMS).nullish(),
  os: z.strictObject({ name: short(A.osNameMaxLength), version: short(A.osVersionMaxLength) }).nullish(),
  app: z.strictObject({ version: short(A.appVersionMaxLength), build: short(A.appBuildMaxLength), id: short(A.appIdMaxLength) }).nullish(),
  runtime: z.strictObject({ name: short(A.runtimeNameMaxLength), version: short(A.runtimeVersionMaxLength) }).nullish(),
  locale: z.string().max(A.localeMaxLength).refine((value) => canonicalLocale(value) !== null, 'A BCP 47 language tag, like en-GB.').nullish(),
  sdk: z.strictObject({ name: short(A.sdkNameMaxLength), version: short(A.sdkVersionMaxLength) }).nullish(),
});

/** Remote Config 9.2. */
export const attributesSchema = z
  .record(z.string().regex(CONFIG_ATTRIBUTE_KEY_PATTERN), z.union([z.string().overwrite(sanitizeText).max(CONFIG_CONTEXT_LIMITS.attributeValueMaxLength), z.number(), z.boolean()]))
  .refine((attributes) => Object.keys(attributes).length <= CONFIG_CONTEXT_LIMITS.attributesMax, `At most ${CONFIG_CONTEXT_LIMITS.attributesMax} attributes.`);

/** Section 9.1. A null in an optional field is its absence, as in every envelope the SDK sends. */
export const openingBodySchema = z.strictObject({
  messageId: identityUuidSchema.describe('SU-037: made by the client. The same ID with the same content returns the first result.'),
  text: z.string().overwrite(sanitizeText).min(1).max(SUPPORT_LIMITS.textMax).refine((value) => value.trim() !== '', 'Write something.'),
  subject: line(SUPPORT_LIMITS.subjectMax).describe('The first line of the text when left out.'),
  email: z.string().max(254).pipe(emailAddressSchema).transform((value) => normalizeAddress(value)!.address).nullish().describe('Typed by the person: claimed, and shown to the team as such. Replies are emailed to it where no better one is known, and it gives access to nothing.'),
  name: line(100),
  context: contextSchema.nullish(),
  attributes: attributesSchema.nullish(),
  userId: z
    .string()
    .overwrite(sanitizeText)
    .max(A.userIdMaxLength)
    .transform((value) => (isPlaceholderUserId(value) ? null : value))
    .nullish()
    .describe('SU-035: claimed, and gives access to nothing. Dropped when a user token is sent.'),
  sessionId: identityUuidSchema.nullish(),
  installationId: identityUuidSchema.nullish(),
  attachmentIds: z.array(z.string().max(64)).max(SUPPORT_LIMITS.imagesPerMessage).nullish().describe('SU-036: images uploaded within the hour by the same person.'),
});
/** What section 9.1 takes on opening only is an unknown field afterwards. */
export const messageBodySchema = openingBodySchema.omit({ subject: true, email: true, name: true });

export type ClientMessageBody = z.output<typeof messageBodySchema> & Partial<Pick<z.output<typeof openingBodySchema>, 'subject' | 'email' | 'name'>>;

// --- What a client is told (SU-039) ---------------------------------------------------------------

const POLLS = { shownSeconds: SUPPORT_LIMITS.pollShownSeconds, foregroundSeconds: SUPPORT_LIMITS.pollForegroundSeconds };
const NOT_MODIFIED: NotModified = { notModified: true, polls: POLLS };
const PAGE = 500;
/** ponytail: the latest ones only, without a page after them; a cursor of pages if somebody ever has more. */
const LISTED = 200;
const REOPEN_MS = SUPPORT_LIMITS.reopenDays * 86_400_000;

const c = supportConversations;
const p = supportParticipants;
const e = supportEntries;

const notFound = () => apiError('conversation_not_found', 'That conversation does not exist.');
/** Also what keeps a long path out of the memory of answers. */
const isConversationId = (id: string) => id.length <= 64 && isId('conversation', id);

/**
 * A requester is theirs by its device, or by a user ID that was proven: never by one that is claimed (SU-035).
 * And only once there is something for them in it: one the team opened is not there until its first reply
 * leaves, or it would announce a reply that may be taken back (SU-073, SU-082).
 */
export const isOwn = (owner: Owner) =>
  and(eq(p.supportDatabaseId, owner.databaseId), eq(p.isRequester, true), sql`(select o.last_client_position > 0 from support_conversations o where o.id = support_participants.conversation_id)`, owner.kind === 'device' ? eq(p.deviceId, owner.id) : and(eq(p.userId, owner.id), eq(p.userIdVerified, true)));

const seenColumns = {
  id: e.id,
  kind: e.kind,
  clientPosition: e.clientPosition,
  createdAt: e.createdAt,
  releasedAt: e.releasedAt,
  text: e.text,
  markdown: e.markdown,
  authorName: e.authorName,
  authorKey: e.authorKey,
  clientMessageId: e.clientMessageId,
  // Null for none: with a value here, the entry of a left join would never be absent.
  attachments: attachmentsSql,
};
type Seen = Pick<SupportEntryRow, Exclude<keyof typeof seenColumns, 'attachments'>> & { attachments: ClientAttachment[] | null };

function clientEntry(row: Seen, owner: Owner): ClientEntry {
  const reply = row.kind === 'reply';
  return {
    id: row.id,
    position: row.clientPosition!,
    kind: reply ? 'reply' : 'message',
    // A reply is of the moment it reached them, not of the one it was written.
    at: (row.releasedAt ?? row.createdAt).toISOString(),
    text: row.text!,
    markdown: reply ? row.markdown : null,
    author: reply ? (row.authorName ?? 'Support') : null,
    // Theirs only: a key's own idempotency key is the team's.
    messageId: row.authorKey === authorKey(owner) ? row.clientMessageId : null,
    attachments: row.attachments ?? [],
  };
}

/** SU-013. Asked of the state the person is told (`stateToTell`), or what they meet would tell them of a reply on its way. */
export const isClosed = (row: Pick<SupportConversationRow, 'state' | 'solvedAt'>, now: number) => row.state === 'solved' && row.solvedAt !== null && now - row.solvedAt.getTime() > REOPEN_MS;

type View = { conversation: ClientConversation; epoch: number; last: number };

/** The owner's conversations, the one that `conversationId` leads to or the latest of all. */
async function views(tx: Db, owner: Owner, now: number, conversationId?: string): Promise<View[]> {
  const blocks = await blockValues(tx, owner.databaseId, owner.id);
  const rows = await tx
    .select({
      id: c.id,
      number: c.number,
      subject: c.subject,
      state: c.state,
      stateSince: c.stateSince,
      solvedAt: c.solvedAt,
      createdAt: c.createdAt,
      continues: c.continues,
      epoch: c.clientEpoch,
      last: c.lastClientPosition,
      blocked: blockedSql(owner, blocks),
      unread: sql<number>`(select count(*)::int from support_entries r where r.conversation_id = ${c.id} and r.kind = 'reply' and r.client_position > ${p.readClientPosition} and not r.read_before_merge)`,
      leaving: sql<ReplyUndo[] | null>`(select json_agg(r.undo order by r.position desc) from support_entries r where r.conversation_id = ${c.id} and r.kind = 'reply' and r.released_at is null and r.undo is not null)`,
      unseen: unseenIn(c.id),
      facts: ratingFacts(c.id),
      entry: seenColumns,
    })
    .from(p)
    .innerJoin(c, eq(c.id, p.conversationId))
    .leftJoin(e, and(eq(e.conversationId, c.id), eq(e.clientPosition, c.lastClientPosition)))
    .where(and(isOwn(owner), conversationId === undefined ? isNull(c.mergedInto) : eq(c.id, endOf(owner.databaseId, conversationId))))
    // By what the person saw last. `last_entry_at` moves with a note.
    .orderBy(desc(sql`coalesce(${e.releasedAt}, ${e.createdAt}, ${c.createdAt})`), desc(c.number))
    .limit(LISTED);
  return rows.map(({ epoch, last, entry, blocked, leaving, unseen, facts, ...row }) => {
    const told = stateToTell(row, leaving ?? [], unseen ?? []);
    return {
      epoch,
      last,
      conversation: {
        id: row.id,
        number: row.number,
        subject: row.subject,
        state: clientState(told.state),
        writable: !blocked && !isClosed(told, now),
        createdAt: row.createdAt.toISOString(),
        unread: row.unread,
        continues: row.continues,
        lastEntry: entry && clientEntry(entry, owner),
        rating: ratingOf(facts, told, now, !blocked),
      },
    };
  });
}

async function viewOf(tx: Db, owner: Owner, now: number, conversationId: string): Promise<View> {
  const [view] = await views(tx, owner, now, conversationId);
  if (!view) throw notFound();
  return view;
}

const etagOf = (value: unknown) => payloadHash(value).slice(0, 20);

/** SU-040. The key alone owns nothing, and is told so without a query. */
export async function listOwn(ctx: AppContext, proof: SupportProof, cursor?: string): Promise<ClientList | NotModified> {
  const { owner } = proof;
  if (owner && cursor && isCurrent(listKey(owner), cursor)) return NOT_MODIFIED;
  const load = async () => {
    const conversations = owner ? (await views(ctx.db, owner, ctx.now())).map((view) => view.conversation) : [];
    const list = { canWrite: !owner || !(await isBlocked(ctx.db, owner)), unread: conversations.reduce((sum, { unread }) => sum + unread, 0), conversations };
    return { cursor: etagOf(list), value: list };
  };
  const answer = owner ? await remember(listKey(owner), load) : await load();
  return cursor === answer.cursor ? NOT_MODIFIED : { cursor: answer.cursor, polls: POLLS, ...answer.value };
}

const CURSOR = /^(\d{1,9})\.(\d{1,9})\.[\w-]+$/;

/**
 * SU-039, SU-040: the entries after the cursor, `<epoch>.<last client position>.<etag>`. The ETag is of
 * the conversation as the person sees it, whose last entry, state and unread count it covers. A cursor
 * of another epoch, or one that cannot be of this conversation, starts over (`restart`).
 */
export async function readOwn(ctx: AppContext, proof: SupportProof, conversationId: string, cursor?: string): Promise<ClientRead | NotModified> {
  const { owner } = proof;
  if (!owner || !isConversationId(conversationId)) throw notFound();
  const key = conversationKey(owner, conversationId);
  if (cursor && isCurrent(key, cursor)) return NOT_MODIFIED;
  const load = () =>
    // One state of the database for both queries: a merge between them would mix two numberings.
    ctx.db.transaction(
      async (tx) => {
        const { conversation, epoch, last } = await viewOf(tx, owner, ctx.now(), conversationId);
        const at = (position: number) => `${epoch}.${position}.${etagOf(conversation)}`;
        // Under the ID of a conversation that was merged nothing is remembered: what happens to the other is not told to that key.
        const current = { cursor: conversation.id === conversationId ? at(last) : '' };
        if (cursor === at(last)) return { ...current, value: NOT_MODIFIED };

        const [, ofEpoch, position] = CURSOR.exec(cursor ?? '') ?? [];
        const restart = Number(ofEpoch ?? -1) !== epoch || Number(position) > last;
        const rows = await tx
          .select(seenColumns)
          .from(e)
          .where(and(eq(e.conversationId, conversation.id), gt(e.clientPosition, restart ? 0 : Number(position)), lte(e.clientPosition, last)))
          .orderBy(asc(e.clientPosition))
          .limit(PAGE);
        const entries = rows.map((row) => clientEntry(row, owner));
        const end = entries.at(-1)?.position ?? last;
        const more = entries.length === PAGE && end < last;
        return { ...current, value: { cursor: at(more ? end : last), restart, polls: POLLS, conversation, entries, more } };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  return (await remember<ClientRead | NotModified>(key, load)).value;
}

// --- What a client writes ---------------------------------------------------------------------------

/**
 * One request at a time for a message ID, whoever sends it: a retry may arrive while the first attempt
 * is under way, and without a proof nothing else ties the two. The first lock of its transaction.
 */
const lockMessage = (tx: Db, databaseId: string, messageId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inlet.support.message ${databaseId} ${messageId}`}, 0))`);

/**
 * SU-037: what makes a repeat the same message. The context, the attributes and the IDs are left out: a
 * repeat may come from a later run of the application, or after signing in. So is the conversation it
 * was sent to, which may have been merged into another since. The images are compared as a set:
 * the first result keeps the order of the first request.
 */
const contentOf = (body: ClientMessageBody, opening: boolean) =>
  payloadHash({ opening, text: body.text, subject: body.subject ?? null, email: body.email ?? null, name: body.name ?? null, attachmentIds: [...new Set(body.attachmentIds)].sort() });

/** The first result of a message this owner sent already, or null. */
async function repeated(tx: Db, owner: Owner, now: number, messageId: string, hash: string): Promise<{ answer: { conversation: ClientConversation; entry: ClientEntry }; continues: string | null } | null> {
  const [row] = await tx
    .select({ ...seenColumns, conversationId: e.conversationId, hash: e.clientPayloadHash, continues: e.continues })
    .from(e)
    .where(and(eq(e.supportDatabaseId, owner.databaseId), eq(e.clientMessageId, messageId), eq(e.authorKey, authorKey(owner))));
  if (!row) return null;
  if (row.hash !== hash) throw apiError('message_id_reused', 'That messageId was used for another message. Make a new one for each message.');
  return { answer: { conversation: (await viewOf(tx, owner, now, row.conversationId)).conversation, entry: clientEntry(row, owner) }, continues: row.continues };
}

/**
 * The device whose very first answer was lost (Review Focus 1): it never used its secret, and wrote this
 * same message. Its row stays locked, so that its secret cannot be used meanwhile. Whoever repeats a
 * random ID with its whole content is the one who wrote it; anybody else learns nothing.
 *
 * It is looked for before it is locked. The lock may wait for an erasure that takes the device, and this message, written
 * as a new one then, would bring back what was erased (SU-142): it is refused.
 */
async function lostDevice(tx: Db, databaseId: string, messageId: string, hash: string): Promise<string | null> {
  const d = supportDevices;
  // A deletion of the database takes it before its devices.
  await shareDatabase(tx, databaseId);
  const [found] = await tx
    .select({ id: d.id })
    .from(d)
    // From the entry to its device, by the device's primary key. The prefix too: a user may be called as a device is.
    .innerJoin(e, eq(d.id, sql`substr(${e.authorKey}, 3)`))
    .where(and(sql`left(${e.authorKey}, 2) = 'd:'`, eq(e.supportDatabaseId, databaseId), eq(e.clientMessageId, messageId), eq(e.clientPayloadHash, hash), eq(d.supportDatabaseId, databaseId), isNull(d.lastUsedAt), isNull(d.claimedAt)))
    .limit(1);
  if (!found) return null;
  const [row] = await tx.select({ lastUsedAt: d.lastUsedAt, claimedAt: d.claimedAt }).from(d).where(eq(d.id, found.id)).for('update');
  if (!row) throw apiError('conversation_not_found', 'The conversation this message opened was deleted.');
  // Its secret was used since, so its answer was not lost.
  return row.lastUsedAt === null && row.claimedAt === null ? found.id : null;
}

type Requester = NewConversation['requester'];

/** The sessions kept of a person in one conversation (`support_participants.session_ids`), the last one first. */
export const SESSIONS_KEPT = 10;

/**
 * SU-013: what is known of the person, for the conversation that continues theirs. Of the sessions, the last one alone: the
 * earlier may be, after a merge, of an installation that this conversation will not carry, and its erasure would miss them.
 */
export const asRequester = ({ deviceId, userId, userIdVerified, email, emailCertainty, addedBy, name, installationId, sessionId }: SupportParticipantRow) =>
  ({ deviceId, userId, userIdVerified, email, emailCertainty, addedBy, name, installationId, sessionId, sessionIds: sessionId === null ? [] : [sessionId] }) satisfies Requester;

/**
 * SU-101: the new session before those the conversation has had, since an application that crashed is opened again in another one.
 * Another installation begins them anew: one erased by its ID (SU-142) is not found in a conversation that carries another, and
 * its sessions would stay there.
 */
function sessionsOf(body: ClientMessageBody, known: Pick<SupportParticipantRow, 'installationId' | 'sessionIds'>): Pick<Requester, 'sessionId' | 'sessionIds'> {
  const moved = Boolean(body.installationId && known.installationId && body.installationId !== known.installationId);
  if (!body.sessionId && !moved) return {};
  const sessionIds = [...new Set([...(body.sessionId ? [body.sessionId] : []), ...(moved ? [] : known.sessionIds)])].slice(0, SESSIONS_KEPT);
  return { sessionId: sessionIds[0] ?? null, sessionIds };
}

/**
 * What the request says of the person. A token's user ID is proven and its address and name are vouched
 * for, and those of the body are dropped. Without one, everything is claimed; the certainty goes with
 * the ID in one write, so that a claimed ID can never take the place of a proven one and be believed.
 *
 * `keepsAddress`: they wrote by email, from the address there is, and replies go to that one (SU-065).
 */
function said({ user }: SupportProof, body: ClientMessageBody, known: Pick<SupportParticipantRow, 'installationId' | 'sessionIds'> = { installationId: null, sessionIds: [] }, keepsAddress = false): Requester {
  const userId = user?.userId ?? body.userId;
  const email = keepsAddress ? null : (user?.email ?? body.email);
  const name = user?.name ?? body.name;
  return {
    ...(userId ? { userId, userIdVerified: user !== null } : {}),
    ...(email ? { email, emailCertainty: user?.email ? ('vouched' as const) : ('claimed' as const) } : {}),
    ...(name ? { name } : {}),
    ...(body.installationId ? { installationId: body.installationId } : {}),
    ...sessionsOf(body, known),
  };
}

/** SU-065: the conversation began by email, a member gave this address, or it has proven itself since. */
const keepsAddress = ({ user }: SupportProof, { source }: SupportConversationRow, { email, emailCertainty, addedBy }: SupportParticipantRow): boolean =>
  email !== null && (source === 'email' || addedBy !== null || (emailCertainty === 'verified' && user?.email?.toLowerCase() === email.toLowerCase()));

/** Who opens, and from where: the address is null unless the deployment names its trusted proxy, and is never stored (SU-042). */
type Opener = { owner: Owner; proven: boolean; secretKeyId: string | null; address: string | null; counted: Undo[] };

/**
 * A transaction whose counts stand only if it does: a message that cannot be stored, such as one whose
 * images expired, uses up neither the person's limit nor the inbox's. They are counted at once all the
 * same, or several requests at a time would pass together.
 */
async function counting<T>(ctx: AppContext, work: (tx: Db, counted: Undo[]) => Promise<T>): Promise<T> {
  const counted: Undo[] = [];
  try {
    return await ctx.db.transaction((tx) => work(tx, counted));
  } catch (error) {
    for (const undo of counted) undo();
    throw error;
  }
}

/**
 * A conversation and the message it begins with. Without a user token it may be held (SU-041), and the
 * answer is then the same as for any other, but for its images: `entry.attachments` is empty.
 */
async function begin(ctx: AppContext, tx: Db, { owner, proven, secretKeyId, address, counted }: Opener, body: ClientMessageBody, hash: string, requester: Requester, earlier?: SupportConversationRow) {
  const { limits } = ctx.env;
  counted.push(spend(ctx, listKey(owner), 'open'));
  const shared = !proven && !ctx.env.INLET_DISABLE_RATE_LIMITS;
  const now = ctx.now();
  const held = shared && holdsNow(owner.databaseId, address, limits, now);
  if (shared && !held) counted.push(() => releaseOpening(owner.databaseId, address, now));
  const opened = await createConversation(tx, owner.databaseId, {
    source: 'app',
    subject: body.subject || subjectFrom(body.text),
    language: body.context?.locale ? canonicalLocale(body.context.locale) : (earlier?.language ?? null),
    context: body.context ?? null,
    appVersion: body.context?.app?.version ?? null,
    attributes: body.attributes ?? earlier?.attributes ?? {},
    continues: earlier?.id ?? null,
    filteredReason: held ? 'held' : null,
    requester,
    limit: limits.supportConversationsMax,
  });
  await write(ctx, tx, opened.conversation, opened.requester, { owner, proven, secretKeyId }, body, hash, earlier?.id);
  await (held ? announceHeld(tx, opened.conversation) : announceConversation(tx, owner.databaseId, 'support_conversation_opened', opened.conversation.id));
  await queueSupportEvents(tx, owner.databaseId, [{ event: 'conversation.opened', conversationId: opened.conversation.id }]);
  return { id: opened.conversation.id, held };
}

const write = (ctx: AppContext, tx: Db, conversation: SupportConversationRow, requester: SupportParticipantRow, { owner, proven, secretKeyId }: Pick<Opener, 'owner' | 'proven' | 'secretKeyId'>, body: ClientMessageBody, hash: string, continues?: string) =>
  appendEntry(tx, conversation, {
    kind: 'message',
    participantId: requester.id,
    text: body.text,
    sent: { authorKey: authorKey(owner), clientMessageId: body.messageId, clientPayloadHash: hash },
    continues: continues ?? null,
    // A secret key mints tokens, and with one it would otherwise pass for the person, to the team and to its own limit (SU-151).
    ...(secretKeyId !== null && { preparedByCredentialId: secretKeyId }),
    // SU-041: one that is held keeps no image. They stay unsent, and go within the hour (`pruneUploads`).
    attachments: { ownerKey: authorKey(owner), ids: conversation.filteredReason === 'held' && !proven ? [] : (body.attachmentIds ?? []) },
    limit: ctx.env.limits.supportEntriesMax,
  });

/** The conversation after a message was written to it, under its lock: that message is the last entry the person sees. */
async function written(tx: Db, owner: Owner, now: number, conversationId: string): Promise<{ conversation: ClientConversation; entry: ClientEntry }> {
  const { conversation } = await viewOf(tx, owner, now, conversationId);
  return { conversation, entry: conversation.lastEntry! };
}

/** SU-030, SU-031. The one thing the key alone does, and then the answer holds the secret of the device it made. */
export async function openConversation(ctx: AppContext, proof: SupportProof, body: ClientMessageBody, address: string | null): Promise<{ conversation: ClientConversation; entry: ClientEntry; participantSecret: string | null }> {
  const databaseId = proof.database.id;
  const hash = contentOf(body, true);
  const now = ctx.now();
  const owners: Owner[] = proof.owner ? [proof.owner] : [];
  const touched: string[] = [''];
  let held = false;
  try {
    const answer = await counting(ctx, async (tx, counted) => {
      await lockMessage(tx, databaseId, body.messageId);
      let { owner } = proof;
      if (owner?.kind === 'device') await holdDevice(tx, owner);
      let first = owner && (await repeated(tx, owner, now, body.messageId, hash));
      let participantSecret: string | null = null;

      if (!first) {
        const lost = await lostDevice(tx, databaseId, body.messageId, hash);
        if (lost && owner) {
          // They signed in before the retry, or another tab stored its secret: a claim of the device whose secret they never received.
          owners.push(deviceOwner(databaseId, lost));
          touched.push(...(await claimDevice(tx, databaseId, lost, owner, now)));
        } else if (lost) {
          owner = deviceOwner(databaseId, lost);
          participantSecret = await replaceSecret(tx, lost);
        }
        if (lost && owner) first = await repeated(tx, owner, now, body.messageId, hash);
      }
      if (first) return { ...first.answer, participantSecret };

      if (owner) await refuseBlocked(tx, owner);
      else {
        const device = await newDevice(tx, databaseId);
        owner = deviceOwner(databaseId, device.id);
        participantSecret = device.secret;
      }
      const opened = await begin(ctx, tx, { owner, proven: proof.user !== null, secretKeyId: proof.secretKeyId, address, counted }, body, hash, { ...said(proof, body), deviceId: owner.kind === 'device' ? owner.id : null });
      held = opened.held;
      return { ...(await written(tx, owner, now, opened.id)), participantSecret };
    });
    if (held) await trimHeld(ctx, databaseId);
    return answer;
  } finally {
    for (const id of touched) personSees(owners, id);
  }
}

/** The owner's place in the conversation `conversationId` leads to, or nothing. */
async function requesterOf(tx: Db, owner: Owner, conversationId: string): Promise<SupportParticipantRow | undefined> {
  const [row] = await tx
    .select()
    .from(p)
    .where(and(isOwn(owner), eq(p.conversationId, endOf(owner.databaseId, conversationId))));
  return row;
}

/** Locks a conversation for its owner. Asked before the lock, for a stranger's sake, and after it: it may have been merged or claimed meanwhile. */
async function lockOwn(tx: Db, owner: Owner, conversationId: string): Promise<{ conversation: SupportConversationRow; requester: SupportParticipantRow }> {
  if (!(await requesterOf(tx, owner, conversationId))) throw notFound();
  const conversation = await lockConversation(tx, owner.databaseId, conversationId);
  const requester = await requesterOf(tx, owner, conversation.id);
  if (!requester) throw notFound();
  return { conversation, requester };
}

/** SU-012, SU-013, SU-005. `continues`: the conversation it was sent to, when the message had to open another. */
export async function sendMessage(ctx: AppContext, proof: SupportProof, conversationId: string, body: ClientMessageBody, address: string | null): Promise<{ conversation: ClientConversation; entry: ClientEntry; continues: string | null }> {
  const { owner, secretKeyId } = proof;
  if (!owner || !isConversationId(conversationId)) throw notFound();
  const hash = contentOf(body, false);
  const now = ctx.now();
  const touched = [conversationId];
  const proven = proof.user !== null;
  let held = false;
  try {
    const answer = await counting(ctx, async (tx, counted) => {
      await lockMessage(tx, owner.databaseId, body.messageId);
      if (owner.kind === 'device') await holdDevice(tx, owner);
      const first = await repeated(tx, owner, now, body.messageId, hash);
      // Sent again to the conversation it opened, it continues nothing.
      if (first) return { ...first.answer, continues: first.answer.conversation.id === conversationId ? null : first.continues };
      await refuseBlocked(tx, owner);

      const { conversation, requester } = await lockOwn(tx, owner, conversationId);
      touched.push(conversation.id);
      const before = await standingsOf(tx, owner.databaseId, [conversation.id]);
      if (isClosed(await toldState(tx, conversation), now) || (await isFull(tx, conversation, ctx.env.limits.supportEntriesMax))) {
        const known = asRequester(requester);
        const next = await begin(ctx, tx, { owner, proven, secretKeyId, address, counted }, body, hash, { ...known, ...said(proof, body, known, keepsAddress(proof, conversation, requester)) }, conversation);
        held = next.held;
        return { ...(await written(tx, owner, now, next.id)), continues: conversation.id };
      }

      counted.push(spend(ctx, listKey(owner), 'message'));
      const { id: entryId } = await write(ctx, tx, conversation, requester, { owner, proven, secretKeyId }, body, hash);
      await announceMessage(tx, conversation);
      await applyCause(tx, conversation, 'person_message', { kind: 'person', participantId: requester.id });
      const news = said(proof, body, requester, keepsAddress(proof, conversation, requester));
      if (Object.keys(news).length > 0) await tx.update(p).set(news).where(eq(p.id, requester.id));
      if (news.email && news.email !== requester.email) await followAddresses(tx, conversation);
      const latest = {
        ...(body.context ? { latestContext: body.context, ...(body.context.app?.version ? { appVersion: body.context.app.version } : {}) } : {}),
        ...(body.attributes ? { attributes: body.attributes } : {}),
      };
      if (Object.keys(latest).length > 0) await tx.update(c).set(latest).where(eq(c.id, conversation.id));
      await queueSupportEvents(tx, owner.databaseId, [{ event: 'message.received', conversationId: conversation.id, entryId }]);
      await tellChanges(tx, owner.databaseId, before);
      return { ...(await written(tx, owner, now, conversation.id)), continues: null };
    });
    if (held) await trimHeld(ctx, owner.databaseId);
    return answer;
  } finally {
    for (const id of touched) personSees([owner], id);
  }
}

/**
 * Up to a client position, never back, and never past what there is to see. Under the ID of a conversation
 * that was merged, the position is of a numbering that is no more, and marks nothing.
 */
export async function markRead(ctx: AppContext, proof: SupportProof, conversationId: string, position: number): Promise<void> {
  const { owner } = proof;
  if (!owner || !isConversationId(conversationId)) throw notFound();
  try {
    await ctx.db.transaction(async (tx) => {
      if (owner.kind === 'device') await holdDevice(tx, owner);
      const { conversation, requester } = await lockOwn(tx, owner, conversationId);
      if (conversation.id !== conversationId) return;
      const read = Math.min(position, conversation.lastClientPosition);
      if (read <= requester.readClientPosition) return;
      await tx.update(p).set({ readClientPosition: read }).where(eq(p.id, requester.id));
      await cancelRead(tx, conversation, read);
    });
  } finally {
    personSees([owner], conversationId);
  }
}

/**
 * SU-125, by the solution that the application showed (`rating.solution`): an answer that was given offline, or in another tab, is never taken for one about a
 * later solution. Counted as a message: each change may open the conversation and is told to the webhooks.
 */
export async function rateOwn(ctx: AppContext, proof: SupportProof, conversationId: string, input: Omit<RatingInput, 'by'>): Promise<ClientConversation> {
  const { owner } = proof;
  if (!owner || !isConversationId(conversationId)) throw notFound();
  const now = ctx.now();
  const touched = [conversationId];
  try {
    return await counting(ctx, async (tx, counted) => {
      counted.push(spend(ctx, listKey(owner), 'message'));
      if (owner.kind === 'device') await holdDevice(tx, owner);
      await refuseBlocked(tx, owner);
      const { conversation, requester } = await lockOwn(tx, owner, conversationId);
      touched.push(conversation.id);
      const before = await standingsOf(tx, owner.databaseId, [conversation.id]);
      if (!(await rate(tx, conversation, requester.id, { ...input, by: 'app' }, now))) throw apiError('rating_closed', 'Nothing is asked about that solution, or not any more. Read the conversation again: `rating` says what is.');
      await tellChanges(tx, owner.databaseId, before);
      return (await viewOf(tx, owner, now, conversation.id)).conversation;
    });
  } finally {
    for (const id of touched) personSees([owner], id);
  }
}
