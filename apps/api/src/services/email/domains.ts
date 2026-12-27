import { and, asc, eq, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailConnections, emailDatabases, emailDomains, emailStreamAssignments, type EmailConnectionRow, type EmailDatabaseRow, type EmailDomainRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { SecretUnreadableError } from '../../lib/secrets.js';
import type { Principal } from '../access.js';
import { recordEmailActivity } from './activity.js';
import { resumeBulk, resumeDomain } from './connection-state.js';
import { checkConnection, findConnection, refusedByProvider } from './connections.js';
import { lockEmailDatabase } from './databases.js';
import { nudgeDelivery } from './delivery.js';
import { inspectDomain, isPublicName, selectorsOf, type DomainInspection, type InspectionInput } from './domain-inspection.js';
import { domainProblem, domainRecovered, forgetDomainTrouble } from './notices.js';
import { callSignal, clientOf, CREDENTIAL_UNREADABLE, errorName, isSimulated } from './provider-clients.js';
import { ProviderRefusal, type DomainOperations, type ProviderClient, type ProviderDomain } from './providers/contract.js';
import { adapterOf } from './providers/registry.js';
import { supportUsing } from './senders.js';
import { grouped } from './suppressions.js';

/**
 * Sending domains (EM-240 to EM-244): what the provider says of each, and beside it what public DNS says. The provider decides
 * whether a domain is verified. Inlet never deletes one there: other applications of the account may send with it.
 */

const FIRST_AGAIN_S = 60;
const LAST_AGAIN_S = 6 * 3_600;
const DAILY_S = 24 * 3_600;
/** The provider did not answer for one that was in order. */
const UNANSWERED_S = 3_600;
const SILENT_MOST = 3;
/** A check asked for sooner than this answers what the last one found. */
const ASKED_AGAIN_MS = 5_000;
/** A page of a thousand domains takes a second at some. */
const LIST_LIMIT_MS = 30_000;

const notFound = () => apiError('not_found', 'That domain does not exist.');

export async function findDomain(db: Db, databaseId: string, domainId: string, lock = false): Promise<EmailDomainRow> {
  const query = db.select().from(emailDomains).where(and(eq(emailDomains.id, domainId), eq(emailDomains.emailDatabaseId, databaseId)));
  const [row] = lock ? await query.for('no key update') : await query;
  if (!row) throw notFound();
  return row;
}

/** `Mail.Example.com.` as it is stored, or a refusal that says what a domain is. `reserved`: also names of no public DNS, for what never asks it. */
export function readDomainName(input: string, path = 'domain', reserved = false): string {
  const name = normalizeAddress(`postmaster@${input.trim().replace(/\.$/, '')}`)?.key.split('@')[1];
  if (!name || input.includes('@')) throw apiError('validation_failed', 'That is not a domain. Give one such as mail.example.com, without https:// and without an address.', [{ path, code: 'invalid', message: 'Give a domain name.' }]);
  if (!reserved && !isPublicName(name)) throw apiError('validation_failed', `${name} is a name of a private network, which no mail server elsewhere can look up. Give a public domain.`, [{ path, code: 'invalid', message: 'Give a public domain.' }]);
  return name;
}

// --- What an answer holds ----------------------------------------------------------------

/** EM-240: some registrars add the zone themselves. Null while the zone is not known. */
export const relativeName = (name: string, zone: string | null): string | null => (zone === null ? null : name === zone ? '@' : name.endsWith(`.${zone}`) ? name.slice(0, -zone.length - 1) : null);

export function inspectionView(inspection: DomainInspection) {
  const { proposedDmarc, ...rest } = inspection;
  return { ...rest, proposedDmarc: proposedDmarc && { ...proposedDmarc, relativeName: relativeName(proposedDmarc.name, inspection.zone) } };
}

function clientFor(ctx: AppContext, connection: EmailConnectionRow): ProviderClient {
  try {
    return clientOf(ctx, connection);
  } catch (error) {
    if (error instanceof SecretUnreadableError) throw apiError('connection_not_ready', CREDENTIAL_UNREADABLE.message);
    throw error;
  }
}

/** Amazon SES says nothing of the SPF record of a return path. Public DNS does, whatever else stands in that record. */
const isFound = ({ dnsFindings }: EmailDomainRow, { verified, type, name }: EmailDomainRow['records'][number]): boolean | null =>
  verified ?? (type === 'TXT' && dnsFindings?.findings.some((finding) => finding.check === 'spf' && finding.name === name && finding.status === 'pass') ? true : null);

function domainView(ctx: AppContext, row: EmailDomainRow, connection: EmailConnectionRow) {
  const dns = row.dnsFindings;
  const returnPath = row.records.find(({ role }) => role === 'return_path')?.name ?? null;
  let offers = false;
  try {
    offers = clientOf(ctx, connection).domains?.setReturnPath !== undefined;
  } catch {
    // Its connection says what is wrong with it.
  }
  return {
    id: row.id,
    connectionId: row.connectionId,
    name: row.name,
    state: row.state,
    reason: row.reason,
    records: row.records.map((record) => ({ type: record.type, name: record.name, relativeName: relativeName(record.name, dns?.zone ?? null), value: record.value, priority: record.priority ?? null, purpose: record.purpose, verified: isFound(row, record) })),
    returnPath,
    /** EM-287: what to propose, for a provider that lets it be chosen. */
    suggestedReturnPath: offers && returnPath === null && row.providerId !== null ? `bounce.${row.name}` : null,
    /** EM-244. */
    howToVerify: row.providerId === null && row.state !== 'verified' ? adapterOf(connection.provider).form(ctx.env).domainHelp : null,
    paused: row.pausedAt !== null ? { streams: 'all' as const, since: row.pausedAt, until: row.pausedUntil, reason: row.pauseReason ?? '' } : row.bulkPausedAt !== null ? { streams: 'marketing_and_service' as const, since: row.bulkPausedAt, until: null, reason: row.bulkPauseReason ?? '' } : null,
    dns: dns && inspectionView(dns),
    readyForBulk: row.state === 'verified' ? (dns?.readyForBulk ?? null) : false,
    verifiedAt: row.verifiedAt,
    lastCheckAt: row.lastCheckAt,
    nextCheckAt: row.nextCheckAt,
    createdAt: row.createdAt,
  };
}

export async function listDomains(ctx: AppContext, databaseId: string, connectionId?: string) {
  const rows = await ctx.db
    .select({ domain: emailDomains, connection: emailConnections })
    .from(emailDomains)
    .innerJoin(emailConnections, eq(emailConnections.id, emailDomains.connectionId))
    .where(and(eq(emailDomains.emailDatabaseId, databaseId), connectionId === undefined ? undefined : eq(emailDomains.connectionId, connectionId)))
    .orderBy(asc(emailDomains.name), asc(emailDomains.id));
  return rows.map(({ domain, connection }) => domainView(ctx, domain, connection));
}

export async function readDomain(ctx: AppContext, databaseId: string, domainId: string) {
  const row = await findDomain(ctx.db, databaseId, domainId);
  return domainView(ctx, row, await findConnection(ctx.db, databaseId, row.connectionId));
}

// --- Asking the provider --------------------------------------------------------------------

type Told = { said: 'found'; domain: ProviderDomain } | { said: 'missing' } | { said: 'not_permitted'; words: string } | { said: 'nothing' };

/** What a question to the provider came to. What it refuses for another reason than a permission is thrown. */
async function told(question: () => Promise<ProviderDomain | null>): Promise<Told> {
  try {
    const domain = await question();
    return domain ? { said: 'found', domain } : { said: 'missing' };
  } catch (error) {
    if (error instanceof ProviderRefusal && error.permission) return { said: 'not_permitted', words: error.message };
    throw error;
  }
}

function operationsOf(ctx: AppContext, connection: EmailConnectionRow): DomainOperations {
  if (isSimulated(connection)) throw apiError('validation_failed', 'The test connection takes any sender, so it has no domains. Name the connection of a mail provider.', [{ path: 'connectionId', code: 'invalid', message: 'Choose another connection.' }]);
  const operations = clientFor(ctx, connection).domains;
  if (!operations) throw apiError('validation_failed', `${connection.name} has no domains to manage.`, [{ path: 'connectionId', code: 'invalid', message: 'Choose another connection.' }]);
  return operations;
}

/** EM-240: the domains the account has already. Each says whether it is here. */
export async function listAccountDomains(ctx: AppContext, database: EmailDatabaseRow, connectionId: string) {
  const connection = await findConnection(ctx.db, database.id, connectionId);
  const operations = operationsOf(ctx, connection);
  const known = new Set((await ctx.db.select({ name: emailDomains.name }).from(emailDomains).where(eq(emailDomains.connectionId, connectionId))).map(({ name }) => name));
  try {
    const found = await operations.list(AbortSignal.timeout(LIST_LIMIT_MS));
    return { domains: found.map(({ name, state }) => ({ name, state, added: known.has(name) })).sort((a, b) => (a.name < b.name ? -1 : 1)), howToVerify: null };
  } catch (error) {
    if (error instanceof ProviderRefusal && error.permission) return { domains: [], howToVerify: `${error.message} ${adapterOf(connection.provider).form(ctx.env).domainHelp}` };
    return refusedByProvider(error);
  }
}

// --- Adding, changing, deleting ----------------------------------------------------------------

/**
 * EM-240, EM-244: created at the provider, or brought in as it is when the account has it. One the credential may not
 * manage is recorded all the same, to be verified there by a person; its public records are still checked. Adding one again looks at it again.
 */
export async function addDomain(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, input: { connectionId: string; domain: string }) {
  const name = readDomainName(input.domain);
  const connection = await findConnection(ctx.db, database.id, input.connectionId);
  const operations = operationsOf(ctx, connection);
  await assertRoom(ctx, ctx.db, database.id, connection.id, name);
  let answer: Told;
  try {
    answer = await told(() => operations.read({ name, providerId: null }, callSignal()));
    if (answer.said === 'missing') answer = await told(() => operations.create(name, callSignal()));
  } catch (error) {
    return refusedByProvider(error);
  }
  const id = await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    await assertRoom(ctx, tx, database.id, connection.id, name);
    await findConnection(tx, database.id, connection.id);
    const [made] = await tx.insert(emailDomains).values({ id: newId('emailDomain'), emailDatabaseId: database.id, connectionId: connection.id, name }).onConflictDoNothing().returning({ id: emailDomains.id });
    if (made) await recordEmailActivity(tx, { databaseId: database.id, kind: 'domain_added', principal, subjectId: made.id, details: { name, connectionId: connection.id } });
    return made?.id ?? (await tx.select({ id: emailDomains.id }).from(emailDomains).where(and(eq(emailDomains.connectionId, connection.id), eq(emailDomains.name, name))))[0]!.id;
  });
  await lookAt(ctx, id, { asked: principal.kind, answer });
  // Whether the provider tracks it is read with the connection, and marketing from it waits until then (EM-215).
  await checkConnection(ctx, connection.id, { now: true });
  return readDomain(ctx, database.id, id);
}

async function assertRoom(ctx: AppContext, db: Db, databaseId: string, connectionId: string, name: string): Promise<void> {
  const max = ctx.env.limits.emailDomainsMax;
  const rows = await db.select({ connectionId: emailDomains.connectionId, name: emailDomains.name }).from(emailDomains).where(eq(emailDomains.emailDatabaseId, databaseId));
  if (rows.length >= max && !rows.some((row) => row.connectionId === connectionId && row.name === name)) throw apiError('email_limit_reached', `This email database holds ${max} domain${max === 1 ? '' : 's'}, the most this deployment allows (INLET_EMAIL_DOMAINS_MAX). Delete one that is not used.`);
}

/** EM-287: a return path under the domain, or `null` for the provider's own. Its records come with the answer. */
export async function setReturnPath(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, domainId: string, input: string | null) {
  const row = await findDomain(ctx.db, database.id, domainId);
  const connection = await findConnection(ctx.db, database.id, row.connectionId);
  const set = operationsOf(ctx, connection).setReturnPath;
  if (!set) throw apiError('validation_failed', 'This provider chooses the return path itself. Create the records it gives.');
  const host = input === null ? null : readDomainName(input, 'host');
  if (host !== null && !host.endsWith(`.${row.name}`)) throw apiError('validation_failed', `The return path is a host under ${row.name}, such as bounce.${row.name}, and one that serves nothing else.`, [{ path: 'host', code: 'invalid', message: `Use a name that ends with .${row.name}.` }]);
  let answer: Told;
  try {
    answer = await told(() => set({ name: row.name, providerId: row.providerId }, host, callSignal()));
  } catch (error) {
    return refusedByProvider(error);
  }
  if (answer.said === 'not_permitted') throw apiError('provider_refused', `The provider refused: ${answer.words}`);
  await recordEmailActivity(ctx.db, { databaseId: database.id, kind: 'domain_changed', principal, subjectId: row.id, details: { name: row.name, returnPath: host } });
  await lookAt(ctx, row.id, { asked: principal.kind, answer });
  return readDomain(ctx, database.id, row.id);
}

/** EM-006: forgotten here, and left at the provider, which the answer says. Refused while something still sends with it. */
export async function deleteDomain(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, domainId: string) {
  return ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const row = await findDomain(tx, database.id, domainId, true);
    const used = await tx.execute<{ label: string; stream: string | null }>(sql`
      select s.label, (select min(a.stream::text) from email_stream_assignments a where a.default_sender_id = s.id and a.connection_id = ${row.connectionId}) as stream
      from email_senders s where s.email_database_id = ${database.id} and s.from_domain = ${row.name}
        and (not exists (select 1 from email_domains d where d.email_database_id = ${database.id} and d.name = ${row.name} and d.id <> ${row.id})
          or exists (select 1 from email_stream_assignments a where a.default_sender_id = s.id and a.connection_id = ${row.connectionId}))
      order by stream nulls last, s.label limit 1`);
    const sender = used.rows[0];
    if (sender) throw apiError('sending_state_conflict', sender.stream ? `The ${sender.stream} stream sends from ${row.name}, with the sender ${sender.label}. Give the stream another sender or another connection first.` : `The sender ${sender.label} has its address on ${row.name}. Change or delete the sender first.`);
    const [transactional] = await tx.select({ connectionId: emailStreamAssignments.connectionId }).from(emailStreamAssignments).where(and(eq(emailStreamAssignments.emailDatabaseId, database.id), eq(emailStreamAssignments.stream, 'transactional')));
    const [support] = transactional?.connectionId === row.connectionId ? (await supportUsing(tx, principal, database.id)).filter(({ domain }) => domain === row.name) : [];
    if (support) throw apiError('sending_state_conflict', `${support.who.replace(/^./, (first) => first.toUpperCase())} replies from ${row.name}. Choose another sender there, or give the transactional stream another connection, first.`);
    const waiting = await tx.execute(sql`
      select 1 from email_messages m where m.email_database_id = ${database.id} and m.state in ('pending', 'queued') and m.sender_domain = ${row.name}
        and (m.connection_id = ${row.connectionId} or exists (select 1 from email_stream_assignments a where a.email_database_id = m.email_database_id and a.stream = m.stream and a.connection_id = ${row.connectionId})) limit 1`);
    if (waiting.rows.length > 0) throw apiError('sending_state_conflict', `Messages from ${row.name} wait to leave. Cancel them, or delete the domain once they have left.`);
    await tx.delete(emailDomains).where(eq(emailDomains.id, row.id));
    await forgetDomainTrouble(tx, { databaseId: database.id, connectionId: row.connectionId, name: row.name });
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'domain_deleted', principal, subjectId: row.id, details: { name: row.name, connectionId: row.connectionId } });
    return { deleted: true as const, remainsAtProvider: [{ kind: 'domain', name: row.name }] };
  });
}

/** EM-211, EM-264: a person ends whatever pause there is. If the cause is still there, the next refusals pause it again. */
export async function resumeByPerson(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, domainId: string) {
  if (principal.kind !== 'user') throw apiError('insufficient_scope', 'Only a signed-in Creator or Admin can resume a domain. An API key cannot.');
  await ctx.db.transaction(async (tx) => {
    const row = await findDomain(tx, database.id, domainId, true);
    const domain = { databaseId: database.id, connectionId: row.connectionId, name: row.name };
    const [all, bulk] = [await resumeDomain(tx, domain, principal.userId), await resumeBulk(tx, domain, principal.userId)];
    if (all || bulk) await recordEmailActivity(tx, { databaseId: database.id, kind: 'domain_resumed', principal, subjectId: row.id, details: { name: row.name } });
  });
  nudgeDelivery(ctx);
  return readDomain(ctx, database.id, domainId);
}

// --- Checking --------------------------------------------------------------------------------------

/** On demand (EM-241). */
export async function checkDomain(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, domainId: string) {
  const row = await findDomain(ctx.db, database.id, domainId);
  if (row.lastCheckAt === null || Date.now() - row.lastCheckAt.getTime() > ASKED_AGAIN_MS) await lookAt(ctx, domainId, { asked: principal.kind });
  return readDomain(ctx, database.id, domainId);
}

/**
 * Asks the provider and public DNS, and writes what they say. `asked`: who wants to know now, so that the
 * intervals begin again; null for the worker. `answer`: what the provider has just said, when it was asked already. Answers whether the provider said anything.
 */
async function lookAt(ctx: AppContext, domainId: string, { asked, answer: given }: { asked: Principal['kind'] | null; answer?: Told | undefined }): Promise<boolean> {
  const [found] = await ctx.db.select({ domain: emailDomains, connection: emailConnections }).from(emailDomains).innerJoin(emailConnections, eq(emailConnections.id, emailDomains.connectionId)).where(eq(emailDomains.id, domainId));
  if (!found) return true;
  const { domain, connection } = found;
  const answer = given ?? (await askProvider(ctx, connection, domain));
  const records = answer.said === 'found' ? answer.domain.records : domain.records;
  const dns = await inspectDomain(asProviderHasIt(domain.name, records));
  const verified = await ctx.db.transaction((tx) => write(tx, domainId, answer, dns, asked));
  if (verified) {
    if (!given) await checkConnection(ctx, connection.id, { now: true });
    nudgeDelivery(ctx);
  }
  return answer.said !== 'nothing';
}

/** Without records neither the selectors nor the return path are known, and nothing is claimed of them. */
const asProviderHasIt = (domain: string, records: EmailDomainRow['records']): InspectionInput => ({ domain, selectors: selectorsOf(records), ...(records.length > 0 ? { provider: { records } } : {}) });

async function askProvider(ctx: AppContext, connection: EmailConnectionRow, domain: EmailDomainRow): Promise<Told> {
  try {
    const operations = clientOf(ctx, connection).domains;
    if (!operations) return { said: 'nothing' };
    // One that is verified is only read: some providers call it pending again while they look.
    return await told(() => operations[domain.state === 'verified' ? 'read' : 'verify']({ name: domain.name, providerId: domain.providerId }, callSignal()));
  } catch (error) {
    // The check of the connection says what is wrong with it.
    ctx.log.warn({ error: errorName(error), domainId: domain.id }, 'a mail provider did not say how a sending domain is');
    return { said: 'nothing' };
  }
}

/** Answers whether it has just become verified. */
async function write(tx: Db, domainId: string, answer: Told, dns: DomainInspection, asked: Principal['kind'] | null): Promise<boolean> {
  const [row] = await tx.select().from(emailDomains).where(eq(emailDomains.id, domainId)).for('no key update');
  if (!row) return false;
  const domain = { databaseId: row.emailDatabaseId, connectionId: row.connectionId, name: row.name };
  const now = new Date();
  const set: Partial<typeof emailDomains.$inferInsert> = { dnsFindings: dns, lastCheckAt: now, updatedAt: now };
  if (answer.said === 'found') {
    const { state, reason, records, providerId } = answer.domain;
    Object.assign(set, { state, reason, records, providerId });
  } else if (answer.said === 'missing') Object.assign(set, row.providerId === null && row.state === 'pending' ? {} : { state: 'failed', reason: 'The account of this connection no longer has this domain. Add it again.' });
  else if (answer.said === 'not_permitted' && row.state !== 'verified') Object.assign(set, { reason: answer.words, ...(row.providerId === null ? { state: 'pending' } : {}) });
  const state = set.state ?? row.state;
  const [was, is] = [row.state === 'verified', state === 'verified'];
  if (is && !was) set.verifiedAt = now;

  if (was && !is) await domainProblem(tx, domain, { code: 'domain_not_verified', message: set.reason ?? 'Check its DNS records.' }, 'verification');
  if (is) await domainRecovered(tx, domain, 'verification');
  // The provider refused to send from it, and now says that it may. Of one it called verified all the time it says nothing new.
  if (is && (!was || asked)) await resumeDomain(tx, domain);
  const right = is && dns.readyForBulk === true;
  // EM-264: records that were right as the pause began say something only once their check is due, or when a person takes it on, which a key may not (7.2).
  const tooSoon = right && asked === 'credential' && row.bulkPausedAt !== null && row.dnsFindings?.readyForBulk === true && row.nextCheckAt > now;
  const resumed = right && !tooSoon && (await resumeBulk(tx, domain));
  if (resumed) await recordEmailActivity(tx, { databaseId: row.emailDatabaseId, kind: 'domain_resumed', principal: null, subjectId: row.id, details: { name: row.name } });

  const settled = is && (row.bulkPausedAt === null || right);
  const interval = settled ? null : asked || row.checkInterval === null ? FIRST_AGAIN_S : Math.min(LAST_AGAIN_S, row.checkInterval * 2);
  set.checkInterval = interval;
  if (!tooSoon) set.nextCheckAt = new Date(now.getTime() + 1_000 * (interval ?? (answer.said === 'nothing' ? UNANSWERED_S : DAILY_S)));
  await tx.update(emailDomains).set(set).where(eq(emailDomains.id, row.id));
  return is && !was;
}

/**
 * The worker's pass (EM-241). One after the other for a connection, since some providers take one such call a second. One that did not
 * answer three times is not asked about the rest, ten seconds each: a hundred would hold back everybody else's.
 */
export async function checkDueDomains(ctx: AppContext, stopping: () => boolean = () => false): Promise<number> {
  const due = await ctx.db
    .select({ id: emailDomains.id, connectionId: emailDomains.connectionId })
    .from(emailDomains)
    .innerJoin(emailDatabases, eq(emailDatabases.id, emailDomains.emailDatabaseId))
    .where(sql`${emailDomains.nextCheckAt} <= now()`)
    .orderBy(asc(emailDomains.nextCheckAt))
    .limit(50);
  await Promise.all([...grouped(due, ({ connectionId }) => connectionId).values()].map(async (domains) => {
    let silent = 0;
    for (const { id } of domains) {
      if (stopping()) return;
      const answered = await lookAt(ctx, id, { asked: null, answer: silent < SILENT_MOST ? undefined : { said: 'nothing' } }).catch((error: unknown) => ctx.log.error({ err: error, domainId: id }, 'a sending domain could not be checked'));
      if (answered === false) silent += 1;
    }
  }));
  return due.length;
}

// --- Inspecting any domain (EM-273) --------------------------------------------------------------------

/** Changes nothing. One of this email database is judged by what its provider asked for, any other by its own records. */
export async function inspectAnyDomain(ctx: AppContext, database: EmailDatabaseRow, input: { domain: string; connectionId?: string | undefined; selectors?: string[] | undefined }): Promise<DomainInspection> {
  const domain = readDomainName(input.domain);
  if (input.connectionId !== undefined) await findConnection(ctx.db, database.id, input.connectionId);
  const rows = await ctx.db.select({ name: emailDomains.name, records: emailDomains.records }).from(emailDomains).where(and(eq(emailDomains.emailDatabaseId, database.id), input.connectionId === undefined ? undefined : eq(emailDomains.connectionId, input.connectionId))).orderBy(asc(emailDomains.name));
  const own = rows.find(({ name }) => name === domain);
  const given = (input.selectors ?? []).map((selector) => selector.toLowerCase());
  if (own && own.records.length > 0) return inspectDomain(asProviderHasIt(domain, own.records));
  return inspectDomain({ domain, selectors: [...new Set([...given, ...rows.flatMap(({ records }) => selectorsOf(records))])] });
}
