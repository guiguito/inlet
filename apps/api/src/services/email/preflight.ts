import { and, eq, ne } from 'drizzle-orm';
import { completeLanguages, groupSizes, utmOf, warmupLeft, type CheckStatus, type Content, type ContentCheck, type MessageKind, type SendingDraft, type SendingVersion, type Variants } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { emailDomains, emailWarmups, type EmailDatabaseRow } from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { countAudience, type AudienceCount } from './audience.js';
import { gateOf } from './connection-state.js';
import { checkEmailContent, checkEmailVariants, readIn, STREAM_OF_KIND, variantsOf } from './content.js';
import { today } from './days.js';
import { quotaLeft } from './delivery.js';
import { chooseSender, streamConnection } from './messages.js';
import { bulkObstacles, capabilitiesOf, isSimulated } from './provider-clients.js';
import { statusOf } from './domain-inspection.js';
import { emailPublicUrl, readersCanOpen } from './public-url.js';
import { campaignOf, problemsOf, type SendingRow } from './sending-states.js';

/**
 * Pre-flight (EM-440): the rows about how a message would leave, before the content rows of
 * `checkEmailContent`. Of an issue or a campaign, with its audience (`preflightSending`): on request, when it is
 * scheduled or sent, and again when it starts.
 */

export const DELIVERY_CHECKS = ['connection', 'public_address', 'domain', 'sender'] as const;
type DeliveryCheck = { check: (typeof DELIVERY_CHECKS)[number]; status: CheckStatus; findings: { status: 'warning' | 'failure'; message: string }[] };

export type PreflightInput = { content: Content; kind: MessageKind; senderId?: string | undefined; senderName?: string | null | undefined; brandId?: string | undefined; values?: 'any' | readonly string[] | undefined; /** How many people it is for, when known: decides on quota and DMARC. */ recipients?: number | undefined; /** EM-617: version B of a test. */ variants?: Variants | undefined; /** How many of them have each language, to say who has no edition, or no part in a test. */ readers?: Readonly<Record<string, number>> | undefined; /** EM-606. */ linkParams?: Readonly<Record<string, string>> | undefined };

/** EM-243. */
const DMARC_NEEDED_FROM = 1_000;

export async function preflight(ctx: AppContext, database: EmailDatabaseRow, input: PreflightInput): Promise<{ sendable: boolean; checks: (DeliveryCheck | ContentCheck)[] }> {
  const { kind, recipients } = input;
  const bulk = kind === 'marketing' || kind === 'service';
  const found = new Map<DeliveryCheck['check'], DeliveryCheck['findings']>(DELIVERY_CHECKS.map((check) => [check, []]));
  const add = (check: DeliveryCheck['check'], status: 'warning' | 'failure', message: string) => found.get(check)!.push({ status, message });

  const via = await streamConnection(ctx.db, database.id, STREAM_OF_KIND[kind]);
  const { connection } = via;
  const record = capabilitiesOf(connection);
  const simulated = isSimulated(connection);
  if (connection.state === 'paused' || connection.state === 'failing') {
    add('connection', gateOf(connection) === 'closed' && (bulk || connection.pausedUntil === null) ? 'failure' : 'warning', `${connection.name} is ${connection.state}. ${connection.stateReasons[0]?.message ?? 'Check it in Connections.'}`);
  }
  if (connection.state === 'limited') for (const { message } of connection.stateReasons) add('connection', 'warning', message);
  if (bulk) for (const { message } of bulkObstacles(record)) add('connection', 'failure', message);
  if (simulated) add('connection', 'warning', 'This leaves through the test connection: every message is accepted and none is delivered.');
  const left = quotaLeft(connection, record, bulk);
  if (left < (recipients ?? 1)) add('connection', 'warning', `${left.toLocaleString('en-US')} messages are left today on ${connection.name}. The rest waits until the quota renews.`);

  // Only messages with links of Inlet's own depend on it.
  if (bulk && !readersCanOpen(emailPublicUrl(ctx, database, '/'))) {
    add('public_address', simulated ? 'warning' : 'failure', `The public address of this deployment, ${emailPublicUrl(ctx, database, '')}, is not an https address readers can open, so unsubscribe links would not work. Set INLET_PUBLIC_URL, or a link domain.`);
  }
  // In use for want of another that readers can open (`link-domain.ts`).
  if (bulk && database.linkDomainVerifiedAt !== null && database.linkDomainProblem !== null) add('public_address', simulated ? 'warning' : 'failure', `Links lead to ${database.linkDomain}, which does not answer as this deployment, so unsubscribe links do not work now. ${database.linkDomainProblem}`);

  const sender = await chooseSender(ctx.db, database.id, input.senderId, via);
  if (!simulated) {
    const [domain] = await ctx.db.select().from(emailDomains).where(and(eq(emailDomains.connectionId, connection.id), eq(emailDomains.name, sender.fromDomain)));
    if (domain?.state !== 'verified') add('domain', bulk ? 'failure' : 'warning', `${sender.fromDomain} is not verified on ${connection.name}. Create its DNS records, then check it.`);
    else if (domain.pausedAt !== null) add('domain', bulk ? 'failure' : 'warning', `Sending from ${sender.fromDomain} is paused. ${domain.pauseReason ?? ''}`.trim());
    if (bulk && record.tracking.offFor?.includes(sender.fromDomain) === false) add('domain', 'failure', `Inlet has not seen yet that the provider does not track opens and clicks on ${sender.fromDomain}. Check ${connection.name} again.`);
    if (domain && domain.bulkPausedAt !== null) add('domain', bulk ? 'failure' : 'warning', `${bulk ? `Marketing and service messages from ${sender.fromDomain} wait` : `Some receivers refuse mail from ${sender.fromDomain}`}. ${domain.bulkPauseReason ?? ''}`.trim());
    // What the last check read in public DNS. Until one has, or when a lookup failed, nothing is claimed.
    const dmarc = domain?.dnsFindings ? statusOf(domain.dnsFindings, 'dmarc') : null;
    if (dmarc === 'fail') add('domain', bulk && (recipients ?? 0) >= DMARC_NEEDED_FROM ? 'failure' : 'warning', `The DMARC record of ${sender.fromDomain} cannot be used, as if there were none. Its page says why.`);
    if (dmarc === 'missing') add('domain', bulk && (recipients ?? 0) >= DMARC_NEEDED_FROM ? 'failure' : 'warning', `${sender.fromDomain} has no DMARC record, which mailbox providers ask of whoever writes to many people.`);
  }
  if (sender.postalAddress === null && bulk) add('sender', kind === 'marketing' ? 'failure' : 'warning', `The sender ${sender.label} has no postal address${kind === 'marketing' ? ', which the law of many countries requires in marketing messages' : ''}. Add one.`);

  const using = { kind, senderId: sender.id, senderName: input.senderName, brandId: input.brandId, values: input.values, linkParams: input.linkParams };
  const content = input.variants
    ? await checkEmailVariants(ctx, ctx.db, database, input.content, input.variants, using, input.readers)
    : await checkEmailContent(ctx, ctx.db, database, input.content, using, input.readers);
  const delivery = DELIVERY_CHECKS.map((check): DeliveryCheck => {
    const findings = found.get(check)!;
    return { check, status: findings.some(({ status }) => status === 'failure') ? 'failure' : findings.length > 0 ? 'warning' : 'pass', findings };
  });
  return { sendable: content.sendable && delivery.every(({ status }) => status !== 'failure'), checks: [...delivery, ...content.checks] };
}

// --- Of an issue or a campaign ---------------------------------------------------

type Finding = { status: 'warning' | 'failure'; message: string; language?: string };
type Check = { check: DeliveryCheck['check'] | ContentCheck['check'] | 'audience'; status: CheckStatus; findings: (Finding | ContentCheck['findings'][number])[] };
export type SendingPreflight = { sendable: boolean; checks: Check[]; /** EM-151: the number to confirm. Null when it cannot be counted. */ recipients: number | null; /** Null when it cannot be counted, or was drawn already. */ audience: AudienceCount | null };

const worst = (findings: readonly { status: string }[]): CheckStatus => (findings.some(({ status }) => status === 'failure') ? 'failure' : findings.length > 0 ? 'warning' : 'pass');
const people = (n: number, one = 'person', many = 'people'): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** EM-440, what is said of who is left out. Those held out are chosen, and `not_subscribed` cannot be of its own list. */
const LEFT_OUT: Partial<Record<keyof AudienceCount['leftOut'], (n: number) => string>> = {
  suppressed: (n) => `${people(n, 'person is', 'people are')} suppressed and will not receive it.`,
  marketing_paused: (n) => `${people(n, 'person has', 'people have')} paused marketing messages and will not receive it.`,
  frequency_cap: (n) => `${people(n, 'person has', 'people have')} received as many messages as the frequency cap allows, and will be skipped unless it lets them receive another by their turn.`,
};

/**
 * EM-440 on every edition and version of `draft`, what is written (`withNewsletter`) or the version, with the number of people it is for, which
 * decides on the quota and DMARC. One already drawn is given `left`, those who are still to receive it, and is not counted again (EM-604). `at`: when it is to leave, if not now.
 * What the draft names that has gone is a failure to read, not an error.
 */
export async function preflightSending(ctx: AppContext, own: EmailDatabaseRow, sending: Pick<SendingRow, 'id' | 'key' | 'slug' | 'followsId' | 'followsWhat'>, draft: SendingVersion, { left, at = null }: { left?: number | undefined; at?: Date | null } = {}): Promise<SendingPreflight> {
  const database = readIn(own, draft);
  let audience: AudienceCount | null = null;
  const findings: Finding[] = [];
  if (left === undefined) {
    try {
      audience = await countAudience(ctx, database, draft, sending, at);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      findings.push(...problemsOf(error, 'audience').map(({ message }): Finding => ({ status: 'failure', message })));
    }
  }
  if (audience?.recipients === 0) findings.push({ status: 'failure', message: 'Nobody would receive this now.' });
  for (const [reason, say] of Object.entries(LEFT_OUT)) {
    const n = audience?.leftOut[reason as keyof AudienceCount['leftOut']] ?? 0;
    if (n > 0) findings.push({ status: 'warning', message: say(n) });
  }

  findings.push(...ruleFindings(database, draft, audience));

  const recipients = left ?? audience?.recipients;
  const readers = audience && Object.fromEntries(audience.languages.map(({ language, people: n }) => [language, n]));
  let checks: Check[];
  try {
    const found = await preflight(ctx, database, {
      content: draft.content, kind: draft.stream, senderId: draft.senderId ?? undefined, senderName: draft.senderName, brandId: draft.brandId ?? undefined, recipients: recipients || undefined,
      variants: variantsOf(draft.content, draft.test), readers: readers ?? undefined, linkParams: utmOf(draft.links, campaignOf(sending)),
    });
    checks = found.checks;
  } catch (error) {
    // A sender or a brand that has gone, or the sample sender away from its connection.
    if (!(error instanceof ApiError)) throw error;
    const failures = problemsOf(error, 'sender').map(({ message }): Finding => ({ status: 'failure', message }));
    checks = [{ check: 'sender', status: 'failure', findings: failures }];
  }

  const empty = Object.entries(audience?.emptyValues ?? {}).map(([tag, n]): Finding => ({ status: 'warning', language: database.defaultLanguage, message: `${people(n, 'person has', 'people have')} nothing for {{${tag}}}. Write what they read instead: {{${tag} | "…"}}.` }));
  checks = checks.map((one) => (one.check === 'tags' && empty.length > 0 ? { ...one, status: worst([...one.findings, ...empty]), findings: [...one.findings, ...empty] } : one));
  const room = recipients ? await roomToday(ctx, database, draft) : null;
  if (room !== null && recipients! > room) findings.push({ status: 'warning', message: `The warm-up of its domain lets ${people(room, 'message', 'messages')} leave today. The rest follows as it goes on.` });
  checks.push({ check: 'audience', status: worst(findings), findings });
  return { sendable: checks.every(({ status }) => status !== 'failure'), checks, recipients: recipients ?? null, audience };
}

/** Below it a comparison shows only its counts (Email Campaigns A.3), so no rule could tell. */
const TRACKED_NEEDED = 30;

/** EM-618: a rule that could never decide. Once people are drawn (`audience` null) its number was looked at, and the rest cannot change. */
function ruleFindings(database: EmailDatabaseRow, { test, content, goal, tracking, holdoutPercent }: SendingDraft, audience: AudienceCount | null): Finding[] {
  if (test === null || test.choose === 'person') return [];
  if (test.choose.by === 'goal') return goal === null ? [{ status: 'failure', message: 'The winner is chosen by goal, and there is no goal. Set one, or choose the winner another way.' }] : [];
  if (audience === null) return [];
  const [inA, inB] = [completeLanguages(content), completeLanguages(variantsOf(content, test)!.b)];
  const [all, able] = [audience.languages, audience.languages.filter(({ edition }) => inA.includes(edition) && inB.includes(edition))];
  const sum = (from: typeof all, of: (one: (typeof all)[number]) => number) => from.reduce((n, one) => n + of(one), 0);
  const canTakePart = sum(able, ({ people: n }) => n);
  const { a, b } = groupSizes(sum(all, ({ people: n }) => n), { holdoutPercent, sharePercent: test.sharePercent, splitPercent: test.splitPercent, canTakePart: canTakePart * (1 - holdoutPercent / 100) });
  const individually = database.trackClicks === 'individual' && (tracking?.clicks ?? 'individual') === 'individual';
  const expected = individually && canTakePart > 0 ? Math.floor((Math.min(a, b) * sum(able, ({ language }) => audience.agreed[language] ?? 0)) / canTakePart) : 0;
  if (expected >= TRACKED_NEEDED) return [];
  return [{ status: 'failure', message: `A rule by clicks counts only people tracked individually, and needs ${TRACKED_NEEDED} of them for each version. ${expected === 0 ? 'Nobody is tracked individually here' : `About ${expected} are expected`}. Test on more people, or choose the winner yourself or by goal.` }];
}

/** What a warm-up plan still lets leave today from the domain of its sender, or null without one. Read alone: the queue decides (EM-266). */
async function roomToday(ctx: AppContext, database: EmailDatabaseRow, draft: SendingDraft): Promise<number | null> {
  const via = await streamConnection(ctx.db, database.id, draft.stream);
  const sender = await chooseSender(ctx.db, database.id, draft.senderId ?? undefined, via).catch(() => null);
  if (!sender) return null;
  const [found] = await ctx.db.select({ plan: emailWarmups }).from(emailWarmups).innerJoin(emailDomains, eq(emailDomains.id, emailWarmups.domainId)).where(and(eq(emailDomains.connectionId, via.connection.id), eq(emailDomains.name, sender.fromDomain), ne(emailWarmups.state, 'ended')));
  if (!found || found.plan.advisory) return null;
  return warmupLeft({ ...found.plan, daySent: found.plan.dayDate === today(database, ctx.now()) ? found.plan.daySent : 0 });
}
