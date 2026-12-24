import { and, eq } from 'drizzle-orm';
import type { Content } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailContentVersions, emailLists, type EmailDatabaseRow, type EmailListRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { checkEmailContent, compileForFreezing, freezeContent, stampContent } from './content.js';
import { lockEmailDatabase } from './databases.js';
import { findList } from './lists.js';
import { assertMaySendToMany } from './sending-to-many.js';
import { freezingOf, inletConfirmation } from './subscriptions-confirmation.js';

/**
 * The confirmation message of a list (EM-464, EM-454, EM-453): Inlet's words until the team writes its own. It
 * edits a draft, and publishing freezes what is sent from then on.
 */

const contentOf = (database: EmailDatabaseRow, list: EmailListRow): Content => list.confirmationDraft ?? inletConfirmation(database.defaultLanguage);

export async function readConfirmation(ctx: AppContext, database: EmailDatabaseRow, list: EmailListRow) {
  const content = contentOf(database, list);
  const input = freezingOf(list, content);
  const { checks, sendable } = await checkEmailContent(ctx, ctx.db, database, content, input);
  const hasUnpublishedChanges = list.confirmationRevision !== list.confirmationPublishedRevision;
  let updateAvailable = false;
  // Inlet's own words take the brand and the sender of the day, and changes to publish bring them in any case.
  if (list.confirmationVersionId !== null && !hasUnpublishedChanges && sendable) {
    const [published] = await ctx.db.select({ hash: emailContentVersions.hash }).from(emailContentVersions).where(eq(emailContentVersions.id, list.confirmationVersionId));
    updateAvailable = await compileForFreezing(ctx, ctx.db, database, input).then(({ hash }) => hash !== published?.hash, (error: unknown) => {
      if (error instanceof ApiError && error.code === 'content_invalid') return false;
      throw error;
    });
  }
  return { listId: list.id, ownWords: list.confirmationDraft !== null, content, revision: list.confirmationRevision, checks, sendable, publishedAt: list.confirmationPublishedAt, hasUnpublishedChanges, updateAvailable };
}

/** The list, its row held, at the revision that was read (EM-405). */
async function heldList(tx: Db, database: EmailDatabaseRow, listId: string, revision: number): Promise<EmailListRow> {
  await lockEmailDatabase(tx, database.id);
  const { id } = await findList(tx, database.id, listId);
  const [list] = await tx.select().from(emailLists).where(and(eq(emailLists.id, id), eq(emailLists.emailDatabaseId, database.id))).for('no key update');
  if (!list) throw apiError('not_found', 'That list does not exist in this email database.');
  if (list.confirmationRevision !== revision) throw apiError('stale_revision', `This message changed since revision ${revision}: it is now at revision ${list.confirmationRevision}. Read it again, and keep a copy of your changes.`);
  return list;
}

/** EM-407: saved whatever problems it has. Null goes back to Inlet's words. */
export async function saveConfirmation(ctx: AppContext, database: EmailDatabaseRow, listId: string, revision: number, content: Content | null): Promise<EmailListRow> {
  return ctx.db.transaction(async (tx) => {
    const list = await heldList(tx, database, listId, revision);
    const draft = content && stampContent(content, contentOf(database, list));
    const [saved] = await tx.update(emailLists).set({ confirmationDraft: draft, confirmationRevision: revision + 1, updatedAt: new Date() }).where(eq(emailLists.id, list.id)).returning();
    return saved!;
  });
}

/** EM-150, EM-453: from now on, this is what people who join the list receive. */
export async function publishConfirmation(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, listId: string, revision: number): Promise<EmailListRow> {
  return ctx.db.transaction(async (tx) => {
    const list = await heldList(tx, database, listId, revision);
    assertMaySendToMany(ctx, database, principal, 'publish a confirmation message', `?tab=people&panel=lists&open=${list.id}`);
    const confirmationVersionId = list.confirmationDraft === null ? null : await freezeContent(ctx, tx, database, freezingOf(list, list.confirmationDraft));
    const [published] = await tx.update(emailLists).set({ confirmationVersionId, confirmationPublishedRevision: revision, confirmationPublishedAt: new Date(), updatedAt: new Date() }).where(eq(emailLists.id, list.id)).returning();
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'confirmation_published', principal, subjectId: list.id, details: { name: list.name, ownWords: list.confirmationDraft !== null } });
    return published!;
  });
}
