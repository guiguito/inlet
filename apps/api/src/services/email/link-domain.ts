import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { formatList } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { emailDatabases, emailIncidents, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { readBounded } from '../notifications.js';
import { recordEmailActivity } from './activity.js';
import { forgetIncidents, linkDomainProblem, linkDomainRecovered, linkDomainSubject } from './notices.js';
import { errorName } from './provider-clients.js';
import { emailPublicUrl, ownAddress, readersCanOpen } from './public-url.js';
import { grouped } from './suppressions.js';

/**
 * The link domain of an email database (EM-246): a host of the operator's list that serves its links, pages and images. It is
 * used once this deployment was found behind it, over HTTPS. Links already sent keep the host they were sent with.
 *
 * It is looked at again each day. When it stops answering as this deployment, the links of new messages lead to the deployment's own address until it
 * is back, since an unsubscribe link that leads nowhere is the worst of all; where readers cannot open that address they stay on the link
 * domain, and work once it is back. A batch sent again keeps the host it was first sent with (EM-222).
 */

/** What the proxy must bring here from a link domain, with every method: links and pages of messages, their files, and newsletters. */
export const LINK_PATHS = ['/e/', '/m/', '/n/'] as const;
const PATHS = formatList(LINK_PATHS, 'en');
export const CHALLENGE_PATH = '/e/host/';
/** Tests point `originOf` at a server of their own. */
export const linkDomainChecks = { originOf: (domain: string): string => `https://${domain}`, timeoutMs: 8_000, againMs: 20_000 };

const DAILY_S = 24 * 3_600;
const [FIRST_AGAIN_S, LAST_AGAIN_S] = [60, 3_600];

// --- The proof ----------------------------------------------------------------------------

/** Of this deployment alone, under a key made for nothing else, with the host the question arrived at: a proxy that hides it is found out. */
const proofOf = (ctx: AppContext, nonce: string, host: string): string => {
  const key = createHmac('sha256', ctx.env.INLET_SESSION_SECRET).update('email link domain').digest();
  return createHmac('sha256', key).update(`${nonce} ${host}`).digest('base64url');
};
export const answerChallenge = (ctx: AppContext, nonce: string, host: string) => ({ host, proof: proofOf(ctx, nonce, host) });

const isProof = (ctx: AppContext, nonce: string, host: string, given: string): boolean => {
  const [a, b] = [Buffer.from(given), Buffer.from(proofOf(ctx, nonce, host))];
  return a.length === b.length && timingSafeEqual(a, b);
};

/** Null when the host leads here; else what is wrong, for whoever runs the proxy. */
async function problemOf(ctx: AppContext, domain: string): Promise<string | null> {
  const nonce = randomBytes(24).toString('base64url');
  let response: Response;
  let text: string;
  try {
    // The operator listed the host, the path is fixed, and a redirect is not followed: it would prove nothing of this host.
    response = await fetch(`${linkDomainChecks.originOf(domain)}${CHALLENGE_PATH}${nonce}`, { redirect: 'manual', signal: AbortSignal.timeout(linkDomainChecks.timeoutMs) });
    text = await readBounded(response, 2_000);
  } catch (error) {
    ctx.log.info({ error: errorName(error), domain }, 'a link domain did not answer');
    if ((error as { name?: string }).name === 'TimeoutError') return `${domain} did not answer in ${linkDomainChecks.timeoutMs / 1_000} seconds.`;
    const code = String((error as { cause?: { code?: unknown } }).cause?.code ?? '');
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `${domain} leads nowhere yet. Create its DNS record, and wait until it is known everywhere.`;
    if (/CERT|SSL|TLS|ALTNAME|VERIFY/.test(code)) return `${domain} has no certificate a browser accepts (${code}). The proxy must have one for this name.`;
    return `${domain} could not be reached over HTTPS${code ? ` (${code})` : ''}.`;
  }
  if (response.status >= 300 && response.status < 400) return `${domain} answers with a redirect. The proxy must bring ${PATHS} to Inlet itself.`;
  let answer: { host?: unknown; proof?: unknown } = {};
  try {
    answer = (JSON.parse(text) as typeof answer | null) ?? {};
  } catch {
    // Not Inlet's answer.
  }
  const { host, proof } = answer;
  if (response.status !== 200 || typeof host !== 'string' || typeof proof !== 'string' || !isProof(ctx, nonce, host, proof)) return `Something other than this deployment answers at ${domain} (HTTP ${response.status}). The proxy must bring ${PATHS} to Inlet, without a sign-in or a bot check.`;
  if (host !== domain) return `${domain} leads here, but the proxy says that the request was for ${host}. It must pass on the Host header, or the interface would answer on ${domain} too.`;
  return null;
}

// --- Choosing and checking --------------------------------------------------------------------

type LinkColumns = Pick<EmailDatabaseRow, 'id' | 'linkDomain' | 'linkDomainVerifiedAt' | 'linkDomainCheckedAt' | 'linkDomainNextCheckAt' | 'linkDomainProblem'>;

export function linkDomainView(ctx: AppContext, database: LinkColumns) {
  const { linkDomain: domain, linkDomainVerifiedAt: verifiedAt, linkDomainCheckedAt: checkedAt, linkDomainNextCheckAt: nextCheckAt, linkDomainProblem: problem } = database;
  const target = new URL(ctx.env.INLET_PUBLIC_URL).hostname;
  const listed = domain !== null && ctx.env.linkDomains.includes(domain);
  return {
    domain,
    choices: ctx.env.linkDomains,
    inUse: listed && verifiedAt !== null,
    /** Where links lead now. */
    address: emailPublicUrl(ctx, database, ''),
    verifiedAt,
    checkedAt,
    nextCheckAt: listed ? nextCheckAt : null,
    problem: domain !== null && !listed ? `The operator of this deployment no longer lists ${domain} in INLET_EMAIL_LINK_DOMAINS, so links lead to ${target} again.` : problem,
    dnsRecord: domain === null ? null : { type: 'CNAME', name: domain, value: target },
    proxy: domain === null ? null : { host: domain, paths: [...LINK_PATHS], methods: ['GET', 'HEAD', 'POST'], note: 'Over HTTPS, with a certificate for this name. Pass on the Host header, put no sign-in and no bot check before these paths, and leave /e/ out of caches and access logs. A CNAME serves when both names lead to the same proxy; otherwise point the name at the proxy that has it.' },
  };
}

/** EM-246, 7.2: a signed-in Admin, which the route has checked. Another host is used from its first good check on; `null` goes back to the deployment's own. */
export async function chooseLinkDomain(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, domain: string | null) {
  if (domain !== null && !ctx.env.linkDomains.includes(domain)) {
    throw apiError('validation_failed', ctx.env.linkDomains.length === 0 ? 'The operator of this deployment lists no link domain (INLET_EMAIL_LINK_DOMAINS).' : `Choose one of ${ctx.env.linkDomains.join(', ')}: the operator’s proxy serves those.`, [{ path: 'domain', code: 'invalid', message: 'Choose one the operator lists.' }]);
  }
  const chosen = await ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(emailDatabases).where(eq(emailDatabases.id, database.id)).for('no key update');
    if (!row) throw apiError('email_database_not_found', 'That email database does not exist.');
    if (row.linkDomain === domain) return row;
    const set = { linkDomain: domain, linkDomainVerifiedAt: null, linkDomainCheckedAt: null, linkDomainNextCheckAt: null, linkDomainProblem: null };
    await tx.update(emailDatabases).set({ ...set, updatedAt: new Date() }).where(eq(emailDatabases.id, database.id));
    await forgetIncidents(tx, database.id, linkDomainSubject);
    await recordEmailActivity(tx, { databaseId: database.id, kind: 'link_domain_changed', principal, details: { before: row.linkDomain, after: domain } });
    return { ...row, ...set };
  });
  return domain === null ? linkDomainView(ctx, chosen) : checkLinkDomain(ctx, chosen);
}

/** On demand. */
export async function checkLinkDomain(ctx: AppContext, database: LinkColumns) {
  const { id, linkDomain: domain } = database;
  if (domain === null) throw apiError('validation_failed', 'This email database has no link domain. Choose one first.');
  if (!ctx.env.linkDomains.includes(domain)) return linkDomainView(ctx, database);
  const row = await write(ctx, id, domain, await problemOf(ctx, domain));
  if (!row) throw apiError('stale_revision', 'The link domain was changed meanwhile. Read it again.');
  return linkDomainView(ctx, row);
}

/** What a check found, for one email database. `since`: when the worker began it, whose answer gives way to that of a person who asked later. Null when it says nothing of the row as it is. */
async function write(ctx: AppContext, databaseId: string, domain: string, problem: string | null, since?: Date): Promise<EmailDatabaseRow | null> {
  return ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(emailDatabases).where(and(eq(emailDatabases.id, databaseId), eq(emailDatabases.linkDomain, domain))).for('no key update');
    if (!row || (since && row.linkDomainCheckedAt !== null && row.linkDomainCheckedAt > since)) return null;
    const now = new Date();
    // What separated the last two, doubled; a person who asks has just changed something.
    const waited = since && row.linkDomainProblem !== null && row.linkDomainNextCheckAt && row.linkDomainCheckedAt ? (row.linkDomainNextCheckAt.getTime() - row.linkDomainCheckedAt.getTime()) / 1_000 : 0;
    const nextInS = problem === null ? DAILY_S : Math.min(LAST_AGAIN_S, Math.max(FIRST_AGAIN_S, Math.round(2 * waited)));
    const elsewhere = readersCanOpen(ownAddress(ctx));
    if (problem === null) await linkDomainRecovered(tx, databaseId, domain);
    else if (row.linkDomainVerifiedAt !== null) await linkDomainProblem(tx, databaseId, domain, problem, elsewhere ? new URL(ownAddress(ctx)).host : null);
    const [written] = await tx
      .update(emailDatabases)
      .set({ linkDomainCheckedAt: now, linkDomainNextCheckAt: new Date(now.getTime() + 1_000 * nextInS), linkDomainProblem: problem, linkDomainVerifiedAt: problem === null ? (row.linkDomainVerifiedAt ?? now) : elsewhere ? null : row.linkDomainVerifiedAt })
      .where(eq(emailDatabases.id, databaseId))
      .returning();
    return written!;
  });
}

/** The worker's pass. A host is asked once for all the email databases that use it. */
export async function checkDueLinkDomains(ctx: AppContext, stopping: () => boolean = () => false): Promise<number> {
  const { linkDomains } = ctx.env;
  const listed = sql`any(${sql.param(linkDomains)}::text[])`;
  // What was wrong with a host the operator took off the list is over: nothing leads there any more.
  await ctx.db.update(emailIncidents).set({ closedAt: new Date() }).where(and(isNull(emailIncidents.closedAt), eq(emailIncidents.kind, 'domain'), sql`starts_with(${emailIncidents.subject}, ${`${linkDomainSubject} `})`, sql`not substr(${emailIncidents.subject}, ${linkDomainSubject.length + 2}) = ${listed}`));
  if (linkDomains.length === 0) return 0;
  const due = await ctx.db.select({ id: emailDatabases.id, domain: emailDatabases.linkDomain, verifiedAt: emailDatabases.linkDomainVerifiedAt }).from(emailDatabases).where(and(inArray(emailDatabases.linkDomain, linkDomains), sql`coalesce(${emailDatabases.linkDomainNextCheckAt}, 'epoch') <= now()`));
  await Promise.all([...grouped(due, ({ domain }) => domain!)].map(async ([domain, databases]) => {
    const since = new Date();
    let problem = await problemOf(ctx, domain);
    // The proxy may be starting, or this very server: one in use is asked again before anything is changed or said.
    if (problem !== null && databases.some(({ verifiedAt }) => verifiedAt !== null)) {
      for (const until = Date.now() + linkDomainChecks.againMs; Date.now() < until && !stopping(); ) await new Promise((resolve) => setTimeout(resolve, Math.min(200, linkDomainChecks.againMs)));
      if (stopping()) return;
      problem = await problemOf(ctx, domain);
    }
    for (const { id } of databases) await write(ctx, id, domain, problem, since).catch((error: unknown) => ctx.log.error({ err: error, databaseId: id }, 'what a link domain answers could not be written'));
  }));
  return due.length;
}
