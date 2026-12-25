import { and, eq, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { type Attributes } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailContentVersions, emailDatabases, emailLists, emailNewsletters, emailSendings } from '../../db/schema.js';
import { contactTemplateValues } from './content.js';
import { lockEmailDatabase } from './databases.js';
import { keepRead, senderAt } from './messages.js';
import { createdAtOf, leavesFrom, PRIORITY } from './queue.js';
import { createMessages } from './states.js';
import { listWords } from './subscriptions-confirmation.js';

/**
 * From who was drawn to their messages (EM-604): all `pending`, a thousand places at a time, each batch with the
 * place it reached in one transaction. So whatever stops it, it goes on from `staged_place`, and makes neither a
 * second message for somebody nor none. Whether each may still receive theirs is asked again when it leaves (EM-054).
 */

const BATCH = 1_000;
/** A pause or a hold stops what leaves, not what is made ready. */
const STAGED_IN: ReadonlySet<string> = new Set(['sending', 'paused', 'held']);

type Person = {
  id: string; place: number; variant: string | null; edition: string; address: string; key: string;
  first_name: string | null; last_name: string | null; company: string | null; language: string | null; attributes: Attributes; tags: string[] | null; lists: string[] | null;
};

/**
 * Makes the messages that are missing. True when none is left to make, whatever the reason: they are all there, or
 * the sending has ended, is gone, or has nobody drawn yet, as one held at its time. `staged_at` says which. False when
 * `stopping` said so before.
 */
export async function stageMessages(ctx: AppContext, sendingId: string, stopping: () => boolean = () => false): Promise<boolean> {
  try {
    while (!stopping()) if (await stageBatch(ctx, sendingId)) return true;
    return false;
  } catch (error) {
    if ((error as { code?: unknown }).code === 'email_database_not_found') return true;
    throw error;
  }
}

/** One batch. Locks: database, contacts, sending, then the messages and their counters. */
const stageBatch = (ctx: AppContext, sendingId: string): Promise<boolean> =>
  ctx.db.transaction(async (tx) => {
    const [seen] = await tx.select().from(emailSendings).where(eq(emailSendings.id, sendingId));
    if (!seen || !STAGED_IN.has(seen.state) || seen.audienceSize === null || seen.stagedAt !== null) return true;
    const { emailDatabaseId: databaseId, audienceSize, version, contentVersionId, stream, listId, stagedPlace } = seen;
    if (version === null || contentVersionId === null || (stream !== 'marketing' && stream !== 'service')) throw new Error(`The sending ${sendingId} is staged without what was frozen.`);
    await lockEmailDatabase(tx, databaseId);
    const [content] = await tx.select({ reads: emailContentVersions.valuesRead, sender: emailContentVersions.sender }).from(emailContentVersions).where(eq(emailContentVersions.id, contentVersionId));
    if (!content) throw new Error(`The content of the sending ${sendingId} is gone.`);

    // Held until the batch is written: a deletion, an erasure or a new address either came before, or finds the message.
    const to = Math.min(audienceSize, stagedPlace + BATCH);
    const { rows: people } = await tx.execute<Person>(sql`
      select c.id, a.place, a.variant, a.language as edition, c.address, c.address_normalized as key, c.first_name, c.last_name, c.company, c.language, c.attributes,
        ${content.reads.includes('tag') ? sql`array(select t.tag from email_contact_tags t where t.contact_id = c.id)` : sql`null::text[]`} as tags,
        ${content.reads.includes('list') ? sql`array(select l.key from email_subscriptions s join email_lists l on l.id = s.list_id where s.contact_id = c.id and s.state = 'subscribed')` : sql`null::text[]`} as lists
      from email_audience a join email_contacts c on c.id = a.contact_id
      where a.sending_id = ${sendingId} and a.place > ${stagedPlace} and a.place <= ${to} and not a.held_out
      order by c.id for key share of c`);
    const [now] = await tx.select().from(emailSendings).where(eq(emailSendings.id, sendingId)).for('no key update');
    // Another was faster, or a person stopped it, or began it again: the next batch looks anew.
    if (!now || now.state !== seen.state || now.stagedPlace !== stagedPlace || now.salt !== seen.salt || now.contentVersionId !== contentVersionId) return false;
    const at = new Date();
    await tx.update(emailSendings).set({ stagedPlace: to, ...(to >= audienceSize ? { stagedAt: at } : {}) }).where(eq(emailSendings.id, sendingId));
    if (people.length === 0) return to >= audienceSize;

    const [database] = await tx.select().from(emailDatabases).where(eq(emailDatabases.id, databaseId));
    const [list] = listId === null ? [] : await tx.select().from(emailLists).where(and(eq(emailLists.id, listId), eq(emailLists.emailDatabaseId, databaseId)));
    const [newsletter] = seen.newsletterId === null ? [] : await tx.select({ counts: emailNewsletters.frequencyCap }).from(emailNewsletters).where(eq(emailNewsletters.id, seen.newsletterId));
    const { senderDomain, onTestConnection } = await leavesFrom(tx, databaseId, { stream, senderAddress: content.sender.address });
    const senderId = version.senderId ?? (await senderAt(tx, databaseId, content.sender.address));
    const createdAt = createdAtOf(ctx, database!, at);
    await createMessages(tx, people.map((one) => ({
      id: newId('emailMessage'),
      emailDatabaseId: databaseId,
      contactId: one.id,
      address: one.address,
      addressNormalized: one.key,
      recipientDomain: one.key.split('@').at(-1)!,
      sendingKind: seen.kind,
      sendingId,
      // The wave is written when it is released, since the plan may change until then.
      variant: one.variant,
      place: one.place,
      stream,
      listId,
      causedByUserId: seen.startedByUserId,
      causedByCredentialId: seen.startedByCredentialId,
      language: one.edition,
      contentVersionId,
      values: {
        ...keepRead(content, contactTemplateValues({ firstName: one.first_name, lastName: one.last_name, company: one.company, language: one.language, attributes: one.attributes, tags: one.tags ?? [], lists: one.lists ?? [] })),
        ...(list ? { list_name: listWords(database!, list, one.edition).name } : {}),
      },
      senderId,
      senderDomain,
      priority: PRIORITY[stream],
      // `not_before` is PostgreSQL's own time, which the claim compares it with.
      onTestConnection,
      // EM-620, EM-474: a campaign always, an issue when its newsletter says so. Service messages are outside the cap (EM-623).
      countsTowardCap: stream === 'marketing' && (seen.kind === 'campaign' || newsletter?.counts === true),
      state: 'pending' as const,
      stateAt: at,
      createdAt,
    })));
    return to >= audienceSize;
  });
