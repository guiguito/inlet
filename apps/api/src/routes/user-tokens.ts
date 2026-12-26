import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sanitizeText } from '@inlet/shared';
import { contactUserIdSchema, emailAddressSchema, normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../context.js';
import { apiError, errors } from '../lib/errors.js';
import { requireProject } from '../services/access.js';
import { principalFromRequest, requireUser } from '../services/principal.js';
import { createUserToken, revokeUserTokens } from '../services/user-tokens.js';
import { errorsFor, projectIdParam } from './schemas.js';

/**
 * User tokens (Foundations FD-036). No MCP tool stands for either route: a token acts as a person
 * (FD-021), and only a signed-in Admin ends them (section 9.6).
 */

const createBodySchema = z.object({
  userId: contactUserIdSchema.describe('Your own ID of the person who is signed in, the one you give the SDK. At most 128 characters; a placeholder such as `null`, `0` or `anonymous` is refused.'),
  email: emailAddressSchema.transform((value) => normalizeAddress(value)!.address).nullable().optional().describe('Their address, if you want it known. Inlet treats it as vouched for by you.'),
  name: z
    .string()
    .overwrite((value) => sanitizeText(value).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim())
    .max(100)
    .transform((value) => value || null)
    .nullable()
    .optional()
    .describe('Their name, on one line.'),
  ttlSeconds: z.int().min(300).max(86_400).default(3_600).describe('How long it is valid: 5 minutes to 24 hours, one hour when left out.'),
});

export function userTokenRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const tags = ['User tokens'];

    app.post(
      '/:projectId/user-tokens',
      {
        schema: {
          tags,
          summary: 'Obtain a user token',
          description:
            'FD-036. For your backend, with a secret key: a short-lived proof that the person using your application is this user ID. Hand it to the application, which sends it as `Inlet-User-Token` beside its publishable key. Give one only to the person it names: whoever holds it can read what is theirs. It is not stored; revoking the key that obtained it does not end it before its time.',
          params: projectIdParam,
          body: createBodySchema,
          response: { 201: z.object({ token: z.string().describe('Prefixed iut_.'), expiresAt: z.iso.datetime() }), ...errorsFor(400, 401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await principalFromRequest(ctx, request);
        if (!principal) throw errors.unauthenticated();
        // Section 9.6: "Not supported" for a signed-in user, who would obtain a proof of being somebody else.
        if (principal.kind !== 'credential' || principal.credential.type !== 'secret') {
          throw apiError('insufficient_scope', 'Only a secret server key obtains a user token.');
        }
        await requireProject(ctx.db, principal, request.params.projectId, 'admin');
        return reply.code(201).send(await createUserToken(ctx, request.params.projectId, request.body));
      },
    );

    app.post(
      '/:projectId/user-tokens/revoke',
      {
        schema: {
          tags,
          summary: 'End every user token of a project',
          description: 'FD-036. A signed-in project Admin. Every token given so far stops working at once, and applications ask your backend for new ones.',
          params: projectIdParam,
          response: { 204: z.undefined().describe('Every token has ended.'), ...errorsFor(401, 403, 404) },
        },
      },
      async (request, reply) => {
        const principal = await requireUser(ctx, request);
        await requireProject(ctx.db, principal, request.params.projectId, 'admin');
        await revokeUserTokens(ctx, request.params.projectId);
        return reply.code(204).send();
      },
    );
  };
}
