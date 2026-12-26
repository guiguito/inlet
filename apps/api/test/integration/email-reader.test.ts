import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import * as shared from '@inlet/shared/email';
import { markdownToBlocks, wordsFor } from '@inlet/shared/email';
import { emailSendings } from '../../src/db/schema.js';
import { flushPageFigures } from '../../src/services/email/page-figures.js';
import * as issues from '../../src/services/email/issues.js';
import { asAdmin, createProject } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { visit } from '../setup/public.js';
import { addPeople, edition } from '../setup/sendings.js';

/** Issues on the web (Email Newsletters EM-466 to EM-469): who may open them, what they show, and what somebody hostile may write in them. */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ORIGIN = 'https://inlet.example.com';
const N = '/n/harbour-notes';

function elements(html: string): Tree.Element[] {
  const out: Tree.Element[] = [];
  const walk = (node: Tree.ParentNode) => node.childNodes.forEach((child) => { if ('tagName' in child) { out.push(child); walk(child); } });
  walk(parse(html));
  return out;
}
const attr = (element: Tree.Element | undefined, name: string) => element?.attrs.find((one) => one.name === name)?.value;
const textOf = (node: Tree.Node): string => ('value' in node ? node.value : 'childNodes' in node ? node.childNodes.map(textOf).join('') : '');
const unescaped = (xml: string) => xml.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const items = (feed: string) => [...feed.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, one]) => Object.fromEntries([...one!.matchAll(/<([\w:]+)[^>]*>([^<]*)<\/\1>/g)].map(([, name, value]) => [name, unescaped(value!)])));

describe('the reader of a newsletter, its archive and its feed', () => {
  let h: Harness;
  let c: Campaigns;
  let fake: FakeProvider;
  let n: Json;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]!, INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: ORIGIN });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    c = await campaigns(h);
    n = await c.ok('POST', '/newsletters', { name: 'Harbour Notes', description: 'The sea, weekly.', languages: ['fr', 'ar'], timezone: 'Europe/Paris' });
  });

  const change = async (more: Json) => void (n = await c.ok('PATCH', `/newsletters/${n.id}`, { revision: n.revision, ...more }));
  const issue = (name: string, content: Json = { en: edition(name, 'Hello.') }, more: Json = {}) => c.ok('POST', `/newsletters/${n.id}/issues`, { name, content, ...more });
  const publish = async (name: string, content?: Json, more?: Json) => {
    const made = await issue(name, content, more);
    return c.ok('POST', `/issues/${made.id}/publish-web`, { revision: made.revision });
  };
  const open = (path: string, headers: Record<string, string> = {}) => visit(h.app, `${N}${path}`, headers);
  const status = async (path: string, headers?: Record<string, string>) => (await open(path, headers)).statusCode;
  const blocks = (markdown: string, subject = 'Tides') => ({ format: 'blocks', subject, preheader: 'What the sea did', blocks: markdownToBlocks(markdown).blocks });
  const send = async (id: string, people = 1) => {
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: people });
    await c.leave();
  };
  const ALL = 'Hello {{first_name | "you"}}{{last_name}}, of {{list_name}}. {% if tag == "vip" %}FOR VIP{% elif attr.plan == "pro" %}FOR PRO{% else %}For all{% endif %} {% if first_name %}KNOWN{% endif %}\n\n[Your page]({{preferences_url}}) and [the site](https://a.example/{{first_name}})\n\n[CTA: Leave -> {{unsubscribe_url}}]\n\n[See it on the web]({{web_version_url}})\n\n:::html\n<p title="{{email}}">Raw {{first_name}}</p>\n:::';

  it('the reader and the feed show no braces, no condition and no personal link for an issue that uses all of them', async () => {
    await addPeople(h.ctx, c.id, 1, { lists: [n.listId], firstName: 'Zelda' });
    await h.ctx.db.execute(sql`insert into email_attribute_keys (email_database_id, key) values (${c.id}, 'plan')`);
    const made = await issue('{{first_name}} and the tides', { en: { ...blocks(ALL, '{{first_name}}, the tides'), preheader: 'For {{first_name | "you"}}' } });
    await send(made.id);
    expect(fake.accepted.map(({ subject }) => subject)).toEqual(['Zelda, the tides']);
    const page = await open(`/${made.issue.slug}`);
    expect(page.statusCode).toBe(200);
    const feed = await open('/feed.xml');
    expect(feed.headers['content-type']).toBe('application/rss+xml; charset=utf-8');
    const [item] = items(feed.body);
    for (const shown of [page.body, item!['content:encoded']!]) {
      expect(textOf(parse(shown))).toContain('Hello you, of Harbour Notes. For all');
      expect(shown).toContain('the site');
      expect(shown).not.toMatch(/\{\{|\{%|FOR VIP|FOR PRO|KNOWN|Zelda|p1@example|Your page|Leave|See it on the web|\/e\/[a-z]\//);
    }
    expect(feed.body).not.toMatch(/\{\{|\{%|Zelda|\/e\/[a-z]\//);
    expect([item!.title, item!.description]).toEqual(['and the tides', 'For you']);
    // Deleting what a tag names unpublishes nothing.
    await h.ctx.db.execute(sql`delete from email_attribute_keys where email_database_id = ${c.id}`);
    await change({ words: {} });
    expect((await open(`/${made.issue.slug}`)).statusCode).toBe(200);
  });

  it('the archive off: the issue, its image, the feed and the sitemap are 404', async () => {
    await publish('Winter tides');
    const paths = ['/winter-tides', '/image?issue=winter-tides', '/feed.xml', '/sitemap.xml'];
    for (const path of paths) expect(await status(path), path).toBe(200);
    await change({ pages: { archive: false } });
    const none = await open('/no-such-issue');
    for (const path of paths) {
      const { statusCode, body, headers: { date: _, ...headers } } = await open(path);
      expect([statusCode, body, headers], path).toEqual([404, none.body, (({ date: __, ...rest }) => rest)(none.headers)]);
    }
    expect([await status(''), await status('/icon'), await status('/image')]).toEqual([200, 200, 200]);
    expect((await open('')).body).not.toContain('Winter tides');
  });

  it('each switch closes its own page, and nothing leads to one that is closed', async () => {
    await publish('Winter tides');
    expect((await open('')).body).toContain(`<a href="${N}/winter-tides">`);
    await change({ pages: { reader: false } });
    expect([await status('/winter-tides'), await status('/image?issue=winter-tides'), await status('/feed.xml')]).toEqual([404, 404, 200]);
    // The title is there, and no link.
    expect((await open('')).body).toMatch(/<li><b>Winter tides<\/b>/);
    expect((await open('/sitemap.xml')).body).not.toContain('winter-tides');
    expect(items((await open('/feed.xml')).body)).toMatchObject([{ title: 'Winter tides', guid: expect.stringMatching(/^iss_\w+:en$/) }]);
    expect((await open('/feed.xml')).body).not.toContain('winter-tides');
    expect((await h.app.inject({ method: 'POST', url: `${N}/seen`, payload: JSON.stringify({ placement: 'end_card', issue: 'winter-tides' }) })).statusCode).toBe(404);
    await change({ pages: { reader: true, feed: false, subscribe: false } });
    const page = await open('/winter-tides');
    expect([page.statusCode, await status('/feed.xml'), await status('')]).toEqual([200, 404, 404]);
    // Nor to the form, nor to the feed.
    expect(page.body).not.toMatch(/feed\.xml|class="go"|class="card"/);
    expect((await open('/sitemap.xml')).body.match(/<loc>[^<]+/g)).toEqual([`<loc>${ORIGIN}${N}/winter-tides`]);
  });

  it('a private issue is 404, and its reader still opens it from the message', async () => {
    await addPeople(h.ctx, c.id, 1, { lists: [n.listId] });
    const made = await issue('Winter tides', { en: { format: 'text', subject: 'Winter tides', text: 'Hello. {{web_version_url}}' } });
    await send(made.id);
    expect(await status('/winter-tides')).toBe(200);
    await c.ok('PATCH', `/issues/${made.id}`, { revision: (await c.ok('GET', `/issues/${made.id}`)).revision, public: false });
    const none = await open('/no-such-issue');
    for (const path of ['/winter-tides', '/image?issue=winter-tides', '/winter-tides?language=fr']) {
      const answer = await open(path);
      expect([answer.statusCode, answer.body, answer.headers['cache-control']], path).toEqual([404, none.body, none.headers['cache-control']]);
    }
    const seen = (slug: string) => h.app.inject({ method: 'POST', url: `${N}/seen`, payload: JSON.stringify({ placement: 'end_card', issue: slug }) });
    const [hidden, absent] = [await seen('winter-tides'), await seen('no-such-issue')];
    expect([hidden.statusCode, hidden.body]).toEqual([404, absent.body]);
    expect((await open('/feed.xml')).body).not.toMatch(/Winter|winter/);
    expect((await open('/sitemap.xml')).body).not.toContain('winter');
    const [, link] = /https:\/\/inlet\.example\.com(\/e\/w\/\S+)/.exec(fake.accepted[0]!.text)!;
    await change({ pages: { archive: false, reader: false } });
    const own = await visit(h.app, link!);
    expect([own.statusCode, own.body.includes('Hello.')]).toEqual([200, true]);
  });

  it('a member sees an unsent issue, not counted', async () => {
    await issue('Winter tides', { en: blocks('The draft.') });
    const { cookie } = h;
    const none = await open('/winter-tides');
    expect(none.statusCode).toBe(404);
    const page = await open('/winter-tides', { cookie });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('The draft.');
    expect(page.body).toContain(wordsFor('en').words.readerPage.preview);
    // Nobody's cache keeps it, no search engine lists it, and it tells nothing: it has no script.
    expect([page.headers['cache-control'], page.headers['etag'], page.headers['x-robots-tag']]).toEqual(['no-store, no-cache, must-revalidate, private', undefined, 'noindex, nofollow']);
    expect(page.body).not.toMatch(/<script|data-seen=/);
    const image = await open('/image?issue=winter-tides', { cookie });
    expect([image.statusCode, image.headers['cache-control']]).toEqual([200, page.headers['cache-control']]);
    await flushPageFigures(h.ctx);
    expect((await h.ctx.db.execute(sql`select 1 from email_page_counters`)).rows).toEqual([]);
    // Somebody who is signed in and is not of the team.
    const other = await createProject(h, 'Another');
    const { token } = (await asAdmin(h, 'POST', `/v1/projects/${other}/invitations`, { role: 'admin' })).json();
    await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, payload: { email: 'eve@example.com', password: 'a-long-enough-password' } });
    const eve = await open('/winter-tides', { cookie: await signIn(h.app, 'eve@example.com', 'a-long-enough-password') });
    expect([eve.statusCode, eve.body]).toEqual([404, none.body]);
  });

  it('the feed holds the last 25 with stable identifiers, one per language', async () => {
    for (let i = 1; i <= 26; i += 1) await publish(`Issue ${i}`, { en: edition(`Issue ${i}`, `Text ${i}.`), ...(i === 26 ? { fr: edition('Numéro 26', 'Texte 26.') } : {}) });
    const [en, fr] = [items((await open('/feed.xml')).body), items((await open('/feed.xml?language=fr-CA')).body)];
    expect(en.map(({ title }) => title)).toEqual(Array.from({ length: 25 }, (_, i) => `Issue ${26 - i}`));
    expect([fr[0]!.title, fr[1]!.title, fr.length]).toEqual(['Numéro 26', 'Issue 25', 25]);
    expect(fr[0]!['content:encoded']).toContain('Texte 26.');
    expect(new Set([...en, ...fr].map(({ guid }) => guid)).size).toBe(50);
    expect(fr[0]!.link).toBe(`${ORIGIN}${N}/issue-26?language=fr&ref=feed`);
    // Another address, another title: the same items.
    const [{ id }] = await h.ctx.db.select({ id: emailSendings.id }).from(emailSendings).where(eq(emailSendings.slug, 'issue-26')) as [{ id: string }];
    await c.ok('PATCH', `/issues/${id}/web-page`, { revision: (await c.ok('GET', `/issues/${id}`)).revision, title: 'Issue 26, corrected' });
    await change({ slug: 'harbour-letter' });
    const moved = await open('/feed.xml?language=fr');
    expect([moved.statusCode, moved.headers.location]).toEqual([302, '/n/harbour-letter/feed.xml?language=fr']);
    const after = items((await visit(h.app, '/n/harbour-letter/feed.xml')).body);
    expect(after.map(({ guid }) => guid)).toEqual(en.map(({ guid }) => guid));
    expect(after[0]).toMatchObject({ title: 'Issue 26, corrected', link: `${ORIGIN}/n/harbour-letter/issue-26?ref=feed`, 'atom:updated': expect.stringMatching(/^20/) });
  });

  it('canonical, hreflang, direction, Article data', async () => {
    await publish('Winter tides', { en: blocks('The sea.', 'Winter tides'), fr: blocks('La mer.', 'Les marées d’hiver'), ar: blocks('البحر.', 'مد الشتاء'), de: { ...blocks('Unfertig.'), subject: '' } });
    const address = `${ORIGIN}${N}/winter-tides`;
    const read = async (path: string, headers: Record<string, string> = {}) => {
      const answer = await open(path, headers);
      const all = elements(answer.body);
      const link = (rel: string) => all.filter((one) => one.tagName === 'link' && attr(one, 'rel') === rel);
      return {
        answer, all, root: all[0], h1: textOf(all.find((one) => one.tagName === 'h1')!), canonical: attr(link('canonical')[0], 'href'), languages: Object.fromEntries(link('alternate').filter((one) => attr(one, 'hreflang')).map((one) => [attr(one, 'hreflang'), attr(one, 'href')])),
        meta: (name: string) => attr(all.find((one) => one.tagName === 'meta' && (attr(one, 'property') ?? attr(one, 'name')) === name), 'content'),
        data: JSON.parse(textOf(all.find((one) => attr(one, 'type') === 'application/ld+json')!)) as Json, feed: attr(link('alternate').find((one) => attr(one, 'type') === 'application/rss+xml'), 'href'),
      };
    };
    const en = await read('/winter-tides');
    expect(en).toMatchObject({ h1: 'Winter tides', canonical: address, languages: { 'x-default': address, en: address, fr: `${address}?language=fr`, ar: `${address}?language=ar` }, feed: `${ORIGIN}${N}/feed.xml` });
    expect(en.languages).not.toHaveProperty('de');
    expect([en.meta('description'), en.meta('og:title'), en.meta('og:type'), en.meta('og:url'), en.meta('og:image')]).toEqual(['What the sea did', 'Winter tides', 'article', address, `${ORIGIN}${N}/image?issue=winter-tides`]);
    expect(en.data).toMatchObject({ '@type': 'Article', headline: 'Winter tides', inLanguage: 'en', mainEntityOfPage: address, datePublished: expect.stringMatching(/Z$/) });
    // Whatever led there, and in the language of the browser when the address names none.
    const fr = await read('/winter-tides?ref=x', { 'accept-language': 'fr-CA,en;q=0.5' });
    expect(fr).toMatchObject({ h1: 'Les marées d’hiver', canonical: `${address}?language=fr`, languages: en.languages });
    expect([attr(fr.root, 'lang'), attr(fr.root, 'dir'), fr.answer.headers['vary'], fr.meta('og:image')]).toEqual(['fr', 'ltr', 'accept-language', `${ORIGIN}${N}/image?language=fr&issue=winter-tides`]);
    const ar = await read('/winter-tides?language=ar', { 'accept-language': 'fr' });
    expect([ar.h1, attr(ar.root, 'lang'), attr(ar.root, 'dir'), ar.data.inLanguage]).toEqual(['مد الشتاء', 'ar', 'rtl', 'ar']);
    // The subscribe page says the same of itself.
    const own = (await open('?language=fr')).body;
    expect(own).toContain(`<link rel="canonical" href="${ORIGIN}${N}?language=fr">`);
    expect(own).toContain(`<link rel="alternate" hreflang="x-default" href="${ORIGIN}${N}">`);
    expect(own).not.toContain('ld+json');
    // Another slug: the former address leads to the page, which says the new one of itself.
    await change({ slug: 'harbour-letter' });
    const moved = await open('/winter-tides?language=fr&ref=x');
    expect([moved.statusCode, moved.headers.location]).toEqual([302, '/n/harbour-letter/winter-tides?language=fr&ref=x']);
    // What nobody may open leads nowhere from there either.
    await issue('A draft');
    for (const path of ['/no-such-issue', '/a-draft', '/image?issue=a-draft']) expect(await status(path), path).toBe(404);
    expect((await visit(h.app, '/n/harbour-letter/winter-tides')).body).toContain(`<link rel="canonical" href="${ORIGIN}/n/harbour-letter/winter-tides">`);
    await c.ok('PATCH', `/newsletters/${n.id}`, { revision: n.revision, pages: { noindex: true } });
    const quiet = await visit(h.app, '/n/harbour-letter/winter-tides');
    expect([quiet.headers['x-robots-tag'], quiet.body.includes('name="robots"')]).toEqual(['noindex, nofollow', true]);
  });

  it('an address that readers may hold is not changed, so that no issue needs a redirect', async () => {
    const made = await publish('Winter tides');
    expect((await c.ask('PATCH', `/issues/${made.id}`, { revision: made.revision, slug: 'spring-tides' })).statusCode).toBe(409);
  });

  it('says whether the address may still change, of a private one too', async () => {
    const fixed = async (id: string) => (await c.ok('GET', `/issues/${id}`)).issue.addressFixed;
    const draft = await issue('Spring tides');
    expect(await fixed(draft.id)).toBe(false);
    const made = await publish('Winter tides');
    await c.ok('PATCH', `/issues/${made.id}`, { revision: made.revision, public: false });
    expect((await c.ok('GET', `/issues/${made.id}`)).issue).toMatchObject({ onWeb: false, publishedAt: null, addressFixed: true });
  });

  it('a title cannot add markup to the page, the feed, the data or the image', async () => {
    const HOSTILE = '</script><!--<script>alert(1)</script><img src=x onerror=alert(1)>]]>&"\' <a href="file:///etc/passwd">';
    const SHORT = HOSTILE.slice(0, 60);
    await change({ name: HOSTILE, words: { en: { shareBar: HOSTILE, endCard: { title: HOSTILE, text: HOSTILE, button: SHORT }, middleCard: { title: HOSTILE }, subscribeButton: SHORT, ownButton: { label: SHORT, url: 'https://a.example/?q="><script>' }, headline: HOSTILE, description: HOSTILE } }, pages: { ownButton: true } });
    const made = await publish('Plain', { en: { ...edition('Plain', 'word '.repeat(200)), preheader: HOSTILE } });
    const before = elements((await open('/plain')).body).map((one) => one.tagName);
    await c.ok('PATCH', `/issues/${made.id}/web-page`, { revision: made.revision, title: `Plain ${HOSTILE}` });
    const page = await open('/plain');
    const all = elements(page.body);
    // The correction adds its line, with a date, and nothing else is there that was not.
    expect(all.map((one) => one.tagName).filter((name) => name === 'script' || name === 'img' || name === 'a')).toEqual(before.filter((name) => name === 'script' || name === 'img' || name === 'a'));
    expect(all.flatMap((one) => one.attrs).filter(({ name }) => name.startsWith('on'))).toEqual([]);
    expect(all.filter((one) => one.tagName === 'script')).toHaveLength(2);
    expect(textOf(all.find((one) => one.tagName === 'h1')!)).toBe(`Plain ${HOSTILE}`);
    expect(JSON.parse(textOf(all.find((one) => attr(one, 'type') === 'application/ld+json')!))).toMatchObject({ headline: `Plain ${HOSTILE}`, author: { name: 'Harbour' } });
    // Its script runs because of its hash, and no other would.
    expect(page.headers['content-security-policy']).toMatch(/script-src 'sha256-[^']+';/);
    expect(page.headers['content-security-policy']).not.toMatch(/script-src[^;]*unsafe/);
    const feed = (await open('/feed.xml')).body;
    expect(items(feed)[0]!.title).toBe(`Plain ${HOSTILE}`);
    expect(feed).not.toMatch(/<script|<img|<!--|\]\]>/);
    expect(feed.match(/<item>/g)).toHaveLength(1);
    for (const path of ['/image?issue=plain', '/image', '/icon']) {
      const image = await open(path);
      expect([image.statusCode, image.headers['content-type']]).toEqual([200, 'image/png']);
      expect(await sharp(image.rawPayload).metadata()).toMatchObject(path === '/icon' ? { width: 180, height: 180 } : { width: 1200, height: 630 });
    }
    expect((await open('')).body.match(/<script/g)).toBeNull();
  });

  it('the button of the team leads to a site, and to nothing else', async () => {
    const made = await publish('Winter tides');
    const link = async () => attr(elements((await open('/winter-tides')).body).find((one) => attr(one, 'data-press') === 'own_button'), 'href');
    for (const url of ['javascript:alert(1)', 'data:text/html,x', 'mailto:a@example.com', '//a.example']) expect((await c.ask('PATCH', `/newsletters/${n.id}`, { revision: n.revision, words: { en: { ownButton: { label: 'Shop', url } } } })).statusCode, url).toBe(400);
    await change({ words: { en: { ownButton: { label: 'Shop', url: 'https://shop.example' } } } });
    expect(await link()).toBeUndefined();
    await change({ pages: { ownButton: true } });
    expect(await link()).toBe('https://shop.example/');
    // Whatever was stored in another way.
    await h.ctx.db.execute(sql`update email_newsletters set words = ${JSON.stringify({ en: { ownButton: { label: 'Shop', url: 'javascript:alert(1)' } } })}::jsonb where id = ${n.id}`);
    expect(await link()).toBeUndefined();
    expect(made.id).toMatch(/^iss_/);
  });

  it('is asked again at each visit, and stops at once when it is corrected or made private', async () => {
    const made = await publish('Winter tides');
    for (const path of ['/winter-tides', '/feed.xml', '/sitemap.xml', '/image?issue=winter-tides']) {
      const first = await open(path);
      expect(first.headers['cache-control'], path).toBe('public, no-cache');
      const again = await open(path, { 'if-none-match': `W/${first.headers['etag']}, "x"` });
      expect([again.statusCode, again.body, again.headers['etag']], path).toEqual([304, '', first.headers['etag']]);
    }
    const etag = (await open('/winter-tides')).headers['etag'] as string;
    const corrected = await c.ok('PATCH', `/issues/${made.id}/web-page`, { revision: made.revision, content: { en: edition('Winter tides', 'Corrected.') } });
    const page = await open('/winter-tides', { 'if-none-match': etag });
    expect([page.statusCode, page.body.includes('Corrected.')]).toEqual([200, true]);
    expect(page.body).toContain('Corrected on ');
    await c.ok('PATCH', `/issues/${made.id}`, { revision: corrected.revision, public: false });
    for (const path of ['/winter-tides', '/image?issue=winter-tides']) expect(await status(path, { 'if-none-match': page.headers['etag'] as string })).toBe(404);
  });

  it('a link domain has the addresses, whichever host the page is opened at', async () => {
    await publish('Winter tides');
    h.ctx.env.linkDomains.push('links.harbour.example');
    try {
      await h.ctx.db.execute(sql`update email_databases set link_domain = 'links.harbour.example', link_domain_verified_at = now() where id = ${c.id}`);
      const { body } = await open('/winter-tides');
      expect(body).toContain(`<link rel="canonical" href="https://links.harbour.example${N}/winter-tides">`);
      expect(body).toContain(`content="https://links.harbour.example${N}/image?issue=winter-tides"`);
      expect(items((await open('/feed.xml')).body)[0]!.guid).toMatch(/^iss_\w+:en$/);
    } finally {
      h.ctx.env.linkDomains.length = 0;
    }
  });

  it('a link domain answers for the newsletters of its own email database alone', async () => {
    const [mine, theirs] = ['links.harbour.example', 'links.shop.example'];
    await publish('Winter tides');
    const other = await campaigns(h, c.projectId);
    const shop = await other.ok('POST', '/newsletters', { name: 'Shop Letter', timezone: 'Europe/Paris' });
    const made = await other.ok('POST', `/newsletters/${shop.id}/issues`, { name: 'Sales', content: { en: edition('Sales', 'Hello.') } });
    await other.ok('POST', `/issues/${made.id}/publish-web`, { revision: made.revision });
    await other.ok('PATCH', `/newsletters/${shop.id}`, { revision: shop.revision, slug: 'the-shop' });
    const pages = (slug: string, at: string) => ['', '/embed', `/${at}`, '/feed.xml', '/sitemap.xml', '/image', `/image?issue=${at}`, '/icon'].map((path) => `/n/${slug}${path}`);
    const [ours, others] = [pages('harbour-notes', 'winter-tides'), [...pages('the-shop', 'sales'), '/n/shop-letter']];
    const statuses = async (paths: string[], headers: Record<string, string>) => [...new Set(await Promise.all(paths.map(async (path) => (await visit(h.app, path, headers)).statusCode)))].toSorted();
    const press = async (slug: string, host: string) => Promise.all([
      h.app.inject({ method: 'POST', url: `/n/${slug}/subscribe`, headers: { host, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'email=a%40example.com' }),
      h.app.inject({ method: 'POST', url: `/n/${slug}/seen`, headers: { host }, payload: '{"placement":"own_button"}' }),
    ]).then((answers) => answers.map(({ statusCode }) => statusCode));
    h.ctx.env.linkDomains.push(mine, theirs);
    try {
      // Listed, and of no email database yet: as the deployment's own address.
      expect(await statuses(others, { host: mine })).toEqual([200, 302]);
      await h.ctx.db.execute(sql`update email_databases set link_domain = ${mine}, link_domain_verified_at = now() where id = ${c.id}`);
      await h.ctx.db.execute(sql`update email_databases set link_domain = ${theirs}, link_domain_verified_at = now() where id = ${other.id}`);
      expect([await statuses(ours, { host: mine }), await statuses(others, { host: mine }), await statuses(ours, { host: `${theirs}:443` }), await statuses(others, { host: theirs })]).toEqual([[200], [404], [404], [200, 302]]);
      expect([await press('harbour-notes', mine), await press('the-shop', mine)]).toEqual([[200, 204], [404, 404]]);
      const refused = await visit(h.app, '/n/the-shop', { host: mine });
      expect(refused.body).toBe((await visit(h.app, '/n/nowhere', { host: mine })).body);
      // The deployment's own address, and a name nobody listed, which gains nothing that the deployment does not show.
      for (const host of ['inlet.example.com', 'evil.example']) expect([await statuses(ours, { host }), await statuses(others, { host })]).toEqual([[200], [200, 302]]);
    } finally {
      h.ctx.env.linkDomains.length = 0;
    }
  });

  it('a newsletter that anybody asks for in odd ways answers 404 and never an error', async () => {
    await publish('Winter tides');
    for (const path of ['/Winter-Tides', '/winter-tides%00', '/..%2f', '/%E2%82%AC', '/winter-tides/', '/winter-tides/more', '/image?issue=', '/image?issue=a&issue=b', '/seen', '/subscribe']) expect(await status(path), path).toBe(404);
    expect(await status('/winter-tides?language=xx-nonsense&language=fr&ref=%00&issue=1')).toBe(200);
    expect((await h.app.inject({ method: 'HEAD', url: `${N}/winter-tides` })).statusCode).toBe(200);
  });

  it('makes a feed of long issues once, whoever asks and in whatever language, until something of it changes', async () => {
    const long = (subject: string) => ({ format: 'blocks', subject, preheader: '', blocks: Array.from({ length: 300 }, () => ({ type: 'text', text: `**Rope** and [tides](https://a.example/x) ${'word '.repeat(60)}` })) });
    const made: Json[] = [];
    for (let i = 0; i < 25; i += 1) made.push(await publish(`Issue ${i}`, { en: long(`Issue ${i}`), fr: long(`Numéro ${i}`), ar: long(`عدد ${i}`) }));
    const compiled = vi.spyOn(shared, 'compileContent');
    const paths = ['/feed.xml', '/feed.xml?language=fr', '/feed.xml?language=ar'];
    const first = (await Promise.all([...paths, ...paths].map((path) => open(path)))).map(({ body }) => body);
    expect(compiled).toHaveBeenCalledTimes(75);
    for (const [at, path] of paths.entries()) expect((await open(path)).body === first[at], path).toBe(true);
    expect(compiled).toHaveBeenCalledTimes(75);
    // Each thing it is made of makes it anew.
    await c.ok('PATCH', `/issues/${made[3]!.id}/web-page`, { revision: made[3]!.revision, title: 'Corrected' });
    expect(items((await open('/feed.xml')).body).map(({ title }) => title)).toContain('Corrected');
    await c.ok('PATCH', `/issues/${made[4]!.id}`, { revision: made[4]!.revision, public: false });
    expect(items((await open('/feed.xml')).body).map(({ title }) => title)).not.toContain('Issue 4');
    await change({ words: { en: { description: 'By the sea.' } } });
    expect((await open('/feed.xml')).body).toContain('<description>By the sea.</description>');
    await c.ok('PATCH', `/lists/${n.listId}`, { public: false });
    expect((await open('/feed.xml')).body).toContain(`<link>${ORIGIN}${N}/feed.xml</link>`);
    compiled.mockRestore();
  });

  it('keeps no feed under what it was made of before, when an issue is published while it is read', async () => {
    await publish('Winter tides');
    const late = await issue('Spring tides');
    const { publicIssuesStamp } = issues;
    const read = vi.spyOn(issues, 'publicIssuesStamp').mockImplementationOnce(async (...asked) => {
      const before = await publicIssuesStamp(...asked);
      late.revision = (await c.ok('POST', `/issues/${late.id}/publish-web`, { revision: late.revision })).revision;
      return before;
    });
    try {
      expect(items((await open('/feed.xml')).body).map(({ title }) => title)).toEqual(['Spring tides', 'Winter tides']);
      await c.ok('PATCH', `/issues/${late.id}`, { revision: late.revision, public: false });
      expect(items((await open('/feed.xml')).body).map(({ title }) => title)).toEqual(['Winter tides']);
    } finally {
      read.mockRestore();
    }
  });
});
