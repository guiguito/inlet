import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { receiveEvents } from '../../services/email/provider-events.js';
import { errorsFor } from '../schemas.js';

/** Events of a batch of a thousand messages fit in it; nothing a provider sends is larger. */
const BODY_LIMIT = 1024 * 1024;

/**
 * `POST /v1/email-provider-events/{connectionId}` (EM-231, EM-232): for the provider alone, which proves
 * itself by its signature and holds no key of ours. Exempt from the ceiling per address, since a provider
 * posts everybody's events from a few (EM-208); only what fails its proof is limited, in the service. Not
 * open to other origins: nothing in a browser calls it.
 */
export function emailProviderEventRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    // The signature is over the bytes as they came, so nothing parses them first. In this plugin only.
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: BODY_LIMIT }, (_request, body, done) => done(null, body));
    app.post(
      '/email-provider-events/:connectionId',
      {
        bodyLimit: BODY_LIMIT,
        config: { rateLimit: false },
        schema: {
          tags: ['Email delivery'],
          summary: 'Receive the events of a mail provider',
          description: 'Called by the provider, never by you: the address and the events to choose are on the page of the connection. Authenticated by the provider’s signature over the raw body, not by a project key. Stored before it is answered, once for each event ID, and processed afterwards. An event without a valid proof is refused with `unauthenticated` and changes nothing.',
          params: z.object({ connectionId: z.string().min(1).max(64) }),
          response: { 200: z.object({ received: z.int().describe('How many were new.') }), ...errorsFor(401, 404, 413, 429) },
        },
      },
      async (request) => ({
        received: await receiveEvents(ctx, request.params.connectionId, { headers: request.headers, body: Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0), query: request.query as Record<string, unknown>, now: new Date() }),
      }),
    );
  };
}
