import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailConnections, emailContentVersions, emailDatabases, emailDomains, emailMessages, emailSenders, emailStreamAssignments, emailTemplates, emailTemplateVersions, type EmailConnectionRow, type EmailDatabaseRow, type EmailMessageRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { secretHint, SecretUnreadableError } from '../../lib/secrets.js';
import type { Principal } from '../access.js';
import { sealSecret } from '../secrets.js';
import { recordEmailActivity } from './activity.js';
import { FAILURES_TO_PAUSE } from './connection-state.js';
import { lockEmailDatabase } from './databases.js';
import { nudgeDelivery } from './delivery.js';
import { connectionProblem, connectionRecovered, eventsMissing } from './notices.js';
import { accountOf, bulkObstacles, callSignal, capabilitiesOf, clientOf, closeClient, CREDENTIAL_UNREADABLE, errorName, isSimulated } from './provider-clients.js';
import { readSettings, type FormValues, type ReadSettings } from './provider-settings.js';
import { ProviderRefusal, type CheckResult, type Reason } from './providers/contract.js';
import { adapters } from './providers/registry.js';
import { emailPublicUrl } from './public-url.js';
import { cancelation, changeMessages } from './states.js';

/**
 * Connections as people manage them (EM-200 to EM-208): added, checked, assigned to a stream, paused,
 * replaced and deleted. Their secrets go in through `sealSecret` and out to their adapter alone (FD-035).
 */

export const CONNECTIONS_MAX = 5;
const CHECK_EVERY_MS = 15 * 60_000;
/** EM-286: a check asked for sooner than this answers what the last one found. */
const CHECK_AGAIN_MS = 60_000;

type Stream = EmailMessageRow['stream'];

const notFound = () => apiError('not_found', 'That connection does not exist.');

export async function findConnection(db: Db, databaseId: string, connectionId: string, lock = false): Promise<EmailConnectionRow> {
  const query = db.select().from(emailConnections).where(and(eq(emailConnections.id, connectionId), eq(emailConnections.emailDatabaseId, databaseId)));
  const [row] = lock ? await query.for('no key update') : await query;
  if (!row) throw notFound();
  return row;
}

/** What an answer holds of a connection: everything but its secrets, of which it says the last characters. */
function connectionView(ctx: AppContext, connection: EmailConnectionRow, streams: readonly Stream[]) {
  const record = capabilitiesOf(connection);
  const { state, stateReasons, pausedBy, pausedUntil } = connection;
  return {
    id: connection.id,
    name: connection.name,
    provider: connection.provider,
    test: isSimulated(connection),
    state,
    reasons: stateReasons,
    pausedBy,
    pausedUntil,
    streams: [...streams],
    settings: connection.settings,
    credentialHint: connection.credentialHint,
    signingSecretHint: connection.signingSecretHint,
    capabilities: record,
    /** Why it cannot carry marketing and service messages; empty when it can (EM-203, EM-215). */
    transactionalOnly: bulkObstacles(record),
    usageToday: record.daily.window === 'rolling' || connection.usageDay === new Date().toISOString().slice(0, 10) ? connection.usageCount : 0,
    eventAddress: record.events.arrive === 'webhook' ? emailPublicUrl(ctx, { linkDomain: null, linkDomainVerifiedAt: null }, `/v1/email-provider-events/${connection.id}`) : null,
    lastCheckAt: connection.lastCheckAt,
    lastEventAt: connection.lastEventAt,
    eventsRefused: connection.eventsRefused,
    eventsUnmatched: connection.eventsUnmatched,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
  };
}

export const listAssignments = (db: Db, databaseId: string) => db.select().from(emailStreamAssignments).where(eq(emailStreamAssignments.emailDatabaseId, databaseId)).orderBy(asc(emailStreamAssignments.stream));

export async function listConnections(ctx: AppContext, database: EmailDatabaseRow) {
  const connections = await ctx.db.select().from(emailConnections).where(eq(emailConnections.emailDatabaseId, database.id)).orderBy(asc(emailConnections.createdAt), asc(emailConnections.id));
  const assignments = await listAssignments(ctx.db, database.id);
  return connections.map((connection) => connectionView(ctx, connection, assignments.filter(({ connectionId }) => connectionId === connection.id).map(({ stream }) => stream)));
}

export const readConnection = async (ctx: AppContext, database: EmailDatabaseRow, connectionId: string) => {
  const found = (await listConnections(ctx, database)).find(({ id }) => id === connectionId);
  if (!found) throw notFound();
  return found;
};

// --- Adding and changing ---------------------------------------------------------

/** What is stored of the settings: the secrets sealed for this row, and a hint of each. */
function stored(ctx: AppContext, id: string, { settings, credential, signingSecret }: ReadSettings) {
  const parts = Object.values(credential);
  return {
    settings,
    credentialEncrypted: parts.length > 0 ? sealSecret(ctx, 'connectionCredential', id, JSON.stringify(credential)) : null,
    credentialHint: parts.length > 0 ? secretHint(parts[0]!) : null,
    signingSecretEncrypted: signingSecret === null ? null : sealSecret(ctx, 'connectionSigningSecret', id, signingSecret),
    signingSecretHint: signingSecret === null ? null : secretHint(signingSecret),
  };
}

/** EM-200. Added and then checked: one that does not work is kept, and says why. */
export async function addConnection(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, input: { name: string; provider: string; settings: FormValues }) {
  const adapter = adapters.get(input.provider);
  if (!adapter || adapter.simulated) throw apiError('validation_failed', `There is no provider named ${input.provider}.`, [{ path: 'provider', code: 'invalid', message: 'Choose one that GET /providers lists.' }]);
  const id = newId('emailConnection');
  const values = stored(ctx, id, readSettings(ctx, input.provider, input.settings));
  await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const others = await tx.select({ provider: emailConnections.provider }).from(emailConnections).where(eq(emailConnections.emailDatabaseId, database.id));
    if (others.filter((one) => !isSimulated(one)).length >= CONNECTIONS_MAX) throw apiError('email_limit_reached', `An email database has at most ${CONNECTIONS_MAX} connections beside the test connection. Delete one first.`);
    await tx.insert(emailConnections).values({ id, emailDatabaseId: database.id, name: input.name, provider: input.provider, ...values });
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'connection_added', principal, subjectId: id, details: { name: input.name, provider: input.provider } });
  });
  await checkConnection(ctx, id, { now: true });
  return readConnection(ctx, database, id);
}

/** EM-206: a new name, settings or credential. Its history stays, and it is checked again. */
export async function changeConnection(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, connectionId: string, patch: { name?: string | undefined; settings?: FormValues | undefined }) {
  const checked = await ctx.db.transaction(async (tx) => {
    const connection = await findConnection(tx, database.id, connectionId, true);
    const changed: string[] = [];
    const set: Partial<typeof emailConnections.$inferInsert> = {};
    if (patch.name !== undefined && patch.name !== connection.name) {
      set.name = patch.name;
      changed.push('name');
    }
    if (patch.settings && Object.keys(patch.settings).length > 0) {
      // A credential the operator's key no longer opens is replaced like any other: what is left out of it is then missing.
      let before: ReadSettings;
      try {
        before = accountOf(ctx, connection);
      } catch (error) {
        if (!(error instanceof SecretUnreadableError)) throw error;
        before = { settings: connection.settings, credential: {}, signingSecret: null };
      }
      Object.assign(set, stored(ctx, connectionId, readSettings(ctx, connection.provider, patch.settings, before)));
      changed.push(...Object.keys(patch.settings));
    }
    if (changed.length === 0) return false;
    await tx.update(emailConnections).set({ ...set, updatedAt: new Date() }).where(eq(emailConnections.id, connectionId));
    // Names of settings, never their values.
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'connection_changed', principal, subjectId: connectionId, details: { changed } });
    return patch.settings !== undefined;
  });
  if (checked) await checkConnection(ctx, connectionId, { now: true });
  return readConnection(ctx, database, connectionId);
}

const AWAITING_DAYS = 7;

/** EM-206, EM-006. Answers what stays at the provider. */
export async function deleteConnection(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, connectionId: string, loseEvents: boolean) {
  const remains = await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const connection = await findConnection(tx, database.id, connectionId, true);
    if (isSimulated(connection)) throw apiError('validation_failed', 'The test connection stays: it is where a sending can be tried without writing to anybody.');
    const used = (await listAssignments(tx, database.id)).filter((assignment) => assignment.connectionId === connectionId).map(({ stream }) => stream);
    if (used.length > 0) throw apiError('sending_state_conflict', `The ${used.join(' and ')} ${used.length === 1 ? 'stream leaves' : 'streams leave'} through ${connection.name}. Assign ${used.length === 1 ? 'it' : 'them'} another connection first.`);
    const awaiting = await tx.execute<{ n: string }>(sql`
      select count(*) as n from email_messages
      where email_database_id = ${database.id} and connection_id = ${connectionId}
        and ((state in ('accepted', 'unknown') and created_at > now() - make_interval(days => ${AWAITING_DAYS + 30}) and last_attempt_at > now() - make_interval(days => ${AWAITING_DAYS})) or state = 'sending')`);
    const waiting = Number(awaiting.rows[0]!.n);
    if (waiting > 0 && !loseEvents) {
      throw apiError('sending_state_conflict', `${waiting.toLocaleString('en-US')} messages sent through ${connection.name} in the last ${AWAITING_DAYS} days still wait for their outcome. Deleting it loses their bounces and complaints. Wait, or pass acceptLosingEvents=true.`, [{ path: 'acceptLosingEvents', code: 'required', message: `${waiting} messages` }]);
    }
    const domains = await tx.select({ name: emailDomains.name }).from(emailDomains).where(eq(emailDomains.connectionId, connectionId)).orderBy(asc(emailDomains.name));
    // A test or a diagnostic is bound to it, and would wait for ever.
    const bound = await tx.select({ id: emailMessages.id }).from(emailMessages).where(and(eq(emailMessages.state, 'queued'), eq(emailMessages.connectionId, connectionId)));
    await changeMessages(tx, bound.map(({ id }) => id), (message) => cancelation(message, 'connection_deleted'));
    await tx.delete(emailConnections).where(eq(emailConnections.id, connectionId));
    await connectionRecovered(tx, connection);
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'connection_deleted', principal, subjectId: connectionId, details: { name: connection.name, provider: connection.provider } });
    return [...domains.map(({ name }) => ({ kind: 'domain', name })), ...connection.providerResources];
  });
  closeClient(ctx, connectionId);
  return remains;
}

// --- Pausing -----------------------------------------------------------------------

/** EM-229, for a connection: no new attempt begins from now on. */
export async function pauseConnection(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, connectionId: string) {
  await ctx.db.transaction(async (tx) => {
    const connection = await findConnection(tx, database.id, connectionId, true);
    if (connection.pausedBy === 'person') return;
    const reasons: Reason[] = [{ code: 'paused_by_person', message: 'Somebody paused it. Messages wait until an Admin resumes it.' }];
    await tx.update(emailConnections).set({ state: 'paused', pausedBy: 'person', pausedUntil: null, stateReasons: reasons, updatedAt: new Date() }).where(eq(emailConnections.id, connectionId));
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'connection_paused', principal, subjectId: connectionId, details: { by: 'person' } });
  });
  return readConnection(ctx, database, connectionId);
}

/** Ends any pause, a person's or the provider's, and checks the connection: if it does not work, that is said again. */
export async function resumeConnection(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, connectionId: string) {
  const resumed = await ctx.db.transaction(async (tx) => {
    const connection = await findConnection(tx, database.id, connectionId, true);
    if (connection.state !== 'paused') return false;
    await tx.update(emailConnections).set({ state: 'ready', pausedBy: null, pausedUntil: null, stateReasons: [], consecutiveFailures: 0, updatedAt: new Date() }).where(eq(emailConnections.id, connectionId));
    await connectionRecovered(tx, connection);
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'connection_resumed', principal, subjectId: connectionId, details: { by: 'person' } });
    return true;
  });
  if (resumed) {
    await checkConnection(ctx, connectionId, { now: true });
    nudgeDelivery(ctx);
  }
  return readConnection(ctx, database, connectionId);
}

// --- Checking ------------------------------------------------------------------------

/**
 * EM-203: asks the provider whether the connection works, and writes what it is. A person's pause stays; one
 * of the provider ends when the account works again and no time was given for it. No answer changes nothing,
 * except for a connection that never had one.
 */
export async function checkConnection(ctx: AppContext, connectionId: string, options: { now?: boolean } = {}): Promise<void> {
  const [connection] = await ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId));
  if (!connection || (!options.now && connection.lastCheckAt && Date.now() - connection.lastCheckAt.getTime() < CHECK_AGAIN_MS)) return;
  let result: CheckResult;
  try {
    result = await clientOf(ctx, connection).checkConnection(callSignal());
  } catch (error) {
    if (error instanceof SecretUnreadableError) {
      result = { state: 'failing', reasons: [CREDENTIAL_UNREADABLE] };
    } else {
      ctx.log.warn({ error: errorName(error), connectionId }, 'a mail connection could not be checked');
      result = error instanceof ProviderRefusal ? { state: 'failing', reasons: [{ code: 'refused', message: error.message }] } : { state: 'unanswered', reasons: [{ code: 'unanswered', message: 'The provider did not answer. It is asked again in a quarter of an hour.' }] };
    }
  }
  await ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(emailConnections).where(eq(emailConnections.id, connectionId)).for('no key update');
    if (!row) return;
    const now = new Date();
    const set: Partial<typeof emailConnections.$inferInsert> = { lastCheckAt: now, nextCheckAt: new Date(now.getTime() + CHECK_EVERY_MS) };
    const works = result.state === 'ready' || result.state === 'limited';
    if (result.state === 'ready' || result.state === 'limited') {
      const { capabilities, usage } = result;
      set.capabilities = capabilities;
      const day = now.toISOString().slice(0, 10);
      // The provider's figure may be a little behind, and only it knows a rolling window.
      if (usage) Object.assign(set, { usageDay: day, usageCount: capabilities.daily.window === 'rolling' || row.usageDay !== day ? usage.messages : Math.max(usage.messages, row.usageCount) });
      // EM-231: whoever can hear nothing back is not ready.
      if (result.state === 'ready' && capabilities.events.arrive === 'webhook' && capabilities.events.proof === null) result = { ...result, state: 'limited', reasons: [...result.reasons, bulkObstacles(capabilities)[0]!] };
    }
    // A pause of a person, one with an end, and one for failed calls are not a check's to end: the last asks for a message that was taken.
    const holds = row.state === 'paused' && (row.pausedBy === 'person' || (row.pausedUntil !== null && row.pausedUntil > now) || row.consecutiveFailures >= FAILURES_TO_PAUSE);
    if (works && !holds) Object.assign(set, { state: result.state, stateReasons: result.reasons, pausedBy: null, pausedUntil: null });
    else if (result.state === 'failing' && row.pausedBy !== 'person') Object.assign(set, { state: 'failing', stateReasons: result.reasons, pausedBy: null, pausedUntil: null });
    else if (result.state === 'paused' && row.pausedBy !== 'person') Object.assign(set, { state: 'paused', stateReasons: result.reasons, pausedBy: 'provider', pausedUntil: result.until });
    else if (result.state === 'unanswered' && row.lastCheckAt === null) Object.assign(set, { state: 'failing', stateReasons: result.reasons });
    await tx.update(emailConnections).set(set).where(eq(emailConnections.id, connectionId));

    if (works && !holds) await connectionRecovered(tx, row);
    // One nobody has used yet, being set up by the person who reads the answer, is no incident.
    else if ((result.state === 'failing' || result.state === 'paused') && row.pausedBy !== 'person' && row.lastCheckAt !== null) await connectionProblem(tx, row, result.reasons[0] ?? { code: result.state, message: 'The provider refused.' }, result.state === 'paused' ? result.until : null);
    if (works) await lookForEvents(tx, { ...row, ...set } as EmailConnectionRow);
  });
  nudgeDelivery(ctx);
}

/** EM-121: messages left an hour ago or more, and nothing has come back since the first of them. */
const SILENT_MESSAGES = 5;
async function lookForEvents(tx: Db, connection: EmailConnectionRow): Promise<void> {
  if (capabilitiesOf(connection).events.arrive === 'none' || isSimulated(connection)) return;
  const found = await tx.execute<{ n: string; since: string | null }>(sql`
    select count(*) as n, min(accepted_at)::text as since from email_messages
    where email_database_id = ${connection.emailDatabaseId} and state = 'accepted' and connection_id = ${connection.id}
      and created_at > now() - interval '2 days' and accepted_at < now() - interval '1 hour'`);
  const { n, since } = found.rows[0]!;
  if (Number(n) >= SILENT_MESSAGES && since && (connection.lastEventAt === null || connection.lastEventAt < new Date(since))) await eventsMissing(tx, connection, { messages: Number(n), since: new Date(since) });
}

/** The worker's pass: every connection whose quarter of an hour is over, a few at once. */
export async function checkDueConnections(ctx: AppContext, stopping: () => boolean = () => false): Promise<number> {
  const due = await ctx.db.select({ id: emailConnections.id }).from(emailConnections).innerJoin(emailDatabases, eq(emailDatabases.id, emailConnections.emailDatabaseId)).where(sql`${emailConnections.nextCheckAt} <= now()`).orderBy(asc(emailConnections.nextCheckAt)).limit(200);
  for (let at = 0; at < due.length && !stopping(); at += 5) await Promise.all(due.slice(at, at + 5).map(({ id }) => checkConnection(ctx, id, { now: true }).catch((error: unknown) => ctx.log.error({ err: error, connectionId: id }, 'a mail connection could not be checked'))));
  return due.length;
}

/** EM-283, EM-293: creates at the provider what brings events back, and stores what it answers. */
export async function setUpEvents(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, connectionId: string, create: boolean) {
  const connection = await findConnection(ctx.db, database.id, connectionId);
  const operations = clientOf(ctx, connection).setUpEvents;
  if (!operations) throw apiError('validation_failed', 'This provider has nothing to set up for events.');
  const preview = operations.preview();
  if (!create) return { ...preview, created: false };
  const made = await operations.run(callSignal()).catch(refusedByProvider);
  await ctx.db.transaction(async (tx) => {
    const row = await findConnection(tx, database.id, connectionId, true);
    const resources = [...row.providerResources, ...made.resources].filter((one, index, all) => all.findIndex((other) => other.kind === one.kind && other.name === one.name) === index);
    const account = accountOf(ctx, row);
    await tx.update(emailConnections).set({ ...stored(ctx, connectionId, { ...account, settings: { ...account.settings, ...made.settings }, signingSecret: made.signingSecret ?? account.signingSecret }), providerResources: resources, updatedAt: new Date() }).where(eq(emailConnections.id, connectionId));
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'connection_changed', principal, subjectId: connectionId, details: { changed: ['events'], created: made.resources.map(({ kind }) => kind) } });
  });
  await checkConnection(ctx, connectionId, { now: true });
  return { ...preview, resources: made.resources, created: true };
}

/** A configuration call the provider refused, in its words (7.3). For the domain and suppression routes too. */
export function refusedByProvider(error: unknown): never {
  if (error instanceof ProviderRefusal) throw apiError('provider_refused', `The provider refused: ${error.message}`);
  const name = (error as { name?: string }).name;
  if (name === 'TimeoutError' || name === 'AbortError') throw apiError('provider_refused', 'The provider did not answer in ten seconds. Try again.');
  throw error;
}

// --- Streams ----------------------------------------------------------------------------

export const streamView = (row: typeof emailStreamAssignments.$inferSelect) => ({ stream: row.stream, connectionId: row.connectionId, defaultSenderId: row.defaultSenderId, updatedAt: row.updatedAt });

/**
 * EM-201: the connection and the default sender of one stream. Refused while a sender the stream uses has
 * no verified domain there: its default one, those of its published templates, and those of messages still
 * waiting. It changes what has not been attempted, and nothing else.
 */
export async function assignStream(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, stream: Stream, input: { connectionId?: string | undefined; defaultSenderId?: string | undefined }) {
  const row = await ctx.db.transaction(async (tx) => {
    // One at a time, and not while a sender or a connection is being deleted.
    await lockEmailDatabase(tx, database.id, 'no key update');
    const [current] = await tx.select().from(emailStreamAssignments).where(and(eq(emailStreamAssignments.emailDatabaseId, database.id), eq(emailStreamAssignments.stream, stream)));
    const connection = await findConnection(tx, database.id, input.connectionId ?? current!.connectionId);
    const [sender] = await tx.select().from(emailSenders).where(and(eq(emailSenders.id, input.defaultSenderId ?? current!.defaultSenderId), eq(emailSenders.emailDatabaseId, database.id)));
    if (!sender) throw apiError('not_found', 'That sender does not exist.');
    const moves = connection.id !== current!.connectionId;
    if (!isSimulated(connection)) {
      const obstacles = stream === 'transactional' ? [] : bulkObstacles(capabilitiesOf(connection));
      if (obstacles.length > 0) throw apiError('connection_not_ready', `${connection.name} cannot carry ${stream} messages. ${obstacles[0]!.message}`, obstacles.map(({ code, message }) => ({ path: 'connectionId', code, message })));
      if (sender.sample) throw apiError('domain_not_verified', 'The sample sender serves the test connection only. Choose a sender of your own as the default of this stream.', [{ path: 'defaultSenderId', code: 'sample_sender', message: 'Pass defaultSenderId.' }]);
      const uses = [{ who: `the default sender ${sender.label}`, domain: sender.fromDomain }, ...(moves ? await othersUsing(tx, database.id, stream) : [])];
      const verified = new Set((await tx.select({ name: emailDomains.name }).from(emailDomains).where(and(eq(emailDomains.connectionId, connection.id), eq(emailDomains.state, 'verified'), inArray(emailDomains.name, uses.map(({ domain }) => domain))))).map(({ name }) => name));
      const missing = uses.filter(({ domain }) => !verified.has(domain));
      if (missing.length > 0) {
        throw apiError('domain_not_verified', `The domain ${missing[0]!.domain} of ${missing[0]!.who} is not verified on ${connection.name}. Verify it there, or stop using it, then assign the stream.`, missing.map(({ who, domain }) => ({ path: 'connectionId', code: 'domain_not_verified', message: `${domain}: ${who}` })));
      }
    }
    if (!moves && sender.id === current!.defaultSenderId) return current!;
    const [assigned] = await tx.update(emailStreamAssignments).set({ connectionId: connection.id, defaultSenderId: sender.id, updatedAt: new Date() }).where(and(eq(emailStreamAssignments.emailDatabaseId, database.id), eq(emailStreamAssignments.stream, stream))).returning();
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'stream_assigned', principal, subjectId: connection.id, details: { stream, before: { connectionId: current!.connectionId, defaultSenderId: current!.defaultSenderId }, after: { connectionId: connection.id, defaultSenderId: sender.id } } });
    return assigned!;
  });
  nudgeDelivery(ctx);
  return streamView(row);
}

/** The senders a stream uses beside its default one. Release 11 adds scheduled sendings, Release 12 active flows. */
async function othersUsing(tx: Db, databaseId: string, stream: Stream): Promise<{ who: string; domain: string }[]> {
  const purposes = stream === 'transactional' ? (['transactional'] as const) : [];
  const templates = purposes.length === 0 ? [] : await tx
    .select({ name: emailTemplates.name, sender: emailContentVersions.sender })
    .from(emailTemplates)
    .innerJoin(emailTemplateVersions, and(eq(emailTemplateVersions.templateId, emailTemplates.id), eq(emailTemplateVersions.number, emailTemplates.publishedVersion)))
    .innerJoin(emailContentVersions, eq(emailContentVersions.id, emailTemplateVersions.contentVersionId))
    .where(and(eq(emailTemplates.emailDatabaseId, databaseId), inArray(emailTemplates.purpose, [...purposes])));
  const waiting = await tx
    .selectDistinct({ domain: emailMessages.senderDomain })
    .from(emailMessages)
    .where(and(eq(emailMessages.emailDatabaseId, databaseId), inArray(emailMessages.state, ['pending', 'queued']), eq(emailMessages.stream, stream), sql`${emailMessages.connectionId} is null`));
  return [
    ...templates.map(({ name, sender }) => ({ who: `the published template ${name} (${sender.address})`, domain: normalizeAddress(sender.address)?.key.split('@').at(-1) ?? '' })),
    ...waiting.map(({ domain }) => ({ who: 'messages that wait to leave', domain })),
  ];
}

