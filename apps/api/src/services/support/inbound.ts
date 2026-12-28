import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { normalizeAddress, type NormalizedAddress } from '@inlet/shared/email';
import { subjectFrom, SUPPORT_LIMITS } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportAddresses, supportConversationTags, supportEntries, supportParticipants, supportTags, type SupportConversationRow, type SupportParticipantRow } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { stillWaits, type InboundMail, type LostMail, type LostReason, type MailConsumer } from '../email/inbound/mail.js';
import { foldAt } from '../email/inbound/quoted.js';
import type { ReadMail } from '../email/inbound/read.js';
import { arrivedAt, replyAddressee } from './channel.js';
import { asRequester, isClosed, leavingOf, oneLine } from './client.js';
import { filteredFor, isSenderBlocked, isTooMuch, type Arriving } from './inbound-rules.js';
import { personSees } from './live.js';
import { announceConversation, announceMessage } from './notices.js';
import { deviceOwner, holdDeviceOf, userOwner } from './proof.js';
import { isReplyLocal, withoutReplyAddresses } from './reply-address.js';
import { appendActivity, appendEntry, applyCause, createConversation, endOf, isFull, lockConversation, shareDatabase, type MailEntry } from './timeline.js';
import { isBlocked, readersOf, type FilteredReason } from './triage.js';
import { stateToTell } from './undo.js';

/**
 * What arrives by email becomes an entry (SU-054 to SU-064): whose conversation it is, what of it is shown to whom, and what it changes.
 *
 * | Who wrote | The entry | The conversation | Their application |
 * | --- | --- | --- | --- |
 * | Who takes part, verified | theirs | open, waits, awake | shows it, when it is its own person's |
 * | Who takes part by the address given, not verified | theirs, marked | the same | shows nothing, nor that it is open |
 * | Anybody else | with their address, marked | as it was; the team is told | shows nothing |
 * | A robot, a blocked sender, spam | marked, or folded | as it was, and nobody is told | shows nothing |
 *
 * Neither a subject nor a number finds a conversation: both can be guessed (SU-056).
 *
 * **One transaction for each mail.** Its locks are the support database, the conversation, then the ledger (`stillWaits`). A mail that must go
 * to another conversation than the one that is locked begins again there, since nobody who holds one asks for another (timeline.ts).
 * Whatever fails is thrown, and the mail waits in the ledger.
 */

type Mail = InboundMail | LostMail;
type Outcome = { outcome: string; databaseId?: string };

/** What the timeline holds of a text, as much as a reply may have, and what of the rest is folded. A conversation is read whole every few seconds. The original has all of it for 30 days. */
const TEXT_MAX = SUPPORT_LIMITS.replyMax;
const FOLDED_MAX = 50_000;
const CC_MAX = 50;
const LEFT_OUT_MAX = 50;
/** RFC 5322: what a line may hold. An index takes no longer one than some thousands. */
const MESSAGE_ID_MAX = 998;
/** What is forwarded is what they write about. Outlook marks it in the subject alone. */
const FORWARD = /^\s*(?:FW|Fwd|TR|WG|RV)\s*:/i;
const DAY_MS = 86_400_000;

// --- What it says ----------------------------------------------------------------------------------------

/** Everything of a stranger, bounded, and without a reply address in it (SU-067). */
type Said = Omit<Arriving, 'blocked' | 'tooMuch'> & {
  sender: NormalizedAddress | null;
  name: string | null;
  subject: string;
  text: string;
  references: string[];
  /** Task 9 takes the files and the HTML: until it does, they are named here, and are in the original. */
  files: string[];
  entry: Omit<MailEntry, 'foldedReason' | 'leftOut'>;
  tooLong: boolean;
};

const line = (text: string, max: number): string => oneLine(withoutReplyAddresses(text)).slice(0, max).trim();
/** One who writes from a reply address is nobody: Inlet writes from none. */
const addressOf = (written: string | null | undefined): NormalizedAddress | null => {
  const address = written ? normalizeAddress(written) : null;
  return address && !isReplyLocal(address.key.slice(0, address.key.lastIndexOf('@'))) ? address : null;
};

/** SU-059: what is quoted and the signature apart, and nothing dropped without a word. */
function partsOf({ text, subject }: ReadMail): { text: string; foldedText: string | null; tooLong: boolean } {
  const whole = withoutReplyAddresses(text);
  const { shown, folded } = FORWARD.test(subject) ? { shown: whole, folded: '' } : foldAt(whole);
  const said = shown.trim();
  const rest = [said.slice(TEXT_MAX), folded.trim()].filter((part) => part !== '').join('\n\n');
  return { text: said.slice(0, TEXT_MAX), foldedText: rest.slice(0, FOLDED_MAX) || null, tooLong: rest.length > FOLDED_MAX };
}

function saidIn(mail: InboundMail): Said {
  const { read } = mail;
  // Without exactly one `From`, the envelope says who sent it, as unproven as any other address.
  const sender = addressOf(read?.from?.address) ?? addressOf(mail.returnPath);
  const verified = mail.verified && read?.from != null && sender?.key === read.from.key;
  const { text, foldedText, tooLong } = read ? partsOf(read) : { text: 'This message arrived by email and could not be read. Its original can be downloaded for 30 days.', foldedText: null, tooLong: false };
  const automatic = mail.returnPath === '' || (read?.automatic ?? false);
  return {
    sender, key: sender?.key ?? null, verified, automatic, spam: mail.verdicts.spam === 'fail',
    name: line(read?.fromName ?? '', 100) || null,
    subject: line(read?.subject ?? '', SUPPORT_LIMITS.subjectMax) || (read ? subjectFrom(text) || 'No subject' : 'A message that could not be read'),
    text, tooLong,
    references: read?.references.filter((id) => id.length <= MESSAGE_ID_MAX) ?? [],
    files: read?.files.map(({ name }) => line(name, 200) || 'file') ?? [],
    entry: {
      verdict: verified ? 'verified' : 'not_verified',
      senderAddress: sender?.key ?? null,
      mailFault: read ? null : 'unreadable',
      automatic,
      foldedText,
      cc: [...new Set(read?.cc.flatMap((one) => addressOf(one)?.key ?? []) ?? [])].slice(0, CC_MAX),
      inboundId: mail.id,
      emailMessageId: read?.messageId && read.messageId.length <= MESSAGE_ID_MAX ? read.messageId : null,
    },
  };
}

const WHY: Record<LostReason['code'], string> = {
  gone: 'The mail provider had it no more when Inlet asked for it.',
  too_large: 'It is larger than what can be received.',
  connection_deleted: 'The connection that received it was deleted before Inlet had fetched it.',
  not_fetched: 'Inlet tried for 24 hours to get it from the mail provider.',
  not_taken: 'Inlet has it, and could not add it here for 24 hours.',
};

/** SU-054: what the provider told, in a sentence of Inlet's. */
function saidOfLost(mail: LostMail, { code }: LostReason): Said {
  const written = /<([^<>]*)>\s*$/.exec(mail.from ?? '')?.[1] ?? mail.from;
  const sender = addressOf(written) ?? addressOf(mail.returnPath);
  const subject = line(mail.subject ?? '', SUPPORT_LIMITS.subjectMax);
  return {
    sender, key: sender?.key ?? null, verified: false, automatic: mail.returnPath === '', spam: false,
    name: null, subject: subject || 'A message that was lost', references: [], files: [], tooLong: false,
    text: `A message arrived by email and is not here. ${WHY[code]}${subject === '' ? '' : ` Its subject: “${subject}”.`}${mail.stored ? ' Its original can be downloaded for 30 days.' : ' Ask whoever sent it to write again.'}`,
    entry: { verdict: 'not_verified', senderAddress: sender?.key ?? null, mailFault: 'lost', automatic: mail.returnPath === '', foldedText: null, cc: [], inboundId: mail.id, emailMessageId: null },
  };
}

// --- Where it goes ---------------------------------------------------------------------------------------

/** It goes to another conversation than the one that is locked. Nothing was written. */
class Elsewhere extends Error {
  constructor(readonly conversationId: string) {
    super('This mail goes to another conversation.');
  }
}

type Place = { databaseId: string; /** By its reply address (SU-056). */ reply: { participantId: string; conversationId: string; closed: boolean } | null };

async function placeOf(tx: Db, recipient: string): Promise<Place | null> {
  const [address] = await tx.select({ databaseId: supportAddresses.supportDatabaseId }).from(supportAddresses).where(eq(supportAddresses.address, recipient));
  if (address) return { databaseId: address.databaseId, reply: null };
  const found = await replyAddressee(tx, recipient);
  return found && { databaseId: found.supportDatabaseId, reply: found };
}

/** SU-056: a conversation in which this address takes part, by a message of it, of theirs or of ours. The provider's ID is what the `Message-ID` it gives begins with. The latest message named goes first. */
async function byReferences(tx: Db, databaseId: string, key: string, references: string[]): Promise<string | null> {
  if (references.length === 0) return null;
  const { rows } = await tx.execute<{ id: string }>(sql`
    with named as (select id, place from unnest(${sql.param(references)}::text[]) with ordinality as r(id, place))
    select p.conversation_id as id from (
        select e.conversation_id, named.place from named join support_entries e on e.support_database_id = ${databaseId} and e.email_message_id = named.id
        union all
        select m.conversation_id, named.place from named join support_emails m on m.support_database_id = ${databaseId} and m.provider_message_id in (named.id, btrim(named.id, '<>'), split_part(btrim(named.id, '<>'), '@', 1))
      ) found join support_participants p on p.conversation_id = found.conversation_id and lower(p.email) = ${key} and p.removed_at is null
     order by found.place limit 1`);
  return rows[0]?.id ?? null;
}

/** SU-013: where one goes on that is closed or full, whatever it was merged into since. */
async function successorOf(tx: Db, { id, supportDatabaseId }: SupportConversationRow, inFiltered: boolean): Promise<string | null> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    select c.id from support_conversations s join support_conversations c on c.id = ${endOf(supportDatabaseId, sql`s.id`)}
     where s.continues = ${id} and s.support_database_id = ${supportDatabaseId} and c.id <> ${id} ${inFiltered ? sql`` : sql`and c.filtered_reason is null`}
     order by s.number desc limit 1`);
  return rows[0]?.id ?? null;
}

/** The same message, sent to two of our addresses, has made an entry already: there, or anywhere in this support database. */
const isThere = async (tx: Db, mail: Mail, databaseId: string, conversationId: string | null): Promise<boolean> =>
  (await tx.execute(sql`
    select 1 from email_inbound_mail mine join email_inbound_mail other on other.connection_id = mine.connection_id and other.provider_message_id = mine.provider_message_id and other.id <> mine.id
      join support_entries e on e.inbound_id = other.id
     where mine.id = ${mail.id} and e.support_database_id = ${databaseId} ${conversationId === null ? sql`` : sql`and e.conversation_id = ${conversationId}`} limit 1`)).rows.length > 0;

// --- The transaction -------------------------------------------------------------------------------------

/** Longer than any chain of conversations that go on from one another. */
const TRIES = 200;

async function receive(ctx: AppContext, mail: Mail, said: Said): Promise<Outcome> {
  const touched = new Set<string>();
  let databaseId: string | undefined;
  let elsewhere: string | null = null;
  let noRoom = false;
  try {
    for (let tries = 0; tries < TRIES; tries += 1) {
      try {
        return await ctx.db.transaction(async (tx) => {
          const place = await placeOf(tx, mail.recipient);
          // Of nobody here, or of nobody any more: `stillWaits` is not asked, which would end one that is lost and somebody else's.
          if (!place) return { outcome: 'nobody' };
          databaseId = place.databaseId;
          return { outcome: await deal(ctx, tx, mail, said, place, { elsewhere, noRoom, touched }), databaseId };
        });
      } catch (error) {
        if (error instanceof Elsewhere) elsewhere = error.conversationId;
        // SU-005: the inbox is full, and what is in Filtered does not count.
        else if (error instanceof ApiError && error.code === 'support_limit_reached' && !noRoom) noRoom = true;
        // Deleted between the look and the lock.
        else if (error instanceof ApiError && (error.code === 'conversation_not_found' || error.code === 'support_database_not_found')) elsewhere = null;
        else throw error;
      }
    }
    throw new Error('No conversation was found for a mail that arrived.');
  } finally {
    // Asked after the commit, as `changing` does.
    if (databaseId !== undefined && touched.size > 0) {
      const owners = await readersOf(ctx.db, databaseId, [...touched]);
      for (const id of touched) personSees(owners, id);
    }
  }
}

type Asked = { elsewhere: string | null; noRoom: boolean; touched: Set<string> };

async function deal(ctx: AppContext, tx: Db, mail: Mail, said: Said, { databaseId, reply }: Place, { elsewhere, noRoom, touched }: Asked): Promise<string> {
  await shareDatabase(tx, databaseId);
  const wanted = elsewhere ?? reply?.conversationId ?? (said.verified && said.key !== null ? await byReferences(tx, databaseId, said.key, said.references) : null);
  if (wanted !== null) await holdDeviceOf(tx, databaseId, wanted);
  const conversation = wanted === null ? null : await lockConversation(tx, databaseId, wanted);
  if (conversation) touched.add(conversation.id);

  if (!(await stillWaits(tx, mail))) return 'over';
  if ((await tx.$count(supportEntries, eq(supportEntries.inboundId, mail.id))) > 0) return 'there_already';
  let tagIds: string[] = [];
  let expected = false;
  if (!reply) {
    const arrived = await arrivedAt(tx, mail.recipient, { subject: 'read' in mail ? (mail.read?.subject ?? null) : mail.subject, receivedAt: mail.receivedAt });
    // Thrown, or one that is lost would have ended here without an entry: the next try finds that it is nobody's.
    if (!arrived) throw new Error('The support address was deleted at this moment.');
    if (arrived.test) return 'test';
    tagIds = arrived.address.tagIds;
    expected = arrived.address.forwardingOpenedAt.getTime() + DAY_MS > ctx.now();
  }
  if (await isThere(tx, mail, databaseId, reply && conversation ? conversation.id : null)) return 'same_message';

  const arriving: Arriving = { ...said, blocked: said.key !== null && (await isSenderBlocked(tx, databaseId, said.key)), tooMuch: await isTooMuch(tx, databaseId, ctx.env.limits) };
  if (conversation) return add(ctx, tx, conversation, said, arriving, { reply, noRoom, touched });

  const lost = said.entry.mailFault === 'lost' ? 'lost' : null;
  const filteredReason = lost ?? (await filteredFor(tx, databaseId, arriving, expected, ctx.env.limits)) ?? (noRoom ? 'database_full' : null);
  const { conversation: opened, requester } = await createConversation(tx, databaseId, {
    source: 'email', subject: said.subject, filteredReason, limit: ctx.env.limits.supportConversationsMax,
    requester: { ...(said.sender && { email: said.sender.address, emailCertainty: said.verified ? ('verified' as const) : ('claimed' as const) }), name: said.name },
  });
  touched.add(opened.id);
  await write(ctx, tx, opened, said, arriving, { participantId: requester.id, isOwn: true, folded: null });
  await tag(tx, opened, tagIds);
  if (filteredReason) return 'filtered';
  await announceConversation(tx, databaseId, 'support_conversation_opened', opened.id);
  return 'opened';
}

/** `isOwn`: of the person whose conversation it is, whose application may show it. */
type Author = { participantId: string | null; isOwn: boolean; folded: string | null };

/** The one place that decides what the person's application shows: what they wrote themselves, by their provider's word. Neither an answer that their mailbox gave for them, nor Inlet's words on a message it does not have. */
const isShown = ({ verified, automatic, entry }: Said, { participantId, isOwn, folded }: Author): boolean => participantId !== null && isOwn && verified && !automatic && folded === null && entry.mailFault === null;

function write(ctx: AppContext, tx: Db, conversation: SupportConversationRow, said: Said, { tooMuch }: Arriving, author: Author, { continues = null, limit = ctx.env.limits.supportEntriesMax }: { continues?: string | null; limit?: number } = {}) {
  const named = said.files.slice(0, LEFT_OUT_MAX).map((name) => ({ name, reason: tooMuch ? 'too_much_mail' : 'not_taken_yet' }));
  const more = said.files.length - named.length;
  const leftOut = [...named, ...(more > 0 ? [{ name: `${more} more`, reason: named[0]!.reason }] : []), ...(said.tooLong ? [{ name: 'The end of the text', reason: 'too_long' }] : [])];
  return appendEntry(tx, conversation, {
    kind: 'message', channel: 'email', text: said.text, participantId: author.participantId, continues, limit,
    mail: { ...said.entry, foldedReason: author.folded, leftOut: leftOut.length > 0 ? leftOut : null },
    toClient: isShown(said, author),
  });
}

/** Given to what the address receives (SU-052). One that is deleted at this moment is waited for, and left out. */
async function tag(tx: Db, conversation: SupportConversationRow, tagIds: string[]): Promise<void> {
  if (tagIds.length === 0) return;
  const t = supportTags;
  const tags = await tx.select({ id: t.id, name: t.name }).from(t).where(and(eq(t.supportDatabaseId, conversation.supportDatabaseId), inArray(t.id, tagIds))).orderBy(t.id).for('key share');
  if (tags.length === 0) return;
  await tx.insert(supportConversationTags).values(tags.map(({ id }) => ({ conversationId: conversation.id, tagId: id }))).onConflictDoNothing();
  for (const { id, name } of tags) await appendActivity(tx, conversation, { kind: 'inlet' }, 'tag_added', { tagId: id, name });
}

/** Not of whom a member added: they are somebody else, and read nothing in the application (SU-058). After a merge both requesters are one person (SU-017). */
const isTheirs = ({ addedAt }: SupportParticipantRow): boolean => addedAt === null;

async function add(ctx: AppContext, tx: Db, conversation: SupportConversationRow, said: Said, arriving: Arriving, { reply, noRoom, touched }: Pick<Asked, 'noRoom' | 'touched'> & { reply: Place['reply'] }): Promise<string> {
  const databaseId = conversation.supportDatabaseId;
  const p = supportParticipants;
  const all = await tx.select().from(p).where(and(eq(p.conversationId, conversation.id), isNull(p.removedAt)));
  const same = said.key === null ? [] : all.filter(({ email }) => email?.toLowerCase() === said.key);
  const sender = same.find(({ isRequester }) => isRequester) ?? same.find(({ id }) => id === reply?.participantId) ?? same[0] ?? null;

  const blocked = arriving.blocked || (sender !== null && (await isParticipantBlocked(tx, databaseId, sender)));
  const author: Author = { participantId: sender?.id ?? null, isOwn: sender !== null && isTheirs(sender), folded: blocked ? 'blocked' : arriving.spam ? 'spam' : null };
  const counts = sender !== null && !said.automatic && author.folded === null;
  // What the person is not shown takes half of the room at most: a full conversation makes their next message open another, which they would see.
  const { supportEntriesMax } = ctx.env.limits;
  const limit = isShown(said, author) ? supportEntriesMax : Math.ceil(supportEntriesMax / 2);
  const full = await isFull(tx, conversation, limit);
  if (full || (counts && isClosed(stateToTell(conversation, await leavingOf(tx, conversation.id)), ctx.now()))) {
    // What opens no conversation by itself goes in Filtered when there is no room for it, rather than nowhere.
    const next = await successorOf(tx, conversation, !counts);
    if (next !== null) throw new Elsewhere(next);
    return goOn(ctx, tx, conversation, all, sender, said, arriving, author, { why: counts ? null : 'conversation_full', noRoom, touched, channelClosed: reply?.closed ?? false });
  }

  await write(ctx, tx, conversation, said, arriving, author, { limit });
  if (author.folded !== null || said.automatic) return 'added';
  // SU-130: the team is told of a stranger too, whose message leaves the conversation where it is.
  await announceMessage(tx, conversation);
  if (counts) {
    await applyCause(tx, conversation, isShown(said, author) ? 'person_message' : 'unseen_message', { kind: 'person', participantId: sender.id });
    await prove(tx, sender, said);
  }
  if (reply?.closed) await appendActivity(tx, conversation, { kind: 'inlet' }, 'channel_closed');
  return 'added';
}

/** SU-064: the device or the user ID of whoever writes from their own address. */
async function isParticipantBlocked(tx: Db, databaseId: string, { deviceId, userId, userIdVerified }: SupportParticipantRow): Promise<boolean> {
  const owners = [...(deviceId ? [deviceOwner(databaseId, deviceId)] : []), ...(userId && userIdVerified ? [userOwner(databaseId, userId)] : [])];
  for (const owner of owners) if (await isBlocked(tx, owner)) return true;
  return false;
}

/**
 * SU-055: they wrote from it. Not where somebody typed it in an application: whoever answers proves that the address is theirs, and not that
 * the application is, whose conversations could then be merged with the holder's own (SU-017).
 */
async function prove(tx: Db, { id, email, emailCertainty, deviceId, userId, userIdVerified }: SupportParticipantRow, { verified, key, entry }: Said): Promise<void> {
  const typed = emailCertainty === 'claimed' && (deviceId !== null || (userId !== null && userIdVerified));
  if (email !== null && verified && entry.mailFault === null && emailCertainty !== 'verified' && !typed) await tx.update(supportParticipants).set({ emailCertainty: 'verified' }).where(and(eq(supportParticipants.id, id), sql`lower(${supportParticipants.email}) = ${key}`));
}

/** SU-005, SU-013: another conversation of the same person, whoever wrote, that names the one that is closed or full. Those a member added take part in it too. */
async function goOn(ctx: AppContext, tx: Db, earlier: SupportConversationRow, participants: SupportParticipantRow[], sender: SupportParticipantRow | null, said: Said, arriving: Arriving, author: Author, { why, noRoom, touched, channelClosed }: { why: FilteredReason | null; noRoom: boolean; touched: Set<string>; channelClosed: boolean }): Promise<string> {
  const databaseId = earlier.supportDatabaseId;
  const person = participants.find(({ isRequester }) => isRequester)!;
  const filteredReason = why ?? (await filteredFor(tx, databaseId, arriving, false, ctx.env.limits)) ?? (noRoom ? 'database_full' : null);
  const { conversation, requester } = await createConversation(tx, databaseId, {
    // The person reads the subject once the team has answered: none that they did not write themselves.
    source: 'email', subject: isShown(said, author) ? said.subject : earlier.subject, language: earlier.language, attributes: earlier.attributes, continues: earlier.id, filteredReason,
    requester: asRequester(person), limit: ctx.env.limits.supportConversationsMax,
  });
  touched.add(conversation.id);
  const now = new Map([[person.id, requester.id]]);
  const p = supportParticipants;
  const added = await tx.select().from(p).where(and(eq(p.conversationId, earlier.id), isNotNull(p.addedAt), isNull(p.removedAt)));
  for (const { id, email, emailCertainty, name, addedBy, addedAt } of added) {
    const copy = newId('conversationParticipant');
    await tx.insert(p).values({ id: copy, supportDatabaseId: databaseId, conversationId: conversation.id, isRequester: false, email, emailCertainty, name, addedBy, addedAt });
    now.set(id, copy);
  }
  // Who was the requester of a conversation merged into the earlier one is this person too.
  const participantId = sender && (now.get(sender.id) ?? requester.id);
  await write(ctx, tx, conversation, said, arriving, { ...author, participantId }, { continues: earlier.id });
  if (sender && participantId !== null && author.folded === null && !said.automatic) await prove(tx, { ...sender, id: participantId }, said);
  if (channelClosed) await appendActivity(tx, conversation, { kind: 'inlet' }, 'channel_closed');
  if (filteredReason) return 'filtered';
  await announceConversation(tx, databaseId, 'support_conversation_opened', conversation.id);
  return 'opened';
}

// --- The consumer ----------------------------------------------------------------------------------------

/** Registered by the server before its email worker starts: without any consumer the ledger only waits. */
export const supportConsumer: MailConsumer = {
  name: 'support',
  claims: async (tx, recipient) => (await placeOf(tx, recipient)) !== null,
  take: (ctx, mail) => receive(ctx, mail, saidIn(mail)),
  lost: async (ctx, mail, reason) => void (await receive(ctx, mail, saidOfLost(mail, reason))),
};
