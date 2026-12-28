import { createHmac } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { resolveLanguage, type NormalizedAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportDatabases, supportEmails, supportIdempotencyKeys, supportParticipants, type SupportConversationRow } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { isHeld } from '../email/hold.js';
import { queueMessage } from '../email/queue.js';
import { channelOf } from './channel.js';
import { replyAddress, replyHash } from './reply-address.js';
import { subjectOf, threadHeaders } from './support-mail.js';

/**
 * The one message that Inlet sends by itself to whoever opens a conversation by email (SU-061). It must neither reach somebody who did not
 * write, nor answer a robot, so all that forbids it is asked here again, and it is counted before it is queued, in the transaction of the entry.
 */

/** Both of a deployment's own robots: what they are sent, and what they write from, since a mailbox may forward from one to the other. */
const isOurs = async (tx: Db, key: string): Promise<boolean> =>
  (await tx.execute(sql`
    select 1 where exists (select 1 from support_addresses where address = ${key})
      or exists (select 1 from support_databases d join email_senders x on x.id = d.email_sender_id where lower(x.from_address) = ${key})`)).rows.length > 0;

const PER_HOUR = 200;
const PREFIX = 'acknowledged:';
const HOUR_MS = 3_600_000;

/**
 * Once a day an address, and so many an hour. Kept with the requests that are done once a day, as a keyed hash that names nobody, and not read from
 * the messages: those go with an erasure, or with their email database. Whoever opens a conversation holds the row of the database (`createConversation`), so that two are counted one after the other.
 */
async function mayBeSent(tx: Db, database: { id: string; secret: string }, key: string): Promise<boolean> {
  const k = supportIdempotencyKeys;
  const own = and(eq(k.supportDatabaseId, database.id), sql`starts_with(${k.key}, ${PREFIX})`);
  if ((await tx.$count(k, and(own, sql`${k.expiresAt} > now() + interval '23 hours'`))) >= PER_HOUR) return false;
  const hash = `${PREFIX}${createHmac('sha256', database.secret).update(`${PREFIX}${key}`).digest('base64url')}`;
  await tx.delete(k).where(and(eq(k.supportDatabaseId, database.id), eq(k.key, hash), sql`${k.expiresAt} <= now()`));
  const { rowCount } = await tx.insert(k).values({ supportDatabaseId: database.id, key: hash, requestHash: '', answer: {}, expiresAt: sql`now() + interval '24 hours'` }).onConflictDoNothing();
  return rowCount === 1;
}

/**
 * For a conversation that has just been opened, not in Filtered, by a message that its provider vouches for and that is neither automatic nor of a list.
 * `participantId` is who wrote, from `to`. It throws only for a fault of ours: what refuses the message costs nobody their entry. None is sent for a mail that was there before a restore, whose
 * sender may have had it, nor for one received more than an hour ago, which waited for a release or behind others, nor while support is held, nor through a channel that does not work: hours later it says nothing.
 */
export async function acknowledge(ctx: AppContext, tx: Db, conversation: SupportConversationRow, { participantId, to, messageId, receivedAt }: { participantId: string; to: NormalizedAddress; messageId: string | null; receivedAt: Date }): Promise<void> {
  const [database] = await tx.select().from(supportDatabases).where(eq(supportDatabases.id, conversation.supportDatabaseId));
  if (!database?.acknowledges || receivedAt.getTime() < ctx.now() - HOUR_MS || isHeld(ctx, database) || (database.holdSince !== null && receivedAt <= database.holdSince)) return;
  const language = resolveLanguage(conversation.language, Object.keys(database.acknowledgements), database.defaultLanguage);
  const text = database.acknowledgements[language];
  const channel = await channelOf(tx, database);
  if (text === undefined || !channel || channel.problem !== null || (await isOurs(tx, to.key))) return;
  const { emailDatabase, sender, domain } = channel;
  try {
    // A savepoint, the count included.
    await tx.transaction(async (nested) => {
      if (!(await mayBeSent(nested, database, to.key))) return;
      const id = newId('emailMessage');
      await queueMessage(ctx, nested, emailDatabase, {
        id, causedBy: null, to, contactId: null, sendingId: null, recipientName: null, sendingKind: 'support', stream: 'transactional', labels: ['support'], language,
        content: 'elsewhere', values: {}, storeContent: false, senderId: sender.id, senderAddress: sender.fromAddress,
      });
      await nested.update(supportParticipants).set({ replyHash: replyHash(replyAddress(database, participantId, domain).split('@')[0]!) }).where(eq(supportParticipants.id, participantId));
      await nested.insert(supportEmails).values({
        messageId: id, supportDatabaseId: database.id, kind: 'acknowledgement', conversationId: conversation.id, participantId, entryIds: [], text, replyDomain: domain,
        sender: { name: sender.fromName, address: sender.fromAddress, replyTo: null, postalAddress: null },
        subject: subjectOf({ ...conversation, publicName: database.publicName, answered: true, wrote: true }),
        headers: [{ name: 'Auto-Submitted', value: 'auto-replied' }, ...threadHeaders(messageId === null ? [] : [messageId])],
      });
    });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    ctx.log.warn({ code: error.code, supportDatabaseId: database.id }, 'an acknowledgement could not be queued');
  }
}
