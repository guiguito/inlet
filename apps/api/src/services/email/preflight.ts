import { and, eq } from 'drizzle-orm';
import type { CheckStatus, Content, ContentCheck, MessageKind, Variants } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { emailDomains, type EmailDatabaseRow } from '../../db/schema.js';
import { gateOf } from './connection-state.js';
import { checkEmailContent, checkEmailVariants, STREAM_OF_KIND } from './content.js';
import { quotaLeft } from './delivery.js';
import { chooseSender, streamConnection } from './messages.js';
import { bulkObstacles, capabilitiesOf, isSimulated } from './provider-clients.js';
import { statusOf } from './domain-inspection.js';
import { emailPublicUrl, readersCanOpen } from './public-url.js';

/**
 * Pre-flight (EM-440): the rows about how a message would leave, before the content rows of
 * `checkEmailContent`. Release 11 adds the audience, and calls it when a sending is scheduled and again
 * when it starts.
 */

export const DELIVERY_CHECKS = ['connection', 'public_address', 'domain', 'sender'] as const;
type DeliveryCheck = { check: (typeof DELIVERY_CHECKS)[number]; status: CheckStatus; findings: { status: 'warning' | 'failure'; message: string }[] };

export type PreflightInput = { content: Content; kind: MessageKind; senderId?: string | undefined; brandId?: string | undefined; values?: 'any' | readonly string[] | undefined; /** How many people it is for, when known: decides on quota and DMARC. */ recipients?: number | undefined; /** EM-617: version B of a test. */ variants?: Variants | undefined; /** How many of them have each language, to say who has no edition, or no part in a test. */ readers?: Readonly<Record<string, number>> | undefined; /** EM-606. */ linkParams?: Readonly<Record<string, string>> | undefined };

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

  const using = { kind, senderId: sender.id, brandId: input.brandId, values: input.values, linkParams: input.linkParams };
  const content = input.variants
    ? await checkEmailVariants(ctx, ctx.db, database, input.content, input.variants, using, input.readers)
    : await checkEmailContent(ctx, ctx.db, database, input.content, using, input.readers);
  const delivery = DELIVERY_CHECKS.map((check): DeliveryCheck => {
    const findings = found.get(check)!;
    return { check, status: findings.some(({ status }) => status === 'failure') ? 'failure' : findings.length > 0 ? 'warning' : 'pass', findings };
  });
  return { sendable: content.sendable && delivery.every(({ status }) => status !== 'failure'), checks: [...delivery, ...content.checks] };
}
