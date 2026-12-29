import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { GUARD } from '@inlet/shared/email';
import { emailMessageEvents, emailSendings } from '../../src/db/schema.js';
import { runEmailRetention } from '../../src/services/email/retention.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { flushTracking } from '../../src/services/email/tracking.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeEvent, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { fakeEvents } from '../setup/mail-events.js';
import { deliver } from '../setup/mail.js';
import { addPeople, audienceOf, edition, sendingRow, stagedOf } from '../setup/sendings.js';

/** What an issue and a campaign did (Email PRD EM-100 to EM-104, EM-143; Newsletters EM-479; Campaigns EM-615, EM-619, EM-670, EM-671), and the calendar. Without an event store that answers. */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const BROWSER = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0' };
const say = (subject: string) => ({ format: 'blocks' as const, subject, preheader: 'p', markdown: '[One](https://shop.example/one) [Two](https://shop.example/two)' });
const CONTENT = { en: say('Spring'), fr: say('Printemps') };
const PAID = { source: 'custom', event: 'order_paid' };

describe('reports of issues and campaigns', () => {
  let h: Harness;
  let c: Campaigns;
  let fake: FakeProvider;
  const provider = fakeEvents(() => h, () => c.connectionId);

  beforeAll(async () => {
    // Named, and nothing answers there: the bundled stack without its profile, or a store that is stopped.
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: 'http://inlet:inlet@127.0.0.1:9', INLET_CLICKHOUSE_READ_URL: 'http://inlet:inlet@127.0.0.1:9', INLET_PUBLIC_URL: 'https://inlet.example.com' });
    h.ctx.now = () => Date.now();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    vi.useRealTimers();
    await h.reset();
    fake = installFakeProvider();
    c = await campaigns(h);
  });

  const people = (n: number, more = {}) => addPeople(h.ctx, c.id, n, { lists: [c.listId], ...more });
  const send = async (more: Json, count: number): Promise<string> => {
    const { id } = await c.write(more);
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: count });
    await drainSendings(h.ctx);
    return id;
  };
  const release = async (id: string, count: number) => {
    const { nextWave } = await c.read(id);
    await c.ok('POST', `/sendings/${id}/release`, { people: count, wave: nextWave.number, confirmRecipientCount: Math.min(count, nextWave.people || count) });
    await drainSendings(h.ctx);
    await deliver(h.ctx);
  };
  const settled = () => h.ctx.db.execute(sql`update email_messages set accepted_at = accepted_at - interval '1 minute', created_at = created_at - interval '1 minute' where accepted_at is not null`);
  const report = (id: string, query = '') => c.ok('GET', `/reports/campaign/${id}${query}`);

  it('a campaign’s figures by wave, version, language, link and domain equal its messages, whatever the order of the events', async () => {
    const seed = Date.now() % 100_000;
    let state = seed + 1;
    const random = () => ((state = (state * 48_271 + 11) % 2_147_483_647) / 2_147_483_647);
    await c.ok('PATCH', '', { tracking: { clicks: 'individual', opens: 'individual' } });
    await people(40, { language: 'en' });
    await people(20, { prefix: 'f', language: 'fr' });
    await h.ctx.db.execute(sql`update email_contacts set address = replace(address, 'example.com', 'd' || (length(id) + ascii(right(id, 1))) % 3 || '.example'), address_normalized = replace(address_normalized, 'example.com', 'd' || (length(id) + ascii(right(id, 1))) % 3 || '.example'), tracking_choice = (case when ascii(right(id, 1)) % 2 = 0 then 'granted' else 'unknown' end)::inlet_email_tracking_choice`);
    const id = await send({ content: CONTENT, goal: PAID, holdoutPercent: 10, plan: { steps: [{ people: 12 }, { rest: true }], release: 'by_hand' }, test: { what: 'content', b: { content: { en: say('Summer'), fr: say('Été') } }, sharePercent: 40, choose: 'person' } }, 54);
    const visit = async (all: typeof fake.accepted) => {
      for (const { html } of all) for (const [, path] of [...html!.matchAll(/https:\/\/inlet\.example\.com(\/e\/[lo]\/[\w.-]+)/g)].filter(() => random() < 0.4)) await h.app.inject({ url: path!, headers: random() < 0.9 ? BROWSER : { 'user-agent': 'curl/8' } });
      await flushTracking(h.ctx);
    };
    let hardBounces = 0;
    let complaints = 0;
    const news = async () => {
      const found = (await stagedOf(h.ctx, id)).filter(({ acceptedAt }) => acceptedAt !== null);
      const events: FakeEvent[] = found.flatMap(({ id: one }) => {
        const some = (share: number, type: string, more: FakeEvent = {}) => (random() < share ? [provider.event(type, one, { occurredAt: new Date(Date.now() - Math.floor(random() * 5_000)).toISOString(), ...more })] : []);
        // Fewer than the guard needs to pause it (EM-260): a paused campaign releases no wave.
        const bounced = hardBounces < GUARD.bounces.minimum - 1 ? some(0.05, 'bounced', { bounceClass: 'hard' }) : [];
        const complained = complaints < GUARD.complaints.minimum - 1 ? some(0.05, 'complained') : [];
        hardBounces += bounced.length;
        complaints += complained.length;
        return [...some(0.8, 'delivered'), ...some(0.1, 'bounced', { bounceClass: 'soft' }), ...bounced, ...complained];
      });
      const mixed = [...events, ...events].sort(() => random() - 0.5);
      for (let at = 0; at < mixed.length; at += 30) await provider.post(mixed.slice(at, at + 30).filter((one, k, all) => all.findIndex((other) => other.id === one.id) === k));
      await provider.happens();
    };
    const buys = async () => {
      for (const { contactId, place } of await audienceOf(h.ctx, id)) if (random() < 0.3) await c.ok('POST', '/events', { contact: { contactId }, name: 'order_paid', eventId: `${place}-${random()}` });
    };
    for (const act of [() => release(id, 12), () => settled(), () => visit(fake.accepted.slice(0, 12)), news, buys, () => release(id, 40), settled, news, async () => void (await c.ok('POST', `/sendings/${id}/choose-variant`, { winner: 'b' })), () => release(id, 15), () => settled(), buys, () => visit(fake.accepted), news, () => release(id, 54), settled, news]) await act();
    expect((await sendingRow(h.ctx, id)).releasedPlace).toBe(60);

    // From the rows alone, in a few lines that share nothing with the counters.
    const messages = await stagedOf(h.ctx, id);
    const clicks = (await h.ctx.db.select().from(emailMessageEvents)).filter(({ type }) => type === 'clicked');
    const links = new Map((await h.ctx.db.execute<{ id: string; url: string }>(sql`select id, url from email_links`)).rows.map((row) => [row.id, row.url]));
    const truth = (some: typeof messages) => ({
      recipients: some.length, accepted: some.filter((m) => m.acceptedAt).length, delivered: some.filter((m) => m.deliveredAt).length, bouncedHard: some.filter((m) => m.bounceClass === 'hard').length, bouncedSoft: some.filter((m) => m.bouncedAt && m.bounceClass !== 'hard').length,
      complained: some.filter((m) => m.complainedAt).length, goalReached: some.filter((m) => m.goalReachedAt).length, trackedDelivered: some.filter((m) => m.trackedIndividually && m.deliveredAt).length, trackedClicked: some.filter((m) => m.trackedIndividually && m.firstClickedAt).length,
    });
    const by = (key: (m: (typeof messages)[number]) => string) => Object.fromEntries([...new Set(messages.map(key))].toSorted().map((value) => [value, truth(messages.filter((m) => key(m) === value))]));
    const pressed = (some: typeof clicks, machine = false) => some.filter((one) => one.machine === machine).reduce((sum, { count }) => sum + count, 0);
    const read = await report(id);
    const rows = (from: Json[]) => Object.fromEntries(from.map(({ value, figures }) => [value, Object.fromEntries(Object.keys(truth([])).map((name) => [name, figures[name]]))]).toSorted(([a], [b]) => (a! < b! ? -1 : 1)));
    const seeded = `seed ${seed}`;
    expect(read.figures, seeded).toMatchObject({ ...truth(messages), clicks: pressed(clicks), machineClicks: pressed(clicks, true), skippedHeldOut: 0 });
    expect(rows(read.waves), seeded).toEqual(by(({ wave }) => String(wave)));
    expect(rows(read.variants), seeded).toEqual(by(({ variant }) => variant!));
    expect(rows(read.languages), seeded).toEqual(by(({ language }) => language!));
    expect(rows(read.recipientDomains), seeded).toEqual(by(({ recipientDomain }) => recipientDomain));
    for (const language of ['en', 'fr']) expect(read.languages.find((one: Json) => one.value === language).figures.clicks, seeded).toBe(pressed(clicks.filter((one) => one.language === language)));
    expect(Object.fromEntries(read.links.map((one: Json) => [one.url.split('?')[0], [one.clicks, one.machineClicks]])), seeded).toEqual(Object.fromEntries(['one', 'two'].map((name) => {
      const mine = clicks.filter((one) => links.get(one.linkId!)!.startsWith(`https://shop.example/${name}`));
      return [`https://shop.example/${name}`, [pressed(mine), pressed(mine, true)]];
    })));
    // Each wave says who released it and when, and the test is apart from what left after the choice.
    expect(read.waves.map(({ value, release: by }: Json) => [value, by.people, by.releasedBy?.kind]).toSorted()).toEqual([['1', 12, 'user'], ['2', 10, 'user'], ['3', 15, 'user'], ['4', 17, 'user']]);
    const tested = messages.filter(({ wave }) => wave! <= 2);
    for (const version of ['a', 'b'] as const) expect(read.test.figures[version].delivered, seeded).toBe(truth(tested.filter(({ variant }) => variant === version)).delivered);
    expect(read.test).toMatchObject({ winner: 'b', winnerBy: 'person', counted: null });
    expect(read.notes.join(' ')).toContain('after the choice');
    expect(read.goal).toMatchObject({ reached: read.figures.goalReached, comparison: { heldOut: { of: 6 } } });
    expect(read).toMatchObject({ kind: 'campaign', id, name: 'Spring', leftOut: {}, followUps: [], templates: null });
  }, 60_000);

  it('of a test, clicks and openings in total are shown until the choice, and then nobody is told a wrong number', async () => {
    await people(20, { language: 'en' });
    const id = await send({ content: { en: CONTENT.en }, plan: { steps: [{ rest: true }], release: 'by_hand' }, test: { what: 'subject', b: { subjects: { en: 'Summer' } }, sharePercent: 50, choose: 'person' } }, 20);
    await release(id, 10);
    await settled();
    const mine = async (variant: string) => {
      const to = new Set((await stagedOf(h.ctx, id)).filter((one) => one.variant === variant).map(({ address }) => address));
      return fake.accepted.find((one) => to.has(one.to.address))!;
    };
    const press = async (variant: string, times: number) => {
      const [, path] = /https:\/\/inlet\.example\.com(\/e\/l\/[\w.-]+)/.exec((await mine(variant)).html!)!;
      for (let n = 0; n < times; n += 1) await h.app.inject({ url: path!, headers: BROWSER });
      await flushTracking(h.ctx);
    };
    await press('a', 2);
    await press('b', 3);
    const counted = { a: { clicks: 2, opens: null }, b: { clicks: 3, opens: null } };
    expect((await report(id)).test.counted).toEqual(counted);
    expect((await c.read(id)).test.counted).toEqual(counted);
    await c.ok('POST', `/sendings/${id}/choose-variant`, { winner: 'b' });
    // Nobody else has it yet.
    expect((await report(id)).test.counted).toEqual(counted);
    await release(id, 10);
    await press('b', 4);
    const read = await report(id);
    expect(read.test.counted).toBeNull();
    expect(read.variants.map(({ value, figures }: Json) => [value, figures.recipients, figures.clicks]).toSorted()).toEqual([['a', 5, 2], ['b', 15, 7]]);
  });

  it('lists those of a kind that are still there, and answers 404 for one that is gone', async () => {
    await people(2);
    const [kept, gone] = [await send({ name: 'Kept' }, 2), await send({ name: 'Gone' }, 2)];
    await c.leave();
    expect((await c.ok('GET', '/reports/campaign')).reports).toHaveLength(2);
    expect((await c.ok('GET', '/overview')).sendings.last.map(({ name }: Json) => name).toSorted()).toEqual(['Gone', 'Kept']);
    await c.ok('DELETE', `/campaigns/${gone}`);
    expect(await c.ok('GET', '/reports/campaign')).toMatchObject({ total: 1, reports: [{ id: kept, name: 'Kept', figures: { recipients: 2 } }] });
    expect((await c.ask('GET', `/reports/campaign/${gone}`)).statusCode).toBe(404);
    // Of the other kind it is none either.
    expect((await c.ask('GET', `/reports/issue/${kept}`)).statusCode).toBe(404);
    expect((await c.ok('GET', '/overview')).sendings.last.map(({ name }: Json) => name)).toEqual(['Kept']);
    // What it did to the score stays, and it has no name any more.
    expect(Object.fromEntries((await c.ok('GET', '/deliverability')).ledger.map((one: Json) => [one.sendingId, one.sendingName]))).toEqual({ [kept]: 'Kept', [gone]: null });
  });

  it('the list of campaigns compares them, by a period too (EM-672)', async () => {
    await people(3);
    const id = await send({ name: 'Sent' }, 3);
    await c.leave();
    await c.heard(id, { bounced: 1 });
    const old = await send({ name: 'Old' }, 2);
    await h.ctx.db.execute(sql`update email_sendings set started_at = started_at - interval '40 days' where id = ${old}`);
    await c.write({ name: 'Draft' });
    const figures = { recipients: 3, accepted: 3, delivered: 2, bouncedHard: 1, complained: 0, clicks: 0, unsubscribed: 0, goalReached: 0 };
    const listed = (await c.ok('GET', '/campaigns')).campaigns as Json[];
    expect(listed.map(({ name, figures: found }) => [name, found && { ...found }])).toEqual([['Draft', null], ['Old', { ...figures, recipients: 2, accepted: 0, delivered: 0, bouncedHard: 0 }], ['Sent', figures]]);
    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
    const named = async (query: string) => ((await c.ok('GET', `/campaigns?${query}`)).campaigns as Json[]).map(({ name }) => name);
    expect(await named(`from=${day(50)}&to=${day(30)}`)).toEqual(['Old']);
    expect(await named(`from=${day(3)}&to=${day(-1)}&state=sent`)).toEqual(['Sent']);
    expect((await c.ask('GET', `/campaigns?from=${day(3)}`)).statusCode).toBe(400);
  });

  it('has the report of what follows it beside its own, and of an issue as of a campaign', async () => {
    const { id: newsletterId, listId } = await c.ok('POST', '/newsletters', { name: 'Harbour Notes', senderId: c.senderId });
    await addPeople(h.ctx, c.id, 3, { lists: [listId] });
    const { id } = await c.ok('POST', `/newsletters/${newsletterId}/issues`, { name: 'Winter tides', content: { en: edition('Winter tides', 'Hello') } });
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 3 });
    await c.leave();
    await addPeople(h.ctx, c.id, 2, { prefix: 'late', lists: [listId] });
    const { id: next } = await c.ok('POST', `/sendings/${id}/follow-up`, { what: 'joined_since' });
    await c.ok('POST', `/sendings/${next}/send`, { confirmRecipientCount: 2 });
    await c.leave();
    const read = await c.ok('GET', `/reports/issue/${id}`);
    expect(read).toMatchObject({ kind: 'issue', name: 'Winter tides', figures: { accepted: 3 }, test: null, goal: null, followUps: [{ id: next, what: 'joined_since', state: 'sent', figures: { accepted: 2 } }] });
    // Its whole life, unless a range is asked for.
    await h.ctx.db.execute(sql`update email_counters set day = day - 200 where sending_id = ${id}`);
    expect((await c.ok('GET', `/reports/issue/${id}`)).figures.accepted).toBe(3);
    expect((await c.ok('GET', `/reports/issue/${id}?preset=last30Days`)).figures.accepted).toBe(0);
  });

  it('gives everybody a sending was for, with what became of their message, to whoever may export contacts (EM-671)', async () => {
    await people(6);
    const id = await send({ holdoutPercent: 17, plan: { steps: [{ people: 3 }, { rest: true }], release: 'by_hand' } }, 5);
    await release(id, 3);
    await c.heard(id, { bounced: 1 });
    const audience = await audienceOf(h.ctx, id);
    await h.ctx.db.execute(sql`update email_contacts set user_id = '=cmd()' where id = ${audience[0]!.contactId}`);
    const deleted = audience.find(({ heldOut, place }) => !heldOut && place > 4)!;
    await c.ok('DELETE', `/contacts/${deleted.contactId}`);
    const { items, nextCursor } = await c.ok('POST', '/export/people', { sending: id, limit: 4 });
    const more = (await c.ok('POST', '/export/people', { sending: id, limit: 4, cursor: nextCursor })).items;
    const rows = [...items, ...more] as Json[];
    expect(rows.map(({ place }) => place)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(rows.map(({ state }) => state).toSorted()).toEqual(['bounced', 'deleted', 'delivered', 'delivered', 'held_out', 'pending'].toSorted());
    expect(rows.find(({ state }) => state === 'deleted')).toMatchObject({ contactId: null, address: null, userId: null });
    expect(rows.filter(({ state }) => state !== 'deleted').every(({ address }) => /@example\.com$/.test(address))).toBe(true);
    const csv = (await c.ask('GET', `/export/people?sending=${id}`)).body;
    expect(csv).toContain("'=cmd()");
    expect(csv.trim().split('\r\n')).toHaveLength(7);
    expect((await c.byKey('GET', `/export/people?sending=${id}`)).statusCode).toBe(200);
    for (const [path, status] of [['/export/people', 400], ['/export/people?sending=cmp_none', 404], [`/export/people?sending=${c.listId}`, 404], [`/export/people?sending=${id}&kind=campaign`, 400]] as const) expect([path, (await c.ask('GET', path)).statusCode]).toEqual([path, status]);
    // The figures of its report, as a file, name nobody.
    const file = (await c.ask('GET', `/export/report?kind=campaign&sending=${id}`)).body;
    expect(file).toContain('wave,1');
    expect(file).not.toMatch(/@|Ada/);

    // Once retention has taken the messages, it still says who received it.
    await c.ok('POST', `/sendings/${id}/stop`);
    await c.leave();
    await h.ctx.db.execute(sql`update email_messages set created_at = created_at - interval '14 months', state_at = state_at - interval '14 months', last_attempt_at = last_attempt_at - interval '14 months'`);
    await h.ctx.db.execute(sql`update email_send_batches set last_attempt_at = last_attempt_at - interval '14 months'`);
    await runEmailRetention(h.ctx);
    expect(await stagedOf(h.ctx, id)).toEqual([]);
    expect(((await c.ok('POST', '/export/people', { sending: id })).items as Json[]).map(({ state }) => state ?? 'null').toSorted()).toEqual(['deleted', 'held_out', 'null', 'received', 'received', 'received']);
  });

  it('exports the issues of a newsletter, with what was sent or is written of each, a line for each language (EM-143)', async () => {
    const { id: newsletterId, listId } = await c.ok('POST', '/newsletters', { name: 'Harbour Notes', senderId: c.senderId });
    await addPeople(h.ctx, c.id, 2, { lists: [listId] });
    const issue = async (name: string, more: Json = {}) => (await c.ok('POST', `/newsletters/${newsletterId}/issues`, { name, content: { en: edition(name, `About ${name}`), ...more } })).id as string;
    const sent = await issue('Winter tides', { fr: edition('Marées', '=cmd()') });
    await c.ok('POST', `/sendings/${sent}/send`, { confirmRecipientCount: 2 });
    await c.leave();
    const draft = await issue('Spring');
    await c.write({ name: 'A campaign' });

    const first = await c.ok('POST', '/export/issues', { newsletter: newsletterId, limit: 1 });
    const { items, nextCursor } = await c.ok('POST', '/export/issues', { newsletter: newsletterId, limit: 1, cursor: first.nextCursor });
    expect(nextCursor).toBeNull();
    expect([...first.items, ...items]).toMatchObject([{ id: draft, title: 'Spring', state: 'draft', startedAt: null }, { id: sent, title: 'Winter tides', state: 'sent', slug: 'winter-tides', content: { en: { subject: 'Winter tides' }, fr: { subject: 'Marées' } }, figures: { accepted: 2 } }]);
    const csv = (await c.ask('GET', `/export/issues?newsletter=${newsletterId}`)).body as string;
    expect(csv.trim().split('\r\n')).toHaveLength(4);
    expect(csv).toContain("'=cmd()");
    expect(JSON.parse((await c.ask('GET', `/export/issues?newsletter=${newsletterId}&format=json`)).body).issues).toHaveLength(2);
    for (const [path, status] of [['/export/issues', 400], ['/export/issues?newsletter=nwl_none', 404], [`/export/issues?newsletter=${newsletterId}&sending=${sent}`, 400], [`/export/contacts?newsletter=${newsletterId}`, 400]] as const) expect([path, (await c.ask('GET', path)).statusCode]).toEqual([path, status]);
  });

  it('two sendings on one day are seen in the calendar', async () => {
    await people(2);
    const other = (await c.ok('POST', '/lists', { name: 'Other' })).id as string;
    await people(1, { prefix: 'o', lists: [other] });
    const { id: newsletterId, listId } = await c.ok('POST', '/newsletters', { name: 'Harbour Notes', senderId: c.senderId });
    await addPeople(h.ctx, c.id, 1, { prefix: 'n', lists: [listId] });
    const at = async (local: string, name: string, more: Json = {}, count = 2) => {
      const { id } = await c.write({ name, ...more });
      await c.ok('PUT', `/sendings/${id}/schedule`, { local, confirmRecipientCount: count });
      return id;
    };
    // The clocks of the email database decide the day: Tokyo is a day ahead of this morning in Paris.
    await c.ok('PATCH', '', { timezone: 'Asia/Tokyo' });
    const [one, two, three] = [await at('2090-03-10T00:30', 'Morning'), await at('2090-03-10T18:00', 'Evening'), await at('2090-03-10T12:00', 'Elsewhere', { listId: other }, 1)];
    const service = await at('2090-03-12T09:00', 'To all', { stream: 'service', listId: null }, 4).catch(() => null);
    const { id: issue } = await c.ok('POST', `/newsletters/${newsletterId}/issues`, { name: 'Tides', content: { en: edition('Tides', 'Hello') } });
    await c.ok('PUT', `/sendings/${issue}/schedule`, { local: '2090-03-11T09:00', confirmRecipientCount: 1 });
    const read = await c.ok('GET', '/calendar?from=2090-03-10&to=2090-03-11');
    expect(read.range).toEqual({ from: '2090-03-10', to: '2090-03-11', timezone: 'Asia/Tokyo' });
    const same = { from: '2090-03-10' };
    expect(read.entries.map(({ day, id, what, sameList }: Json) => [day, id, what, sameList])).toEqual([[same.from, one, 'starts', [two]], [same.from, three, 'starts', []], [same.from, two, 'starts', [one]], ['2090-03-11', issue, 'starts', []]]);
    expect(read.entries[3]).toMatchObject({ kind: 'issue', name: 'Tides', newsletter: 'Harbour Notes', state: 'scheduled', recipients: 1, list: 'Harbour Notes' });
    expect((await c.ok('GET', '/calendar?from=2090-03-09&to=2090-03-09')).entries).toEqual([]);
    expect(service).toBeNull();

    // One under way shows its next wave, on the day it is due, and a draft nothing.
    await c.write({ name: 'Draft' });
    const running = await send({ name: 'Waves', plan: { steps: [{ people: 1 }, { rest: true }], release: 'by_itself', everyMinutes: 4_320 } }, 2);
    await c.leave();
    const { nextWave } = await c.read(running);
    const day = (when: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(when);
    const now = await c.ok('GET', `/calendar?from=${day(Date.now())}&to=${day(Date.now() + 4 * 86_400_000)}`);
    expect(now.entries.map(({ day: on, id, what, recipients }: Json) => [on, id, what, recipients])).toEqual([[day(Date.now()), running, 'starts', 2], [day(Date.parse(nextWave.at)), running, 'wave', 1]]);
    for (const query of ['', '?from=2090-03-10', '?from=2090-03-10&to=2090-03-09', '?from=2090-01-01&to=2091-12-31', '?from=2090-02-30&to=2090-03-01']) expect((await c.ask('GET', `/calendar${query}`)).statusCode, query).toBe(400);
  });

  it('shows in the calendar the waves that left, beside what starts that day, and says when it is cut', async () => {
    await people(4);
    const running = await send({ name: 'Waves', plan: { steps: [{ people: 1 }, { people: 1 }, { rest: true }], release: 'by_hand' } }, 4);
    for (const wave of [1, 2]) await release(running, 1, wave);
    // It began, and its first wave left, two days ago; the second today.
    await h.ctx.db.execute(sql`update email_sendings set started_at = started_at - interval '2 days' where id = ${running}`);
    await h.ctx.db.execute(sql`update email_waves set created_at = created_at - interval '2 days' where number = 1 and sending_id = ${running}`);
    const today = await send({ name: 'Today' }, 4);
    const { timezone } = await c.ok('GET', '');
    const day = (at: number) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(at);
    const now = day(Date.now());
    const read = await c.ok('GET', `/calendar?from=${now}&to=${now}`);
    expect(read.truncated).toBe(false);
    expect(read.entries.map(({ id, what, recipients, sameList }: Json) => [id, what, recipients, sameList]).toSorted()).toEqual([[running, 'wave', 1, [today]], [today, 'starts', 4, [running]]].toSorted());
    // The first wave is not told beside the start of the same day.
    const before = day(Date.now() - 2 * 86_400_000);
    expect((await c.ok('GET', `/calendar?from=${before}&to=${before}`)).entries.map(({ what }: Json) => what)).toEqual(['starts']);

    await h.ctx.db.execute(sql`insert into email_sendings (id, email_database_id, kind, name, state, draft, stream, list_id, started_at, finished_at) select 'cmp_many' || n, email_database_id, kind, name, 'sent', draft, stream, list_id, '2080-01-01'::timestamptz + n * interval '4 hours', now() from email_sendings, generate_series(1, 2001) n where id = ${today}`);
    const cut = await c.ok('GET', '/calendar?from=2080-01-01&to=2080-12-31');
    expect([cut.truncated, cut.entries.length]).toEqual([true, 2_000]);
  });

  it('with ClickHouse stopped every report works', async () => {
    await people(4);
    const id = await send({ goal: PAID, plan: { steps: [{ people: 2 }, { rest: true }], release: 'by_itself' } }, 4);
    await c.leave();
    await c.heard(id, { bounced: 1 });
    const { id: later } = await c.write({ name: 'Later' });
    await c.ok('PUT', `/sendings/${later}/schedule`, { local: '2090-01-01T09:00', confirmRecipientCount: 3 });
    expect((await report(id)).figures).toMatchObject({ recipients: 4, accepted: 2, delivered: 1, bouncedHard: 1 });
    expect((await c.ok('GET', '/overview')).sendings).toMatchObject({ inProgress: [{ id, state: 'sending', audience: 4, accepted: 2 }], scheduled: [{ id: later, state: 'scheduled' }], last: [] });
    for (const path of ['/reports/campaign', '/reports/issue', '/deliverability', '/calendar?from=2089-12-31&to=2090-01-01', `/export/report?kind=campaign&sending=${id}`, `/export/people?sending=${id}`, `/export/messages?sending=${id}`, `/campaigns/${id}`, '/campaigns']) expect([path, (await c.ask('GET', path)).statusCode]).toEqual([path, 200]);
    // What needs it says so, for an issue and a campaign too.
    for (const path of [`/reports/campaign/${id}/hours`, `/reports/issue/${id}/time-to-click`, '/history/sendings?kind=campaign']) expect([path, (await c.ask('GET', path)).statusCode]).toEqual([path, 409]);
    expect((await sendingRow(h.ctx, id)).state).toBe('sending');
    expect(await h.ctx.db.$count(emailSendings, eq(emailSendings.emailDatabaseId, c.id))).toBe(2);
  });
});
