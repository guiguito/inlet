import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailContacts, emailContentVersions, emailMessageEvents, emailMessages, emailPendingErasures, type EmailDatabaseRow } from '../../src/db/schema.js';
import { chooseTracking } from '../../src/services/email/consent.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import type { OutgoingMessage } from '../../src/services/email/providers/contract.js';
import { trackedPath } from '../../src/services/email/public-tokens.js';
import { freezeContent } from '../../src/services/email/content.js';
import { flushTracking, noteTracked } from '../../src/services/email/tracking.js';
import { forgetTrackedLinks, trackedLink } from '../../src/services/email/tracked-links.js';
import { startEmailWorker } from '../../src/services/email/worker.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, BATCHES_WITH_KEYS, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, countersAndTruth, databaseRow, deliver, marketingVersion, messagesOf, stageBulk } from '../setup/mail.js';
import { fill, linkOf, press, visit } from '../setup/public.js';

/** Tracked links and images (Email PRD EM-250 to EM-255, 7.1), with the criteria of Email Delivery section 6 that name them. */
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const BROWSER = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0' };
const BODY = 'Hello {{first_name}}. [One](https://shop.example/one?a=1&b=2), [two](https://shop.example/two), [three](https://shop.example/thrée), [yours](https://shop.example/{{first_name}}), [quiet](https://shop.example/quiet){untracked}, [mail](mailto:a@shop.example)';

describe('email tracking', () => {
  let h: Harness;
  let id: string;
  let database: EmailDatabaseRow;
  let fake: FakeProvider;
  const call = (method: Method, path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]!, INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await flushTracking(h.ctx);
    await h.reset();
    fake = installFakeProvider();
    const projectId = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json().id;
    database = await databaseRow(h.ctx, id);
  });

  const settings = async (trackClicks: string, trackOpens: string) => {
    await h.ctx.db.execute(sql`update email_databases set track_clicks = ${trackClicks}::inlet_email_tracking_mode, track_opens = ${trackOpens}::inlet_email_tracking_mode where id = ${id}`);
    database = await databaseRow(h.ctx, id);
  };
  const grant = (contacts: string[]) => h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted' where address_normalized = any(${sql.param(contacts)}::text[])`);
  /** `n` marketing messages to p1@…, as they reached the provider. */
  const campaign = async (n: number, options: { granted?: string[]; body?: string } = {}) => {
    const { senderId, domain } = await connectFake(h.ctx, id);
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'marketing', options.body ?? BODY), n);
    if (options.granted) await grant(options.granted);
    await deliver(h.ctx);
    return fake.accepted;
  };
  const tracked = (text: string | null) => [...(text ?? '').matchAll(/https:\/\/inlet\.example\.com(\/e\/[lo]\/[\w.-]+)/g)].map(([, path]) => path!);
  const imageOf = (message: OutgoingMessage) => /<img src="https:\/\/inlet\.example\.com(\/e\/o\/[\w.-]+)" width="1" height="1" alt=""/.exec(message.html!)?.[1];
  const figures = async (names: string[], where = sql`dimension = 'total'`) => {
    const [row] = (await h.ctx.db.execute<Record<string, string>>(sql`select ${sql.join(names.map((name) => sql`coalesce(sum(${sql.identifier(name)}), 0) as ${sql.identifier(name)}`), sql`, `)} from email_counters where email_database_id = ${id} and ${where}`)).rows;
    return names.map((name) => Number(row![name]));
  };
  const events = () => h.ctx.db.select().from(emailMessageEvents).where(sql`${emailMessageEvents.type} in ('opened', 'clicked')`).orderBy(emailMessageEvents.occurredAt);
  /** Long enough ago that a click is no longer "within ten seconds of delivery". */
  const settled = (by = '1 hour') => h.ctx.db.execute(sql`update email_messages set accepted_at = accepted_at - ${by}::interval, created_at = created_at - ${by}::interval`);
  const withdraw = async (address: string) => contactTransaction(h.ctx, async (tx) => {
    const [contact] = await tx.select().from(emailContacts).where(eq(emailContacts.addressNormalized, address)).for('update');
    return chooseTracking(tx, contact!, 'refused', { source: 'public_page', actor: { userId: null, credentialId: null } });
  });

  it('in total, two recipients’ messages hold identical links and images, and an answer ties nobody to them (EM-251)', async () => {
    await settings('total', 'total');
    const [first, second] = await campaign(2);
    expect(tracked(first!.html)).toHaveLength(4);
    expect(tracked(first!.html)).toEqual(tracked(second!.html));
    expect(tracked(first!.text)).toEqual(tracked(second!.text));
    expect(imageOf(first!)).toBe(imageOf(second!));
    // Whatever is personal, marked, or not a page stays as it was written (EM-252).
    for (const address of ['https://shop.example/P1', 'https://shop.example/quiet', 'mailto:a@shop.example']) expect(first!.html).toContain(`href="${address}"`);
    expect(first!.html).not.toContain('https://shop.example/two');

    const [one] = tracked(first!.text);
    const answer = await visit(h.app, one!, { ...BROWSER, referer: 'https://mail.example', cookie: 'a=b' });
    expect([answer.statusCode, answer.headers.location, answer.headers['set-cookie']]).toEqual([302, 'https://shop.example/one?a=1&b=2', undefined]);
    expect(answer.headers).toMatchObject({ 'cache-control': expect.stringContaining('no-store'), 'referrer-policy': 'no-referrer' });
    const image = await visit(h.app, imageOf(first!)!, BROWSER);
    expect([image.statusCode, image.headers['content-type'], image.rawPayload.subarray(0, 6).toString()]).toEqual([200, 'image/gif', 'GIF89a']);
    expect((await visit(h.app, tracked(first!.text)[2]!, BROWSER)).headers.location).toBe('https://shop.example/thr%C3%A9e');

    // Answered before anything is written (EM-254).
    expect(await events()).toEqual([]);
    await flushTracking(h.ctx);
    const written = await events();
    expect(written).toHaveLength(3);
    for (const event of written) expect(event).toMatchObject({ messageId: null, contentVersionId: expect.stringMatching(/^ecv_/), language: 'en', machine: false, count: 1 });
    expect(await figures(['clicks', 'machine_clicks', 'opens'])).toEqual([2, 0, 1]);
    expect(await figures(['clicks'], sql`dimension = 'link' and sending_id = 'cmp_1' and stream = 'marketing'`)).toEqual([2]);
    expect((await messagesOf(h.ctx, id)).every(({ firstClickedAt, firstOpenedAt, trackedIndividually }) => firstClickedAt === null && firstOpenedAt === null && !trackedIndividually)).toBe(true);
  });

  it('in total, a whole message holds nothing of its recipient but their name, their address and the links that act for them', async () => {
    for (const mode of ['total', 'individual']) {
      await settings(mode, mode);
      fake.accepted.length = 0;
      const { senderId, domain } = await connectFake(h.ctx, id, { domain: `${mode}.example.com` });
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'marketing', BODY), 3, { prefix: mode, sendingId: `cmp_${mode}` });
      // Somebody who agreed, among those who refused or were never asked.
      await grant([`${mode}1@example.com`]);
      await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'refused' where address_normalized = ${`${mode}2@example.com`}`);
      await deliver(h.ctx);
      const [agreed, refused, unasked] = [1, 2, 3].map((n) => {
        const { reference, ...message } = fake.accepted.find(({ to }) => to.address === `${mode}${n}@example.com`)!;
        const whole = JSON.stringify(message);
        const own = [...whole.matchAll(/\/e\/([up])\/([\w.-]+)/g)].map(([, purpose, token]) => [purpose, token] as const);
        expect(own.length).toBeGreaterThanOrEqual(4);
        const without = own.reduce((text, [purpose, token]) => text.replaceAll(token!, `the ${purpose} token`), whole).replaceAll(`${mode}${n}@example.com`, 'the address').replace(new RegExp(`\\bP${n}\\b`, 'g'), 'the name');
        return { without, reference };
      });
      expect(refused!.without).toBe(unasked!.without);
      expect(unasked!.without).not.toContain(unasked!.reference);
      if (mode === 'total') expect(agreed!.without).toBe(unasked!.without);
      else expect([agreed!.without === unasked!.without, agreed!.without.includes(agreed!.reference)]).toEqual([false, true]);
    }
  });

  it('ties a click to a person who agreed, and to nobody else, whoever refused included (EM-251, EM-064)', async () => {
    await settings('individual', 'individual');
    const sent = await campaign(3, { granted: ['p1@example.com'] });
    await settled();
    const of = (address: string) => sent.find(({ to }) => to.address === address)!;
    expect(tracked(of('p1@example.com').html)).not.toEqual(tracked(of('p2@example.com').html));
    expect(tracked(of('p2@example.com').html)).toEqual(tracked(of('p3@example.com').html));
    for (const address of ['p1@example.com', 'p2@example.com']) {
      expect((await visit(h.app, tracked(of(address).text)[0]!, BROWSER)).headers.location).toBe('https://shop.example/one?a=1&b=2');
      await visit(h.app, imageOf(of(address))!, BROWSER);
    }
    await flushTracking(h.ctx);
    const rows = await messagesOf(h.ctx, id);
    const own = rows.find(({ address }) => address === 'p1@example.com')!;
    expect(own).toMatchObject({ trackedIndividually: true, state: 'delivered', firstClickedAt: expect.any(Date), lastClickedAt: expect.any(Date), firstOpenedAt: expect.any(Date), lastOpenedAt: expect.any(Date) });
    expect(rows.filter(({ trackedIndividually }) => trackedIndividually)).toHaveLength(1);
    expect((await events()).map(({ messageId }) => messageId).sort()).toEqual([own.id, own.id, null, null].sort());
    expect(await figures(['clicks', 'opens', 'tracked_clicked', 'tracked_opened'])).toEqual([2, 2, 1, 1]);
    const timeline = (await call('GET', `/contacts/${own.contactId}/timeline`)).json().timeline as { kind: string; event?: string }[];
    expect(JSON.stringify(timeline)).toContain('clicked');
    // The same link again moves the last time alone.
    await visit(h.app, tracked(of('p1@example.com').text)[0]!, BROWSER);
    await flushTracking(h.ctx);
    const again = (await messagesOf(h.ctx, id)).find(({ id: one }) => one === own.id)!;
    expect(again.firstClickedAt).toEqual(own.firstClickedAt);
    expect(again.lastClickedAt!.getTime()).toBeGreaterThan(own.lastClickedAt!.getTime());
    // Where they were when they were counted: an hour before may be the day before.
    await settled('-1 hour');
    const { counted, truth } = await countersAndTruth(h.ctx, id);
    for (const name of Object.keys(counted)) if (/ (clicks|opens)$/.test(name)) delete counted[name];
    expect(counted).toEqual(truth);
  });

  it('after a withdrawal, no individual open or click remains, and links already sent count in total (EM-251)', async () => {
    await settings('individual', 'individual');
    const [message] = await campaign(1, { granted: ['p1@example.com'] });
    await settled();
    const [link] = tracked(message!.text);
    await visit(h.app, link!, BROWSER);
    await visit(h.app, imageOf(message!)!, BROWSER);
    await flushTracking(h.ctx);
    const before = await figures(['clicks', 'opens', 'tracked_clicked', 'tracked_opened']);
    // One is on its way to be written when they refuse.
    await visit(h.app, link!, BROWSER);
    const preferences = await linkOf(h.ctx, database, 'preferences', 'p1@example.com');
    await press(h.app, preferences, fill((await visit(h.app, preferences)).body, 'save', { tracking: 'refused' }));
    expect(await events()).toEqual([]);
    expect(await h.ctx.db.select().from(emailPendingErasures)).toMatchObject([{ kind: 'withdrawal', databaseKey: database.key, subject: (await messagesOf(h.ctx, id))[0]!.contactId }]);
    expect(await figures(['clicks', 'opens', 'tracked_clicked', 'tracked_opened'])).toEqual(before);

    await flushTracking(h.ctx);
    expect((await visit(h.app, link!, BROWSER)).statusCode).toBe(302);
    await flushTracking(h.ctx);
    // Agreeing again concerns the messages to come.
    await press(h.app, preferences, fill((await visit(h.app, preferences)).body, 'save', { tracking: 'granted' }));
    await visit(h.app, link!, BROWSER);
    await flushTracking(h.ctx);
    expect((await events()).map(({ messageId }) => messageId)).toEqual([null, null, null]);
    expect((await messagesOf(h.ctx, id))[0]).toMatchObject({ trackedIndividually: false, firstClickedAt: null, lastClickedAt: null, firstOpenedAt: null, lastOpenedAt: null });
    expect((await figures(['clicks']))[0]).toBe(before[0]! + 3);
  });

  it('a withdrawal and a click, or a message on its way out, never leave a trace, whichever comes first', async () => {
    await settings('individual', 'off');
    const { senderId, domain } = await connectFake(h.ctx, id);
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'marketing', BODY), 20);
    await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted'`);
    const people = (await h.ctx.db.select().from(emailContacts)).map(({ address }) => address);
    await Promise.all([deliver(h.ctx), ...people.slice(0, 10).map(withdraw)]);
    await settled();
    await Promise.all(fake.accepted.map((message) => visit(h.app, tracked(message.text)[0]!, BROWSER)));
    await Promise.all([flushTracking(h.ctx), ...people.slice(10).map(withdraw)]);
    await flushTracking(h.ctx);
    expect((await events()).filter(({ messageId }) => messageId !== null)).toEqual([]);
    expect((await messagesOf(h.ctx, id)).filter(({ trackedIndividually, firstClickedAt, lastClickedAt }) => trackedIndividually || firstClickedAt || lastClickedAt)).toEqual([]);
    expect(await figures(['clicks'])).toEqual([20]);
  });

  it('follows the settings, and a content version that is stricter (EM-250)', async () => {
    const { senderId, domain } = await connectFake(h.ctx, id);
    const free = await marketingVersion(h.ctx, id, senderId, 'marketing', BODY);
    // As a newsletter that chose to be stricter will freeze its own (Release 11).
    const strict = await marketingVersion(h.ctx, id, senderId, 'marketing', `Stricter. ${BODY}`);
    await h.ctx.db.execute(sql`update email_content_versions set track_clicks = 'total', track_opens = 'off' where id = ${strict}`);
    let turn = 0;
    const send = async (version = free) => {
      fake.accepted.length = 0;
      turn += 1;
      await stageBulk(h.ctx, id, domain, version, 1, { prefix: `t${turn}x`, sendingId: `cmp_${turn}` });
      await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted'`);
      await deliver(h.ctx);
      const [message] = fake.accepted;
      const [link] = [...message!.text.matchAll(/\/e\/l\/([\w.-]+)/g)].map(([, token]) => token!);
      return [link === undefined ? 'off' : link.includes('.msg_') ? 'individual' : 'total', imageOf(message!) === undefined ? 'off' : imageOf(message!)!.includes('.msg_') ? 'individual' : 'total'];
    };
    expect(await send()).toEqual(['total', 'off']);
    await settings('individual', 'individual');
    expect(await send()).toEqual(['individual', 'individual']);
    expect(await send(strict)).toEqual(['total', 'off']);
    await settings('off', 'total');
    expect(await send()).toEqual(['off', 'total']);
    expect(await send(strict)).toEqual(['off', 'off']);
  });

  it('puts the image inside the body of the team’s own HTML, whatever letters come before', async () => {
    await settings('off', 'total');
    const { senderId, domain } = await connectFake(h.ctx, id);
    const html = `<html><body><p>${'İ'.repeat(40)} {{first_name}} <a href="{{unsubscribe_url}}">x</a> {{postal_address}}</p></BODY></html>`;
    const version = await freezeContent(h.ctx, h.ctx.db, database, { sendingKind: 'campaign', sendingId: 'cmp_1', kind: 'marketing', senderId, content: { en: { format: 'html', subject: 'News', preheader: '', html } } as never });
    await stageBulk(h.ctx, id, domain, version, 1);
    await deliver(h.ctx);
    expect(fake.accepted[0]!.html).toMatch(/1 Quay Street<\/p><img src="[^"]+" width="1" height="1" alt="" style="[^"]+"><\/BODY><\/html>$/);
  });

  it('counts a transactional message only where its template asks for it, and in total (EM-250, EM-077)', async () => {
    await settings('individual', 'individual');
    await connectFake(h.ctx, id);
    const content = { en: { subject: 'Your order', markdown: '[See it](https://shop.example/order)' } };
    for (const [key, tracking] of [['plain', {}], ['counted', { clicks: true, opens: true }]] as const) {
      const made = await call('POST', '/templates', { key, name: key, purpose: 'transactional', content, tracking });
      expect(made.statusCode, made.body).toBe(201);
      expect((await call('POST', `/templates/${key}/publish`, { revision: 0 })).statusCode).toBe(200);
    }
    await call('POST', '/contacts', { address: 'ada@example.com', tracking: { choice: 'granted', consent: 'x' } });
    for (const template of ['plain', 'counted']) await call('POST', '/messages', { to: 'ada@example.com', template });
    await call('POST', '/messages', { to: 'ada@example.com', content });
    await deliver(h.ctx);
    const all = fake.accepted.map(({ html }) => tracked(html));
    expect(all.filter((links) => links.length === 0)).toHaveLength(2);
    const [link, image] = all.find((links) => links.length > 0)!;
    expect([link, image]).toEqual([expect.stringMatching(/^\/e\/l\/lnk_\w+$/), expect.stringMatching(/^\/e\/o\/lnk_\w+$/)]);
    await visit(h.app, link!, BROWSER);
    await flushTracking(h.ctx);
    expect(await figures(['clicks'], sql`dimension = 'link' and stream = 'transactional' and sending_kind = 'transactional'`)).toEqual([1]);
  });

  it('leaves the links of the log, of a test and of a confirmation as they are', async () => {
    await settings('total', 'total');
    await campaign(1);
    const [row] = await messagesOf(h.ctx, id);
    const shown = (await call('GET', `/messages/${row!.id}/content`)).body;
    expect([shown.includes('https://shop.example/two'), /\/e\/[a-z]\//.test(shown)]).toEqual([true, false]);
    fake.accepted.length = 0;
    const content = { en: { subject: 'News', markdown: '[One](https://shop.example/one)' } };
    const test = await call('POST', '/tests', { to: ['ada@example.com'], content, kind: 'marketing' });
    expect(test.statusCode, test.body).toBeLessThan(300);
    await call('POST', '/contacts', { address: 'bob@example.com', subscriptions: [{ list: 'product-updates' }] });
    await deliver(h.ctx);
    expect(fake.accepted).toHaveLength(2);
    for (const { html } of fake.accepted) expect(tracked(html)).toEqual([]);
  });

  it('cannot be made to lead to an address that is not in the message (EM-252)', async () => {
    await settings('individual', 'individual');
    const [message] = await campaign(1, { granted: ['p1@example.com'] });
    const [link] = tracked(message!.text);
    const [linkId, messageId, proof] = link!.slice('/e/l/'.length).split('.') as [string, string, string];
    const [untracked] = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_links where url like '%quiet'`)).rows;
    const image = imageOf(message!)!.slice('/e/o/'.length);
    for (const token of [`${linkId}.${messageId}.x${proof.slice(1)}`, `${linkId}.msg_other.${proof}`, `${linkId}.${messageId}`, `${linkId}.x`, untracked!.id, image, `${linkId}?url=https://evil.example`.replace('?', '%3F'), `${linkId}%2F..%2F..%2Fevil`, 'lnk_', '%2F%2Fevil.example']) {
      const answer = await visit(h.app, `/e/l/${token}`, BROWSER);
      expect([answer.statusCode, answer.headers.location], token).toEqual([404, undefined]);
    }
    expect((await visit(h.app, `${link}?url=https://evil.example&next=//evil.example`, { ...BROWSER, host: 'evil.example', 'x-forwarded-host': 'evil.example' })).headers.location).toBe('https://shop.example/one?a=1&b=2');
    expect((await visit(h.app, `/e/o/${linkId}`, BROWSER)).statusCode).toBe(404);
  });

  it('works whatever retention has deleted, and stops with the email database (EM-253, EM-004)', async () => {
    await settings('individual', 'individual');
    const [message] = await campaign(1, { granted: ['p1@example.com'] });
    const [link] = tracked(message!.text);
    await h.ctx.db.delete(emailMessages);
    await h.ctx.db.execute(sql`delete from email_send_batches`);
    await h.ctx.db.execute(sql`delete from email_message_events`);
    forgetTrackedLinks();
    expect((await visit(h.app, link!, BROWSER)).statusCode).toBe(302);
    await flushTracking(h.ctx);
    expect((await events()).map(({ messageId }) => messageId)).toEqual([null]);
    // In memory by now, and gone at once all the same.
    await visit(h.app, link!, BROWSER);
    await h.ctx.db.execute(sql`update email_sendings set state = 'sent', finished_at = now()`);
    expect((await call('DELETE', '?confirm=Harbour')).statusCode).toBeLessThan(300);
    expect((await visit(h.app, link!, BROWSER)).statusCode).toBe(404);
    await flushTracking(h.ctx);
  });

  describe('machines (EM-255, EM-102)', () => {
    it('are counted apart, and make no person open or click', async () => {
      await settings('individual', 'individual');
      const [message] = await campaign(1, { granted: ['p1@example.com'] });
      await settled();
      const [link] = tracked(message!.text);
      await visit(h.app, link!, BROWSER, 'HEAD');
      await visit(h.app, link!, { 'user-agent': 'Mozilla/5.0 (compatible; Proofpoint)' });
      await visit(h.app, imageOf(message!)!, { 'user-agent': 'Mozilla/5.0' });
      await flushTracking(h.ctx);
      expect(await figures(['clicks', 'machine_clicks', 'opens', 'machine_opens', 'tracked_clicked', 'tracked_opened'])).toEqual([0, 2, 0, 1, 0, 0]);
      expect((await messagesOf(h.ctx, id))[0]).toMatchObject({ firstClickedAt: null, lastClickedAt: null, firstOpenedAt: null, lastOpenedAt: null });
      expect((await events()).every(({ machine }) => machine)).toBe(true);
    });

    it('are known by a click at once after delivery, and by a burst, whose first clicks are corrected', async () => {
      await settings('individual', 'off');
      const [fast] = await campaign(1, { granted: ['p1@example.com'] });
      const links = tracked(fast!.text);
      await visit(h.app, links[0]!, BROWSER);
      await flushTracking(h.ctx);
      expect(await figures(['clicks', 'machine_clicks'])).toEqual([0, 1]);

      await settled();
      await h.ctx.db.execute(sql`delete from email_message_events where type = 'clicked'`);
      await visit(h.app, links[0]!, BROWSER);
      await flushTracking(h.ctx);
      expect((await messagesOf(h.ctx, id))[0]!.firstClickedAt).not.toBeNull();
      expect(await figures(['clicks', 'machine_clicks', 'tracked_clicked'])).toEqual([1, 1, 1]);
      // Two of three links within five seconds, in two batches.
      await visit(h.app, links[1]!, BROWSER);
      await flushTracking(h.ctx);
      expect((await messagesOf(h.ctx, id))[0]).toMatchObject({ firstClickedAt: null, lastClickedAt: null });
      expect(await figures(['clicks', 'machine_clicks', 'tracked_clicked'])).toEqual([0, 3, 0]);
      expect(await figures(['clicks', 'machine_clicks'], sql`dimension = 'link'`)).toEqual([0, 3]);
      expect((await events()).map(({ machine }) => machine)).toEqual([true, true]);
    });
  });

  it('stores 60 events a minute for a message and 6,000 for a link, and counts the rest together (7.1)', async () => {
    await settings('individual', 'off');
    const sent = await campaign(2, { granted: ['p1@example.com'] });
    await settled();
    const link = (address: string) => tracked(sent.find(({ to }) => to.address === address)!.text)[0]!;
    for (let i = 0; i < 100; i += 1) expect((await visit(h.app, link('p1@example.com'), BROWSER)).statusCode).toBe(302);
    await flushTracking(h.ctx);
    const own = (await events()).filter(({ messageId }) => messageId !== null);
    expect([own.length, own.reduce((sum, { count }) => sum + count, 0)]).toEqual([61, 100]);
    for (let i = 0; i < 6_500; i += 100) await Promise.all(Array.from({ length: 100 }, () => visit(h.app, link('p2@example.com'), BROWSER)));
    await flushTracking(h.ctx);
    const total = (await events()).filter(({ messageId }) => messageId === null);
    expect([total.length, total.reduce((sum, { count }) => sum + count, 0)]).toEqual([6_001, 6_500]);
    expect(await figures(['clicks'])).toEqual([6_600]);
  });

  it('keeps what it could not write, and writes it when PostgreSQL answers again', async () => {
    const [message] = await campaign(1);
    await visit(h.app, tracked(message!.text)[0]!, BROWSER);
    await h.ctx.db.execute(sql`alter table email_message_events rename to email_message_events_away`);
    for (let pass = 0; pass < 2; pass += 1) await expect(flushTracking(h.ctx)).rejects.toThrow();
    await h.ctx.db.execute(sql`alter table email_message_events_away rename to email_message_events`);
    expect(await figures(['clicks'])).toEqual([0]);
    await flushTracking(h.ctx);
    expect(await figures(['clicks'])).toEqual([1]);
  });

  it('holds 50,000 in memory at most, however many readers click while nothing is written, and loses none of the total', async () => {
    const [message] = await campaign(1);
    const link = (await trackedLink(h.ctx, tracked(message!.text)[0]!.slice('/e/l/'.length)))!;
    // As links tied to a person do, each of another message.
    for (let i = 0; i < 52_000; i += 1) noteTracked(h.ctx, link, { messageId: `msg_${i}`, simulated: false, machine: i % 2 === 0 });
    await flushTracking(h.ctx);
    const [written] = (await h.ctx.db.execute<{ rows: number; clicks: number }>(sql`select count(*)::int as rows, sum(count)::int as clicks from email_message_events where type = 'clicked'`)).rows;
    expect(written).toEqual({ rows: 50_002, clicks: 52_000 });
    expect(await figures(['clicks', 'machine_clicks'])).toEqual([26_000, 26_000]);
  });

  it('is written by the worker every two seconds, and once more when it stops (EM-254)', async () => {
    const [message] = await campaign(1);
    const stop = startEmailWorker(h.ctx);
    try {
      await visit(h.app, tracked(message!.text)[0]!, BROWSER);
      await expect.poll(async () => (await events()).length, { timeout: 4_000 }).toBe(1);
      await visit(h.app, tracked(message!.text)[0]!, BROWSER);
    } finally {
      await stop();
    }
    expect(await events()).toHaveLength(2);
  });

  it('a batch repeated after a time-out holds the same tracked links, whatever the person chose since (EM-222, EM-224)', async () => {
    await settings('individual', 'individual');
    const { senderId, domain } = await connectFake(h.ctx, id, { capabilities: { ...fake.use(BATCHES_WITH_KEYS).capabilities } });
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'marketing', BODY), 2);
    await grant(['p1@example.com']);
    fake.answer = (given) => {
      fake.accept(given);
      return { outcomes: given.messages.map(() => ({ outcome: 'unknown', diagnostic: 'timeout' })) };
    };
    await deliver(h.ctx);
    fake.answer = () => undefined;
    await withdraw('p1@example.com');
    await h.ctx.db.execute(sql`update email_send_batches set resolve_at = now()`);
    await deliver(h.ctx);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]!.messages).toEqual(fake.calls[0]!.messages);
    expect((await messagesOf(h.ctx, id)).map(({ state, trackedIndividually }) => [state, trackedIndividually])).toEqual([['accepted', false], ['accepted', false]]);
  });

  it('counts apart what was sent on the test connection (EM-202)', async () => {
    const [sender] = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_senders where email_database_id = ${id}`)).rows;
    const version = await marketingVersion(h.ctx, id, sender!.id, 'service', BODY);
    const [link] = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_links where content_version_id = ${version} and tracked order by position limit 1`)).rows;
    await visit(h.app, trackedPath(database, 'link', link!.id, { messageId: null, simulated: true }), BROWSER);
    await visit(h.app, trackedPath(database, 'link', link!.id, { messageId: null, simulated: false }), BROWSER);
    await flushTracking(h.ctx);
    expect([await figures(['clicks'], sql`dimension = 'total' and on_test_connection`), await figures(['clicks'], sql`dimension = 'total' and not on_test_connection and stream = 'service'`)]).toEqual([[1], [1]]);
    expect((await h.ctx.db.select().from(emailContentVersions))[0]).toMatchObject({ trackClicks: 'individual', trackOpens: 'individual' });
  });
});
