import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { normalizeAddress, type NormalizedAddress } from '@inlet/shared/email';
import { subjectFrom, SUPPORT_LIMITS } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportAddresses, supportConversationTags, supportEntries, supportParticipants, supportTags, type SupportConversationRow, type SupportParticipantRow } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { dropInfected, stillWaits, type InboundMail, type LostMail, type LostReason, type MailConsumer } from '../email/inbound/mail.js';
import { nudgeDelivery } from '../email/delivery.js';
import { foldAt } from '../email/inbound/quoted.js';
import type { ReadMail } from '../email/inbound/read.js';
import { acknowledge } from './acknowledgement.js';
import { arrivedAt, replyAddressee } from './channel.js';
import { asRequester, isClosed, oneLine } from './client.js';
import { followAddresses } from './deliveries.js';
import { attachFiles, entryOfMail, isInfected, keepFiles, KEPT_NOTHING, NOT_LOOKED_AT, settleFiles, withoutFiles, type Kept } from './files.js';
import { BLOCKED, filteredFor, isSenderBlocked, isTooMuch, type Arriving } from './inbound-rules.js';
import { personSees } from './live.js';
import { announceConversation, announceHeld, announceMessage } from './notices.js';
import { deviceOwner, holdDeviceOf, userOwner } from './proof.js';
import { isReplyLocal, withoutReplyAddresses } from './reply-address.js';
import { appendActivity, appendEntry, applyCause, createConversation, endOf, isFull, lockConversation, shareDatabase, toldState, type MailEntry } from './timeline.js';
import { isBlocked, readersOf, type FilteredReason } from './triage.js';
import { queueSupportEvents, standingsOf, tellChanges, type SupportEvent } from './webhook-events.js';

/**
 * What arrives by email becomes an entry (SU-054 to SU-064): whose conversation it is, what of it is shown to whom, and what it changes.
 *
 * | Who wrote | The entry | The conversation | Their application |
 * | --- | --- | --- | --- |
 * | Who takes part, verified | theirs | open, waits, awake | shows it, when it is its own person's |
 * | Who takes part by the address given, not verified | theirs, marked | the same | shows nothing, nor that it is open |
 * | Anybody else | with their address, marked | open, and neither waits nor wakes | shows nothing, nor that it is open |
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
/** In bytes. RFC 5322: what a line may hold. An index takes no longer one than some thousands. */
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
  /** What it says of itself. */
  language: string | null;
  /** SU-062: it came through a list, which nothing answers by itself. */
  list: boolean;
  /** Its files and its HTML, stored already, and what of them was left out (files.ts). */
  kept: Kept;
  entry: Omit<MailEntry, 'foldedReason' | 'leftOut' | 'htmlKey'>;
  tooLong: boolean;
};

/** Never inside a character: PostgreSQL takes no half of one. */
const cut = (text: string, max: number): string => (text.length > max && /[\uD800-\uDBFF]/.test(text[max - 1]!) ? text.slice(0, max - 1) : text.slice(0, max));
const line = (text: string, max: number): string => cut(oneLine(withoutReplyAddresses(text)), max).trim();
const isStorable = (messageId: string): boolean => Buffer.byteLength(messageId) <= MESSAGE_ID_MAX;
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
  const kept = cut(said, TEXT_MAX);
  const rest = [said.slice(kept.length), folded.trim()].filter((part) => part !== '').join('\n\n');
  return { text: kept, foldedText: cut(rest, FOLDED_MAX) || null, tooLong: rest.length > FOLDED_MAX };
}

/** Without exactly one `From`, the envelope says who sent it, as unproven as any other address. */
const senderOf = ({ read, returnPath }: Pick<InboundMail, 'read' | 'returnPath'>) => addressOf(read?.from?.address) ?? addressOf(returnPath);

function saidIn(mail: InboundMail, kept: Kept): Said {
  const { read } = mail;
  const sender = senderOf(mail);
  const verified = mail.verified && read?.from != null && sender?.key === read.from.key;
  const { text, foldedText, tooLong } = read ? partsOf(read) : { text: `This message arrived by email and could not be read. ${isInfected(kept.leftOut) ? 'A virus was found in it, so its original was not kept.' : 'An Admin can download its original for 30 days.'}`, foldedText: null, tooLong: false };
  const automatic = mail.returnPath === '' || (read?.automatic ?? false);
  const subject = line(read?.subject ?? '', SUPPORT_LIMITS.subjectMax);
  return {
    sender, key: sender?.key ?? null, verified, automatic, spam: mail.verdicts.spam === 'fail',
    name: line(read?.fromName ?? '', 100) || null,
    subject: subject || (read ? subjectFrom(text) || 'No subject' : 'A message that could not be read'),
    text, tooLong, kept,
    references: read?.references.filter(isStorable) ?? [],
    language: read?.language ?? null, list: read?.list ?? false,
    entry: {
      subject: subject || null,
      verdict: verified ? 'verified' : 'not_verified',
      senderAddress: sender?.key ?? null,
      mailFault: read ? null : 'unreadable',
      automatic,
      foldedText,
      cc: [...new Set(read?.cc.flatMap((one) => addressOf(one)?.key ?? []) ?? [])].slice(0, CC_MAX),
      inboundId: mail.id,
      emailMessageId: read?.messageId && isStorable(read.messageId) ? read.messageId : null,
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

/** SU-054. The sentence is Inlet's, and holds no word of the sender: the subject that the provider told is in a field of its own. */
function saidOfLost(mail: LostMail, { code }: LostReason): Said {
  const written = /<([^<>]*)>\s*$/.exec(mail.from ?? '')?.[1] ?? mail.from;
  const sender = addressOf(written) ?? addressOf(mail.returnPath);
  const subject = line(mail.subject ?? '', SUPPORT_LIMITS.subjectMax);
  return {
    sender, key: sender?.key ?? null, verified: false, automatic: mail.returnPath === '', spam: false,
    name: null, subject: subject || 'A message that was lost', references: [], language: null, list: false, kept: KEPT_NOTHING, tooLong: false,
    text: `A message arrived by email and is not here. ${WHY[code]}${mail.stored ? ' An Admin can download its original for 30 days.' : ' Ask whoever sent it to write again.'}`,
    entry: { subject: subject || null, verdict: 'not_verified', senderAddress: sender?.key ?? null, mailFault: 'lost', automatic: mail.returnPath === '', foldedText: null, cc: [], inboundId: mail.id, emailMessageId: null },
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

export async function placeOf(tx: Db, recipient: string): Promise<Place | null> {
  const [address] = await tx.select({ databaseId: supportAddresses.supportDatabaseId }).from(supportAddresses).where(eq(supportAddresses.address, recipient));
  if (address) return { databaseId: address.databaseId, reply: null };
  const found = await replyAddressee(tx, recipient);
  return found && { databaseId: found.supportDatabaseId, reply: found };
}

/**
 * SU-056: a conversation in which this address takes part, by a message of it. One of ours goes first, since its ID is the provider's, then the latest
 * named. The sender of any other writes its ID: it counts where they are proven, or who writes under this address could lead what comes later astray.
 * None in Filtered, where nobody would look for an answer. The provider's ID is what the `Message-ID` it gives begins with.
 */
async function byReferences(tx: Db, databaseId: string, key: string, references: string[]): Promise<string | null> {
  if (references.length === 0) return null;
  const { rows } = await tx.execute<{ id: string }>(sql`
    with named as (select id, place from unnest(${sql.param(references)}::text[]) with ordinality as r(id, place))
    select p.conversation_id as id from (
        select e.conversation_id, named.place, 1 as rank from named join support_entries e on e.support_database_id = ${databaseId} and e.email_message_id = named.id and e.verdict = 'verified'
        union all
        select m.conversation_id, named.place, 0 from named join support_emails m on m.support_database_id = ${databaseId} and m.provider_message_id in (named.id, btrim(named.id, '<>'), split_part(btrim(named.id, '<>'), '@', 1))
      ) found join support_participants p on p.conversation_id = found.conversation_id and lower(p.email) = ${key} and p.removed_at is null
      join support_conversations c on c.id = found.conversation_id and c.filtered_reason is null
     order by found.rank, found.place limit 1`);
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

/** It is on its way to a reply address of this support database too, whose conversation is the better place for it. */
async function goesToReply(tx: Db, mail: Mail, databaseId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ recipient: string }>(sql`
    select other.recipient from email_inbound_mail mine join email_inbound_mail other on other.connection_id = mine.connection_id and other.provider_message_id = mine.provider_message_id and other.id <> mine.id
     where mine.id = ${mail.id} and other.state in ('stored', 'fetched')`);
  for (const { recipient } of rows) if ((await replyAddressee(tx, recipient))?.supportDatabaseId === databaseId) return true;
  return false;
}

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
  if ((await isThere(tx, mail, databaseId, reply && conversation ? conversation.id : null)) || (!reply && (await goesToReply(tx, mail, databaseId)))) return 'same_message';

  // It had its entry when `take` looked, and that was deleted since: at the next try its files are looked at.
  if (said.kept === NOT_LOOKED_AT) throw new Error('The entry of this message was deleted at this moment.');

  const arriving: Arriving = { ...said, blocked: said.key !== null && (await isSenderBlocked(tx, databaseId, said.key)), tooMuch: await isTooMuch(tx, databaseId, ctx.env.limits) };
  // Blocked since its files were stored: `settleFiles` purges them. So does `add` for a device or a user ID.
  if (arriving.blocked) said = { ...said, kept: withoutFiles(said.kept, 'blocked') };
  if (conversation) return add(ctx, tx, conversation, mail, said, arriving, { reply, noRoom, touched });

  const lost = said.entry.mailFault === 'lost' ? 'lost' : null;
  const filteredReason = lost ?? (await filteredFor(tx, databaseId, arriving, expected, ctx.env.limits)) ?? (noRoom ? 'database_full' : null);
  const { conversation: opened, requester } = await createConversation(tx, databaseId, {
    source: 'email', subject: said.subject, language: said.language, filteredReason, limit: ctx.env.limits.supportConversationsMax,
    requester: { ...(said.sender && { email: said.sender.address, emailCertainty: said.verified ? ('verified' as const) : ('claimed' as const) }), name: said.name },
  });
  touched.add(opened.id);
  await write(ctx, tx, opened, said, { participantId: requester.id, isOwn: true, folded: null });
  const tagged = await tag(tx, opened, tagIds);
  if (filteredReason) return filtered(tx, opened, filteredReason);
  await announceConversation(tx, databaseId, 'support_conversation_opened', opened.id);
  await queueSupportEvents(tx, databaseId, [{ event: 'conversation.opened', conversationId: opened.id }, ...tagged]);
  await answer(ctx, tx, opened, mail, said, requester.id);
  return 'opened';
}

/** SU-061, SU-062. What is in Filtered is answered by nobody, and does not come here. */
async function answer(ctx: AppContext, tx: Db, conversation: SupportConversationRow, { receivedAt }: Mail, { sender, verified, automatic, list, entry }: Said, participantId: string): Promise<void> {
  if (sender && verified && !automatic && !list && entry.mailFault === null) await acknowledge(ctx, tx, conversation, { participantId, to: sender, messageId: entry.emailMessageId ?? null, receivedAt });
}

/** SU-063: nobody is told of one, but once that too much came at a time. What comes from a blocked sender is known by its outcome (`isTooMuch`). */
async function filtered(tx: Db, conversation: SupportConversationRow, reason: FilteredReason): Promise<string> {
  if (reason === 'too_much_mail') await announceHeld(tx, conversation, 'mail_held');
  return reason === 'blocked' ? BLOCKED : 'filtered';
}

/** `isOwn`: of the person whose conversation it is, whose application may show it. */
type Author = { participantId: string | null; isOwn: boolean; folded: string | null };

/** The one place that decides what the person's application shows: what they wrote themselves, by their provider's word. Neither an answer that their mailbox gave for them, nor Inlet's words on a message it does not have, nor one without a text of which no file was kept: they would see an empty message. */
const isShown = ({ verified, automatic, text, kept, entry }: Said, { participantId, isOwn, folded }: Author): boolean => participantId !== null && isOwn && verified && !automatic && folded === null && entry.mailFault === null && (text !== '' || kept.files.length > 0);

async function write(ctx: AppContext, tx: Db, conversation: SupportConversationRow, said: Said, author: Author, { continues = null, limit = ctx.env.limits.supportEntriesMax }: { continues?: string | null; limit?: number } = {}) {
  const { files, htmlKey, leftOut: names } = said.kept;
  const more = names.slice(LEFT_OUT_MAX);
  const leftOut = [...names.slice(0, LEFT_OUT_MAX), ...(more.length > 0 ? [{ name: `${more.length} more`, reason: more[0]!.reason }] : []), ...(said.tooLong ? [{ name: 'The end of the text', reason: 'too_long' }] : [])];
  const entry = await appendEntry(tx, conversation, {
    kind: 'message', channel: 'email', text: said.text, participantId: author.participantId, continues, limit,
    mail: { ...said.entry, htmlKey, foldedReason: author.folded, leftOut: leftOut.length > 0 ? leftOut : null },
    toClient: isShown(said, author),
  });
  await attachFiles(tx, entry, files);
  return entry;
}

/** Given to what the address receives (SU-052). One that is deleted at this moment is waited for, and left out. */
async function tag(tx: Db, conversation: SupportConversationRow, tagIds: string[]): Promise<SupportEvent[]> {
  if (tagIds.length === 0) return [];
  const t = supportTags;
  const tags = await tx.select({ id: t.id, name: t.name }).from(t).where(and(eq(t.supportDatabaseId, conversation.supportDatabaseId), inArray(t.id, tagIds))).orderBy(t.id).for('key share');
  if (tags.length === 0) return [];
  await tx.insert(supportConversationTags).values(tags.map(({ id }) => ({ conversationId: conversation.id, tagId: id }))).onConflictDoNothing();
  for (const { id, name } of tags) await appendActivity(tx, conversation, { kind: 'inlet' }, 'tag_added', { tagId: id, name });
  return [{ event: 'conversation.tagged', conversationId: conversation.id, added: tags.map(({ id }) => id), removed: [] }];
}

/** Not of whom a member added: they are somebody else, and read nothing in the application (SU-058). After a merge both requesters are one person (SU-017). */
const isTheirs = ({ addedAt }: SupportParticipantRow): boolean => addedAt === null;

/** Whoever takes part under this address: the person first, then the one whose reply address it is. */
function senderAmong(all: SupportParticipantRow[], key: string | null, reply: Place['reply']): SupportParticipantRow | null {
  const same = key === null ? [] : all.filter(({ email }) => email?.toLowerCase() === key);
  return same.find(({ isRequester }) => isRequester) ?? same.find(({ id }) => id === reply?.participantId) ?? same[0] ?? null;
}

async function add(ctx: AppContext, tx: Db, conversation: SupportConversationRow, mail: Mail, said: Said, arriving: Arriving, { reply, noRoom, touched }: Pick<Asked, 'noRoom' | 'touched'> & { reply: Place['reply'] }): Promise<string> {
  const databaseId = conversation.supportDatabaseId;
  const p = supportParticipants;
  const all = await tx.select().from(p).where(and(eq(p.conversationId, conversation.id), isNull(p.removedAt)));
  const sender = senderAmong(all, said.key, reply);

  const blocked = arriving.blocked || (sender !== null && (await isParticipantBlocked(tx, databaseId, sender)));
  if (blocked) said = { ...said, kept: withoutFiles(said.kept, 'blocked') };
  const author: Author = { participantId: sender?.id ?? null, isOwn: sender !== null && isTheirs(sender), folded: blocked ? 'blocked' : arriving.spam ? 'spam' : null };
  const counts = sender !== null && !said.automatic && author.folded === null;
  // What the person is not shown takes half of the room at most: a full conversation makes their next message open another, which they would see.
  const { supportEntriesMax } = ctx.env.limits;
  const limit = isShown(said, author) ? supportEntriesMax : Math.ceil(supportEntriesMax / 2);
  const full = await isFull(tx, conversation, limit);
  // As the person knows it: a stranger's mail that opened it changes nothing of where theirs goes.
  if (full || (counts && isClosed(await toldState(tx, conversation), ctx.now()))) {
    // What opens no conversation by itself goes in Filtered when there is no room for it, rather than nowhere.
    const next = await successorOf(tx, conversation, !counts);
    if (next !== null) throw new Elsewhere(next);
    return goOn(ctx, tx, conversation, all, sender, mail, said, arriving, author, { why: counts ? null : 'conversation_full', noRoom, touched, channelClosed: reply?.closed ?? false });
  }

  const before = await standingsOf(tx, databaseId, [conversation.id]);
  const { id: entryId } = await write(ctx, tx, conversation, said, author, { limit });
  if (author.folded !== null || said.automatic) return author.folded === 'blocked' ? BLOCKED : 'added';
  await announceMessage(tx, conversation);
  // SU-012: whoever sent it. One of a stranger stays in a conversation that was solved for long, and opens it: another would have a requester nobody proved.
  if (counts && isShown(said, author)) await applyCause(tx, conversation, 'person_message', { kind: 'person', participantId: sender.id });
  else await applyCause(tx, conversation, 'unseen_message', { kind: 'inlet' }, { entryId });
  // What waits for them goes to the address that is now the surest (SU-065).
  if (counts && (await prove(tx, sender, said))) await followAddresses(tx, conversation);
  if (reply?.closed) await appendActivity(tx, conversation, { kind: 'inlet' }, 'channel_closed');
  await queueSupportEvents(tx, databaseId, [{ event: 'message.received', conversationId: conversation.id, entryId }]);
  await tellChanges(tx, databaseId, before);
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
 * the application is, whose conversations could then be merged with the holder's own (SU-017). Answers whether it is proven only now.
 */
async function prove(tx: Db, { id, email, emailCertainty, deviceId, userId, userIdVerified }: SupportParticipantRow, { verified, key, entry }: Said): Promise<boolean> {
  const typed = emailCertainty === 'claimed' && (deviceId !== null || (userId !== null && userIdVerified));
  if (email === null || !verified || entry.mailFault !== null || emailCertainty === 'verified' || typed) return false;
  const { rowCount } = await tx.update(supportParticipants).set({ emailCertainty: 'verified' }).where(and(eq(supportParticipants.id, id), sql`lower(${supportParticipants.email}) = ${key}`));
  return rowCount === 1;
}

/** SU-005, SU-013: another conversation of the same person, whoever wrote, that names the one that is closed or full. Whoever else took part does so there (`bringParticipants`). */
async function goOn(ctx: AppContext, tx: Db, earlier: SupportConversationRow, participants: SupportParticipantRow[], sender: SupportParticipantRow | null, mail: Mail, said: Said, arriving: Arriving, author: Author, { why, noRoom, touched, channelClosed }: { why: FilteredReason | null; noRoom: boolean; touched: Set<string>; channelClosed: boolean }): Promise<string> {
  const databaseId = earlier.supportDatabaseId;
  const person = participants.find(({ isRequester }) => isRequester)!;
  const filteredReason = why ?? (await filteredFor(tx, databaseId, arriving, false, ctx.env.limits)) ?? (noRoom ? 'database_full' : null);
  const { conversation, requester, brought } = await createConversation(tx, databaseId, {
    // The person reads the subject once the team has answered: none that they did not write themselves.
    source: 'email', subject: isShown(said, author) ? said.subject : earlier.subject, language: earlier.language, attributes: earlier.attributes, continues: earlier.id, filteredReason,
    requester: asRequester(person), limit: ctx.env.limits.supportConversationsMax,
  });
  touched.add(conversation.id);
  const participantId = sender && (brought.get(sender.id) ?? requester.id);
  await write(ctx, tx, conversation, said, { ...author, participantId }, { continues: earlier.id });
  if (sender && participantId !== null && author.folded === null && !said.automatic) await prove(tx, { ...sender, id: participantId }, said);
  if (channelClosed) await appendActivity(tx, conversation, { kind: 'inlet' }, 'channel_closed');
  if (filteredReason) return filtered(tx, conversation, filteredReason);
  await announceConversation(tx, databaseId, 'support_conversation_opened', conversation.id);
  await queueSupportEvents(tx, databaseId, [{ event: 'conversation.opened', conversationId: conversation.id }]);
  // Of somebody else who takes part, it is not the one who opens it.
  if (author.isOwn && participantId !== null) await answer(ctx, tx, conversation, mail, said, participantId);
  return 'opened';
}

/**
 * Whose files are not taken at all: what comes from a blocked sender or is spam counts toward no ceiling (`isTooMuch`), and the rest is beyond it. Asked
 * before any work is done for them, of the conversation too that knows the sender's device or user ID, as far as the message says which it is.
 */
async function refusedFor(ctx: AppContext, { databaseId, reply }: Place, conversationId: string | null, mail: InboundMail): Promise<'blocked' | 'spam' | 'too_much_mail' | null> {
  const key = senderOf(mail)?.key ?? null;
  if (key !== null) {
    if (await isSenderBlocked(ctx.db, databaseId, key)) return 'blocked';
    const isProven = mail.verified && mail.read?.from?.key === key;
    const named = conversationId ?? (isProven ? await byReferences(ctx.db, databaseId, key, mail.read!.references.filter(isStorable)) : null);
    const p = supportParticipants;
    const sender = named && senderAmong(await ctx.db.select().from(p).where(and(eq(p.conversationId, named), isNull(p.removedAt))), key, reply);
    if (sender && (await isParticipantBlocked(ctx.db, databaseId, sender))) return 'blocked';
  }
  if (mail.verdicts.spam === 'fail') return 'spam';
  return (await isTooMuch(ctx.db, databaseId, ctx.env.limits)) ? 'too_much_mail' : null;
}

/**
 * What was sent is stored first, then named by the entry, and then made sure of: a stop at any point ends in the ledger, which gives the mail again.
 * An entry that is there already has its files, and only the last step may be missing. So has a message whose entry another recipient made (`deal`).
 */
async function take(ctx: AppContext, mail: InboundMail): Promise<Outcome> {
  const place = await placeOf(ctx.db, mail.recipient);
  if (!place) {
    const made = { outcome: 'nobody' };
    if (mail.verdicts.virus === 'fail') await ctx.db.transaction((tx) => dropInfected(tx, mail.id, made));
    return made;
  }
  const { databaseId, reply } = place;
  const before = await entryOfMail(ctx.db, mail.id);
  const conversationId = reply && ((await ctx.db.execute<{ id: string | null }>(sql`select ${endOf(databaseId, reply.conversationId)} as id`)).rows[0]!.id);
  const isMade = before !== null || (await isThere(ctx.db, mail, databaseId, conversationId)) || (!reply && (await goesToReply(ctx.db, mail, databaseId)));
  const kept = isMade ? NOT_LOOKED_AT : await keepFiles(ctx, databaseId, mail, await refusedFor(ctx, place, conversationId, mail));
  const made = await receive(ctx, mail, saidIn(mail, kept));
  await settleFiles(ctx, mail, kept);
  // An acknowledgement may wait.
  if (made.outcome === 'opened') nudgeDelivery(ctx);
  if (mail.verdicts.virus === 'fail' || isInfected(before ? before.leftOut : kept.leftOut)) await ctx.db.transaction((tx) => dropInfected(tx, mail.id, made));
  return made;
}

// --- The consumer ----------------------------------------------------------------------------------------

/** Registered by the server before its email worker starts: without any consumer the ledger only waits. */
export const supportConsumer: MailConsumer = {
  name: 'support',
  claims: async (tx, recipient) => (await placeOf(tx, recipient)) !== null,
  take,
  lost: async (ctx, mail, reason) => void (await receive(ctx, mail, saidOfLost(mail, reason))),
};
