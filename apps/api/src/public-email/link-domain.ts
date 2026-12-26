import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { answerChallenge, CHALLENGE_PATH, LINK_PATHS } from '../services/email/link-domain.js';
import { guarded } from './page.js';

/** What answers on a link domain (EM-246): the addresses messages lead to, and nothing of the interface or the API. */

const bare = (host: string): string => host.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');

/** The host as the proxy tells it and as it arrived, since either may be the one a reader sees. */
const hostsOf = (request: FastifyRequest): string[] => [bare(request.host), bare(request.headers.host ?? '')];

/** The link domains among them, for what answers only for the email databases that have it (`newsletterAt`). Any other name is the deployment's own to whoever asks, so a forged one shows no more than that does. */
export const linkHostsOf = (request: FastifyRequest, linkDomains: readonly string[]): string[] => (linkDomains.length === 0 ? [] : hostsOf(request).filter((host) => linkDomains.includes(host)));

/** On the root, before any route is known, so that a path nobody serves and the files of the interface are refused as well. */
export function onlyLinksOnLinkDomains(app: FastifyInstance, linkDomains: readonly string[]): void {
  if (linkDomains.length === 0) return;
  const known = new Set(linkDomains);
  app.addHook('onRequest', async (request, reply) => {
    if (!hostsOf(request).some((host) => known.has(host)) || LINK_PATHS.some((path) => request.url.startsWith(path))) return;
    return reply.code(404).header('cache-control', 'no-store').type('text/plain; charset=utf-8').send('Not found.\n');
  });
}

/** The proof that a host leads to this deployment. It says nothing but that, to anybody who asks. */
export const linkDomainAnswerRoute = (ctx: AppContext): FastifyPluginAsync => async (app) => {
  app.get<{ Params: { nonce: string } }>(`${CHALLENGE_PATH}:nonce`, { config: { rateLimit: false }, schema: { hide: true } }, async (request, reply) => {
    if (!/^[\w-]{20,64}$/.test(request.params.nonce)) return guarded(reply).code(404).type('text/plain').send('Not found.\n');
    return guarded(reply).type('application/json').send(answerChallenge(ctx, request.params.nonce, bare(request.host)));
  });
};
