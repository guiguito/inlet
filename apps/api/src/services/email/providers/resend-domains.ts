import { domainToASCII } from 'node:url';
import { ProviderRefusal, type DnsRecord, type DomainOperations, type ProviderDomain, type SuppressionOperations } from './contract.js';
import { dateOf, fieldsOf, ResendError, textOf, type ResendApi } from './resend-api.js';
import { refusals } from './resend-events.js';

/** The domains and the suppression list of a Resend account (EM-236, EM-240, EM-241, EM-244). Both need a key with full access. */

export const RESEND_REGIONS = [
  { value: 'us-east-1', label: 'North Virginia (us-east-1)' },
  { value: 'eu-west-1', label: 'Ireland (eu-west-1)' },
  { value: 'sa-east-1', label: 'São Paulo (sa-east-1)' },
  { value: 'ap-northeast-1', label: 'Tokyo (ap-northeast-1)' },
];

const REASONS: Record<string, string> = {
  failed: 'Resend did not find the records within 72 hours. Check them, then ask for another check.',
  temporary_failure: 'Resend no longer finds records it had verified, and looks again for 72 hours.',
  partially_verified: 'Resend found some of the records.',
  partially_failed: 'Resend found some of the records, and gave up on the others.',
};

/**
 * Resend names a record without the registrable domain: `send.mail` for `mail.example.com`. It is the
 * labels both have in common that are written once; a name that is whole stays.
 */
function wholeName(record: string, domain: string): string {
  if (record === '' || record === '@') return domain;
  if (record === domain || record.endsWith(`.${domain}`)) return record;
  const own = domain.split('.');
  for (let shared = own.length - 1; shared > 0; shared -= 1) {
    const prefix = own.slice(0, shared).join('.');
    if (record === prefix || record.endsWith(`.${prefix}`)) return `${record}.${own.slice(shared).join('.')}`;
  }
  return `${record}.${domain}`;
}

export const tracks = (domain: Record<string, unknown>): boolean => domain.open_tracking === true || domain.click_tracking === true;
/** As Inlet writes the domain of an address. */
export const nameOf = (domain: Record<string, unknown>): string => domainToASCII(String(domain.name)) || String(domain.name).toLowerCase();

/**
 * Whether mail leaves from a domain, whatever Resend calls it: its word is of all the records, and `partially_…`,
 * `temporary_failure`, `failed` or `pending` may be about one for tracking or receiving alone. Its return path (`SPF`) is an MX and a TXT record, or since August 2026 one or two CNAME records, of
 * which one is enough: the second is a fallback, or the way to Resend's new servers.
 */
function sendsAlready(records: readonly DnsRecord[]): boolean {
  const of = (purpose: string, cname: boolean) => records.filter((record) => record.purpose === purpose && (record.type === 'CNAME') === cname);
  const found = (some: DnsRecord[]) => some.length > 0 && some.every(({ verified }) => verified);
  return found(records.filter(({ purpose }) => purpose === 'DKIM')) && (found(of('SPF', false)) || of('SPF', true).some(({ verified }) => verified));
}

export function providerDomain(domain: Record<string, unknown>): ProviderDomain {
  const name = nameOf(domain);
  const status = String(domain.status);
  const listed = Array.isArray(domain.records) ? domain.records.map(fieldsOf) : [];
  const records = listed.map((record): DnsRecord => ({
    type: String(record.type),
    name: wholeName(String(record.name ?? '').toLowerCase(), name),
    value: String(record.value ?? '').replace(/^"(.*)"$/, '$1'),
    ...(typeof record.priority === 'number' ? { priority: record.priority } : {}),
    purpose: String(record.record),
    ...(record.record === 'SPF' ? { role: 'return_path' as const } : {}),
    verified: record.status === 'verified' ? true : record.status === 'failed' || record.status === 'temporary_failure' ? false : null,
  }));
  const partial = status.startsWith('partially_');
  const sends = fieldsOf(domain.capabilities).sending !== 'disabled';
  const state = (status === 'verified' || sendsAlready(records)) && sends ? 'verified' : partial ? 'partial' : status === 'pending' || status === 'not_started' ? 'pending' : 'failed';
  return {
    name,
    providerId: textOf(domain.id),
    state,
    reason: state === 'verified' ? null : !sends ? 'Sending is turned off for this domain in Resend.' : (REASONS[status] ?? null),
    records,
    tracking: tracks(domain) ? 'on' : 'off',
  };
}

/** One domain with its records, as Resend answers it. Null when the account has none of that name. */
export async function domainNamed(api: ResendApi, name: string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
  const found = (await api.all('/domains', signal)).find((one) => nameOf(one) === name);
  return found ? api.call('GET', `/domains/${encodeURIComponent(String(found.id))}`, { signal }) : null;
}

/** Null for what the account no longer has, in Resend's own words and not a proxy's. */
const existing = <T>(work: () => Promise<T>): Promise<T | null> => refusals(() => work().catch((error: unknown) => {
  if (error instanceof ResendError && error.status === 404 && error.code !== '') return null;
  throw error;
}));

export function resendDomains(api: ResendApi, settings: Record<string, unknown>): DomainOperations {
  const idOf = async (domain: { name: string; providerId: string | null }, signal: AbortSignal): Promise<string | null> => {
    // A key that may only send is refused below for want of a permission, and a message Resend takes would then prove this one (EM-244).
    if (domain.name === 'resend.dev') throw new ProviderRefusal('resend.dev is Resend’s own, and writes to the owner of the account alone. Add a domain of yours.');
    return domain.providerId ?? textOf((await api.all('/domains', signal)).find((one) => nameOf(one) === domain.name)?.id);
  };
  const get = async (id: string, signal: AbortSignal) => providerDomain(await api.call('GET', `/domains/${encodeURIComponent(id)}`, { signal }));
  return {
    list: (signal) => refusals(async () => (await api.all('/domains', signal)).map(providerDomain)),
    create: (name, signal) => refusals(async () => providerDomain(await api.call('POST', '/domains', { signal, body: { name, ...(textOf(settings.region) ? { region: settings.region } : {}), open_tracking: false, click_tracking: false } }))),
    read: (domain, signal) => existing(async () => {
      const id = await idOf(domain, signal);
      return id === null ? null : get(id, signal);
    }),
    verify: (domain, signal) => existing(async () => {
      const id = await idOf(domain, signal);
      if (id === null) return null;
      await api.call('POST', `/domains/${encodeURIComponent(id)}/verify`, { signal });
      return get(id, signal);
    }),
  };
}

const ORIGINS: Record<string, 'hard_bounce' | 'complaint' | 'manual'> = { bounce: 'hard_bounce', complaint: 'complaint', manual: 'manual' };

export function resendSuppressions(api: ResendApi): SuppressionOperations {
  return {
    list: async function* (signal, since) {
      const pages = api.pages('/suppressions', api.patiently(signal));
      for (;;) {
        const page = await refusals(() => pages.next());
        if (page.done) return;
        yield page.value.flatMap(({ email, origin, created_at }) => (typeof email === 'string' ? [{ address: email, reason: ORIGINS[String(origin)] ?? null, enteredAt: dateOf(created_at) }] : []));
        // The newest come first, so what follows is older.
        const oldest = dateOf(page.value.at(-1)?.created_at);
        if (since && oldest && oldest < since) return;
      }
    },
    remove: async (address, signal) => void (await existing(() => api.call('DELETE', `/suppressions/${encodeURIComponent(address)}`, { signal }))),
  };
}
