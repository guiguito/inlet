import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailIncidents, emailMessages } from '../../src/db/schema.js';
import { dayStart } from '../../src/services/email/days.js';
import { linkDomainProblem } from '../../src/services/email/notices.js';
import { watchTransactional } from '../../src/services/email/reputation.js';
import { flushTracking } from '../../src/services/email/tracking.js';
import { asAdmin, createCredential, createProject, withKey } from '../setup/api.js';
import { ADMIN_EMAIL, ADMIN_PASSWORD, TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeEvent, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { fakeEvents, recountEvents } from '../setup/mail-events.js';
import { connectFake, countersAndTruth, deliver, marketingVersion, messagesOf, stageBulk } from '../setup/mail.js';

/** Reports, the Overview, the score and the guard (Email PRD EM-080, EM-081, EM-100 to EM-104; Email Delivery EM-260, EM-261, EM-270 to EM-272), without an event store. */

const BROWSER = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0' };

describe('email reports', () => {
  let h: Harness;
  let id: string;
  let project: string;
  let fake: FakeProvider;
  let connectionId: string;
  let senderId: string;
  const { event, post, happens } = fakeEvents(() => h, () => connectionId);

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
    h.ctx.now = () => Date.now();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    vi.useRealTimers();
    await h.reset();
    fake = installFakeProvider();
    project = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
  });
  const connect = async () => void ({ connectionId, senderId } = await connectFake(h.ctx, id));
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const ok = async (path: string) => {
    const answer = await call('GET', path);
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json();
  };
  const template = async (key: string, tracking: object = {}): Promise<string> => {
    const content = { en: { format: 'blocks', subject: 'Order', preheader: '', markdown: 'It left. [Follow it](https://shop.example/track) or [ask us](https://shop.example/help).' }, fr: { format: 'blocks', subject: 'Commande', preheader: '', markdown: 'Partie. [Suivre](https://shop.example/track)' } };
    const made = await call('POST', '/templates', { key, name: `The ${key}`, purpose: 'transactional', content, tracking });
    expect(made.statusCode, made.body).toBe(201);
    const published = await call('POST', `/templates/${made.json().id}/publish`, { revision: made.json().revision });
    expect(published.statusCode, published.body).toBe(200);
    return made.json().id;
  };
  const send = async (to: string, more: object = {}): Promise<string> => {
    const answer = await call('POST', '/messages', { to, ...more });
    expect(answer.statusCode, answer.body).toBe(202);
    return answer.json().id;
  };
  const TEXT = { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } };

  describe('a report (EM-081, EM-100 to EM-102)', () => {
    it('counts what became of a template’s messages, by day, language, recipient domain, label and link, with each rate and its basis', async () => {
      await connect();
      const receipt = await template('receipt', { clicks: true });
      const other = await template('other');
      const sent = [
        await send('ada@gmail.com', { template: 'receipt', labels: ['order', 'vip'] }), await send('bob@example.com', { template: 'receipt', labels: ['order'], language: 'fr' }),
        await send('cid@example.com', { template: 'receipt' }), await send('dan@example.com', { template: 'receipt' }),
      ];
      await send('eve@example.com', { template: 'other', labels: ['order'] });
      await send('fay@example.com', { content: TEXT });
      await deliver(h.ctx);
      await happens(event('delivered', sent[0]!), event('delivered', sent[1]!), event('complained', sent[1]!), event('bounced', sent[2]!, { bounceClass: 'hard' }), event('bounced', sent[3]!, { bounceClass: 'soft' }));
      const link = /https:\/\/inlet\.example\.com(\/e\/l\/[\w.-]+)/.exec(fake.accepted.find(({ to }) => to.address === 'ada@gmail.com')!.html!)![1]!;
      for (let k = 0; k < 3; k += 1) expect((await h.app.inject({ url: link, headers: BROWSER })).statusCode).toBe(302);
      await h.app.inject({ method: 'HEAD', url: link, headers: BROWSER });
      await flushTracking(h.ctx);

      const report = await ok(`/reports/transactional/${receipt}`);
      expect(report).toMatchObject({ kind: 'transactional', id: receipt, name: 'The receipt', testConnection: false, messagesOnTheOtherSide: 0, waves: null, variants: null, templates: null });
      expect(report.figures).toMatchObject({ recipients: 4, attempted: 4, accepted: 4, delivered: 2, bouncedHard: 1, bouncedSoft: 1, complained: 1, failed: 0, skipped: 0, clicks: 3, machineClicks: 1, opens: null, trackedDelivered: 0 });
      expect(report.rates).toMatchObject({
        delivery: { value: 0.5, count: 2, of: 4, basis: 'accepted' }, bounce: { count: 2, of: 4 }, hardBounce: { count: 1, of: 4 }, complaint: { value: 0.5, count: 1, of: 2, basis: 'delivered' },
        clicksPerDelivered: { value: 1.5, says: '3 clicks from 2 delivered. Clicks are counted, not people, because tracking is in total.' }, click: { value: null, of: 0 }, opensPerDelivered: null, open: null,
      });
      expect(report.languages.map(({ value, figures }: any) => [value, figures.accepted, figures.clicks])).toEqual([['en', 3, 3], ['fr', 1, 0]]);
      expect(report.recipientDomains.map(({ value, figures, rates }: any) => [value, figures.accepted, figures.clicks, rates.delivery, rates.clicksPerDelivered])).toEqual([['example.com', 3, null, 1 / 3, null], ['gmail.com', 1, null, 1, null]]);
      expect(report.labels.map(({ value, figures }: any) => [value, figures.accepted])).toEqual([['order', 2], ['vip', 1]]);
      expect(report.links).toEqual([{ url: 'https://shop.example/track', tracked: true, clicks: 3, machineClicks: 1 }, { url: 'https://shop.example/help', tracked: true, clicks: 0, machineClicks: 0 }]);
      expect(report.days).toHaveLength(1);
      expect(report.days[0].figures).toEqual(report.figures);
      expect(report.notes.join(' ')).toContain('cannot be told apart by recipient domain');

      expect((await ok(`/reports/transactional/${other}`)).figures).toMatchObject({ accepted: 1, clicks: null, opens: null });
      expect((await ok('/reports/transactional/inline')).figures.accepted).toBe(1);
      const listed = await ok('/reports/transactional');
      expect(listed.reports.map(({ id: one, name, figures }: any) => [one, name, figures.accepted])).toEqual(expect.arrayContaining([[receipt, 'The receipt', 4], [other, 'The other', 1], ['inline', null, 1]]));
      expect(listed.reports[0].id).toBe(receipt);

      const label = await ok('/reports/label/order');
      expect(label).toMatchObject({ kind: 'label', name: null, languages: null, recipientDomains: null, links: null, figures: { accepted: 3, clicks: null } });
      expect(label.templates.map(({ value, name, figures }: any) => [value, name, figures.accepted])).toEqual([[receipt, 'The receipt', 2], [other, 'The other', 1]]);
      expect((await ok('/reports/label')).reports.map(({ id: one, figures }: any) => [one, figures.accepted])).toEqual([['order', 3], ['vip', 1]]);

      // EM-103: the messages and the template go, and the figures stay.
      await h.ctx.db.execute(sql`delete from email_message_events`);
      await h.ctx.db.execute(sql`delete from email_messages`);
      expect((await ok(`/reports/transactional/${receipt}`)).figures).toEqual(report.figures);
      const read = (await call('GET', `/templates/${receipt}`)).json();
      const gone = await call('DELETE', `/templates/${receipt}?confirm=${read.key}`);
      if (gone.statusCode !== 200) await h.ctx.db.execute(sql`delete from email_templates where id = ${receipt}`);
      expect(await ok(`/reports/transactional/${receipt}`)).toMatchObject({ name: null, figures: { accepted: 4 } });
    });

    it('is of the confirmations of a list too, and says why messages were skipped', async () => {
      await connect();
      const list = (await ok('/lists')).lists[0];
      expect((await call('POST', '/contacts', { address: 'ada@example.com', subscriptions: [{ list: list.id }] })).statusCode).toBeLessThan(300);
      await deliver(h.ctx);
      expect(await ok(`/reports/confirmation/${list.id}`)).toMatchObject({ name: list.name, figures: { recipients: 1, accepted: 1, clicks: null }, notes: ['Clicks and opens are not counted for these messages.'] });
      await call('POST', '/suppressions', { address: 'gone@example.com' });
      expect((await call('POST', '/messages', { to: 'gone@example.com', content: TEXT })).statusCode).toBe(409);
      expect((await ok('/reports/transactional/inline')).figures).toMatchObject({ recipients: 1, skipped: 1, skippedSuppressed: 1, attempted: 0 });
    });

    it('keeps the figures of the test connection apart (EM-202)', async () => {
      await send('delivered@test.inlet', { content: TEXT });
      await send('bounced@test.inlet', { content: TEXT });
      await deliver(h.ctx);
      await flushTracking(h.ctx);
      expect(await ok('/reports/transactional/inline')).toMatchObject({ testConnection: false, messagesOnTheOtherSide: 2, figures: { recipients: 0, accepted: 0 } });
      expect(await ok('/reports/transactional/inline?test=true')).toMatchObject({ testConnection: true, messagesOnTheOtherSide: 0, figures: { recipients: 2, accepted: 2 } });
      expect(await ok('/overview')).toMatchObject({ messages: { accepted: 0, days: [] }, onTestConnection: ['transactional', 'service', 'marketing'] });
      expect(await ok('/deliverability')).toMatchObject({ overall: { score: null, messages: 0 }, domains: [], ledger: [] });
    });

    it('has the waves and variants of a sending without a change, as Release 11 will stage them', async () => {
      await connect();
      await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, senderId), 4);
      await h.ctx.db.execute(sql`delete from email_counters`);
      await h.ctx.db.execute(sql`update email_messages set sending_kind = 'transactional', wave = 1 + place % 2, variant = case when place < 3 then 'a' else 'b' end`);
      await h.ctx.db.execute(sql`update email_content_versions set compiled = jsonb_build_object('a', compiled -> '', 'b', compiled -> '')`);
      await deliver(h.ctx);
      const report = await ok('/reports/transactional/cmp_1');
      expect(report.waves.map(({ value, figures }: any) => [value, figures.accepted])).toEqual([['1', 2], ['2', 2]]);
      expect(report.variants.map(({ value, figures }: any) => [value, figures.accepted])).toEqual([['a', 2], ['b', 2]]);
    });

    it('leaves as CSV and JSON (EM-143), and refuses what it does not know', async () => {
      await connect();
      await send('ada@gmail.com', { content: TEXT, labels: ['=cmd()'] });
      await deliver(h.ctx);
      const csv = await call('GET', '/export/report?kind=transactional&sending=inline');
      expect(csv.headers['content-type']).toContain('text/csv');
      const lines = csv.body.trim().split('\r\n');
      expect(lines[0]).toMatch(/^\ufeff?by,value,name,recipients,attempted,accepted/);
      expect(lines.map((line) => line.split(',').slice(0, 2).join(' ')).slice(1)).toEqual(['total ', expect.stringMatching(/^day \d{4}-/), 'language en', 'recipient_domain gmail.com', "label '=cmd()"]);
      const json = (await call('GET', '/export/report?kind=label&sending=%3Dcmd()&format=json')).json();
      expect(json.report[0]).toMatchObject({ by: 'total', accepted: 1 });
      const first = (await call('POST', '/export/report', { kind: 'transactional', sending: 'inline', limit: 3 })).json();
      expect([first.items.length, first.nextCursor]).toEqual([3, '3']);
      expect((await call('POST', '/export/report', { kind: 'transactional', sending: 'inline', limit: 3, cursor: '3' })).json()).toMatchObject({ items: [{}, {}], nextCursor: null });
      // The messages behind that report: those of no template, and not a test, which no report counts.
      const { id: made, revision } = (await call('POST', '/templates', { key: 'order', name: 'Order', purpose: 'transactional', content: TEXT })).json();
      await call('POST', `/templates/${made}/publish`, { revision });
      await send('bea@gmail.com', { template: 'order' });
      await send('cleo@gmail.com', { content: TEXT });
      expect((await call('POST', '/tests', { to: ['admin@inlet.test'], content: TEXT })).statusCode).toBe(202);
      const behind = (await call('GET', '/export/messages?sending=inline&format=json')).json().messages as { address: string }[];
      expect(behind.map(({ address }) => address)).toEqual(['ada@gmail.com', 'cleo@gmail.com']);
      const page = (await call('POST', '/export/messages', { sending: 'inline', limit: 1 })).json();
      expect((await call('POST', '/export/messages', { sending: 'inline', limit: 1, cursor: page.nextCursor })).json()).toMatchObject({ items: [{ address: 'cleo@gmail.com' }], nextCursor: null });
      for (const path of ['/export/report', '/export/report?kind=transactional', '/export/report?kind=transactional&sending=inline&tag=x', '/export/contacts?kind=label', '/export/contacts?preset=today', '/reports/flow/flw_1', '/reports/transactional/inline?preset=never', '/reports/transactional/inline?from=2026-01-01', '/reports/transactional/inline?from=2026-02-30&to=2026-03-01', '/reports/transactional/inline?from=2026-02-02&to=2026-02-01', '/reports/transactional/inline?days=3', '/overview?test=true']) {
        expect((await call('GET', path)).statusCode, path).toBe(400);
      }
      for (const path of ['/reports/transactional/tpl_none', '/reports/label/none', '/reports/confirmation/lst_none', '/reports/campaign/cmp_1', '/reports/issue/iss_1']) expect((await call('GET', path)).statusCode, path).toBe(404);
    });
  });

  it('equals a recount of the events, whether they came late, twice or out of order (EM-103)', async () => {
    await connect();
    await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, senderId), 120);
    await h.ctx.db.execute(sql`delete from email_counters`);
    await h.ctx.db.execute(sql`update email_messages set sending_kind = 'transactional', recipient_domain = 'd' || place % 4 || '.example', language = case when place % 3 = 0 then 'fr' else 'en' end`);
    await deliver(h.ctx);
    const messages = await messagesOf(h.ctx, id);
    // A small generator with a seed, printed when it fails.
    const seed = Date.now() % 100_000;
    let state = seed;
    const random = () => ((state = (state * 48_271 + 11) % 2_147_483_647) / 2_147_483_647);
    const events: FakeEvent[] = messages.flatMap(({ id: reference }) => {
      const some = (share: number, type: string, more: FakeEvent = {}) => (random() < share ? [event(type, reference, { occurredAt: new Date(Date.now() - Math.floor(random() * 5_000)).toISOString(), ...more })] : []);
      return [...some(0.8, 'delivered'), ...some(0.2, 'bounced', { bounceClass: 'soft' }), ...some(0.15, 'bounced', { bounceClass: 'hard' }), ...some(0.1, 'complained'), ...some(0.2, 'accepted'), ...some(0.1, 'delayed')];
    });
    const mixed = [...events, ...events].sort(() => random() - 0.5);
    const posts: FakeEvent[][] = [];
    for (let at = 0; at < mixed.length; at += 40) posts.push(mixed.slice(at, at + 40).filter((one, k, all) => all.findIndex((other) => other.id === one.id) === k));
    await Promise.all(posts.map(post));
    await Promise.all([happens(), happens()]);
    await happens();
    const report = await ok('/reports/transactional/cmp_1');
    const { accepted, delivered, bouncedHard, bouncedSoft, complained } = report.figures;
    expect({ accepted, delivered, bouncedHard, bouncedSoft, complained }, `seed ${seed}`).toEqual(await recountEvents(h));
    for (const [rows, column] of [[report.recipientDomains, sql`m.recipient_domain`], [report.languages, sql`m.language`]] as const) {
      for (const { value, figures } of rows) expect(figures, `seed ${seed}, ${value}`).toMatchObject(await recountEvents(h, sql`${column} = ${value}`));
    }
    const { counted, truth } = await countersAndTruth(h.ctx, id);
    // The staging was not counted, for the kind these messages were given since.
    expect(counted).toEqual(Object.fromEntries(Object.entries(truth).filter(([name]) => !name.endsWith('recipients'))));
  });

  describe('days (EM-104)', () => {
    const at = async (moment: string) => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(moment) });
      // The one of today is not begun yet.
      h.cookie = await signIn(h.app, ADMIN_EMAIL, ADMIN_PASSWORD);
    };

    it('are those of the email database, whatever the day is in UTC, and stay so when its timezone changes', async () => {
      await at('2026-06-10T03:30:00Z');
      await connect();
      await call('PATCH', '', { timezone: 'America/New_York' });
      await at('2026-06-10T03:30:01Z');
      const message = await send('ada@example.com', { content: TEXT });
      await deliver(h.ctx);
      // Half past eleven in the evening of the ninth.
      expect(await ok('/reports/transactional/inline?preset=today')).toMatchObject({ range: { from: '2026-06-09', to: '2026-06-09', timezone: 'America/New_York' }, figures: { accepted: 1 } });
      expect((await ok('/overview?preset=today')).messages).toMatchObject({ accepted: 1, days: [{ day: '2026-06-09', transactional: { accepted: 1 } }] });
      await at('2026-06-10T04:30:00Z');
      expect((await ok('/overview?preset=today')).messages).toMatchObject({ accepted: 0, acceptedBefore: 1 });
      await call('PATCH', '', { timezone: 'Asia/Tokyo' });
      await at('2026-06-10T15:30:00Z');
      // The day of the first has not moved, and a correction finds it: a bounce that says nothing, then the delivery.
      await happens(event('bounced', message, { occurredAt: '2026-06-10T04:00:00Z' }));
      await happens(event('delivered', message, { occurredAt: '2026-06-10T15:20:00Z' }));
      const { days } = await ok('/reports/transactional/inline');
      expect(days.map(({ day, figures }: any) => [day, figures.accepted, figures.bouncedSoft, figures.delivered])).toEqual([['2026-06-09', 1, 0, 0], ['2026-06-11', 0, 0, 1]]);
      expect((await h.ctx.db.execute(sql`select 1 from email_counters where least(accepted, bounced_soft, delivered) < 0`)).rows).toEqual([]);
    });

    it('are 23 or 25 hours long at a clock change, and begin when their first hour does', () => {
      const hours = (day: string, next: string, zone: string) => (dayStart(next, zone).getTime() - dayStart(day, zone).getTime()) / 3_600_000;
      expect([hours('2027-03-27', '2027-03-28', 'Europe/Paris'), hours('2027-03-28', '2027-03-29', 'Europe/Paris'), hours('2027-10-31', '2027-11-01', 'Europe/Paris')]).toEqual([24, 23, 25]);
      expect(dayStart('2027-03-28', 'Europe/Paris').toISOString()).toBe('2027-03-27T23:00:00.000Z');
      expect(dayStart('2027-03-29', 'Europe/Paris').toISOString()).toBe('2027-03-28T22:00:00.000Z');
      expect(dayStart('2027-01-01', 'Asia/Kathmandu').toISOString()).toBe('2026-12-31T18:15:00.000Z');
      expect(dayStart('2027-01-01', 'Pacific/Kiritimati').toISOString()).toBe('2026-12-31T10:00:00.000Z');
      // Beirut's clocks go forward at midnight: the day begins at one.
      expect(dayStart('2026-03-29', 'Asia/Beirut').toISOString()).toBe('2026-03-28T22:00:00.000Z');
    });

    it('make a week around a clock change hold seven of them, and the one before it too', async () => {
      await at('2026-03-01T10:00:00Z');
      await connect();
      await call('PATCH', '', { timezone: 'Europe/Paris' });
      // An hour that is the 29th in Paris and the 28th in UTC, and one that is the 26th.
      for (const moment of ['2026-03-28T23:10:00Z', '2026-03-29T21:50:00Z', '2026-03-29T22:10:00Z', '2026-03-25T23:10:00Z', '2026-03-25T22:50:00Z']) {
        await at(moment);
        await send('ada@example.com', { content: TEXT });
        await deliver(h.ctx);
      }
      await at('2026-04-01T10:00:00Z');
      const overview = await ok('/overview?preset=last7Days');
      expect([overview.range.from, overview.range.to, overview.rangeBefore]).toEqual(['2026-03-26', '2026-04-01', { from: '2026-03-19', to: '2026-03-25' }]);
      expect(overview.messages.days.map(({ day, transactional }: any) => [day, transactional.accepted])).toEqual([['2026-03-26', 1], ['2026-03-29', 2], ['2026-03-30', 1]]);
      expect(overview.messages.acceptedBefore).toBe(1);
    });
  });

  it('gives an Overview (EM-104)', async () => {
    await connect();
    const list = (await ok('/lists')).lists[0];
    await h.ctx.db.execute(sql`update email_lists set double_opt_in = false`);
    for (const name of ['ada', 'bob', 'cid']) expect((await call('POST', '/contacts', { address: `${name}@example.com`, subscriptions: [{ list: list.id, consent: 'At the desk' }] })).statusCode).toBeLessThan(300);
    await call('POST', `/lists/${list.id}/subscriptions`, { address: 'bob@example.com', state: 'unsubscribed' });
    // What came before the range, as those days left it.
    await h.ctx.db.execute(sql`insert into email_list_daily (list_id, day, subscribed, unsubscribed, removed) values (${list.id}, (now() at time zone 'utc')::date - 1, 5, 1, 1), (${list.id}, (now() at time zone 'utc')::date - 2, 50, 0, 0)`);
    await h.ctx.db.execute(sql`insert into email_counters (email_database_id, dimension, day, stream, sending_kind, accepted, delivered) values (${id}, 'total', (now() at time zone 'utc')::date - 1, 'marketing', 'campaign', 200, 150)`);
    const message = await send('ada@example.com', { content: TEXT });
    await deliver(h.ctx);
    await happens(event('delivered', message));
    await h.ctx.db.execute(sql`update email_connections set state = 'limited', state_reasons = '[{"code":"sandbox","message":"This account is in the sandbox."}]' where id = ${connectionId}`);
    await h.ctx.db.execute(sql`update email_domains set state = 'failed', reason = 'DKIM is missing.'`);

    const overview = await ok('/overview?preset=today');
    expect(overview).toMatchObject({
      messages: { accepted: 1, acceptedBefore: 200 }, rates: { delivery: { value: 1 } }, ratesBefore: { delivery: { value: 0.75, count: 150, of: 200 } },
      contacts: { total: 3, added: 3, lists: [{ id: list.id, subscribed: 2, gained: 3, lost: 1, before: { gained: 5, lost: 2 } }] },
      reputation: { score: null, messages: 200 - 200 },
    });
    // Nothing that was sent counts its clicks: null, and not a zero that says nobody clicked.
    expect([overview.rates.clicksPerDelivered, overview.rates.opensPerDelivered, overview.ratesBefore.open]).toEqual([null, null, null]);
    expect(overview.attention).toEqual([
      { about: 'connection', subjectId: connectionId, name: 'Fake account', message: 'This account is in the sandbox.', since: null },
      { about: 'domain', subjectId: expect.stringMatching(/^edm_/), name: 'mail.example.com', message: 'DKIM is missing.', since: null },
    ]);
    expect(JSON.stringify(overview)).not.toContain('@');

    // Once a template does, a zero says so, here and in the list.
    const counting = await template('receipt', { clicks: true });
    await send('ada@example.com', { template: 'receipt' });
    await deliver(h.ctx);
    expect((await ok('/overview?preset=today')).rates).toMatchObject({ clicksPerDelivered: { count: 0, of: 1 }, opensPerDelivered: null });
    const listed = (await ok('/reports/transactional')).reports;
    expect(listed.map(({ id: one, figures }: any) => [one, figures.clicks, figures.opens]).sort()).toEqual([['inline', null, null], [counting, 0, null]].sort());
    // The host that every link of a message leads to does not answer (EM-246).
    await h.ctx.db.transaction((tx) => linkDomainProblem(tx, id, 'links.example.com', 'links.example.com does not answer.', 'https://inlet.example.com'));
    expect((await ok('/overview?preset=today')).attention).toContainEqual({ about: 'link_domain', subjectId: 'link_domain', name: 'links.example.com', message: 'links.example.com does not answer.', since: expect.any(String) });
  });

  it('gives no share when more happened in a range than left in it, and never 0% of something (EM-101)', async () => {
    await connect();
    const today = sql`(now() at time zone 'utc')::date`;
    await h.ctx.db.execute(sql`insert into email_counters (email_database_id, sending_id, dimension, day, stream, sending_kind, recipients, attempted, accepted, delivered, unsubscribed, complained) values
      (${id}, 'tpl_1', 'total', ${today} - 1, 'transactional', 'transactional', 100000, 100000, 100000, 100000, 0, 1), (${id}, 'tpl_1', 'total', ${today}, 'transactional', 'transactional', 3, 3, 3, 3, 12, 0)`);
    const report = await ok('/reports/transactional/tpl_1?preset=today');
    expect(report.rates.unsubscribe).toEqual({ value: null, count: 12, of: 3, basis: 'delivered', says: '12 were unsubscribed from, and only 3 delivered messages are counted here, so there is no share to give. An outcome counts on the day it comes.' });
    expect((await ok('/reports/transactional/tpl_1')).rates.complaint.says).toBe('1 of 100,003 delivered messages was reported as spam: less than 0.01%.');
  });

  describe('deliverability (EM-270 to EM-272)', () => {
    const finding = (check: string, status: string) => ({ check, status, name: check, records: [], purpose: '', message: '' });
    /** Figures of yesterday for a domain, as so many messages left them. */
    const yesterday = async (figures: Record<string, number>, options: { domain?: string; stream?: string; sending?: string; test?: boolean; daysAgo?: number } = {}) => {
      const { domain = 'mail.example.com', stream = 'marketing', sending = 'cmp_1', test = false, daysAgo = 1 } = options;
      for (const [dimension, value] of [['total', ''], ['sender_domain', domain]]) {
        await h.ctx.db.execute(sql`
          insert into email_counters (email_database_id, sending_id, dimension, value, day, stream, sending_kind, on_test_connection, ${sql.join(Object.keys(figures).map((name) => sql.identifier(name)), sql`, `)})
          values (${id}, ${sending}, ${dimension}, ${value}, (now() at time zone 'utc')::date - ${daysAgo}::int, ${stream}::inlet_email_stream, ${stream === 'transactional' ? 'transactional' : 'campaign'}::inlet_email_sending_kind, ${test}, ${sql.join(Object.values(figures).map((n) => sql`${n}`), sql`, `)})`);
      }
    };

    it('scores each domain and the whole over thirty days, with what lowered it, and lists what did', async () => {
      await connect();
      await yesterday({ accepted: 1_000, delivered: 970, bounced_hard: 20 });
      await yesterday({ accepted: 500, delivered: 500 }, { stream: 'transactional', sending: 'tpl_1', daysAgo: 3 });
      await yesterday({ accepted: 100, delivered: 100, complained: 3 }, { sending: 'cmp_2', domain: 'news.example.com', daysAgo: 2 });
      // Neither the test connection nor what is older counts.
      await yesterday({ accepted: 9_000, bounced_hard: 9_000 }, { sending: 'cmp_t', test: true });
      await yesterday({ accepted: 9_000, bounced_hard: 9_000 }, { sending: 'cmp_o', daysAgo: 31 });
      expect((await ok('/deliverability')).domains).toMatchObject([{ domain: 'mail.example.com', messages: 1_500, score: 95, causes: [{ signal: 'hard_bounces', penalty: 5 }] }, { domain: 'news.example.com', score: null, level: null }]);

      const inspect = (spf: string, dkim: string, dmarc: string) => h.ctx.db.execute(sql`update email_domains set dns_findings = ${JSON.stringify({ findings: [finding('spf', spf), finding('dkim', dkim), finding('dmarc', dmarc)] })}::jsonb where name = 'mail.example.com'`);
      await inspect('unknown', 'unknown', 'unknown');
      expect((await ok('/deliverability')).domains[0].score).toBe(95);
      await inspect('pass', 'fail', 'missing');
      const read = await ok('/deliverability');
      expect(read.domains[0]).toMatchObject({ score: 55, level: 'at_risk', causes: [{ signal: 'hard_bounces' }, { signal: 'authentication', penalty: 30 }, { signal: 'dmarc', penalty: 10 }] });
      expect(read.overall).toMatchObject({ messages: 1_600, score: 100 - 5 - 22 - 40 });
      expect(read.ledger.map(({ sendingId, sendingKind, effect, accepted }: any) => [sendingId, sendingKind, effect, accepted])).toEqual([['cmp_1', 'campaign', 'harmful', 1_000], ['cmp_2', 'campaign', 'harmful', 100], [null, 'transactional', 'none', 500]]);
      expect(read.notSeen[0]).toMatchObject({ provider: 'Gmail', url: 'https://postmaster.google.com/' });
    });

    it('leaves out the messages of the last hour, and counts those nobody has heard of after it', async () => {
      await connect();
      await yesterday({ accepted: 200, delivered: 200 });
      const sent: string[] = [];
      for (let k = 0; k < 20; k += 1) sent.push(await send(`p${k}@example.com`, { content: TEXT }));
      await deliver(h.ctx);
      await happens(...sent.slice(0, 5).map((one) => event('bounced', one, { bounceClass: 'hard' })), ...sent.slice(5, 7).map((one) => event('delivered', one)));
      expect((await ok('/deliverability')).overall).toMatchObject({ messages: 200, score: 100, causes: [] });
      // An hour later, by the messages' own times.
      await h.ctx.db.execute(sql`update email_messages set accepted_at = accepted_at - interval '61 minutes', created_at = created_at - interval '61 minutes'`);
      expect((await ok('/deliverability')).overall).toMatchObject({ messages: 220, causes: [{ signal: 'hard_bounces', count: 5, of: 220 }, { signal: 'undelivered', penalty: 8, count: 13, of: 220 }] });
    });

    it('counts as undelivered only messages accepted in the days it counts', async () => {
      await connect();
      for (let k = 0; k < 20; k += 1) await send(`p${k}@example.com`, { content: TEXT });
      await deliver(h.ctx);
      // Less than thirty times twenty-four hours ago, and on the day before the thirty.
      await h.ctx.db.execute(sql`update email_messages set accepted_at = ((now() at time zone 'utc')::date - 29)::timestamp at time zone 'utc' - interval '1 second', created_at = created_at - interval '31 days'`);
      await h.ctx.db.execute(sql`update email_counters set day = day - 30`);
      await yesterday({ accepted: 200, delivered: 200 });
      expect((await ok('/deliverability')).overall).toMatchObject({ messages: 200, score: 100, causes: [] });
    });

    it('announces when the transactional stream passes a limit, exactly there, once, and when it is back (EM-261, EM-264)', async () => {
      await connect();
      const open = async () => (await h.ctx.db.select().from(emailIncidents).where(eq(emailIncidents.kind, 'guard'))).map(({ figures, closedAt }) => [figures.measure, figures.count, figures.messages, closedAt !== null]);
      const watched = async (figures: Record<string, number>, options: Parameters<typeof yesterday>[1] = {}) => {
        await h.ctx.db.execute(sql`delete from email_counters`);
        await yesterday(figures, { stream: 'transactional', sending: 'tpl_1', ...options });
        await watchTransactional(h.ctx);
        return open();
      };
      // Two per cent, and 0.1%, are the limits and not above them.
      expect(await watched({ accepted: 500, delivered: 5_000, bounced_hard: 10, complained: 5 })).toEqual([]);
      expect(await watched({ accepted: 100, delivered: 100, bounced_hard: 9, complained: 4 })).toEqual([]);
      // The provider's own list, failures of authentication, tests, other streams, and what is older than seven days.
      expect(await watched({ accepted: 100, delivered: 100, bounced_suppressed: 90, failed: 90 })).toEqual([]);
      expect(await watched({ accepted: 100, bounced_hard: 50 }, { test: true })).toEqual([]);
      expect(await watched({ accepted: 100, bounced_hard: 50 }, { stream: 'marketing' })).toEqual([]);
      expect(await watched({ accepted: 100, bounced_hard: 50 }, { daysAgo: 7 })).toEqual([]);
      expect(await watched({ accepted: 499, delivered: 4_999, bounced_hard: 10, complained: 5 }, { daysAgo: 6 })).toEqual([['bounces', 10, 499, false], ['complaints', 5, 4_999, false]]);
      expect(await watched({ accepted: 499, delivered: 4_999, bounced_hard: 11, complained: 0 })).toEqual([['bounces', 10, 499, false], ['complaints', 5, 4_999, true]]);
      expect((await ok('/deliverability')).guard).toMatchObject({ windowDays: 7, bounces: { crossed: true, count: 11, of: 499, minimum: 10, limitPercent: 2 }, complaints: { crossed: false } });
      expect((await ok('/overview')).attention).toContainEqual(expect.objectContaining({ about: 'guard', message: expect.stringContaining('Nothing was stopped') }));
      // It goes on sending.
      const message = await send('ada@example.com', { content: TEXT });
      await deliver(h.ctx);
      expect((await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.id, message)))[0]!.state).toBe('accepted');
      // Nothing for a week: it is over.
      await h.ctx.db.execute(sql`delete from email_counters`);
      await watchTransactional(h.ctx);
      expect((await open()).every(([, , , closed]) => closed)).toBe(true);
    });

    it('takes limits from an Admin, and from a key only stricter ones (7.2)', async () => {
      const { secret } = await createCredential(h, project, 'secret');
      const asKey = (body: unknown) => withKey(h.app, secret, 'PATCH', `/v1/email-databases/${id}/limits`, body);
      expect((await ok('/limits')).guard).toMatchObject({ bouncePercent: 2, complaintPercent: 0.1, maximums: { bouncePercent: 5, complaintPercent: 0.3 }, minimums: { bounces: 10, complaints: 5 } });
      expect((await call('PATCH', '/limits', { guard: { bouncePercent: 5, complaintPercent: 0.3 } })).json().guard).toMatchObject({ bouncePercent: 5, complaintPercent: 0.3 });
      expect((await asKey({ guard: { bouncePercent: 1.5 } })).json().guard).toMatchObject({ bouncePercent: 1.5, complaintPercent: 0.3 });
      const loosened = await asKey({ guard: { bouncePercent: 1.6 } });
      expect([loosened.statusCode, loosened.json().error.code]).toEqual([403, 'insufficient_scope']);
      expect((await asKey({ guard: { bouncePercent: 1.5 } })).statusCode).toBe(200);
      for (const guard of [{ bouncePercent: 5.1 }, { complaintPercent: 0.31 }, { bouncePercent: 0 }, { bouncePercent: 1.23456 }, {}]) expect((await call('PATCH', '/limits', { guard })).statusCode, JSON.stringify(guard)).toBe(400);
      const activity = (await ok('/activity')).activity.filter(({ kind }: any) => kind === 'guard_limits_changed');
      expect(activity.map(({ actor, details }: any) => [actor.kind, details.after.bouncePercent])).toEqual([['key', 1.5], ['user', 5]]);
    });
  });

  it('answers every route as section 7.2 says, for each role and credential', async () => {
    await connect();
    const [domain] = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_domains`)).rows;
    const bearer = async (of: string, kind: 'secret' | 'publishable') => ({ authorization: `Bearer ${(await createCredential(h, of, kind)).secret}` });
    const who: Record<string, Record<string, string>> = { nobody: {}, publishable: await bearer(project, 'publishable'), stranger: await bearer(await createProject(h, 'Strangers'), 'secret'), key: await bearer(project, 'secret') };
    for (const role of ['viewer', 'creator', 'admin']) {
      const { token } = (await call('POST', '/invitations', { role })).json();
      await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, payload: { email: `${role}@example.com`, password: 'a-long-enough-password' } });
      who[role] = { cookie: await signIn(h.app, `${role}@example.com`, 'a-long-enough-password') };
    }
    const plan = (await call('POST', '/warmups', { domainId: domain!.id, firstVolume: 10, targetVolume: 20, days: 5 })).json().id;
    const routes: [string, 'GET' | 'POST' | 'PATCH', string, unknown?][] = [
      ...['/overview', '/reports/transactional', '/reports/transactional/inline', '/reports/transactional/inline/hours', '/reports/transactional/inline/time-to-click', '/history/sendings', '/history/recipient-domains', '/deliverability', '/limits', '/warmups', `/warmups/${plan}`, '/export/report?kind=transactional&sending=inline']
        .map((path): [string, 'GET', string] => ['vkca', 'GET', path]),
      ['-k-a', 'PATCH', '/limits', { guard: { bouncePercent: 1 } }], ['---a', 'PATCH', '/limits', { guard: { bouncePercent: 3 } }], ['-kca', 'POST', '/warmups', { domainId: domain!.id, firstVolume: 10, targetVolume: 20, days: 5 }],
      ['-kca', 'PATCH', `/warmups/${plan}`, { state: 'paused' }], ['--ca', 'PATCH', `/warmups/${plan}`, { advisory: true }], ['--ca', 'PATCH', `/warmups/${plan}`, { state: 'ended' }],
    ];
    for (const [allowed, method, path, body] of routes) {
      const status = async (headers: Record<string, string>) => (await h.app.inject({ method, url: `/v1/email-databases/${id}${path}`, headers, ...(body === undefined ? {} : { payload: body as object }) })).statusCode;
      expect([await status(who.nobody!), await status(who.publishable!), await status(who.stranger!)], `${method} ${path}`).toEqual([401, 403, 404]);
      let seen = '';
      for (const role of ['viewer', 'key', 'creator', 'admin']) seen += (await status(who[role]!)) === 403 ? '-' : role[0];
      expect(seen, `${method} ${path} ${JSON.stringify(body)}`).toBe(allowed);
    }
  });

  it('serves the four prompts over HTTP too, and the tools of the audit answer (EM-157)', async () => {
    const { secret } = await createCredential(h, project, 'secret');
    const rpc = async (method: string, params: object) => {
      const answer = await h.app.inject({ method: 'POST', url: '/v1/mcp', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${secret}` }, payload: { jsonrpc: '2.0', id: 1, method, params } });
      expect(answer.statusCode, answer.body).toBe(200);
      return answer.json().result;
    };
    expect((await rpc('prompts/list', {})).prompts).toMatchObject([{ name: 'draft_newsletter_issue' }, { name: 'review_newsletter_performance' }, { name: 'plan_email_campaign' }, { name: 'audit_email_deliverability', arguments: [{ name: 'emailDatabaseId', required: false }] }]);
    expect((await rpc('prompts/get', { name: 'audit_email_deliverability', arguments: { emailDatabaseId: id } })).messages[0].content.text).toContain(id);
    for (const name of ['get_email_overview', 'get_email_report', 'get_email_deliverability']) expect((await rpc('tools/call', { name, arguments: { emailDatabaseId: id } })).isError, name).toBeFalsy();
    const refused = await rpc('tools/call', { name: 'update_email_limits', arguments: { emailDatabaseId: id, bouncePercent: 3 } });
    expect([refused.isError, refused.content[0].text]).toEqual([true, expect.stringContaining('insufficient_scope')]);
  });

  it('says what would enable the detail that needs the event store (EM-105)', async () => {
    for (const path of ['/reports/transactional/inline/hours', '/reports/transactional/inline/time-to-click', '/history/sendings', '/history/recipient-domains']) {
      const answer = await call('GET', path);
      expect([answer.statusCode, answer.json().error.code], path).toEqual([409, 'analytics_not_enabled']);
      expect(answer.json().error.message).toContain('docker compose --profile analytics up -d');
    }
  });
});
