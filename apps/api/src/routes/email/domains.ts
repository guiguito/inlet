import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { emailDomainStateEnum } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { requireEmailDatabase } from '../../services/access.js';
import { addDomain, checkDomain, deleteDomain, inspectAnyDomain, inspectionView, listAccountDomains, listDomains, readDomain, resumeByPerson, setReturnPath } from '../../services/email/domains.js';
import { checkLinkDomain, chooseLinkDomain, linkDomainView } from '../../services/email/link-domain.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** Sending domains, the domain inspector and the link domain (EM-240 to EM-246, EM-273, the matrix of 7.2). */

const relativeName = z.string().nullable().describe('For a registrar that adds the domain itself: the same name without it, and `@` for the domain alone. Null while Inlet does not know which part it adds.');
const status = z.enum(['pass', 'fail', 'missing', 'unknown']);
const inspectionSchema = z.object({
  domain: z.string(),
  zone: z.string().nullable().describe('The DNS zone that holds it.'),
  findings: z.array(
    z.object({
      check: z.enum(['spf', 'dkim', 'dmarc', 'return_path', 'bimi']),
      status: status.describe('`missing`: there is no record. `unknown`: a lookup failed, or there is nothing to look for, so nothing is claimed.'),
      name: z.string().describe('Where it was looked for.'),
      records: z.array(z.string()).describe('As published.'),
      purpose: z.string().describe('What the record is for.'),
      message: z.string().describe('What was found, and what to do.'),
    }),
  ),
  aligned: z.object({ spf: z.boolean(), dkim: z.boolean() }).describe('Whether what each proves is the domain of the From address. DMARC asks it of one of them.'),
  readyForBulk: z.boolean().nullable().describe('SPF, DKIM and DMARC pass, with alignment. Null when a lookup failed.'),
  score: z.int().describe('0 to 100: DKIM 35, SPF 20, DMARC 40, or 20 with the policy none, BIMI 5.'),
  partial: z.boolean().describe('A line could not be judged, and is not in the score.'),
  proposedDmarc: z.object({ type: z.string(), name: z.string(), relativeName, value: z.string() }).nullable().describe('The record to create when there is none.'),
});

const domainSchema = z.object({
  id: z.string().describe('Prefixed edm_.'),
  connectionId: z.string(),
  name: z.string(),
  state: z.enum(emailDomainStateEnum.enumValues).describe('What the provider says. `partial`: some of its records are right.'),
  reason: z.string().nullable().describe('The provider’s reason. A verified domain may have one too.'),
  records: z
    .array(z.object({ type: z.string(), name: z.string().describe('Whole.'), relativeName, value: z.string(), priority: z.int().nullable(), purpose: z.string(), verified: z.boolean().nullable().describe('Whether the provider found it or, where it does not say, public DNS has it right. Null: neither says so.') }))
    .describe('The DNS records to create, as the provider gives them.'),
  returnPath: z.string().nullable().describe('The host bounces go to, when it is one of yours.'),
  suggestedReturnPath: z.string().nullable().describe('One to ask for, where the provider lets you choose it and it is not set.'),
  howToVerify: z.string().nullable().describe('EM-244: the credential may not manage domains. How to verify this one at the provider; the first message it takes from it then proves it.'),
  paused: z
    .object({ streams: z.enum(['all', 'marketing_and_service']), since: z.date(), until: z.date().nullable().describe('When one message tries again. Null: until its check passes or a person resumes it.'), reason: z.string() })
    .nullable()
    .describe('`all`: the provider refuses to send from it. `marketing_and_service`: receivers refuse its mail for its authentication, and transactional messages go on (EM-264).'),
  dns: inspectionSchema.nullable().describe('What public DNS said at the last check.'),
  readyForBulk: z.boolean().nullable().describe('Verified by the provider, with SPF, DKIM and DMARC passing. Null when a lookup failed.'),
  verifiedAt: z.date().nullable(),
  lastCheckAt: z.date().nullable(),
  nextCheckAt: z.date().describe('Checked by itself from a minute to six hours after the last time while something is missing, and daily once it is in order.'),
  createdAt: z.date(),
});

const linkDomainSchema = z.object({
  domain: z.string().nullable(),
  choices: z.array(z.string()).describe('What the operator lists in INLET_EMAIL_LINK_DOMAINS.'),
  inUse: z.boolean().describe('Links, pages and images of new messages are on it. False until a check has found this deployment there, and again when one no longer does.'),
  address: z.string().describe('Where they are now.'),
  verifiedAt: z.date().nullable(),
  checkedAt: z.date().nullable(),
  nextCheckAt: z.date().nullable().describe('Checked by itself: daily while it answers, and from a minute to an hour after the last time while it does not.'),
  problem: z.string().nullable().describe('What the last check found wrong. While it holds, the links of new messages lead to INLET_PUBLIC_URL, unless readers cannot open that one.'),
  dnsRecord: z.object({ type: z.string(), name: z.string(), value: z.string() }).nullable(),
  proxy: z.object({ host: z.string(), paths: z.array(z.string()), methods: z.array(z.string()), note: z.string() }).nullable().describe('What the operator’s reverse proxy must bring to Inlet.'),
});

const domainName = z.string().trim().min(1).max(1_000);
const connectionId = z.string().min(1).max(64);
const domainParam = databaseIdParam.extend({ domainId: z.string().min(1).max(64) });

export function emailDomainRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId';
    const tags = ['Email domains'];
    /** Each makes dozens of DNS queries for whoever asks. */
    const lookups = { max: 60, timeWindow: '1 minute' };
    const access = async (request: Parameters<typeof requireManagementPrincipal>[1], role: 'viewer' | 'creator' | 'admin') => {
      const principal = await requireManagementPrincipal(ctx, request);
      const { database } = await requireEmailDatabase(ctx.db, principal, (request.params as { databaseId: string }).databaseId, role);
      return { principal, database };
    };

    app.get(
      `${base}/domains`,
      { schema: { tags, summary: 'List the sending domains', description: 'EM-240 to EM-242. Viewer or above. Each with its state, the DNS records to create and what public DNS says of it.', params: databaseIdParam, querystring: z.object({ connectionId: connectionId.optional() }), response: { 200: z.object({ domains: z.array(domainSchema) }), ...errorsFor(401, 403, 404) } } },
      async (request) => ({ domains: await listDomains(ctx, (await access(request, 'viewer')).database.id, request.query.connectionId) }),
    );

    app.get(
      `${base}/connections/:connectionId/domains`,
      {
        schema: {
          tags,
          summary: 'List the domains a provider account has',
          description: 'EM-240. Creator or Admin. To bring one in, add it with `POST …/domains`. `howToVerify` replaces the list when the credential may not read it.',
          params: databaseIdParam.extend({ connectionId }),
          response: { 200: z.object({ domains: z.array(z.object({ name: z.string(), state: z.enum(emailDomainStateEnum.enumValues), added: z.boolean() })), howToVerify: z.string().nullable() }), ...errorsFor(400, 401, 403, 404, 409, 502) },
        },
      },
      async (request) => listAccountDomains(ctx, (await access(request, 'creator')).database, request.params.connectionId),
    );

    app.post(
      `${base}/domains`,
      {
        schema: {
          tags,
          summary: 'Add a sending domain',
          description: 'EM-240, EM-244. Creator or Admin. Created at the provider, or brought in as it is when the account has it. The answer holds the DNS records to create. When the credential may not manage domains it is recorded all the same, and `howToVerify` says what to do at the provider. Adding one again checks it again.',
          params: databaseIdParam,
          body: z.object({ connectionId, domain: domainName }),
          response: { 201: domainSchema, ...errorsFor(400, 401, 403, 404, 409, 502) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request, 'creator');
        return reply.code(201).send(await addDomain(ctx, database, principal, request.body));
      },
    );

    app.get(
      `${base}/domains/:domainId`,
      { schema: { tags, summary: 'Read a sending domain', description: 'Viewer or above.', params: domainParam, response: { 200: domainSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => readDomain(ctx, (await access(request, 'viewer')).database.id, request.params.domainId),
    );

    app.delete(
      `${base}/domains/:domainId`,
      { schema: { tags, summary: 'Delete a sending domain', description: 'EM-006. Creator or Admin. Here alone: the provider keeps it, since other applications of the account may send with it, and `remainsAtProvider` says so. `sending_state_conflict` while a sender has its address on it or messages from it wait.', params: domainParam, response: { 200: z.object({ deleted: z.literal(true), remainsAtProvider: z.array(z.object({ kind: z.string(), name: z.string() })) }), ...errorsFor(401, 403, 404, 409) } } },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        return deleteDomain(ctx, database, principal, request.params.domainId);
      },
    );

    app.post(
      `${base}/domains/:domainId/check`,
      { config: { rateLimit: lookups }, schema: { tags, summary: 'Check a sending domain now', description: 'EM-241, EM-242. Creator or Admin. Asks the provider and public DNS. When everything is right it ends a pause; asked by a key, not one that began with right records before its time is over. Asked twice within five seconds, it answers what it found the first time.', params: domainParam, response: { 200: domainSchema, ...errorsFor(401, 403, 404, 429) } } },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        return checkDomain(ctx, database, principal, request.params.domainId);
      },
    );

    app.put(
      `${base}/domains/:domainId/return-path`,
      { schema: { tags, summary: 'Choose the return path of a domain', description: 'EM-287. Creator or Admin. `host` is a name under the domain that serves nothing else, such as the `suggestedReturnPath`; null goes back to the provider’s own. The records to create come with the answer.', params: domainParam, body: z.object({ host: domainName.nullable() }), response: { 200: domainSchema, ...errorsFor(400, 401, 403, 404, 409, 502) } } },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        return setReturnPath(ctx, database, principal, request.params.domainId, request.body.host);
      },
    );

    app.post(
      `${base}/domains/:domainId/resume`,
      { schema: { tags, summary: 'Resume a sending domain', description: 'EM-211, EM-264. A signed-in Creator or Admin. Ends its pause, whatever its records say. If the cause is still there the next refusals pause it again.', params: domainParam, response: { 200: domainSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => {
        const { principal, database } = await access(request, 'creator');
        return resumeByPerson(ctx, database, principal, request.params.domainId);
      },
    );

    app.post(
      `${base}/inspect-domain`,
      {
        config: { rateLimit: lookups },
        schema: {
          tags,
          summary: 'Inspect any domain',
          description: 'EM-273. Viewer or above. Reads SPF, DKIM, DMARC and BIMI in public DNS, and changes nothing. Nothing is sent to the domain itself. DKIM is looked for under the selectors of the domains of this email database, or of one connection, and those given.',
          params: databaseIdParam,
          body: z.object({ domain: domainName, connectionId: connectionId.optional(), selectors: z.array(z.string().regex(/^[A-Za-z0-9_](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9_])?$/, 'A selector is the s= of a DKIM-Signature.')).max(10).optional() }),
          response: { 200: inspectionSchema, ...errorsFor(400, 401, 403, 404, 429) },
        },
      },
      async (request) => inspectionView(await inspectAnyDomain(ctx, (await access(request, 'viewer')).database, request.body)),
    );

    // --- The link domain ---

    app.get(
      `${base}/link-domain`,
      { schema: { tags, summary: 'Read the link domain', description: 'EM-246. Viewer or above. The host of links, pages and images, the DNS record to create and what the proxy must bring to Inlet.', params: databaseIdParam, response: { 200: linkDomainSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => linkDomainView(ctx, (await access(request, 'viewer')).database),
    );

    app.put(
      `${base}/link-domain`,
      { schema: { tags, summary: 'Choose the link domain', description: 'EM-246. A signed-in Admin. One of `choices`, checked before the answer; null goes back to the address of the deployment. Links already sent keep their host, so the old one must keep answering.', params: databaseIdParam, body: z.object({ domain: z.string().trim().toLowerCase().max(253).nullable() }), response: { 200: linkDomainSchema, ...errorsFor(400, 401, 403, 404, 409) } } },
      async (request) => {
        const { principal, database } = await access(request, 'admin');
        if (principal.kind === 'credential') throw apiError('insufficient_scope', 'Only a signed-in Admin can choose the link domain. An API key cannot.');
        return chooseLinkDomain(ctx, database, principal, request.body.domain);
      },
    );

    app.post(
      `${base}/link-domain/check`,
      { schema: { tags, summary: 'Check the link domain', description: 'EM-246. A signed-in Admin. Asks the host over HTTPS whether this deployment answers there. It is used from the first check that finds it, and no longer from one that does not. It happens by itself too.', params: databaseIdParam, response: { 200: linkDomainSchema, ...errorsFor(400, 401, 403, 404, 409) } } },
      async (request) => {
        const { principal, database } = await access(request, 'admin');
        if (principal.kind === 'credential') throw apiError('insufficient_scope', 'Only a signed-in Admin can check the link domain. An API key cannot.');
        return checkLinkDomain(ctx, database);
      },
    );
  };
}
