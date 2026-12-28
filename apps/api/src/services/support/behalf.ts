import { eq, sql } from 'drizzle-orm';
import { subjectFrom } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { supportParticipants, type SupportConversationRow, type SupportParticipantRow } from '../../db/schema.js';
import type { SupportDatabaseAccess } from '../access.js';
import { changeTags } from './changes.js';
import { asRequester, isClosed } from './client.js';
import { once, type Opened } from './idempotency.js';
import { personSees } from './live.js';
import { announceConversation, announceMessage } from './notices.js';
import { outsideAddress, refuseBlockedPerson } from './participants.js';
import { holdDeviceOf, userOwner } from './proof.js';
import { appendEntry, applyCause, createConversation, isFull, lockConversation, shareDatabase, toldState } from './timeline.js';
import { readersOf } from './triage.js';
import { queueSupportEvents, standingsOf, tellChanges } from './webhook-events.js';

/**
 * SU-074: what a backend says in a person's name, to bring in a channel Inlet does not have. By a secret key,
 * over the API alone. To the person it is a message of theirs like another; the team sees which key added it,
 * and it gives a key no right to reply (SU-151).
 *
 * The answer is IDs: whoever holds the key learns nothing that the person could read, and no device is made.
 * The limits are those of the database (SU-005): a bridge may bring a hundred messages of one person at once.
 */

export type BehalfInput = {
  text: string;
  /** Verified: a secret key gives it. */
  userId?: string | undefined;
  /** Vouched. */
  email?: string | undefined;
  name?: string | null | undefined;
  /** Where it comes from, in the team's words. */
  source?: string | null | undefined;
  tags?: string[] | undefined;
  attributes?: Record<string, string | number | boolean> | undefined;
};

const append = (ctx: AppContext, tx: Db, conversation: SupportConversationRow, person: SupportParticipantRow, credentialId: string, text: string, continues?: string) =>
  appendEntry(tx, conversation, { kind: 'message', participantId: person.id, preparedByCredentialId: credentialId, text, continues: continues ?? null, limit: ctx.env.limits.supportEntriesMax });

export async function openOnBehalf(ctx: AppContext, { database }: SupportDatabaseAccess, credentialId: string, input: BehalfInput, idempotencyKey: string | null = null): Promise<Opened> {
  const { text, userId, email, name, source, tags, attributes } = input;
  const owners = userId === undefined ? [] : [userOwner(database.id, userId)];
  const { supportConversationsMax: limit, supportTagsMax } = ctx.env.limits;
  let id = '';
  try {
    return await once(ctx, database, idempotencyKey, { open: input }, async (tx) => {
      const address = email === undefined ? null : (await outsideAddress(tx, database.id, email)).address;
      await refuseBlockedPerson(tx, database.id, owners, address);
      const { conversation, requester } = await createConversation(tx, database.id, {
        source: 'backend',
        sourceLabel: source || null,
        subject: subjectFrom(text),
        attributes: attributes ?? {},
        requester: { ...(userId !== undefined && { userId, userIdVerified: true }), ...(address !== null && { email: address, emailCertainty: 'vouched' as const }), name: name || null },
        limit,
      });
      id = conversation.id;
      const entry = await append(ctx, tx, conversation, requester, credentialId, text);
      if (tags) await changeTags(tx, conversation, { kind: 'key', id: credentialId }, { add: tags }, supportTagsMax);
      await announceConversation(tx, database.id, 'support_conversation_opened', id);
      await queueSupportEvents(tx, database.id, [{ event: 'conversation.opened', conversationId: id }]);
      return { conversationId: id, number: conversation.number, entryId: entry.id, continues: null };
    });
  } finally {
    personSees(owners, id);
  }
}

/** To any conversation, whoever opened it. One closed for more than 30 days, or full, gets another, as for the person's own message (SU-005, SU-013). */
export async function addOnBehalf(ctx: AppContext, { database }: SupportDatabaseAccess, credentialId: string, conversationId: string, text: string, idempotencyKey: string | null = null): Promise<Opened> {
  const touched: string[] = [];
  try {
    return await once(ctx, database, idempotencyKey, { add: text, to: conversationId }, async (tx) => {
      await shareDatabase(tx, database.id);
      await holdDeviceOf(tx, database.id, conversationId);
      const conversation = await lockConversation(tx, database.id, conversationId);
      touched.push(conversation.id);
      const [person] = await tx.select().from(supportParticipants).where(sql`${eq(supportParticipants.conversationId, conversation.id)} and ${supportParticipants.isRequester}`);
      await refuseBlockedPerson(tx, database.id, await readersOf(tx, database.id, [conversation.id]), person!.emailCertainty === 'claimed' ? null : person!.email);

      if (isClosed(await toldState(tx, conversation), ctx.now()) || (await isFull(tx, conversation, ctx.env.limits.supportEntriesMax))) {
        const { sourceLabel, language, attributes } = conversation;
        const next = await createConversation(tx, database.id, { source: 'backend', sourceLabel, subject: subjectFrom(text), language, attributes, continues: conversation.id, requester: asRequester(person!), limit: ctx.env.limits.supportConversationsMax });
        touched.push(next.conversation.id);
        const entry = await append(ctx, tx, next.conversation, next.requester, credentialId, text, conversation.id);
        await announceConversation(tx, database.id, 'support_conversation_opened', next.conversation.id);
        await queueSupportEvents(tx, database.id, [{ event: 'conversation.opened', conversationId: next.conversation.id }]);
        return { conversationId: next.conversation.id, number: next.conversation.number, entryId: entry.id, continues: conversation.id };
      }
      const before = await standingsOf(tx, database.id, [conversation.id]);
      const entry = await append(ctx, tx, conversation, person!, credentialId, text);
      await announceMessage(tx, conversation);
      await applyCause(tx, conversation, 'person_message', { kind: 'person', participantId: person!.id });
      await queueSupportEvents(tx, database.id, [{ event: 'message.received', conversationId: conversation.id, entryId: entry.id }]);
      await tellChanges(tx, database.id, before);
      return { conversationId: conversation.id, number: conversation.number, entryId: entry.id, continues: null };
    });
  } finally {
    // Asked after the commit, as `changing` does.
    if (touched.length > 0) {
      const owners = await readersOf(ctx.db, database.id, touched);
      for (const id of touched) personSees(owners, id);
    }
  }
}
