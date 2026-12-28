import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../context.js';
import { ApiError, apiError } from '../lib/errors.js';
import { ERASURE_DATABASE_TYPES, eraseIdentity, previewErasure } from '../services/erasure.js';
import { requireManagementPrincipal } from '../services/principal.js';
import { errorsFor, projectIdParam } from './schemas.js';

/**
 * The project's erasure of an installation ID, a user ID or an address (Foundations FD-033, UX Analytics
 * AN-183 to AN-185, 7.2, 7.3; Crash Reports CR-047; Feedback Collection FR-064A; Email EM-145, EM-146; Customer Support SU-142). A signed-in
 * project Admin or database Admin, or the project's secret key (FD-020); never a publishable key.
 * PostgreSQL decides who may erase, so both routes answer while the event store is down.
 */

const subjectSchema = {
  kind: z.enum(['installation', 'user', 'address']).describe('What `id` is: an installation ID (a UUID), a user ID or an email address.'),
  id: z.string().min(1).max(1_000).describe('What to erase: the installation ID or the user ID exactly as the application sent it (an installation ID in any letter case, 128 characters at most), or the address in any letter case.'),
};

const counts = z.record(z.string(), z.int());
const databaseType = z.enum(ERASURE_DATABASE_TYPES);

const previewSchema = z.object({
  kind: z.enum(['installation', 'user', 'address']),
  id: z.string(),
  databases: z
    .array(
      z.object({
        type: databaseType,
        id: z.string(),
        name: z.string(),
        status: z.enum(['counted', 'unreachable']).describe('`unreachable`: an analytics database the event store could not be asked about; an erasure selecting it is recorded and applies once the store answers.'),
        counts: counts.nullable().describe('What the erasure would delete: `reports` and `groupUsers` (the user ID’s group-user associations) in a crash database, `submissions` and `attachments` in a feedback database, `events` and `installations` in an analytics database, `draftRules` and `versionRules` (the rules naming the ID in the draft and across the versions) in a config database, and in an email database `contacts`, `messages` (kept in the counts, without the address, the content or the values), `suppressions`, `webhookDeliveries`, `importFiles`, `customEvents` and `receivedMail` (the messages the person wrote to a receiving domain, waiting or with their original still here), and in a support database `conversations`, `claimedConversations` (for a user ID, those that give it without a proof), `installationConversations` (those that carry only an installation that is the user’s alone, from before they signed in), `otherConversations` (for an address: those of others that it is taken out of, which stay), `images` (files of any kind), `devices` and `blocks` (kept, without their note; what is erased is in them as a keyed hash). Null when unreachable.'),
        note: z.string().optional().describe('What to know before selecting it.'),
      }),
    )
    .describe('Every database of the project you administer where the ID may be, crash first, then feedback, analytics, config, email and support, each by name. An installation ID is in no email database, and an address in email and support databases only.'),
  userIds: z.array(z.string()).describe('EM-145, SU-142: for an address, the user IDs of its contacts, and those your backend gave with it to a support database. One that somebody only typed the address beside is named in `note` and is not here. The other databases of the project know the person by them: preview and erase each one too.'),
  notice: z.string().describe('What the erasure matches: the identity fields only (AN-183), or the address (EM-145, SU-142).'),
  limits: z.string().describe('What erasure does not do or reach (AN-184, EM-146, SU-142).'),
});

const eraseBody = z.object({
  ...subjectSchema,
  confirm: z.string().describe('The same ID or address again, exactly (Foundations FD-022).'),
  databases: z.array(z.string().min(1)).min(1).max(500).describe('The IDs of the databases to erase in, from the preview.'),
});

const eraseSchema = z.object({
  erasureId: z.int().describe('The erasure’s record, which names its actor, time, kind and counts, never the ID (AN-185).'),
  kind: z.enum(['installation', 'user', 'address']),
  databases: z.array(
    z.object({
      type: databaseType,
      id: z.string(),
      name: z.string(),
      status: z.enum(['erased', 'deferred']).describe('`deferred`: an analytics database the event store could not reach; its erasure is recorded and applies once the store answers, and has no counts.'),
      deleted: counts.nullable().describe('What was deleted, in the units of the preview; null when deferred. Analytics events are unreadable at once and leave the event store’s files within the operator’s bound, 30 days by default.'),
    }),
  ),
  limits: z.string(),
});

/**
 * FD-033, AN-185: a failure is logged by its kind and code, never its message, since a database
 * error's message carries the query's parameters, the erased ID among them (as the fetch route
 * logs, RC-044).
 */
export async function withoutTheId<T>(request: FastifyRequest, work: () => Promise<T>, failed = 'erasure failed'): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const { name, code } = error as { name?: string; code?: unknown };
    const cause = (error as { cause?: { code?: unknown } }).cause?.code;
    request.log.error({ route: request.routeOptions.url, kind: name, code: typeof code === 'string' ? code : typeof cause === 'string' ? cause : undefined }, failed);
    throw apiError('internal_error', 'Something went wrong on our side.');
  }
}

export function erasureRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      '/projects/:projectId/erasures/preview',
      {
        schema: {
          tags: ['Erasure'],
          summary: 'Preview the erasure of an installation ID, a user ID or an address',
          description:
            'FD-033, AN-183. What erasing the ID would delete in each database of the project you administer: crash reports carrying the user ID or the installation ID of an installation being erased, with the user ID’s group-user associations; submissions carrying them, with their attachments; analytics events; and in a config database, which holds no ID from a fetch, the rules of the draft and of the versions that name the ID (RC-100). Erasing a user ID erases, in each analytics database, its server installation and every installation on which it is the only user ID ever seen, and the crash reports and submissions of those installations — reports sent before sign-in included. It matches the identity fields only, not IDs placed in clientContext or params. An address is looked for in email databases (EM-145), for the contact who has it or the messages sent to one that never was a contact, and in support databases (SU-142), for the conversations of whoever gave it. For the first, `userIds` names whom to erase in the other databases. Project or database Admin, or the secret key. Holds an analytics query slot while it counts events.',
          params: projectIdParam,
          body: z.object(subjectSchema),
          response: { 200: previewSchema, ...errorsFor(400, 401, 403, 404, 503) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        return withoutTheId(request, () => previewErasure(ctx, principal, request.params.projectId, request.body));
      },
    );

    app.post(
      '/projects/:projectId/erasures',
      {
        schema: {
          tags: ['Erasure'],
          summary: 'Erase an installation ID, a user ID or an address across the project',
          description:
            'FD-033, AN-183 to AN-185. Deletes what the preview lists in the databases you select, the exact ID repeated as `confirm` (`confirmation_mismatch` otherwise). Crash reports and submissions are deleted in the request; in a config database the ID is removed from the rules of the draft and every version (`equals` becomes `in []`, `notEquals` `notIn []`), each version otherwise unchanged and the active version still active, the draft’s revision incremented and the active version recompiled (RC-100); in an email database (EM-146) the contact goes with its consent records, the content and values of its messages, the webhook deliveries and import files that name it, and its messages stay in the counts without an address; what it left or is suppressed for survives as a keyed hash (EM-057); in a support database (SU-142) whole conversations go with their images and the person’s devices, and a block on them stays, without its note, and with what was erased as a keyed hash; analytics events are unreadable when it answers and deleted from the event store by the worker, which keeps events the same IDs send afterwards. Recorded with its actor, time and counts, never the ID. Erasure does not stop an application from sending again (`setEnabled(false, {forget: true})` does) and does not reach backups, past exports, messages already sent to Slack, or the logs and lists of a mail provider.',
          params: projectIdParam,
          body: eraseBody,
          response: { 200: eraseSchema, ...errorsFor(400, 401, 403, 404, 503) },
        },
      },
      async (request) => {
        const principal = await requireManagementPrincipal(ctx, request);
        return withoutTheId(request, () => eraseIdentity(ctx, principal, request.params.projectId, request.body));
      },
    );
  };
}
