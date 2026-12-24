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
import { installFakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, deliver } from '../setup/mail.js';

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
    h = await createHarness({ INLET_SLACK_WEBHOOK_ORIGINS: origin, INLET_WEBHOOK_ORIGINS: 'http://127.0.0.1:9', INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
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
    expect(opening).toBe(`*Mail connection*\nHarbour &lt;!channel&gt; &amp; Co: the connection Fake account does not send. Sending is paused for review of an address &lt;https://evil.test|here&gt;. Messages wait.\n<http://inlet.test/email-databases/${id}?tab=delivery&panel=connections|Open in Inlet>`);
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
    expect((await settings({ emailKinds: { email_sending_finished: true } })).statusCode).toBe(400);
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
