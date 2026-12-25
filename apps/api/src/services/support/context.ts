import { and, arrayOverlaps, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { normalizeUuid } from '@inlet/shared/analytics-core';
import { normalizeAddress } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { analyticsDatabases, configDatabases, crashReports, submissions, supportConversations, supportCrashLinks, supportParticipants, type AnalyticsDatabaseRow, type SupportConversationRow, type SupportDatabaseRow, type SupportParticipantRow } from '../../db/schema.js';
import { ApiError, apiError } from '../../lib/errors.js';
import { listAccessibleAnalyticsDatabaseIds, listAccessibleConfigDatabaseIds, type Principal } from '../access.js';
import { localDay } from '../analytics-derive.js';
import { knownProfile, profileEvents, type KnownProfile, type ProfileSubject } from '../analytics-profiles.js';
import { BESIDE_SLOTS_MS, besideTheSlots } from '../analytics-query.js';
import { previewActive, type PreviewedParameter } from '../config-preview.js';
import { emailOfPerson } from '../email/contacts-read.js';
import { idsCarried, linkedCrashGroups, linkedSubmissions, readableDatabases, type IdentitySet, type LinkKind } from '../identity-links.js';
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
export type Asked = { country?: string | undefined; gone: AbortSignal };

const SHOWN = 20;
const WEEK_MS = 7 * 86_400_000;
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
 * crash report or submission that the reader can read, a verified user ID or a vouched address in any other conversation of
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
  const [crashes, sent, talks] = await Promise.all([
    idsCarried(ctx, crashReports, readable.crash, ids, { userId }),
    idsCarried(ctx, submissions, readable.feedback, ids, { userId }),
    ctx.db
      .selectDistinct({ installationId: p.installationId, sessionIds: p.sessionIds })
      .from(p)
      // The address is asked where no user ID is proven: one person may have changed theirs.
      .where(and(eq(p.supportDatabaseId, requester.supportDatabaseId), ne(p.conversationId, requester.conversationId), carries, sql`case when ${p.userId} is not null and ${p.userIdVerified} then ${p.userId} is distinct from ${userId} when ${p.emailCertainty} <> 'claimed' then lower(${p.email}) is distinct from lower(${email}) else false end`)),
  ]);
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

/** SU-101. */
export async function crashesPart(ctx: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string) {
  const requester = await requesterOf(ctx, database.id, conversationId);
  const readable = await readableDatabases(ctx, principal, database.projectId);
  const l = supportCrashLinks;
  const [{ items }, claimed, links] = await Promise.all([
    linkedCrashGroups(ctx, readable.crash, idsOf(requester), SHOWN),
    claimedIn(ctx, crashReports, readable, requester),
    ctx.db.select({ groupId: l.crashGroupId }).from(l).where(eq(l.conversationId, requester.conversationId)),
  ]);
  const linked = new Set(links.map(({ groupId }) => groupId));
  return { part: 'crashes' as const, claimed, items: proven(requester, items).map((item) => ({ ...item, linked: linked.has(item.groupId) })) };
}

/** SU-101. */
export async function submissionsPart(ctx: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string) {
  const requester = await requesterOf(ctx, database.id, conversationId);
  const readable = await readableDatabases(ctx, principal, database.projectId);
  const [{ items }, claimed] = await Promise.all([linkedSubmissions(ctx, readable.feedback, idsOf(requester), SHOWN), claimedIn(ctx, submissions, readable, requester)]);
  return { part: 'submissions' as const, claimed, items: proven(requester, items) };
}

type OtherConversation = Pick<SupportConversationRow, 'id' | 'number' | 'subject' | 'state' | 'lastEntryAt'> & { foundBy: FoundBy[] };

/**
 * SU-100: their others in this support database. By a user ID that is verified on both sides, or somebody who claims it would be
 * shown as its owner, or its owner as them. By their device, which its secret proves. By an address whatever its certainty:
 * as sure as the less sure of the two.
 */
export async function conversationsPart(ctx: AppContext, _principal: Principal, database: SupportDatabaseRow, conversationId: string): Promise<Part<'conversations', OtherConversation>> {
  const { conversationId: own, userId, userIdVerified, deviceId, email, emailCertainty } = await requesterOf(ctx, database.id, conversationId);
  const user = userId !== null && userIdVerified ? sql`(${p.userId} = ${userId} and ${p.userIdVerified})` : null;
  const device = deviceId === null ? null : eq(p.deviceId, deviceId);
  const address = email === null ? null : sql`lower(${p.email}) = lower(${email})`;
  const ways = [user, device, address].filter((way) => way !== null);
  // Nothing to look for is nobody, and never everybody.
  if (ways.length === 0) return { part: 'conversations', claimed: [], items: [] };

  // Whichever participant has it: a merge leaves those of the other conversation, who are the same person.
  const any = (way: SQL | null) => (way ? sql<boolean>`coalesce(bool_or(${way}), false)` : sql<boolean>`false`);
  const rows = await ctx.db
    .select({ id: c.id, number: c.number, subject: c.subject, state: c.state, lastEntryAt: c.lastEntryAt, user: any(user), device: any(device), address: any(address), vouched: any(address && sql`(${address} and ${p.emailCertainty} = 'vouched')`) })
    .from(p)
    .innerJoin(c, eq(c.id, p.conversationId))
    .where(and(eq(p.supportDatabaseId, database.id), or(...ways), ne(c.id, own), isNull(c.mergedInto), isNull(c.filteredReason)))
    .groupBy(c.id)
    .orderBy(desc(c.lastEntryAt), desc(c.id))
    .limit(SHOWN);
  const items = rows.map(({ user: byUser, device: byDevice, address: byAddress, vouched, ...row }) => ({
    ...row,
    foundBy: [
      ...(byUser ? [{ kind: 'user', proof: 'verified' } as const] : []),
      ...(byDevice ? [{ kind: 'device', proof: 'verified' } as const] : []),
      ...(byAddress ? [{ kind: 'address', proof: vouched && emailCertainty === 'vouched' ? 'vouched' : 'claimed' } as const] : []),
    ],
  }));
  return { part: 'conversations', claimed: emailCertainty === 'claimed' && items.some(({ foundBy }) => foundBy.every(({ kind }) => kind === 'address')) ? ['address'] : [], items };
}

// --- Usage, from the event store ------------------------------------------------------------------

type UsageEvent = { name: string; at: string };
type Usage = { id: string; name: string; answer: 'ok' | 'unavailable'; profile: KnownProfile | null; events: UsageEvent[]; by: LinkKind[] };

/** The event store is down, slow or busy. Anything else is a defect, and is not told as an outage. */
const NO_ANSWER: ReadonlySet<string> = new Set(['analytics_unavailable', 'analytics_busy', 'query_limit_exceeded']);

/**
 * One analytics database: the first of the subjects that it knows, and what that one did last. It has a second for all of it.
 * When that is over, or the reader has gone, the connection is closed, on which ClickHouse cancels the statement.
 */
async function usageIn(ctx: AppContext, principal: Principal, database: AnalyticsDatabaseRow, subjects: ProfileSubject[], before: Date | undefined, gone: AbortSignal): Promise<Usage> {
  const { id, name } = database;
  const nothing = { id, name, profile: null, events: [], by: [] };
  const signal = AbortSignal.any([AbortSignal.timeout(BESIDE_SLOTS_MS), gone]);
  const run = besideTheSlots(id);
  try {
    for (const subject of subjects) {
      const profile = await knownProfile(ctx, database, principal, subject, signal, run);
      if (!profile) continue;
      const read = async (from?: string) => (await profileEvents(ctx, database, principal, subject, { from, before, limit: SHOWN }, signal, run)).events;
      // Of the week they were last here, and of all that is kept only when that has too few: the store has a partition for each week.
      const until = Math.min(before?.getTime() ?? Infinity, profile.lastSeen === null ? Infinity : Date.parse(profile.lastSeen), Date.now());
      const latest = await read(localDay(until - WEEK_MS, database.timezone));
      const events = latest.length === SHOWN ? latest : await read();
      return { id, name, answer: 'ok', profile, events: events.map((event) => ({ name: event.name, at: event.time })), by: ['userId' in subject ? 'user' : 'installation'] };
    }
    return { ...nothing, answer: 'ok' };
  } catch (error) {
    if ((signal.aborted && error === signal.reason) || (error instanceof ApiError && NO_ANSWER.has(error.code))) return { ...nothing, answer: 'unavailable' };
    throw error;
  }
}

/**
 * SU-101. A profile is of a user ID or of an installation, and each database shows one: what a proven and a claimed ID found is
 * never one list. That of the proven user ID; else that of the application they write from; else that of the ID they claim.
 */
export async function usagePart(ctx: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string, { gone }: Asked) {
  const requester = await requesterOf(ctx, database.id, conversationId);
  const { userId, userIdVerified } = requester;
  const installationId = normalizeUuid(requester.installationId ?? '');
  const user = userId === null ? [] : [{ userId }];
  const installation = installationId === null ? [] : [{ installationId }];
  const subjects = userIdVerified ? [...user, ...installation] : [...installation, ...user];
  const [ids, { lastPersonAt }] = await Promise.all([listAccessibleAnalyticsDatabaseIds(ctx.db, principal), carriedBy(ctx, requester)]);
  const databases = await ctx.db
    .select()
    .from(analyticsDatabases)
    .where(and(eq(analyticsDatabases.projectId, database.projectId), inArray(analyticsDatabases.id, ids)))
    .orderBy(asc(analyticsDatabases.name), asc(analyticsDatabases.id));
  const [found, others] = await Promise.all([Promise.all(databases.map((one) => usageIn(ctx, principal, one, subjects, lastPersonAt ?? undefined, gone))), somebodyElses(ctx, principal, database, requester)]);
  const by = (kind: LinkKind) => found.some((one) => one.by.includes(kind));
  return {
    part: 'usage' as const,
    claimed: [...(by('user') && !userIdVerified ? (['user'] as const) : []), ...(by('installation') && others.installationIds.length > 0 ? (['installation'] as const) : [])],
    databases: proven(requester, found),
  };
}

// --- Email ----------------------------------------------------------------------------------------

/** SU-101. As in `conversationsPart`, an address they typed is warned of when nothing surer found the same. */
export async function emailPart(ctx: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string) {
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
export async function configPart(ctx: AppContext, principal: Principal, database: SupportDatabaseRow, conversationId: string, { country }: Asked) {
  const requester = await requesterOf(ctx, database.id, conversationId);
  const [ids, { latestContext, firstContext, attributes }, others] = await Promise.all([listAccessibleConfigDatabaseIds(ctx.db, principal), carriedBy(ctx, requester), somebodyElses(ctx, principal, database, requester)]);
  const databases = await ctx.db
    .select()
    .from(configDatabases)
    .where(and(eq(configDatabases.projectId, database.projectId), inArray(configDatabases.id, ids), isNotNull(configDatabases.activeVersionNumber)))
    .orderBy(asc(configDatabases.name), asc(configDatabases.id));
  const { platform, os, app, locale, sdk } = latestContext ?? firstContext ?? {};
  const { userId, installationId } = requester;
  const received = (without: { userId?: undefined; installationId?: undefined } = {}) =>
    Promise.all(
      databases.map(async (one): Promise<Received> => {
        const { version, parameters } = await previewActive(ctx, one, { platform, os, app, locale, sdk, attributes, userId, installationId, country, ...without });
        return { id: one.id, name: one.name, version: version!, parameters: parameters.flatMap(({ differs, ...parameter }) => (differs ? [parameter] : [])) };
      }),
    );
  const computedAt = new Date();
  const answer = await received();
  const decides = async (without: Parameters<typeof received>[0]) => JSON.stringify(await received(without)) !== JSON.stringify(answer);
  const byUser = userId !== null && !requester.userIdVerified && (await decides({ userId: undefined }));
  const byInstallation = others.installationIds.length > 0 && (await decides({ installationId: undefined }));
  return { part: 'config' as const, claimed: [...(byUser ? (['user'] as const) : []), ...(byInstallation ? (['installation'] as const) : [])], country: country ?? null, computedAt, databases: answer };
}
