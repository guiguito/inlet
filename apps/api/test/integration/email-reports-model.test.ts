import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailContacts, emailMessages } from '../../src/db/schema.js';
import { chooseTracking } from '../../src/services/email/consent.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { moveCounters } from '../../src/services/email/counters.js';
import { EventStoreCopy } from '../../src/services/email/event-store.js';
import { flushTracking } from '../../src/services/email/tracking.js';
import { asAdmin, createProject } from '../setup/api.js';
import { ADMIN_EMAIL, ADMIN_PASSWORD, TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, installFakeProvider, type FakeEvent, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { fakeEvents } from '../setup/mail-events.js';
import { connectFake, databaseRow, deliver, marketingVersion, messagesOf, stageBulk } from '../setup/mail.js';
import { linkOf, press } from '../setup/public.js';

/**
 * Random histories, and every figure of them read twice: once as Inlet answers it, and once from the rows, in SQL and in a few lines that
 * share nothing with the counters (EM-100 to EM-105, EM-143, EM-202, EM-270, EM-271, B.1). Weeks around a clock change, in zones with half
 * hours, that the email database leaves for another on the way. The news come late, twice and in any order, or say nothing until a
 * delivery settles it; people unsubscribe and take it back, withdraw their agreement, and are deleted.
 *
 * `INLET_MODEL_SEQUENCES=100 INLET_MODEL_SEED=7` plays more, or others. A failure names its seed.
 */
const SEQUENCES = Number(process.env.INLET_MODEL_SEQUENCES ?? 4);
const SEED = Number(process.env.INLET_MODEL_SEED ?? 1);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const ZONES = ['Europe/Paris', 'America/New_York', 'America/St_Johns', 'Asia/Kathmandu', 'Australia/Lord_Howe', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'UTC'];
const STARTS = ['2026-03-24T09:00:00Z', '2026-10-20T09:00:00Z', '2026-06-01T09:00:00Z'];
const BROWSER = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0' };
const TEXT = { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } };

const randomOf = (seed: number) => {
  let a = seed * 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

/** One thing that happened, on the day it did, with everything a report tells apart. */
type Fact = { figure: string; day: string; n: number; sending: string; kind: string; stream: string; language: string; domain: string | null; sender: string | null; labels: string[]; link: string | null; test: boolean; message: string | null };
type Wide = Record<string, any>;

describe('every figure, against the rows', () => {
  let h: Harness;
  let fake: FakeProvider;
  let id: string;
  let connectionId: string;
  let senderId: string;
  const { event, happens } = fakeEvents(() => h, () => connectionId);

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_PUBLIC_URL: 'https://inlet.example.com' });
    h.ctx.now = () => Date.now();
  });
  afterAll(async () => {
    vi.useRealTimers();
    await h.close();
  });

  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const ok = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<any> => {
    const answer = await call(method, path, body);
    if (answer.statusCode >= 300) throw new Error(`${method} ${path}: ${answer.statusCode} ${answer.body}`);
    return answer.headers['content-type']?.includes('json') ? answer.json() : answer.body;
  };
  const at = async (moment: number) => {
    vi.useFakeTimers({ toFake: ['Date'], now: moment });
    h.cookie = await signIn(h.app, ADMIN_EMAIL, ADMIN_PASSWORD);
  };

  /** What the rows say. `zones`: when each timezone began, as the test chose them. */
  async function factsOf(zones: readonly { since: number; zone: string }[], contact?: string): Promise<Fact[]> {
    const day = (column: string) => sql`(${sql.raw(column)} at time zone (select z.zone from jsonb_to_recordset(${JSON.stringify(zones.map(({ since, zone }) => ({ since: new Date(since).toISOString(), zone })))}::jsonb) z (since timestamptz, zone text) where z.since <= ${sql.raw(column)} or z.since = ${new Date(zones[0]!.since).toISOString()}::timestamptz order by z.since desc limit 1))::date::text`;
    const { rows } = await h.ctx.db.execute<Fact>(sql`
      select v.figure, ${day('v.at')} as day, 1 as n, coalesce(m.sending_id, '') as sending, m.sending_kind::text as kind, m.stream::text as stream, coalesce(m.language, '') as language, m.recipient_domain as domain, m.sender_domain as sender,
        to_jsonb(m.labels) as labels, null as link, m.on_test_connection as test, m.id as message
      from email_messages m cross join lateral (values
        ('recipients', m.created_at), ('accepted', m.accepted_at), ('delivered', m.delivered_at), ('complained', m.complained_at), ('unsubscribed', m.unsubscribed_at),
        ('attempted', case when m.accepted_at is not null then m.accepted_at when m.state in ('failed', 'unknown') then m.state_at end),
        ('bouncedHard', case when m.bounce_class = 'hard' and m.state_reason is distinct from 'provider_list' then m.bounced_at end), ('bouncedSoft', case when m.bounce_class <> 'hard' then m.bounced_at end),
        ('bouncedSuppressed', case when m.state_reason = 'provider_list' then m.bounced_at end),
        ('failed', case when m.state = 'failed' then m.state_at end), ('unknown', case when m.state = 'unknown' then m.state_at end), ('canceled', case when m.state = 'canceled' then m.state_at end),
        ('skipped', case when m.state = 'skipped' then m.state_at end), ('skippedSuppressed', case when m.state = 'skipped' and m.state_reason = 'suppressed' then m.state_at end),
        ('skippedContactDeleted', case when m.state = 'skipped' and m.state_reason = 'contact_deleted' then m.state_at end), ('skippedNotSubscribed', case when m.state = 'skipped' and m.state_reason = 'not_subscribed' then m.state_at end),
        ('trackedDelivered', case when m.tracked_individually then m.delivered_at end), ('trackedClicked', case when m.tracked_individually then m.first_clicked_at end), ('trackedOpened', case when m.tracked_individually then m.first_opened_at end)
      ) v (figure, at)
      where v.at is not null and m.sending_kind not in ('test', 'diagnostic') ${contact ? sql`and m.contact_id = ${contact} and v.figure like 'tracked%'` : sql``}
      union all
      select case when e.machine then 'machine' || case e.type when 'clicked' then 'Clicks' else 'Opens' end else case e.type when 'clicked' then 'clicks' else 'opens' end end, ${day('e.occurred_at')}, e.count, coalesce(c.sending_id, ''), c.sending_kind::text,
        coalesce(m.stream::text, case jsonb_path_query_first(c.compiled, '$.*.*.kind') #>> '{}' when 'marketing' then 'marketing' when 'service' then 'service' else 'transactional' end), coalesce(e.language, ''), null, null, '[]', e.link_id, coalesce(m.on_test_connection, e.on_test_connection), e.message_id
      from email_message_events e join email_content_versions c on c.id = e.content_version_id left join email_messages m on m.id = e.message_id
      where e.type in ('clicked', 'opened') ${contact ? sql`and m.contact_id = ${contact}` : sql``}`);
    return rows;
  }

  const FIGURES = ['recipients', 'attempted', 'accepted', 'delivered', 'bouncedHard', 'bouncedSoft', 'bouncedSuppressed', 'complained', 'unsubscribed', 'failed', 'unknown', 'canceled', 'skipped', 'skippedSuppressed', 'skippedContactDeleted', 'skippedNotSubscribed', 'clicks', 'machineClicks', 'opens', 'machineOpens', 'trackedDelivered', 'trackedClicked', 'trackedOpened'];
  const APART = ['clicks', 'machineClicks', 'opens', 'machineOpens', 'trackedClicked', 'trackedOpened'];
  const sum = (facts: readonly Fact[], figure: string) => facts.reduce((all, one) => all + (one.figure === figure ? one.n : 0), 0);
  const figuresOf = (facts: readonly Fact[]): Wide => Object.fromEntries(FIGURES.map((figure) => [figure, sum(facts, figure)]));
  /** The same names and no others; null where Inlet says that nobody counted, which the rows then agree with. */
  const same = (told: Wide, facts: readonly Fact[], about: string, apart = false) => {
    const truth = figuresOf(facts);
    for (const figure of FIGURES) {
      if (told[figure] === null) expect(apart || truth[figure] === 0, `${about}: ${figure} is null`).toBe(true);
      else expect(told[figure], `${about}: ${figure}`).toBe(truth[figure]);
    }
  };
  /** EM-101, written again. */
  const RATES: Record<string, [string[], string]> = {
    delivery: [['delivered'], 'accepted'], bounce: [['bouncedHard', 'bouncedSoft'], 'accepted'], hardBounce: [['bouncedHard'], 'accepted'], complaint: [['complained'], 'delivered'], unsubscribe: [['unsubscribed'], 'delivered'],
    failed: [['failed'], 'attempted'], unknown: [['unknown'], 'attempted'], clicksPerDelivered: [['clicks'], 'delivered'], opensPerDelivered: [['opens'], 'delivered'], click: [['trackedClicked'], 'trackedDelivered'], open: [['trackedOpened'], 'trackedDelivered'],
  };
  const sameRates = (rates: Wide, facts: readonly Fact[], about: string) => {
    for (const [name, [counted, basis]] of Object.entries(RATES)) {
      const [count, of] = [counted.reduce((all, figure) => all + sum(facts, figure), 0), sum(facts, basis)];
      if (rates[name] === null) expect(count, `${about}: ${name} is null`).toBe(0);
      else {
        expect([rates[name].count, rates[name].of], `${about}: ${name}`).toEqual([count, of]);
        // More than were delivered in the range is of messages before it, and no share of these.
        const share = !name.endsWith('PerDelivered');
        expect(rates[name].value, `${about}: ${name}`).toBe(of === 0 || (share && count > of) ? null : count / of);
        expect(rates[name].says, about).not.toMatch(/NaN|Infinity|undefined/);
      }
    }
  };
  const dayOf = (moment: number, zone: string) => new Date(moment).toLocaleDateString('sv-SE', { timeZone: zone });
  const plus = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);

  /** Appendix B.1 as its table has it. */
  const scoreOf = (one: { accepted: number; delivered: number; hard: number; complained: number; undelivered: number; marketingDelivered: number; marketingUnsubscribed: number }): number | null => {
    if (one.accepted < 200) return null;
    const step = (count: number, of: number, steps: [number, number, 'or more' | 'above'][]) => (of === 0 ? 0 : (steps.find(([limit, , how]) => (how === 'above' ? (count * 10_000) / of > limit * 100 : (count * 10_000) / of >= limit * 100))?.[1] ?? 0));
    let left = 100;
    if (one.complained >= 3) left -= step(one.complained, one.delivered, [[0.3, 45, 'or more'], [0.1, 22, 'or more'], [0.05, 6, 'above']]);
    if (one.hard >= 5) left -= step(one.hard, one.accepted, [[5, 35, 'or more'], [2, 16, 'or more'], [1, 5, 'or more']]);
    left -= step(one.undelivered, one.accepted, [[6, 20, 'above'], [3, 8, 'above']]);
    left -= step(one.marketingUnsubscribed, one.marketingDelivered, [[1.5, 15, 'or more'], [0.5, 6, 'or more']]);
    return Math.max(0, left);
  };

  it.each(Array.from({ length: SEQUENCES }, (_, k) => SEED + k))('history %i', { timeout: 120_000 }, async (seed) => {
    const random = randomOf(seed);
    const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
    const chance = (share: number) => random() < share;
    vi.useRealTimers();
    await h.reset();
    fake = installFakeProvider().use(BATCHES_WITH_KEYS);
    let now = Date.parse(pick(STARTS));
    await at(now);
    const project = await createProject(h, 'Shop');
    const first = pick(ZONES);
    id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour', timezone: first })).json().id;
    const zones = [{ since: 0, zone: first }];
    ({ connectionId, senderId } = await connectFake(h.ctx, id));
    await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify(fake.capabilities)}::jsonb where id = ${connectionId}`);
    await h.ctx.db.execute(sql`update email_databases set track_clicks = 'individual', track_opens = 'individual' where id = ${id}`);
    const test = (await h.ctx.db.execute<{ connection: string; sender: string }>(sql`select (select id from email_connections where provider = 'test') as connection, (select id from email_senders where sample) as sender`)).rows[0]!;
    const templates: string[] = [];
    for (const [key, tracking] of [['receipt', { clicks: true, opens: true }], ['notice', {}]] as const) {
      const content = Object.fromEntries(['en', 'fr'].map((language) => [language, { format: 'blocks', subject: 'Order', preheader: '', markdown: 'It left. [Follow it](https://shop.example/track) or [ask us](https://shop.example/help).' }]));
      const made = await ok('POST', '/templates', { key, name: key, purpose: 'transactional', content, tracking });
      await ok('POST', `/templates/${made.id}/publish`, { revision: made.revision });
      templates.push(made.id);
    }
    const list = (await ok('GET', '/lists')).lists[0].id;
    /** What a withdrawal took from the rows, and not from the counters, since they name nobody (EM-251). */
    const kept: Fact[] = [];
    const past: FakeEvent[] = [];
    let campaigns = 0;

    const send = async () => {
      const to = `p${1 + Math.floor(random() * 30)}@${pick(['gmail.com', 'example.com', 'example.org', 'mail.example.net'])}`;
      const answer = await call('POST', '/messages', { to, ...(chance(0.7) ? { template: pick(['receipt', 'notice']) } : { content: TEXT }), ...(chance(0.4) ? { language: 'fr' } : {}), ...(chance(0.5) ? { labels: [...new Set([pick(['order', 'vip', 'late']), pick(['order', 'vip', 'late'])])] } : {}) });
      expect([202, 409], answer.body).toContain(answer.statusCode);
    };
    const campaign = async (n: number) => {
      campaigns += 1;
      const sending = `cmp_${campaigns}`;
      const stream = chance(0.3) ? 'service' : 'marketing';
      const version = await marketingVersion(h.ctx, id, senderId, stream, `Campaign ${campaigns}: [one](https://shop.example/one) and [two](https://shop.example/two)`);
      // Under the kind that has reports until Release 11 brings those of campaigns.
      await h.ctx.db.execute(sql`update email_content_versions set sending_id = ${sending}, sending_kind = 'transactional' where id = ${version}`);
      await stageBulk(h.ctx, id, 'mail.example.com', version, n, { stream, sendingId: sending, prefix: `c${campaigns}x` });
      await h.ctx.db.execute(sql`delete from email_counters where sending_id = ${sending}`);
      await h.ctx.db.execute(sql`update email_messages set created_at = ${new Date().toISOString()}::timestamptz, sending_kind = 'transactional', recipient_domain = case when place % 3 = 0 then 'gmail.com' else 'example.org' end where sending_id = ${sending}`);
      const staged = await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.sendingId, sending));
      await h.ctx.db.transaction((tx) => moveCounters(tx, staged.map((after) => ({ before: null, after }))));
      await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted' where address like ${`c${campaigns}x%`} and right(split_part(address, '@', 1), 1) in ('1', '2', '3', '4', '5')`);
    };
    const news = async (most: number) => {
      const left = (await messagesOf(h.ctx, id)).filter((one) => one.attempts > 0 && !one.onTestConnection);
      const some: FakeEvent[] = [];
      for (let k = 0; k < most && left.length > 0; k += 1) {
        const { id: reference, acceptedAt } = pick(left);
        const occurredAt = new Date(chance(0.3) ? now - random() * 3 * DAY : Math.max(acceptedAt?.getTime() ?? 0, now - random() * 6 * HOUR)).toISOString();
        const type = random();
        some.push(
          type < 0.55 ? event('delivered', reference, { occurredAt }) : type < 0.62 ? event('bounced', reference, { occurredAt }) : type < 0.69 ? event('bounced', reference, { occurredAt, bounceClass: 'soft' }) : type < 0.76 ? event('bounced', reference, { occurredAt, bounceClass: 'hard' })
            : type < 0.82 ? event('complained', reference, { occurredAt }) : type < 0.86 ? event('suppressed', reference, { occurredAt, countsAsBounce: chance(0.5) }) : type < 0.9 ? event('failed', reference, { occurredAt }) : type < 0.95 ? event('accepted', reference, { occurredAt }) : event('delayed', reference, { occurredAt }),
        );
      }
      past.push(...some);
      const again = past.length > 0 && chance(0.5) ? [pick(past), pick(past)] : [];
      const all = [...some, ...again].sort(() => random() - 0.5);
      await happens(...all.filter((one, k) => all.findIndex((other) => other.id === one.id) === k));
    };
    const read = async () => {
      const seen = fake.accepted.filter(({ html, text }) => /\/e\/l\//.test(html ?? text ?? ''));
      for (let k = 0; k < 6 && seen.length > 0; k += 1) {
        const { html, text } = pick(seen);
        const links = [...(html ?? text)!.matchAll(/https:\/\/inlet\.example\.com(\/e\/[lo]\/[\w.-]+)/g)].map(([, link]) => link!);
        await h.app.inject({ url: pick(links), headers: chance(0.8) ? BROWSER : { 'user-agent': 'curl/8' } });
      }
      await flushTracking(h.ctx);
    };
    const leave = async () => {
      const marketing = (await messagesOf(h.ctx, id)).filter((one) => one.stream === 'marketing' && one.acceptedAt !== null && one.addressNormalized !== null);
      for (let k = 0; k < 4 && marketing.length > 0; k += 1) {
        const { addressNormalized, listId, sendingId, id: messageId } = pick(marketing);
        const link = await linkOf(h.ctx, await databaseRow(h.ctx, id), 'unsubscribe', addressNormalized!, { listId, sendingId, messageId });
        await press(h.app, link, { 'List-Unsubscribe': 'One-Click' });
        if (chance(0.4)) await press(h.app, link, { act: 'reason', reason: pick(['too_many', 'other']) });
        if (chance(0.4)) await press(h.app, link, { act: 'undo' });
      }
    };
    const withdraw = async () => {
      const [contact] = await h.ctx.db.select().from(emailContacts).where(sql`${emailContacts.trackingChoice} = 'granted'`).orderBy(sql`md5(id || ${String(random())})`).limit(1);
      if (!contact) return;
      kept.push(...(await factsOf(zones, contact.id)));
      await contactTransaction(h.ctx, async (tx) => {
        const [held] = await tx.select().from(emailContacts).where(eq(emailContacts.id, contact.id)).for('update');
        await chooseTracking(tx, held!, 'refused', { source: 'public_page', actor: { userId: null, credentialId: null } });
      });
    };
    const forget = async () => {
      const [contact] = await h.ctx.db.select().from(emailContacts).orderBy(sql`md5(id || ${String(random())})`).limit(1);
      if (contact) await ok('DELETE', `/contacts/${contact.id}`);
    };
    const move = async () => {
      const zone = pick(ZONES);
      await ok('PATCH', '', { timezone: zone });
      // The days are the new zone's from a second later, once whoever counted meanwhile is done.
      now += 1_000;
      if (zone !== zones.at(-1)!.zone) zones.push({ since: now, zone });
      await at(now);
    };
    const simulated = async () => {
      const streams = (connection: string, sender: string) => h.ctx.db.execute(sql`update email_stream_assignments set connection_id = ${connection}, default_sender_id = ${sender} where email_database_id = ${id} and stream = 'transactional'`);
      await streams(test.connection, test.sender);
      for (const to of ['delivered', 'bounced', 'complained', 'soft']) await call('POST', '/messages', { to: `${to}@test.inlet`, content: TEXT, labels: ['order'] });
      await deliver(h.ctx);
      await happens();
      await streams(connectionId, senderId);
    };
    const confirm = async () => void (await call('POST', '/contacts', { address: `n${Math.floor(random() * 1e6)}@example.org`, subscriptions: [{ list }] }));

    const big = 5 + Math.floor(random() * 10);
    for (let step = 0; step < 24; step += 1) {
      now += Math.ceil(random() * (chance(0.4) ? 30 * HOUR : 90 * MINUTE)) + 1;
      await at(now);
      if (step === big) await campaign(210);
      const act = random();
      if (act < 0.35) for (let k = 0; k < 5; k += 1) await send();
      else if (act < 0.5) await campaign(8);
      else if (act < 0.6) await leave();
      else if (act < 0.68) await withdraw();
      else if (act < 0.74) await forget();
      else if (act < 0.84) await move();
      else if (act < 0.9) await simulated();
      else await confirm();
      if (chance(0.8)) await deliver(h.ctx);
      if (chance(0.7)) await news(step === big + 1 ? 180 : 14);
      if (chance(0.5)) await read();
      if (chance(0.3)) await leave();
    }
    now += 2 * HOUR;
    await at(now);
    await deliver(h.ctx);
    await news(60);

    // --- What Inlet answers, against the rows ---
    const about = `seed ${seed}, ${zones.map(({ zone }) => zone).join(' then ')}`;
    const zone = zones.at(-1)!.zone;
    const today = dayOf(now, zone);
    const facts = [...(await factsOf(zones)), ...kept];
    expect(facts.length, about).toBeGreaterThan(100);
    const real = facts.filter(({ test: simulatedOne }) => !simulatedOne);
    const during = (all: readonly Fact[], from: string, to: string) => all.filter(({ day }) => day >= from && day <= to);
    const ranges = [['?preset=last30Days', plus(today, -29), today], ['?preset=yesterday', plus(today, -1), plus(today, -1)], ['?preset=last7Days', plus(today, -6), today]];
    for (let k = 0; k < 3; k += 1) {
      const from = plus(today, -Math.floor(random() * 15));
      const to = plus(from, Math.floor(random() * 6));
      ranges.push([`?from=${from}&to=${to}`, from, to]);
    }
    const sendings = [...new Set(facts.filter(({ kind }) => kind === 'transactional').map(({ sending }) => sending))];
    for (const [query, from, to] of ranges as [string, string, string][]) {
      for (const [kind, ids] of [['transactional', sendings], ['confirmation', facts.some((one) => one.kind === 'confirmation') ? [list] : []], ['label', [...new Set(facts.flatMap(({ labels }) => labels))]]] as const) {
        for (const one of ids) {
          for (const side of [false, true]) {
            const mine = facts.filter((fact) => fact.test === side && (kind === 'label' ? fact.labels.includes(one) : fact.kind === kind && fact.sending === one));
            const report = await ok('GET', `/reports/${kind}/${one || 'inline'}${query}&test=${side}`);
            const where = `${about}, ${kind} ${one} ${query} test ${side}`;
            const seen = during(mine, from, to);
            same(report.figures, seen, where, kind === 'label');
            sameRates(report.rates, seen, where);
            for (const row of report.days) same(row.figures, seen.filter(({ day }) => day === row.day), `${where} ${row.day}`, kind === 'label');
            const days = [...new Set(seen.map(({ day }) => day))].sort();
            expect(report.days.map(({ day }: Wide) => day).filter((day: string) => days.includes(day)), where).toEqual(days.filter((day) => report.days.some((row: Wide) => row.day === day)));
            expect(report.days.reduce((all: number, row: Wide) => all + row.figures.accepted, 0), where).toBe(report.figures.accepted);
            for (const row of report.recipientDomains ?? []) same(row.figures, seen.filter(({ domain }) => domain === row.value), `${where} ${row.value}`, true);
            for (const row of report.languages ?? []) same(row.figures, seen.filter(({ language }) => language === row.value), `${where} ${row.value}`);
            for (const row of report.labels ?? []) same(row.figures, seen.filter(({ labels }) => labels.includes(row.value)), `${where} ${row.value}`, true);
            if (kind !== 'label' && report.links) expect(report.links.reduce((all: number, link: Wide) => all + (link.clicks ?? 0), 0), where).toBe(sum(seen, 'clicks'));
            if (kind === 'label') expect(report.templates.map((row: Wide) => [row.value, row.figures.accepted]).sort(), where).toEqual([...new Set(seen.map(({ sending }) => sending))].map((sending) => [sending || 'inline', sum(seen.filter((fact) => fact.sending === sending), 'accepted')]).sort());
            // EM-143: the file holds the same.
            const { report: lines } = await ok('GET', `/export/report${query}&kind=${kind}&sending=${encodeURIComponent(one || 'inline')}&format=json&test=${side}`);
            expect(lines[0], where).toMatchObject({ by: 'total', ...report.figures });
            expect(lines.filter(({ by }: Wide) => by === 'day').map(({ value, accepted }: Wide) => [value, accepted]), where).toEqual(report.days.map(({ day, figures }: Wide) => [day, figures.accepted]));
          }
        }
      }
      // The Overview, with the range before.
      const overview = await ok('GET', `/overview${query}`);
      const length = Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;
      const before = during(real, plus(from, -length), plus(from, -1));
      const seen = during(real, from, to);
      expect([overview.range.from, overview.range.to, overview.rangeBefore], about).toEqual([from, to, { from: plus(from, -length), to: plus(from, -1) }]);
      expect([overview.messages.accepted, overview.messages.acceptedBefore], `${about} ${query}`).toEqual([sum(seen, 'accepted'), sum(before, 'accepted')]);
      sameRates(overview.rates, seen, `${about} overview ${query}`);
      sameRates(overview.ratesBefore, before, `${about} overview before ${query}`);
      for (const row of overview.messages.days) {
        for (const stream of ['transactional', 'service', 'marketing']) {
          const of = seen.filter((fact) => fact.day === row.day && fact.stream === stream);
          expect(row[stream], `${about} ${row.day} ${stream}`).toEqual({ accepted: sum(of, 'accepted'), delivered: sum(of, 'delivered') });
        }
      }
      expect(overview.messages.days.reduce((all: number, row: Wide) => all + row.transactional.accepted + row.service.accepted + row.marketing.accepted, 0)).toBe(sum(seen, 'accepted'));
    }

    // The score and the ledger, over thirty days (B.1). All of it is older than an hour for PostgreSQL's clock.
    const month = during(real, plus(today, -29), today);
    const rows = await messagesOf(h.ctx, id);
    const silent = new Set(rows.filter((one) => !one.onTestConnection && one.acceptedAt && !one.deliveredAt && !one.bouncedAt && ['accepted', 'failed'].includes(one.state)).map((one) => one.id));
    const judged = (of: readonly Fact[]) => {
      const marketing = of.filter(({ stream }) => stream === 'marketing');
      return { accepted: sum(of, 'accepted'), delivered: sum(of, 'delivered'), hard: sum(of, 'bouncedHard'), complained: sum(of, 'complained'), undelivered: of.filter(({ figure, message }) => figure === 'accepted' && silent.has(message!)).length, marketingDelivered: sum(marketing, 'delivered'), marketingUnsubscribed: sum(marketing, 'unsubscribed') };
    };
    const read30 = await ok('GET', '/deliverability');
    expect([read30.overall.messages, read30.overall.score], about).toEqual([sum(month, 'accepted'), scoreOf(judged(month))]);
    const mine = read30.domains.find(({ domain }: Wide) => domain === 'mail.example.com');
    expect([mine.messages, mine.score], about).toEqual([sum(month, 'accepted'), scoreOf(judged(month))]);
    const lineOf = ({ stream, sending }: Fact) => (stream === 'transactional' ? null : sending);
    const lines = [...new Set(month.filter(({ figure }) => figure === 'accepted').map(lineOf))];
    expect(read30.ledger.map(({ sendingId }: Wide) => sendingId).sort(), about).toEqual([...lines].sort());
    for (const line of read30.ledger) {
      const of = month.filter((fact) => lineOf(fact) === line.sendingId);
      const last = of.filter(({ figure }) => figure === 'accepted').map(({ day }) => day).sort().at(-1);
      expect([line.accepted, line.lastDay], `${about} ${line.sendingId}`).toEqual([sum(of, 'accepted'), last]);
      const delivered = sum(of, 'delivered');
      const expected = delivered === 0 || sum(of, 'complained') > delivered ? null : sum(of, 'complained') / delivered;
      expect(line.rates.complaint, `${about} ${line.sendingId}`).toBe(expected);
    }
    expect(read30.ledger.map(({ lastDay }: Wide) => lastDay), about).toEqual(read30.ledger.map(({ lastDay }: Wide) => lastDay).sort().reverse());

    // The event store tells the same events, by hour, by day and by recipient domain (EM-105).
    await new EventStoreCopy(h.ctx).tick();
    const events = (await h.ctx.db.execute<{ type: string; hard: boolean; at: string; sending: string; domain: string | null; test: boolean }>(sql`
      select e.type::text as type, e.bounce_class = 'hard' as hard, e.occurred_at::text as at, coalesce(m.sending_id, '') as sending, m.recipient_domain as domain, m.on_test_connection as test
      from email_message_events e join email_messages m on m.id = e.message_id`)).rows.filter((one) => !one.test).map((one) => ({ ...one, day: dayOf(Date.parse(one.at), zone) }));
    const [from, to] = [plus(today, -29), today];
    const inside = events.filter(({ day }) => day >= from && day <= to);
    const NAMED: [string, (one: (typeof events)[number]) => boolean][] = [['accepted', ({ type }) => type === 'accepted'], ['delivered', ({ type }) => type === 'delivered'], ['bouncedHard', ({ type, hard }) => type === 'bounced' && hard], ['complained', ({ type }) => type === 'complained']];
    for (const sending of sendings) {
      const { hours } = await ok('GET', `/reports/transactional/${sending || 'inline'}/hours?preset=last30Days`);
      for (const [name, is] of NAMED) {
        const theirs: Record<string, number> = {};
        for (const row of hours) if (row[name] > 0) theirs[dayOf(Date.parse(row.hour), zone)] = (theirs[dayOf(Date.parse(row.hour), zone)] ?? 0) + row[name];
        const ours: Record<string, number> = {};
        for (const one of inside) if (one.sending === sending && is(one)) ours[one.day] = (ours[one.day] ?? 0) + 1;
        expect(theirs, `${about}, hours of ${sending} ${name}`).toEqual(ours);
      }
    }
    const { domains } = await ok('GET', '/history/recipient-domains?preset=last30Days');
    for (const { domain, points } of domains) {
      for (const [name, is] of NAMED) {
        const theirs = Object.fromEntries(points.filter((point: Wide) => point[name] > 0).map((point: Wide) => [point.day, point[name]]));
        const ours: Record<string, number> = {};
        for (const one of inside) if (one.domain === domain && is(one)) ours[one.day] = (ours[one.day] ?? 0) + 1;
        expect(theirs, `${about}, ${domain} ${name}`).toEqual(ours);
      }
    }

    // EM-103: the messages and their events go, and every figure stays.
    const one = await ok('GET', `/reports/transactional/${sendings[0] || 'inline'}?preset=all`);
    await h.ctx.db.execute(sql`delete from email_message_events`);
    await h.ctx.db.execute(sql`delete from email_messages`);
    expect((await ok('GET', `/reports/transactional/${sendings[0] || 'inline'}?preset=all`)).figures).toEqual(one.figures);
  });
});
