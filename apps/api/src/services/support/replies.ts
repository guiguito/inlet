import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { ApiErrorBody } from '@inlet/shared';
import { savedReplyGaps, SUPPORT_LIMITS, type ClientAttachment, type SupportCause } from '@inlet/shared/support-core';
import { replyText } from '@inlet/shared/support-markdown';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { projectCredentials, supportAttachments, supportConversations, supportDrafts, supportEntries, supportMentions, supportParticipants, supportProposals, users, type ReplySituation, type ReplyUndo, type SupportAttachmentRow, type SupportConversationRow, type SupportDatabaseRow, type SupportEntryRow } from '../../db/schema.js';
import { ApiError, apiError, errors } from '../../lib/errors.js';
import { supportDatabaseRoleOf, type Principal, type SupportDatabaseAccess } from '../access.js';
import { ATTACHMENTS_BYTES_MAX } from '../email/attachments.js';
import { invalidField } from '../email/databases.js';
import { assertReached, deliveriesSql, expectDeliveries, queueReplies, reach, refusedAlready, type DeliveryView, type Reached } from './deliveries.js';
import { forgetReply, once, takenBack, type Opened } from './idempotency.js';
import { assertKeyMayReply, countKeyReply, keysMayReply, refuseKey, uncountKeyReply } from './key-replies.js';
import { replyName, signatureOf } from './library.js';
import { startWait } from './links.js';
import { personSees } from './live.js';
import { departureNow, mayBeAssigned } from './members.js';
import { announceProposal } from './notices.js';
import { outsideAddress, refuseBlockedPerson } from './participants.js';
import { userOwner } from './proof.js';
import { appendActivity, appendDeparture, appendEntry, applyCause, attachmentsSql, attachmentView, countsSql, createConversation, departuresOf, endOf, endSnooze, handActivities, inDatabase, keepUndo, lockConversation, releaseEntry, removeReply, unseenWithout, updateConversation, type Actor, type ConversationActivityKind } from './timeline.js';
import { changing, conversationActor, deleteWhole, readersOf } from './triage.js';
import { earlier, inherits, situationColumns, situationOf, without } from './undo.js';
import { memberKey } from './uploads.js';
import { queueSupportEvents } from './webhook-events.js';

/**
 * The team's side of a conversation: replies, notes and drafts (SU-080 to SU-086).
 *
 * A reply is written at once, with its state, and reaches the person ten seconds later (Appendix B).
 * Sending, taking back and releasing each lock the conversation first, so that whichever comes second
 * finds what the first one did: a reply is taken back or released, never both.
 */

const e = supportEntries;
const preparer = alias(projectCredentials, 'prepared_by');
const UNDO_MS = SUPPORT_LIMITS.undoSeconds * 1_000;

// --- What the team is shown -------------------------------------------------------------------------

const viewColumns = {
  id: e.id,
  position: e.position,
  kind: e.kind,
  createdAt: e.createdAt,
  participantId: e.participantId,
  userId: e.userId,
  credentialId: e.credentialId,
  name: sql<string | null>`coalesce(${users.displayName}, ${projectCredentials.label}, ${supportParticipants.name})`,
  shownName: e.authorName,
  preparedByCredentialId: e.preparedByCredentialId,
  preparedByLabel: preparer.label,
  text: e.text,
  markdown: e.markdown,
  clientPosition: e.clientPosition,
  channel: e.channel,
  verdict: e.verdict,
  senderAddress: e.senderAddress,
  mailFault: e.mailFault,
  automatic: e.automatic,
  foldedReason: e.foldedReason,
  foldedText: e.foldedText,
  cc: e.cc,
  leftOut: e.leftOut,
  hasHtml: sql<boolean>`${e.htmlKey} is not null`,
  hasOriginal: sql<boolean>`exists (select 1 from email_inbound_mail o where o.id = support_entries.inbound_id and o.storage_key is not null and o.state <> 'stored')`,
  leavesAt: e.leavesAt,
  releasedAt: e.releasedAt,
  activityKind: e.activityKind,
  // SU-087: a tag is named as it is now, and one that was deleted as it was then. What a message by email did says whose it was.
  details: sql<Record<string, unknown> | null>`case when ${e.activityKind} in ('tag_added', 'tag_removed')
    then ${e.details} || coalesce((select jsonb_build_object('name', g.name) from support_tags g where g.id = ${e.details} ->> 'tagId'), '{}')
    when ${e.activityKind} in ('participant_added', 'participant_removed') then ${e.details} || jsonb_build_object('address', (select w.email from support_participants w where w.id = ${e.details} ->> 'participantId'))
    when ${e.details} ? 'entryId' then ${e.details} - 'at' - 'since' || coalesce((select jsonb_build_object('sender', w.sender_address, 'verified', w.verdict = 'verified', 'partOfConversation', w.participant_id is not null) from support_entries w where w.id = ${e.details} ->> 'entryId'), '{}')
    else ${e.details} end`,
  readBeforeMerge: e.readBeforeMerge,
  readTo: sql<number>`(select coalesce(max(r.read_client_position), 0) from support_participants r where r.conversation_id = support_entries.conversation_id and r.is_requester)`,
  mentions: sql<string[]>`array(select m.user_id from support_mentions m where m.entry_id = support_entries.id order by m.user_id)`,
  attachments: attachmentsSql,
  deliveries: deliveriesSql(),
};

/** An entry as the team sees it: never for a client, who has `ClientEntry`. */
export type EntryView = Pick<SupportEntryRow, 'id' | 'position' | 'kind' | 'createdAt' | 'text' | 'markdown' | 'preparedByCredentialId' | 'leavesAt' | 'releasedAt'> & {
  author: { kind: 'person' | 'user' | 'key' | 'inlet'; id: string | null; name: string | null };
  /** Of a message that came by email, else null. */
  email: {
    /** SU-055. */
    verified: boolean;
    /** Null: not known, or not told by the provider. */
    sender: string | null;
    /** SU-057. */
    partOfConversation: boolean;
    /** The application of the person shows it, if they have one. */
    shownToPerson: boolean;
    /** Of this message, in the words of its sender. */
    subject: string | null;
    /** SU-062. */
    automatic: boolean;
    /** SU-054: `text` is then Inlet's words. */
    fault: 'unreadable' | 'lost' | null;
    /** SU-063: why all of it is folded. */
    folded: string | null;
    /** SU-059: what it quotes, and its signature. */
    foldedText: string | null;
    cc: string[];
    /** SU-060. */
    leftOut: { name: string; reason: string }[];
    /** SU-059: it can be asked for, to be shown in a frame. */
    hasHtml: boolean;
    /** SU-140: an Admin can download it. */
    hasOriginal: boolean;
  } | null;
  /** Of the key that proposed a reply (SU-152), or that added a message on the person's behalf (SU-074). */
  preparedByLabel: string | null;
  /** Of a reply: the name the person sees (SU-083). */
  shownName: string | null;
  /** Of a reply. */
  status: 'leaving' | 'sent' | 'read' | null;
  /** Of a reply: how it stands by email with each it is sent to. Empty: the application alone shows it. */
  deliveries: DeliveryView[];
  activity: { kind: string; details: Record<string, unknown> } | null;
  mentions: string[];
  attachments: ClientAttachment[];
};

/** The latest entries of a conversation that meet `where`, in their order. */
export async function entryViews(db: Db, conversationId: string, where: SQL | undefined, limit: number): Promise<EntryView[]> {
  const rows = await db
    .select(viewColumns)
    .from(e)
    .leftJoin(users, eq(users.id, e.userId))
    .leftJoin(projectCredentials, eq(projectCredentials.id, e.credentialId))
    .leftJoin(preparer, eq(preparer.id, e.preparedByCredentialId))
    .leftJoin(supportParticipants, eq(supportParticipants.id, e.participantId))
    .where(and(eq(e.conversationId, conversationId), where))
    .orderBy(desc(e.position))
    .limit(limit);
  return rows.reverse().map(({ participantId, userId, credentialId, name, clientPosition, readTo, readBeforeMerge, activityKind, details, channel, verdict, senderAddress, mailFault, automatic, foldedReason, foldedText, cc, leftOut, hasHtml, hasOriginal, attachments, ...row }) => ({
    ...row,
    attachments: attachments ?? [],
    // By its address, whoever is not part of it: the name they chose may be somebody else's. The same of what an unproven message did: it was neither the person nor Inlet.
    author: details && 'entryId' in details ? { kind: 'person', id: null, name: (details.sender as string | null | undefined) ?? 'Unknown sender' } : { kind: participantId || row.kind === 'message' ? 'person' : userId ? 'user' : credentialId ? 'key' : 'inlet', id: participantId ?? userId ?? credentialId, name: participantId || row.kind !== 'message' ? name : (senderAddress ?? 'Unknown sender') },
    email:
      row.kind !== 'message' || channel !== 'email'
        ? null
        : { verified: verdict === 'verified', sender: senderAddress, subject: (details?.subject as string | undefined) ?? null, partOfConversation: participantId !== null, shownToPerson: clientPosition !== null, automatic, fault: mailFault, folded: foldedReason, foldedText, cc: cc ?? [], leftOut: leftOut ?? [], hasHtml, hasOriginal },
    status: row.kind !== 'reply' ? null : clientPosition === null ? 'leaving' : clientPosition <= readTo || readBeforeMerge ? 'read' : 'sent',
    activity: activityKind === null ? null : { kind: activityKind, details: details ?? {} },
  }));
}

const viewOf = async (tx: Db, entry: SupportEntryRow): Promise<EntryView> => (await entryViews(tx, entry.conversationId, eq(e.id, entry.id), 1))[0]!;

// --- What replies and notes share ---------------------------------------------------------------------

type TeamText = { markdown: string; attachmentIds: string[] };

/** Before anything is locked: what is written must say something, whatever its marks. */
export function plainText({ markdown, attachmentIds }: TeamText): string {
  if (markdown.length > SUPPORT_LIMITS.replyMax) throw invalidField('markdown', `Write at most ${SUPPORT_LIMITS.replyMax.toLocaleString('en-US')} characters.`);
  if (attachmentIds.length > SUPPORT_LIMITS.imagesPerReply) throw invalidField('attachmentIds', `Attach at most ${SUPPORT_LIMITS.imagesPerReply} files.`);
  const text = replyText(markdown);
  if (text.trim() === '') throw invalidField('markdown', 'Write something.');
  return text;
}

/**
 * SU-081: by what is stored, once the entry holds them, and as much as an email may carry, since a reply may leave by one. `imagesAlone`: it reaches
 * the person in the application and no other way, which shows images.
 */
async function requireFilesFit(tx: Db, entryId: string, imagesAlone: boolean): Promise<void> {
  const a = supportAttachments;
  const [row] = await tx.select({ bytes: sql<number>`coalesce(sum(${a.bytes}), 0)::float8`, others: sql<number>`(count(*) filter (where ${a.width} = 0))::int` }).from(a).where(eq(a.entryId, entryId));
  if (row!.bytes > ATTACHMENTS_BYTES_MAX) throw invalidField('attachmentIds', 'The files weigh more than 10 MB together. Attach fewer.');
  if (imagesAlone && row!.others > 0) throw invalidField('attachmentIds', 'This reply reaches the person in the application alone, which shows images: PNG, JPEG or WebP. Other files go by email.');
}

/** Whose uploads they are (`memberKey`): this member's or this key's. */
export const teamOwner = (principal: Principal): string => (principal.kind === 'user' ? principal.userId : principal.credential.id);
const authorOf = (principal: Principal) => (principal.kind === 'user' ? { kind: 'user' as const, id: principal.userId } : { kind: 'key' as const, id: principal.credential.id });
const isAuthor = (principal: Principal, entry: Pick<SupportEntryRow, 'userId' | 'credentialId'>) => (principal.kind === 'user' ? entry.userId === principal.userId : entry.credentialId === principal.credential.id);

/** One's own unsent text of that kind has been sent. The other kind stays: it was not. */
async function clearDraft(tx: Db, principal: Principal, conversationId: string, kind: 'reply' | 'note'): Promise<void> {
  const d = supportDrafts;
  if (principal.kind === 'user') await tx.delete(d).where(and(eq(d.conversationId, conversationId), eq(d.userId, principal.userId), eq(d.kind, kind)));
}

// --- Replies (SU-082) -----------------------------------------------------------------------------------

export type ReplyInput = { markdown: string; attachmentIds: string[]; then: 'wait' | 'solve' | 'open'; lastSeen: number; assign: boolean };

const CAUSES = { wait: 'reply', solve: 'reply_and_solve', open: 'reply_and_open' } as const satisfies Record<ReplyInput['then'], SupportCause>;

/** The entries a refusal shows. More are read in the conversation. */
const CHANGES_SHOWN = 50;

/** SU-082. Its details are the entries themselves, and the conversation they are in now. */
export class ConversationChanged extends ApiError {
  constructor(
    /** `before`: where earlier ones that are not shown can be read. */
    private readonly changes: { conversationId: string; before: number | null; entries: EntryView[] },
    message = 'Something was written in this conversation since you last looked. Read it, then send again or change your reply.',
  ) {
    super('conversation_changed', message);
  }
  override toBody(): ApiErrorBody {
    return { error: { code: this.code, message: this.message, details: this.changes as never } };
  }
}

/** SU-058, SU-065, SU-032. A merge moves every position, and is met by that. */
const CHANGES_WHOM: ConversationActivityKind[] = ['participant_added', 'participant_removed', 'address_changed', 'attached'];

/** One's own entries count too, or a second press, or a retry after a lost answer, would send a reply twice (section 10). Activities do not, since nobody answers them, except those that change whom a reply reaches: it must not leave to an address that its author was not shown. Of a conversation merged since, the position is of another numbering, and says nothing. */
async function requireSeen(tx: Db, conversation: SupportConversationRow, asked: string, lastSeen: number): Promise<void> {
  const merged = conversation.id !== asked;
  const entries = await entryViews(tx, conversation.id, and(merged ? undefined : gt(e.position, lastSeen), or(ne(e.kind, 'activity'), inArray(e.activityKind, CHANGES_WHOM))), CHANGES_SHOWN + 1);
  const shown = entries.slice(-CHANGES_SHOWN);
  const before = entries.length > shown.length ? shown[0]!.position : null;
  if (!merged && entries.length === 0) return;
  const words = !merged && entries.every(({ kind }) => kind === 'activity') ? ['Whom a reply reaches was changed in this conversation since you last looked. Look at who receives it now, then send it again.'] : [];
  throw new ConversationChanged({ conversationId: conversation.id, before, entries: shown }, ...words);
}

/** Before anything is locked: a reply says something, and has no value left to fill in (SU-086). */
function readyText(input: TeamText): string {
  const text = plainText(input);
  const gaps = savedReplyGaps(input.markdown);
  if (gaps.length > 0) throw invalidField('markdown', `Fill in ${gaps.map((name) => `{{${name}}}`).join(', ')} before sending.`);
  return text;
}

/** SU-014: asked again, since it may assign them the conversation, and they may be leaving at this moment. Before any other lock. */
async function requireReplier(tx: Db, database: SupportDatabaseRow, principal: Principal): Promise<void> {
  if (principal.kind === 'user' && !(await mayBeAssigned(tx, database, principal.userId))) throw errors.forbidden('You can no longer reply in this support database.');
}

/** Appendix B, steps 1 and 2: the entry, whom it is to be emailed to, and all that a reply does to its conversation, under its lock. A key takes no conversation (SU-014). */
async function writeReply(ctx: AppContext, tx: Db, database: SupportDatabaseRow, principal: Principal, conversation: SupportConversationRow, input: Omit<ReplyInput, 'lastSeen'> & { text: string }, reached: Reached, preparedBy?: string): Promise<SupportEntryRow> {
  if (principal.kind === 'credential') await assertKeyMayReply(ctx, tx, { database }, conversation);
  const assign = input.assign && principal.kind === 'user';
  const actor = conversationActor(principal);
  const before = situationOf(conversation);
  const entry = await appendEntry(tx, conversation, {
    kind: 'reply',
    author: authorOf(principal),
    // SU-083: copied, so that what was sent keeps it when they change it.
    authorName: await replyName(tx, database, principal),
    signature: await signatureOf(tx, database.id, principal),
    text: input.text,
    markdown: input.markdown,
    preparedByCredentialId: preparedBy ?? null,
    leavesAt: new Date(ctx.now() + UNDO_MS),
    attachments: { ownerKey: memberKey(teamOwner(principal)), ids: input.attachmentIds },
    limit: ctx.env.limits.supportEntriesMax,
  });
  if (principal.kind === 'credential') await countKeyReply(ctx, tx, database.id, entry.id);
  const { app, email } = reached.participants.find(({ participantId }) => participantId === reached.requester.id)!;
  await requireFilesFit(tx, entry.id, app && (email === null || email.suppressed !== null));
  await expectDeliveries(ctx, tx, reached, entry, principal);
  await updateConversation(tx, conversation, { awaitingSince: null });
  await applyCause(tx, conversation, CAUSES[input.then], actor);
  if (assign && conversation.assigneeId === null) {
    await updateConversation(tx, conversation, { assigneeId: principal.userId });
    await appendActivity(tx, conversation, actor, 'assigned', { from: null, to: principal.userId });
  }
  const written = await tx.select({ id: e.id }).from(e).where(and(eq(e.conversationId, conversation.id), gt(e.position, entry.position)));
  await keepUndo(tx, entry.id, { conversationId: conversation.id, before, after: situationOf(conversation), activities: written.map(({ id }) => id), assign });
  await clearDraft(tx, principal, conversation.id, 'reply');
  return entry;
}

/**
 * Appendix B, steps 1 and 2. `preparedBy` is the key whose proposal it is (SU-150), and `take` takes that
 * proposal under the lock, or refuses. A key sends its own only where an Admin lets it (SU-151).
 *
 * With an idempotency key, the first result is answered as it is by now, and nothing is sent again: an author whose
 * answer was lost asks once more. One that was taken back meanwhile is not sent again (`already_taken_back`).
 *
 * One to a filtered conversation is refused: bringing it back is a decision of its own, which needs room
 * (SU-005) and makes it `new`, and taking the reply back would have to undo it.
 */
export async function sendReply(
  ctx: AppContext,
  { database }: SupportDatabaseAccess,
  principal: Principal,
  conversationId: string,
  input: ReplyInput,
  { idempotencyKey = null, request = replyRequest(principal, conversationId, input), preparedBy, take }: { idempotencyKey?: string | null; request?: object; preparedBy?: string | undefined; take?: (tx: Db, conversation: SupportConversationRow) => Promise<void> } = {},
): Promise<EntryView> {
  refuseKey(database, principal);
  const text = readyText(input);
  let id: string | null = null;
  try {
    const { entryId } = await once(ctx, database, idempotencyKey, request, async (tx) => {
      const conversation = await lockConversation(tx, database.id, conversationId);
      id = conversation.id;
      await requireSeen(tx, conversation, conversationId, input.lastSeen);
      if (conversation.filteredReason) throw invalidField('conversationId', 'This conversation is in Filtered. Bring it back to the inbox, then reply.');
      const reached = await reach(tx, conversation);
      assertReached(reached);
      await take?.(tx, conversation);
      const entry = await writeReply(ctx, tx, database, principal, conversation, { ...input, text }, reached, preparedBy);
      return { conversationId: id, number: conversation.number, entryId: entry.id, continues: null };
    }, (tx) => requireReplier(tx, database, principal));
    return await replyView(ctx.db, entryId);
  } finally {
    if (id !== null) personSees(await readersOf(ctx.db, database.id, [id]), id);
  }
}

/** What one key stands for: this member, this conversation, these words. */
const replyRequest = (principal: Principal, conversationId: string, input: ReplyInput) => ({ reply: conversationId, by: teamOwner(principal), ...input });

/** A reply as it is by now, in whatever conversation a merge has put it (SU-017). */
export async function replyView(db: Db, entryId: string): Promise<EntryView> {
  const [entry] = await db.select({ conversationId: e.conversationId }).from(e).where(eq(e.id, entryId));
  const [view] = entry ? await entryViews(db, entry.conversationId, eq(e.id, entryId), 1) : [];
  if (!view) throw takenBack();
  return view;
}

/**
 * SU-073: to a verified user ID, who finds it in the application once its first entry, a reply, has left. Until
 * then no client is told that it exists (`isOwn`). Or to an address, by email: a member gives it, and that a key does vouches for it.
 */
export async function startConversation(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, input: { userId?: string | undefined; email?: string | undefined; subject: string; markdown: string; assign: boolean }, idempotencyKey: string | null = null): Promise<Opened> {
  refuseKey(database, principal, 'write to people');
  const { userId, email, subject, markdown, assign } = input;
  const reply = { markdown, assign, attachmentIds: [], then: 'wait' as const, text: readyText({ markdown, attachmentIds: [] }) };
  let id = '';
  try {
    return await once(ctx, database, idempotencyKey, { start: input, by: teamOwner(principal) }, async (tx) => {
      const address = email === undefined ? null : (await outsideAddress(tx, database.id, email)).address;
      await refuseBlockedPerson(tx, database.id, userId === undefined ? [] : [userOwner(database.id, userId)], address);
      const requester = {
        ...(userId !== undefined && { userId, userIdVerified: true }),
        ...(address !== null && { email: address, ...(principal.kind === 'user' ? { emailCertainty: 'claimed' as const, addedBy: principal.userId } : { emailCertainty: 'vouched' as const }) }),
      };
      const { conversation } = await createConversation(tx, database.id, { source: 'team', subject, requester, limit: ctx.env.limits.supportConversationsMax });
      id = conversation.id;
      const reached = await reach(tx, conversation);
      assertReached(reached);
      const entry = await writeReply(ctx, tx, database, principal, conversation, reply, reached);
      return { conversationId: id, number: conversation.number, entryId: entry.id, continues: null };
    }, (tx) => requireReplier(tx, database, principal));
  } finally {
    if (userId !== undefined) personSees([userOwner(database.id, userId)], id);
  }
}

type SentReply = Pick<SupportEntryRow, 'id' | 'position' | 'userId' | 'credentialId' | 'releasedAt'> & { undo: ReplyUndo | null };

/**
 * The conversation, and what the replies `later` than this one would restore, as if this one had never
 * been. What the next one did not change because this one had, it has done now: the same state, and
 * taking a conversation that nobody has (SU-014), if they are among the `heirs`. Whoever may no longer
 * reply is given back a solved conversation only. Returns the activities that stay.
 */
async function handOver(tx: Db, conversation: SupportConversationRow, reply: SentReply & { undo: ReplyUndo }, later: SentReply[], heirs: Set<string>): Promise<string[]> {
  const { undo } = reply;
  const others = later.flatMap((one) => (one.undo?.conversationId === conversation.id ? [{ ...one, undo: one.undo }] : []));
  const next = others[0];
  const wrote = (await tx.$count(e, and(eq(e.conversationId, conversation.id), eq(e.kind, 'message'), countsSql('support_entries'), gt(e.position, reply.position)))) > 0;
  // One sent in a conversation that was merged since answered nothing here.
  const since = { answered: others.length > 0, inherited: next !== undefined && inherits(next.undo, undo), wrote };
  if (!since.inherited) await unseenWithout(tx, conversation.id, undo);

  const now = without(situationOf(conversation), undo, since);
  // SU-015: the wait begins again, unless the link was removed meanwhile.
  if (now.snoozedGroup && now.snoozedGroup !== conversation.snoozedGroup && !(await startWait(tx, conversation.id, now.snoozedGroup))) now.snoozedGroup = null;
  const reason = now.state !== 'solved' && now.assigneeId !== null ? await departureNow(tx, conversation.supportDatabaseId, now.assigneeId) : null;
  const departed = reason && now.assigneeId;
  const nobodys = (of: ReplySituation): ReplySituation => (departed && of.state !== 'solved' && of.assigneeId === departed ? { ...of, assigneeId: null } : of);
  const took = undo.after.assigneeId !== undo.before.assigneeId && conversation.assigneeId === undo.after.assigneeId && nobodys(now).assigneeId === null;
  const heir = took ? others.find((one) => one.undo.assign && one.userId !== null && heirs.has(one.userId)) : undefined;

  const made = next && since.inherited ? await handActivities(tx, undo.activities, ['state_changed', 'snooze_ended'], next) : [];
  const taken = heir ? await handActivities(tx, undo.activities, ['assigned'], heir, { from: null, to: heir.userId }) : [];
  // The reply had opened it, and taken it from them, or it was solved by the reply when they left.
  const departures = departed ? await departuresOf(tx, undo.activities) : [];
  await updateConversation(tx, conversation, { ...situationColumns(nobodys(now)), ...(heir && { assigneeId: heir.userId }) });
  if (departed && departures.length === 0) await appendDeparture(tx, conversation, departed, reason);
  for (const one of others) {
    const before = nobodys(without(one.undo.before, undo, { ...since, answered: one !== next }));
    const after = nobodys(without(one.undo.after, undo, since));
    if (one === heir) after.assigneeId = heir.userId;
    await keepUndo(tx, one.id, { ...one.undo, before, after, activities: [...one.undo.activities, ...(one === next ? [...made, ...departures] : []), ...(one === heir ? taken : [])] });
  }
  return [...made, ...taken, ...departures];
}

/** SU-014: the authors of the replies on their way, one of whom may take the conversation. Held until the end, before the conversation is locked: one who replies after this look is not among them. */
async function heirsOf(tx: Db, database: SupportDatabaseRow, conversationId: string): Promise<Set<string>> {
  const rows = await tx.selectDistinct({ userId: e.userId }).from(e).where(and(eq(e.conversationId, endOf(database.id, conversationId)), eq(e.kind, 'reply'), isNull(e.releasedAt), isNotNull(e.userId))).orderBy(asc(e.userId));
  const heirs = new Set<string>();
  for (const { userId } of rows) if (await mayBeAssigned(tx, database, userId!)) heirs.add(userId!);
  return heirs;
}

const replyColumns = { id: e.id, position: e.position, userId: e.userId, credentialId: e.credentialId, releasedAt: e.releasedAt, createdAt: e.createdAt, markdown: e.markdown, undo: e.undo };
const isReplyOf = (conversation: SupportConversationRow) => and(eq(e.conversationId, conversation.id), eq(e.kind, 'reply'));
type LeavingReply = Pick<SupportEntryRow, keyof typeof replyColumns> & { undo: ReplyUndo };

const taken = () => apiError('not_found', 'That reply does not exist, or was taken back.');

/** SU-082: by its author, while it is on its way. */
function requireTakable(principal: Principal, reply: Pick<SupportEntryRow, keyof typeof replyColumns> | undefined): LeavingReply {
  if (!reply) throw taken();
  if (!isAuthor(principal, reply)) throw errors.forbidden('Only who sent a reply can take it back.');
  if (reply.releasedAt || !reply.undo) throw apiError('reply_already_sent', 'That reply has left, and can no longer be taken back.');
  return { ...reply, undo: reply.undo };
}

const shownImages = (images: SupportAttachmentRow[]): ClientAttachment[] => images.map(attachmentView);

/** The conversation as if a reply on its way had never been, and its images its author's again, which are returned. */
async function takeBack(tx: Db, conversation: SupportConversationRow, reply: LeavingReply, actor: Actor, heirs: Set<string>): Promise<ClientAttachment[]> {
  const { undo } = reply;
  const later = await tx.select(replyColumns).from(e).where(and(isReplyOf(conversation), gt(e.position, reply.position))).orderBy(asc(e.position));
  const inPlace = undo.conversationId === conversation.id;
  const handed = inPlace ? await handOver(tx, conversation, reply, later, heirs) : [];
  const images = await removeReply(tx, conversation, reply.id, undo.activities.filter((id) => !handed.includes(id)));
  await uncountKeyReply(tx, reply.id);
  await forgetReply(tx, undo.conversationId, reply.id);
  if (!inPlace && later.length === 0 && undo.before.awaitingSince !== null) {
    // Merged since (SU-017): what it was is of another conversation, but the person waits again, in this one.
    const wait = earlier(undo.before.awaitingSince, situationOf(conversation).awaitingSince)!;
    if (conversation.state !== 'new') await applyCause(tx, conversation, 'merged_for_team', actor);
    await endSnooze(tx, conversation, actor);
    await updateConversation(tx, conversation, { awaitingSince: new Date(wait) });
  }
  return shownImages(images);
}

/**
 * SU-073: a conversation the team opened, with nothing in it but this reply, goes with it. Null when it is not
 * one, or when somebody has written in it since: then the reply alone is taken back.
 */
async function undoOpening(ctx: AppContext, databaseId: string, principal: Principal, conversationId: string, entryId: string): Promise<{ markdown: string; attachments: ClientAttachment[] } | null> {
  const c = supportConversations;
  // Without a lock: a deletion makes every merge and claim of the database wait, and most replies open nothing.
  if ((await ctx.db.$count(c, and(eq(c.id, conversationId), eq(c.supportDatabaseId, databaseId), eq(c.source, 'team')))) === 0) return null;
  const back: { markdown: string; attachments: ClientAttachment[] }[] = [];
  await deleteWhole(ctx, databaseId, conversationId, async (tx, conversation) => {
    const written = await tx.select({ kind: e.kind, ...replyColumns }).from(e).where(and(eq(e.conversationId, conversation.id), ne(e.kind, 'activity'))).limit(2);
    if (written.length !== 1 || written[0]!.kind !== 'reply' || written[0]!.id !== entryId) return false;
    const reply = requireTakable(principal, written[0]);
    // Somebody's work, which would be lost with it.
    if ((await tx.$count(supportProposals, eq(supportProposals.conversationId, conversation.id))) > 0) return false;
    // Before the rows go: the images are their author's, and not to be deleted with them.
    const images = await removeReply(tx, conversation, reply.id, []);
    await uncountKeyReply(tx, reply.id);
    back.push({ markdown: reply.markdown!, attachments: shownImages(images) });
    return true;
  });
  return back[0] ?? null;
}

/**
 * SU-082: by its author, until it is released, even when that comes late. The entry goes with its
 * activities, and the conversation is as if it had never been. The text is returned and is a draft again,
 * unless another was begun; the images are unused uploads of their author again. A key takes its own back
 * whatever the setting: nobody is written to. One that was proposed is a draft, and no proposal again.
 */
export async function undoReply(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, conversationId: string, entryId: string): Promise<{ markdown: string; attachments: ClientAttachment[] }> {
  const opening = await undoOpening(ctx, database.id, principal, conversationId, entryId);
  if (opening) return opening;
  let heirs = new Set<string>();
  return changing(ctx, database.id, conversationId, async (tx, conversation) => {
    const [found] = await tx.select(replyColumns).from(e).where(and(isReplyOf(conversation), eq(e.id, entryId)));
    const reply = requireTakable(principal, found);
    const attachments = await takeBack(tx, conversation, reply, conversationActor(principal), heirs);
    if (principal.kind === 'user') await tx.insert(supportDrafts).values({ conversationId: conversation.id, userId: principal.userId, kind: 'reply', markdown: reply.markdown! }).onConflictDoNothing();
    return { markdown: reply.markdown!, attachments };
  }, async (tx) => {
    heirs = await heirsOf(tx, database, conversationId);
  });
}

/**
 * SU-151: key replies were turned off while this one was on its way. It does not leave: whoever turns them off
 * does so because a key says what it should not, and ten seconds are what is left to stop it. It is taken back,
 * and what it said is proposed, for a member to judge, unless something was proposed after it.
 *
 * Nobody inherits the conversation from it: a key takes none.
 */
async function holdBack(tx: Db, conversation: SupportConversationRow, entryId: string): Promise<void> {
  // Read here: taking back the one before may have changed what this one restores.
  const [reply] = await tx.select(replyColumns).from(e).where(eq(e.id, entryId));
  if (!reply?.undo) return;
  await takeBack(tx, conversation, { ...reply, undo: reply.undo }, { kind: 'inlet' }, new Set());
  const q = supportProposals;
  const values = { markdown: reply.markdown!, reason: 'Key replies were turned off before this reply left.', userId: null, credentialId: reply.credentialId, lastSeen: reply.position, createdAt: reply.createdAt };
  await tx.insert(q).values({ conversationId: conversation.id, ...values }).onConflictDoUpdate({ target: q.conversationId, set: values, setWhere: lt(q.createdAt, reply.createdAt) });
  await announceProposal(tx, conversation);
}

/** ponytail: this many conversations a pass, one after the other; the next pass is a second later. */
const RELEASE_BATCH = 500;

/**
 * Appendix B, step 3: every reply whose ten seconds are over, a conversation at a time and in the order
 * they were sent. Whatever happened to the conversation meanwhile, short of its deletion, what was sent and
 * not taken back leaves: a block lets people read, and to be filtered is never told to them. Only what a key
 * sent asks again whether keys may (`holdBack`). Then each is put in the email queue for whom it is to be emailed to. Returns how many left.
 */
export async function releaseDueReplies(ctx: AppContext, now: number = ctx.now()): Promise<number> {
  const at = new Date(now);
  const isDue = and(eq(e.kind, 'reply'), isNull(e.releasedAt), lte(e.leavesAt, at));
  const due = await ctx.db
    .select({ databaseId: e.supportDatabaseId, conversationId: e.conversationId })
    .from(e)
    .where(isDue)
    .groupBy(e.supportDatabaseId, e.conversationId)
    .orderBy(asc(sql`min(${e.leavesAt})`))
    .limit(RELEASE_BATCH);
  let released = 0;
  for (const { databaseId, conversationId } of due) {
    try {
      released += await changing(ctx, databaseId, conversationId, async (tx, conversation) => {
        const replies = await tx.select({ id: e.id, credentialId: e.credentialId }).from(e).where(and(isDue, eq(e.conversationId, conversation.id))).orderBy(asc(e.position));
        const mayLeave = !replies.some(({ credentialId }) => credentialId !== null) || (await keysMayReply(tx, databaseId));
        const [held, leaving] = [replies.filter(({ credentialId }) => !mayLeave && credentialId !== null), replies.filter(({ credentialId }) => mayLeave || credentialId === null)];
        for (const { id } of held) await holdBack(tx, conversation, id);
        for (const { id } of leaving) await releaseEntry(tx, conversation, id, at);
        if (leaving.length > 0) await updateConversation(tx, conversation, { firstRepliedAt: conversation.firstRepliedAt ?? at, lastRepliedAt: at });
        await queueSupportEvents(tx, databaseId, [
          ...leaving.map(({ id }) => ({ event: 'reply.sent' as const, conversationId: conversation.id, entryId: id })),
          // Known since it was written, and told now that it cannot be taken back. Any other is told where it is found (delivery-news.ts).
          ...(await refusedAlready(tx, leaving.map(({ id }) => id))).map((one) => ({ event: 'reply.failed' as const, conversationId: conversation.id, ...one })),
        ]);
        return leaving.length;
      });
    } catch (error) {
      // One that was deleted at this moment, or that fails, keeps no other back.
      ctx.log.error({ err: error, conversationId }, 'the replies of a conversation could not be released');
    }
  }
  await queueReplies(ctx, at);
  return released;
}

// --- Notes and drafts (SU-085) -----------------------------------------------------------------------------

/** Changes no state, and is never told to the person (SU-012, SU-039). Of `mentions`, those who can read the database are named. */
export async function writeNote(ctx: AppContext, { database }: SupportDatabaseAccess, principal: Principal, conversationId: string, input: TeamText & { mentions: string[] }): Promise<EntryView> {
  const text = plainText(input);
  const readers: string[] = [];
  for (const userId of new Set(input.mentions)) if (await supportDatabaseRoleOf(ctx.db, { kind: 'user', userId, email: '' }, database)) readers.push(userId);
  return ctx.db.transaction(async (tx) => {
    const conversation = await lockConversation(tx, database.id, conversationId);
    const entry = await appendEntry(tx, conversation, {
      kind: 'note',
      author: authorOf(principal),
      text,
      markdown: input.markdown,
      attachments: { ownerKey: memberKey(teamOwner(principal)), ids: input.attachmentIds },
      limit: ctx.env.limits.supportEntriesMax,
    });
    await requireFilesFit(tx, entry.id, false);
    if (readers.length > 0) await tx.insert(supportMentions).values(readers.map((userId) => ({ entryId: entry.id, userId })));
    await clearDraft(tx, principal, conversation.id, 'note');
    return viewOf(tx, entry);
  });
}

/** The conversation of this database that an ID leads to (SU-017), without locking it. */
export async function findConversation(db: Db, databaseId: string, idOrNumber: string): Promise<string> {
  const c = supportConversations;
  const which = /^\d{1,9}$/.test(idOrNumber) ? sql`(select n.id from support_conversations n where n.support_database_id = ${databaseId} and n.number = ${Number(idOrNumber)})` : idOrNumber;
  const [row] = await db.select({ id: c.id }).from(c).where(eq(c.id, endOf(databaseId, which)));
  if (!row) throw apiError('conversation_not_found', 'That conversation does not exist.');
  return row.id;
}

/** One a member and conversation. Null, or an empty text, removes it. The caller has checked that they may write there. */
export async function saveDraft(ctx: AppContext, databaseId: string, userId: string, conversationId: string, input: { kind: 'reply' | 'note'; markdown: string } | null): Promise<void> {
  const d = supportDrafts;
  await inDatabase(ctx, databaseId, async (tx) => {
    // The conversation first: a draft half written would ask for it through its foreign key, while who holds it waits for the draft.
    // It may have waited for a merge, and the draft goes where that one led (SU-017).
    let id = conversationId;
    for (let next: string | null = id; next !== null; ) {
      id = next;
      const { rows }: { rows: { merged_into: string | null }[] } = await tx.execute(sql`select merged_into from support_conversations where id = ${id} for key share`);
      if (!rows[0]) throw apiError('conversation_not_found', 'That conversation does not exist.');
      next = rows[0].merged_into;
    }
    if (!input?.markdown) return void (await tx.delete(d).where(and(eq(d.conversationId, id), eq(d.userId, userId))));
    const values = { ...input, updatedAt: new Date() };
    await tx.insert(d).values({ conversationId: id, userId, ...values }).onConflictDoUpdate({ target: [d.conversationId, d.userId], set: values });
  });
}
