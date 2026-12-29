import { and, arrayOverlaps, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { normalizeUuid } from '@inlet/shared/analytics-core';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { analyticsDatabases, configDatabases, crashReports, submissions, supportConversations, supportCrashLinks, supportParticipants, type AnalyticsDatabaseRow, type SupportConversationRow, type SupportDatabaseRow, type SupportParticipantRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { listAccessibleAnalyticsDatabaseIds, listAccessibleConfigDatabaseIds, type Principal } from '../access.js';
import { eventNames, knownProfile, olderEvents, type KnownEvent, type KnownProfile, type ProfileSubject } from '../analytics-profiles.js';
import { BESIDE_SLOTS_MS, besideTheSlots } from '../analytics-query.js';
import { versionApart } from '../config-delivery.js';
import { previewActive, type PreviewedParameter } from '../config-preview.js';
import { emailOfPerson } from '../email/contacts-read.js';
import { idsCarried, linkedCrashGroups, linkedSubmissions, readableDatabases, type IdentitySet, type LinkKind } from '../identity-links.js';
import { placesFor, withinLimit, type Places } from './beside.js';
import { linksOf } from './links.js';
import { submissionsOf } from './submissions.js';
import { findConversation } from './replies.js';

/**
 * What else Inlet knows of the person of a conversation (SU-100, SU-101), in parts that are each asked for apart, so that a slow
 * one delays no other. Read when it is shown, by the rights of the reader, and never kept: a database they cannot read is left
 * out before anything is looked for, so that no count and no limit tells of it.
 *
 * Asked with the IDs of the requester alone. Another participant may be somebody else.
 *
 * **What is warned of (SU-103).** Every item says how it was found, and how sure that is. `claimed` is for the warning at the
 * head: what this person only claims, and that found something in the part, on its page or not. A user ID that is not verified
 * is always named. An installation or a session is only what the application said (SU-035), and naming each would put the
 * warning above everybody who has no account, until nobody reads it: it is named once anything the reader can read carries
 * it with somebody else's identity (`ofSomebodyElse`), as when a stranger sends an installation ID that is not theirs.
 */

export type FoundBy = { kind: 'user' | 'installation' | 'session' | 'address' | 'device'; proof: 'verified' | 'vouched' | 'claimed' };
type Part<Name extends string, Item> = { part: Name; claimed: FoundBy['kind'][]; items: Item[] };

/** What a request adds: a country for the config preview, and the signal that its reader has gone. */
export type Asked = { country?: string | undefined; gone?: AbortSignal };

/**
 * For a part as a whole. Several seconds, since a slow answer is one: 300,000 reports of one installation take half of one. A
 * query under way when it is over has as long again, and then PostgreSQL ends it.
 */
const PART_MS = 5_000;
/**
 * One place for each part, for the whole server: what one part waits for never holds another, as the email while crash reports
 * hang. Of the four that read crash reports, to show them or to know what to warn of, each holds its own at most.
 */
const PLACES = { links: placesFor(1), conversations: placesFor(1), crashes: placesFor(1), submissions: placesFor(1), usage: placesFor(1), email: placesFor(1), config: placesFor(1) };
type Read = <T>(work: (ctx: AppContext) => Promise<T>) => Promise<T>;

/**
 * A part, or `support_busy`. All it asks of PostgreSQL goes through `read`: in a place, in one transaction with a limit, one query
 * after the other. The context it is given has no other way to the database, and asks nothing more once the time is over or the
 * reader has left. What waits for something else, as the event store, does so outside.
 */
const inParts = <T>(ctx: AppContext, places: Places, gone: AbortSignal | undefined, work: (read: Read) => Promise<T>): Promise<T> =>
  withinLimit(ctx, { ms: PART_MS, gone, late: 'This part of the context could not be read in time. What it holds is not known: try again in a moment.' }, (among) => {
    const inPlace = among(places);
    return work((queries) =>
      inPlace((tx, goOn) =>
        queries({
          ...ctx,
          get db() {
            goOn();
            return tx;
          },
        }),
      ),
    );
  });

const SHOWN = 20;
const c = supportConversations;
const p = supportParticipants;

/** Of the conversation that an ID leads to (SU-017). The caller has checked that they may read it. */
async function requesterOf(ctx: AppContext, databaseId: string, conversationId: string): Promise<SupportParticipantRow> {
  const id = await findConversation(ctx.db, databaseId, conversationId);
  const [row] = await ctx.db.select().from(p).where(and(eq(p.conversationId, id), eq(p.isRequester, true)));
  // Deleted or merged between the two.
  if (!row) throw apiError('conversation_not_found', 'That conversation does not exist.');
  return row;
}

/** What the conversation carries beside them. */
async function carriedBy(ctx: AppContext, { conversationId }: SupportParticipantRow) {
  const [row] = await ctx.db.select({ lastPersonAt: c.lastPersonAt, firstContext: c.firstContext, latestContext: c.latestContext, attributes: c.attributes }).from(c).where(eq(c.id, conversationId));
  if (!row) throw apiError('conversation_not_found', 'That conversation does not exist.');
  return row;
}

const idsOf = ({ userId, installationId, sessionIds }: SupportParticipantRow): IdentitySet => ({
  userIds: userId === null ? [] : [userId],
  installationIds: installationId === null ? [] : [installationId],
  sessionIds,
});

/**
 * Of the installation and the sessions, those that are known with another identity than the one proven here: a user ID in any
 * crash report or submission that the reader can read, a verified user ID, or a vouched or verified address, in any other conversation of
 * this support database. It is of the ID and not of what a part shows: Zoe's crashes name her, her submission may not, and
 * whoever sends her installation ID is shown both.
 */
async function ofSomebodyElse(ctx: AppContext, readable: Awaited<ReturnType<typeof readableDatabases>>, requester: SupportParticipantRow): Promise<{ installationIds: string[]; sessionIds: string[] }> {
  const { installationId, sessionIds, emailCertainty } = requester;
  if (installationId === null && sessionIds.length === 0) return { installationIds: [], sessionIds: [] };
  const userId = requester.userIdVerified ? requester.userId : null;
  const email = emailCertainty === 'claimed' ? null : requester.email;
  const ids = { ...idsOf(requester), userIds: [] };
  const carries = or(...(installationId === null ? [] : [eq(p.installationId, installationId)]), ...(sessionIds.length === 0 ? [] : [arrayOverlaps(p.sessionIds, sessionIds)]));
  const crashes = await idsCarried(ctx, crashReports, readable.crash, ids, { userId });
  const sent = await idsCarried(ctx, submissions, readable.feedback, ids, { userId });
  const talks = await ctx.db
    .selectDistinct({ installationId: p.installationId, sessionIds: p.sessionIds })
    .from(p)
    // The address is asked where no user ID is proven: one person may have changed theirs.
    .where(and(eq(p.supportDatabaseId, requester.supportDatabaseId), ne(p.conversationId, requester.conversationId), carries, sql`case when ${p.userId} is not null and ${p.userIdVerified} then ${p.userId} is distinct from ${userId} when ${p.emailCertainty} <> 'claimed' then lower(${p.email}) is distinct from lower(${email}) else false end`));
  const known = new Set([...crashes.installationIds, ...crashes.sessionIds, ...sent.installationIds, ...sent.sessionIds, ...talks.flatMap((talk) => [talk.installationId, ...talk.sessionIds])]);
  return { installationIds: ids.installationIds.filter((id) => known.has(id)), sessionIds: sessionIds.filter((id) => known.has(id)) };
}

/** The same for a part that has no use of those databases itself. */
const somebodyElses = async (ctx: AppContext, principal: Principal, database: SupportDatabaseRow, requester: SupportParticipantRow) => ofSomebodyElse(ctx, await readableDatabases(ctx, principal, database.projectId), requester);

/** What the head of a part warns of: of what is claimed, that which found something there. */
async function claimedIn(ctx: AppContext, table: typeof crashReports | typeof submissions, readable: Awaited<ReturnType<typeof readableDatabases>>, requester: SupportParticipantRow): Promise<LinkKind[]> {
  const claimed = { ...(await ofSomebodyElse(ctx, readable, requester)), userIds: requester.userIdVerified ? [] : idsOf(requester).userIds };
  const found = await idsCarried(ctx, table, table === crashReports ? readable.crash : readable.feedback, claimed);
  return [...(found.userIds.length > 0 ? (['user'] as const) : []), ...(found.installationIds.length > 0 ? (['installation'] as const) : []), ...(found.sessionIds.length > 0 ? (['session'] as const) : [])];
}

/** How each was found, and how sure that is. */
const proven = <T extends { by: LinkKind[] }>({ userIdVerified }: SupportParticipantRow, items: T[]) =>
  items.map((item) => ({ ...item, by: item.by.map((kind): FoundBy => ({ kind, proof: kind === 'user' && userIdVerified ? 'verified' : 'claimed' })) }));

/** SU-072: the crash groups it is linked to, which the panel asks for with its parts. */
export const linksPart = (ctx: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string, { gone }: Asked = {}) =>
  inParts(ctx, PLACES.links, gone, (read) => read(async (within) => linksOf(within, principal, await findConversation(within.db, database.id, conversationId))));

/** SU-101. */
export const crashesPart = (all: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string, { gone }: Asked = {}) =>
  inParts(all, PLACES.crashes, gone, (read) =>
    read(async (ctx) => {
      const requester = await requesterOf(ctx, database.id, conversationId);
      const readable = await readableDatabases(ctx, principal, database.projectId);
      const l = supportCrashLinks;
      const { items } = await linkedCrashGroups(ctx, readable.crash, idsOf(requester), SHOWN);
      const claimed = await claimedIn(ctx, crashReports, readable, requester);
      const links = await ctx.db.select({ groupId: l.crashGroupId }).from(l).where(eq(l.conversationId, requester.conversationId));
      const linked = new Set(links.map(({ groupId }) => groupId));
      return { part: 'crashes' as const, claimed, items: proven(requester, items).map((item) => ({ ...item, linked: linked.has(item.groupId) })) };
    }),
  );

/** SU-101, and SU-010: those it was opened from, here and not with the links, which must be read while the submissions cannot be. */
export const submissionsPart = (all: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string, { gone }: Asked = {}) =>
  inParts(all, PLACES.submissions, gone, (read) =>
    read(async (ctx) => {
      const requester = await requesterOf(ctx, database.id, conversationId);
      const readable = await readableDatabases(ctx, principal, database.projectId);
      const { items } = await linkedSubmissions(ctx, readable.feedback, idsOf(requester), SHOWN);
      return { part: 'submissions' as const, claimed: await claimedIn(ctx, submissions, readable, requester), items: proven(requester, items), openedFrom: await submissionsOf(ctx, principal, requester.conversationId) };
    }),
  );

type OtherConversation = Pick<SupportConversationRow, 'id' | 'number' | 'subject' | 'state' | 'lastEntryAt'> & { foundBy: FoundBy[] };

/**
 * SU-100: their others in this support database. By a user ID that is verified on both sides, or somebody who claims it would be
 * shown as its owner, or its owner as them. By their device, which its secret proves. By an address whatever its certainty:
 * as sure as the less sure of the two.
 */
export const conversationsPart = (ctx: AppContext, _principal: Principal, database: SupportDatabaseRow, conversationId: string, { gone }: Asked = {}) =>
  inParts(ctx, PLACES.conversations, gone, (read) => read((within) => othersOf(within, database, conversationId)));

async function othersOf(ctx: AppContext, database: SupportDatabaseRow, conversationId: string): Promise<Part<'conversations', OtherConversation>> {
  const { conversationId: own, userId, userIdVerified, deviceId, email, emailCertainty } = await requesterOf(ctx, database.id, conversationId);
  const user = userId !== null && userIdVerified ? sql`(${p.userId} = ${userId} and ${p.userIdVerified})` : null;
  const device = deviceId === null ? null : eq(p.deviceId, deviceId);
  const address = email === null ? null : sql`lower(${p.email}) = lower(${email})`;
  const ways = [user, device, address].filter((way) => way !== null);
  // Nothing to look for is nobody, and never everybody.
  if (ways.length === 0) return { part: 'conversations', claimed: [], items: [] };

  // Whichever participant has it: a merge leaves those of the other conversation, who are the same person. Not whom a member added.
  const any = (way: SQL | null) => (way ? sql<boolean>`coalesce(bool_or(${way}), false)` : sql<boolean>`false`);
  const rows = await ctx.db
    .select({ id: c.id, number: c.number, subject: c.subject, state: c.state, lastEntryAt: c.lastEntryAt, user: any(user), device: any(device), address: any(address), vouched: any(address && sql`(${address} and ${p.emailCertainty} <> 'claimed')`), proven: any(address && sql`(${address} and ${p.emailCertainty} = 'verified')`) })
    .from(p)
    .innerJoin(c, eq(c.id, p.conversationId))
    .where(and(eq(p.supportDatabaseId, database.id), or(...ways), ne(c.id, own), isNull(p.addedAt), isNull(c.mergedInto), isNull(c.filteredReason)))
    .groupBy(c.id)
    .orderBy(desc(c.lastEntryAt), desc(c.id))
    .limit(SHOWN);
  const items = rows.map(({ user: byUser, device: byDevice, address: byAddress, vouched, proven, ...row }) => ({
    ...row,
    foundBy: [
      ...(byUser ? [{ kind: 'user', proof: 'verified' } as const] : []),
      ...(byDevice ? [{ kind: 'device', proof: 'verified' } as const] : []),
      ...(byAddress ? [{ kind: 'address', proof: proven && emailCertainty === 'verified' ? 'verified' : vouched && emailCertainty !== 'claimed' ? 'vouched' : 'claimed' } as const] : []),
    ],
  }));
  return { part: 'conversations', claimed: emailCertainty === 'claimed' && items.some(({ foundBy }) => foundBy.every(({ kind }) => kind === 'address')) ? ['address'] : [], items };
}

// --- Usage, from the event store ------------------------------------------------------------------

/** `partial`: the profile and the events of the week they were last here, and no answer about the older ones. */
type Usage = { database: AnalyticsDatabaseRow; answer: 'ok' | 'partial' | 'unavailable'; profile: KnownProfile | null; events: KnownEvent[]; by: LinkKind[] };

/** The event store is down, slow or busy. Anything else is a defect, and is not told as an outage. */
const NO_ANSWER: ReadonlySet<string> = new Set(['analytics_unavailable', 'analytics_busy', 'query_limit_exceeded']);

/**
 * One analytics database: the first of the subjects that it knows, and what that one did last. It has a second for all of it.
 * When that is over, or the reader has gone, the connection is closed, on which ClickHouse cancels the statement. What it had
 * answered by then is kept.
 */
async function usageIn(ctx: AppContext, principal: Principal, database: AnalyticsDatabaseRow, subjects: ProfileSubject[], before: Date, gone: AbortSignal | undefined): Promise<Usage> {
  const second = AbortSignal.timeout(BESIDE_SLOTS_MS);
  const signal = gone ? AbortSignal.any([second, gone]) : second;
  const run = besideTheSlots(database.id);
  const usage: Usage = { database, answer: 'unavailable', profile: null, events: [], by: [] };
  try {
    const known = await knownProfile(ctx, database, principal, subjects, before, SHOWN, signal, run);
    if (known) {
      const { subject, profile, events, from } = known;
      Object.assign(usage, { answer: 'partial', profile, events, by: ['userId' in subject ? 'user' : 'installation'] });
      const missing = SHOWN - events.length;
      if (missing > 0) usage.events = [...events, ...(await olderEvents(ctx, database, principal, subject, from, before, missing, signal, run))];
    }
    return { ...usage, answer: 'ok' };
  } catch (error) {
    if ((signal.aborted && error === signal.reason) || (error instanceof ApiError && NO_ANSWER.has(error.code))) return usage;
    throw error;
  }
}

/**
 * SU-101. A profile is of a user ID or of an installation, and each database shows one: what a proven and a claimed ID found is
 * never one list. That of the proven user ID; else that of the application they write from; else that of the ID they claim.
 *
 * It warns of an installation as the other parts do, and also when the profile it leads to has a user ID that is not proven here
 * (ruling B-R7): that is on the screen already. The other parts do not ask the event store, which may not answer.
 */
export const usagePart = (all: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string, { gone }: Asked = {}) =>
  inParts(all, PLACES.usage, gone, async (read) => {
    const { requester, databases, before, others } = await read(async (ctx) => {
      const requester = await requesterOf(ctx, database.id, conversationId);
      const { lastPersonAt } = await carriedBy(ctx, requester);
      const databases = await ctx.db
        .select()
        .from(analyticsDatabases)
        .where(and(eq(analyticsDatabases.projectId, database.projectId), inArray(analyticsDatabases.id, await listAccessibleAnalyticsDatabaseIds(ctx.db, principal))))
        .orderBy(asc(analyticsDatabases.name), asc(analyticsDatabases.id));
      return { requester, databases, before: lastPersonAt ?? new Date(), others: databases.length === 0 ? null : await somebodyElses(ctx, principal, database, requester) };
    });
    const { userId, userIdVerified } = requester;
    const installationId = normalizeUuid(requester.installationId ?? '');
    const user = userId === null ? [] : [{ userId }];
    const installation = installationId === null ? [] : [{ installationId }];
    const subjects = userIdVerified ? [...user, ...installation] : [...installation, ...user];
    // Without a connection of PostgreSQL, but for what is left out of every read of a database, which the server asks once.
    const found = await Promise.all(databases.map((one) => usageIn(all, principal, one, subjects, before, gone)));
    const shown = !found.some(({ events }) => events.length > 0)
      ? found.map((one) => ({ ...one, events: [] }))
      : await read(async (ctx) => {
          const named = [];
          for (const one of found) {
            const names = await eventNames(ctx, one.database, one.events.map(({ nameId }) => nameId));
            named.push({ ...one, events: one.events.map(({ nameId, at, screen }) => {
              const name = names.get(nameId) ?? '';
              // The one param shown (journey 5.2). Of another event it may be anything.
              return { name, at, screen: name === 'screen_viewed' ? screen : null };
            }) });
          }
          return named;
        });
    const by = (kind: LinkKind) => found.filter((one) => one.by.includes(kind));
    const proved = userIdVerified ? userId : null;
    const another = by('installation').some(({ profile }) => profile!.userId !== null && profile!.userId !== proved);
    return {
      part: 'usage' as const,
      claimed: [...(by('user').length > 0 && !userIdVerified ? (['user'] as const) : []), ...(another || (by('installation').length > 0 && others!.installationIds.length > 0) ? (['installation'] as const) : [])],
      databases: proven(requester, shown.map(({ database: { id, name }, ...one }) => ({ id, name, ...one }))),
    };
  });

// --- Email ----------------------------------------------------------------------------------------

/** SU-101. As in `conversationsPart`, an address they typed is warned of when nothing surer found the same. */
export const emailPart = (ctx: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string, { gone }: Asked = {}) =>
  inParts(ctx, PLACES.email, gone, (read) => read((within) => emailOf(within, principal, database, conversationId)));

async function emailOf(ctx: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string) {
  const { userId, userIdVerified, email, emailCertainty } = await requesterOf(ctx, database.id, conversationId);
  const found = await emailOfPerson(ctx, principal, database.projectId, { userId, address: email === null ? null : normalizeAddress(email) }, userIdVerified ? ['user', 'address'] : ['address', 'user']);
  const databases = found.map((one) => ({
    ...one,
    by: one.by.map((kind): FoundBy => ({ kind, proof: kind === 'address' ? emailCertainty! : userIdVerified ? 'verified' : 'claimed' })),
  }));
  const byUser = !userIdVerified && databases.some(({ by }) => by.some(({ kind }) => kind === 'user'));
  const byAddress = databases.some(({ by }) => by.some(({ kind }) => kind === 'address') && by.every(({ proof }) => proof === 'claimed'));
  return { part: 'email' as const, claimed: [...(byUser ? (['user'] as const) : []), ...(byAddress ? (['address'] as const) : [])], databases };
}

// --- What their app receives ----------------------------------------------------------------------

type Received = { id: string; name: string; version: number; parameters: Omit<PreviewedParameter, 'differs'>[] };

/**
 * SU-102: the active version of each config database, for what the conversation carries, and of it what is not the default. The
 * context was written by a client: only the fields named here are taken, and `previewActive` reads them as a fetch would. A country
 * is the reader's or none. Of the IDs that are not surely theirs, the head names those without which the answer is another.
 */
export const configPart = (all: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string, { country, gone }: Asked = {}) =>
  inParts(all, PLACES.config, gone, async (read) => {
    const { requester, carried, databases, others } = await read(async (ctx) => {
      const requester = await requesterOf(ctx, database.id, conversationId);
      const carried = await carriedBy(ctx, requester);
      const rows = await ctx.db
        .select()
        .from(configDatabases)
        .where(and(eq(configDatabases.projectId, database.projectId), inArray(configDatabases.id, await listAccessibleConfigDatabaseIds(ctx.db, principal)), isNotNull(configDatabases.activeVersionNumber)))
        .orderBy(asc(configDatabases.name), asc(configDatabases.id));
      const databases = [];
      for (const row of rows) {
        const version = await versionApart(ctx.db, row.id, row.activeVersionNumber!);
        // Deleted between the two.
        if (version) databases.push({ row, version });
      }
      return { requester, carried, databases, others: databases.length === 0 ? null : await somebodyElses(ctx, principal, database, requester) };
    });
    const { platform, os, app, locale, sdk } = carried.latestContext ?? carried.firstContext ?? {};
    const { attributes } = carried;
    const { userId, installationId } = requester;
    const received = (without: { userId?: undefined; installationId?: undefined } = {}) =>
      Promise.all(
        databases.map(async ({ row, version: held }): Promise<Received> => {
          const { version, parameters } = await previewActive(all, row, { platform, os, app, locale, sdk, attributes, userId, installationId, country, ...without }, held);
          return { id: row.id, name: row.name, version: version!, parameters: parameters.flatMap(({ differs, ...parameter }) => (differs ? [parameter] : [])) };
        }),
      );
    const computedAt = new Date();
    const answer = await received();
    const decides = async (without: Parameters<typeof received>[0]) => JSON.stringify(await received(without)) !== JSON.stringify(answer);
    const byUser = userId !== null && !requester.userIdVerified && (await decides({ userId: undefined }));
    const byInstallation = others !== null && others.installationIds.length > 0 && (await decides({ installationId: undefined }));
    return { part: 'config' as const, claimed: [...(byUser ? (['user'] as const) : []), ...(byInstallation ? (['installation'] as const) : [])], country: country ?? null, computedAt, databases: answer };
  });
