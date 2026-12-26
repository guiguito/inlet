import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { isRfc3339, sanitizeText } from '@inlet/shared';
import { KEY_PATTERN } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { emailTemplatePurposeEnum, type EmailTemplateContent } from '../../db/schema.js';
import { requireEmailDatabase } from '../../services/access.js';
import { CONTENT_BODY_LIMIT } from '../../services/email/content.js';
import { listStarters, STARTERS } from '../../services/email/template-starters.js';
import {
  compareTemplates,
  createTemplate,
  deleteTemplate,
  findTemplate,
  listTemplates,
  listTemplateVersions,
  publishTemplate,
  readTemplate,
  readTemplateVersion,
  restoreTemplateVersion,
  saveTemplate,
  templateSide,
} from '../../services/email/templates.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { bodyAsSchema, checksSchema, contentBodySchema, contentSchemaOut, presentContent } from './content.js';

/** Templates (EM-420 to EM-424, the matrix of 7.2): a template is named by its ID or its key. */

const purposeSchema = z.enum(emailTemplatePurposeEnum.enumValues);
const actorSchema = z.object({ kind: z.enum(['user', 'key']), id: z.string() }).nullable();

const valueSchema = z
  .object({
    key: z.string().regex(KEY_PATTERN, 'A key begins with a letter and holds letters, digits and _, 64 characters at most.').describe('`order` is read by `{{value.order}}`.'),
    type: z.enum(['string', 'number', 'boolean', 'instant']).default('string').describe('An `instant` is an RFC 3339 text.'),
    required: z.boolean().default(true).describe('A request without it is refused.'),
    example: z.union([z.string().max(2_000).overwrite(sanitizeText), z.number(), z.boolean()]).describe('Fills previews and tests.'),
  })
  .refine(({ type, example }) => (type === 'instant' ? typeof example === 'string' && isRfc3339(example) : typeof example === type), { path: ['example'], message: 'Give an example of the type of the value.' });
const valuesSchema = z
  .array(valueSchema)
  .max(100)
  .refine((values) => new Set(values.map(({ key }) => key)).size === values.length, 'Two values have the same key.')
  .describe('Transactional templates only: the values a request gives.');

const keySchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'Lowercase letters, digits, - and _, 64 characters at most.')
  .refine((key) => !key.startsWith('tpl_'), 'A key does not begin with tpl_, as an ID does.');
const nameSchema = z.string().overwrite((text) => sanitizeText(text).replace(/\s+/g, ' ').trim()).min(1).max(200);
const fields = {
  name: nameSchema.optional(),
  key: keySchema.optional().describe('What a backend names it by. Unique in the email database.'),
  description: z.string().overwrite((text) => sanitizeText(text).trim()).max(1_000).optional(),
  newsletterId: z.string().min(1).max(64).nullable().optional().describe('EM-420: the newsletter it is for, of a template for newsletters. Null: any of them.'),
  content: contentBodySchema.optional().describe('Every language: what is left out is removed.'),
  values: valuesSchema.optional(),
  tracking: z
    .object({ clicks: z.boolean().optional(), opens: z.boolean().optional() })
    .optional()
    .describe('EM-250, transactional templates only: count clicks or opens in total, tied to nobody. Off by default.'),
};

const summaryShape = {
  id: z.string().describe('Prefixed tpl_.'),
  key: z.string(),
  name: z.string(),
  description: z.string(),
  purpose: purposeSchema,
  newsletterId: z.string().nullable().describe('EM-420.'),
  languages: z.array(z.string()),
  revision: z.int().describe('EM-405: send it back with a save or a publication.'),
  publishedVersion: z.int().nullable().describe('What a request that names the template uses; null before the first publication.'),
  hasUnpublishedChanges: z.boolean(),
  lastUsedAt: z.date().nullable().describe('The last request that sent a message with it.'),
  updatedBy: actorSchema,
  createdAt: z.date(),
  updatedAt: z.date(),
};
const contentShape = {
  content: contentSchemaOut,
  values: z.array(z.object({ key: z.string(), type: z.enum(['string', 'number', 'boolean', 'instant']), required: z.boolean(), example: z.union([z.string(), z.number(), z.boolean()]) })),
  tracking: z.object({ clicks: z.boolean(), opens: z.boolean() }),
};
const templateSchema = z.object({
  ...summaryShape,
  ...contentShape,
  sendable: z.boolean().describe('False when a check of the draft fails: it is kept, and cannot be published.'),
  checks: checksSchema,
  updateAvailable: z.boolean().describe('EM-453: the brand, the sender or the layout changed since the published version. It is sent as it was until that version is restored, or the draft published.'),
});
const versionShape = {
  number: z.int(),
  published: z.boolean(),
  contentVersionId: z.string(),
  restoredFrom: z.int().nullable(),
  author: actorSchema,
  createdAt: z.date(),
};
const publishedSchema = z.object({
  version: z.int(),
  created: z.boolean().describe('False when the published version held the same already: nothing was created.'),
  template: templateSchema,
});

const templateParam = databaseIdParam.extend({ templateId: z.string().min(1).max(64).describe('The ID or the key.') });
const versionNumber = z.coerce.number().int().min(1).max(2_147_483_647);
const versionParam = templateParam.extend({ number: versionNumber });
const side = z.union([z.literal('draft'), versionNumber]);

export function emailTemplateRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId/templates';
    const tags = ['Email content'];
    const present = <T extends EmailTemplateContent>(template: T, as: 'blocks' | 'markdown') => ({ ...template, content: presentContent(template.content, as) });

    app.get(
      base,
      {
        schema: {
          tags,
          summary: 'List templates and starters',
          description: 'EM-420, EM-423. Viewer or above. Every template by name, without its content, and the starters: pass the `id` of one as `starter` to create a template from it.',
          params: databaseIdParam,
          response: {
            200: z.object({
              templates: z.array(z.object(summaryShape)),
              starters: z.array(z.object({ id: z.string(), name: z.string(), description: z.string(), purpose: purposeSchema, writtenIn: z.string().describe('The default language when a starter exists in it, else `en`, to translate.') })),
            }),
            ...errorsFor(401, 403, 404),
          },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return { templates: await listTemplates(ctx, database.id), starters: listStarters(database.defaultLanguage) };
      },
    );

    app.post(
      base,
      {
        bodyLimit: CONTENT_BODY_LIMIT,
        schema: {
          tags,
          summary: 'Create a template',
          description:
            'EM-420 to EM-423. Creator or Admin. A draft, which nothing sends until it is published. Give a `name` and a `purpose`, which does not change afterwards, or a `starter`, whose name, purpose, key and content are used where you give none. A key is made from the name when left out. `name_conflict` when the key is taken. With `fromMessageId` (EM-422), the content a request gave for one message, in each of its languages, and the names and types of the values it reads; their examples are empty, never what the recipient was sent. `sending_state_conflict` when that content is not kept. With `fromSendingId`, the content of an issue or a campaign.',
          params: databaseIdParam,
          querystring: bodyAsSchema,
          body: z
            .object({
              ...fields, purpose: purposeSchema.optional(), starter: z.enum(STARTERS.map(({ id }) => id) as [string, ...string[]]).optional(),
              fromMessageId: z.string().max(64).optional().describe('A transactional message that was sent with `content`, in place of `content`, `values` and `starter`.'),
              fromSendingId: z.string().max(64).optional().describe('EM-422: an issue or a campaign, whose content as it is written now is copied, in place of `content` and `starter`.'),
            })
            .superRefine((body, context) => {
              if (body.fromSendingId !== undefined) {
                for (const path of ['content', 'values', 'starter', 'fromMessageId'] as const) if (body[path] !== undefined) context.addIssue({ code: 'custom', path: [path], message: 'fromSendingId gives it: leave this out.' });
                if (body.purpose === 'transactional') context.addIssue({ code: 'custom', path: ['purpose'], message: 'What was written for many is not transactional.' });
              }
              if (body.fromMessageId === undefined) return;
              for (const path of ['content', 'values', 'starter'] as const) if (body[path] !== undefined) context.addIssue({ code: 'custom', path: [path], message: 'fromMessageId gives it: leave this out.' });
              if (body.purpose !== undefined && body.purpose !== 'transactional') context.addIssue({ code: 'custom', path: ['purpose'], message: 'A template made from a message is transactional.' });
            }),
          response: { 201: templateSchema, ...errorsFor(400, 401, 403, 404, 409, 413) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const row = await createTemplate(ctx, database, principal, request.body);
        return reply.code(201).send(present(await readTemplate(ctx, database, row), request.query.body));
      },
    );

    app.get(
      `${base}/:templateId`,
      {
        schema: {
          tags,
          summary: 'Read a template',
          description: 'Viewer or above. The draft, the checks of it, and whether the published version is behind the brand or the sender.',
          params: templateParam,
          querystring: bodyAsSchema,
          response: { 200: templateSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return present(await readTemplate(ctx, database, await findTemplate(ctx.db, database.id, request.params.templateId)), request.query.body);
      },
    );

    app.patch(
      `${base}/:templateId`,
      {
        bodyLimit: CONTENT_BODY_LIMIT,
        schema: {
          tags,
          summary: 'Save the draft of a template',
          description:
            'EM-405, EM-407. Creator or Admin. Send only what changes, with the `revision` you read. A draft with problems is saved, and `checks` names each. `stale_revision` when somebody saved since: nothing is changed. Sending your last save again, its answer lost, is not refused. What was published stays as it is.',
          params: templateParam,
          querystring: bodyAsSchema,
          body: z.object({ ...fields, revision: z.int().min(0) }),
          response: { 200: templateSchema, ...errorsFor(400, 401, 403, 404, 409, 413) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const { revision, ...patch } = request.body;
        const row = await saveTemplate(ctx, database, principal, request.params.templateId, revision, patch);
        return present(await readTemplate(ctx, database, row), request.query.body);
      },
    );

    app.delete(
      `${base}/:templateId`,
      {
        schema: {
          tags,
          summary: 'Delete a template and its versions',
          description:
            'EM-424. Creator or Admin. Messages sent or waiting keep their content. A transactional template is deleted only with its key as `confirm`, since requests that name it are refused afterwards; without it, `confirmation_mismatch` says when one last did.',
          params: templateParam,
          querystring: z.object({ confirm: z.string().max(200).optional() }),
          response: { 200: z.object({ deleted: z.literal(true) }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await deleteTemplate(ctx, database, request.params.templateId, request.query.confirm);
        return { deleted: true as const };
      },
    );

    app.post(
      `${base}/:templateId/publish`,
      {
        schema: {
          tags,
          summary: 'Publish a template',
          description:
            'EM-421, EM-453. Creator or Admin. Makes the draft of `revision` the next version, frozen with the brand and the sender as they are now, and the one requests use. `content_invalid` when a check fails, with the place of each problem; `stale_revision` when the draft moved. Publishing what is published already answers `created: false`.',
          params: templateParam,
          querystring: bodyAsSchema,
          body: z.object({ revision: z.int().min(0).describe('The revision you read.') }),
          response: { 200: publishedSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const { template, ...rest } = await publishTemplate(ctx, database, principal, request.params.templateId, request.body.revision);
        return { ...rest, template: present(await readTemplate(ctx, database, template), request.query.body) };
      },
    );

    app.get(
      `${base}/:templateId/versions`,
      {
        schema: {
          tags,
          summary: 'List the versions of a template',
          description: 'EM-421. Viewer or above. Newest first, without their content.',
          params: templateParam,
          response: { 200: z.object({ versions: z.array(z.object(versionShape)) }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return { versions: await listTemplateVersions(ctx, await findTemplate(ctx.db, database.id, request.params.templateId)) };
      },
    );

    app.get(
      `${base}/:templateId/versions/:number`,
      {
        schema: {
          tags,
          summary: 'Read a version of a template',
          description: 'EM-421. Viewer or above. To see it as a message, call `/content/render` with its number.',
          params: versionParam,
          querystring: bodyAsSchema,
          response: { 200: z.object({ ...versionShape, ...contentShape }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return present(await readTemplateVersion(ctx, await findTemplate(ctx.db, database.id, request.params.templateId), request.params.number), request.query.body);
      },
    );

    app.get(
      `${base}/:templateId/compare`,
      {
        schema: {
          tags,
          summary: 'Compare two versions, or a version and the draft',
          description: 'EM-421. Viewer or above. Every text that differs, such as `fr.subject` or `en.body`, bodies of blocks as Markdown. `null` on a side that has no such text.',
          params: templateParam,
          querystring: z.object({ from: side.describe('A version number, or `draft`.'), to: side.default('draft') }),
          response: { 200: z.object({ changes: z.array(z.object({ path: z.string(), before: z.string().nullable(), after: z.string().nullable() })) }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const template = await findTemplate(ctx.db, database.id, request.params.templateId);
        return { changes: compareTemplates(await templateSide(ctx, template, request.query.from), await templateSide(ctx, template, request.query.to)) };
      },
    );

    app.post(
      `${base}/:templateId/versions/:number/restore`,
      {
        schema: {
          tags,
          summary: 'Restore a version of a template',
          description:
            'EM-421. Creator or Admin. Publishes its content again as a new version, with the brand and the sender of now. The draft follows when it had no unpublished change, and is kept otherwise. Restoring the published version takes up a later change of the brand or the sender without publishing the draft (EM-453).',
          params: versionParam,
          querystring: bodyAsSchema,
          response: { 200: publishedSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        const { template, ...rest } = await restoreTemplateVersion(ctx, database, principal, request.params.templateId, request.params.number);
        return { ...rest, template: present(await readTemplate(ctx, database, template), request.query.body) };
      },
    );
  };
}
