import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { normalizeUuid } from '@inlet/shared/analytics-core';
import { isAnyOf } from '../db/any.js';
import type { AppContext } from '../context.js';
import type { QuerySettings } from '../db/clickhouse.js';
import type { Db } from '../db/index.js';
import {
  analyticsDatabases,
  analyticsPendingErasures,
  attachments,
  configDatabases,
  crashDatabases,
  crashGroups,
  crashGroupUsers,
  crashReports,
  emailAnalyticsCopies,
  emailDatabases,
  erasures,
  feedbackDatabases,
  projects,
  submissions,
  supportDatabases,
  type EmailDatabaseRow,
  type SupportDatabaseRow,
} from '../db/schema.js';
import { ApiError, apiError, errors } from '../lib/errors.js';
import {
  analyticsDatabaseRoleOf,
  configDatabaseRoleOf,
  crashDatabaseRoleOf,
  databaseRoleOf,
  emailDatabaseRoleOf,
  projectRoleOf,
  rejectPublishableKey,
  supportDatabaseRoleOf,
  type Principal,
} from './access.js';
import { eventStoreTime, serverInstallationId } from './analytics-derive.js';
import { analyticsErasureCounts, resolveUserInstallations } from './analytics-erasure.js';
import { evictInstallations, removeFromLiveFeed, rowsReceivedTime } from './analytics-ingest.js';
import { invalidateReadSkip, querySettings, readSkip, runAnalyticsQuery, type ReadStore } from './analytics-query.js';
import { eraseFromConfigDatabase, type ConfigErasureAttribute } from './config-erasure.js';
import { forgetDraftStates } from './config-draft.js';
import { configChanged } from './config-publish.js';
import { contactTransaction } from './email/contacts-transaction.js';
import { contactsRemoved } from './email/contacts.js';
import { eraseFromEmail, eraseReceivedMail, prepareEmailErasure, previewEmailErasure, type EmailErasurePlan, type EmailErasureSubject } from './email/erasure.js';
import { readAddress } from './email/suppressions.js';
import { carrying, eraseCrashReports, eraseSubmissions, idsTaken } from './erasure-deletes.js';
import { countForErasure, emailsOfErasure, eraseFromSupport, forgetPerson, holdForErasure, participantsOfErasure, recordErasure, type SupportErasure } from './support/erasure.js';
import { forgetEmails } from './support/forgotten-mail.js';
import type { Owner } from './support/live.js';

/**
 * The project's erasure of an installation ID, a user ID or an email address (Foundations FD-033, UX Analytics
 * AN-183 to AN-185, Crash Reports CR-047, Feedback Collection FR-064A, Remote Config RC-100, Email EM-145 and EM-146,
 * Customer Support SU-142; DECISIONS 33.10, 34.6, 37.13, 38.15).
 *
 * A project Admin, or a database Admin for the databases they administer, previews what the
 * erasure would delete in each database, then erases in the databases they select, repeating the
 * exact ID (FD-022). Crash reports and submissions go in the request; in an analytics database
 * the request records a pending erasure, which every read skips at once and the analytics worker
 * completes (services/analytics-erasure.ts). It works without the event store: the analytics
 * databases it cannot reach are named, and an erasure selected there is recorded to apply once
 * the store answers. In a config database the ID is removed from the rules of the draft and of
 * every version (services/config-erasure.ts). An email database knows a person by their user ID or their address, and never by an
 * installation (services/email/erasure.ts). A support database knows them by any of the three (services/support/erasure.ts). An address is
 * looked for in these two alone. Each erasure is recorded with its actor, time, kind
 * and counts, never the ID.
 */

/**
 * The database types an erasure covers. A config database (RC-100) holds an ID only where a team
 * wrote it into a rule, never one from a fetch (RC-044).
 */
export const ERASURE_DATABASE_TYPES = ['crash', 'feedback', 'analytics', 'config', 'email', 'support'] as const;
export type ErasureDatabaseType = (typeof ERASURE_DATABASE_TYPES)[number];

/** AN-183: said with every preview. */
export const ERASURE_MATCHES_NOTE =
  'The erasure matches the identity fields only — the installation ID and the user ID the SDK attaches to crash reports, submissions and events — and not IDs placed in a submission’s clientContext, a crash report’s context or an event’s params.';

/** AN-184: said with every preview and every erasure. */
export const ERASURE_LIMITS_NOTE =
  'Erasure does not stop an application from sending the same IDs again — an application stops with setEnabled(false, {forget: true}) — and it does not reach backups, past exports or messages already sent to Slack.';

/** EM-145: said in place of the first for an address. */
export const ADDRESS_MATCHES_NOTE =
  'An address is looked for in email and support databases only: in the first, the contact who has it, or had it before another, and every message sent to it, contact or not; in the second, the conversations of whoever gave it, wrote from it, or was given it by your backend, and what came from it in those of others. Other databases know the person by a user ID.';

/** EM-146: what the erasure in an email database leaves, and what it cannot reach. */
export const EMAIL_LIMITS_NOTE =
  'In an email database, the lists the person left and their suppressions survive as keyed hashes, so that no import or key subscribes them again, and messages stay in the counts without naming anybody. Messages not sent yet are skipped. It does not reach what was written about others or for everybody and names this person: messages to other people and what was reported of them, the attributes, tags, consent notes and custom events of other contacts, templates, senders and webhooks; nor a user ID in a text or a label. It does not reach the logs and suppression lists of your mail provider, webhooks your own servers have received, past exports, or backups: after a restore, erase again.';

/** SU-142: the same of a support database. */
export const SUPPORT_LIMITS_NOTE =
  'In a support database, whole conversations go, with their files, which leave the storage within minutes, and the messages sent for them stay in the counts of the email database without naming anybody. An address that took part in the conversation of somebody else is taken out of it, with what came from it. A user token issued before stays valid for its time, 24 hours at most: whoever sends it is a new person with an empty list, and you can end the tokens of the project. A message whose answer was lost comes back, as a new conversation, when the application sends it again after its conversation was erased or deleted. It does not reach what your webhooks have already sent to your own programs, which are not told of it; nor what other people wrote about the person in their own conversations, the To line of their emails included, which only the original has, for 30 days at most; nor tags, saved replies and what else the notes of other blocks say. By a user ID or an installation, it does not reach what the person wrote from an address by email, neither the conversations that it began by email nor what it wrote in those of others: erase the address too. Emails of other people often quote earlier ones below their own text. Such a quote goes, with the HTML and the original of that email, when it holds the address, six words in a row that the person wrote in the same conversation, a shorter message of theirs on its own, or their full name. The name is known only from emails they sent in the last 30 days. These quotes can stay, so look for them where it matters: one that Inlet does not recognise as a quote, as some mail programs write it, or with the answer below it or between its lines, or in a forwarded email; one whose words somebody else also wrote, or pasted in their own text without a mark; and one in a conversation where the address neither wrote, took part, stood in copy nor was written to. A line in which somebody else names the person in their own words stays too. Words of other people can be lost with a quote, though rarely: what they wrote below or between the lines of a quote without marks, as Outlook writes it, when something stands above it. And an email that was nothing but a quote of the person is empty afterwards, and disappears from the application of whoever sent it. An address that refused mail stays in the suppressions of the email database until you erase it there. It does not reach your mail provider’s copies, nor the mailboxes that mail came from, through or to; nor messages already sent to Slack, past exports, or backups: after a restore, erase again.';

/** SU-142: what is left of a block, which depends on what was asked for. */
const BLOCK_NOTES: Record<ErasureKind, string> = {
  user: 'A block on the user ID still holds, as a keyed hash that names nobody, and so does one on a device that ends; one on a device that stays names that device. None keeps its note.',
  address: 'A block on a user ID that your backend gave with this address still holds and names it, without its note: erase that user ID too, and the block names nobody. One on a device that ends is a keyed hash, and one on a device that stays names that device, both without their note. The note of any other block goes when it holds this address.',
  installation: 'A block on a user ID stays as it is; one on a device that ends is a keyed hash, and one on a device that stays names that device, both without their note. The note of any other block goes when it holds this installation ID.',
};

export type ErasureKind = 'installation' | 'user' | 'address';
export type ErasureSubject = { kind: ErasureKind; id: string };

type ScopedDatabase =
  | { type: 'crash'; id: string; name: string }
  | { type: 'feedback'; id: string; name: string }
  | { type: 'analytics'; id: string; name: string; key: number; installationSecret: string }
  | { type: 'config'; id: string; name: string }
  | { type: 'email'; id: string; name: string; row: EmailDatabaseRow }
  | { type: 'support'; id: string; name: string; row: SupportDatabaseRow };

export type ErasurePreviewDatabase = {
  type: ErasureDatabaseType;
  id: string;
  name: string;
  /** `unreachable`: an analytics database the event store could not be asked about. */
  status: 'counted' | 'unreachable';
  counts: Record<string, number> | null;
  /** What else to know before selecting it. */
  note?: string;
};

export type ErasureResultDatabase = {
  type: ErasureDatabaseType;
  id: string;
  name: string;
  /** `deferred`: an analytics database the event store could not reach, erased once it answers. */
  status: 'erased' | 'deferred';
  deleted: Record<string, number> | null;
};

/** An installation ID in any case form, as the UUID columns store it; a user ID as sent; an address as one is written to (EM-011). */
export function normalizeSubject(subject: ErasureSubject): ErasureSubject {
  if (subject.kind === 'address') return { kind: 'address', id: readAddress(subject.id).address };
  if (subject.id.length > 128) throw apiError('validation_failed', 'id: An ID has at most 128 characters.', [{ path: 'id', code: 'too_big', message: 'At most 128 characters.' }]);
  if (subject.kind === 'user') return subject;
  const id = normalizeUuid(subject.id);
  if (id === null) throw apiError('validation_failed', 'id: An installation ID is a UUID.', [{ path: 'id', code: 'custom', message: 'An installation ID is a UUID.' }]);
  return { kind: 'installation', id };
}

/**
 * FD-033: the databases of the project the principal administers — every one for a project
 * Admin or a secret key (FR-083), the ones they are Admin of for a database Admin. A project the
 * principal has no role in at all is missing (404, as `requireProject` answers); one where they
 * administer nothing is forbidden, which is what a Creator or a Viewer meets.
 */
async function erasureScope(ctx: AppContext, principal: Principal, projectId: string, kind: ErasureKind): Promise<ScopedDatabase[]> {
  rejectPublishableKey(principal, 'erase a person’s data');
  const [project] = await ctx.db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project) throw errors.projectNotFound();
  const [crash, feedback, analytics, config, email, support, projectRole] = await Promise.all([
    ctx.db.select().from(crashDatabases).where(eq(crashDatabases.projectId, projectId)).orderBy(asc(crashDatabases.name)),
    ctx.db.select().from(feedbackDatabases).where(eq(feedbackDatabases.projectId, projectId)).orderBy(asc(feedbackDatabases.name)),
    ctx.db.select().from(analyticsDatabases).where(eq(analyticsDatabases.projectId, projectId)).orderBy(asc(analyticsDatabases.name)),
    ctx.db.select().from(configDatabases).where(eq(configDatabases.projectId, projectId)).orderBy(asc(configDatabases.name)),
    ctx.db.select().from(emailDatabases).where(eq(emailDatabases.projectId, projectId)).orderBy(asc(emailDatabases.name)),
    ctx.db.select().from(supportDatabases).where(eq(supportDatabases.projectId, projectId)).orderBy(asc(supportDatabases.name)),
    projectRoleOf(ctx.db, principal, projectId),
  ]);
  let anyRole = projectRole !== null;
  const scoped: ScopedDatabase[] = [];
  for (const database of crash) {
    const role = await crashDatabaseRoleOf(ctx.db, principal, database);
    anyRole ||= role !== null;
    if (role === 'admin') scoped.push({ type: 'crash', id: database.id, name: database.name });
  }
  for (const database of feedback) {
    const role = await databaseRoleOf(ctx.db, principal, database);
    anyRole ||= role !== null;
    if (role === 'admin') scoped.push({ type: 'feedback', id: database.id, name: database.name });
  }
  for (const database of analytics) {
    const role = await analyticsDatabaseRoleOf(ctx.db, principal, database);
    anyRole ||= role !== null;
    if (role === 'admin') scoped.push({ type: 'analytics', id: database.id, name: database.name, key: database.key, installationSecret: database.installationSecret });
  }
  for (const database of config) {
    const role = await configDatabaseRoleOf(ctx.db, principal, database);
    anyRole ||= role !== null;
    if (role === 'admin') scoped.push({ type: 'config', id: database.id, name: database.name });
  }
  for (const row of email) {
    const role = await emailDatabaseRoleOf(ctx.db, principal, row);
    anyRole ||= role !== null;
    if (role === 'admin') scoped.push({ type: 'email', id: row.id, name: row.name, row });
  }
  for (const row of support) {
    const role = await supportDatabaseRoleOf(ctx.db, principal, row);
    anyRole ||= role !== null;
    if (role === 'admin') scoped.push({ type: 'support', id: row.id, name: row.name, row });
  }
  if (!anyRole) throw errors.projectNotFound();
  if (scoped.length === 0 && projectRole !== 'admin') {
    throw errors.forbidden('Erasing a person’s data needs the Admin role on the project, or on one of its databases.');
  }
  // FD-033, EM-145, SU-142: where each kind may be. An address is in email and support databases only, and an installation in every type but email.
  return scoped.filter(({ type }) => (kind === 'address' ? type === 'email' || type === 'support' : kind === 'user' || type !== 'email'));
}

type Reach = {
  /** Per reached analytics database: the installations erased there and what would go. */
  reached: Map<string, { installationIds: string[]; counts: { events: number; installations: number } }>;
  unreachable: Set<string>;
};

/**
 * AN-183: in each analytics database, the installations the erasure takes (the installation
 * itself, or a user's server installation and those it was the only user of) and what it would
 * delete, counted before `at`. Any failure to reach the event store makes every analytics
 * database unreachable (FD-033), never the erasure fail. A preview holds a query slot (AN-205);
 * the erasure itself, a management route, runs under the per-query limits without one.
 */
async function reachAnalytics(ctx: AppContext, principal: Principal, databases: Extract<ScopedDatabase, { type: 'analytics' }>[], subject: ErasureSubject, at: string, slot: boolean): Promise<Reach> {
  const reach: Reach = { reached: new Map(), unreachable: new Set() };
  if (databases.length === 0) return reach;
  const store = ctx.eventStore;
  const unreachable = (): Reach => ({ reached: new Map(), unreachable: new Set(databases.map((database) => database.id)) });
  if (!store?.readySinceStart || !(await store.reachable())) return unreachable();
  const work = async (read: ReadStore, settings: QuerySettings) => {
    for (const database of databases) {
      const installationIds = subject.kind === 'installation' ? [subject.id] : await resolveUserInstallations(read, settings, database, subject.id);
      const skip = await readSkip(ctx, database.key);
      const counts = await analyticsErasureCounts(read, settings, database.key, skip, { installationIds, userId: subject.kind === 'user' ? subject.id : null }, at);
      reach.reached.set(database.id, { installationIds, counts });
    }
  };
  try {
    if (slot) await runAnalyticsQuery(ctx, principal, 'query', work);
    else await work(store, await querySettings(ctx, store, 'query'));
  } catch (error) {
    if (error instanceof ApiError && error.code === 'analytics_unavailable') return unreachable();
    throw error;
  }
  return reach;
}

/**
 * The IDs crash reports and submissions are matched on (AN-183): the user ID, or the installation
 * ID, and the installations being erased with a user ID in every analytics database reached, so a
 * report sent before sign-in (the installation ID alone) goes with its user.
 */
function identityOf(subject: ErasureSubject, reach: Reach): { installationIds: string[]; userIds: string[] } {
  const installationIds = new Set(subject.kind === 'installation' ? [subject.id] : []);
  for (const { installationIds: ids } of reach.reached.values()) for (const id of ids) installationIds.add(id);
  return { installationIds: [...installationIds], userIds: subject.kind === 'user' ? [subject.id] : [] };
}

const emailSubject = (subject: ErasureSubject): EmailErasureSubject => (subject.kind === 'address' ? { kind: 'address', address: readAddress(subject.id) } : { kind: 'user', id: subject.id });

const notesFor = (subject: ErasureSubject, databases: readonly { type: ErasureDatabaseType }[]) => {
  const [email, support] = (['email', 'support'] as const).map((of) => databases.some(({ type }) => type === of));
  return {
    notice: subject.kind === 'address' ? ADDRESS_MATCHES_NOTE : ERASURE_MATCHES_NOTE,
    limits: [...(subject.kind === 'address' ? [] : [ERASURE_LIMITS_NOTE]), ...(email || (subject.kind === 'address' && !support) ? [EMAIL_LIMITS_NOTE] : []), ...(support ? [SUPPORT_LIMITS_NOTE, BLOCK_NOTES[subject.kind]] : [])].join(' '),
  };
};

/** A user ID with the installations that are its alone, as crash reports and submissions are matched (AN-183). */
const supportSubject = (subject: ErasureSubject, ids: { installationIds: string[] }): SupportErasure => (subject.kind === 'user' ? { ...subject, installationIds: ids.installationIds } : subject);

/** RC-100: the rule attribute an erased ID is written under; the erased ID alone, not the installations a user ID resolves to. */
const configAttribute = (subject: ErasureSubject): ConfigErasureAttribute => (subject.kind === 'installation' ? 'installationId' : 'userId');

async function crashCounts(db: Db, databaseId: string, ids: { installationIds: string[]; userIds: string[] }): Promise<Record<string, number>> {
  const [reports] = await db.select({ n: sql<number>`count(*)::int` }).from(crashReports).where(and(eq(crashReports.crashDatabaseId, databaseId), carrying(crashReports.installationId, crashReports.userId, ids)));
  const [users] =
    ids.userIds.length === 0
      ? [{ n: 0 }]
      : await db
          .select({ n: sql<number>`count(*)::int` })
          .from(crashGroupUsers)
          .innerJoin(crashGroups, eq(crashGroups.id, crashGroupUsers.crashGroupId))
          .where(and(eq(crashGroups.crashDatabaseId, databaseId), isAnyOf(crashGroupUsers.userId, ids.userIds)));
  return { reports: reports?.n ?? 0, groupUsers: users?.n ?? 0 };
}

async function feedbackCounts(db: Db, databaseId: string, ids: { installationIds: string[]; userIds: string[] }): Promise<Record<string, number>> {
  const match = and(eq(submissions.feedbackDatabaseId, databaseId), carrying(submissions.installationId, submissions.userId, ids));
  const [found] = await db.select({ n: sql<number>`count(*)::int` }).from(submissions).where(match);
  const [files] = await db.select({ n: sql<number>`count(*)::int` }).from(attachments).innerJoin(submissions, eq(submissions.id, attachments.submissionId)).where(match);
  return { submissions: found?.n ?? 0, attachments: files?.n ?? 0 };
}

/** FD-033, AN-183: what the erasure would delete in every database of the project the principal administers. */
export async function previewErasure(ctx: AppContext, principal: Principal, projectId: string, requested: ErasureSubject) {
  const subject = normalizeSubject(requested);
  const scoped = await erasureScope(ctx, principal, projectId, subject.kind);
  const analytics = scoped.filter((database): database is Extract<ScopedDatabase, { type: 'analytics' }> => database.type === 'analytics');
  const reach = await reachAnalytics(ctx, principal, analytics, subject, eventStoreTime(rowsReceivedTime(Date.now())), true);
  const ids = identityOf(subject, reach);
  const databases: ErasurePreviewDatabase[] = [];
  const userIds = new Set<string>();
  // What a conversation that stays would no longer show (SU-142). The email databases, which come before those of support, add their contacts.
  const idsOf = (type: ErasureDatabaseType) => scoped.flatMap((database) => (database.type === type ? [database.id] : []));
  const taken = idsOf('support').length === 0 ? null : await idsTaken(ctx.db, { crash: idsOf('crash'), feedback: idsOf('feedback') }, ids);
  taken?.installationIds.push(...ids.installationIds);
  for (const database of scoped) {
    const base = { type: database.type, id: database.id, name: database.name };
    if (database.type === 'crash') databases.push({ ...base, status: 'counted', counts: await crashCounts(ctx.db, database.id, ids) });
    else if (database.type === 'feedback') databases.push({ ...base, status: 'counted', counts: await feedbackCounts(ctx.db, database.id, ids) });
    else if (database.type === 'config') databases.push({ ...base, status: 'counted', counts: await eraseFromConfigDatabase(ctx.db, database.id, configAttribute(subject), subject.id, null) });
    else if (database.type === 'email') {
      const { counts, userIds: carried, addresses, note } = await previewEmailErasure(ctx, database.row, emailSubject(subject));
      for (const id of carried) userIds.add(id);
      taken?.userIds.push(...carried);
      taken?.addresses.push(...addresses);
      databases.push({ ...base, status: 'counted', counts, ...(note === null ? {} : { note }) });
    } else if (database.type === 'support') {
      const { counts, note, userIds: proven } = await countForErasure(ctx.db, database.id, supportSubject(subject, ids), taken!, subject.kind !== 'user' || reach.unreachable.size === 0);
      for (const id of proven) userIds.add(id);
      databases.push({ ...base, status: 'counted', counts, ...(note === null ? {} : { note }) });
    } else {
      const reached = reach.reached.get(database.id);
      databases.push(reached ? { ...base, status: 'counted', counts: reached.counts } : { ...base, status: 'unreachable', counts: null });
    }
  }
  // EM-145, SU-142: the other databases of the project know the person of an address by their user ID. Only one that is surely theirs is offered.
  return { kind: subject.kind, id: subject.id, databases, userIds: subject.kind === 'address' ? [...userIds] : [], ...notesFor(subject, databases) };
}

export type ErasureRequest = ErasureSubject & { confirm: string; databases: string[] };

/**
 * FD-033, AN-184: erases in the selected databases, the exact ID repeated as `confirm` (FD-022).
 * Crash reports and submissions, the pending erasure of each analytics database and the rewritten
 * rules of each config database are written in one transaction with the erasure's record, so what
 * it reports deleted is unreadable when it answers. The analytics databases the event store
 * could not reach are recorded as deferred: their pending erasure applies once it answers,
 * without counts (DECISIONS 33.10).
 */
export async function eraseIdentity(ctx: AppContext, principal: Principal, projectId: string, request: ErasureRequest) {
  if (request.confirm !== request.id) {
    throw apiError('confirmation_mismatch', `The confirmation does not match the ${request.kind === 'address' ? 'address' : 'ID'} to erase. Type it again exactly.`);
  }
  const subject = normalizeSubject(request);
  const scoped = await erasureScope(ctx, principal, projectId, subject.kind);
  const byId = new Map(scoped.map((database) => [database.id, database]));
  const selected = [...new Set(request.databases)];
  if (selected.some((id) => !byId.has(id))) {
    throw errors.forbidden('An erasure deletes only in databases of this project that you administer; one of the selected databases is not one of them.');
  }
  const analytics = scoped.filter((database): database is Extract<ScopedDatabase, { type: 'analytics' }> => database.type === 'analytics');
  // AN-184: the erasure's time, from the clock ingest stamps received times with, so every row
  // received before the erasure has an earlier time and every later one a later time.
  const atMs = rowsReceivedTime(Date.now());
  const reach = await reachAnalytics(ctx, principal, analytics, subject, eventStoreTime(atMs), false);
  const ids = identityOf(subject, reach);
  const userIds = subject.kind === 'user' ? [subject.id] : [];

  // In one order, whatever was selected first: two erasures of one person then never wait for each other.
  const plans: EmailErasurePlan[] = [];
  for (const database of scoped) if (database.type === 'email' && selected.includes(database.id)) plans.push(await prepareEmailErasure(ctx, database.row, emailSubject(subject)));
  plans.sort((a, b) => (a.database.id < b.database.id ? -1 : 1));
  const support = scoped.flatMap((database) => (database.type === 'support' && selected.includes(database.id) ? [database.row] : [])).sort((a, b) => (a.id < b.id ? -1 : 1));

  let results: ErasureResultDatabase[] = [];
  let touched: { key: number; installationIds: string[] }[] = [];
  let rewrittenConfig: string[] = [];
  const people: Owner[] = [];
  const readers: Owner[] = [];
  const selectedOf = (type: ErasureDatabaseType) => selected.filter((id) => byId.get(id)!.type === type);
  // It runs again after a lost race with whoever writes about the same contact, so it begins with nothing.
  const work = contactTransaction(ctx, async (tx) => {
    [results, touched, rewrittenConfig] = [[], [], []];
    // The record first, so each pending erasure can name it: the worker adds to its counts what it
    // erases later in the crash, feedback and support databases selected (FD-033, DECISIONS 33.10).
    const [record] = await tx
      .insert(erasures)
      .values({
        projectId,
        actorUserId: principal.kind === 'user' ? principal.userId : null,
        actorCredentialId: principal.kind === 'credential' ? principal.credential.id : null,
        kind: subject.kind,
      })
      .returning({ id: erasures.id });
    // Then every lock of support and the ledger of what arrived, before anything else is: people write to the team, mail arrives and replies leave meanwhile, and each of them holds a
    // conversation and asks for what is of the email databases.
    const received = new Map<string, number>();
    const held = await holdForErasure(tx, support.map((database) => ({ database, subject: supportSubject(subject, ids) })), async (mail) => {
      const { found, messages } = await eraseReceivedMail(tx, plans, mail);
      for (const [id, n] of messages) received.set(id, (received.get(id) ?? 0) + n);
      return found;
    });
    const emails = { ids: await emailsOfErasure(tx, held), reason: 'conversation_deleted', participantIds: await participantsOfErasure(tx, held) };
    for (const database of scoped) {
      if (!selected.includes(database.id)) continue;
      const base = { type: database.type, id: database.id, name: database.name };
      if (database.type === 'crash') results.push({ ...base, status: 'erased', deleted: await eraseCrashReports(tx, database.id, ids) });
      else if (database.type === 'feedback') results.push({ ...base, status: 'erased', deleted: await eraseSubmissions(tx, database.id, ids) });
      else if (database.type === 'config') {
        const rewritten = await eraseFromConfigDatabase(tx, database.id, configAttribute(subject), subject.id, principal);
        if (rewritten.draftRules + rewritten.versionRules > 0) rewrittenConfig.push(database.id);
        results.push({ ...base, status: 'erased', deleted: rewritten });
      } else if (database.type === 'email' || database.type === 'support') {
        // Below, in the order of their IDs.
      } else {
        const reached = reach.reached.get(database.id);
        // Without the event store a user's other installations cannot be resolved; its server
        // installation can, and the worker resolves the rest once the store answers.
        const installationIds =
          subject.kind === 'installation' ? [] : reached ? reached.installationIds : [serverInstallationId(database.installationSecret, subject.id)];
        await tx.insert(analyticsPendingErasures).values({
          databaseKey: database.key,
          kind: subject.kind,
          erasedId: subject.id,
          installationIds,
          createdAt: new Date(atMs),
          resolved: subject.kind === 'installation' || reached !== undefined,
          erasureId: record!.id,
          crashDatabaseIds: selectedOf('crash'),
          feedbackDatabaseIds: selectedOf('feedback'),
          supportDatabaseIds: selectedOf('support'),
        });
        touched.push({ key: database.key, installationIds: subject.kind === 'installation' ? [subject.id] : installationIds });
        results.push(reached ? { ...base, status: 'erased', deleted: reached.counts } : { ...base, status: 'deferred', deleted: null });
      }
    }
    for (const plan of plans) results.push({ type: 'email', id: plan.database.id, name: plan.database.name, status: 'erased', deleted: await eraseFromEmail(ctx, tx, principal, plan, received.get(plan.database.id) ?? 0, emails) });
    // Of the email databases that are not erased from, whether or not whoever asks administers them (SU-142).
    const { rows: elsewhere } = await tx.execute<{ id: string }>(sql`select id from email_messages where id = any(${sql.param(emails.ids)}::text[]) and email_database_id <> all(${sql.param(plans.map(({ database }) => database.id))}::text[])`);
    await forgetEmails(tx, elsewhere.map(({ id }) => id), 'conversation_deleted');
    // EM-106: none of the contacts is there any more, so no copy of their email events begins. Those of a batch that is on its way are marked, and what it brings
    // is erased as it comes (`copyToAnalytics`). The erasure begins after what one that is over brought.
    const keys = touched.map(({ key }) => key);
    if (keys.length > 0 && subject.kind === 'user') await tx.update(emailAnalyticsCopies).set({ erased: true }).where(and(inArray(emailAnalyticsCopies.analyticsDatabaseKey, keys), eq(emailAnalyticsCopies.userId, subject.id)));
    if (plans.length > 0) await tx.update(analyticsPendingErasures).set({ createdAt: new Date(rowsReceivedTime(Date.now())) }).where(eq(analyticsPendingErasures.erasureId, record!.id));
    for (const one of held) {
      const { id, name } = one.database;
      const { counts, ...told } = await eraseFromSupport(tx, one, emails.ids);
      for (const owner of told.owners) people.push(owner);
      for (const reader of told.readers) readers.push(reader);
      await recordErasure(tx, id, principal, counts);
      results.push({ type: 'support', id, name, status: 'erased', deleted: counts });
    }
    // AN-185: counts per database, never the ID; a deferred database has none to give.
    await tx
      .update(erasures)
      .set({ counts: Object.fromEntries(results.map((result) => [result.id, result.deleted ?? { deferred: 1 }])) })
      .where(eq(erasures.id, record!.id));
    return record!.id;
  });
  // Also when it fails: a commit whose answer is lost stands all the same.
  const erasureId = await work.finally(() => forgetPerson(people, readers));

  // From here every read skips the erased rows, the live feed no longer lists them, and ingest
  // forgets their install times (AN-037, AN-184, 9.4).
  for (const { key, installationIds } of touched) {
    invalidateReadSkip(key);
    removeFromLiveFeed(key, { installationIds, userIds });
    evictInstallations(key, installationIds);
  }
  // RC-100, RC-033: the next fetch recompiles the rewritten active version, and the draft's
  // problems and difference are computed again.
  for (const databaseId of rewrittenConfig) {
    configChanged(ctx, databaseId);
    forgetDraftStates(databaseId);
  }
  for (const { type, id, deleted } of results) if (type === 'email' && deleted) contactsRemoved(id, deleted.contacts!);
  return { erasureId, kind: subject.kind, databases: results, limits: notesFor(subject, results).limits };
}
