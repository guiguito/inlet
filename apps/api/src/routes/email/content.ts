import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sanitizeText, utf8Bytes } from '@inlet/shared';
import {
  attributesSchema,
  blockSchema,
  blocksSchema,
  blocksToMarkdown,
  CONTENT_CHECKS,
  CONTENT_LIMITS,
  KEY_PATTERN,
  languageSchema,
  markdownToBlocks,
  MESSAGE_KINDS,
  tagsSchema,
  type Block,
  type Content,
} from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { requireEmailDatabase } from '../../services/access.js';
import { checkEmailContent, CONTENT_BODY_LIMIT, contentInputSchema, contentReference, previewContent } from '../../services/email/content.js';
import { draftBrand } from '../../services/email/brands.js';
import { findList } from '../../services/email/lists.js';
import { listWords } from '../../services/email/subscriptions-confirmation.js';
import { exampleValues, findTemplate, findTemplateVersion, templateCompile } from '../../services/email/templates.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';
import { brandDraftSchema } from './brands.js';

/** `/content/…` (EM-400, EM-407, EM-410, EM-440, EM-441): nothing here stores anything, so a Viewer may call it. */

// Named, since a block holds blocks: the document can only refer to it.
z.globalRegistry.add(blockSchema, { id: 'EmailBlock' });

const kindSchema = z.enum(MESSAGE_KINDS).describe('What the message is for, which decides the tags that mean something and the footer.');

/** Content as an answer holds it. The blocks are described by `/content/reference`. */
export const contentSchemaOut = z
  .record(
    z.string(),
    z.looseObject({
      format: z.enum(['blocks', 'html', 'text']),
      subject: z.string(),
      preheader: z.string(),
    }),
  )
  .describe('By language: `{format, subject, preheader, blocks | markdown | html | text, plainText?}`.');

export const contentBodySchema = contentInputSchema.describe(
  'By language, such as `{"en": {"format": "blocks", "subject": "…", "preheader": "…", "markdown": "…"}}`. A body is `blocks` or `markdown` in the format `blocks`, `html` or `text` in the others, with an optional `plainText`. Every language has the same format.',
);

export const bodyAsSchema = z.object({
  body: z.enum(['blocks', 'markdown']).default('blocks').describe('EM-400: how the bodies of the format `blocks` are answered.'),
});

/** EM-400: the same content with each body of blocks as its Markdown. */
export const presentContent = (content: Content, as: 'blocks' | 'markdown') =>
  as === 'blocks'
    ? content
    : Object.fromEntries(Object.entries(content).map(([language, edition]) => {
        if (edition.format !== 'blocks') return [language, edition];
        const { blocks, ...rest } = edition;
        return [language, { ...rest, markdown: blocksToMarkdown(blocks) }];
      }));

export const checksSchema = z
  .array(
    z.object({
      check: z.enum(CONTENT_CHECKS),
      status: z.enum(['pass', 'warning', 'failure']),
      findings: z.array(
        z.object({
          status: z.enum(['warning', 'failure']),
          language: z.string(),
          variant: z.literal('b').optional(),
          path: z.string().optional(),
          line: z.int().optional(),
          column: z.int().optional(),
          message: z.string().describe('What is wrong and what to do.'),
        }),
      ),
    }),
  )
  .describe('The content rows of EM-440. A failure stops a sending; a warning does not.');

const problemSchema = z.object({ code: z.string(), path: z.string(), line: z.int().optional(), column: z.int().optional(), message: z.string() });

const valueKey = z.string().regex(KEY_PATTERN, 'A key begins with a letter and holds letters, digits and _.');
const shortText = z.string().max(500);
const using = {
  kind: kindSchema.optional(),
  senderId: z.string().max(64).optional().describe('Left out: the default sender of the messages’ stream.'),
  brandId: z.string().max(64).optional().describe('Left out: the sender’s brand.'),
};

const checkBody = z.object({
  content: contentBodySchema,
  ...using,
  values: z.array(valueKey).max(100).optional().describe('For `transactional`: the keys of `{{value.key}}` to accept. Left out: any.'),
});

const renderBody = z
  .object({
    content: contentBodySchema.optional(),
    templateId: z.string().max(64).optional().describe('In place of `content`: a template, by its ID or key.'),
    version: z.int().min(1).max(2_147_483_647).optional().describe('With `templateId`: a published version, shown exactly as it is sent. Left out: the draft.'),
    ...using,
    brand: brandDraftSchema.optional().describe('In place of `brandId`: a look that is not saved yet, in the shape of `POST …/brands`.'),
    listId: z.string().max(64).optional().describe('With `kind` `confirmation`, or `marketing` for its welcome message: the list it is for, whose name and sender it shows.'),
    language: languageSchema.optional().describe('The edition to show. Left out: the one the contact would receive.'),
    contactId: z.string().max(64).optional().describe('Fill the tags with this contact’s fields.'),
    contact: z
      .object({
        firstName: shortText.optional(), lastName: shortText.optional(), company: shortText.optional(), email: shortText.optional(), language: languageSchema.optional(),
        attributes: attributesSchema.optional(), tags: tagsSchema.optional(), lists: z.array(z.string().max(100)).max(1_000).optional().describe('Keys of lists.'),
      })
      .optional()
      .describe('Or with fields typed in: what is left out is empty. With neither, a sample contact, Ada Lovelace.'),
    values: z
      .record(valueKey, z.union([z.string().max(10_000), z.number(), z.boolean()]))
      .refine((values) => Object.keys(values).length <= 100, 'At most 100 values.')
      .optional()
      .describe('For `{{value.key}}`, by key. Those a template declares are filled with their example until they are given.'),
  })
  .superRefine((body, context) => {
    const wrong = (path: string, message: string) => context.addIssue({ code: 'custom', path: [path], message });
    if ((body.content === undefined) === (body.templateId === undefined)) wrong('content', 'Send either content or templateId.');
    if (body.version !== undefined && body.templateId === undefined) wrong('version', 'A version belongs to a template: send templateId.');
    if (body.version !== undefined && (body.senderId ?? body.brandId ?? body.brand) !== undefined) wrong('version', 'A version is shown with the sender and the brand it was published with.');
    if (body.templateId !== undefined && body.kind !== undefined) wrong('kind', 'The purpose of the template decides the kind.');
    if (body.brandId !== undefined && body.brand !== undefined) wrong('brand', 'Send either brandId or brand.');
    if (body.listId !== undefined && body.kind !== 'confirmation' && body.kind !== 'marketing') wrong('listId', 'Only a confirmation or a marketing message is for a list.');
    if (body.contactId !== undefined && body.contact !== undefined) wrong('contact', 'Send either contactId or contact.');
  });

const previewSchema = z.object({
  language: z.string().describe('The edition shown.'),
  direction: z.enum(['ltr', 'rtl']),
  from: z.object({ name: z.string(), address: z.string(), replyTo: z.string().nullable() }),
  subject: z.string(),
  preheader: z.string(),
  html: z.string().nullable().describe('The HTML part, which is also its source. Show it in a sandboxed frame that runs no script. Null in the format `text`.'),
  text: z.string().describe('The plain-text part.'),
  emptyValues: z.array(z.string()).describe('Tags without a fallback that these values leave empty.'),
});

/** Loose: `blocksSchema` checked it on the way in, and `/content/reference` shows each. */
const blockOut = z.looseObject({ type: z.string() }) as unknown as z.ZodType<Block>;

const convertBody = z
  .object({
    markdown: z.string().refine((text) => utf8Bytes(text) <= CONTENT_LIMITS.bodyBytes, 'A body holds at most 512 KiB.').optional(),
    blocks: blocksSchema.optional(),
  })
  .refine((body) => (body.markdown === undefined) !== (body.blocks === undefined), 'Send either markdown or blocks.');

const referenceSchema = z.object({
  formats: z.array(z.object({ format: z.string(), description: z.string() })),
  blocks: z.array(z.object({ type: z.string(), markdown: z.string(), block: blockOut })).describe('An example of each block, in both forms.'),
  tags: z.array(z.object({ tag: z.string(), description: z.string(), kinds: z.array(z.enum(MESSAGE_KINDS)).describe('The messages it means something in.') })),
  fallback: z.string(),
  conditions: z.object({ example: z.string(), operators: z.array(z.string()), joinedBy: z.array(z.string()), reads: z.string(), depth: z.int() }),
  lists: z.array(z.object({ key: z.string(), name: z.string() })).describe('What `list` compares with.'),
  limits: z.object({ bodyBytes: z.int(), htmlBytes: z.int(), subjectLength: z.int(), blockDepth: z.int() }),
});

export function emailContentRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      '/email-databases/:databaseId/content/check',
      {
        bodyLimit: CONTENT_BODY_LIMIT,
        schema: {
          tags: ['Email content'],
          summary: 'Check content',
          description:
            'EM-407, EM-440. Viewer or above. Every language, against the attributes, lists, sender and brand of this email database, without storing anything. `sendable` is false when a check fails. `kind` is `transactional` when left out.',
          params: databaseIdParam,
          body: checkBody,
          response: { 200: z.object({ sendable: z.boolean(), checks: checksSchema }), ...errorsFor(400, 401, 403, 404, 413) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { content, kind = 'transactional', ...rest } = request.body;
        const { sendable, checks } = await checkEmailContent(ctx, ctx.db, database, content, { kind, ...rest });
        return { sendable, checks };
      },
    );

    app.post(
      '/email-databases/:databaseId/content/render',
      {
        bodyLimit: CONTENT_BODY_LIMIT,
        schema: {
          tags: ['Email content'],
          summary: 'Preview a message',
          description:
            'EM-441. Viewer or above. One message as a reader gets it, by the code that sends: from `content`, from the draft of a template, or from a published version. Links that act for a reader (unsubscribe, preferences, confirm, web version) lead to `https://preview.invalid`, which does not exist: no preview holds a working one (EM-092). `content_invalid` names what cannot be compiled or filled.',
          params: databaseIdParam,
          body: renderBody,
          response: { 200: previewSchema, ...errorsFor(400, 401, 403, 404, 413) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { content, templateId, version, kind = 'transactional', values = {}, brand: draft, listId, ...asked } = request.body;
        const list = listId === undefined ? null : await findList(ctx.db, database.id, listId);
        const rest = {
          ...asked,
          ...(draft ? { brand: await draftBrand(ctx, database, draft) } : {}),
          ...(list ? { listSenderId: list.senderId, listName: listWords(database, list, asked.language ?? database.defaultLanguage).name } : {}),
          // A welcome message leaves as its list writes; a confirmation, from the address of its stream in the list's name.
          ...(list && kind === 'marketing' && asked.senderId === undefined ? { senderId: list.senderId } : {}),
        };
        if (templateId === undefined) return previewContent(ctx, database, { ...rest, kind, source: { content: content! }, given: values });
        const template = await findTemplate(ctx.db, database.id, templateId);
        if (version === undefined) {
          return previewContent(ctx, database, { ...rest, ...templateCompile(template.purpose, template.draft), source: { content: template.draft.content }, given: { ...exampleValues(template.draft), ...values } });
        }
        const { version: published, frozen } = await findTemplateVersion(ctx.db, template, version);
        return previewContent(ctx, database, {
          ...rest,
          ...templateCompile(template.purpose, published.content),
          source: { compiled: frozen.compiled['']!, sender: frozen.sender, defaultLanguage: frozen.defaultLanguage },
          given: { ...exampleValues(published.content), ...values },
        });
      },
    );

    app.post(
      '/email-databases/:databaseId/content/convert',
      {
        bodyLimit: CONTENT_BODY_LIMIT,
        schema: {
          tags: ['Email content'],
          summary: 'Convert between blocks and Markdown',
          description:
            'EM-400. Viewer or above. Send `markdown` for blocks, or `blocks` for Markdown; converting back loses nothing. A line that is no block becomes a `broken` block, which keeps it, and is named in `problems`.',
          params: databaseIdParam,
          body: convertBody,
          response: { 200: z.object({ blocks: z.array(blockOut), markdown: z.string(), problems: z.array(problemSchema) }), ...errorsFor(400, 401, 403, 404, 413) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        if (request.body.blocks !== undefined) return { blocks: request.body.blocks, markdown: blocksToMarkdown(request.body.blocks), problems: [] };
        const { blocks, problems } = markdownToBlocks(sanitizeText(request.body.markdown!));
        return { blocks, markdown: blocksToMarkdown(blocks), problems };
      },
    );

    app.get(
      '/email-databases/:databaseId/content/reference',
      {
        schema: {
          tags: ['Email content'],
          summary: 'Read what content can hold',
          description: 'EM-410, EM-414. Viewer or above. The formats, every block in both forms, the merge tags with this database’s own attributes, the conditions, its lists, and the limits.',
          params: databaseIdParam,
          response: { 200: referenceSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return contentReference(ctx.db, database.id);
      },
    );
  };
}
