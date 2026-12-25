import { and, eq } from 'drizzle-orm';
import type { Content } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailContentVersions, emailDatabases, emailLists, type EmailDatabaseRow, type EmailListRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { recordEmailActivity, type EmailActivityKind } from './activity.js';
import { checkEmailContent, compileContext, compileForFreezing, freezeContent, stampContent, type FreezeInput } from './content.js';
import { lockEmailDatabase } from './databases.js';
import { assertSigned, inletWelcome, NO_POSTAL_ADDRESS, welcomeFreezing } from './list-welcome.js';
import { findList } from './lists.js';
import { assertMaySendToMany } from './sending-to-many.js';
import { freezingOf, inletConfirmation } from './subscriptions-confirmation.js';

/**
 * The two messages of a list, its confirmation (EM-464) and its welcome (EM-465), as a team writes them (EM-454, EM-453): Inlet's words until then. It
 * edits a draft, and publishing freezes what is sent from then on.
 */

export type ListMessage = 'confirmation' | 'welcome';
type Columns = { [K in 'Draft' | 'Revision' | 'VersionId' | 'PublishedRevision' | 'PublishedAt' as Uncapitalize<K>]: `${ListMessage}${K}` & keyof EmailListRow };
type Kept = Columns & { own: (language: string) => Content; freezing: (list: EmailListRow, content: Content) => FreezeInput; named: string; published: EmailActivityKind };

const MESSAGES = {
  confirmation: {
    draft: 'confirmationDraft', revision: 'confirmationRevision', versionId: 'confirmationVersionId', publishedRevision: 'confirmationPublishedRevision', publishedAt: 'confirmationPublishedAt',
    own: (language) => inletConfirmation(language), freezing: (list, content) => freezingOf(list, content), named: 'a confirmation message', published: 'confirmation_published',
  },
  welcome: {
    draft: 'welcomeDraft', revision: 'welcomeRevision', versionId: 'welcomeVersionId', publishedRevision: 'welcomePublishedRevision', publishedAt: 'welcomePublishedAt',
    own: (language) => inletWelcome(language), freezing: (list, content) => welcomeFreezing(list, content), named: 'a welcome message', published: 'welcome_published',
  },
} as const satisfies Record<ListMessage, Kept>;

export async function readListMessage(ctx: AppContext, database: EmailDatabaseRow, which: ListMessage, list: EmailListRow) {
  const { own, freezing, ...at } = MESSAGES[which];
  const [draft, versionId, revision] = [list[at.draft], list[at.versionId], list[at.revision]];
  const content = draft ?? own(database.defaultLanguage);
  const input = freezing(list, content);
  const checked = await checkEmailContent(ctx, ctx.db, database, content, input);
  const unsigned = which === 'welcome' && checked.sender.postalAddress === null;
  const sendable = checked.sendable && !unsigned;
  const checks = unsigned ? checked.checks.map((one) => (one.check === 'unsubscribe' ? { ...one, status: 'failure' as const, findings: [...one.findings, { status: 'failure' as const, language: database.defaultLanguage, message: NO_POSTAL_ADDRESS }] } : one)) : checked.checks;
  const hasUnpublishedChanges = revision !== list[at.publishedRevision];
  let updateAvailable = false;
  // Inlet's own words take the brand and the sender of the day, and changes to publish bring them in any case.
  if (versionId !== null && !hasUnpublishedChanges && sendable) {
    const [published] = await ctx.db.select({ hash: emailContentVersions.hash }).from(emailContentVersions).where(eq(emailContentVersions.id, versionId));
    updateAvailable = await compileForFreezing(ctx, ctx.db, database, input).then(({ hash }) => hash !== published?.hash, (error: unknown) => {
      if (error instanceof ApiError && error.code === 'content_invalid') return false;
      throw error;
    });
  }
  return { listId: list.id, ownWords: draft !== null, content, revision, checks, sendable, publishedAt: list[at.publishedAt], hasUnpublishedChanges, updateAvailable };
}

/** The list, its row held, at the revision that was read (EM-405). */
async function heldList(tx: Db, database: EmailDatabaseRow, which: ListMessage, listId: string, revision: number): Promise<EmailListRow> {
  await lockEmailDatabase(tx, database.id);
  const { id } = await findList(tx, database.id, listId);
  const [list] = await tx.select().from(emailLists).where(and(eq(emailLists.id, id), eq(emailLists.emailDatabaseId, database.id))).for('no key update');
  if (!list) throw apiError('not_found', 'That list does not exist in this email database.');
  const now = list[MESSAGES[which].revision];
  if (now !== revision) throw apiError('stale_revision', `This message changed since revision ${revision}: it is now at revision ${now}. Read it again, and keep a copy of your changes.`);
  return list;
}

type Written = Partial<typeof emailLists.$inferInsert>;

/** EM-407: saved whatever problems it has. Null goes back to Inlet's words. */
export async function saveListMessage(ctx: AppContext, database: EmailDatabaseRow, which: ListMessage, listId: string, revision: number, content: Content | null): Promise<EmailListRow> {
  const at = MESSAGES[which];
  return ctx.db.transaction(async (tx) => {
    const list = await heldList(tx, database, which, listId, revision);
    const draft = content && stampContent(content, list[at.draft] ?? at.own(database.defaultLanguage));
    const [saved] = await tx.update(emailLists).set({ [at.draft]: draft, [at.revision]: revision + 1, updatedAt: new Date() } as Written).where(eq(emailLists.id, list.id)).returning();
    return saved!;
  });
}

/** EM-150, EM-453: from now on, this is what people who join the list receive. */
export async function publishListMessage(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, which: ListMessage, listId: string, revision: number): Promise<EmailListRow> {
  const at = MESSAGES[which];
  return ctx.db.transaction(async (tx) => {
    const list = await heldList(tx, database, which, listId, revision);
    // An Admin may have turned key sending off meanwhile.
    const [now] = await tx.select().from(emailDatabases).where(eq(emailDatabases.id, database.id));
    assertMaySendToMany(ctx, now!, principal, `publish ${at.named}`, `?tab=people&panel=lists&open=${list.id}`);
    const draft = list[at.draft];
    // Inlet's words are frozen as each message is made.
    const versionId = draft === null ? null : await freezeContent(ctx, tx, database, at.freezing(list, draft));
    if (which === 'welcome') {
      const [frozen] = versionId === null ? [await compileContext(ctx, tx, database, {}, at.freezing(list, {}))] : await tx.select({ sender: emailContentVersions.sender }).from(emailContentVersions).where(eq(emailContentVersions.id, versionId));
      assertSigned(frozen!.sender);
    }
    const [published] = await tx.update(emailLists).set({ [at.versionId]: versionId, [at.publishedRevision]: revision, [at.publishedAt]: new Date(), updatedAt: new Date() } as Written).where(eq(emailLists.id, list.id)).returning();
    await recordEmailActivity(tx, { databaseId: database.id, kind: at.published, principal, subjectId: list.id, details: { name: list.name, ownWords: draft !== null } });
    return published!;
  });
}
