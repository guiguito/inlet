import { lookup as lookUp } from 'node:dns';
import { Resolver } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import https, { type Agent } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { isPublicAddress } from '../../../lib/ip.js';
import { dnsLookups } from '../domain-inspection.js';
import { MAIL_BYTES_MAX } from '../inbound/read.js';
import { ProviderRefusal, ReceivingFailure, type Capabilities, type ProviderAccount, type ReceivedNotice, type ReceivingOperations, type ReceivingSetUp, type ReceivingTearDown, type Reason, type Verdict } from './contract.js';
import { bytesOf, dateOf, fieldsOf, NoAnswer, ResendError, textOf, TooLarge, type ResendApi } from './resend-api.js';
import { domainNamed, nameOf, providerDomain } from './resend-domains.js';
import { noticeOf, RECEIVED_EVENT, receivedProblem, receivingDomains, refusals, webhookState } from './resend-events.js';

/**
 * Receiving through Resend (EM-297): its webhook tells of a message, `resend-events.ts` reads that, and the original is
 * downloaded from the address the API then gives. Its documentation was read on December 27, 2026.
 */

/** It documents no verdict on spam and viruses, and says that DKIM is `gray` when the domain that signs is not that of `From`. */
export const RECEIVES: Capabilities['receives'] = { spam: false, virus: false, dkimComparesFrom: true, largest: MAIL_BYTES_MAX };

export const mayOnlySend = (error: unknown): boolean => error instanceof ResendError && error.status === 401 && error.code === 'restricted_api_key';
export const KEY_CANNOT_RECEIVE: Reason = { code: 'receiving_permission', message: 'This API key may only send, so Inlet cannot read the mail that Resend receives. Give the connection a key with full access.' };

// --- The original ----------------------------------------------------------------------------------

/** For tests: the resolver, and what opens the connection. */
type Download = { lookup?: LookupFunction; agent?: Agent };

/** The lookup of the connection itself, so that the address that is asked is the one that was looked at. */
const publicOnly = (lookup: LookupFunction): LookupFunction => (host, options, done) =>
  lookup(host, { ...options, all: true }, (error, found) => {
    if (error) return done(error, '');
    const addresses = Array.isArray(found) ? found : [];
    if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) return done(new Error('The host of the original message is at a private address. Inlet does not ask it.'), '');
    if (options.all) done(null, addresses);
    else done(null, addresses[0]!.address, addresses[0]!.family);
  });

/**
 * The address is an answer of Resend, and is taken for one that anybody chose (EM-207): https on its own port, a name and not a
 * number, that leads to no private address; no redirect, which Node does not follow; none of our headers but one. Null when
 * it is refused, as one that has expired is.
 */
async function download(address: string, signal: AbortSignal, { lookup = lookUp as LookupFunction, agent }: Download): Promise<Buffer | null> {
  const url = URL.canParse(address) ? new URL(address) : null;
  if (url?.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '' || isIP(url.hostname) !== 0 || url.hostname.startsWith('[')) {
    throw new Error('Resend gave an address for the original message that Inlet does not ask.');
  }
  // An agent of its own: a connection that is open already would be used without a lookup.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    https.get(url, { signal, agent: agent ?? false, lookup: publicOnly(lookup), headers: { 'User-Agent': 'Inlet' } }, resolve).on('error', reject);
  });
  try {
    if (response.statusCode === 403) return null;
    if (response.statusCode !== 200) throw new Error(`The host of the original message answered ${response.statusCode}.`);
    if (Number(response.headers['content-length'] ?? 0) > MAIL_BYTES_MAX) throw new TooLarge();
    return await bytesOf(response, MAIL_BYTES_MAX);
  } catch (error) {
    if (error instanceof TooLarge) throw new ReceivingFailure('too_large', 'The message is larger than 40 MB.');
    throw error;
  } finally {
    response.destroy();
  }
}

const isGone = (error: unknown): boolean => error instanceof ResendError && error.status === 404 && error.code !== '' && !/endpoint/i.test(error.message);
/** Of a message that arrived while the quota was used up. Its content can be had once the plan is raised, and the key is not at fault. */
const isAboveQuota = (error: unknown): boolean => error instanceof ResendError && error.code === 'email_above_quota';

/** Only what Resend says itself is final: the page of a proxy is not, nor that the API has changed. */
function failed(error: unknown): never {
  if (isAboveQuota(error)) throw new Error('Resend does not give this message, which arrived when the quota of the account was used up. Raise the plan in Resend, and Inlet gets it at its next try.');
  if (error instanceof NoAnswer && error.tooLarge) throw new ReceivingFailure('too_large', 'Resend answers with more of this message than Inlet reads.');
  if (mayOnlySend(error)) throw new ReceivingFailure('denied', KEY_CANNOT_RECEIVE.message);
  if (error instanceof ResendError && error.code !== '') {
    if (isGone(error)) throw new ReceivingFailure('gone', 'Resend does not have this message any more.');
    if (error.status === 401 || error.status === 403 || (error.status === 400 && /\bapi key\b/i.test(error.message))) throw new ReceivingFailure('denied', `Resend refused this API key: ${error.message}`);
  }
  throw error;
}

const VERDICTS: readonly unknown[] = ['pass', 'fail', 'gray'] satisfies Verdict[];
const verdict = (value: unknown): Verdict => (VERDICTS.includes(value) ? (value as Verdict) : 'unknown');

/** An event may be there before what it tells of: until then, that Resend does not know the message is not that it is gone. */
const SETTLES_MS = 10 * 60_000;

/** What a check cannot ask: how many messages the last search for missed ones could not look at. */
export type ReceivingMemory = { unread: { messages: number; at: number } | null };
/** A search is made after an outage and seldom otherwise, so it is said for a day. */
const UNREAD_MS = 24 * 3_600_000;
export const unreadReason = ({ unread }: ReceivingMemory): Reason | null =>
  unread && Date.now() - unread.at < UNREAD_MS
    ? { code: 'receiving_unread', message: `Looking for mail that Resend had not told of, Inlet could not open ${unread.messages.toLocaleString('en-US')} ${unread.messages === 1 ? 'message' : 'messages'}, and cannot tell whether it was for this connection: too large, or received when the quota of the account was used up. Look at the received emails in Resend, and raise the plan if the quota is used up.` }
    : null;

/** Images stay out of the HTML, which is not read here. */
const pageOf = (id: string): string => `/emails/receiving/${encodeURIComponent(id)}?html_format=cid`;

// --- The operations ----------------------------------------------------------------------------------

export function resendReceiving(api: ResendApi, account: ProviderAccount, memory: ReceivingMemory, reach: Download): ReceivingOperations {
  const domains = receivingDomains(account.settings);
  return {
    fetch: async ({ locator, receivedAt }, signal) => {
      for (let again = false; ; again = true) {
        const { raw, authentication } = await api.call('GET', pageOf(locator.id ?? ''), { signal }).catch((error: unknown) => {
          if (isGone(error) && Date.now() - receivedAt.getTime() < SETTLES_MS) throw error;
          return failed(error);
        });
        const original = await download(textOf(fieldsOf(raw).download_url) ?? '', signal, reach);
        if (original) {
          const { spf, dkim, dmarc } = fieldsOf(authentication);
          return { original, verdicts: { spam: 'unknown', virus: 'unknown', spf: verdict(spf), dkim: verdict(dkim), dmarc: verdict(dmarc) } };
        }
        // It lasts an hour, and each answer has a new one: a second refusal has another reason.
        if (again) throw new Error('The host of the original message refused the address that Resend gave for it, twice.');
      }
    },

    // No deletion is documented. Resend keeps it 30 days, which the form says.
    forget: async () => undefined,

    /**
     * ponytail: a call for each message, at two a second, since the list leaves out `received_for`, which may name an address
     * of ours beside or in place of the others. Thousands take an hour, and a failure begins again from the start.
     */
    missed: async (since, signal) => {
      if (domains.length === 0) return [];
      const read = api.patiently(signal);
      const notices: ReceivedNotice[] = [];
      let unread = 0;
      try {
        // To the end: in which order the list comes is not said.
        for await (const page of api.pages('/emails/receiving', read, `&start_date=${encodeURIComponent(since.toISOString())}`)) {
          for (const mail of page) {
            const { id, created_at } = mail;
            if (typeof id !== 'string' || (dateOf(created_at) ?? since) < since) continue;
            const page = await read(pageOf(id)).catch((error: unknown) => {
              if (isGone(error)) return {};
              // One message that cannot be looked at stops none of the others.
              if (isAboveQuota(error) || (error instanceof NoAnswer && error.tooLarge)) return null;
              throw error;
            });
            // What the list says is enough to try to fetch it.
            const notice = noticeOf({ ...mail, ...page }, domains);
            if (notice) notices.push(notice);
            else if (page === null) unread += 1;
          }
        }
      } catch (error) {
        return failed(error);
      }
      memory.unread = unread > 0 ? { messages: unread, at: Date.now() } : null;
      return notices;
    },

    setUp: (domain, others) => receivingSetUp(api, account, domain, others),
    tearDown: (domain) => receivingTearDown(api, domain, domains),

    check: async (domain, signal) => {
      try {
        const found = await domainNamed(api, domain, signal);
        const { webhook, problem } = await webhookState(api, account, signal);
        if (found) await askToLook(api, domain, found, signal);
        return [
          ...(domains.includes(domain) ? [] : [{ code: 'receiving_not_set_up', message: `This connection is not set up to receive the mail of ${domain}. Set up receiving again.` }]),
          ...(found ? faultsOf(domain, found) : [missing(domain)]),
          ...[problem, receivedProblem(webhook)].flatMap((one) => one ?? []),
        ];
      } catch (error) {
        if (mayOnlySend(error)) return [KEY_CANNOT_RECEIVE];
        throw error;
      }
    },

    mx: (domain, signal) => refusals(async () => {
      const found = await domainNamed(api, domain, signal);
      const record = found && recordOf(found);
      if (!record) throw new ProviderRefusal(found ? `Resend gives no MX record for ${domain}, since receiving is off there. Set up receiving first.` : missing(domain).message);
      return { host: hostOf(record.value), priority: record.priority ?? 10 };
    }),
  };
}

// --- What keeps mail from arriving ------------------------------------------------------------------

const missing = (domain: string): Reason => ({ code: 'receiving_domain_missing', message: `This Resend account has no domain ${domain}, and receives only for its own. Add it in Resend, or to the domains of this connection, then set up receiving.` });

const hostOf = (value: string): string => value.toLowerCase().replace(/\.$/, '');
const canReceive = (domain: Record<string, unknown>): boolean => fieldsOf(domain.capabilities).receiving === 'enabled';
/** `Receiving MX`. The other MX record of a domain is of its return path. */
const recordOf = (domain: Record<string, unknown>) => providerDomain(domain).records.find(({ type, purpose }) => type === 'MX' && /^receiving\b/i.test(purpose));

function faultsOf(name: string, domain: Record<string, unknown>): Reason[] {
  if (!canReceive(domain)) return [{ code: 'receiving_off', message: `Receiving is off for ${name} in Resend. Set up receiving again.` }];
  // It drops the mail of a domain until it has found the record itself, whatever DNS says by then.
  if (recordOf(domain)?.verified !== true) return [{ code: 'receiving_not_verified', message: `Resend has not found the MX record of ${name} yet, and drops its mail until it has. Create the record. Once it is there, each check asks Resend to look again.` }];
  return [];
}

/**
 * Asks Resend to look for the MX record, once DNS has it: by itself it stops looking after 72 hours. What is verified stays so
 * meanwhile, and neither sending nor receiving is interrupted ("Verify Domain" of its reference). Whatever it answers, the next
 * check finds what came of it.
 */
async function askToLook(api: ResendApi, name: string, domain: Record<string, unknown>, signal: AbortSignal): Promise<void> {
  const record = recordOf(domain);
  if (!canReceive(domain) || !record || record.verified === true) return;
  const resolver = new Resolver({ timeout: dnsLookups.timeoutMs, tries: dnsLookups.tries });
  if (dnsLookups.servers) resolver.setServers(dnsLookups.servers);
  const found = await resolver.resolveMx(name).catch(() => []);
  if (!found.some(({ exchange }) => hostOf(exchange) === hostOf(record.value))) return;
  await api.call('POST', `/domains/${encodeURIComponent(String(domain.id))}/verify`, { signal }).catch(() => undefined);
}

// --- Setting it up, and ending it ---------------------------------------------------------------------

const switchOf = (name: string) => ({ kind: 'receiving on the domain', name });

function receivingSetUp(api: ResendApi, account: ProviderAccount, domain: string, others: string[]): ReceivingSetUp {
  const domains = [...new Set([domain, ...others])].sort();
  const hook = { kind: 'webhook', name: account.eventAddress ?? '' };

  /** What the account has of it. Changes nothing. */
  const look = async (signal: AbortSignal) => {
    const ids = new Map((await api.all('/domains', signal)).map((one) => [nameOf(one), String(one.id)]));
    const { webhook, problem } = await webhookState(api, account, signal);
    // EM-293: the one webhook that is changed is the one Inlet created.
    const changes = webhook !== null && webhook.id === account.settings.webhookId && receivedProblem(webhook) !== null;
    const untold = changes ? null : receivedProblem(webhook);
    return { ids, webhook: changes ? webhook : null, warnings: [...domains.filter((name) => !ids.has(name)).map(missing), ...[problem, untold].flatMap((one) => one ?? [])] };
  };

  return {
    preview: async (signal) => {
      const { webhook, warnings } = await look(signal).catch((error: unknown) => ({
        webhook: null,
        warnings: [mayOnlySend(error) ? KEY_CANNOT_RECEIVE : { code: 'unanswered', message: 'Resend did not say which domains and webhooks this account has.' }],
      }));
      return { resources: [...(webhook ? [hook] : []), ...domains.map(switchOf)], template: null, warnings };
    },
    run: (signal, made = () => undefined) => refusals(async () => {
      const resources: { kind: string; name: string }[] = [];
      const note = (one: { kind: string; name: string }) => {
        resources.push(one);
        made(one);
      };
      const { ids, webhook, warnings } = await look(signal).catch((error: unknown) => {
        throw mayOnlySend(error) ? new ProviderRefusal(KEY_CANNOT_RECEIVE.message, true) : error;
      });
      if (!ids.has(domain)) throw new ProviderRefusal(missing(domain).message);
      if (webhook) {
        const { id, endpoint, status, events } = webhook;
        await api.call('PATCH', `/webhooks/${encodeURIComponent(id)}`, { signal, body: { endpoint, status, events: [...events, RECEIVED_EVENT] } });
        note(hook);
      }
      for (const name of domains) {
        const id = ids.get(name);
        if (id === undefined) continue;
        await api.call('PATCH', `/domains/${encodeURIComponent(id)}`, { signal, body: { capabilities: { receiving: 'enabled' } } });
        note(switchOf(name));
      }
      return { settings: { receivingDomains: domains }, resources, warnings };
    }),
  };
}

/** The switch alone. The webhook goes on asking for the event, which brings nothing then, and may be for other domains. */
function receivingTearDown(api: ResendApi, name: string, domains: string[]): ReceivingTearDown {
  // Whatever Resend goes on doing: a post about it is then told apart from ours.
  const settings = { receivingDomains: domains.filter((one) => one !== name) };
  return {
    ...(settings.receivingDomains.length === 0 ? { note: `The webhook of this connection in Resend goes on asking for ${RECEIVED_EVENT}, if it did. Inlet keeps nothing of what that brings. Leave the webhook, which also tells of the messages you send; you can take that one event out of it.` } : {}),
    preview: async () => ({ resources: [switchOf(name)] }),
    run: (signal) => refusals(async () => {
      let domain: Record<string, unknown> | null;
      try {
        domain = await domainNamed(api, name, signal);
      } catch (error) {
        if (mayOnlySend(error)) return { settings, resources: [], left: [{ kind: `${switchOf(name).kind}, if it is on`, name }] };
        throw error;
      }
      if (!domain || !canReceive(domain)) return { settings, resources: [], left: [] };
      // One capability has to stay on. Whether the domain itself goes is for a person.
      if (fieldsOf(domain.capabilities).sending === 'disabled') return { settings, resources: [], left: [{ kind: 'domain that only receives', name }] };
      await api.call('PATCH', `/domains/${encodeURIComponent(String(domain.id))}`, { signal, body: { capabilities: { receiving: 'disabled' } } });
      return { settings, resources: [switchOf(name)], left: [] };
    }),
  };
}
