import { createPublicKey } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { sanitizeText } from '@inlet/shared';
import type { DnsRecord } from './providers/contract.js';

/**
 * What public DNS says of a sending domain (EM-242, EM-273, Appendix B.3 of Email Delivery): SPF, DKIM, DMARC, the
 * return path and BIMI, each raw, judged, and in one sentence. Questions go to the resolver of this deployment and
 * to nobody else: nothing is sent to the domain itself.
 *
 * Whoever writes a record chooses what it makes this do, so everything is bounded: ten lookups for an SPF record,
 * as RFC 7208 says, eight for DMARC (RFC 9989), twenty selectors, and ten seconds for all of it. No question is asked about a name of
 * a private network: the answer would tell whoever inspects a domain what stands beside this server.
 */

/** `servers` null: those of the machine. Tests put their own there, as `127.0.0.1:5353`. */
export const dnsLookups = { servers: null as readonly string[] | null, timeoutMs: 2_000, tries: 2, limitMs: 10_000 };

/** `unknown`: a lookup failed, or there is nothing to look for, so nothing is claimed. */
export type FindingStatus = 'pass' | 'fail' | 'missing' | 'unknown';
export type Finding = {
  check: 'spf' | 'dkim' | 'dmarc' | 'return_path' | 'bimi';
  status: FindingStatus;
  /** Where it was looked for. */
  name: string;
  /** As they are published, cut when they are very long. */
  records: string[];
  /** What the record is for. */
  purpose: string;
  /** What was found, and what to do. */
  message: string;
};
export type DomainInspection = {
  domain: string;
  /** The zone that holds the domain, which registrars leave out of the names they ask for. Null when it could not be told. */
  zone: string | null;
  findings: Finding[];
  /** Whether what SPF and DKIM prove is the domain of the From address, as DMARC asks of one of them. */
  aligned: { spf: boolean; dkim: boolean };
  /** SPF, DKIM and DMARC pass, with alignment. Null: a lookup failed, and nothing that was read forbids it. */
  readyForBulk: boolean | null;
  /** B.3: 0 to 100. */
  score: number;
  /** A line could not be judged, and is not in the score. */
  partial: boolean;
  /** When there is no DMARC record. */
  proposedDmarc: { type: 'TXT'; name: string; value: string } | null;
};
export const statusOf = (inspection: Pick<DomainInspection, 'findings'>, check: Finding['check']): FindingStatus => inspection.findings.find((one) => one.check === check)?.status ?? 'unknown';

const PURPOSES: Record<Finding['check'], string> = {
  spf: 'SPF lists the servers that may send with a domain as return path.',
  dkim: 'DKIM publishes the key that proves that a message was signed for this domain and not changed on its way.',
  dmarc: 'DMARC says what a receiver does with mail that claims to be from this domain and proves it neither by SPF nor by DKIM.',
  return_path: 'The return path is the host bounces are sent to; one under your domain lets SPF speak for your domain.',
  bimi: 'BIMI names the logo that some mail programs show beside messages, once DMARC is enforced.',
};
const SELECTORS_MOST = 20;
const SPF_LOOKUPS_MOST = 10;
/** RFC 7208, 4.6.4: names that lead nowhere. */
const SPF_VOID_MOST = 2;
const DMARC_LOOKUPS_MOST = 8;
const SHOWN = { records: 10, characters: 1_000 } as const;

const lower = (host: string): string => host.toLowerCase().replace(/\.$/, '');
const shown = (records: readonly string[]): string[] => records.slice(0, SHOWN.records).map((text) => sanitizeText(text).slice(0, SHOWN.characters));

// --- Asking -------------------------------------------------------------------------

/** The names kept for inside use, by the standards (RFC 6761, 6762, 8375, 9476), ICANN or habit, and those of the DNS itself. */
const PRIVATE_NAMES = /(?:^|\.)(?:alt|arpa|corp|home|internal|intranet|invalid|lan|local|localdomain|localhost|mail|onion|private|test)$/;
export const isPublicName = (name: string): boolean => !PRIVATE_NAMES.test(lower(name));

/** What there is at a name; empty when there is none, null when nobody could say. */
type Found<T> = T[] | null;
/** There is no such name, or no record of the type, or it is no name at all. Everything else is a lookup that failed. */
const NOTHING_THERE = new Set(['ENOTFOUND', 'ENODATA', 'EBADNAME']);

class Lookups {
  private readonly resolver = new Resolver({ timeout: dnsLookups.timeoutMs, tries: dnsLookups.tries });
  private readonly limit = setTimeout(() => {
    this.over = true;
    this.resolver.cancel();
  }, dnsLookups.limitMs);
  private over = false;
  private readonly texts = new Map<string, Promise<Found<string>>>();

  constructor() {
    if (dnsLookups.servers) this.resolver.setServers(dnsLookups.servers);
  }
  close(): void {
    clearTimeout(this.limit);
  }

  private async ask<T>(name: string, question: (name: string) => Promise<T[]>): Promise<Found<T>> {
    if (!isPublicName(name)) return [];
    if (this.over) return null;
    try {
      return await question(name);
    } catch (error) {
      return NOTHING_THERE.has(String((error as { code?: unknown }).code)) ? [] : null;
    }
  }
  txt(name: string): Promise<Found<string>> {
    let known = this.texts.get(name);
    if (!known) this.texts.set(name, (known = this.ask(name, async () => (await this.resolver.resolveTxt(name)).map((parts) => parts.join('')))));
    return known;
  }
  /** The first to be asked first. That of RFC 7505, by which a domain takes no mail, names no host. */
  mailHosts = (host: string) => this.ask(host, async (name) => (await this.resolver.resolveMx(name)).map(({ exchange, priority }) => ({ host: lower(exchange), priority })).filter(({ host: to }) => to !== '').sort((a, b) => a.priority - b.priority || (a.host < b.host ? -1 : 1)));
  mx = async (host: string) => (await this.mailHosts(host))?.map(({ host: to }) => to) ?? null;
  cname = (host: string) => this.ask(host, async (name) => (await this.resolver.resolveCname(name)).map(lower));
  soa = (host: string) => this.ask(host, async (name) => [await this.resolver.resolveSoa(name)]);
  /** Of either kind. */
  async addresses(host: string): Promise<Found<string>> {
    const [four, six] = await Promise.all([this.ask(host, (name) => this.resolver.resolve4(name)), this.ask(host, (name) => this.resolver.resolve6(name))]);
    return four?.length || six?.length ? [...(four ?? []), ...(six ?? [])] : four && six;
  }
}

/** The name and those above it, the shortest of two labels. */
function upwards(domain: string): string[] {
  const labels = domain.split('.');
  return labels.slice(0, -1).map((_, from) => labels.slice(from).join('.'));
}

async function zoneOf(dns: Lookups, domain: string): Promise<string | null> {
  for (const name of upwards(domain).slice(-DMARC_LOOKUPS_MOST)) {
    const found = await dns.soa(name);
    if (found?.length === 0) continue;
    // An alias is no zone: the answer, if it could be read, is of the zone it leads to.
    if ((await dns.cname(name))?.length) continue;
    return found === null ? null : name;
  }
  return null;
}

/** `v=DMARC1; p=none` by tag. The first of two counts. */
function tagsOf(record: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const part of record.split(';')) {
    const at = part.indexOf('=');
    const name = part.slice(0, at).trim().toLowerCase();
    if (at > 0 && !tags.has(name)) tags.set(name, part.slice(at + 1).trim());
  }
  return tags;
}

type Judged = Pick<Finding, 'status' | 'message'>;
const LOOKUP_FAILED = 'The DNS did not answer, so nothing is known. Look again in a moment.';

// --- SPF (RFC 7208) --------------------------------------------------------------------

const isSpf = (text: string): boolean => /^v=spf1(?: |$)/i.test(text);
const MECHANISM = /^([+?~-]?)(all|include|a|mx|ptr|ip4|ip6|exists)(?=[:/]|$)(.*)$/i;
const SPF_MODIFIER = /^([a-z][a-z0-9_.-]*)=(.*)$/i;

type SpfTerm = { word: string; /** What comes with it: a host, or null for that of the record. */ target: string | null; /** Its match lets a server send. */ passes: boolean; /** It matches whatever server there is. */ everybody: boolean };

/** One term as a record writes it, or null when it breaks the grammar. */
function spfTerm(text: string): SpfTerm | null {
  const [, sign, name, rest = ''] = MECHANISM.exec(text) ?? [];
  if (name === undefined) {
    const [, modifier, value] = SPF_MODIFIER.exec(text) ?? [];
    return modifier === undefined ? null : { word: `${modifier.toLowerCase()}=`, target: value ?? '', passes: true, everybody: false };
  }
  const word = name.toLowerCase();
  const passes = sign === '' || sign === '+';
  if (word === 'all') return rest === '' ? { word, target: null, passes, everybody: true } : null;
  if (word === 'ip4' || word === 'ip6') {
    const [, address = '', bits] = /^:([^/]+)(?:\/(\d{1,3}))?$/.exec(rest) ?? [];
    return isIP(address) === (word === 'ip4' ? 4 : 6) && Number(bits ?? 1) <= (word === 'ip4' ? 32 : 128) ? { word, target: null, passes, everybody: Number(bits ?? 1) === 0 } : null;
  }
  const [read, host, four, six] = /^(?::(\S+?))?(?:\/(\d{1,2}))?(?:\/\/(\d{1,3}))?$/.exec(rest) ?? [];
  const range = four !== undefined || six !== undefined;
  if (read === undefined || (range && word !== 'a' && word !== 'mx') || (host === undefined && (word === 'include' || word === 'exists')) || Number(four ?? 1) > 32 || Number(six ?? 1) > 128) return null;
  return { word, target: host ?? null, passes, everybody: Number(four ?? 1) === 0 || Number(six ?? 1) === 0 };
}

class Broken extends Error {
  constructor(readonly status: 'fail' | 'unknown', message: string) {
    super(message);
  }
}

/** `needs`: what the provider's own record names, which this one has to reach by whatever way. */
async function judgeSpf(dns: Lookups, host: string, needs: readonly string[] = []): Promise<Judged & { records: string[] }> {
  const texts = await dns.txt(host);
  if (texts === null) return { status: 'unknown', records: [], message: LOOKUP_FAILED };
  const records = texts.filter(isSpf);
  if (records.length === 0) return { status: 'missing', records, message: `${host} has no SPF record.` };
  if (records.length > 1) return { status: 'fail', records, message: `${host} has ${records.length} SPF records. Receivers then use none of them: make one record of them.` };
  let lookups = 0;
  const nowhere: string[] = [];
  const reached = new Set<string>();
  const named = (text: string) => sanitizeText(text).slice(0, 100);

  const look = (term: string): void => {
    lookups += 1;
    if (lookups > SPF_LOOKUPS_MOST) throw new Broken('fail', `The SPF record of ${host} needs more than ${SPF_LOOKUPS_MOST} lookups, beyond which receivers give up. Remove what you no longer send with. It was reading ${named(term)}.`);
  };
  /** `opens`: every term on the way here lets in whoever matches. */
  const follow = async (target: string, opens: boolean): Promise<void> => {
    look(target);
    reached.add(lower(target));
    // A macro stands for each message's own address: there is nothing to look up.
    if (target.includes('%')) return;
    const found = await dns.txt(lower(target));
    if (found === null) throw new Broken('unknown', LOOKUP_FAILED);
    const own = found.filter(isSpf);
    if (own.length !== 1) throw new Broken('fail', `The SPF record of ${host} counts on ${named(target)}, which has ${own.length === 0 ? 'none' : 'more than one'}. Receivers then refuse the whole record: correct the name, or remove it.`);
    await read(lower(target), own[0]!, opens);
  };
  const read = async (of: string, record: string, opens: boolean): Promise<void> => {
    // The whole record first: a mistake after `all`, which is read no further, still refuses it.
    const terms = record.trim().split(/ +/).slice(1).map((text, index, all) => {
      const term = spfTerm(text);
      const twice = (term?.word === 'redirect=' || term?.word === 'exp=') && all.findIndex((other) => spfTerm(other)?.word === term.word) !== index;
      if (!term || twice) throw new Broken('fail', `The SPF record of ${named(of)} holds “${sanitizeText(text).slice(0, 60)}”, which receivers cannot read there. They then refuse the whole record.`);
      return { ...term, text };
    });
    for (const { word, target, passes, everybody, text } of terms) {
      if (everybody && passes && opens) throw new Broken('fail', `The SPF record of ${host} lets anybody send as this host, by the “${named(text)}”${of === host ? '' : ` of ${named(of)}`}. End it with ~all or -all, and name only the servers you use.`);
      // What follows is never read.
      if (word === 'all') return;
      if (word === 'include') await follow(target!, opens && passes);
      else if (word === 'a' || word === 'mx' || word === 'ptr' || word === 'exists') {
        look(text);
        const name = lower(target ?? of);
        // Failed lookups say nothing here, and `ptr` asks about the sending server.
        if (word !== 'ptr' && !name.includes('%') && (await (word === 'mx' ? dns.mx(name) : dns.addresses(name)))?.length === 0 && nowhere.push(name) > SPF_VOID_MOST) {
          throw new Broken('fail', `The SPF record of ${host} names more than ${SPF_VOID_MOST} hosts that lead nowhere, at which receivers give up: ${nowhere.map(named).join(', ')}. Remove them.`);
        }
      }
    }
    const redirect = terms.find(({ word }) => word === 'redirect=');
    if (redirect) await follow(redirect.target!, opens);
  };
  try {
    await read(host, records[0]!, true);
  } catch (error) {
    if (error instanceof Broken) return { status: error.status, records, message: error.message };
    throw error;
  }
  const absent = needs.filter((one) => !reached.has(one));
  if (absent.length > 0) return { status: 'fail', records, message: `The SPF record of ${host} does not name ${absent.join(' and ')}, through which your messages leave. Add include:${absent[0]}.` };
  return { status: 'pass', records, message: `${host} has one valid SPF record, which needs ${lookups} of the ${SPF_LOOKUPS_MOST} lookups it may.` };
}

// --- DKIM (RFC 6376) --------------------------------------------------------------------

function judgeKey(record: string): Judged {
  const tags = tagsOf(record);
  const key = (tags.get('p') ?? '').replace(/\s+/g, '');
  if (key === '') return { status: 'fail', message: 'The key was withdrawn: its record holds none.' };
  if ((tags.get('v') ?? 'DKIM1') !== 'DKIM1') return { status: 'fail', message: 'The record is not one of DKIM.' };
  const kind = (tags.get('k') ?? 'rsa').toLowerCase();
  if (kind === 'ed25519') return Buffer.from(key, 'base64').length === 32 ? { status: 'pass', message: 'The key is there.' } : { status: 'fail', message: 'The key is not complete.' };
  try {
    const bits = createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyDetails?.modulusLength ?? 0;
    return bits >= 1_024 ? { status: 'pass', message: 'The key is there.' } : { status: 'fail', message: `The key has ${bits} bits, and receivers accept no less than 1,024.` };
  } catch {
    return { status: 'fail', message: 'The key cannot be read: it was cut, or copied in part.' };
  }
}

/**
 * `provider`: the records of a domain on a connection, whose selectors all have to be in order. Otherwise the selectors are
 * guesses, and one that is found is enough. Where the provider publishes the keys itself behind CNAME records, it signs with one
 * at a time and leaves the others empty until it changes: a record that leads to it is right without a key.
 */
async function judgeDkim(dns: Lookups, domain: string, selectors: readonly string[], provider?: readonly DnsRecord[]): Promise<Judged & { records: string[] }> {
  if (selectors.length === 0) return { status: 'unknown', records: [], message: 'A DKIM key can be looked for only by the name of its selector, and none is known. It is the s= in the DKIM-Signature of a message from this domain.' };
  const answers = await Promise.all(selectors.map(async (selector) => {
    const name = `${selector}._domainkey.${domain}`;
    const texts = await dns.txt(name);
    const keys = texts?.filter((text) => tagsOf(text).has('p'));
    const judged: Judged = !keys ? { status: 'unknown', message: LOOKUP_FAILED } : keys.length === 0 ? { status: 'missing', message: 'There is no key.' } : keys.length > 1 ? { status: 'fail', message: 'There is more than one key under one name.' } : judgeKey(keys[0]!);
    const alias = judged.status === 'missing' || judged.status === 'fail' ? provider?.find((one) => one.type === 'CNAME' && one.name === name) : undefined;
    const spare = alias !== undefined && ((await dns.cname(name))?.includes(lower(alias.value)) ?? false);
    return { selector, spare, records: keys ?? [], ...judged };
  }));
  const records = answers.flatMap((one) => one.records);
  const good = answers.filter(({ status }) => status === 'pass');
  const wrong = answers.filter(({ status, spare }) => status !== 'pass' && !spare);
  if (good.length > 0 && (!provider || wrong.length === 0)) return { status: 'pass', records, message: `The key of ${good.map(({ selector }) => selector).join(', ')} is published.` };
  if (wrong.length === 0) return { status: 'missing', records, message: 'The records lead to the provider, which publishes no key there yet. It does once it has verified the domain.' };
  const worst = wrong.find(({ status }) => status === 'fail') ?? wrong.find(({ status }) => status === 'unknown') ?? wrong[0]!;
  // Some of the provider's records are there, and not all.
  const status = worst.status === 'missing' && wrong.length < answers.length ? 'fail' : worst.status;
  const missing = `No DKIM key is published for ${wrong.map(({ selector }) => selector).join(', ')}.${provider ? ' Create the records the provider gave.' : ' The domain may sign with another selector.'}`;
  return { status, records, message: worst.status === 'missing' ? missing : worst.status === 'unknown' ? worst.message : `${worst.selector}: ${worst.message}` };
}

// --- DMARC (RFC 9989, which replaced RFC 7489 in May 2026) -----------------------------------

type Dmarc = Judged & { records: string[]; name: string; enforced: boolean; strictSpf: boolean; at: string };

/**
 * The record of the domain, else that of its organisational domain, found by walking up the names (4.10): the highest that has one, unless
 * a record says `psd=n`, that it is the one, or `psd=y`, that the one is below it. It needs no list of public suffixes.
 */
async function judgeDmarc(dns: Lookups, domain: string): Promise<Dmarc> {
  const answer = (status: FindingStatus, at: string, records: string[], message: string, more: Partial<Dmarc> = {}): Dmarc => ({ status, name: `_dmarc.${at}`, at, records, message, enforced: false, strictSpf: false, ...more });
  const names = upwards(domain);
  let found: { at: string; records: string[] } | null = null;
  for (const at of names.length > DMARC_LOOKUPS_MOST ? [domain, ...names.slice(1 - DMARC_LOOKUPS_MOST)] : names) {
    const texts = await dns.txt(`_dmarc.${at}`);
    if (texts === null) return answer('unknown', at, [], LOOKUP_FAILED);
    const records = texts.filter((text) => /^v\s*=\s*DMARC1\s*(?:;|$)/.test(text));
    if (records.length === 0) continue;
    const psd = records.length === 1 ? tagsOf(records[0]!).get('psd')?.toLowerCase() : undefined;
    // Several at one name are discarded, and those of a public suffix are for the names under it that have none.
    if (found === null || (records.length === 1 && psd !== 'y')) found = { at, records };
    if (at === domain || psd === 'y' || psd === 'n') break;
  }
  if (found === null) return answer('missing', domain, [], 'There is no DMARC record. Large mailbox providers ask for one of whoever writes to many people. Create the one proposed.');
  const { at, records } = found;
  if (records.length > 1) return answer('fail', at, records, `${at} has ${records.length} DMARC records. Receivers then use none of them: keep one.`);
  const tags = tagsOf(records[0]!);
  const policy = ((at === domain ? undefined : tags.get('sp')) ?? tags.get('p') ?? '').toLowerCase();
  // The standard takes it for `none`, and Gmail refuses mail for it (`5.7.40`).
  if (!['none', 'quarantine', 'reject'].includes(policy)) return answer('fail', at, records, `The DMARC record of ${at} names no policy a receiver knows. Write p=none, p=quarantine or p=reject.`);
  const from = at === domain ? '' : ` It is the one of ${at}, which holds for the names under it.`;
  const enforced = policy !== 'none';
  return answer('pass', at, records, enforced ? `Receivers are asked to ${policy === 'reject' ? 'refuse' : 'set aside'} mail that does not prove it is from this domain.${from}` : `Receivers are asked to do nothing about mail that does not prove it is from this domain, which is right to begin with. Once your own mail passes everywhere, write p=quarantine.${from}`, {
    enforced, strictSpf: tags.get('aspf')?.toLowerCase() === 's',
  });
}

// --- The return path and BIMI ----------------------------------------------------------------

const PROVIDERS_OWN = 'Bounces go to the provider’s own domain, whose SPF passes without proving yours. DKIM proves your domain. A return path of your own would make both agree.';

/** Whether bounces find their way: one of the provider's MX or CNAME records is there with its value. */
async function judgeReturnPath(dns: Lookups, records: readonly DnsRecord[]): Promise<Judged & { host: string; records: string[] }> {
  const answers = await Promise.all(records.filter(({ type }) => type === 'MX' || type === 'CNAME').map(async ({ type, name, value }) => ({ name, value: lower(value), found: await (type === 'MX' ? dns.mx(name) : dns.cname(name)) })));
  const right = answers.find(({ value, found }) => found?.includes(value));
  const host = right?.name ?? records[0]!.name;
  const seen = answers.flatMap(({ found }) => found ?? []);
  if (right) return { status: 'pass', host, records: seen, message: `Bounces go to ${host}, and from there to the provider.` };
  if (answers.some(({ found }) => found === null)) return { status: 'unknown', host, records: seen, message: LOOKUP_FAILED };
  if (seen.length > 0) return { status: 'fail', host, records: seen, message: `${host} leads to ${sanitizeText(seen[0]!).slice(0, 100) || 'nothing (a null MX)'}, and not to ${answers[0]?.value ?? 'the provider'}. Correct its record.` };
  return { status: 'missing', host, records: seen, message: `${host} leads nowhere. Create the records the provider gave.` };
}

async function judgeBimi(dns: Lookups, domain: string, dmarc: Dmarc): Promise<Judged & { name: string; records: string[] }> {
  for (const at of new Set([domain, dmarc.at])) {
    const name = `default._bimi.${at}`;
    const texts = await dns.txt(name);
    if (texts === null) return { status: 'unknown', name, records: [], message: LOOKUP_FAILED };
    const records = texts.filter((text) => /^v\s*=\s*BIMI1\s*(?:;|$)/i.test(text));
    if (records.length === 0) continue;
    if (records.length > 1) return { status: 'fail', name, records, message: 'There is more than one BIMI record. Keep one.' };
    if (!/^https:\/\/\S+$/i.test(tagsOf(records[0]!).get('l') ?? '')) return { status: 'fail', name, records, message: 'The BIMI record names no logo at an https address.' };
    return { status: 'pass', name, records, message: dmarc.enforced ? 'A logo is named. Some mail programs also ask for a certificate of it.' : 'A logo is named, and no mail program shows it while the DMARC policy is none.' };
  }
  return { status: 'missing', name: `default._bimi.${domain}`, records: [], message: 'There is no BIMI record. It is optional, and nothing depends on it.' };
}

// --- All of it ---------------------------------------------------------------------------------

export type InspectionInput = {
  /** In lower case and ASCII, as `domainToAscii` gives it. */
  domain: string;
  selectors: readonly string[];
  /** A domain of a connection: what the provider asked for. Left out for any other, of which only its own records are judged. */
  provider?: { records: readonly DnsRecord[] };
};

/** The selectors in the records a provider gave for a domain. */
export const selectorsOf = (records: readonly DnsRecord[]): string[] => [...new Set(records.flatMap(({ name }) => /^(.+)\._domainkey\./.exec(name)?.[1] ?? []))];

export async function inspectDomain({ domain, selectors, provider }: InspectionInput): Promise<DomainInspection> {
  const dns = new Lookups();
  try {
    const path = provider?.records.filter(({ role }) => role === 'return_path') ?? [];
    const returnPath = path.length > 0 ? await judgeReturnPath(dns, path) : null;
    const spfHost = returnPath?.host ?? domain;
    const needs = returnPath ? path.filter(({ type, name }) => type === 'TXT' && name === spfHost).flatMap(({ value }) => [...value.matchAll(/\binclude:(\S+)/gi)].map(([, host]) => lower(host!))) : [];
    const [zone, ownSpf, dkim, dmarc] = await Promise.all([zoneOf(dns, domain), judgeSpf(dns, spfHost, needs), judgeDkim(dns, domain, selectors.slice(0, SELECTORS_MOST), provider?.records), judgeDmarc(dns, domain)]);
    const bimi = await judgeBimi(dns, domain, dmarc);
    // The domain's own SPF record is not the one its messages are judged by, so its absence harms nothing.
    const spf = provider && !returnPath && (ownSpf.status === 'missing' || ownSpf.status === 'pass') ? { ...ownSpf, status: 'pass' as const, message: PROVIDERS_OWN } : ownSpf;

    const findings: Finding[] = [
      { check: 'spf', name: spfHost, ...spf },
      { check: 'dkim', name: `_domainkey.${domain}`, ...dkim },
      { check: 'dmarc', name: dmarc.name, status: dmarc.status, records: dmarc.records, message: dmarc.message },
      ...(provider ? [returnPath ? { check: 'return_path' as const, name: returnPath.host, status: returnPath.status, records: returnPath.records, message: returnPath.message } : { check: 'return_path' as const, name: domain, status: 'pass' as const, records: [], message: PROVIDERS_OWN }] : []),
      { check: 'bimi', ...bimi },
    ].map((one) => ({ ...one, records: shown(one.records), purpose: PURPOSES[one.check as Finding['check']] }) as Finding);

    const needed = [spf.status, dkim.status, dmarc.status];
    const judged = [spf, dkim, dmarc, bimi];
    return {
      domain,
      zone,
      findings,
      // A return path is under the domain, so a strict policy alone tells the two apart. The provider signs for the domain itself.
      aligned: { spf: spf.status === 'pass' && !(provider && !returnPath) && (spfHost === domain || !dmarc.strictSpf), dkim: dkim.status === 'pass' },
      readyForBulk: needed.every((status) => status === 'pass') ? true : needed.some((status) => status === 'fail' || status === 'missing') ? false : null,
      score: (dkim.status === 'pass' ? 35 : 0) + (spf.status === 'pass' ? 20 : 0) + (dmarc.status === 'pass' ? (dmarc.enforced ? 40 : 20) : 0) + (bimi.status === 'pass' ? 5 : 0),
      partial: judged.some(({ status }) => status === 'unknown'),
      proposedDmarc: dmarc.status === 'missing' ? { type: 'TXT', name: `_dmarc.${domain}`, value: 'v=DMARC1; p=none' } : null,
    };
  } finally {
    dns.close();
  }
}

/** Where the mail of a domain goes, and the zone that holds it (EM-247). `records` null: the DNS did not answer. */
export async function mailRecordsOf(domain: string): Promise<{ records: { host: string; priority: number }[] | null; zone: string | null }> {
  const dns = new Lookups();
  try {
    const [records, zone] = await Promise.all([dns.mailHosts(domain), zoneOf(dns, domain)]);
    return { records, zone };
  } finally {
    dns.close();
  }
}
