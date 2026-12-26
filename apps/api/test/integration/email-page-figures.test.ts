import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { wordsFor } from '@inlet/shared/email';
import { flushPageFigures, notePage, readNewsletterReport } from '../../src/services/email/page-figures.js';
import { localDay } from '../../src/services/analytics-derive.js';
import { startEmailWorker } from '../../src/services/email/worker.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { databaseRow, deliver } from '../setup/mail.js';
import { fill, press, visit } from '../setup/public.js';
import { addPeople, edition } from '../setup/sendings.js';

/** The figures of the pages of a newsletter (Email Newsletters EM-480, EM-481): events, and nobody. */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const N = '/n/harbour-notes';
const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

describe('the figures of the pages of a newsletter', () => {
  let h: Harness;
  let c: Campaigns;
  let fake: FakeProvider;
  let n: Json;
  let issue: Json;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]!, INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await flushPageFigures(h.ctx);
    await h.reset();
    fake = installFakeProvider();
    c = await campaigns(h);
    n = await c.ok('POST', '/newsletters', { name: 'Harbour Notes', languages: ['fr'] });
    issue = await publish('Winter tides');
  });

  const publish = async (name: string) => {
    const made = await c.ok('POST', `/newsletters/${n.id}/issues`, { name, content: { en: edition(name, 'Hello.'), fr: edition('Marées', 'Bonjour.') } });
    return c.ok('POST', `/issues/${made.id}/publish-web`, { revision: made.revision });
  };
  const open = (path: string, headers: Record<string, string> = {}) => visit(h.app, `${N}${path}`, { 'user-agent': BROWSER, ...headers });
  const tell = (body: unknown, headers: Record<string, string> = {}, path = '/seen?language=en') => h.app.inject({ method: 'POST', url: `${N}${path}`, headers: { 'user-agent': BROWSER, 'content-type': 'text/plain;charset=UTF-8', ...headers }, payload: typeof body === 'string' ? body : JSON.stringify(body) });
  const rows = async () => {
    await flushPageFigures(h.ctx);
    return (await h.ctx.db.execute<Json>(sql`select issue_id, language, placement, referrer, views, presses, button_presses, shares, sign_ups, confirmed from email_page_counters order by placement, issue_id, language, referrer`)).rows
      .map((row) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== 0 && value !== '')));
  };
  /** As a browser: the form of the page at this address, posted where it says. */
  const signUp = async (path: string, address: string) => {
    const { body } = await open(path);
    const [, action] = /<form method="post" action="([^"]+)"/.exec(body)!;
    return press(h.app, action!.replaceAll('&amp;', '&'), fill(body, 'subscribe', { email: address }), { 'user-agent': BROWSER });
  };
  const confirm = async (address: string) => {
    await deliver(h.ctx);
    const [, link] = /https:\/\/[^\s"]+(\/e\/c\/[\w-]+)/.exec(fake.accepted.filter((sent) => sent.to.address === address).at(-1)!.text)!;
    const { body } = await visit(h.app, link!);
    return { answer: await press(h.app, link!, fill(body, 'confirm')), again: () => press(h.app, link!, fill(body, 'confirm')) };
  };

  it('counts views and presses with no visitor in any row, and refuses a placement it does not know', async () => {
    const id = issue.id as string;
    await open('/winter-tides', { referer: 'https://www.News.example/a/page?user=ada@example.com', cookie: 'x=1' });
    await open('/winter-tides', { referer: 'https://news.example/other' });
    await open('/winter-tides?language=fr&ref=x');
    await open('/winter-tides', { referer: 'https://inlet.example.com/n/harbour-notes' });
    await open('/winter-tides?ref=ada@example.com', { referer: 'http://192.168.1.20/' });
    await open('');
    await open('/embed', { referer: 'https://shop.example/' });
    for (const press of [{ placement: 'subscribe_button' }, { placement: 'middle_card' }, { placement: 'end_card' }, { placement: 'end_card' }, { placement: 'own_button' }, { placement: 'share_bar', channel: 'x' }, { placement: 'share_bar', channel: 'copy' }]) {
      const answer = await tell({ ...press, issue: 'winter-tides' });
      expect([answer.statusCode, answer.body, answer.headers['set-cookie']]).toEqual([204, '', undefined]);
    }
    const counted = [
      { placement: 'embed', language: 'en', referrer: 'shop.example', views: 1 },
      { placement: 'end_card', language: 'en', issue_id: id, presses: 2 }, { placement: 'middle_card', language: 'en', issue_id: id, presses: 1 }, { placement: 'own_button', language: 'en', issue_id: id, button_presses: 1 },
      { placement: 'reader', language: 'en', issue_id: id, views: 2 }, { placement: 'reader', language: 'en', issue_id: id, referrer: 'news.example', views: 2 }, { placement: 'reader', language: 'fr', issue_id: id, referrer: 'x', views: 1 },
      { placement: 'share_copy', language: 'en', issue_id: id, shares: 1 }, { placement: 'share_x', language: 'en', issue_id: id, shares: 1 },
      { placement: 'subscribe_button', language: 'en', issue_id: id, presses: 1 }, { placement: 'subscribe_page', language: 'en', views: 1 },
    ];
    expect(await rows()).toEqual(counted.map((one) => expect.objectContaining(one)));

    for (const body of [{ placement: 'reader' }, { placement: 'x' }, {}, [], null, 'nonsense', '', { placement: 'end_card', visitor: 'ada' }, { placement: 'end_card', channel: 'x' }, { placement: 'share_bar' }, { placement: 'share_bar', channel: 'fax' }, { placement: 'end_card', issue: 7 }]) {
      expect((await tell(body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await tell({ placement: 'end_card', issue: 'no-such-issue' })).statusCode).toBe(404);
    expect((await tell({ placement: 'end_card' }, {}, 'x/seen')).statusCode).toBe(404);
    expect((await tell('x'.repeat(2_000))).statusCode).toBe(413);
    // Of another site, and of programs that say what they are.
    expect((await tell({ placement: 'end_card', issue: 'winter-tides' }, { 'sec-fetch-site': 'cross-site' })).statusCode).toBe(204);
    for (const agent of ['Googlebot/2.1 (+http://www.google.com/bot.html)', 'curl/8.0', '']) await open('/winter-tides', { 'user-agent': agent });
    await open('/winter-tides', { 'sec-purpose': 'prefetch;prerender' });
    // Nor what was not shown.
    for (const path of ['/no-such-issue', '/feed.xml', '/icon']) await open(path);
    expect(await rows()).toEqual(counted.map((one) => expect.objectContaining(one)));
    // The columns are those of the table, and none could hold a person.
    const { rows: columns } = await h.ctx.db.execute<{ name: string }>(sql`select column_name as name from information_schema.columns where table_name = 'email_page_counters' order by ordinal_position`);
    expect(columns.map(({ name }) => name)).toEqual(['newsletter_id', 'issue_id', 'language', 'placement', 'referrer', 'day', 'views', 'presses', 'button_presses', 'shares', 'sign_ups', 'confirmed']);
  });

  it('a sign-up is a conversion once confirmed', async () => {
    const from = `?from=middle_card&issue=winter-tides&language=fr&ref=x`;
    expect((await signUp(from, 'ada@example.com')).statusCode).toBe(200);
    expect(await rows()).toMatchObject([{ placement: 'middle_card', issue_id: issue.id, language: 'fr', referrer: 'x', sign_ups: 1 }, { placement: 'subscribe_page', language: 'fr', referrer: 'x', views: 1 }]);
    expect((await rows())[0]).not.toHaveProperty('confirmed');
    const { answer, again } = await confirm('ada@example.com');
    // Pressed again, and asked for again by somebody who is subscribed: nothing more.
    const second = await again();
    for (const one of [answer, second]) expect([one.statusCode, one.body.includes(wordsFor('fr').words.confirmationPage.doneTitle)]).toEqual([200, true]);
    await signUp(from, 'ada@example.com');
    const kept = await rows();
    expect(kept.filter((one) => one.confirmed)).toEqual([{ placement: 'middle_card', issue_id: issue.id, language: 'fr', confirmed: 1 }]);
    expect(kept.find((one) => one.sign_ups)).toMatchObject({ sign_ups: 2 });
    // The consent record has the placement.
    const { rows: records } = await h.ctx.db.execute<{ placement: string; state: string }>(sql`select placement, state from email_consent_records order by id`);
    expect(records).toEqual([{ placement: 'middle_card', state: 'pending' }, { placement: 'middle_card', state: 'subscribed' }]);

    // Without double opt-in, at once; an issue that is private names nothing, and a key's subscription is of no page.
    await c.ok('PATCH', `/lists/${n.listId}`, { doubleOptIn: false });
    await c.ok('PATCH', `/issues/${issue.id}`, { revision: issue.revision, public: false });
    await signUp('?from=end_card&issue=winter-tides', 'bob@example.com');
    await c.ok('POST', '/contacts', { address: 'eve@example.com', subscriptions: [{ list: n.listId, consent: 'At the counter' }] });
    expect((await rows()).filter((one) => one.placement === 'end_card')).toEqual([{ placement: 'end_card', language: 'en', sign_ups: 1, confirmed: 1 }]);
    expect((await rows()).reduce((sum, one) => sum + (one.confirmed ?? 0), 0)).toBe(2);
  });

  it('a program that fills the form, an address that is not one and a list that the newsletter’s brings are no figures', async () => {
    const other = await c.ok('POST', '/newsletters', { name: 'Tide Tables' });
    await c.ok('PATCH', `/lists/${n.listId}`, { doubleOptIn: false, alsoSubscribeTo: [other.listId] });
    await c.ok('PATCH', `/lists/${other.listId}`, { doubleOptIn: false });
    const { body } = await open('');
    await press(h.app, `${N}/subscribe?from=subscribe_page&language=en`, fill(body, 'subscribe', { email: 'bot@example.com', homepage: 'https://spam.example' }), { 'user-agent': BROWSER });
    await press(h.app, `${N}/subscribe?from=subscribe_page&language=en`, fill(body, 'subscribe', { email: 'nobody' }), { 'user-agent': BROWSER });
    await signUp('', 'ada@example.com');
    await flushPageFigures(h.ctx);
    const { rows: found } = await h.ctx.db.execute(sql`select newsletter_id, sum(sign_ups)::int as sign_ups, sum(confirmed)::int as confirmed from email_page_counters group by 1`);
    expect(found).toEqual([{ newsletter_id: n.id, sign_ups: 1, confirmed: 1 }]);
  });

  it('holds what it could not write, writes it once, and forgets a newsletter that was deleted', async () => {
    await open('/winter-tides');
    const failing = vi.spyOn(h.ctx.db, 'execute').mockRejectedValueOnce(new Error('away'));
    await expect(flushPageFigures(h.ctx)).rejects.toThrow('away');
    failing.mockRestore();
    await open('/winter-tides');
    expect(await rows()).toMatchObject([{ views: 2 }]);
    expect(await rows()).toMatchObject([{ views: 2 }]);
    await open('/winter-tides');
    await c.ok('DELETE', `/newsletters/${n.id}?confirm=Harbour%20Notes`);
    await flushPageFigures(h.ctx);
    expect(await rows()).toEqual([]);
  });

  it('writes what was noted last as the server stops', async () => {
    const stop = startEmailWorker(h.ctx);
    // The first pass is over, and the next is two seconds away.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await open('/winter-tides');
    await stop();
    expect((await h.ctx.db.execute(sql`select views from email_page_counters`)).rows).toEqual([{ views: 1 }]);
  });

  it.each(['Pacific/Kiritimati', 'Pacific/Pago_Pago'])('counts a view on the day it is in the timezone of the email database: %s', async (timezone) => {
    // They are never on the same day, so one of the two is not that of UTC.
    await h.ctx.db.execute(sql`update email_databases set timezone = ${timezone} where id = ${c.id}`);
    const before = localDay(Date.now(), timezone);
    await open('/winter-tides');
    await flushPageFigures(h.ctx);
    const { rows: [row] } = await h.ctx.db.execute<{ day: string }>(sql`select day::text from email_page_counters`);
    expect([before, localDay(Date.now(), timezone)]).toContain(row!.day);
  });

  it('names so many referrers in a day, and counts the others together', async () => {
    // Past the pages, which would take a while: one visit has shown that they note theirs.
    await open('', { referer: 'https://s0.example/' });
    for (let i = 1; i < 2_010; i += 1) notePage(h.ctx, { timezone: 'UTC' }, { newsletterId: n.id, language: 'en', placement: 'subscribe_page', referrer: `s${i}.example` }, 'views');
    const found = await rows();
    expect(found).toHaveLength(2_001);
    expect(found.find((one) => one.referrer === 'other')).toMatchObject({ views: 10 });
  });

  it('the report shows readers, the way from a view to a subscription, by placement and by issue, and what each issue did by mail', async () => {
    await addPeople(h.ctx, c.id, 2, { lists: [n.listId], language: 'fr' });
    const sent = await c.ok('POST', `/newsletters/${n.id}/issues`, { name: 'Spring tides', content: { en: edition('Spring tides', 'Hello.') } });
    await c.ok('POST', `/sendings/${sent.id}/send`, { confirmRecipientCount: 2 });
    await c.leave();
    await open('/winter-tides', { referer: 'https://news.example/' });
    await tell({ placement: 'end_card', issue: 'winter-tides' });
    await tell({ placement: 'share_bar', channel: 'linkedin', issue: 'winter-tides' });
    await signUp('?from=end_card&issue=winter-tides&ref=news.example', 'ada@example.com');
    await confirm('ada@example.com');
    await c.ok('POST', '/contacts', { address: 'p1@example.com', subscriptions: [{ list: n.listId, state: 'unsubscribed' }] });
    await flushPageFigures(h.ctx);
    await h.ctx.db.execute(sql`insert into email_page_counters (newsletter_id, language, placement, day, views) values (${n.id}, 'en', 'subscribe_page', current_date - 20, 5), (${n.id}, 'en', 'subscribe_page', current_date - 400, 7)`);
    const report = await c.ok('GET', `/newsletters/${n.id}/report?days=30`);
    expect(report).toMatchObject({
      newsletterId: n.id, days: 30, readers: { now: 2, gained: 1, lost: 1, days: [{ gained: 1, lost: 1 }], languages: [{ language: 'en', readers: 1 }, { language: 'fr', readers: 1 }] },
      pages: { total: { views: 7, presses: 1, shares: 1, signUps: 1, confirmed: 1 }, shares: [{ channel: 'copy', shares: 0 }, { channel: 'x', shares: 0 }, { channel: 'linkedin', shares: 1 }, { channel: 'email', shares: 0 }], referrers: [{ referrer: 'news.example', views: 2, signUps: 1 }] },
    });
    expect(report.pages.placements).toEqual([
      expect.objectContaining({ placement: 'subscribe_page', views: 6 }), expect.objectContaining({ placement: 'reader', views: 1 }), expect.objectContaining({ placement: 'end_card', views: 0, presses: 1, signUps: 1, confirmed: 1 }),
    ]);
    expect(report.issues).toEqual([
      expect.objectContaining({ id: sent.id, name: 'Spring tides', mail: expect.objectContaining({ recipients: 2 }), pages: expect.objectContaining({ views: 0 }) }),
      expect.objectContaining({ id: issue.id, name: 'Winter tides', mail: null, pages: expect.objectContaining({ views: 1, presses: 1, signUps: 1, confirmed: 1 }) }),
    ]);
    expect((await c.ok('GET', `/newsletters/${n.id}/report?days=7`)).pages.total.views).toBe(2);
    expect((await c.ask('GET', `/newsletters/${n.id}/report?days=8`)).statusCode).toBe(400);
    expect((await readNewsletterReport(h.ctx, await databaseRow(h.ctx, c.id), n.id, 365)).pages.total.views).toBe(7);
  });
});

describe('the limits of the pages of a newsletter', () => {
  const start = async (trusted: string) => {
    const h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]!, INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com', INLET_DISABLE_RATE_LIMITS: 'false', INLET_LIMIT_EMAIL_PREFERENCES_PER_ADDRESS_PER_MINUTE: '5', INLET_TRUSTED_PROXIES: trusted });
    installFakeProvider();
    const c = await campaigns(h);
    const n = await c.ok('POST', '/newsletters', { name: 'Harbour Notes' });
    const made = await c.ok('POST', `/newsletters/${n.id}/issues`, { name: 'Winter tides', content: { en: edition('Winter tides', 'Hello.') } });
    await c.ok('POST', `/issues/${made.id}/publish-web`, { revision: made.revision });
    return h;
  };
  const seen = (h: Harness, ip: string) => h.app.inject({ method: 'POST', url: `${N}/seen`, headers: { 'x-forwarded-for': ip }, payload: JSON.stringify({ placement: 'end_card', issue: 'winter-tides' }) });

  it('EM-480: so many presses a minute for each client address, behind a proxy that is named', async () => {
    const h = await start('true');
    const answers = [];
    for (let i = 0; i < 6; i += 1) answers.push(await seen(h, '203.0.113.1'));
    expect(answers.map(({ statusCode }) => statusCode)).toEqual([204, 204, 204, 204, 204, 429]);
    expect(Number(answers[5]!.headers['retry-after'])).toBeGreaterThan(0);
    expect((await seen(h, '203.0.113.2')).statusCode).toBe(204);
    await h.close();
  });

  it.each(['/winter-tides', '/feed.xml', '/sitemap.xml', '/image?issue=winter-tides', '/icon'])('so many visits of %s', async (path) => {
    const h = await start('true');
    const from = async (ip: string) => (await visit(h.app, `${N}${path}`, { 'x-forwarded-for': ip })).statusCode;
    const answers = [];
    for (let i = 0; i < 6; i += 1) answers.push(await from('203.0.113.1'));
    expect(answers).toEqual([200, 200, 200, 200, 200, 429]);
    expect(await from('203.0.113.2')).toBe(200);
    await h.close();
  });

  it('EM-480: so many presses a minute for a newsletter, whoever asks, and its pages go on', async () => {
    const h = await start('false');
    const answers = new Map<number, number>();
    for (let i = 0; i < 1_005; i += 1) {
      const { statusCode } = await seen(h, '203.0.113.1');
      answers.set(statusCode, (answers.get(statusCode) ?? 0) + 1);
    }
    expect([...answers]).toEqual([[204, 1_000], [429, 5]]);
    expect((await visit(h.app, `${N}/winter-tides`)).statusCode).toBe(200);
    await h.close();
  });
});
