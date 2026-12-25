import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { EMAIL_NOTIFICATION_KINDS } from '@inlet/shared';
import { emailConnections, emailIncidents, emailWebhookEndpoints, notificationDeliveries } from '../../src/db/schema.js';
import { connectionWorks, pauseByProvider, pauseDomain, resumeDomain } from '../../src/services/email/connection-state.js';
import { checkDueConnections } from '../../src/services/email/connections.js';
import { closeKeyCeilings, connectionRecovered, eventsBack, eventsMissing, forgetIncidents, guardBack, guardCrossed, keyNearCeiling, domainProblem, domainRecovered } from '../../src/services/email/notices.js';
import { WebhookSender } from '../../src/services/email/webhook-sender.js';
import { runNotificationBatch } from '../../src/services/notifications.js';
import { asAdmin, createCredential, createDatabase, createProject, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { every, installFakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, deliver } from '../setup/mail.js';
import { beginHold } from '../../src/services/email/hold.js';
import { addPeople, edition } from '../setup/sendings.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';

/** What an email database announces in Slack (Email EM-121 to EM-123, section 8.2), from what causes it to the channel. */
describe('email Slack notifications', () => {
  let h: Harness;
  let id: string;
  let projectId: string;
  let connection: { id: string; emailDatabaseId: string; name: string };
  let received: { text: string; blocks: { text: { text: string } }[] }[] = [];
  let server: http.Server;
  let origin: string;

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        response.end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    h = await createHarness({ INLET_SLACK_WEBHOOK_ORIGINS: origin, INLET_WEBHOOK_ORIGINS: 'http://127.0.0.1:9', INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(async () => {
    await h.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(async () => {
    await h.reset();
    received = [];
    installFakeProvider();
    projectId = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour <!channel> & Co' })).json().id;
    const { connectionId } = await connectFake(h.ctx, id);
    connection = { id: connectionId, emailDatabaseId: id, name: 'Fake account' };
    expect((await settings({ webhookUrl: `${origin}/services/T0/B0/x`, enabled: true })).statusCode).toBe(200);
  });

  const settings = (patch: Record<string, unknown>) => asAdmin(h, 'PATCH', `/v1/email-databases/${id}/slack-notifications`, patch);
  /** The messages that reach the channel now. */
  const announced = async () => {
    received = [];
    await runNotificationBatch(h.ctx, { paceMs: 0 });
    return received.map(({ blocks }) => blocks[0]!.text.text);
  };
  const tx = <T>(work: Parameters<typeof h.ctx.db.transaction<T>>[0]) => h.ctx.db.transaction(work);
  const reason = (message: string) => ({ code: 'refused', message });

  it('announces a condition once when it begins and once when it ends, with what explains it and a link', async () => {
    for (let n = 0; n < 3; n += 1) await tx((t) => pauseByProvider(t, connection, reason('Sending is paused for review of ada@example.com <https://evil.test|here>'), null));
    const [opening, ...more] = await announced();
    expect(more).toEqual([]);
    expect(opening).toBe(`*Mail connection*\nHarbour &lt;!channel&gt; &amp; Co: the connection Fake account does not send. Sending is paused for review of an address &lt;https://evil.test|here&gt;. Messages wait.\n<https://inlet.example.com/email-databases/${id}?tab=delivery&panel=connections|Open in Inlet>`);
    const { userId } = (await h.ctx.db.execute<{ userId: string }>(sql`select id as "userId" from users`)).rows[0]!;
    await h.ctx.db.execute(sql`update email_incidents set opened_at = now() - interval '3 hours'`);
    for (let n = 0; n < 2; n += 1) await tx((t) => connectionRecovered(t, connection, userId));
    expect(await announced()).toEqual([expect.stringContaining('the connection Fake account sends again.\nIt lasted 3 hours. Resumed by Test Admin.')]);
    // And again, for the next time.
    await tx((t) => pauseByProvider(t, connection, reason('Slow down'), new Date('2027-01-02T03:04:05Z')));
    expect(await announced()).toEqual([expect.stringContaining('Slow down. Messages wait until 2027-01-02 03:04 UTC.')]);
  });

  it('announces a refusal that lasts once, though the account looks well at every check, and its end once (EM-123)', async () => {
    const fake = installFakeProvider();
    fake.answer = ({ messages }) => ({ outcomes: messages.map(() => ({ outcome: 'pause', scope: 'connection', code: 'account_refused', diagnostic: 'This account may not send.', until: null })) });
    const content = { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } };
    expect((await asAdmin(h, 'POST', `/v1/email-databases/${id}/messages`, { to: 'ada@example.com', content })).statusCode).toBe(202);
    /** A quarter of an hour: the queue, then the check of the clock. */
    const quarter = async () => {
      await h.ctx.db.execute(sql`update email_messages set not_before = now() where state = 'queued'`);
      await deliver(h.ctx);
      await h.ctx.db.update(emailConnections).set({ nextCheckAt: new Date(0) }).where(eq(emailConnections.id, connection.id));
      await checkDueConnections(h.ctx);
    };
    for (let n = 0; n < 4; n += 1) await quarter();
    expect(fake.calls).toHaveLength(4);
    expect(await announced()).toEqual([expect.stringContaining('does not send. This account may not send.')]);

    fake.answer = () => undefined;
    for (let n = 0; n < 2; n += 1) await quarter();
    expect(await announced()).toEqual([expect.stringContaining('the connection Fake account sends again.')]);
    expect(await h.ctx.db.$count(emailIncidents)).toBe(1);

    // What a check finds wrong by itself, it also ends, without a message.
    await h.ctx.db.execute(sql`update email_incidents set opened_at = opened_at - interval '1 day', closed_at = closed_at - interval '1 day'`);
    for (const check of [{ state: 'paused' as const, reasons: [reason('Under review.')], until: null }, { state: 'ready' as const, reasons: [], capabilities: fake.capabilities }]) {
      fake.check = () => check;
      await quarter();
    }
    expect(await announced()).toEqual([expect.stringContaining('Under review.'), expect.stringContaining('sends again.')]);
  });

  it('tells of what comes and goes all day as one thing, whose end is told once it holds (EM-123)', async () => {
    const quota = (until: string) => tx((t) => pauseByProvider(t, connection, { code: 'quota_used', message: 'The quota is used up.' }, new Date(until)));
    const told: string[] = [];
    // A quota of any 24 hours that frees a little every quarter of an hour.
    for (let n = 0; n < 20; n += 1) {
      await quota('2027-01-02T03:04:05Z');
      told.push(...(await announced()));
      await tx((t) => connectionWorks(t, connection));
      told.push(...(await announced()));
    }
    // The first time as anything else; the second begins, and its end waits.
    expect(told.map((text) => text.includes('sends again'))).toEqual([false, true, false]);
    expect(await h.ctx.db.$count(emailIncidents)).toBe(2);
    await h.ctx.db.execute(sql`update notification_deliveries set next_attempt_at = now() where status = 'pending'`);
    expect(await announced()).toEqual([expect.stringContaining('sends again.')]);
    expect(await announced()).toEqual([]);

    // Another cause is news at once, and an end that waited is not told after it, nor once the connection is gone.
    await quota('2027-01-02T03:04:05Z');
    await tx((t) => connectionWorks(t, connection));
    received = [];
    expect(await announced()).toHaveLength(1);
    await tx((t) => pauseByProvider(t, connection, { code: 'account_suspended', message: 'Under review.' }, null));
    expect(await announced()).toEqual([expect.stringContaining('Under review.')]);
    await tx((t) => connectionWorks(t, connection));
    await tx((t) => forgetIncidents(t, id, connection.id));
    expect(await h.ctx.db.$count(notificationDeliveries, eq(notificationDeliveries.status, 'pending'))).toBe(0);

    // Once its end was told, or when a person ended it, the next is news.
    await quota('2027-01-02T03:04:05Z');
    expect(await announced()).toHaveLength(1);
    const { userId } = (await h.ctx.db.execute<{ userId: string }>(sql`select id as "userId" from users`)).rows[0]!;
    await tx((t) => connectionRecovered(t, connection, userId));
    expect(await announced()).toEqual([expect.stringContaining('Resumed by Test Admin.')]);
    await quota('2027-01-02T03:04:05Z');
    expect(await announced()).toHaveLength(1);
  });

  describe('issues and campaigns (EM-121 to EM-123, section 8.2)', () => {
    let c: Campaigns;
    const lines = async () => (await announced()).map((text) => text.split('\n').slice(1));
    /** A campaign whose first half leaves at once, and the rest four hours later. */
    const sent = async (people: number, name = 'Offline <mode> & more') => {
      await addPeople(h.ctx, c.id, people, { lists: [c.listId] });
      const { id: campaign } = await c.write({ name, plan: { steps: [{ percent: 50 }, { rest: true }], release: 'by_itself' } });
      await c.ok('POST', `/sendings/${campaign}/send`, { confirmRecipientCount: people });
      return campaign;
    };
    beforeEach(async () => {
      c = await campaigns(h);
      id = c.id;
      await settings({ webhookUrl: `${origin}/services/T0/B0/x`, enabled: true });
    });

    it('a pause is told once, with its figures and no address', async () => {
      const campaign = await sent(120);
      await drainSendings(h.ctx);
      await deliver(h.ctx);
      await c.heard(campaign, { bounced: 12, most: 60 });
      // Two workers see it at the same moment.
      await Promise.all([drainSendings(h.ctx), drainSendings(h.ctx)]);
      await c.leave();
      expect((await c.read(campaign)).state).toBe('paused');
      const told = await lines();
      expect(told).toEqual([[
        'Harbour: the campaign Offline &lt;mode&gt; &amp; more is paused. 20.0% of messages hard bounced, above the 2% limit. 60 of 120 were sent.',
        `<https://inlet.example.com/email-databases/${id}?tab=messages&panel=campaigns&open=${campaign}|Open in Inlet>`,
      ]]);
      expect(JSON.stringify(received)).not.toMatch(/@|\bp\d+\b|Ada/);
      expect((await c.ok('GET', '/overview')).attention).toContainEqual(expect.objectContaining({ about: 'sending', subjectId: campaign, name: 'Offline <mode> & more' }));

      await c.ok('POST', `/sendings/${campaign}/resume`, {});
      expect((await lines())[0]).toEqual(['Harbour: the campaign Offline &lt;mode&gt; &amp; more goes on.', expect.stringMatching(/^It lasted .+ Resumed by Test Admin\.$/), expect.any(String)]);
      expect(await h.ctx.db.$count(emailIncidents, sql`closed_at is null`)).toBe(0);
      // It ends, and that is told once.
      await c.ok('POST', `/sendings/${campaign}/release`, { percent: 100, wave: 2, confirmRecipientCount: 60 });
      await drainSendings(h.ctx);
      await deliver(h.ctx);
      await Promise.all([drainSendings(h.ctx), drainSendings(h.ctx)]);
      expect(await lines()).toEqual([[expect.stringContaining('the campaign Offline &lt;mode&gt; &amp; more was sent to 120 people. 40.0% delivered so far.'), expect.any(String)]]);
      await c.leave();
      expect(await lines()).toEqual([]);
    });

    it('each pause of the guard is told, however soon after the last', async () => {
      await c.ok('PATCH', '', { keySending: true });
      const campaign = await sent(400);
      await drainSendings(h.ctx);
      await deliver(h.ctx);
      for (let n = 0; n < 3; n += 1) {
        await h.ctx.db.execute(sql`update email_sendings set guard_since = null where id = ${campaign}`);
        await c.heard(campaign, { bounced: 12, most: 12 });
        await drainSendings(h.ctx);
        expect((await lines()).map(([text]) => text)).toEqual([expect.stringContaining('is paused.')]);
        expect((await c.byKey('POST', `/sendings/${campaign}/resume`, {})).statusCode).toBe(200);
        expect((await lines()).map(([text]) => text)).toEqual([expect.stringContaining('goes on.')]);
      }
    });

    it('a hold says what it waits for, and is told again for another reason only', async () => {
      await addPeople(h.ctx, c.id, 3, { lists: [c.listId] });
      const { id: campaign } = await c.write({ name: 'Spring' });
      await c.ok('PUT', `/sendings/${campaign}/schedule`, { local: '2090-01-01T09:00', confirmRecipientCount: 3 });
      await addPeople(h.ctx, c.id, 20, { prefix: 'more', lists: [c.listId] });
      await h.ctx.db.execute(sql`update email_sendings set scheduled_at = date_trunc('second', now()) - interval '1 minute'`);
      await Promise.all([drainSendings(h.ctx), drainSendings(h.ctx)]);
      expect(await lines()).toEqual([['Harbour: the campaign Spring is held. 23 people would receive it now, and 3 were confirmed. Confirm the new number, or change it.', expect.any(String)]]);
      expect((await c.ok('GET', '/overview')).attention).toContainEqual(expect.objectContaining({ about: 'sending', subjectId: campaign, message: expect.stringContaining('23 people would receive it now') }));
      await c.ok('POST', `/sendings/${campaign}/confirm`, { confirmRecipientCount: 23 });
      expect((await lines())[0]![0]).toBe('Harbour: the campaign Spring goes on.');

      // A person puts its next wave on hold, then takes it back whole: the end of what is stopped is no news.
      const { id: other } = await c.write({ name: 'Summer', plan: { steps: [{ people: 5 }, { rest: true }], release: 'by_hand' } });
      await c.ok('POST', `/sendings/${other}/send`, { confirmRecipientCount: 23 });
      await drainSendings(h.ctx);
      await c.ok('POST', `/sendings/${other}/hold`);
      expect((await lines()).map(([text]) => text)).toContain('Harbour: the campaign Summer is held by Test Admin. Its next wave waits until somebody releases it.');
      await c.ok('POST', `/sendings/${other}/stop`);
      expect((await lines()).filter(([text]) => text!.includes('Summer'))).toEqual([]);
      expect(await h.ctx.db.$count(emailIncidents, sql`closed_at is null and subject = ${other}`)).toBe(0);
    });

    it('a hold for the same reason is not told again when its version changes, and one by a restore is told instead of it', async () => {
      await addPeople(h.ctx, c.id, 3, { lists: [c.listId] });
      const { id: campaign } = await c.write({ name: 'Spring' });
      await c.ok('PUT', `/sendings/${campaign}/schedule`, { local: '2090-01-01T09:00', confirmRecipientCount: 3 });
      await addPeople(h.ctx, c.id, 20, { prefix: 'more', lists: [c.listId] });
      await h.ctx.db.execute(sql`update email_sendings set scheduled_at = date_trunc('second', now()) - interval '1 minute'`);
      await drainSendings(h.ctx);
      expect(await lines()).toHaveLength(1);
      await c.ok('POST', `/sendings/${campaign}/update-scheduled`, { confirmRecipientCount: 23 });
      expect(await lines()).toEqual([]);
      await beginHold({ ...h.ctx, env: { ...h.ctx.env, INLET_EMAIL_HOLD: '2026-12-25' } });
      expect((await lines()).map(([text]) => text)).toEqual(['Harbour: the campaign Spring is held. Its email database was restored from a backup, and it may have left since. Say whether it had.']);
      expect((await h.ctx.db.select().from(emailIncidents)).filter(({ closedAt }) => closedAt === null)).toMatchObject([{ kind: 'sending_held', figures: { code: 'restored_from_backup' } }]);
    });

    it('turning key sending off tells of each campaign that a key had started, with who did it', async () => {
      await c.ok('PATCH', '', { keySending: true });
      await addPeople(h.ctx, c.id, 4, { lists: [c.listId] });
      const { id: campaign } = await c.write({ name: 'Spring', plan: { steps: [{ percent: 50 }, { rest: true }], release: 'by_hand' } });
      expect((await c.byKey('POST', `/sendings/${campaign}/send`, { confirmRecipientCount: 4 })).statusCode).toBe(200);
      await drainSendings(h.ctx);
      await c.ok('PATCH', '', { keySending: false });
      expect((await lines()).map(([text]) => text)).toEqual(['Harbour: the campaign Spring is held by Test Admin. An API key had started it, and key sending was turned off. It waits until somebody confirms it.']);
    });

    it('a pause by the guard takes the place of a hold of the next wave, and complaints are told as such', async () => {
      const campaign = await sent(120, 'Spring');
      await drainSendings(h.ctx);
      await deliver(h.ctx);
      await c.ok('POST', `/sendings/${campaign}/hold`);
      expect(await lines()).toHaveLength(1);
      await c.heard(campaign, { complained: 6 });
      await drainSendings(h.ctx);
      expect((await lines()).map(([text]) => text)).toEqual(['Harbour: the campaign Spring is paused. 10.0% of messages were reported as spam, above the 0.1% limit. 60 of 120 were sent.']);
      expect((await h.ctx.db.select().from(emailIncidents)).filter(({ closedAt }) => closedAt === null).map(({ kind }) => kind)).toEqual(['sending_paused']);
    });

    it('an issue is told as one, and its link leads to the newsletters', async () => {
      const { id: newsletterId, listId } = await c.ok('POST', '/newsletters', { name: 'Harbour Notes', senderId: c.senderId });
      await addPeople(h.ctx, c.id, 4, { lists: [listId] });
      const { id: issue } = await c.ok('POST', `/newsletters/${newsletterId}/issues`, { name: 'Tides', content: { en: edition('Tides', 'Hello') }, plan: { steps: [{ percent: 50 }, { rest: true }], release: 'by_hand' } });
      await c.ok('POST', `/sendings/${issue}/send`, { confirmRecipientCount: 4 });
      await drainSendings(h.ctx);
      await c.ok('POST', `/sendings/${issue}/hold`);
      const link = `<https://inlet.example.com/email-databases/${id}?tab=messages&panel=newsletters&open=${issue}|Open in Inlet>`;
      expect(await lines()).toEqual([['Harbour: the issue Tides is held by Test Admin. Its next wave waits until somebody releases it.', link]]);
      for (const wave of [1, 2]) await c.ok('POST', `/sendings/${issue}/release`, { people: 2, wave, confirmRecipientCount: 2 });
      await c.leave();
      expect((await lines()).at(-1)).toEqual(['Harbour: the issue Tides was sent to 4 people. 0.0% delivered so far.', link]);
    });

    it('what a check found is told without an address, and one that is deleted is forgotten', async () => {
      const { id: campaign } = await c.write({ name: 'News for ada@example.com' });
      await h.ctx.db.execute(sql`update email_sendings set state = 'scheduled', version = draft, version_revision = revision, scheduled_at = date_trunc('second', now()) - interval '1 minute', scheduled_local = '2026-01-01T09:00', scheduled_timezone = 'UTC', confirmed_count = 0 where id = ${campaign}`);
      await drainSendings(h.ctx);
      expect(await lines()).toEqual([[expect.stringMatching(/^Harbour: the campaign News for an address is held\. A check failed at its time\. .+/), expect.any(String)]]);
      await c.ok('DELETE', `/campaigns/${campaign}`);
      expect(await h.ctx.db.$count(emailIncidents, sql`closed_at is null`)).toBe(0);
      expect(await lines()).toEqual([]);
    });

    it('a sending that failed is told once, from its entry in the activity, and not when that kind is switched off', async () => {
      installFakeProvider().answer = ({ messages }) => every(messages, { outcome: 'rejected', diagnostic: 'No.' });
      await addPeople(h.ctx, c.id, 2, { lists: [c.listId] });
      const { id: campaign } = await c.write({ name: 'Spring' });
      await c.ok('POST', `/sendings/${campaign}/send`, { confirmRecipientCount: 2 });
      await c.leave();
      expect(await lines()).toEqual([[`Harbour: the campaign Spring failed. None of its 2 messages was accepted.`, expect.any(String)]]);
      await settings({ emailKinds: { email_sending_failed: false } });
      const { id: other } = await c.write({ name: 'Summer' });
      await c.ok('POST', `/sendings/${other}/send`, { confirmRecipientCount: 2 });
      await c.leave();
      expect((await c.read(other)).state).toBe('failed');
      expect(await lines()).toEqual([]);
    });
  });

  it('announces events that are missing, a domain, a key, the guard and a webhook, and no address, name or ID of a person', async () => {
    const key = await createCredential(h, projectId, 'secret');
    const credentialId = (await h.ctx.db.execute<{ id: string }>(sql`select id from project_credentials`)).rows[0]!.id;
    const domain = { databaseId: id, connectionId: connection.id, name: 'mail.example.com' };
    await tx((t) => eventsMissing(t, connection, { messages: 1_200, since: new Date('2026-12-24T08:00:00Z') }));
    await tx((t) => pauseDomain(t, domain, reason('DKIM is missing'), null));
    await tx((t) => keyNearCeiling(t, { databaseId: id, credentialId }, { purpose: 'message', reached: 800, ceiling: 1_000 }));
    await tx((t) => guardCrossed(t, id, { measure: 'bounces', count: 31, messages: 1_204, limitPercent: 2 }));
    await tx((t) => guardCrossed(t, id, { measure: 'complaints', count: 5, messages: 3_000, limitPercent: 0.1 }));
    const opened = await announced();
    expect(opened.map((text) => text.split('\n')[1]!.replace(/^Harbour.*?Co: /, ''))).toEqual([
      'no news of 1,200 messages that left through Fake account since 2026-12-24 08:00 UTC. Until its events arrive, bounces and complaints are not seen, and nobody is suppressed for them.',
      'nothing leaves from mail.example.com. DKIM is missing.',
      expect.stringMatching(/^the API key .+ has written to 800 different addresses today, of the 1,000 it may\./),
      '2.6% of transactional messages hard bounced over the last seven days (31 of 1,204), above the 2% limit. Nothing was stopped.',
      '0.17% of transactional messages were reported as spam over the last seven days (5 of 3,000), above the 0.1% limit. Nothing was stopped.',
    ]);
    expect(JSON.stringify(received)).not.toMatch(/@|usr_|ctc_/);
    expect(JSON.stringify(received)).not.toContain(key.secret);

    await tx((t) => eventsBack(t, connection));
    await tx((t) => resumeDomain(t, domain));
    await tx((t) => guardBack(t, id, 'bounces'));
    await closeKeyCeilings(h.ctx.db);
    expect(await announced()).toHaveLength(3);
    await h.ctx.db.execute(sql`update email_incidents set opened_at = now() - interval '1 day' where kind = 'key_ceiling'`);
    await closeKeyCeilings(h.ctx.db);
    await closeKeyCeilings(h.ctx.db);
    expect(await announced()).toEqual([expect.stringMatching(/the day of the API key .+ is over, and its count starts again\./)]);
  });

  it('says apart what may be wrong with a domain, and what each stops (EM-241, EM-264)', async () => {
    const domain = { databaseId: id, connectionId: connection.id, name: 'mail.example.com' };
    const troubles = ['verification', 'authentication', 'authentication_pause'] as const;
    for (const about of troubles) await tx((t) => domainProblem(t, domain, reason('Check its records.'), about));
    const opened = (await announced()).join('\n');
    for (const words of ['no longer finds mail.example.com verified', 'refused for its authentication. Check its records. Nobody was suppressed, and nothing was stopped.', 'marketing and service messages from mail.example.com wait', 'Transactional messages go on']) expect(opened).toContain(words);
    for (const about of troubles) await tx((t) => domainRecovered(t, domain, about));
    expect(await announced()).toEqual([expect.stringContaining('is verified again'), expect.stringContaining('found right'), expect.stringContaining('leave from mail.example.com again')]);
  });

  it('announces a webhook that was disabled, and that it was resumed', async () => {
    const hook = (await asAdmin(h, 'POST', `/v1/email-databases/${id}/webhooks`, { name: 'CRM', url: 'http://127.0.0.1:9/secret-path', events: ['*'] })).json().id;
    await h.ctx.db.update(emailWebhookEndpoints).set({ failingSince: new Date(Date.now() - 73 * 3_600_000) });
    await asAdmin(h, 'POST', `/v1/email-databases/${id}/contacts`, { address: 'ada@example.com', userId: 'user-1' });
    await new WebhookSender(h.ctx).drain();
    const [text, ...more] = await announced();
    expect(more).toEqual([]);
    expect(text).toMatch(/the webhook CRM has failed since \S+ \S+ UTC, and is disabled\. Its events wait, 30 days at most, until an Admin resumes it\./);
    expect(text).toContain('?tab=settings&panel=webhooks');
    expect(text).not.toMatch(/secret-path|ada|user-1/);
    await asAdmin(h, 'POST', `/v1/email-databases/${id}/webhooks/${hook}/resume`);
    expect(await announced()).toEqual([expect.stringMatching(/the webhook CRM is sent events again\.\nIt lasted .+ Resumed by Test Admin\./)]);
  });

  it('is silent about what somebody deletes, and forgets it', async () => {
    await tx((t) => pauseByProvider(t, connection, reason('No'), null));
    await tx((t) => pauseDomain(t, { databaseId: id, connectionId: connection.id, name: 'mail.example.com' }, reason('No'), null));
    expect(await announced()).toHaveLength(2);
    const [test] = await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.provider, 'test'));
    await h.ctx.db.execute(sql`update email_stream_assignments set connection_id = ${test!.id}`);
    expect((await asAdmin(h, 'DELETE', `/v1/email-databases/${id}/connections/${connection.id}`)).statusCode).toBe(200);
    expect(await announced()).toEqual([]);
    expect((await h.ctx.db.select().from(emailIncidents)).every(({ closedAt }) => closedAt !== null)).toBe(true);
  });

  it('lets each kind be switched off, by a key too, and leaves the other types as they were (EM-121)', async () => {
    const url = `/v1/email-databases/${id}/slack-notifications`;
    const all = Object.fromEntries(EMAIL_NOTIFICATION_KINDS.map((kind) => [kind, true]));
    expect((await asAdmin(h, 'GET', url)).json().emailKinds).toEqual(all);
    const key = (await createCredential(h, projectId, 'secret')).secret;
    expect((await withKey(h.app, key, 'PATCH', url, { emailKinds: { email_connection_problem: false } })).json().emailKinds).toEqual({ ...all, email_connection_problem: false });
    // What is not named stays as it is.
    expect((await settings({ emailKinds: { email_key_ceiling: false }, messageTitle: 'Mail' })).json().emailKinds).toEqual({ ...all, email_connection_problem: false, email_key_ceiling: false });
    expect((await settings({ emailKinds: { email_nothing_of_ours: true } })).statusCode).toBe(400);
    await tx((t) => pauseByProvider(t, connection, reason('No'), null));
    expect(await h.ctx.db.$count(notificationDeliveries)).toBe(0);
    // The incident is there all the same, for the pages that show it.
    expect(await h.ctx.db.$count(emailIncidents)).toBe(1);

    // Switched off between the event and its message.
    await tx((t) => pauseDomain(t, { databaseId: id, connectionId: connection.id, name: 'mail.example.com' }, reason('No'), null));
    await settings({ emailKinds: { email_domain_problem: false } });
    expect(await announced()).toEqual([]);

    const feedback = await createDatabase(h, projectId);
    const other = `/v1/feedback-databases/${feedback}/slack-notifications`;
    expect((await asAdmin(h, 'GET', other)).json()).not.toHaveProperty('emailKinds');
    expect((await asAdmin(h, 'PATCH', other, { emailKinds: { email_domain_problem: false } })).json().error.details[0]).toMatchObject({ path: 'emailKinds', code: 'not_applicable' });
  });
});
