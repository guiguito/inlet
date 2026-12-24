import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { brandSchema } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { requireEmailDatabase } from '../../services/access.js';
import { createBrand, deleteBrand, listBrands, readBrand, updateBrand } from '../../services/email/brands.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** Brands (EM-425, the matrix of 7.2). */

const file = z.string().max(64).nullable().optional();
const { logo, icon, ...shape } = brandSchema.shape;
/** Of a request: every field but the name may be left out. */
export const brandPatchSchema = z.object({
  ...z.object(shape).partial().shape,
  logoMediaId: file.describe('A file of the library, shown 40 pixels high above every message. Its alternative text is the file’s. Null for the name in its place.'),
  iconMediaId: file.describe('A file of the library, for the browser tab of public pages. Messages have no place for it.'),
});

export const brandDraftSchema = brandPatchSchema.extend({ name: shape.name });

const colorsOut = z.object({ accent: z.string(), background: z.string(), surface: z.string(), text: z.string() });
/** Written out: `brandSchema` transforms what it reads, which an answer cannot do. */
const schemaOut = z.object({
  id: z.string().describe('Prefixed brd_.'),
  name: z.string(),
  logo: z.object({ url: z.string(), alt: z.string() }).nullable(),
  icon: z.string().nullable(),
  light: colorsOut,
  dark: colorsOut,
  typeface: shape.typeface,
  headerAlign: shape.headerAlign,
  cornerRadius: shape.cornerRadius,
  links: z.array(z.object({ kind: z.string(), url: z.string() })),
  footerText: z.record(z.string(), z.string()).describe('By language, matched as editions are.'),
  sentWithInlet: z.boolean(),
  logoMediaId: z.string().nullable(),
  iconMediaId: z.string().nullable(),
  usedBySenders: z.array(z.object({ id: z.string(), label: z.string() })),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const brandParam = databaseIdParam.extend({ brandId: z.string().min(1).max(64) });

export function emailBrandRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId/brands';
    const tags = ['Email content'];

    app.get(
      base,
      { schema: { tags, summary: 'List brands', description: 'Viewer or above. In the order they were created.', params: databaseIdParam, response: { 200: z.object({ brands: z.array(schemaOut) }), ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return { brands: await listBrands(ctx, database) };
      },
    );

    app.post(
      base,
      {
        schema: {
          tags,
          summary: 'Create a brand',
          description: 'EM-425. Creator or Admin. A name is enough: the rest begins as the look of an email database without a brand. Senders use a brand; preview one with `brandId` in `/content/render`.',
          params: databaseIdParam,
          body: brandDraftSchema,
          response: { 201: schemaOut, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return reply.code(201).send(await createBrand(ctx, database, request.body));
      },
    );

    app.get(
      `${base}/:brandId`,
      { schema: { tags, summary: 'Read a brand', description: 'Viewer or above.', params: brandParam, response: { 200: schemaOut, ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'viewer');
        return readBrand(ctx, database, request.params.brandId);
      },
    );

    app.patch(
      `${base}/:brandId`,
      {
        schema: {
          tags,
          summary: 'Change a brand',
          description: 'EM-425, EM-453. Creator or Admin. Send only what changes; `links` and `footerText` are replaced whole. Previews and drafts show it at once. What is published or scheduled keeps the brand it had: such a template says `updateAvailable`.',
          params: brandParam,
          body: brandPatchSchema,
          response: { 200: schemaOut, ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        return updateBrand(ctx, database, request.params.brandId, request.body);
      },
    );

    app.delete(
      `${base}/:brandId`,
      {
        schema: {
          tags,
          summary: 'Delete a brand',
          description: 'Creator or Admin. The senders in `usedBySenders` go back to the default look. What was published with the brand keeps it.',
          params: brandParam,
          response: { 200: z.object({ deleted: z.literal(true) }), ...errorsFor(401, 403, 404) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        const { database } = await requireEmailDatabase(ctx.db, principal, request.params.databaseId, 'creator');
        await deleteBrand(ctx, database, request.params.brandId);
        return { deleted: true as const };
      },
    );
  };
}
