import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dnsLookups, inspectDomain, selectorsOf, type Finding, type InspectionInput } from '../../src/services/email/domain-inspection.js';
import type { DnsRecord } from '../../src/services/email/providers/contract.js';
import { FakeDns } from '../setup/fake-dns.js';

/** What public DNS says of a domain (EM-242, EM-273, Appendix B.3), against a DNS server of the test's own. */

const publicKey = (bits: number) => generateKeyPairSync('rsa', { modulusLength: bits }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const KEY = publicKey(2_048);
const NAME = 'mail.example.com';
const DKIM: DnsRecord = { type: 'CNAME', name: `s1._domainkey.${NAME}`, value: 's1.dkim.provider.net', purpose: 'DKIM', verified: true };
const PATH: DnsRecord[] = [
  { type: 'MX', name: `bounce.${NAME}`, value: 'feedback.provider.net', priority: 10, purpose: 'Return path', role: 'return_path', verified: true },
  { type: 'TXT', name: `bounce.${NAME}`, value: 'v=spf1 include:spf.provider.net ~all', purpose: 'SPF', role: 'return_path', verified: null },
];

let dns: FakeDns;
const timings = { ...dnsLookups };
beforeEach(async () => {
  dns = await new FakeDns().start();
  Object.assign(dnsLookups, { timeoutMs: 150, tries: 1, limitMs: 3_000 });
});
afterEach(async () => {
  await dns.stop();
  Object.assign(dnsLookups, { timeoutMs: timings.timeoutMs, tries: timings.tries, limitMs: timings.limitMs });
});

/** A domain on a provider with everything in place. */
function allRight(): void {
  dns.set('example.com', { SOA: true });
  dns.set(NAME, { TXT: ['google-site-verification=x'] });
  dns.set(DKIM.name, { CNAME: 's1.dkim.provider.net' }).set('s1.dkim.provider.net', { TXT: [`p=${KEY}`] });
  dns.set(`bounce.${NAME}`, { MX: ['Feedback.Provider.net'], TXT: ['v=spf1 include:spf.provider.net ~all'] }).set('spf.provider.net', { TXT: ['v=spf1 ip4:192.0.2.0/24 -all'] });
  dns.set(`_dmarc.${NAME}`, { TXT: ['v=DMARC1; p=quarantine; rua=mailto:d@example.com'] });
}
const ofProvider = (records = [DKIM, ...PATH]): InspectionInput => ({ domain: NAME, selectors: selectorsOf(records), provider: { records } });
const inspect = async (input: InspectionInput = ofProvider()) => {
  const answer = await inspectDomain(input);
  const of = (check: Finding['check']) => answer.findings.find((one) => one.check === check)!;
  return { ...answer, of, statuses: Object.fromEntries(answer.findings.map(({ check, status }) => [check, status])) };
};
const spfOf = async (record: string | string[], domain = 'any.example') => {
  dns.set(domain, { TXT: [record].flat() });
  return (await inspect({ domain, selectors: [] })).of('spf');
};

describe('a domain on a provider', () => {
  it('with everything in place is ready for bulk mail, and each line says what it is for', async () => {
    allRight();
    const found = await inspect();
    expect(found.statuses).toEqual({ spf: 'pass', dkim: 'pass', dmarc: 'pass', return_path: 'pass', bimi: 'missing' });
    expect(found).toMatchObject({ zone: 'example.com', readyForBulk: true, aligned: { spf: true, dkim: true }, score: 95, partial: false, proposedDmarc: null });
    for (const { purpose, message } of found.findings) expect([/^[^.]+\.$/.test(purpose), message.length > 20]).toEqual([true, true]);
    expect(found.of('spf')).toMatchObject({ name: `bounce.${NAME}`, records: ['v=spf1 include:spf.provider.net ~all'] });
    dns.set(`default._bimi.${NAME}`, { TXT: ['v=BIMI1; l=https://example.com/logo.svg'] });
    expect((await inspect()).score).toBe(100);
  });

  it('without a return path of its own passes by its DKIM, and says that SPF does not speak for it', async () => {
    allRight();
    const found = await inspect(ofProvider([DKIM]));
    expect(found.of('spf')).toMatchObject({ status: 'pass', name: NAME, message: expect.stringContaining('provider’s own domain') });
    expect(found).toMatchObject({ readyForBulk: true, aligned: { spf: false, dkim: true } });
  });

  it('is not aligned by a return path under it when its policy is strict', async () => {
    allRight();
    dns.set(`_dmarc.${NAME}`, { TXT: ['v=DMARC1; p=reject; aspf=s'] });
    expect((await inspect()).aligned).toEqual({ spf: false, dkim: true });
  });

  it('says which of the provider’s records is missing or leads elsewhere', async () => {
    allRight();
    dns.set(`bounce.${NAME}`, { MX: ['mx.elsewhere.example'], TXT: ['v=spf1 include:other.example -all'] }).set('other.example', { TXT: ['v=spf1 -all'] });
    const wrong = await inspect();
    expect(wrong.of('return_path')).toMatchObject({ status: 'fail', message: expect.stringContaining('mx.elsewhere.example') });
    expect(wrong.of('spf')).toMatchObject({ status: 'fail', message: expect.stringContaining('include:spf.provider.net') });
    dns.zone.delete(`bounce.${NAME}`);
    expect((await inspect()).statuses).toMatchObject({ return_path: 'missing', spf: 'missing' });
    // One of several keys is there: the provider may sign with the other.
    const second = { ...DKIM, name: `s2._domainkey.${NAME}` };
    expect((await inspect(ofProvider([DKIM, second]))).of('dkim')).toMatchObject({ status: 'fail', message: expect.stringContaining('s2') });
  });

  it('needs one key behind the provider’s aliases, as SES publishes them, and every alias', async () => {
    allRight();
    const spares: DnsRecord[] = ['s2', 's3'].map((selector) => ({ ...DKIM, name: `${selector}._domainkey.${NAME}`, value: `${selector}.dkim.provider.net` }));
    // As found on a real account: the reserve holds an empty text.
    dns.set(spares[0]!.name, { CNAME: 's2.dkim.provider.net' }).set('s2.dkim.provider.net', { TXT: [''] }).set(spares[1]!.name, { CNAME: 's3.dkim.provider.net' });
    expect(await inspect(ofProvider([DKIM, ...spares, ...PATH]))).toMatchObject({ statuses: { dkim: 'pass' }, readyForBulk: true });
    dns.set(spares[1]!.name, { CNAME: 'elsewhere.example' });
    expect((await inspect(ofProvider([DKIM, ...spares, ...PATH]))).of('dkim')).toMatchObject({ status: 'fail', message: expect.stringContaining('for s3.') });
    expect((await inspect(ofProvider([spares[0]!]))).of('dkim')).toMatchObject({ status: 'missing', message: expect.stringContaining('no key there yet') });
  });

  it('takes one of two CNAME return paths as enough', async () => {
    allRight();
    const cnames: DnsRecord[] = ['send', 'fallback'].map((host) => ({ type: 'CNAME', name: `${host}.${NAME}`, value: `${host}.provider.net`, purpose: 'SPF', role: 'return_path', verified: null }));
    dns.set(`fallback.${NAME}`, { CNAME: 'fallback.provider.net' }).set('fallback.provider.net', { TXT: ['v=spf1 ip4:192.0.2.1 -all'] });
    expect((await inspect(ofProvider([DKIM, ...cnames]))).statuses).toMatchObject({ return_path: 'pass', spf: 'pass' });
  });
});

describe('any domain', () => {
  it('with nothing scores 0 and is proposed a DMARC record', async () => {
    expect(await inspect({ domain: 'nothing.example.org', selectors: ['s1'] })).toMatchObject({ statuses: { spf: 'missing', dkim: 'missing', dmarc: 'missing', bimi: 'missing' }, score: 0, partial: false, readyForBulk: false, zone: null, proposedDmarc: { type: 'TXT', name: '_dmarc.nothing.example.org', value: 'v=DMARC1; p=none' } });
  });

  it('a lookup that fails is told from a record that is missing: the line is not judged and the total is partial', async () => {
    allRight();
    for (const how of ['silent', 'broken'] as const) {
      dns.zone.set(`_dmarc.${NAME}`, how);
      expect(await inspect()).toMatchObject({ statuses: { dmarc: 'unknown', dkim: 'pass' }, partial: true, readyForBulk: null, score: 55, proposedDmarc: null });
    }
    // Something else is surely wrong: no answer could make it ready.
    dns.zone.delete(DKIM.name);
    expect((await inspect()).readyForBulk).toBe(false);
    // Nobody to ask at all.
    dnsLookups.servers = ['127.0.0.1:9'];
    expect(await inspect()).toMatchObject({ statuses: { spf: 'unknown', dkim: 'unknown', dmarc: 'unknown', return_path: 'unknown', bimi: 'unknown' }, score: 0, partial: true, readyForBulk: null, zone: null });
  });

  it('is not judged for DKIM without a selector, and needs one of those that are guesses', async () => {
    dns.set('s1._domainkey.any.example', { TXT: [`v=DKIM1; k=rsa; p=${KEY}`] });
    expect(await inspect({ domain: 'any.example', selectors: [] })).toMatchObject({ statuses: { dkim: 'unknown' }, partial: true });
    expect((await inspect({ domain: 'any.example', selectors: ['s0', 's1'] })).of('dkim')).toMatchObject({ status: 'pass', message: expect.stringContaining('s1') });
    expect((await inspect({ domain: 'any.example', selectors: ['s0'] })).of('dkim')).toMatchObject({ status: 'missing', message: expect.stringContaining('another selector') });
  });

  it('judges a DKIM key by what it is', async () => {
    const cases: [string[], string][] = [[[`p=${KEY.slice(0, 40)}`], 'cut'], [['v=DKIM1; p='], 'withdrawn'], [[`p=${publicKey(512)}`], '512'], [[`v=DKIM2; p=${KEY}`], 'not one of DKIM'], [[`p=${KEY}`, `p=${KEY}`], 'more than one']];
    for (const [records, words] of cases) {
      dns.set('k._domainkey.any.example', { TXT: records });
      expect((await inspect({ domain: 'any.example', selectors: ['k'] })).of('dkim'), words).toMatchObject({ status: 'fail', message: expect.stringContaining(words) });
    }
    dns.set('k._domainkey.any.example', { TXT: [`k=ed25519; p=${Buffer.alloc(32, 7).toString('base64')}`] });
    expect((await inspect({ domain: 'any.example', selectors: ['k'] })).statuses.dkim).toBe('pass');
  });
});

describe('DMARC', () => {
  const dmarc = async (domain: string) => (await inspect({ domain, selectors: [] })).of('dmarc');
  it('falls back to the domain above, whose policy for subdomains counts', async () => {
    dns.set('_dmarc.example.com', { TXT: ['v=DMARC1; p=none; sp=reject'] });
    expect(await dmarc('a.b.example.com')).toMatchObject({ status: 'pass', name: '_dmarc.example.com', message: expect.stringContaining('refuse') });
    expect((await dmarc('example.com')).message).toContain('do nothing');
    dns.set('_dmarc.a.b.example.com', { TXT: ['v=DMARC1; p=none'] });
    expect(await dmarc('a.b.example.com')).toMatchObject({ name: '_dmarc.a.b.example.com', message: expect.stringContaining('do nothing') });
  });
  it('of several above, the organisational domain’s counts, as RFC 9989 finds it', async () => {
    // Its own example: the fewest labels, unless a record says psd=n, or psd=y one label above.
    dns.set('_dmarc.mail.example.com', { TXT: ['v=DMARC1; p=none'] }).set('_dmarc.example.com', { TXT: ['v=DMARC1; p=reject'] });
    expect(await dmarc('a.mail.example.com')).toMatchObject({ status: 'pass', name: '_dmarc.example.com', message: expect.stringContaining('refuse') });
    expect(await dmarc('mail.example.com')).toMatchObject({ name: '_dmarc.mail.example.com' });
    dns.set('_dmarc.mail.example.com', { TXT: ['v=DMARC1; p=none; psd=n'] });
    expect((await dmarc('a.mail.example.com')).name).toBe('_dmarc.mail.example.com');
    dns.zone.delete('_dmarc.mail.example.com');
    dns.set('_dmarc.shop.co.example', { TXT: ['v=DMARC1; p=none'] }).set('_dmarc.co.example', { TXT: ['v=DMARC1; p=reject; psd=y'] });
    expect((await dmarc('a.shop.co.example')).name).toBe('_dmarc.shop.co.example');
    expect((await dmarc('a.other.co.example')).name).toBe('_dmarc.co.example');
    // Two at one name above are discarded, and one above them holds.
    dns.set('_dmarc.b.example.com', { TXT: ['v=DMARC1; p=none', 'v=DMARC1; p=none'] });
    expect(await dmarc('a.b.example.com')).toMatchObject({ status: 'pass', name: '_dmarc.example.com' });
    // A name between that does not answer could hold the one that counts.
    dns.zone.set('_dmarc.example.com', 'broken');
    expect((await dmarc('a.b.example.com')).status).toBe('unknown');
  });
  it('scores none half, and refuses two records or one without a policy', async () => {
    dns.set('_dmarc.any.example', { TXT: ['v=DMARC1;p=none', 'something else'] });
    expect((await inspect({ domain: 'any.example', selectors: [] })).score).toBe(20);
    dns.set('_dmarc.any.example', { TXT: ['v=DMARC1; p=none', 'v=DMARC1; p=reject'] });
    expect(await dmarc('any.example')).toMatchObject({ status: 'fail', message: expect.stringContaining('2 DMARC records') });
    dns.set('_dmarc.any.example', { TXT: ['v=DMARC1; rua=mailto:x@y.example'] });
    expect((await dmarc('any.example')).status).toBe('fail');
  });
  it('asks eight names at most', async () => {
    await dmarc(`${'a.'.repeat(40)}example.com`);
    expect(dns.asked.filter((one) => one.startsWith('TXT _dmarc.'))).toHaveLength(8);
  });
});

describe('SPF', () => {
  it('passes one valid record, whatever else is at the name', async () => {
    expect(await spfOf(['v=spf1 a mx:mx.example ip4:192.0.2.0/24 ip6:2001:db8::/32 exists:%{i}.x.example ~all', 'v=spf10 no', 'x'])).toMatchObject({ status: 'pass', message: expect.stringContaining('needs 3 of the 10') });
    expect((await spfOf('v=spf1 include:_spf.%{d}.example -all')).status).toBe('pass');
    dns.set('there.example', { TXT: ['v=spf1 -all'] });
    expect((await spfOf('v=spf1 redirect=there.example')).status).toBe('pass');
  });
  it('fails two records, an unknown word, everybody, and a name without a record', async () => {
    expect((await spfOf(['v=spf1 -all', 'v=spf1 ~all'])).message).toContain('2 SPF records');
    expect((await spfOf('v=spf1 includes:x.example -all')).message).toContain('includes:x.example');
    expect((await spfOf('v=spf1 include -all')).status).toBe('fail');
    expect((await spfOf('v=spf1 all')).message).toContain('anybody');
    expect((await spfOf('v=spf1 include:gone.example -all')).message).toContain('gone.example');
    dns.zone.set('slow.example', 'broken');
    expect((await spfOf('v=spf1 include:slow.example -all')).status).toBe('unknown');
  });
  it('fails a record that lets anybody send, by whatever way', async () => {
    dns.set('open.example', { TXT: ['v=spf1 ip4:192.0.2.1 +all'] }).set('nested.example', { TXT: ['v=spf1 include:open.example -all'] });
    for (const record of ['v=spf1 include:open.example -all', 'v=spf1 include:nested.example -all', 'v=spf1 redirect=open.example', 'v=spf1 ip4:0.0.0.0/0 -all', 'v=spf1 ip6:::/0 -all', 'v=spf1 a/0 -all']) expect(await spfOf(record), record).toMatchObject({ status: 'fail', message: expect.stringContaining('anybody') });
    // What is included and refused lets nobody in.
    expect((await spfOf('v=spf1 -include:open.example ~all')).status).toBe('pass');
    expect((await spfOf('v=spf1 include:open.example -all')).message).toContain('open.example');
  });
  it('refuses a whole record for a mistake anywhere in it (RFC 7208, 4.6)', async () => {
    for (const record of ['v=spf1 ip4:192.0.2.0/33 -all', 'v=spf1 ip4:2001:db8::1 -all', 'v=spf1 ip4:mail.example -all', 'v=spf1 ip6:192.0.2.1 -all', 'v=spf1 ip6:2001:db8::/129 -all', 'v=spf1 -all bogus', 'v=spf1 redirect=a.example redirect=b.example', 'v=spf1 a:.. -all includes']) expect((await spfOf(record)).status, record).toBe('fail');
    for (const record of ['v=spf1 ip4:192.0.2.0/24 ip4:192.0.2.1 ip6:2001:db8::/32 ip6:::ffff:192.0.2.1 -all', 'v=spf1 a//64 a:mx.any.example/24//64 mx/24 -all', 'v=spf1 exp=why.example -all', 'v=spf1 unknown=thing -all']) {
      dns.set('any.example', { MX: ['x.example'] });
      expect((await spfOf(record)).status, record).toBe('pass');
    }
  });
  it('counts names that lead nowhere: past two receivers give up (RFC 7208, 4.6.4)', async () => {
    dns.set('mx.example', { MX: ['mx.example'] });
    expect((await spfOf('v=spf1 mx:gone1.example mx:gone2.example mx:mx.example -all')).status).toBe('pass');
    expect(await spfOf('v=spf1 mx:gone1.example mx:gone2.example mx:gone3.example -all')).toMatchObject({ status: 'fail', message: expect.stringContaining('gone3.example') });
    // One that did not answer is not one that leads nowhere.
    dns.zone.set('gone3.example', 'broken');
    expect((await spfOf('v=spf1 mx:gone1.example mx:gone2.example mx:gone3.example -all')).status).toBe('pass');
  });
  it('counts ten lookups through every include, and one that includes itself ends there', async () => {
    for (let n = 1; n <= 11; n += 1) dns.set(`i${n}.example`, { TXT: ['v=spf1 ip4:192.0.2.1 -all'] });
    const includes = (count: number) => `v=spf1 ${Array.from({ length: count }, (_, n) => `include:i${n + 1}.example`).join(' ')} -all`;
    expect((await spfOf(includes(10))).status).toBe('pass');
    expect(await spfOf(includes(11))).toMatchObject({ status: 'fail', message: expect.stringContaining('more than 10 lookups') });
    dns.set('nested.example', { TXT: ['v=spf1 a a a a a a a a -all'] });
    expect((await spfOf('v=spf1 include:nested.example mx a -all')).status).toBe('fail');
    dns.set('loop.example', { TXT: ['v=spf1 include:loop.example -all'] });
    dns.asked = [];
    expect((await inspect({ domain: 'loop.example', selectors: [] })).of('spf').status).toBe('fail');
    expect(dns.asked.length).toBeLessThan(12);
  });
  it('reads a huge answer, shows little of it, and goes no further than the record says', async () => {
    const huge = `v=spf1 ${Array.from({ length: 2_000 }, (_, n) => `ip4:10.0.${n >> 8}.${n & 255}`).join(' ')} -all`;
    const found = await spfOf(huge, 'huge.example');
    expect(found.status).toBe('pass');
    expect(found.records[0]!.length).toBe(1_000);
    dns.set('many.example', { TXT: Array.from({ length: 300 }, (_, n) => `v=spf1 ip4:192.0.2.${n % 255} -all ${'x'.repeat(100)}`) });
    expect((await inspect({ domain: 'many.example', selectors: [] })).of('spf')).toMatchObject({ status: 'fail', records: { length: 10 } });
  });
});

it('ends after its time whatever the DNS does, and asks nothing of the domain itself', async () => {
  Object.assign(dnsLookups, { limitMs: 400, timeoutMs: 5_000 });
  for (const name of [NAME, `_dmarc.${NAME}`, `s1._domainkey.${NAME}`]) dns.zone.set(name, 'silent');
  const begun = Date.now();
  expect(await inspect({ domain: NAME, selectors: ['s1'] })).toMatchObject({ partial: true, readyForBulk: null });
  expect(Date.now() - begun).toBeLessThan(1_500);
});

it('finds the zone above a name that is an alias, whose answer is of another zone', async () => {
  dns.set('example.com', { SOA: true }).set('hosting.example', { SOA: true });
  dns.set(NAME, { CNAME: 'hosting.example' });
  expect((await inspect({ domain: NAME, selectors: [] })).zone).toBe('example.com');
  // A name that does not answer at all may be a zone.
  dns.zone.set('b.example.com', 'broken');
  expect((await inspect({ domain: 'a.b.example.com', selectors: [] })).zone).toBeNull();
});

it('asks nothing about names of a private network, whatever a record says (EM-273)', async () => {
  dns.set('db.corp.internal', { TXT: ['v=spf1 -all'], SOA: true }).set('corp.internal', { SOA: true });
  dns.set('10.in-addr.arpa', { SOA: true, TXT: ['v=spf1 -all'] });
  for (const domain of ['db.corp.internal', 'printer.local', 'x.localhost', '1.0.10.in-addr.arpa', 'nas.home.arpa', 'x.lan']) expect(await inspect({ domain, selectors: ['s1'] }), domain).toMatchObject({ zone: null, statuses: { spf: 'missing' } });
  // Through a record of somebody's own: the same words for one that is there as for one that is not.
  const there = await spfOf('v=spf1 include:db.corp.internal -all');
  const not = await spfOf('v=spf1 include:no.corp.internal -all');
  expect(there.message.replace('db.', 'no.')).toBe(not.message);
  expect(dns.asked.filter((one) => /internal|local|arpa|lan$/.test(one))).toEqual([]);
});

it('BIMI needs a logo at an https address, and is looked for where the DMARC record is', async () => {
  dns.set('_dmarc.example.com', { TXT: ['v=DMARC1; p=none'] }).set('default._bimi.example.com', { TXT: ['v=BIMI1; l=https://example.com/l.svg;'] });
  expect((await inspect({ domain: NAME, selectors: [] })).of('bimi')).toMatchObject({ status: 'pass', message: expect.stringContaining('no mail program shows it') });
  dns.set('default._bimi.example.com', { TXT: ['v=BIMI1; l=http://example.com/l.svg'] });
  expect((await inspect({ domain: NAME, selectors: [] })).of('bimi').status).toBe('fail');
});
