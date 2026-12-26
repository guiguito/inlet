import { sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { peopleNeeded, sendingDraftSchema, type SendingPatch } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { emailContacts, emailSendings, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { audienceSql, countAudience } from './audience.js';
import { withTags } from './contacts-read.js';
import { emptyContent } from './content.js';
import { lockEmailDatabase } from './databases.js';
import { boundedRead } from './segment-sql.js';
import { findSending, type SendingRow } from './sending-states.js';
import { assertMayExempt, freeKey, readDraft } from './sendings.js';
import { contentOfTemplate } from './templates.js';

/** What is a campaign's alone (EM-600, EM-601): how one begins, and who it would reach as it is written. Everything else is of every sending. */

export type CampaignCreation = SendingPatch & { name: string; templateId?: string | undefined };

/** EM-600, EM-422: a draft, with the content of a template when one is named. Its key is made of its name once, since links that left carry it (EM-606). */
export async function createCampaign(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, { templateId, ...input }: CampaignCreation): Promise<SendingRow> {
  const content = templateId === undefined ? undefined : await contentOfTemplate(ctx.db, database.id, templateId);
  const actor = actorOf(principal);
  return ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const draft = sendingDraftSchema.parse({ content: emptyContent(database.defaultLanguage), ...(await readDraft(ctx, tx, database, { ...input, ...(content ? { content } : {}) })) });
    if (draft.capExempt) await assertMayExempt(tx, database, principal);
    const [row] = await tx.insert(emailSendings).values({ id: newId('emailCampaign'), emailDatabaseId: database.id, kind: 'campaign', name: draft.name, key: await freeKey(tx, database.id, draft.name), draft, updatedByUserId: actor.userId, updatedByCredentialId: actor.credentialId }).returning();
    return row!;
  });
}

export async function findCampaign(ctx: AppContext, databaseId: string, id: string): Promise<SendingRow> {
  const row = await findSending(ctx.db, databaseId, id);
  if (row.kind !== 'campaign') throw apiError('not_found', 'That campaign does not exist.');
  return row;
}

const PREVIEW = 25;

/**
 * EM-601: how many it would reach with these changes, saved or not, who is left out and why, the languages they read, and the newest of them.
 * EM-626: with `compare`, how many people each group needs for one share to be told from the other, beside those it has.
 */
export async function previewAudience(ctx: AppContext, database: EmailDatabaseRow, campaign: SendingRow, changes: SendingPatch, compare?: { from: number; to: number }) {
  const draft = { ...campaign.draft, ...(await readDraft(ctx, ctx.db, database, changes, campaign.draft)) } as SendingRow['draft'];
  const counted = await countAudience(ctx, database, draft, campaign);
  const contacts = await boundedRead(ctx, async (tx) => {
    const matching = await audienceSql(ctx, tx, database, draft, campaign, new Date(ctx.now()));
    return withTags(tx, database.id, await tx.select().from(emailContacts).where(matching).orderBy(sql`${emailContacts.createdAt} desc, ${emailContacts.id} desc`).limit(PREVIEW));
  });
  const { recipients, leftOut: { held_out: heldOut } } = counted;
  const needed = compare && peopleNeeded(compare.from, compare.to);
  return { ...counted, contacts, comparison: needed === undefined ? null : { needed, receiving: recipients, heldOut, enough: Math.min(recipients, heldOut) >= needed } };
}
