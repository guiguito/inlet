import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailConnections, emailContacts, emailDomains, emailIncidents, emailMessageEvents, emailMessages, emailOptOuts, emailProviderEvents, emailSuppressions } from '../../src/db/schema.js';
import { forgetOldEvents, forgetRefusals } from '../../src/services/email/provider-events.js';
import { EventPulls } from '../../src/services/email/provider-pulls.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, signFakeEvent, type FakeEvent, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, countersAndTruth, deliver, FAKE_SECRET, marketingVersion, messagesOf, settleEvents, stageBulk } from '../setup/mail.js';

/** What providers report (EM-230 to EM-235, EM-052; Email Delivery section 6), through the real route. */

describe('provider events', () => {
  let h: Harness;
  let id: string;
  let fake: FakeProvider;
  let connectionId: string;
  let senderId: string;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    forgetRefusals();
    fake = installFakeProvider();
    const project = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
    ({ connectionId, senderId } = await connectFake(h.ctx, id));
  });

  const call = (method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const content = { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } };
  const send = async (to: string, more: object = {}): Promise<string> => {
    const answer = await call('POST', '/messages', { to, content, ...more });
    expect(answer.statusCode, answer.body).toBe(202);
    return answer.json().id;
  };
  const sent = async (to: string, more: object = {}): Promise<string> => {
    const message = await send(to, more);
    await deliver(h.ctx);
    return message;
  };
  const post = (events: FakeEvent | FakeEvent[], options: { secret?: string; at?: number; to?: string; headers?: Record<string, string> } = {}) => {
    const payload = JSON.stringify(events);
    return h.app.inject({ method: 'POST', url: `/v1/email-provider-events/${options.to ?? connectionId}`, headers: { 'content-type': 'application/json', ...(options.headers ?? signFakeEvent(options.secret ?? FAKE_SECRET, payload, options.at)) }, payload });
  };
  let n = 0;
  const event = (type: string, reference: string, more: FakeEvent = {}): FakeEvent => ({ id: `evt-${(n += 1)}`, type: type as never, reference, ...more });
  const happens = async (...events: FakeEvent[]) => {
    const answer = await post(events);
    expect(answer.statusCode, answer.body).toBe(200);
    await settleEvents(h.ctx);
    return answer.json().received as number;
  };
  const read = async (messageId: string) => (await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.id, messageId)))[0]!;
  const history = async (messageId: string) => (await h.ctx.db.select().from(emailMessageEvents).where(eq(emailMessageEvents.messageId, messageId)).orderBy(emailMessageEvents.recordedAt)).map(({ type }) => type);
  const suppressed = async () => (await h.ctx.db.select().from(emailSuppressions)).map(({ address, reason, source }) => `${address} ${reason} ${source}`);
  const consistent = async () => {
    const { counted, truth } = await countersAndTruth(h.ctx, id);
    expect(counted).toEqual(truth);
  };

  describe('proof (EM-231, EM-208)', () => {
    it('refuses a forged event, one of another secret, one six minutes old, and any without a secret configured; none is stored', async () => {
      const message = await sent('ada@example.com');
      const bounce = event('bounced', message, { bounceClass: 'hard' });
      const refusals = [
        await post(bounce, { headers: {} }), await post(bounce, { headers: { 'x-fake-time': String(Date.now()), 'x-fake-signature': 'ab' } }), await post(bounce, { secret: 'another secret' }), await post(bounce, { at: Date.now() - 6 * 60_000 }),
      ];
      expect(refusals.map(({ statusCode }) => statusCode)).toEqual([401, 401, 401, 401]);
      const { connectionId: bare } = await connectFake(h.ctx, id, { streams: [], signingSecret: null, domain: 'other.example' });
      expect((await post(bounce, { to: bare })).statusCode).toBe(401);
      await settleEvents(h.ctx);
      expect((await read(message)).state).toBe('accepted');
      expect(await suppressed()).toEqual([]);
      expect(await h.ctx.db.$count(emailProviderEvents)).toBe(0);
      const rows = await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.provider, 'fake'));
      expect(Object.fromEntries(rows.map((row) => [row.id, row.eventsRefused]))).toEqual({ [connectionId]: 4, [bare]: 1 });
      expect((await post(bounce, { to: 'ecn_nobody' })).statusCode).toBe(404);
      const test = (await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.provider, 'test')))[0]!;
      expect((await post(bounce, { to: test.id })).statusCode).toBe(404);
    });

    it('takes a refusal and a bounce whose words are cut through a character of two halves', async () => {
      const words = `${'x'.repeat(1_999)}\u{1F600} and more`;
      const bounced = await sent('ada@example.com');
      await happens(event('bounced', bounced, { bounceClass: 'hard', diagnostic: words }));
      expect(await read(bounced)).toMatchObject({ state: 'bounced', diagnostic: `${'x'.repeat(1_999)}\uFFFD` });
      expect(await suppressed()).toEqual([expect.stringContaining('ada@example.com hard_bounce')]);
      fake.answer = ({ messages }) => ({ outcomes: messages.map(() => ({ outcome: 'rejected', diagnostic: words })) });
      expect(await read(await sent('eve@example.com'))).toMatchObject({ state: 'failed', diagnostic: `${'x'.repeat(1_999)}\uFFFD` });
      await consistent();
    });

    it('does nothing to a message of another database, whose reference the event names', async () => {
      const message = await sent('ada@example.com');
      const project = await createProject(h, 'Other');
      const other = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Other' })).json().id;
      const { connectionId: theirs } = await connectFake(h.ctx, other);
      expect((await post(event('bounced', message, { bounceClass: 'hard', providerMessageId: (await read(message)).providerMessageId }), { to: theirs })).statusCode).toBe(200);
      await settleEvents(h.ctx);
      expect((await read(message)).state).toBe('accepted');
    });

    it('limits what has no proof, for this connection alone, and never what has one', async () => {
      const limited = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_DISABLE_RATE_LIMITS: 'false' });
      try {
        const project = await createProject(limited, 'Shop');
        const database = (await asAdmin(limited, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
        const [one, two] = [await connectFake(limited.ctx, database), await connectFake(limited.ctx, database, { streams: [], domain: 'two.example' })];
        const at = (connection: string, headers: Record<string, string>, payload: string) => limited.app.inject({ method: 'POST', url: `/v1/email-provider-events/${connection}`, headers: { 'content-type': 'application/json', ...headers }, payload });
        const answers = [];
        for (let k = 0; k < 70; k += 1) answers.push(await at(one.connectionId, {}, '{}'));
        expect(answers.filter(({ statusCode }) => statusCode === 401)).toHaveLength(60);
        expect(answers.at(-1)!.statusCode).toBe(429);
        expect(Number(answers.at(-1)!.headers['retry-after'])).toBeGreaterThan(0);
        expect((await at(two.connectionId, {}, '{}')).statusCode).toBe(401);
        // More than a thousand a minute, the platform's ceiling for one address.
        const proven = await Promise.all(Array.from({ length: 1_100 }, (_, k) => { const payload = JSON.stringify({ id: `p-${k}`, type: 'informational' }); return at(one.connectionId, signFakeEvent(FAKE_SECRET, payload), payload); }));
        expect(new Set(proven.map(({ statusCode }) => statusCode))).toEqual(new Set([200]));
      } finally {
        await limited.close();
        h.cookie = '';
      }
    });

    it('bounds the body and takes any content type', async () => {
      expect((await post({ id: 'big', diagnostic: 'x'.repeat(1_100_000) })).statusCode).toBe(413);
      const payload = JSON.stringify({ id: 'plain', type: 'informational' });
      expect((await h.app.inject({ method: 'POST', url: `/v1/email-provider-events/${connectionId}`, headers: { 'content-type': 'text/plain', ...signFakeEvent(FAKE_SECRET, payload) }, payload })).statusCode).toBe(200);
    });
  });

  it('tells an acceptance before the delivery that came while its answer was being written', async () => {
    const message = await sent('ada@example.com');
    const { acceptedAt } = await read(message);
    await happens(event('delivered', message, { occurredAt: new Date(acceptedAt!.getTime() - 40).toISOString() }));
    const { events, ...shown } = (await call('GET', `/messages/${message}`)).json() as { events: { type: string; occurredAt: string }[]; acceptedAt: string; deliveredAt: string };
    expect(events.map(({ type }) => type)).toEqual(['accepted', 'delivered']);
    expect([shown.acceptedAt < shown.deliveredAt, events[1]!.occurredAt]).toEqual([true, shown.deliveredAt]);
  });

  it('counts an event delivered five times once (EM-232, section 6)', async () => {
    const message = await sent('ada@example.com');
    const delivered = event('delivered', message);
    const received = [];
    for (let k = 0; k < 5; k += 1) received.push(await happens(delivered));
    expect(received).toEqual([1, 0, 0, 0, 0]);
    expect(await history(message)).toEqual(['accepted', 'delivered']);
    // Another event ID that says the same adds nothing either.
    await happens(event('delivered', message));
    expect(await history(message)).toEqual(['accepted', 'delivered']);
    await consistent();
  });

  it('delivered after bounced, a bounce after a delivery, and an event before its send was recorded end in the right state (section 6)', async () => {
    const [a, b] = [await sent('a@example.com'), await sent('b@example.com')];
    await happens(event('bounced', a, { bounceClass: 'hard' }));
    await happens(event('delivered', a));
    await happens(event('delivered', b));
    await happens(event('bounced', b, { bounceClass: 'soft' }));
    expect([await read(a), await read(b)]).toEqual([expect.objectContaining({ state: 'bounced', bounceClass: 'hard', deliveredAt: expect.any(Date) }), expect.objectContaining({ state: 'bounced', bounceClass: 'soft', deliveredAt: expect.any(Date) })]);
    // The provider reports before its answer is written.
    fake.answer = async ({ messages }) => {
      await happens(event('delivered', messages[0]!.reference));
      expect((await read(messages[0]!.reference)).state).toBe('delivered');
      return undefined;
    };
    const early = await sent('c@example.com');
    expect(await read(early)).toMatchObject({ state: 'delivered', providerMessageId: expect.stringMatching(/^fake-/), acceptedAt: expect.any(Date) });
    expect((await history(early)).filter((type) => type === 'delivered')).toHaveLength(1);
    await consistent();
  });

  it('finds a message by the provider’s ID, waits for one that is not there yet, and drops and counts it after a week (EM-233)', async () => {
    await happens({ id: 'early', type: 'delivered', reference: null, providerMessageId: 'their-id-1' }, { id: 'stranger', type: 'delivered', reference: null, providerMessageId: 'of-another-application' });
    const waiting = await h.ctx.db.select().from(emailProviderEvents);
    expect(waiting.map(({ processedAt, attempts }) => [processedAt, attempts])).toEqual([[null, 1], [null, 1]]);
    fake.answer = ({ messages }) => ({ outcomes: messages.map(() => ({ outcome: 'accepted', providerMessageId: 'their-id-1' })) });
    const message = await sent('ada@example.com');
    await h.ctx.db.execute(sql`update email_provider_events set next_attempt_at = now()`);
    await settleEvents(h.ctx);
    expect((await read(message)).state).toBe('delivered');
    await h.ctx.db.execute(sql`update email_provider_events set received_at = now() - interval '7 days 1 minute'`);
    expect(await forgetOldEvents(h.ctx)).toBe(2);
    expect((await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId)))[0]!.eventsUnmatched).toBe(1);
  });

  it('settles a message in doubt, whichever way (EM-224)', async () => {
    fake.answer = ({ messages }) => ({ outcomes: messages.map(() => ({ outcome: 'unknown', diagnostic: 'socket hang up' })) });
    const [delivered, bounced] = [await send('a@example.com'), await send('b@example.com')];
    await deliver(h.ctx);
    expect((await read(delivered)).state).toBe('unknown');
    await happens(event('delivered', delivered), event('bounced', bounced, { bounceClass: 'hard' }));
    expect([(await read(delivered)).state, (await read(bounced)).state]).toEqual(['delivered', 'bounced']);
    await consistent();
  });

  describe('what it means for a person (EM-052)', () => {
    it('a soft bounce, an out-of-office reply and a not-spam report suppress nobody; a hard bounce and a complaint do, whatever the message (section 6)', async () => {
      const messages = await Promise.all(['soft', 'reply', 'notspam', 'hard', 'spam', 'unsure'].map((name) => sent(`${name}@example.com`)));
      await happens(event('bounced', messages[0]!, { bounceClass: 'soft' }), event('informational', messages[1]!, { diagnostic: 'Out of office' }), event('informational', messages[2]!, { diagnostic: 'not-spam' }), event('bounced', messages[3]!, { bounceClass: 'hard', diagnostic: '550 5.1.1' }), event('complained', messages[4]!), event('bounced', messages[5]!, { bounceClass: 'undetermined' }));
      expect((await suppressed()).sort()).toEqual(['hard@example.com hard_bounce bounce', 'spam@example.com complaint complaint']);
      expect(await history(messages[1]!)).toEqual(['accepted', 'informational']);
      // A hard bounce on a transactional message stops the next one, and a newsletter. A complaint lets a critical one pass.
      const refused = await call('POST', '/messages', { to: 'HARD@example.com', content, critical: true });
      expect([refused.statusCode, refused.json().error.code, refused.json().error.details[0].code]).toEqual([409, 'recipient_suppressed', 'hard_bounce']);
      expect((await call('POST', '/messages', { to: 'spam@example.com', content })).statusCode).toBe(409);
      expect((await call('POST', '/messages', { to: 'spam@example.com', content, critical: true })).statusCode).toBe(202);
      await consistent();
    });

    it('a complaint on a message of a list ends that subscription, with its proof (EM-031)', async () => {
      const { listId } = await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, senderId), 1);
      await deliver(h.ctx);
      const [message] = await messagesOf(h.ctx, id);
      await happens(event('complained', message!.id));
      const contact = (await call('GET', `/contacts/${message!.contactId}`)).json();
      expect(contact.subscriptions).toMatchObject([{ listId, state: 'unsubscribed', source: 'complaint' }]);
      expect(contact.consent[0]).toMatchObject({ state: 'unsubscribed', source: 'complaint', messageId: message!.id });
      expect(contact.suppressions.map(({ reason }: { reason: string }) => reason)).toEqual(['complaint']);
    });

    it('a refusal by the provider’s own list is a bounce apart, and suppresses for its reason', async () => {
      const [a, b] = [await sent('a@example.com'), await sent('b@example.com')];
      await happens(event('suppressed', a, { suppressedFor: 'complaint' }), event('suppressed', b, { countsAsBounce: true }));
      expect((await suppressed()).sort()).toEqual(['a@example.com complaint provider', 'b@example.com hard_bounce provider']);
      const counters = await h.ctx.db.execute(sql`select sum(bounced_suppressed)::int as apart, sum(bounced_hard)::int as hard from email_counters where dimension = 'total'`);
      expect(counters.rows).toEqual([{ apart: 1, hard: 1 }]);
      await consistent();
    });

    it('five soft bounces in a row over seven days suppress, and a delivery between them starts again', async () => {
      const bounceAt = async (address: string, days: number[], deliveredAt?: number) => {
        for (const day of days) {
          const message = await sent(address);
          await happens(event('bounced', message, { bounceClass: 'soft' }));
          await h.ctx.db.execute(sql`update email_messages set bounced_at = now() - make_interval(days => ${day}), created_at = now() - make_interval(days => ${day}) where id = ${message}`);
          if (day === deliveredAt) {
            const good = await sent(address);
            await happens(event('delivered', good));
            await h.ctx.db.execute(sql`update email_messages set delivered_at = now() - make_interval(days => ${day}) + interval '1 hour' where id = ${good}`);
          }
        }
      };
      await bounceAt('often@example.com', [8, 6, 4, 2, 0]);
      await bounceAt('quick@example.com', [6, 5, 4, 2, 0]);
      await bounceAt('few@example.com', [9, 5, 2, 0]);
      await bounceAt('back@example.com', [8, 6, 4, 2, 0], 4);
      expect(await suppressed()).toEqual(['often@example.com hard_bounce bounce']);
      expect((await h.ctx.db.select().from(emailSuppressions))[0]!.note).toMatch(/5 soft bounces in a row/);
    });

    it('a bounce that says nothing counts for nothing once the message was delivered, in both orders', async () => {
      const unsure = (reference: string, diagnostic: string | null = 'Undetermined Undetermined') => event('bounced', reference, { bounceClass: 'undetermined', diagnostic });
      const [after, before, alone, refused] = [await sent('after@example.com'), await sent('before@example.com'), await sent('alone@example.com'), await sent('refused@example.com')];
      await happens(event('delivered', after));
      await happens(unsure(after));
      await happens(unsure(before));
      expect(await read(before)).toMatchObject({ state: 'bounced', bounceClass: 'undetermined' });
      await happens(event('delivered', before));
      await happens(unsure(alone));
      // It names a status: a refusal that came later.
      await happens(event('delivered', refused));
      await happens(unsure(refused, 'smtp; 550 5.0.0 refused'));
      for (const message of [after, before]) {
        expect(await read(message)).toMatchObject({ state: 'delivered', bounceClass: null, bouncedAt: null, diagnostic: null });
        expect((await history(message)).sort()).toEqual(['accepted', 'delivered', 'informational']);
      }
      expect([await read(alone), await read(refused)]).toEqual([expect.objectContaining({ state: 'bounced', bounceClass: 'undetermined' }), expect.objectContaining({ state: 'bounced', bounceClass: 'soft', deliveredAt: expect.any(Date) })]);
      const counters = await h.ctx.db.execute(sql`select sum(bounced_soft)::int as soft, sum(delivered)::int as delivered from email_counters where dimension = 'total'`);
      expect(counters.rows).toEqual([{ soft: 2, delivered: 3 }]);
      await consistent();
    });

    it('nor toward the five soft bounces that suppress, even when its delivery is heard of afterwards', async () => {
      const unsure = async (address: string, day: number) => {
        const message = await sent(address);
        await happens(event('bounced', message, { bounceClass: 'undetermined' }));
        await h.ctx.db.execute(sql`update email_messages set bounced_at = now() - make_interval(days => ${day}), created_at = now() - make_interval(days => ${day}) where id = ${message}`);
        return message;
      };
      for (const day of [8, 6, 4, 2]) await unsure('away@example.com', day);
      // The fifth came before the news of its delivery.
      const fifth = await unsure('away@example.com', 0);
      expect(await suppressed()).toEqual([]);
      await happens(event('delivered', fifth));
      await unsure('away@example.com', 0);
      expect(await suppressed()).toEqual([]);
      // One of which no delivery was ever heard counts as soft, from the next one on (EM-230).
      for (const day of [9, 8, 6, 4, 2, 0]) await unsure('gone@example.com', day);
      expect(await suppressed()).toEqual(['gone@example.com hard_bounce bounce']);
    });

    it('an event about a deleted contact keeps the hash of its address and never the address (EM-057)', async () => {
      await call('POST', '/contacts', { address: 'gone@example.com' });
      const message = await sent('gone@example.com');
      const [contact] = await h.ctx.db.select().from(emailContacts);
      expect((await call('DELETE', `/contacts/${contact!.id}`)).statusCode).toBe(200);
      await happens(event('bounced', message, { bounceClass: 'hard', recipient: 'Gone@example.com', diagnostic: '550 5.1.1 <gone@example.com> user unknown' }));
      expect(await read(message)).toMatchObject({ state: 'bounced', address: null, diagnostic: null });
      // Nor in the words of the receiver, nor in what the provider posted.
      const tables = await h.ctx.db.execute<{ name: string }>(sql`select relname as name from pg_class where relkind in ('r', 'p') and not relispartition and relnamespace = 'public'::regnamespace`);
      for (const { name } of tables.rows) expect((await h.ctx.db.execute(sql`select 1 from ${sql.identifier(name)} t where t::text ~* 'gone@example' limit 1`)).rows, name).toEqual([]);
      expect(await suppressed()).toEqual([]);
      expect((await h.ctx.db.select().from(emailOptOuts)).map(({ subject }) => subject)).toEqual(['hard_bounce']);
      expect((await call('POST', '/messages', { to: 'gone@example.com', content })).statusCode).toBe(409);
    });

    it('a suppression an Admin lifted is not put back by the same news repeated', async () => {
      const message = await sent('ada@example.com');
      await happens(event('bounced', message, { bounceClass: 'hard' }));
      expect((await call('POST', '/suppressions/remove', { address: 'ada@example.com', reason: 'hard_bounce', confirm: 'ada@example.com' })).statusCode).toBe(200);
      await happens(event('bounced', message, { bounceClass: 'hard' }));
      expect((await call('POST', '/messages', { to: 'ada@example.com', content })).statusCode).toBe(202);
    });

    it('a refusal that names authentication suppresses nobody, and stops only marketing and service from the domain (EM-264)', async () => {
      const message = await sent('ada@outlook.com');
      await happens(event('bounced', message, { bounceClass: 'hard', diagnostic: '550 5.7.515 Access denied, sending domain mail.example.com does not meet the required authentication level' }));
      expect(await read(message)).toMatchObject({ state: 'failed', stateReason: 'authentication' });
      expect(await suppressed()).toEqual([]);
      expect((await h.ctx.db.select().from(emailDomains))[0]).toMatchObject({ name: 'mail.example.com', pausedAt: null, bulkPausedAt: expect.any(Date), state: 'verified' });
      expect((await h.ctx.db.select().from(emailIncidents)).map(({ kind }) => kind)).toEqual(['domain']);
      await consistent();
    });
  });

  it('counters equal the messages for events that come late, twice and out of order (hub section 12)', async () => {
    await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, senderId), 60);
    await deliver(h.ctx);
    const messages = await messagesOf(h.ctx, id);
    const events = messages.flatMap(({ id: reference }, k) => [
      event('accepted', reference), ...(k % 2 ? [event('delivered', reference)] : []), ...(k % 5 === 0 ? [event('bounced', reference, { bounceClass: k % 10 ? 'soft' : 'hard' })] : []), ...(k % 7 === 0 ? [event('complained', reference)] : []), ...(k % 11 === 0 ? [event('failed', reference)] : []),
    ]);
    const mixed = [...events, ...events].map((one) => ({ one, at: Math.sin(events.indexOf(one) * 12.9898 + (Math.random() > 0.5 ? 1 : 0)) })).sort((a, b) => a.at - b.at).map(({ one }) => one);
    const posts: FakeEvent[][] = [];
    for (let at = 0; at < mixed.length; at += 25) posts.push(mixed.slice(at, at + 25));
    await Promise.all(posts.map((one) => post(one.filter((x, k) => one.findIndex((y) => y.id === x.id) === k))));
    // Two workers at once.
    await Promise.all([settleEvents(h.ctx), settleEvents(h.ctx)]);
    await settleEvents(h.ctx);
    expect(await h.ctx.db.$count(emailProviderEvents, sql`processed_at is null`)).toBe(0);
    await consistent();
    const recorded = await h.ctx.db.execute<{ type: string; n: number }>(sql`select type, count(*)::int as n from email_message_events group by 1 order by 1`);
    const counters = await h.ctx.db.execute<Record<string, number>>(sql`select sum(accepted)::int as accepted, sum(delivered)::int as delivered, sum(bounced_hard + bounced_soft)::int as bounced, sum(complained)::int as complained from email_counters where dimension = 'total'`);
    expect(counters.rows[0]).toMatchObject({ accepted: 60, bounced: recorded.rows.find(({ type }) => type === 'bounced')!.n, complained: recorded.rows.find(({ type }) => type === 'complained')!.n });
  });

  it('keeps nothing of a message that asked not to be kept in the events either (EM-078)', async () => {
    const message = await sent('ada@example.com', { storeContent: false });
    await happens({ ...event('delivered', message), diagnostic: null, subject: 'Your code is 123456' } as never);
    expect((await h.ctx.db.select().from(emailProviderEvents))[0]).toMatchObject({ payload: null, messageId: message, processedAt: expect.any(Date) });
  });

  it('shows the words of a receiver without the links they quote (EM-092)', async () => {
    await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, senderId), 2);
    fake.answer = ({ messages }) => (messages[0]!.to.address === 'p1@example.com' ? { outcomes: [{ outcome: 'rejected', diagnostic: `Blocked address ${messages[0]!.headers[0]!.value}` }] } : undefined);
    await deliver(h.ctx);
    const [left] = fake.accepted;
    await happens(event('bounced', left!.reference, { bounceClass: 'soft', diagnostic: `550 5.7.1 blocked, it contains ${left!.headers[0]!.value}` }));
    const answers = [(await call('POST', '/messages/search', {})).body];
    for (const { id: message } of await messagesOf(h.ctx, id)) answers.push((await call('GET', `/messages/${message}`)).body);
    for (const answer of answers) {
      expect(answer).toContain('/e/u/…');
      expect(answer).not.toMatch(/\/e\/[upc]\/[\w-]/);
    }
  });

  it('pulls the events of the test connection, and shows each simulated outcome in the log (EM-202)', async () => {
    await h.ctx.db.execute(sql`update email_stream_assignments a set connection_id = c.id, default_sender_id = s.id from email_connections c, email_senders s where c.provider = 'test' and s.sample`);
    const names = ['delivered', 'bounced', 'soft', 'complained', 'delayed', 'failed', 'unknown'];
    const messages: Record<string, string> = {};
    for (const name of names) messages[name] = await send(`${name}@test.inlet`);
    await deliver(h.ctx);
    await new EventPulls(h.ctx).drain();
    await settleEvents(h.ctx);
    const states = Object.fromEntries(await Promise.all(names.map(async (name) => [name, (await read(messages[name]!)).state])));
    expect(states).toEqual({ delivered: 'delivered', bounced: 'bounced', soft: 'bounced', complained: 'delivered', delayed: 'delivered', failed: 'failed', unknown: 'unknown' });
    expect(await history(messages.delayed!)).toEqual(['accepted', 'delayed', 'delivered']);
    expect((await call('GET', `/messages/${messages.complained}`)).json()).toMatchObject({ test: true, complainedAt: expect.any(String) });
    // Apart from what was really sent.
    const real = await h.ctx.db.execute(sql`select count(*)::int as n from email_counters where not on_test_connection`);
    expect(real.rows).toEqual([{ n: 0 }]);
    await consistent();
  });

  it('keeps the events of the test connection that were not read yet when the server stops (EM-202)', async () => {
    await h.ctx.db.execute(sql`update email_stream_assignments a set connection_id = c.id, default_sender_id = s.id from email_connections c, email_senders s where c.provider = 'test' and s.sample`);
    const message = await send('delivered@test.inlet');
    await deliver(h.ctx);
    await new EventPulls(h.ctx).stop();
    // The next process has the database, and nothing else of this one.
    await settleEvents(h.ctx);
    expect((await read(message)).state).toBe('delivered');
  });

  it('reads again what a webhook could not bring while Inlet was down (EM-235)', async () => {
    const message = await sent('ada@example.com');
    fake.missed = [{ eventId: 'missed-1', payload: { id: 'missed-1', type: 'delivered', reference: message } }];
    // Up to date: nothing to read again.
    await h.ctx.db.update(emailConnections).set({ lastEventAt: new Date() });
    await new EventPulls(h.ctx).drain();
    expect(await h.ctx.db.$count(emailProviderEvents)).toBe(0);
    await h.ctx.db.update(emailConnections).set({ lastEventAt: new Date(Date.now() - 10 * 60_000) });
    const pulls = new EventPulls(h.ctx);
    await pulls.drain();
    await pulls.drain();
    await settleEvents(h.ctx);
    expect((await read(message)).state).toBe('delivered');
  });
});
