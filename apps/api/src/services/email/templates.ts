import { and, asc, eq, getTableColumns, ne, sql } from 'drizzle-orm';
import { isRfc3339, newId } from '@inlet/shared';
import { blocksToMarkdown, type Content, type Edition, type MessageKind } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailContentVersions, emailMessages, emailTemplates, emailTemplateVersions, type EmailDatabaseRow, type EmailTemplateContent } from '../../db/schema.js';
import { canonicalJson } from '../../lib/crypto.js';
import { ApiError, apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { checkEmailContent, compileForFreezing, emptyContent, freezeContent, stampContent, type FreezeInput } from './content.js';
import { lockEmailDatabase } from './databases.js';
import { findNewsletter, findSending } from './sending-states.js';
import { starterNamed } from './template-starters.js';

/** Templates (EM-405, EM-407, EM-420 to EM-424): a draft with a revision, and immutable versions. */

export type TemplateRow = typeof emailTemplates.$inferSelect;
export type TemplatePurpose = TemplateRow['purpose'];
export type TemplateVersionRow = typeof emailTemplateVersions.$inferSelect;
export type TemplatePatch = {
  name?: string | undefined;
  key?: string | undefined;
  description?: string | undefined;
  /** EM-420: of a template for newsletters, the one it is for. Null: any. */
  newsletterId?: string | null | undefined;
  content?: Content | undefined;
  values?: EmailTemplateContent['values'] | undefined;
  tracking?: { clicks?: boolean | undefined; opens?: boolean | undefined } | undefined;
};

/** What a template's content is compiled as, and the values it may read. */
export const templateCompile = (purpose: TemplatePurpose, content: EmailTemplateContent): { kind: MessageKind; values?: 'any' | string[] } =>
  purpose === 'transactional' ? { kind: 'transactional', values: content.values.map(({ key }) => key) } : { kind: 'marketing', ...(purpose === 'flow' ? { values: 'any' as const } : {}) };

const notFound = () => apiError('not_found', 'That template does not exist.');
const versionNotFound = (number: number) => apiError('not_found', `This template has no version ${number}.`);

/** By ID, or by the key a backend uses (EM-070, EM-420). To change it, `lock` it: the database with it, and first. */
export async function findTemplate(db: Db, databaseId: string, idOrKey: string, lock = false): Promise<TemplateRow> {
  if (lock) await lockEmailDatabase(db, databaseId);
  const query = db.select().from(emailTemplates).where(and(eq(emailTemplates.emailDatabaseId, databaseId), eq(idOrKey.startsWith('tpl_') ? emailTemplates.id : emailTemplates.key, idOrKey))).limit(1);
  const [row] = lock ? await query.for('update') : await query;
  if (!row) throw notFound();
  return row;
}

/** Without a number, the published version (EM-421). */
export async function findTemplateVersion(db: Db, template: TemplateRow, number: number | null = template.publishedVersion) {
  if (number === null) throw apiError('not_found', `The template ${template.key} has no published version. Publish it first.`);
  const [row] = await db
    .select({ version: emailTemplateVersions, frozen: emailContentVersions })
    .from(emailTemplateVersions)
    .innerJoin(emailContentVersions, eq(emailContentVersions.id, emailTemplateVersions.contentVersionId))
    .where(and(eq(emailTemplateVersions.templateId, template.id), eq(emailTemplateVersions.number, number)))
    .limit(1);
  if (!row) throw versionNotFound(number);
  return row;
}

// --- Reading --------------------------------------------------------------------------------

const actorView = (userId: string | null, credentialId: string | null) => (userId ? { kind: 'user' as const, id: userId } : credentialId ? { kind: 'key' as const, id: credentialId } : null);

const sameContent = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

const summary = (row: Omit<TemplateRow, 'draft'>, more: { languages: string[]; hasUnpublishedChanges: boolean }) => ({
  id: row.id,
  key: row.key,
  name: row.name,
  description: row.description,
  purpose: row.purpose,
  newsletterId: row.newsletterId,
  languages: more.languages,
  revision: row.revision,
  publishedVersion: row.publishedVersion,
  hasUnpublishedChanges: more.hasUnpublishedChanges,
  lastUsedAt: row.lastUsedAt,
  updatedBy: actorView(row.updatedByUserId, row.updatedByCredentialId),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/** Every template, by name, without its content. */
export async function listTemplates(ctx: AppContext, databaseId: string) {
  const { draft, ...columns } = getTableColumns(emailTemplates);
  const rows = await ctx.db
    .select({
      row: columns,
      languages: sql<string[]>`array(select jsonb_object_keys(${draft} -> 'content') order by 1)`,
      changed: sql<boolean>`${emailTemplateVersions.content} is null or ${emailTemplateVersions.content} <> ${draft}`,
    })
    .from(emailTemplates)
    .leftJoin(emailTemplateVersions, and(eq(emailTemplateVersions.templateId, emailTemplates.id), eq(emailTemplateVersions.number, emailTemplates.publishedVersion)))
    .where(eq(emailTemplates.emailDatabaseId, databaseId))
    .orderBy(asc(sql`lower(${emailTemplates.name})`), asc(emailTemplates.id));
  return rows.map(({ row, languages, changed }) => summary(row, { languages, hasUnpublishedChanges: changed }));
}

/** What a template, or one of its versions, is frozen with. */
const freezing = (template: Pick<TemplateRow, 'id' | 'purpose'>, content: EmailTemplateContent): FreezeInput => ({
  ...templateCompile(template.purpose, content),
  // A copy is what an issue, a campaign or a flow step sends (EM-422), each with a version of its own.
  sendingKind: template.purpose === 'transactional' ? 'transactional' : template.purpose === 'newsletter' ? 'issue' : template.purpose,
  sendingId: template.id,
  content: content.content,
  tracking: content.tracking,
});

/** A template with its draft, the checks of it, and whether publishing again would change what is sent (EM-453). */
export async function readTemplate(ctx: AppContext, database: EmailDatabaseRow, row: TemplateRow) {
  const { checks, sendable } = await checkEmailContent(ctx, ctx.db, database, row.draft.content, templateCompile(row.purpose, row.draft));
  const published = row.publishedVersion === null ? null : await findTemplateVersion(ctx.db, row);
  let updateAvailable = false;
  if (published) {
    updateAvailable = await compileForFreezing(ctx, ctx.db, database, freezing(row, published.version.content)).then(
      ({ hash }) => hash !== published.frozen.hash,
      (error: unknown) => {
        // It no longer compiles, as when an attribute it reads is gone: there is no update to offer.
        if (error instanceof ApiError && error.code === 'content_invalid') return false;
        throw error;
      },
    );
  }
  return {
    ...summary(row, { languages: Object.keys(row.draft.content).sort(), hasUnpublishedChanges: !published || !sameContent(row.draft, published.version.content) }),
    ...row.draft,
    checks,
    sendable,
    updateAvailable,
  };
}

const versionSummary = (template: TemplateRow, version: Omit<TemplateVersionRow, 'content'>) => ({
  number: version.number,
  published: version.number === template.publishedVersion,
  contentVersionId: version.contentVersionId,
  restoredFrom: version.restoredFrom,
  author: actorView(version.authorUserId, version.authorCredentialId),
  createdAt: version.createdAt,
});

/** Newest first. */
export async function listTemplateVersions(ctx: AppContext, template: TemplateRow) {
  const { content, ...columns } = getTableColumns(emailTemplateVersions);
  const rows = await ctx.db.select(columns).from(emailTemplateVersions).where(eq(emailTemplateVersions.templateId, template.id)).orderBy(sql`${emailTemplateVersions.number} desc`);
  return rows.map((row) => versionSummary(template, row));
}

export async function readTemplateVersion(ctx: AppContext, template: TemplateRow, number: number) {
  const { version } = await findTemplateVersion(ctx.db, template, number);
  return { ...versionSummary(template, version), ...version.content };
}

const bodyOf = (edition: Edition): string => (edition.format === 'blocks' ? blocksToMarkdown(edition.blocks) : edition.format === 'html' ? edition.html : edition.text);

/** EM-421: what differs between two contents, text by text, bodies as Markdown. */
export function compareTemplates(before: EmailTemplateContent, after: EmailTemplateContent) {
  const texts = ({ content, values, tracking }: EmailTemplateContent): Map<string, string> => new Map([
    ...Object.entries(content).flatMap(([language, edition]): [string, string][] => [
      [`${language}.format`, edition.format], [`${language}.subject`, edition.subject], [`${language}.preheader`, edition.preheader], [`${language}.body`, bodyOf(edition)],
      ...('plainText' in edition && edition.plainText !== undefined ? [[`${language}.plainText`, edition.plainText] as [string, string]] : []),
    ]),
    ['values', JSON.stringify(values, null, 2)], ['tracking', JSON.stringify(tracking)],
  ]);
  const [from, to] = [texts(before), texts(after)];
  return [...new Set([...from.keys(), ...to.keys()])]
    .map((path) => ({ path, before: from.get(path) ?? null, after: to.get(path) ?? null }))
    .filter((change) => change.before !== change.after);
}

/** A version by its number, or the draft. */
export async function templateSide(ctx: AppContext, template: TemplateRow, side: number | 'draft'): Promise<EmailTemplateContent> {
  return side === 'draft' ? template.draft : (await findTemplateVersion(ctx.db, template, side)).version.content;
}

// --- Writing --------------------------------------------------------------------------------

const invalid = (path: string, message: string) => apiError('validation_failed', message, [{ path, code: 'invalid', message }]);

/** Only a transactional message is given values by its request, and counted by its template (EM-250, EM-420). */
function assertPurpose(purpose: TemplatePurpose, content: EmailTemplateContent): void {
  if (purpose === 'transactional') return;
  if (content.values.length > 0) throw invalid('values', `Only a transactional template expects values from a request. This one is for a ${purpose}.`);
  if (content.tracking.clicks || content.tracking.opens) throw invalid('tracking', 'Only a transactional template has its own tracking. For other messages the settings of the email database decide.');
}

/** EM-420: one newsletter of this database, and only a template for newsletters. The caller holds the database, so that it is not deleted meanwhile. */
async function assertNewsletter(db: Db, databaseId: string, purpose: TemplatePurpose, newsletterId: string | null): Promise<void> {
  if (newsletterId === null) return;
  if (purpose !== 'newsletter') throw invalid('newsletterId', `Only a template for newsletters belongs to one. This one is for a ${purpose}.`);
  await findNewsletter(db, databaseId, newsletterId);
}

async function assertKeyFree(db: Db, databaseId: string, key: string, except = ''): Promise<void> {
  const [taken] = await db.select({ name: emailTemplates.name }).from(emailTemplates).where(and(eq(emailTemplates.emailDatabaseId, databaseId), eq(emailTemplates.key, key), ne(emailTemplates.id, except))).limit(1);
  if (taken) throw apiError('name_conflict', `The template "${taken.name}" has the key ${key} already.`, [{ path: 'key', code: 'taken', message: 'Choose another key.' }]);
}

/** The first free key made of `base`: `receipt`, else `receipt-2`. */
async function freeKey(db: Db, databaseId: string, base: string): Promise<string> {
  const stem = base.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56).replace(/-+$/, '') || 'template';
  const rows = await db.select({ key: emailTemplates.key }).from(emailTemplates).where(eq(emailTemplates.emailDatabaseId, databaseId));
  const taken = new Set(rows.map(({ key }) => key));
  let key = stem;
  for (let n = 2; taken.has(key); n += 1) key = `${stem}-${n}`;
  return key;
}

export type TemplateCreation = TemplatePatch & { purpose?: TemplatePurpose | undefined; starter?: string | undefined; fromMessageId?: string | undefined; fromSendingId?: string | undefined };

/** Stand in for what the message held of its recipient, which a template never takes. */
const EMPTY_EXAMPLE = { string: '', number: 0, boolean: false, instant: '2027-01-31T09:00:00Z' } as const;

/**
 * EM-422: what a request wrote for one message, in every language, and the values it reads with their types.
 * What the message keeps of it goes with the rest of its content (EM-078, EM-141, EM-146), and then there is none.
 */
async function contentOfMessage(ctx: AppContext, database: EmailDatabaseRow, messageId: string): Promise<Pick<EmailTemplateContent, 'content' | 'values'>> {
  const [message] = await ctx.db.select().from(emailMessages).where(and(eq(emailMessages.id, messageId), eq(emailMessages.emailDatabaseId, database.id)));
  const no = (code: 'not_found' | 'validation_failed' | 'sending_state_conflict', why: string, words: string) => apiError(code, words, [{ path: 'fromMessageId', code: why, message: words }]);
  if (!message) throw no('not_found', 'not_found', 'That message does not exist.');
  if (message.sendingKind !== 'transactional') throw no('validation_failed', 'wrong_kind', 'Only a transactional message whose content came with its request makes a template.');
  if (message.templateId !== null) {
    const [template] = await ctx.db.select({ key: emailTemplates.key }).from(emailTemplates).where(eq(emailTemplates.id, message.templateId));
    throw no('validation_failed', 'has_template', template ? `This message was sent with the template ${template.key} (${message.templateId}), version ${message.templateVersion}. Use that one.` : 'This message was sent with a template that was deleted since, and its content with it.');
  }
  if (!message.storeContent) throw no('sending_state_conflict', 'content_not_stored', 'This message was sent with storeContent false, so what it said is not kept.');
  const source = message.inlineContent?.source;
  if (message.contentRemovedAt !== null || !source) throw no('sending_state_conflict', 'content_removed', 'The content of this message is no longer kept.');

  const { templates } = await checkEmailContent(ctx, ctx.db, database, source, { kind: 'transactional', values: 'any' });
  const editions = Object.values(templates);
  const needed = new Set(editions.flatMap(({ withoutFallback }) => withoutFallback));
  const read = [...new Set(editions.flatMap(({ reads }) => reads))].filter((name) => name.startsWith('value.')).sort();
  return {
    content: source,
    // As many as a template declares. Its checks name the others.
    values: read.slice(0, 100).map((name) => {
      const given = message.values?.[name];
      const type = typeof given === 'number' ? 'number' : typeof given === 'boolean' ? 'boolean' : typeof given === 'string' && isRfc3339(given) ? 'instant' : 'string';
      return { key: name.slice('value.'.length), type, required: needed.has(name), example: EMPTY_EXAMPLE[type] };
    }),
  };
}

/** EM-422: what an issue or a campaign begins with: the published version, or the draft of a template that was never published. A copy, which later changes leave as it is. */
export async function contentOfTemplate(db: Db, databaseId: string, idOrKey: string): Promise<Content> {
  const template = await findTemplate(db, databaseId, idOrKey);
  // Its values come with a request, and nobody would give them.
  if (template.purpose === 'transactional') throw invalid('templateId', `The template ${template.key} is for transactional messages. Choose one for a campaign or a newsletter.`);
  return template.publishedVersion === null ? template.draft.content : (await findTemplateVersion(db, template)).version.content.content;
}

/** EM-420, EM-422, EM-423: a template from nothing, from content, from a message, from an issue or a campaign, or from a starter in the database's language. */
export async function createTemplate(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, input: TemplateCreation): Promise<TemplateRow> {
  const starter = input.starter === undefined ? null : starterNamed(input.starter, database.defaultLanguage);
  const name = input.name ?? starter?.name;
  const sending = input.fromSendingId === undefined ? null : await findSending(ctx.db, database.id, input.fromSendingId);
  const purpose = input.purpose ?? starter?.purpose ?? (sending ? (sending.kind === 'issue' ? 'newsletter' : 'campaign') : input.fromMessageId === undefined ? undefined : 'transactional');
  if (!name) throw invalid('name', 'Give the template a name.');
  if (!purpose) throw invalid('purpose', 'Say what the template is for: campaign, newsletter, flow or transactional.');
  const sent = input.fromMessageId === undefined ? null : await contentOfMessage(ctx, database, input.fromMessageId);
  const draft: EmailTemplateContent = {
    content: stampContent(sent?.content ?? sending?.draft.content ?? input.content ?? starter?.content ?? emptyContent(database.defaultLanguage)),
    values: sent?.values ?? input.values ?? starter?.values ?? [],
    tracking: { clicks: input.tracking?.clicks ?? false, opens: input.tracking?.opens ?? false },
  };
  assertPurpose(purpose, draft);
  const newsletterId = input.newsletterId === undefined && purpose === 'newsletter' ? (sending?.newsletterId ?? null) : (input.newsletterId ?? null);
  const actor = actorOf(principal);
  return ctx.db.transaction(async (tx) => {
    // One creation at a time, so that two never choose one key.
    await lockEmailDatabase(tx, database.id, 'no key update');
    await assertNewsletter(tx, database.id, purpose, newsletterId);
    if (input.key !== undefined) await assertKeyFree(tx, database.id, input.key);
    const [row] = await tx
      .insert(emailTemplates)
      .values({
        id: newId('emailTemplate'),
        emailDatabaseId: database.id,
        key: input.key ?? (await freeKey(tx, database.id, starter?.id ?? name)),
        name,
        description: input.description ?? starter?.description ?? '',
        purpose,
        newsletterId,
        draft,
        updatedByUserId: actor.userId,
        updatedByCredentialId: actor.credentialId,
      })
      .returning();
    return row!;
  });
}

/**
 * EM-405, EM-407: saves the draft whatever problems it has. Refused on an older revision, except when it is
 * the last save sent again, an autosave whose answer was lost. Whoever else asks for what is stored already is
 * refused too: with the new revision, their next save would erase what they have not seen.
 */
export async function saveTemplate(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, idOrKey: string, revision: number, patch: TemplatePatch): Promise<TemplateRow> {
  const actor = actorOf(principal);
  return ctx.db.transaction(async (tx) => {
    if (patch.key !== undefined) await lockEmailDatabase(tx, database.id, 'no key update');
    const row = await findTemplate(tx, database.id, idOrKey, true);
    const next = {
      name: patch.name ?? row.name,
      key: patch.key ?? row.key,
      description: patch.description ?? row.description,
      newsletterId: patch.newsletterId === undefined ? row.newsletterId : patch.newsletterId,
      draft: {
        content: patch.content ? stampContent(patch.content, row.draft.content) : row.draft.content,
        values: patch.values ?? row.draft.values,
        tracking: { clicks: patch.tracking?.clicks ?? row.draft.tracking.clicks, opens: patch.tracking?.opens ?? row.draft.tracking.opens },
      },
    };
    const unchanged = sameContent(next, { name: row.name, key: row.key, description: row.description, newsletterId: row.newsletterId, draft: row.draft });
    const again = unchanged && revision === row.revision - 1 && row.updatedByUserId === actor.userId && row.updatedByCredentialId === actor.credentialId;
    if (revision !== row.revision && !again) throw staleRevision(revision, row);
    if (unchanged) return row;
    assertPurpose(row.purpose, next.draft);
    if (next.newsletterId !== row.newsletterId) await assertNewsletter(tx, database.id, row.purpose, next.newsletterId);
    if (next.key !== row.key) await assertKeyFree(tx, database.id, next.key, row.id);
    const [saved] = await tx
      .update(emailTemplates)
      .set({ ...next, revision: row.revision + 1, updatedByUserId: actor.userId, updatedByCredentialId: actor.credentialId, updatedAt: new Date() })
      .where(eq(emailTemplates.id, row.id))
      .returning();
    return saved!;
  });
}

const staleRevision = (revision: number, row: TemplateRow) =>
  apiError('stale_revision', `This template changed since revision ${revision}: it is now at revision ${row.revision}. Read it again, and keep a copy of your changes.`);

type Published = { template: TemplateRow; version: number; created: boolean };

/** One more version, or the published one when it holds the same content and would be sent the same. */
async function publish(ctx: AppContext, tx: Db, database: EmailDatabaseRow, row: TemplateRow, principal: Principal, content: EmailTemplateContent, restoredFrom: number | null): Promise<Published> {
  const contentVersionId = await freezeContent(ctx, tx, database, freezing(row, content));
  const [current] = row.publishedVersion === null ? [] : await tx.select().from(emailTemplateVersions).where(and(eq(emailTemplateVersions.templateId, row.id), eq(emailTemplateVersions.number, row.publishedVersion)));
  if (current && current.contentVersionId === contentVersionId && sameContent(current.content, content)) return { template: row, version: current.number, created: false };

  // A restored version takes the place of a draft nobody has changed since; work in progress stays.
  const replacesDraft = restoredFrom !== null && current !== undefined && sameContent(row.draft, current.content) && !sameContent(row.draft, content);
  const revision = replacesDraft ? row.revision + 1 : row.revision;
  const [last] = await tx.select({ number: sql<number>`coalesce(max(${emailTemplateVersions.number}), 0)`.mapWith(Number) }).from(emailTemplateVersions).where(eq(emailTemplateVersions.templateId, row.id));
  const number = last!.number + 1;
  const actor = actorOf(principal);
  await tx.insert(emailTemplateVersions).values({ templateId: row.id, number, content, contentVersionId, draftRevision: revision, restoredFrom, authorUserId: actor.userId, authorCredentialId: actor.credentialId });
  const [template] = await tx
    .update(emailTemplates)
    .set({ publishedVersion: number, revision, ...(replacesDraft ? { draft: content } : {}), updatedByUserId: actor.userId, updatedByCredentialId: actor.credentialId, updatedAt: new Date() })
    .where(eq(emailTemplates.id, row.id))
    .returning();
  return { template: template!, version: number, created: true };
}

/** EM-421, EM-453: the draft at the revision that was read, frozen with the brand and the sender of now. */
export async function publishTemplate(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, idOrKey: string, revision: number): Promise<Published> {
  return ctx.db.transaction(async (tx) => {
    const row = await findTemplate(tx, database.id, idOrKey, true);
    if (revision !== row.revision) throw staleRevision(revision, row);
    return publish(ctx, tx, database, row, principal, row.draft, null);
  });
}

/**
 * EM-421: publishes the content of an earlier version as a new one. Of the published version itself, it
 * is how a later change of the brand or the sender is taken up without publishing the draft (EM-453).
 */
export async function restoreTemplateVersion(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, idOrKey: string, number: number): Promise<Published> {
  return ctx.db.transaction(async (tx) => {
    const row = await findTemplate(tx, database.id, idOrKey, true);
    const { version } = await findTemplateVersion(tx, row, number);
    return publish(ctx, tx, database, row, principal, version.content, number);
  });
}

/** What "recent" means in EM-424. */
const RECENT_DAYS = 30;

/**
 * EM-424: a transactional template asks for its key, since a backend may be using it, and says when one
 * last did. What it sent, and what waits to leave, keep their content version. Release 12 adds the
 * refusal while a flow uses it.
 */
export async function deleteTemplate(ctx: AppContext, database: EmailDatabaseRow, idOrKey: string, confirm: string | undefined): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    const row = await findTemplate(tx, database.id, idOrKey, true);
    if (row.purpose === 'transactional' && confirm !== row.key) {
      const recent = row.lastUsedAt !== null && ctx.now() - row.lastUsedAt.getTime() < RECENT_DAYS * 86_400_000;
      throw apiError(
        'confirmation_mismatch',
        `${recent ? `A request sent a message with this template on ${row.lastUsedAt!.toISOString().slice(0, 10)}. ` : ''}Once it is deleted, requests that name it are refused. To delete it, pass its key, "${row.key}", as confirm.`,
      );
    }
    await tx.delete(emailTemplates).where(eq(emailTemplates.id, row.id));
  });
}

/** The declared examples, which a preview is filled with until values are typed (EM-420, EM-441). */
export const exampleValues = (content: EmailTemplateContent): Record<string, string | number | boolean> => Object.fromEntries(content.values.map(({ key, example }) => [key, example]));

