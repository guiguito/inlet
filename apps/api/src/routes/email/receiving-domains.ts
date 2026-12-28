import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.js';
import { emailReceivingStateEnum } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { requireEmailDatabase } from '../../services/access.js';
import { addReceivingDomain, checkReceivingDomain, deleteReceivingDomain, listReceivingDomains, readReceivingDomain, RECEIVING_DOMAINS_MAX, setUpReceiving } from '../../services/email/inbound/domains.js';
import { requireManagementPrincipal } from '../../services/principal.js';
import { databaseIdParam, errorsFor } from '../schemas.js';

/** Receiving domains (EM-247, the matrix of 7.2): a Viewer or a key reads, a Creator or a key checks, a signed-in Admin does the rest. */

const mailHost = z.object({ host: z.string(), priority: z.int() });
const reasonSchema = z.object({ code: z.string(), message: z.string() });
const resourceSchema = z.object({ kind: z.string(), name: z.string() });
const receivingDomainSchema = z.object({
  id: z.string().describe('Prefixed rcd_.'),
  connectionId: z.string(),
  name: z.string(),
  state: z.enum(emailReceivingStateEnum.enumValues).describe('Of the MX record alone. `pending`: not found yet. `lost`: it was found, and is not any more.'),
  reason: z.string().nullable().describe('Why the record is not in place, and what to do.'),
  record: z
    .object({ type: z.literal('MX'), name: z.string().describe('Whole.'), relativeName: z.string().nullable().describe('For a registrar that adds the domain itself; `@` for the domain alone. Null while Inlet does not know which part it adds.'), value: z.string(), priority: z.int() })
    .nullable()
    .describe('The record to create. Null while the provider gives none, before `setup`.'),
  found: z.array(mailHost).nullable().describe('The MX records public DNS has, the first to be asked first. Null: it did not answer yet.'),
  replaces: z.array(mailHost).describe('Mail of this domain goes there now, and would not any more. When it is not empty, use a subdomain that has no mail.'),
  suggestedName: z.string().nullable().describe('That subdomain.'),
  problems: z.array(reasonSchema.extend({ stopsMail: z.boolean().describe('False: it only says that Inlet cannot tell, or is of something else, and mail may arrive all the same. So is `receiving_not_verified` of Resend while the MX record is not found: it goes once the record is there, so create it.') })).describe('What the provider has against its mail. Empty: nothing that is known.'),
  providerTakes: z.boolean().nullable().describe('Whether the provider takes its mail, as it said last: false with a problem that stops mail, null when that is not known.'),
  testConnection: z.boolean().describe('It is on the test connection, which receives nothing from people.'),
  problemsReadAt: z.date().nullable().describe('When the provider last said so. Null: it has not answered since the last set-up, or at all, and an empty `problems` means nothing.'),
  setUpAt: z.date().nullable().describe('When Inlet last set it up at the provider. Null: never, or a person did it there.'),
  lastMailAt: z.date().nullable(),
  unknownMail: z.int().describe('Messages to an address of this domain that nobody uses: deleted unread, and counted.'),
  lastCheckAt: z.date().nullable(),
  nextCheckAt: z.date().describe('Checked by itself: every minute until the record is found, and daily afterwards.'),
  createdAt: z.date(),
});

const domainParam = databaseIdParam.extend({ receivingDomainId: z.string().min(1).max(64) });

export function emailReceivingDomainRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    const base = '/email-databases/:databaseId/receiving-domains';
    const tags = ['Email domains'];
    const access = async (request: Parameters<typeof requireManagementPrincipal>[1], role: 'viewer' | 'creator' | 'admin', person?: string) => {
      const principal = await requireManagementPrincipal(ctx, request);
      const { database } = await requireEmailDatabase(ctx.db, principal, (request.params as { databaseId: string }).databaseId, role);
      if (person && principal.kind === 'credential') throw apiError('insufficient_scope', `Only a signed-in Admin can ${person} a receiving domain. An API key cannot.`);
      return { principal, database };
    };

    app.get(
      base,
      { schema: { tags, summary: 'List the receiving domains', description: 'EM-247. Viewer or above. Each with the MX record to create, and what stands in the way of its mail.', params: databaseIdParam, response: { 200: z.object({ domains: z.array(receivingDomainSchema) }), ...errorsFor(401, 403, 404) } } },
      async (request) => ({ domains: await listReceivingDomains(ctx, (await access(request, 'viewer')).database.id) }),
    );

    app.post(
      base,
      {
        schema: {
          tags,
          summary: 'Add a receiving domain',
          description: `EM-247. A signed-in Admin. At most ${RECEIVING_DOMAINS_MAX}, each on a connection that can receive, and of one email database in the deployment: \`name_conflict\` otherwise. Nothing changes at the provider before \`setup\`, nor in DNS, which is yours. Read \`replaces\` before you create the record. Adding one again checks it again.`,
          params: databaseIdParam,
          body: z.object({ connectionId: z.string().min(1).max(64), domain: z.string().trim().min(1).max(1_000) }),
          response: { 201: receivingDomainSchema, ...errorsFor(400, 401, 403, 404, 409) },
        },
      },
      async (request, reply) => {
        const { principal, database } = await access(request, 'admin', 'add');
        return reply.code(201).send(await addReceivingDomain(ctx, database, principal, request.body));
      },
    );

    app.get(
      `${base}/:receivingDomainId`,
      { schema: { tags, summary: 'Read a receiving domain', description: 'EM-247. Viewer or above.', params: domainParam, response: { 200: receivingDomainSchema, ...errorsFor(401, 403, 404) } } },
      async (request) => readReceivingDomain(ctx, (await access(request, 'viewer')).database.id, request.params.receivingDomainId),
    );

    app.delete(
      `${base}/:receivingDomainId`,
      {
        schema: {
          tags,
          summary: 'Delete a receiving domain',
          description: 'EM-247. A signed-in Admin. `sending_state_conflict`, naming them, while support addresses or a linked support database use it. What Inlet set up for it at the provider is ended; `remainsAtProvider` names what a person has to delete there, and `problem` says why when the provider refused or did not answer. The MX record is yours to remove.',
          params: domainParam,
          response: { 200: z.object({
            deleted: z.literal(true),
            remainsAtProvider: z.array(resourceSchema),
            keptAtProvider: z.array(resourceSchema).describe('What the receiving domains of a connection share there, which is never deleted: mail may wait in it.'),
            keptFor: z.array(z.string()).describe('The receiving domains of the connection that go on using that. Empty: none does.'),
            setUpBy: z.enum(['inlet', 'hand']).nullable().describe('`hand`: by a person, with the template or without. Null: not by Inlet, which cannot tell whether somebody did.'),
            note: z.string().nullable().describe('What goes on at the provider all the same, for a person to read.'),
            problem: z.string().nullable(),
          }), ...errorsFor(401, 403, 404, 409) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'admin', 'delete');
        return deleteReceivingDomain(ctx, database, principal, request.params.receivingDomainId);
      },
    );

    app.post(
      `${base}/:receivingDomainId/check`,
      { config: { rateLimit: { max: 60, timeWindow: '1 minute' } }, schema: { tags, summary: 'Check a receiving domain now', description: 'EM-247. Creator or Admin. Asks public DNS for its MX record, then the provider. Asked twice within five seconds, it answers what it found the first time.', params: domainParam, response: { 200: receivingDomainSchema.extend({ looked: z.boolean().describe('False: the last look was within five seconds, and nothing was asked again.') }), ...errorsFor(401, 403, 404, 429) } } },
      async (request) => checkReceivingDomain(ctx, (await access(request, 'creator')).database, request.params.receivingDomainId),
    );

    app.post(
      `${base}/:receivingDomainId/setup`,
      {
        schema: {
          tags,
          summary: 'Set up receiving for a domain',
          description: 'EM-289, EM-297. A signed-in Admin. Without `create`, answers what would be made at the provider and, where there is one, a template that does the same. With `create: true`, makes it, which may take a minute; the other receiving domains of the connection are set up again with it. `warnings` say what will keep mail from arriving, and stop nothing. `provider_refused` carries the provider’s words.',
          params: domainParam,
          body: z.object({ create: z.boolean().default(false) }).default({ create: false }),
          response: { 200: z.object({ resources: z.array(resourceSchema), template: z.string().nullable(), templateSteps: z.array(z.string()).optional().describe('How to use the template at the provider.'), warnings: z.array(reasonSchema), created: z.boolean(), domain: receivingDomainSchema }), ...errorsFor(400, 401, 403, 404, 409, 502) },
        },
      },
      async (request) => {
        const { principal, database } = await access(request, 'admin', 'set up');
        return setUpReceiving(ctx, database, principal, request.params.receivingDomainId, request.body.create);
      },
    );
  };
}
