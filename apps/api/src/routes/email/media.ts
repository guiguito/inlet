import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sanitizeText } from '@inlet/shared';
import type { AppContext } from '../../context.js';
import { apiError } from '../../lib/errors.js';
import { requireEmailDatabase } from '../../services/access.js';
import { deleteMedia, listMedia, openMedia, readMedia, updateMedia, uploadMedia } from '../../services/email/media.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** The media library (EM-430 to EM-433, the matrix of 7.2), and `GET /m/{key}`, which serves its files. */

const alternativeText = z.string().overwrite((text) => sanitizeText(text).replace(/\s+/g, ' ').trim()).max(500);

const mediaShape = {
  id: z.string().describe('Prefixed med_.'),
  url: z.string().describe('Public: whoever has this address sees the file, without signing in. Nobody can guess it.'),
  filename: z.string(),
  mediaType: z.string().describe('image/png, image/jpeg or image/gif: what is stored, whatever was sent.'),
  bytes: z.int(),
  width: z.int(),
  height: z.int(),
  alternativeText: z.string().describe('Proposed where the file is used; each use may say it differently.'),
  createdAt: z.date(),
};
const mediaSchema = z.object(mediaShape);
const usedSchema = z.object({
  ...mediaShape,
  usedIn: z.array(z.object({ kind: z.enum(['template', 'brand', 'list']), id: z.string(), name: z.string(), where: z.string().describe('Such as `draft`, `published version 3` or `logo`.') })),
  sent: z.boolean().describe('Shown by something that sent messages. Content given with the request of a single message is not searched.'),
  warning: z.string().nullable().describe('What deleting it does to messages already sent; null when none shows it.'),
});

const mediaParam = databaseIdParam.extend({ mediaId: z.string().min(1).max(64) });

export function emailMediaRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId/media';
    const tags = ['Email content'];

    app.get(
      base,
      {
        schema: {
          tags,
          summary: 'List the files of the library',
          description: 'EM-432. Viewer or above. Newest first, 50 a page by default; pass `nextCursor` back as `cursor`. `q` searches names and alternative texts.',
          params: databaseIdParam,
          querystring: z.object({ q: z.string().trim().max(200).optional(), cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
          response: { 200: z.object({ media: z.array(mediaSchema), nextCursor: z.string().nullable() }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        const { q, cursor, limit } = request.query;
        return listMedia(ctx, database, { query: q || undefined, cursor, limit });
      },
    );

    app.post(
      base,
      {
        schema: {
          tags,
          summary: 'Add a file to the library',
          description:
            'EM-430. Creator or Admin. Multipart, with a `file` part and an optional `alternativeText` field before it or after. **The file becomes public:** it is served without a credential, at an address nobody can guess. PNG, JPEG, WebP, GIF or SVG, at most 10 MB, 25 megapixels and 16,383 pixels on a side, read from the content and not the name. It is scanned where the deployment scans, freed of its metadata, and made no wider than 1,200 pixels; WebP becomes PNG or JPEG and an SVG is drawn to PNG. An animated GIF keeps its frames and its size. `rate_limit_exceeded` when twenty SVG are waiting to be drawn.',
          params: databaseIdParam,
          consumes: ['multipart/form-data'],
          response: { 201: mediaSchema, ...errorsFor(400, 401, 403, 404, 413, 415, 429) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        if (!request.isMultipart()) throw apiError('unsupported_media_type', 'Send the file as multipart/form-data, in a part named file.');
        let source: Buffer | undefined;
        let filename = '';
        let alternative = '';
        try {
          for await (const part of request.parts()) {
            if (part.type === 'file') {
              // Read in any case: a part left unread would hold the request open.
              const bytes = await part.toBuffer();
              if (part.fieldname === 'file') [source, filename] = [bytes, part.filename ?? ''];
            } else if (part.fieldname === 'alternativeText') alternative = String(part.value);
          }
        } catch (error) {
          // A limit passed has its status. A form cut short, without a boundary or with a second file has none.
          if ((error as { statusCode?: number }).statusCode !== undefined) throw error;
          throw apiError('validation_failed', 'That form could not be read. Send one complete multipart/form-data body, with one file in it.', [{ path: 'file', code: 'unreadable', message: 'Send one file.' }]);
        }
        if (!source) throw apiError('validation_failed', 'Send the image in a part named file.', [{ path: 'file', code: 'required', message: 'file is required.' }]);
        const alt = alternativeText.safeParse(alternative);
        if (!alt.success) throw apiError('validation_failed', 'An alternative text has at most 500 characters.', [{ path: 'alternativeText', code: 'too_big', message: 'At most 500 characters.' }]);
        return reply.code(201).send(await uploadMedia(ctx, database, principal, { source, filename, alternativeText: alt.data }));
      },
    );

    app.get(
      `${base}/:mediaId`,
      {
        schema: {
          tags,
          summary: 'Read a file and where it is used',
          description: 'EM-432. Viewer or above. The drafts, versions, brands and confirmation messages that show it, and whether messages already sent do.',
          params: mediaParam,
          response: { 200: usedSchema, ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readMedia(ctx, database, request.params.mediaId);
      },
    );

    app.patch(
      `${base}/:mediaId`,
      {
        schema: {
          tags,
          summary: 'Change the name or the alternative text of a file',
          description: 'EM-432. Creator or Admin. The alternative text of a logo is this one. An image in a content keeps the text written there.',
          params: mediaParam,
          body: z.object({ filename: z.string().trim().min(1).max(200).optional(), alternativeText: alternativeText.optional() }).refine((body) => Object.values(body).some((value) => value !== undefined), 'Send a filename or an alternativeText.'),
          response: { 200: mediaSchema, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return updateMedia(ctx, database, request.params.mediaId, request.body);
      },
    );

    app.delete(
      `${base}/:mediaId`,
      {
        schema: {
          tags,
          summary: 'Delete a file',
          description:
            'EM-432. Creator or Admin. Its address answers `404` from then on, though a mail client or a proxy may keep a copy. When messages already sent show it, it disappears from them: that takes its file name as `confirm`, and `confirmation_mismatch` says so without it.',
          params: mediaParam,
          querystring: z.object({ confirm: z.string().max(300).optional() }),
          response: { 200: z.object({ deleted: z.literal(true) }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await deleteMedia(ctx, database, request.params.mediaId, request.query.confirm);
        return { deleted: true as const };
      },
    );
  };
}

/**
 * EM-431: outside `/v1`, without a credential, for whoever a message was sent to. Exempt from the ceiling
 * per address, as tracked images are (7.1): the proxies of mail companies fetch for many people from a
 * few addresses. A key is 256 random bits, so there is nothing to find by trying.
 */
export function publicMediaRoute(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/m/:key',
      { config: { rateLimit: false }, schema: { hide: true, params: z.object({ key: z.string() }) } },
      async (request, reply) => {
        const file = await openMedia(ctx, request.params.key);
        reply.header('x-content-type-options', 'nosniff').header('content-security-policy', "default-src 'none'; sandbox");
        if (!file) {
          reply.header('cache-control', 'no-store');
          throw apiError('not_found', 'There is no file at this address.');
        }
        return reply
          .type(file.contentType)
          // What is at an address never changes: another file has another key.
          .header('cache-control', 'public, max-age=31536000, immutable')
          .header('cross-origin-resource-policy', 'cross-origin')
          .headers(file.contentLength === undefined ? {} : { 'content-length': file.contentLength })
          .send(file.stream);
      },
    );
  };
}
