import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailConnections, emailContentVersions, emailDatabases, emailDomains, emailMessages, emailReceivingDomains, emailSenders, emailSendings, emailStreamAssignments, emailTemplates, emailTemplateVersions, type EmailConnectionRow, type EmailDatabaseRow, type EmailMessageRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { secretHint, SecretUnreadableError } from '../../lib/secrets.js';
import type { Principal } from '../access.js';
import { sealSecret } from '../secrets.js';
import { recordEmailActivity } from './activity.js';
import { FAILURES_TO_PAUSE } from './connection-state.js';
import { lockEmailDatabase } from './databases.js';
import { nudgeDelivery } from './delivery.js';
import { connectionProblem, connectionRecovered, eventsMissing, forgetIncidents } from './notices.js';
import { accountOf, bulkObstacles, callSignal, capabilitiesOf, clientOf, closeClient, CREDENTIAL_UNREADABLE, errorName, eventAddressOf, isSimulated } from './provider-clients.js';
import { readSettings, type FormValues, type ReadSettings } from './provider-settings.js';
import { ProviderRefusal, type CheckResult, type Reason } from './providers/contract.js';
import { adapters } from './providers/registry.js';
import { supportUsing } from './senders.js';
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
function connectionView(ctx: AppContext, connection: EmailConnectionRow, streams: readonly Stream[], waiting: number) {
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
    waiting,
    usageToday: record.daily.window === 'rolling' || connection.usageDay === new Date().toISOString().slice(0, 10) ? connection.usageCount : 0,
    eventAddress: record.events.arrive === 'webhook' ? eventAddressOf(ctx, connection.id) : null,
    lastCheckAt: connection.lastCheckAt,
    lastEventAt: connection.lastEventAt,
    eventsRefused: connection.eventsRefused,
    eventsUnmatched: connection.eventsUnmatched,
    suppressionList: isSimulated(connection) ? null : { readAt: connection.suppressionsReadAt, nextAt: connection.suppressionsNextAt, problem: connection.suppressionsProblem },
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
  };
}

/** Beyond this, a page says "more than". */
export const WAITING_COUNTED = 10_000;
/**
 * EM-203, EM-227: how many messages that are due wait for each connection, by the two indexes of the queue. The count stops, so that a million of
 * them cost no more than ten thousand do, and the order keeps it to the indexes: in the table the newest come last. Exported for the plan check of `email-schema.test.ts`.
 */
export const waitingByConnectionSql = (databaseId: string) => sql`
  select c.id, (
    select count(*) from (
      select 1 from email_stream_assignments a join (values ('transactional', 0), ('transactional', 1), ('service', 2), ('marketing', 3)) p (stream, priority) on p.stream = a.stream::text
        cross join lateral (select 1 from email_messages m where m.state = 'queued' and m.email_database_id = a.email_database_id and m.priority = p.priority and m.not_before <= now() and m.connection_id is null order by m.not_before limit ${sql.raw(String(WAITING_COUNTED + 1))}) due
      where a.email_database_id = c.email_database_id and a.connection_id = c.id
      union all (select 1 from email_messages m where m.state = 'queued' and m.connection_id = c.id and m.connection_id is not null and m.not_before <= now() order by m.priority, m.not_before limit ${sql.raw(String(WAITING_COUNTED + 1))})
    ) waiting)::int as waiting
  from email_connections c where c.email_database_id = ${databaseId}`;

export const listAssignments = (db: Db, databaseId: string) => db.select().from(emailStreamAssignments).where(eq(emailStreamAssignments.emailDatabaseId, databaseId)).orderBy(asc(emailStreamAssignments.stream));

export async function listConnections(ctx: AppContext, database: EmailDatabaseRow) {
  const connections = await ctx.db.select().from(emailConnections).where(eq(emailConnections.emailDatabaseId, database.id)).orderBy(asc(emailConnections.createdAt), asc(emailConnections.id));
  const [assignments, waiting] = await Promise.all([listAssignments(ctx.db, database.id), ctx.db.execute<{ id: string; waiting: number }>(waitingByConnectionSql(database.id))]);
  return connections.map((connection) => connectionView(ctx, connection, assignments.filter(({ connectionId }) => connectionId === connection.id).map(({ stream }) => stream), Math.min(WAITING_COUNTED + 1, waiting.rows.find(({ id }) => id === connection.id)?.waiting ?? 0)));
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
  if (checked) {
    // Another region or account may give another record, and may not receive what this one does.
    await ctx.db.update(emailReceivingDomains).set({ nextCheckAt: new Date() }).where(eq(emailReceivingDomains.connectionId, connectionId));
    await checkConnection(ctx, connectionId, { now: true });
  }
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
    const receives = await tx.select({ name: emailReceivingDomains.name }).from(emailReceivingDomains).where(eq(emailReceivingDomains.connectionId, connectionId)).orderBy(asc(emailReceivingDomains.name));
    if (receives.length > 0) throw apiError('sending_state_conflict', `${connection.name} receives the mail of ${receives.map(({ name }) => name).join(', ')}. Delete ${receives.length === 1 ? 'this receiving domain' : 'these receiving domains'} first.`);
    const awaiting = await tx.execute<{ n: string }>(sql`
      select count(*) as n from email_messages
      where email_database_id = ${database.id} and connection_id = ${connectionId}
        and ((state in ('accepted', 'unknown') and created_at > now() - make_interval(days => ${AWAITING_DAYS + 30}) and last_attempt_at > now() - make_interval(days => ${AWAITING_DAYS})) or state = 'sending')`);
    const waiting = Number(awaiting.rows[0]!.n);
    if (waiting > 0 && !loseEvents) {
      const many = `${waiting.toLocaleString('en-US')} ${waiting === 1 ? 'message' : 'messages'}`;
      throw apiError('sending_state_conflict', `${many} sent through ${connection.name} in the last ${AWAITING_DAYS} days still ${waiting === 1 ? 'waits for its' : 'wait for their'} outcome. Deleting it loses the bounces and complaints. Wait, or pass acceptLosingEvents=true.`, [{ path: 'acceptLosingEvents', code: 'required', message: many }]);
    }
    const domains = await tx.select({ name: emailDomains.name }).from(emailDomains).where(eq(emailDomains.connectionId, connectionId)).orderBy(asc(emailDomains.name));
    // A test or a diagnostic is bound to it, and would wait for ever.
    const bound = await tx.select({ id: emailMessages.id }).from(emailMessages).where(and(eq(emailMessages.state, 'queued'), eq(emailMessages.connectionId, connectionId)));
    await changeMessages(tx, bound.map(({ id }) => id), (message) => cancelation(message, 'connection_deleted'));
    await tx.delete(emailConnections).where(eq(emailConnections.id, connectionId));
    await forgetIncidents(tx, database.id, connectionId);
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
    const reasons: Reason[] = [{ code: 'paused_by_person', message: 'Somebody paused it. Only an Admin can resume it.' }];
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
    await connectionRecovered(tx, connection, principal.kind === 'user' ? principal.userId : undefined);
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
 *
 * `byClock`: nobody asked for it. When messages were refused while the account looked well, that it looks well again says
 * nothing new: one message then tries, and ends the pause when it is taken. Otherwise a refusal that lasts would be announced
 * at every check, and so would its end (EM-123).
 */
export async function checkConnection(ctx: AppContext, connectionId: string, options: { now?: boolean; byClock?: boolean } = {}): Promise<void> {
  const [connection] = await ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId));
  if (!connection || (!options.now && connection.lastCheckAt && Date.now() - connection.lastCheckAt.getTime() < CHECK_AGAIN_MS)) return;
  let result: CheckResult;
  try {
    const domains = await ctx.db.select({ name: emailDomains.name }).from(emailDomains).where(eq(emailDomains.connectionId, connectionId));
    result = await clientOf(ctx, connection).checkConnection(callSignal(), domains.map(({ name }) => name));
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
    if (result.state === 'ready' || result.state === 'limited') {
      const shared = await sharedAccount(tx, row, result.capabilities.account);
      if (shared) result = { ...result, reasons: [...result.reasons, shared] };
    }
    const refused = row.state === 'paused' && row.pausedBy === 'provider' && row.pausedUntil === null && row.consecutiveFailures >= FAILURES_TO_PAUSE;
    // A pause of a person, one with an end, and one for failed calls are not a check's to end: the last asks for a message that was taken.
    const holds = row.state === 'paused' && (row.pausedBy === 'person' || (row.pausedUntil !== null && row.pausedUntil > now) || (row.consecutiveFailures >= FAILURES_TO_PAUSE && !(refused && !options.byClock)));
    if (works && !holds) Object.assign(set, { state: result.state, stateReasons: result.reasons, pausedBy: null, pausedUntil: null, ...(refused ? { consecutiveFailures: 0 } : {}) });
    else if (works && refused) set.pausedUntil = now;
    // What the check sees by itself it also ends.
    else if (result.state === 'failing' && row.pausedBy !== 'person') Object.assign(set, { state: 'failing', stateReasons: result.reasons, pausedBy: null, pausedUntil: null, consecutiveFailures: 0 });
    else if (result.state === 'paused' && row.pausedBy !== 'person') Object.assign(set, { state: 'paused', stateReasons: result.reasons, pausedBy: 'provider', pausedUntil: result.until, consecutiveFailures: 0 });
    else if (result.state === 'unanswered' && row.lastCheckAt === null) Object.assign(set, { state: 'failing', stateReasons: result.reasons });
    await tx.update(emailConnections).set(set).where(eq(emailConnections.id, connectionId));

    if (works && !holds) await connectionRecovered(tx, row);
    // One nobody has used yet, being set up by the person who reads the answer, is no incident.
    else if ((result.state === 'failing' || result.state === 'paused') && row.pausedBy !== 'person' && row.lastCheckAt !== null) await connectionProblem(tx, row, result.reasons[0] ?? { code: result.state, message: 'The provider refused.' }, result.state === 'paused' ? result.until : null);
    if (works) await lookForEvents(tx, { ...row, ...set } as EmailConnectionRow);
  });
  nudgeDelivery(ctx);
}

/** Section 7: said and no more, since it stops nothing. How many, and not whose: another project's names are not for this one's Admins. */
async function sharedAccount(tx: Db, connection: EmailConnectionRow, account: string | undefined): Promise<Reason | null> {
  if (!account) return null;
  const found = await tx.execute<{ here: string; elsewhere: string }>(sql`
    select count(*) filter (where email_database_id = ${connection.emailDatabaseId}) as here, count(distinct email_database_id) filter (where email_database_id <> ${connection.emailDatabaseId}) as elsewhere
    from email_connections where provider = ${connection.provider} and capabilities ->> 'account' = ${account} and id <> ${connection.id}`);
  const { here, elsewhere } = found.rows[0]!;
  const others = [Number(here) > 0 ? `${here} other ${here === '1' ? 'connection' : 'connections'} of this email database` : '', Number(elsewhere) > 0 ? `${elsewhere} other email ${elsewhere === '1' ? 'database' : 'databases'}` : ''].filter(Boolean);
  if (others.length === 0) return null;
  return { code: 'account_shared', message: `This provider account also serves ${others.join(' and ')} of this deployment. They share its quota, its rate and its reputation: each sees what the others sent only at the next check.` };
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
  for (let at = 0; at < due.length && !stopping(); at += 5) await Promise.all(due.slice(at, at + 5).map(({ id }) => checkConnection(ctx, id, { now: true, byClock: true }).catch((error: unknown) => ctx.log.error({ err: error, connectionId: id }, 'a mail connection could not be checked'))));
  return due.length;
}

type Resources = EmailConnectionRow['providerResources'];
/** What setting something up at the provider answered, or ending it: settings to merge, and the names of what is there now, and is `gone`. */
export async function storeSetUp(ctx: AppContext, tx: Db, databaseId: string, connectionId: string, { settings, signingSecret, resources = [], gone = [] }: { settings?: Record<string, unknown> | undefined; signingSecret?: string | undefined; resources?: Resources; gone?: Resources }): Promise<void> {
  const row = await findConnection(tx, databaseId, connectionId, true);
  const same = (a: Resources[number]) => (b: Resources[number]) => a.kind === b.kind && a.name === b.name;
  const providerResources = [...row.providerResources, ...resources].filter((one, index, all) => all.findIndex(same(one)) === index && !gone.some(same(one)));
  const account = settings || signingSecret ? accountOf(ctx, row) : null;
  await tx
    .update(emailConnections)
    .set({ ...(account ? { ...stored(ctx, connectionId, { ...account, settings: { ...account.settings, ...settings }, signingSecret: signingSecret ?? account.signingSecret }), updatedAt: new Date() } : {}), providerResources })
    .where(eq(emailConnections.id, connectionId));
}

/** EM-283, EM-293: creates at the provider what brings events back, and stores what it answers. */
export async function setUpEvents(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, connectionId: string, create: boolean) {
  const connection = await findConnection(ctx.db, database.id, connectionId);
  const operations = clientOf(ctx, connection).setUpEvents;
  if (!operations) throw apiError('validation_failed', 'This provider has nothing to set up for events.');
  const preview = operations.preview();
  if (!create) return { ...preview, created: false };
  const before: EmailConnectionRow['providerResources'] = [];
  const made = await operations.run(callSignal(), (one) => before.push(one)).catch(async (error: unknown) => {
    // Refused half-way: what was created stays there, and is named when the connection goes.
    if (before.length > 0) await ctx.db.transaction((tx) => storeSetUp(ctx, tx, database.id, connectionId, { resources: before }));
    return refusedByProvider(error);
  });
  await ctx.db.transaction(async (tx) => {
    await storeSetUp(ctx, tx, database.id, connectionId, made);
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'connection_changed', principal, subjectId: connectionId, details: { changed: ['events'], created: made.resources.map(({ kind }) => kind) } });
  });
  await checkConnection(ctx, connectionId, { now: true });
  return { ...preview, resources: made.resources, created: true };
}

const NOT_REACHED = /^(?:E(?:CONN|HOST|NET|PIPE|PROTO|AI_|NOTFOUND|TIMEDOUT)|UND_ERR_|ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO)/;
/** The network, or a fault of the provider's own: nothing that a person entered. */
function isNotReached(error: unknown): boolean {
  const { name, code, cause, status, $metadata } = error as { name?: string; code?: unknown; cause?: { code?: unknown }; status?: unknown; $metadata?: { httpStatusCode?: number } };
  const answered = $metadata?.httpStatusCode ?? (name === 'ResendError' && typeof status === 'number' ? status : 0);
  return name === 'NoAnswer' || answered >= 500 || [code, cause?.code].some((one) => typeof one === 'string' && NOT_REACHED.test(one));
}

/** A configuration call the provider refused, in its words (7.3). For the domain and suppression routes too. */
export function refusedByProvider(error: unknown, provider = 'The provider'): never {
  if (error instanceof ProviderRefusal) throw apiError('provider_refused', `The provider refused: ${error.message}`);
  const name = (error as { name?: string }).name;
  if (name === 'TimeoutError' || name === 'AbortError') throw apiError('provider_refused', `${provider} did not answer in time. Try again.`);
  if (isNotReached(error)) throw apiError('provider_refused', `${provider} could not be reached, or had a fault of its own. Nothing says that your settings are wrong. Try again in a few minutes.`);
  throw error;
}

// --- Streams ----------------------------------------------------------------------------

export const streamView = (row: typeof emailStreamAssignments.$inferSelect) => ({ stream: row.stream, connectionId: row.connectionId, defaultSenderId: row.defaultSenderId, updatedAt: row.updatedAt });

/**
 * EM-201: the connection and the default sender of one stream. Refused while a sender the stream uses has
 * no verified domain there: its default one, those of its published templates and of what is scheduled, and those of messages still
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
      const uses = [{ who: `the default sender ${sender.label}`, domain: sender.fromDomain }, ...(moves ? await othersUsing(tx, database.id, stream) : []), ...(moves && stream === 'transactional' ? await supportUsing(tx, principal, database.id) : [])];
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

/** The senders a stream uses beside its default one: of published templates, of what is scheduled, held or not staged yet, and of messages that wait. Release 12 adds active flows. */
async function othersUsing(tx: Db, databaseId: string, stream: Stream): Promise<{ who: string; domain: string }[]> {
  const purposes = stream === 'transactional' ? (['transactional'] as const) : [];
  const templates = purposes.length === 0 ? [] : await tx
    .select({ name: emailTemplates.name, sender: emailContentVersions.sender })
    .from(emailTemplates)
    .innerJoin(emailTemplateVersions, and(eq(emailTemplateVersions.templateId, emailTemplates.id), eq(emailTemplateVersions.number, emailTemplates.publishedVersion)))
    .innerJoin(emailContentVersions, eq(emailContentVersions.id, emailTemplateVersions.contentVersionId))
    .where(and(eq(emailTemplates.emailDatabaseId, databaseId), inArray(emailTemplates.purpose, [...purposes])));
  const scheduled = await tx
    .select({ name: emailSendings.name, sender: emailContentVersions.sender })
    .from(emailSendings)
    .innerJoin(emailContentVersions, eq(emailContentVersions.id, emailSendings.contentVersionId))
    .where(and(eq(emailSendings.emailDatabaseId, databaseId), eq(emailSendings.stream, stream),
      // Once all its messages are made, those that wait tell it.
      or(inArray(emailSendings.state, ['scheduled', 'held']), and(inArray(emailSendings.state, ['sending', 'paused']), isNull(emailSendings.stagedAt)))));
  const domainOf = (sender: { address: string }) => normalizeAddress(sender.address)?.key.split('@').at(-1) ?? '';
  const waiting = await tx
    .selectDistinct({ domain: emailMessages.senderDomain })
    .from(emailMessages)
    .where(and(eq(emailMessages.emailDatabaseId, databaseId), inArray(emailMessages.state, ['pending', 'queued']), eq(emailMessages.stream, stream), sql`${emailMessages.connectionId} is null`));
  return [
    ...templates.map(({ name, sender }) => ({ who: `the published template ${name} (${sender.address})`, domain: domainOf(sender) })),
    ...scheduled.map(({ name, sender }) => ({ who: `${name}, which is scheduled, held or on its way (${sender.address})`, domain: domainOf(sender) })),
    ...waiting.map(({ domain }) => ({ who: 'messages that wait to leave', domain })),
  ];
}

