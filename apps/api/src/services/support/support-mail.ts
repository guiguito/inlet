import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import { escapeHtml, fillWords, wordsFor } from '@inlet/shared/email';
import { replyHtml, replyText } from '@inlet/shared/support-markdown';
import type { Db } from '../../db/index.js';
import { supportAttachments, supportDatabases, supportEmails, supportEntries, type SupportConversationRow } from '../../db/schema.js';
import type { ContentSource } from '../email/outgoing.js';
import { grouped } from '../email/suppressions.js';
import { ratingToken } from './ratings.js';
import { replyAddress, withoutReplyAddresses } from './reply-address.js';

/**
 * What an email of a conversation says (SU-066, SU-081): the replies it names, read from the timeline when it leaves, under what was frozen
 * in `support_emails` when it was queued. Nothing of the earlier exchange, no tracking, and no link of Inlet's but that of a rating (SU-125). The email side asks through `supportSource`.
 */

type Header = { name: string; value: string };

// --- What is frozen when it is queued --------------------------------------------------------------------

/** Of sources whose subject is what somebody typed into something else than a message of theirs: it could be mailed to a stranger whose address they typed too. */
const TYPED_ELSEWHERE: ReadonlySet<SupportConversationRow['source']> = new Set(['app', 'submission', 'backend']);

/** One that goes on from another may have its subject, whatever it began with. */
export const beganByEmail = ({ source, continues }: Pick<SupportConversationRow, 'source' | 'continues'>): boolean => source === 'email' && continues === null;

/** To whoever has not written, so that nothing is said to be theirs. */
export const openingSubject = (language: string | null, publicName: string): string => fillWords(wordsFor(language).words.supportMessage.openingSubject, { sender: publicName });

/** `answered`: somebody has written in it from the address it goes to, which is then no stranger's. `wrote`: as in `introduction`. */
export function subjectOf({ publicName, answered, wrote, ...conversation }: Pick<SupportConversationRow, 'source' | 'subject' | 'language' | 'continues'> & { publicName: string; answered: boolean; wrote: boolean }): string {
  const { source, subject, language } = conversation;
  if (!answered && (TYPED_ELSEWHERE.has(source) || (source === 'email' && !beganByEmail(conversation)))) return !wrote ? openingSubject(language, publicName) : fillWords(wordsFor(language).words.supportMessage.subject, { sender: publicName });
  if (!answered && source === 'team') return subject;
  return /^\s*re\s*:/i.test(subject) ? subject : `Re: ${subject}`;
}

/** `wrote`: they had written to the team, or somebody had under their address. */
export const introduction = (language: string | null, publicName: string, wrote: boolean): string => fillWords(wordsFor(language).words.supportMessage[wrote ? 'introduction' : 'opening'], { sender: publicName });

/** One word of ASCII between brackets: it was written by whoever sent it, and goes in a header. */
const MESSAGE_ID = /^<[!-;=?-~]+>$/;
/** Amazon SES takes 996 characters with the name of the header. */
const HEADER_MAX = 980;

/** RFC 5322, 3.6.4: the first message and as many of the last as there is room for. */
export function threadHeaders(messageIds: readonly string[]): Header[] {
  const ids = [...new Set(messageIds)].filter((id) => id.length <= HEADER_MAX && MESSAGE_ID.test(id));
  const last = ids.at(-1);
  if (last === undefined) return [];
  const named = [last];
  let room = HEADER_MAX - last.length;
  const add = (id: string, at: number): boolean => {
    if (id.length + 1 > room) return false;
    named.splice(at, 0, id);
    room -= id.length + 1;
    return true;
  };
  const first = ids.length > 1 && add(ids[0]!, 0) ? 1 : 0;
  for (const id of ids.slice(1, -1).reverse()) if (!add(id, first)) break;
  return [{ name: 'In-Reply-To', value: last }, { name: 'References', value: named.join(' ') }];
}

// --- What is written when it leaves -----------------------------------------------------------------------

/** SU-125: the question at the foot, and where it is answered. */
type Question = { question: string; link: string; address: string };
/** HTML and text of the same nodes. `dir="auto"`: each reply may be in a language of its own. */
export function bodyOf(line: string | null, replies: readonly string[], asks: Question | null = null): { html: string; text: string } {
  const foot = asks === null ? [] : [`<p dir="auto" style="margin-top:2em">${escapeHtml(asks.question)}<br><a href="${escapeHtml(asks.address)}">${escapeHtml(asks.link)}</a></p>`];
  const said = [...(line === null ? [] : [`<p dir="auto">${escapeHtml(line)}</p>`]), ...replies.map((markdown) => `<div dir="auto">${replyHtml(markdown)}</div>`), ...foot];
  return {
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body style="font-family:sans-serif;font-size:15px;line-height:1.5">${said.join('')}</body></html>`,
    text: [...(line === null ? [] : [line]), ...replies.map(replyText), ...(asks === null ? [] : [`${asks.question}\n${asks.link}: ${asks.address}`])].join('\n\n'),
  };
}

const EXTENSIONS: Record<string, string> = { 'image/webp': 'webp', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif' };
/** An image is stored in another format than it was uploaded in, under the name it had. */
const nameOf = ({ name, storedType }: { name: string; storedType: string }): string => (EXTENSIONS[storedType] ? `${name.replace(/\.\w{1,5}$/, '')}.${EXTENSIONS[storedType]}` : name);

type Signed = { markdown: string; signature: string | null };
/** SU-066: under each reply that of its author, since an email may join those of several. One that follows another with the same leaves it to the last. */
export const signed = (replies: readonly Signed[]): string[] =>
  replies.flatMap(({ markdown, signature }, i) => (signature !== null && replies[i + 1]?.signature !== signature ? [markdown, signature] : [markdown]));

/** Registered by the server before the email worker starts. */
export const supportSource: ContentSource = {
  async read(db, messageIds) {
    const m = supportEmails;
    const e = supportEntries;
    const a = supportAttachments;
    const emails = await db.select({ email: m, secret: supportDatabases.secret }).from(m).innerJoin(supportDatabases, eq(supportDatabases.id, m.supportDatabaseId)).where(inArray(m.messageId, messageIds));
    const ids = [...new Set(emails.flatMap(({ email }) => email.entryIds))];
    // Replies that have left their ten seconds, and never a note.
    const entries = new Map((await db.select({ id: e.id, markdown: e.markdown, signature: e.signature }).from(e).where(and(inArray(e.id, ids), eq(e.kind, 'reply'), isNotNull(e.releasedAt)))).map(({ id, markdown, signature }) => [id, { markdown: markdown!, signature }]));
    const files = grouped(await db.select({ entryId: a.entryId, storageKey: a.storageKey, name: a.name, storedType: a.storedType, bytes: a.bytes }).from(a).where(inArray(a.entryId, ids)).orderBy(asc(a.position), asc(a.id)), ({ entryId }) => entryId!);
    return new Map(emails.flatMap(({ email: { messageId, kind, entryIds, participantId, replyDomain, sender, subject, headers, text: line, asks }, secret }) => {
      // Whole or not at all: with a reply missing it would be another email than the one that was attempted.
      if (participantId === null || replyDomain === null || (kind === 'reply' ? entryIds.length === 0 : line === null) || entryIds.some((id) => !entries.has(id))) return [];
      // Not once the reply that solved it was read in the application, and is in it no more.
      const question = asks && entryIds.includes(asks.entryId) ? { ...asks, address: `${asks.address}${ratingToken({ secret }, asks.conversationId, new Date(asks.solution))}` } : null;
      return [[messageId, {
        from: sender,
        replyTo: replyAddress({ secret }, participantId, replyDomain),
        subject, headers,
        // SU-061: an acknowledgement is what an Admin wrote, and nothing else.
        ...(kind === 'reply' ? bodyOf(line, signed(entryIds.map((id) => entries.get(id)!)), question) : bodyOf(null, [line!])),
        files: entryIds.flatMap((id) => files.get(id) ?? []).map((file) => ({ storageKey: file.storageKey, bytes: file.bytes, filename: nameOf(file), contentType: file.storedType })),
      }] as const];
    }));
  },
  async link(db: Db, messageIds) {
    const m = supportEmails;
    const rows = await db.select({ messageId: m.messageId, supportDatabaseId: m.supportDatabaseId, conversationId: m.conversationId }).from(m).where(and(inArray(m.messageId, messageIds), isNotNull(m.conversationId)));
    return new Map(rows.map(({ messageId, supportDatabaseId, conversationId }) => [messageId, { supportDatabaseId, conversationId: conversationId! }]));
  },
  clean: withoutReplyAddresses,
};
