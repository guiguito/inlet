import { and, asc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import type { AppContext } from '../../../context.js';
import type { Db } from '../../../db/index.js';
import { emailConnections, emailReceivingDomains, supportAddresses, supportDatabases, type EmailConnectionRow, type EmailDatabaseRow, type EmailReceivingDomainRow } from '../../../db/schema.js';
import { apiError } from '../../../lib/errors.js';
import { SecretUnreadableError } from '../../../lib/secrets.js';
import { supportDatabaseRoleOf, type Principal } from '../../access.js';
import { recordEmailActivity } from '../activity.js';
import { checkConnection, findConnection, refusedByProvider, storeSetUp } from '../connections.js';
import { lockEmailDatabase } from '../databases.js';
import { mailRecordsOf } from '../domain-inspection.js';
import { readDomainName, relativeName } from '../domains.js';
import { forgetIncidents, receivingDomainProblem, receivingDomainRecovered } from '../notices.js';
import { callSignal, capabilitiesOf, clientOf, CREDENTIAL_UNREADABLE, errorName, isSimulated } from '../provider-clients.js';
import { ProviderRefusal, type Reason, type ReceivingOperations } from '../providers/contract.js';
import { grouped } from '../suppressions.js';

/**
 * Receiving domains (EM-247): added, set up at the provider, checked, ended. Two things have to be right for mail to arrive: the MX
 * record, which `state` is about, and what the provider has, whose faults are in `problems`. Each has its incident.
 */

export const RECEIVING_DOMAINS_MAX = 5;
/** RFC 2606 and 6761. A test connection proves nothing of a domain, and one that it took would be kept from its owner in another project. */
const RESERVED_NAMES = /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/;
const MINUTE_S = 60;
/** While the provider finds a fault, or something did not answer: it takes few questions a second. */
const HOURLY_S = 3_600;
const DAILY_S = 24 * 3_600;
/** How old what the provider holds against a domain may be, while its record is not there: a person may be putting it right. */
const PROBLEMS_OLD_MS = 10 * 60_000;
/** A check asked for sooner than this answers what the last one found. */
const ASKED_AGAIN_MS = 5_000;
/** Up to twenty calls, at one a second for some. */
const SET_UP_LIMIT_MS = 60_000;

const notFound = () => apiError('not_found', 'That receiving domain does not exist.');

export async function findReceivingDomain(db: Db, databaseId: string, domainId: string, lock = false): Promise<EmailReceivingDomainRow> {
  const query = db.select().from(emailReceivingDomains).where(and(eq(emailReceivingDomains.id, domainId), eq(emailReceivingDomains.emailDatabaseId, databaseId)));
  const [row] = lock ? await query.for('update') : await query;
  if (!row) throw notFound();
  return row;
}

// --- What the record says -----------------------------------------------------------------

type Mx = Pick<EmailReceivingDomainRow, 'mxHost' | 'mxFound'>;

/** Those that take the mail, or some of it, instead of ours: before it, or beside it. All of them while ours is not there. */
function others({ mxHost, mxFound }: Mx) {
  const ours = mxFound?.find(({ host }) => host === mxHost)?.priority ?? Infinity;
  return (mxFound ?? []).filter(({ host, priority }) => host !== mxHost && priority <= ours);
}

/** Null while it cannot be told. */
const inPlace = (mx: Mx): boolean | null => (mx.mxHost === null || mx.mxFound === null ? null : mx.mxFound.some(({ host }) => host === mx.mxHost) && others(mx).length === 0);

function reasonOf(row: Pick<EmailReceivingDomainRow, 'name' | 'state' | 'mxHost' | 'mxFound' | 'setUpAt'>): string | null {
  const { name, state, mxHost, mxFound, setUpAt } = row;
  if (mxHost === null && setUpAt !== null) return 'Receiving is set up, and the provider has not said yet which MX record to create. Inlet asks it again by itself, or check now.';
  if (mxHost === null) return 'The provider gives its MX record once it receives for this domain. Set up receiving.';
  if (mxFound === null) return 'The DNS did not answer yet, so nothing is known. It is asked again in a minute.';
  if (inPlace(row)) return null;
  const rest = others(row).map(({ host }) => host).join(', ');
  if (mxFound.some(({ host }) => host === mxHost)) return `The MX record is there, and mail goes to ${rest} as well, or first. Remove that record, or give it a higher number than the one of ${mxHost}.`;
  if (rest) return `The mail of ${name} goes to ${rest}${state === 'lost' ? ' now' : ''}, and not to ${mxHost}.`;
  return state === 'lost' ? `${name} no longer has an MX record, so its mail does not arrive. Create it again.` : `${name} has no MX record yet. Create it, and wait until it is known everywhere.`;
}

/** Whether what the provider said is of now: before the last set-up, which may have been another domain's, it was of something else. */
const isTold = ({ problemsReadAt, setUpAt }: Pick<EmailReceivingDomainRow, 'problemsReadAt' | 'setUpAt'>): boolean => problemsReadAt !== null && (setUpAt === null || problemsReadAt >= setUpAt);

/**
 * What `check` of each adapter may answer that only says that Inlet cannot tell, or is of something else: mail may arrive every day all the
 * same. Every other code keeps the mail away, one that is added later included, until it is written here. `receiving_permission` is here
 * for Amazon SES, whose credential may not look at the domain, and not for Resend, whose key then cannot fetch what was received.
 * `receiving_not_verified` is what Resend says until it has found the MX record: while there is none, that is no word on whether it takes the mail,
 * and whoever waited for it before creating the record would never create it.
 */
const DOUBTS: Record<string, readonly string[]> = { ses: ['receiving_permission', 'receipt_rule_stopped'], resend: ['webhook_events_missing'] };
export const stopsMail = (provider: string, { code }: Pick<Reason, 'code'>, state: EmailReceivingDomainRow['state']): boolean => !DOUBTS[provider]?.includes(code) && !(code === 'receiving_not_verified' && state !== 'found');

/** Whether the provider takes its mail, as it said last. Null: not known, or it has nothing against it but doubts. Its reasons are for who may open the email database. */
export const providerTakes = (row: Pick<EmailReceivingDomainRow, 'state' | 'problems' | 'problemsReadAt' | 'setUpAt'>, { provider }: Pick<EmailConnectionRow, 'provider'>): boolean | null =>
  !isTold(row) ? null : row.problems.length === 0 ? true : row.problems.some((one) => stopsMail(provider, one, row.state)) ? false : null;

export function receivingDomainView(row: EmailReceivingDomainRow, connection: Pick<EmailConnectionRow, 'provider'>) {
  const { name, zone, state, mxHost, mxPriority } = row;
  // Once ours is the one that is asked, another behind it is a choice of the team's.
  const replaces = state === 'found' ? [] : others(row);
  return {
    id: row.id,
    connectionId: row.connectionId,
    name,
    state,
    reason: reasonOf(row),
    record: mxHost === null ? null : { type: 'MX' as const, name, relativeName: relativeName(name, zone), value: mxHost, priority: mxPriority ?? 10 },
    found: row.mxFound,
    replaces,
    suggestedName: replaces.length > 0 && !name.startsWith('help.') ? `help.${name}` : null,
    ...(isTold(row) ? { problems: row.problems.map((one) => ({ ...one, stopsMail: stopsMail(connection.provider, one, state) })), problemsReadAt: row.problemsReadAt } : { problems: [], problemsReadAt: null }),
    providerTakes: providerTakes(row, connection),
    testConnection: isSimulated(connection),
    setUpAt: row.setUpAt,
    lastMailAt: row.lastMailAt,
    unknownMail: row.unknownMail,
    lastCheckAt: row.lastCheckAt,
    nextCheckAt: row.nextCheckAt,
    createdAt: row.createdAt,
  };
}

export async function listReceivingDomains(ctx: AppContext, databaseId: string) {
  const rows = await ctx.db.select({ row: emailReceivingDomains, provider: emailConnections.provider }).from(emailReceivingDomains).innerJoin(emailConnections, eq(emailConnections.id, emailReceivingDomains.connectionId)).where(eq(emailReceivingDomains.emailDatabaseId, databaseId)).orderBy(asc(emailReceivingDomains.name));
  return rows.map(({ row, provider }) => receivingDomainView(row, { provider }));
}

export async function readReceivingDomain(ctx: AppContext, databaseId: string, domainId: string) {
  const row = await findReceivingDomain(ctx.db, databaseId, domainId);
  const [connection] = await ctx.db.select({ provider: emailConnections.provider }).from(emailConnections).where(eq(emailConnections.id, row.connectionId));
  // It goes with its connection.
  if (!connection) throw notFound();
  return receivingDomainView(row, connection);
}

// --- One at a time at the provider ----------------------------------------------------------

const turns = new Map<string, Promise<unknown>>();
/**
 * What is set up and what is ended on one connection wait for each other: the settings of some providers, and the policies of others, hold all
 * of its domains, and the last of two at once would leave out what the first had just added. So `work` reads the connection itself.
 *
 * ponytail: within this process, of which a deployment has one. An advisory lock if there are ever two.
 */
async function inTurn<T>(connectionId: string, work: () => Promise<T>): Promise<T> {
  const run = (turns.get(connectionId) ?? Promise.resolve()).then(work, work);
  turns.set(connectionId, run);
  try {
    return await run;
  } finally {
    if (turns.get(connectionId) === run) turns.delete(connectionId);
  }
}

// --- Adding ------------------------------------------------------------------------------------

function operationsOf(ctx: AppContext, connection: EmailConnectionRow): ReceivingOperations | undefined {
  try {
    return clientOf(ctx, connection).receive;
  } catch (error) {
    if (error instanceof SecretUnreadableError) throw apiError('connection_not_ready', CREDENTIAL_UNREADABLE.message);
    throw error;
  }
}

/** Refused where nothing can be received. A connection that was last checked by an image that knew nothing of receiving is checked first. */
async function receivingOf(ctx: AppContext, databaseId: string, connectionId: string): Promise<{ connection: EmailConnectionRow; receive: ReceivingOperations }> {
  let connection = await findConnection(ctx.db, databaseId, connectionId);
  const receive = operationsOf(ctx, connection);
  if (!receive) throw apiError('validation_failed', `The provider of ${connection.name} receives no mail for Inlet. Name another connection.`, [{ path: 'connectionId', code: 'invalid', message: 'Choose another connection.' }]);
  if (capabilitiesOf(connection).receives === false) {
    await checkConnection(ctx, connectionId, { now: true });
    connection = await findConnection(ctx.db, databaseId, connectionId);
    if (capabilitiesOf(connection).receives === false) throw apiError('connection_not_ready', `${connection.name} cannot receive mail: its provider does not in this region or for this account, or did not answer. Use a connection that can.`);
  }
  return { connection, receive };
}

/** EM-247. Nothing changes at the provider yet: `setUpReceiving` does that. Adding one again looks at it again. */
export async function addReceivingDomain(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, input: { connectionId: string; domain: string }) {
  const { connection } = await receivingOf(ctx, database.id, input.connectionId);
  const simulated = isSimulated(connection);
  const name = readDomainName(input.domain, 'domain', simulated);
  if (simulated && !RESERVED_NAMES.test(name)) throw apiError('validation_failed', 'The test connection receives only for names that nobody owns: example.com, example.org and example.net, their subdomains, and names that end with .test, .example, .invalid or .localhost. Use one, such as help.example.com, or the connection of a mail provider.', [{ path: 'domain', code: 'invalid', message: 'Give a name such as help.example.com.' }]);
  const id = await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    await findConnection(tx, database.id, connection.id);
    const own = await tx.select({ id: emailReceivingDomains.id, name: emailReceivingDomains.name, connectionId: emailReceivingDomains.connectionId, connection: emailConnections.name }).from(emailReceivingDomains).innerJoin(emailConnections, eq(emailConnections.id, emailReceivingDomains.connectionId)).where(eq(emailReceivingDomains.emailDatabaseId, database.id));
    const known = own.find((one) => one.name === name);
    if (known?.connectionId === connection.id) return known.id;
    if (known) throw apiError('name_conflict', `${name} receives through ${known.connection} already. Delete it there first.`);
    if (own.length >= RECEIVING_DOMAINS_MAX) throw apiError('email_limit_reached', `An email database has at most ${RECEIVING_DOMAINS_MAX} receiving domains. Delete one that is not used.`);
    const [made] = await tx.insert(emailReceivingDomains).values({ id: newId('emailReceivingDomain'), emailDatabaseId: database.id, connectionId: connection.id, name }).onConflictDoNothing().returning({ id: emailReceivingDomains.id });
    // Whose it is, is not for this one's Admins.
    if (!made) throw apiError('name_conflict', `${name} is a receiving domain of this deployment already, and a domain has one owner. Choose another, such as a subdomain.`);
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'receiving_domain_added', principal, subjectId: made.id, details: { name, connectionId: connection.id } });
    return made.id;
  });
  await lookAt(ctx, id, { asked: true });
  return readReceivingDomain(ctx, database.id, id);
}

// --- Setting up ------------------------------------------------------------------------------------

/** EM-289, EM-297. Without `create`, what it would make. The other domains of the connection are set up again with it. */
export async function setUpReceiving(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, domainId: string, create: boolean) {
  const { connectionId } = await findReceivingDomain(ctx.db, database.id, domainId);
  /** `begun`: those alone that were marked. */
  const planned = async (receive: ReceivingOperations, begun = false) => {
    const { name } = await findReceivingDomain(ctx.db, database.id, domainId);
    const beside = await ctx.db.select({ name: emailReceivingDomains.name }).from(emailReceivingDomains).where(and(eq(emailReceivingDomains.connectionId, connectionId), ne(emailReceivingDomains.id, domainId), begun ? isNotNull(emailReceivingDomains.setUpBeganAt) : undefined)).orderBy(asc(emailReceivingDomains.name));
    return { name, all: [name, ...beside.map((one) => one.name)], setUp: receive.setUp(name, beside.map((one) => one.name)) };
  };
  if (!create) {
    const { receive } = await receivingOf(ctx, database.id, connectionId);
    const preview = await planned(receive).then(({ setUp }) => setUp.preview(callSignal())).catch(refusedByProvider);
    return { ...preview, created: false, domain: await readReceivingDomain(ctx, database.id, domainId) };
  }

  const made = await inTurn(connectionId, async () => {
    const { receive } = await receivingOf(ctx, database.id, connectionId);
    const now = new Date().toISOString();
    // Before anything is planned: whoever deletes one of them from here on reads that it began, and ends it after this turn; one that is gone already is not
    // read again below. And before the first call: mail may come from then on, and nobody knows its domain until the settings are stored. It began earlier where one was not finished, or what came during it was not asked for yet.
    await ctx.db.execute(sql`
      update email_receiving_domains set set_up_began_at = ${now}::timestamptz
      where connection_id = ${connectionId} and (set_up_began_at is null or (set_up_at >= set_up_began_at and set_up_at < (select mail_read_at from email_connections where id = ${connectionId})))`);
    const before: { kind: string; name: string }[] = [];
    const { name, all, result } = await planned(receive, true).then(async ({ setUp, ...plan }) => ({ ...plan, result: await setUp.run(AbortSignal.timeout(SET_UP_LIMIT_MS), (one) => before.push(one)) })).catch(async (error: unknown) => {
      // Refused before anything was made, nothing began: what is there is not Inlet's to end.
      if (error instanceof ProviderRefusal && before.length === 0) await ctx.db.execute(sql`update email_receiving_domains set set_up_began_at = null where connection_id = ${connectionId} and set_up_began_at = ${now}::timestamptz and set_up_at is null`);
      // Refused half-way: what was created stays there, and is named when the connection goes.
      if (before.length > 0) await ctx.db.transaction((tx) => storeSetUp(ctx, tx, database.id, connectionId, { resources: before }));
      return refusedByProvider(error);
    });
    await ctx.db.transaction(async (tx) => {
      await storeSetUp(ctx, tx, database.id, connectionId, result);
      const at = new Date();
      const done = await tx.update(emailReceivingDomains).set({ setUpAt: at, nextCheckAt: at, updatedAt: at }).where(and(eq(emailReceivingDomains.connectionId, connectionId), inArray(emailReceivingDomains.name, all))).returning({ id: emailReceivingDomains.id });
      // Deleted meanwhile, it is ended once this is over.
      if (done.some(({ id }) => id === domainId)) await recordEmailActivity(tx, { databaseId: database.id, kind: 'receiving_domain_set_up', principal, subjectId: domainId, details: { name, created: result.resources.map(({ kind }) => kind) } });
    });
    return result;
  });
  await checkConnection(ctx, connectionId, { now: true });
  await lookAt(ctx, domainId, { asked: true });
  return { resources: made.resources, template: null, warnings: made.warnings, created: true, domain: await readReceivingDomain(ctx, database.id, domainId) };
}

// --- Deleting ----------------------------------------------------------------------------------------

/** EM-247: refused while something uses it, which is named to who may open it, and counted otherwise. It is deleted whatever the provider then says, and the answer names what a person has to delete there. */
export async function deleteReceivingDomain(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, domainId: string) {
  const row = await ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    const found = await findReceivingDomain(tx, database.id, domainId, true);
    const linked = await tx.select().from(supportDatabases).where(sql`${supportDatabases.receivingDomainId} = ${domainId} or ${supportDatabases.id} in (select support_database_id from support_addresses where receiving_domain_id = ${domainId})`).orderBy(asc(supportDatabases.name));
    const mayOpen: typeof linked = [];
    for (const one of linked) if ((await supportDatabaseRoleOf(tx, principal, one)) !== null) mayOpen.push(one);
    const addresses = await tx.select({ address: supportAddresses.address }).from(supportAddresses).where(and(eq(supportAddresses.receivingDomainId, domainId), inArray(supportAddresses.supportDatabaseId, mayOpen.map(({ id }) => id)))).orderBy(asc(supportAddresses.address));
    const databases = mayOpen.filter(({ receivingDomainId }) => receivingDomainId === domainId);
    const others = linked.length - mayOpen.length;
    const users = [
      ...(addresses.length > 0 ? [`the support ${addresses.length === 1 ? 'address' : 'addresses'} ${addresses.map(({ address }) => address).join(', ')}`] : []),
      ...(databases.length > 0 ? [`the support ${databases.length === 1 ? 'database' : 'databases'} ${databases.map(({ name }) => name).join(', ')}, whose reply addresses are on it`] : []),
      ...(others > 0 ? [`${others} support ${others === 1 ? 'database' : 'databases'} that you cannot open`] : []),
    ];
    if (users.length > 0) throw apiError('sending_state_conflict', `${found.name} is used by ${users.join(' and by ')}. Have them use another domain, or unlink them, first.`);
    await tx.delete(emailReceivingDomains).where(eq(emailReceivingDomains.id, domainId));
    await forgetIncidents(tx, database.id, domainId);
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'receiving_domain_deleted', principal, subjectId: domainId, details: { name: found.name, connectionId: found.connectionId } });
    return found;
  });
  return { deleted: true as const, ...(await endAtProvider(ctx, row)) };
}

type Resource = { kind: string; name: string };
/** A preview writes `(your account number)` at the end of a name while the provider has not said it. */
const isNamed = (planned: string, made: string): boolean => (planned.endsWith(')') ? made.startsWith(planned.slice(0, planned.lastIndexOf('('))) : planned === made);
type End = {
  /** Its own, for a person to delete. */
  remainsAtProvider: Resource[];
  /** What the domains of a connection share, which is not deleted: mail may wait in it. */
  keptAtProvider: Resource[];
  /** The domains that go on using that. */
  keptFor: string[];
  /** `hand`: also by the template. Null: Inlet did not, and does not know whether somebody did. */
  setUpBy: 'inlet' | 'hand' | null;
  /** What goes on there all the same. */
  note: string | null;
  problem: string | null;
};
async function endAtProvider(ctx: AppContext, row: EmailReceivingDomainRow): Promise<End> {
  const { id, emailDatabaseId, connectionId, name, setUpBeganAt, foundAt } = row;
  // Seen to be right at the provider, it was made, whether or not its record was ever found.
  const setUpBy = setUpBeganAt !== null ? 'inlet' : foundAt !== null || (isTold(row) && row.problems.length === 0) ? 'hand' : null;
  return inTurn(connectionId, async () => {
    const end: End = { remainsAtProvider: [], keptAtProvider: [], keptFor: [], setUpBy, note: null, problem: null };
    // By hand, or never: what is there may serve another application, and is a person's to delete.
    if (setUpBy === null) return end;
    try {
      end.keptFor = (await ctx.db.select({ name: emailReceivingDomains.name }).from(emailReceivingDomains).where(eq(emailReceivingDomains.connectionId, connectionId)).orderBy(asc(emailReceivingDomains.name))).map((one) => one.name);
      const connection = await findConnection(ctx.db, emailDatabaseId, connectionId);
      const receive = clientOf(ctx, connection).receive;
      if (!receive) return end;
      const down = receive.tearDown(name);
      end.note = down.note ?? null;
      const own = (await down.preview(callSignal())).resources;
      end.remainsAtProvider = own;
      // What it cannot name, as in a region that no longer receives, does not keep the rest from ending.
      const all = await (async () => (await receive.setUp(name, []).preview(callSignal())).resources)().catch(() => []);
      const shared = all.filter((one) => !own.some((mine) => mine.kind === one.kind && mine.name === one.name));
      // A preview says after a comma when it makes something, and then nobody knows whether it did; what Inlet made is in the connection.
      end.keptAtProvider = setUpBy === 'hand' ? shared.filter(({ kind }) => !kind.includes(',')) : connection.providerResources.filter((made) => shared.some((one) => isNamed(one.name, made.name) && one.kind.split(',')[0] === made.kind));
      if (setUpBy === 'hand') return end;
      const { resources, left, settings } = await down.run(AbortSignal.timeout(SET_UP_LIMIT_MS));
      await ctx.db.transaction((tx) => storeSetUp(ctx, tx, emailDatabaseId, connectionId, { settings, gone: resources }));
      return { ...end, remainsAtProvider: left };
    } catch (error) {
      ctx.log.warn({ error: errorName(error), domainId: id }, 'receiving could not be ended at a mail provider');
      return { ...end, problem: error instanceof ProviderRefusal ? `The provider refused: ${error.message}` : 'The provider did not say that it stopped receiving for this domain. Look there, and delete what is left.' };
    }
  });
}

// --- Checking ------------------------------------------------------------------------------------------

/** On demand. `looked`: whether anything was asked, or the last look is so recent that it stands. */
export async function checkReceivingDomain(ctx: AppContext, database: EmailDatabaseRow, domainId: string) {
  const row = await findReceivingDomain(ctx.db, database.id, domainId);
  const recent = (at: Date | null) => at !== null && Date.now() - at.getTime() <= ASKED_AGAIN_MS;
  // The worker may just have asked DNS alone, which is no answer to a person who has put something right at the provider.
  const looked = !recent(row.lastCheckAt) || !recent(row.problemsReadAt);
  if (looked) await lookAt(ctx, domainId, { asked: true });
  return { ...(await readReceivingDomain(ctx, database.id, domainId)), looked };
}

/** What the provider said. Null: nothing was learnt, or it was not asked. */
type Told = { mx: { host: string; priority: number } | null; problems: Reason[] | null };

/** Answers whether the provider said something, or was not asked. `silent`: it has just not answered for another domain. */
async function lookAt(ctx: AppContext, domainId: string, { asked, silent = false }: { asked: boolean; silent?: boolean }): Promise<boolean> {
  const [found] = await ctx.db.select({ row: emailReceivingDomains, connection: emailConnections }).from(emailReceivingDomains).innerJoin(emailConnections, eq(emailConnections.id, emailReceivingDomains.connectionId)).where(eq(emailReceivingDomains.id, domainId));
  if (!found) return true;
  const { row, connection } = found;
  const since = new Date();
  const simulated = isSimulated(connection);
  // First: some providers look at the record only when they are asked, and are asked for nothing before it is there (`check`).
  const dns = simulated ? { records: null, zone: null } : await mailRecordsOf(row.name);
  // While the record is not there, each minute asks DNS alone, but for a provider that never answered, or not since the set-up or since the settings of the
  // connection changed, or had something against the domain a while ago.
  const old = isTold(row) ? row.problemsReadAt! < connection.updatedAt || (row.problems.length > 0 && since.getTime() - row.problemsReadAt!.getTime() > PROBLEMS_OLD_MS) : true;
  const worth = asked || row.state === 'found' || inPlace({ mxHost: row.mxHost, mxFound: dns.records }) === true || (row.mxHost === null && row.setUpAt !== null) || old;
  const told: Told = worth && !silent ? await askProvider(ctx, connection, row) : { mx: null, problems: null };
  // The test connection takes any domain (EM-202).
  const records = simulated && told.mx ? [told.mx] : dns.records;
  await ctx.db.transaction((tx) => write(tx, row, since, { ...told, records, zone: dns.zone, worth }));
  return !worth || silent || told.problems !== null;
}

async function askProvider(ctx: AppContext, connection: EmailConnectionRow, { id, name }: EmailReceivingDomainRow): Promise<Told> {
  const told: Told = { mx: null, problems: null };
  try {
    const { receive } = clientOf(ctx, connection);
    if (!receive) return told;
    told.mx = await receive.mx(name, callSignal()).catch((error: unknown) => {
      // It gives none before the set-up.
      if (error instanceof ProviderRefusal) return null;
      throw error;
    });
    told.problems = await receive.check(name, callSignal());
  } catch (error) {
    ctx.log.warn({ error: errorName(error), domainId: id }, 'a mail provider did not say how a receiving domain is');
  }
  return told;
}

async function write(tx: Db, { id, emailDatabaseId }: EmailReceivingDomainRow, since: Date, { mx, problems, records, zone, worth }: Told & { records: { host: string; priority: number }[] | null; zone: string | null; worth: boolean }): Promise<void> {
  await lockEmailDatabase(tx, emailDatabaseId);
  const [row] = await tx.select().from(emailReceivingDomains).where(eq(emailReceivingDomains.id, id)).for('no key update');
  // A check that began later has answered already.
  if (!row || (row.lastCheckAt !== null && row.lastCheckAt > since)) return;
  const now = new Date();
  const next = { ...row, mxHost: mx?.host ?? row.mxHost, mxPriority: mx?.priority ?? row.mxPriority, mxFound: records ?? row.mxFound, zone: zone ?? row.zone, lastCheckAt: now, updatedAt: now };
  // Of an answer of now: what is only remembered says nothing new.
  const placed = records === null ? null : inPlace(next);
  if (placed) Object.assign(next, { state: 'found', foundAt: row.foundAt ?? now, lastFoundAt: now });
  else if (placed === false && row.state === 'found') next.state = 'lost';

  if (placed) await receivingDomainRecovered(tx, row, 'record');
  else if (next.state === 'lost' && row.state === 'found') await receivingDomainProblem(tx, row, 'record', { code: 'mx_lost', message: reasonOf(next) ?? 'Look at its MX record.' });
  if (problems !== null) {
    // One that has had a fault from the start is being set up by whoever reads it, or lacks a right to look.
    const wasRight = row.foundAt !== null && row.problemsReadAt !== null && row.problems.length === 0;
    if (problems.length === 0) await receivingDomainRecovered(tx, row, 'provider');
    else if (wasRight) await receivingDomainProblem(tx, row, 'provider', problems[0]!);
    // As of when it was asked: a set-up may have ended meanwhile.
    Object.assign(next, { problems, problemsReadAt: since });
  }

  /** A minute at first, longer as time goes by, and hourly at last. */
  const sooner = (moment: Date) => Math.min(HOURLY_S, Math.max(MINUTE_S, Math.round((now.getTime() - moment.getTime()) / 1_000)));
  const wait =
    // Before a set-up, only that changes it, once the provider was heard; after one, it did not say.
    next.mxHost === null ? (row.setUpAt !== null ? sooner(row.setUpAt) : next.problemsReadAt === null ? sooner(row.createdAt) : DAILY_S)
    : placed === false ? MINUTE_S
    : placed === null ? (next.state === 'found' ? HOURLY_S : MINUTE_S)
    // A provider that looks for the record itself finds it some minutes after us: soon at first, and then hourly.
    : next.problems.length > 0 || (worth && problems === null) ? sooner(next.foundAt!)
    : DAILY_S;
  next.nextCheckAt = new Date(now.getTime() + 1_000 * wait);
  const { id: _id, unknownMail: _unknown, lastMailAt: _last, setUpAt: _setUp, setUpBeganAt: _began, ...set } = next;
  await tx.update(emailReceivingDomains).set(set).where(eq(emailReceivingDomains.id, id));
}

/** The worker's pass: every minute until the record is found, and daily afterwards (EM-247). One after the other for a connection. */
export async function checkDueReceivingDomains(ctx: AppContext, stopping: () => boolean = () => false): Promise<number> {
  const due = await ctx.db.select({ id: emailReceivingDomains.id, connectionId: emailReceivingDomains.connectionId }).from(emailReceivingDomains).where(sql`${emailReceivingDomains.nextCheckAt} <= now()`).orderBy(asc(emailReceivingDomains.nextCheckAt)).limit(50);
  await Promise.all([...grouped(due, ({ connectionId }) => connectionId).values()].map(async (domains) => {
    let silent = false;
    for (const { id } of domains) {
      if (stopping()) return;
      const answered = await lookAt(ctx, id, { asked: false, silent }).catch((error: unknown) => ctx.log.error({ err: error, domainId: id }, 'a receiving domain could not be checked'));
      if (answered === false) silent = true;
    }
  }));
  return due.length;
}
