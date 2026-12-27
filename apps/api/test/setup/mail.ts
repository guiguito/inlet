import { eq, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import type { AppContext } from '../../src/context.js';
import { emailContacts, emailDatabases, emailLists, emailMessages, emailSendBatches, type EmailDatabaseRow } from '../../src/db/schema.js';
import { sealSecret } from '../../src/services/secrets.js';
import { freezeContent } from '../../src/services/email/content.js';
import { figuresOf, moveCounters } from '../../src/services/email/counters.js';
import { Delivery } from '../../src/services/email/delivery.js';
import { processAll } from '../../src/services/email/worker.js';
import { addressHash } from '../../src/services/email/suppressions.js';

/** What tests of delivery do all the time, under the API: a connection to the fake provider, staged rows, the queue run once. */

export const FAKE_SECRET = 'a-signing-secret-of-the-fake-provider';

/** A connection of the fake provider with a verified domain, a sender on it, and the streams named on both. */
export async function connectFake(ctx: AppContext, databaseId: string, options: { streams?: string[]; domain?: string; signingSecret?: string | null; capabilities?: unknown } = {}): Promise<{ connectionId: string; senderId: string; domain: string }> {
  const { streams = ['transactional', 'service', 'marketing'], domain = 'mail.example.com', signingSecret = FAKE_SECRET } = options;
  const connectionId = newId('emailConnection');
  const senderId = newId('emailSender');
  await ctx.db.execute(sql`
    insert into email_connections (id, email_database_id, name, provider, state, last_check_at, next_check_at, credential_encrypted, credential_hint, signing_secret_encrypted, capabilities)
    values (${connectionId}, ${databaseId}, 'Fake account', 'fake', 'ready', now(), now() + interval '1 day', ${sealSecret(ctx, 'connectionCredential', connectionId, JSON.stringify({ apiKey: 'fake-api-key-0123456789' }))}, '…6789',
      ${signingSecret === null ? null : sealSecret(ctx, 'connectionSigningSecret', connectionId, signingSecret)}, ${JSON.stringify(options.capabilities ?? {})}::jsonb)`);
  await ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values (${newId('emailDomain')}, ${databaseId}, ${connectionId}, ${domain}, 'verified')`);
  await ctx.db.execute(sql`insert into email_senders (id, email_database_id, label, from_name, from_address, from_domain, postal_address) values (${senderId}, ${databaseId}, 'Harbour', 'Harbour', ${`hello@${domain}`}, ${domain}, '1 Quay Street')`);
  for (const stream of streams) await ctx.db.execute(sql`update email_stream_assignments set connection_id = ${connectionId}, default_sender_id = ${senderId} where email_database_id = ${databaseId} and stream = ${stream}`);
  return { connectionId, senderId, domain };
}

/** `clientOf` caches by settings: a connection that changes in SQL is another one for it. */
export const databaseRow = async (ctx: AppContext, id: string): Promise<EmailDatabaseRow> => (await ctx.db.select().from(emailDatabases).where(eq(emailDatabases.id, id)))[0]!;

export async function marketingVersion(ctx: AppContext, databaseId: string, senderId: string, kind: 'marketing' | 'service' = 'marketing', markdownText = 'Hello {{first_name | "there"}}'): Promise<string> {
  const database = await databaseRow(ctx, databaseId);
  return freezeContent(ctx, ctx.db, database, {
    sendingKind: 'campaign', sendingId: 'cmp_1', kind, senderId,
    content: { en: { format: 'blocks', subject: 'News for {{first_name | "you"}}', preheader: 'p', blocks: [{ type: 'text', text: markdownText }] } } as never,
  });
}

/**
 * Marketing or service rows as Release 11 will stage them: `n` contacts, subscribed to the first list, and a
 * message for each. In SQL, so that a hundred thousand take seconds.
 */
export async function stageBulk(ctx: AppContext, databaseId: string, senderDomain: string, versionId: string, n: number, options: { stream?: 'marketing' | 'service'; prefix?: string; sendingId?: string; state?: string } = {}): Promise<{ listId: string }> {
  const { stream = 'marketing', prefix = 'p', sendingId = 'cmp_1', state = 'queued' } = options;
  const database = await databaseRow(ctx, databaseId);
  const [list] = await ctx.db.select().from(emailLists).where(eq(emailLists.emailDatabaseId, databaseId)).limit(1);
  // What the queue asks before each attempt (EM-228): a sending that nobody holds, and whose waves are all released.
  await ctx.db.execute(sql`
    insert into email_sendings (id, email_database_id, kind, name, state, draft, stream, list_id, started_at, audience_size, staged_at)
    values (${sendingId}, ${databaseId}, 'campaign', 'Spring', 'sending', '{}', ${stream}::inlet_email_stream, ${stream === 'marketing' ? list!.id : null}, now(), 0, now())
    on conflict (id) do nothing`);
  // The hash is made as `addressHash` makes it, so that suppressions and links find it.
  await ctx.db.execute(sql`
    insert into email_contacts (id, email_database_id, address, address_normalized, address_hash, first_name, source)
    select ${`ctc_${databaseId.slice(4)}_${prefix}`} || i, ${databaseId}, ${prefix} || i || '@example.com', ${prefix} || i || '@example.com', 'x' || i || ${prefix} || ${databaseId}, 'P' || i, 'import' from generate_series(1, ${n}) i`);
  if (n <= 2_000) {
    const rows = await ctx.db.select({ id: emailContacts.id, key: emailContacts.addressNormalized }).from(emailContacts).where(eq(emailContacts.emailDatabaseId, databaseId));
    await ctx.db.execute(sql`update email_contacts c set address_hash = r.hash from jsonb_to_recordset(${JSON.stringify(rows.map(({ id, key }) => ({ id, hash: addressHash(database, { key }) })))}::jsonb) r (id text, hash text) where c.id = r.id`);
  }
  await ctx.db.execute(sql`insert into email_subscriptions (contact_id, list_id, state, source) select id, ${list!.id}, 'subscribed', 'import' from email_contacts where email_database_id = ${databaseId} on conflict do nothing`);
  await ctx.db.execute(sql`
    insert into email_messages (id, email_database_id, contact_id, address, address_normalized, recipient_domain, sending_kind, sending_id, place, stream, list_id, language, content_version_id, values, sender_domain, priority, state)
    select ${`msg_${databaseId.slice(4)}_${prefix}`} || i, ${databaseId}, ${`ctc_${databaseId.slice(4)}_${prefix}`} || i, ${prefix} || i || '@example.com', ${prefix} || i || '@example.com', 'example.com', 'campaign', ${sendingId}, i, ${stream}::inlet_email_stream,
      ${stream === 'marketing' ? list!.id : null}, 'en', ${versionId}, jsonb_build_object('first_name', 'P' || i), ${senderDomain}, ${stream === 'marketing' ? 3 : 2}, ${state}::inlet_email_message_state from generate_series(1, ${n}) i`);
  // What `queueMessage` counts when it inserts one.
  if (n <= 2_000) {
    const staged = (await messagesOf(ctx, databaseId)).filter((message) => message.sendingId === sendingId && message.id.startsWith(`msg_${databaseId.slice(4)}_${prefix}`));
    await ctx.db.transaction((tx) => moveCounters(tx, staged.map((after) => ({ before: null, after }))));
  }
  return { listId: list!.id };
}

export const deliver = async (ctx: AppContext): Promise<void> => new Delivery(ctx).drain();
export const settleEvents = (ctx: AppContext): Promise<void> => processAll(ctx);

export const messagesOf = (ctx: AppContext, databaseId: string) => ctx.db.select().from(emailMessages).where(eq(emailMessages.emailDatabaseId, databaseId)).orderBy(emailMessages.place, emailMessages.createdAt);
export const batchesOf = (ctx: AppContext, databaseId: string) => ctx.db.select().from(emailSendBatches).where(eq(emailSendBatches.emailDatabaseId, databaseId)).orderBy(emailSendBatches.firstAttemptAt);

export async function stateCounts(ctx: AppContext, databaseId: string): Promise<Record<string, number>> {
  const rows = await ctx.db.execute<{ state: string; n: string }>(sql`select state, count(*) as n from email_messages where email_database_id = ${databaseId} group by state`);
  return Object.fromEntries(rows.rows.map(({ state, n }) => [state, Number(n)]));
}

/** The counters as the messages say they should be, and as they are, both without zeros: equal, or something moved them by itself (EM-103). */
export async function countersAndTruth(ctx: AppContext, databaseId: string): Promise<{ counted: Record<string, number>; truth: Record<string, number> }> {
  const truth: Record<string, number> = {};
  for (const message of await messagesOf(ctx, databaseId)) {
    if (message.sendingKind === 'test' || message.sendingKind === 'diagnostic') continue;
    for (const { figure, day } of figuresOf(message)) truth[`${day} ${figure}`] = (truth[`${day} ${figure}`] ?? 0) + 1;
  }
  const counted: Record<string, number> = {};
  const rows = await ctx.db.execute<Record<string, unknown>>(sql`select * from email_counters where email_database_id = ${databaseId} and dimension = 'total'`);
  for (const row of rows.rows) {
    const { day, ...rest } = row;
    for (const [name, value] of Object.entries(rest)) {
      if (typeof value !== 'number' || value === 0 || name === 'wave') continue;
      const figure = name.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase());
      const key = `${String(day)} ${figure}`;
      counted[key] = (counted[key] ?? 0) + value;
    }
  }
  return { counted, truth };
}
