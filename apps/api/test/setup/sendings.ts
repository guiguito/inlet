import { eq, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { sendingDraftSchema, type SendingDraft } from '@inlet/shared/email';
import type { z } from 'zod';
import type { AppContext } from '../../src/context.js';
import { emailAudience, emailContacts, emailMessages, emailSendings } from '../../src/db/schema.js';
import { freezeContent, variantsOf } from '../../src/services/email/content.js';
import { drawAudience } from '../../src/services/email/audience.js';
import { withNewsletter } from '../../src/services/email/sending-states.js';
import { stageMessages } from '../../src/services/email/staging.js';
import { addressHash } from '../../src/services/email/suppressions.js';
import { databaseRow } from './mail.js';

/** What tests of sendings do under the API: people, a sending as it is once frozen and started, its audience and its messages. */

export const edition = (subject: string, text: string) => ({ format: 'blocks' as const, subject, preheader: 'p', blocks: [{ type: 'text' as const, text }] });
export const CONTENT = { en: edition('News for {{first_name | "you"}}', 'Hello {{first_name | "there"}}') };
export const draftOf = (draft: z.input<typeof sendingDraftSchema> = {}): SendingDraft => sendingDraftSchema.parse({ name: 'Spring', content: CONTENT, ...draft });

type People = { prefix?: string; lists?: string[]; state?: 'subscribed' | 'pending' | 'unsubscribed'; language?: string | null; tags?: string[]; firstName?: string | null; /** Of the nth, for a draw that is the same each time: with the salt, an ID decides everything. */ id?: (n: number) => string };

/** `n` contacts, `{prefix}1@example.com` on, with the hash of their address and, on each list, a subscription in one state. Answers their IDs. */
export async function addPeople(ctx: AppContext, databaseId: string, n: number, { prefix = 'p', lists = [], state = 'subscribed', language = null, tags = [], firstName = 'Ada', id = () => newId('emailContact') }: People = {}): Promise<string[]> {
  const database = await databaseRow(ctx, databaseId);
  const people = Array.from({ length: n }, (_, i) => ({ id: id(i + 1), key: `${prefix}${i + 1}@example.com` }));
  const rows = people.map(({ id, key }) => ({ id, emailDatabaseId: databaseId, address: key, addressNormalized: key, addressHash: addressHash(database, { key }), firstName, language, source: 'import' as const }));
  for (let i = 0; i < rows.length; i += 2_000) await ctx.db.insert(emailContacts).values(rows.slice(i, i + 2_000));
  const ids = people.map(({ id }) => id);
  for (const list of lists) await ctx.db.execute(sql`insert into email_subscriptions (contact_id, list_id, state, source) select unnest(${sql.param(ids)}::text[]), ${list}, ${state}, 'import'`);
  // As autovacuum would: the plan of a count is made for the thousands there are.
  if (n >= 2_000) await ctx.db.execute(sql`analyze email_contacts, email_subscriptions`);
  for (const tag of tags) await ctx.db.execute(sql`insert into email_contact_tags (contact_id, tag_normalized, tag, email_database_id) select unnest(${sql.param(ids)}::text[]), ${tag.toLowerCase()}, ${tag}, ${databaseId}`);
  return ids;
}

type Row = Partial<typeof emailSendings.$inferInsert>;

/** A campaign that has just started: its draft is its version, its content is frozen, and nobody is drawn yet. An issue has the choices of its newsletter, and the list and the sender it is given. */
export async function startedSending(ctx: AppContext, databaseId: string, input: z.input<typeof sendingDraftSchema>, row: Row = {}): Promise<string> {
  const draft = draftOf(input);
  const id = row.id ?? newId('emailCampaign');
  const contentVersionId = await freezeContent(ctx, ctx.db, await databaseRow(ctx, databaseId), {
    sendingKind: 'campaign', sendingId: id, kind: draft.stream, senderId: draft.senderId, content: draft.content, variants: variantsOf(draft.content, draft.test),
  });
  const newsletter = row.newsletterId ? (await withNewsletter(ctx.db, { newsletterId: row.newsletterId }, draft)).newsletter : undefined;
  await ctx.db.insert(emailSendings).values({ id, emailDatabaseId: databaseId, kind: 'campaign', name: draft.name, state: 'sending', draft, version: { ...draft, ...(newsletter ? { newsletter } : {}) }, versionRevision: 0, contentVersionId, stream: draft.stream, listId: draft.listId, startedAt: new Date(), ...row });
  return id;
}

export const draw = async (ctx: AppContext, id: string): Promise<number> => (await ctx.db.transaction((tx) => drawAudience(ctx, tx, { id }, new Date(ctx.now())))).size;
export async function stage(ctx: AppContext, id: string): Promise<boolean> {
  await draw(ctx, id);
  return stageMessages(ctx, id);
}

export const sendingRow = async (ctx: AppContext, id: string) => (await ctx.db.select().from(emailSendings).where(eq(emailSendings.id, id)))[0]!;
export const audienceOf = (ctx: AppContext, id: string) => ctx.db.select().from(emailAudience).where(eq(emailAudience.sendingId, id)).orderBy(emailAudience.place);
export const stagedOf = (ctx: AppContext, id: string) => ctx.db.select().from(emailMessages).where(eq(emailMessages.sendingId, id)).orderBy(emailMessages.place);
