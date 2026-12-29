import http from 'node:http';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  emailActivity,
  emailConnections,
  emailDatabaseRemovals,
  emailDatabases,
  emailLists,
  emailMessageEvents,
  emailSenders,
  emailStreamAssignments,
  invitations,
  notificationDeliveries,
  slackNotifications,
  storagePurgeQueue,
} from '../../src/db/schema.js';
import type { Db } from '../../src/db/index.js';
import { parseEncryptionKeys } from '../../src/lib/secrets.js';
import { ensureEventPartitions } from '../../src/services/email/partitions.js';
import { runEmailRemovals } from '../../src/services/email/removals.js';
import { forgetOldDeliveries } from '../../src/services/email/webhook-sender.js';
import { openSecret, rotateStoredSecrets, sealSecret } from '../../src/services/secrets.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { emailRowCounts, fillEmailDatabase } from '../setup/email.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';

/**
 * Email databases (Email PRD EM-001 to EM-006, EM-120, sections 7.2 and 9.1; Foundations FD-035):
 * creation and what it starts with, the settings with what a key may not change, deletion with
 * what goes at once and what a worker removes, the activity, the sixth access scope, the shared
 * Slack settings, and stored secrets.
 */
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

describe('email databases', () => {
  let h: Harness;
  let projectId: string;
  let received: { text: string }[] = [];
  let server: http.Server;
  let webhook: string;

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as { text: string });
        response.end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    h = await createHarness({ INLET_SLACK_WEBHOOK_ORIGINS: origin });
    webhook = `${origin}/services/T00EXAMPLE1/B00EXAMPLE2/example-webhook-secret-9xyz`;
  });
  afterAll(async () => {
    await h.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(async () => {
    await h.reset();
    received = [];
    projectId = await createProject(h, 'Shop');
  });

  const create = async (body: Record<string, unknown> = { name: 'Harbour mail' }, project = projectId) => {
    const response = await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, body);
    expect(response.statusCode, response.body).toBe(201);
    return response.json() as { id: string; name: string } & Record<string, unknown>;
  };
  const patch = (id: string, body: unknown) => asAdmin(h, 'PATCH', `/v1/email-databases/${id}`, body);
  const activityOf = async (id: string) => (await asAdmin(h, 'GET', `/v1/email-databases/${id}/activity`)).json().activity as { kind: string; actor: { kind: string; id: string; name: string } | null; details: Record<string, unknown> }[];

  /** A member at a scope, signed in. */
  async function member(email: string, role: 'admin' | 'creator' | 'viewer', scope: string) {
    const invitation = await asAdmin(h, 'POST', `${scope}/invitations`, { role });
    expect(invitation.statusCode, invitation.body).toBe(201);
    const redeemed = await h.app.inject({ method: 'POST', url: `/v1/invitations/${invitation.json().token}/redeem`, payload: { email, password: 'a-long-enough-password' } });
    if (redeemed.statusCode !== 200) throw new Error(`redeem failed: ${redeemed.body}`);
    const cookie = await signIn(h.app, email, 'a-long-enough-password');
    return {
      userId: redeemed.json().id as string,
      invitation: invitation.json(),
      call: (method: Method, url: string, payload?: unknown) => h.app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload }) }),
    };
  }

  describe('creation (EM-001)', () => {
    it('answers the settings in force, lists and reads it, and never returns the signing secret', async () => {
      const created = await create();
      expect(created).toEqual({
        id: expect.stringMatching(/^eml_[0-9a-z]{12}$/),
        projectId,
        name: 'Harbour mail',
        type: 'email',
        timezone: 'UTC',
        defaultLanguage: 'en',
        tracking: { clicks: 'total', opens: 'off' },
        retention: { messageMonths: 13, contentDays: 30, eventDays: 90, customEventMonths: 13 },
        retentionBounds: { messageMonths: { min: 1, max: 60 }, contentDays: { min: 0, max: 365 }, eventDays: { min: 30, max: 395 }, customEventMonths: { min: 1, max: 60 } },
        keySending: false,
        keyLimits: { addressesPerDay: 10_000, criticalAddressesPerDay: 2_000, automaticPerHour: 100, automaticPerDay: 500 },
        keyLimitMaximums: { addressesPerDay: 1_000_000, criticalAddressesPerDay: 1_000_000, automaticPerHour: 100_000, automaticPerDay: 1_000_000 },
        analyticsDatabaseId: null,
        hold: null,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      });
      const [row] = await h.ctx.db.select().from(emailDatabases);
      expect(row!.signingSecret).toHaveLength(43);

      const read = await asAdmin(h, 'GET', `/v1/email-databases/${created.id}`);
      expect(read.json()).toEqual(created);
      const list = await asAdmin(h, 'GET', `/v1/projects/${projectId}/email-databases`);
      expect(list.json()).toEqual([created]);
      const activity = await asAdmin(h, 'GET', `/v1/email-databases/${created.id}/activity`);
      const impact = await asAdmin(h, 'GET', `/v1/email-databases/${created.id}/deletion-impact`);
      for (const answer of [read, list, activity, impact]) expect(answer.body).not.toContain(row!.signingSecret);
    });

    it('starts with a public double opt-in list, a test connection and a sample sender on every stream, and no key from the operator', async () => {
      expect(h.ctx.env.encryptionKeys).toEqual([]);
      const { id } = await create();
      expect(await h.ctx.db.select().from(emailLists)).toEqual([expect.objectContaining({ id: expect.stringMatching(/^lst_/), emailDatabaseId: id, key: 'product-updates', name: 'Product updates', public: true, doubleOptIn: true })]);
      const [connection] = await h.ctx.db.select().from(emailConnections);
      expect(connection).toMatchObject({ emailDatabaseId: id, provider: 'test', state: 'ready', credentialEncrypted: null });
      const [sender] = await h.ctx.db.select().from(emailSenders);
      expect(sender).toMatchObject({ fromName: 'Harbour mail', fromAddress: 'sample@test.inlet', sample: true });
      const streams = await h.ctx.db.select().from(emailStreamAssignments).orderBy(emailStreamAssignments.stream);
      expect(streams.map((row) => [row.stream, row.connectionId, row.defaultSenderId])).toEqual(['transactional', 'service', 'marketing'].map((stream) => [stream, connection!.id, sender!.id]));
    });

    it('takes a timezone and a language that exist, and stores the language in its canonical form', async () => {
      expect(await create({ name: 'Paris', timezone: 'Europe/Paris', defaultLanguage: 'fr-ca' })).toMatchObject({ timezone: 'Europe/Paris', defaultLanguage: 'fr-CA' });
      const refused = async (body: Record<string, unknown>) => errorCode(await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, body));
      expect(await refused({ name: 'x', timezone: 'Europe/Atlantis' })).toBe('timezone_invalid');
      expect(await refused({ name: 'x', defaultLanguage: 'xx-nope' })).toBe('validation_failed');
      expect(await refused({ name: '  ' })).toBe('validation_failed');
      expect(errorCode(await asAdmin(h, 'POST', '/v1/projects/prj_nope/email-databases', { name: 'x' }))).toBe('project_not_found');
      expect(await h.ctx.db.select().from(emailDatabases)).toHaveLength(1);
    });
  });

  it('logs a failed query without the values it was given: no signing secret, no address (EM-001, section 11)', async () => {
    const lines: string[] = [];
    const log = pino({ level: 'info' }, new Writable({ write: (chunk: Buffer, _, done) => (lines.push(chunk.toString('utf8')), done()) }));
    const logged = await createHarness({}, { log });
    await h.ctx.db.execute(sql`alter table email_databases add constraint refuse_ada check (name <> 'ada@example.com') not valid`);
    try {
      const failed = await asAdmin(logged, 'POST', `/v1/projects/${await createProject(logged, 'Shop')}/email-databases`, { name: 'ada@example.com' });
      expect([failed.statusCode, errorCode(failed)]).toEqual([500, 'internal_error']);
      const failure = lines.map((line) => JSON.parse(line) as { msg: string; err?: object }).find((line) => line.msg === 'unhandled error');
      // What an operator needs is there: the query, and what PostgreSQL said.
      expect(JSON.stringify(failure?.err)).toMatch(/insert into .*email_databases.*refuse_ada/);
      expect(lines.join('')).not.toContain('ada@example.com');
      expect(lines.join('')).not.toMatch(/params|Failing row contains/);
    } finally {
      await h.ctx.db.execute(sql`alter table email_databases drop constraint refuse_ada`);
      await logged.close();
    }
  });

  describe('settings (EM-003, EM-140, 7.2)', () => {
    it('changes each, records what EM-120 names with its actor, and repeats without a trace', async () => {
      const { id } = await create();
      const changed = await patch(id, {
        name: 'Harbour',
        timezone: 'Asia/Tokyo',
        defaultLanguage: 'ja',
        tracking: { opens: 'individual' },
        retention: { messageMonths: 24, contentDays: 0 },
        keySending: true,
        keyLimits: { addressesPerDay: 50_000 },
      });
      const expected = {
        name: 'Harbour',
        timezone: 'Asia/Tokyo',
        defaultLanguage: 'ja',
        tracking: { clicks: 'total', opens: 'individual' },
        retention: { messageMonths: 24, contentDays: 0, eventDays: 90 },
        keySending: true,
        keyLimits: { addressesPerDay: 50_000, criticalAddressesPerDay: 2_000, automaticPerHour: 100, automaticPerDay: 500 },
      };
      expect(changed.json()).toMatchObject(expected);

      const activity = await activityOf(id);
      expect(activity.map((entry) => entry.kind)).toEqual(['key_limits_changed', 'key_sending_changed', 'retention_changed', 'tracking_changed']);
      expect(activity[0]!.actor).toMatchObject({ kind: 'user', name: 'Test Admin' });
      expect(activity[2]!.details).toEqual({ before: { messageMonths: 13, contentDays: 30, eventDays: 90, customEventMonths: 13 }, after: { messageMonths: 24, contentDays: 0, eventDays: 90, customEventMonths: 13 } });

      // What a client read and sends back is no change.
      expect((await patch(id, expected)).statusCode).toBe(200);
      expect(await activityOf(id)).toHaveLength(4);
      // Nor does it fix at today's default the limits that no Admin set: they follow the operator's.
      const [row] = await h.ctx.db.select().from(emailDatabases);
      expect(row).toMatchObject({ keyAddressesPerDay: 50_000, keyCriticalAddressesPerDay: null, automaticPerHour: null, automaticPerDay: null });
      // Null returns a limit to the deployment's default.
      expect((await patch(id, { keyLimits: { addressesPerDay: null } })).json().keyLimits.addressesPerDay).toBe(10_000);
    });

    it.each([
      [{ retention: { messageMonths: 61 } }, 'retention.messageMonths', 'Messages are kept from 1 to 60 months on this deployment.'],
      [{ retention: { messageMonths: 0 } }, 'retention.messageMonths', 'Messages are kept from 1 to 60 months on this deployment.'],
      [{ retention: { contentDays: 366 } }, 'retention.contentDays', 'The content of messages is kept from 0 to 365 days on this deployment.'],
      [{ retention: { eventDays: 29 } }, 'retention.eventDays', 'Events are kept from 30 to 395 days on this deployment.'],
      [{ retention: { messageMonths: 1, contentDays: 31 } }, 'retention.contentDays', 'Messages are kept 1 month, and their content cannot be kept longer: at most 30 days.'],
      [{ keyLimits: { automaticPerDay: 1_000_001 } }, 'keyLimits.automaticPerDay', 'This limit is from 1 to 1,000,000 on this deployment.'],
      [{ keyLimits: { addressesPerDay: 0 } }, 'keyLimits.addressesPerDay', 'This limit is from 1 to 1,000,000 on this deployment.'],
    ])('refuses %j, naming the setting and its bounds, and changes nothing', async (body, path, message) => {
      const { id } = await create();
      const refused = await patch(id, { name: 'Renamed', ...body });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error).toMatchObject({ code: 'setting_out_of_bounds', message, details: [{ path }] });
      expect((await asAdmin(h, 'GET', `/v1/email-databases/${id}`)).json().name).toBe('Harbour mail');
      expect(await activityOf(id)).toEqual([]);
    });

    it('applies the operator’s bounds and defaults of today to what is stored, without rewriting it', async () => {
      const { id } = await create();
      const limits = h.ctx.env.limits;
      const saved = { ...limits };
      Object.assign(limits, { emailMessageMonthsMax: 6, emailContentDaysMax: 7, emailKeyAddressesPerDayDefault: 500, emailAutomaticPerHourMax: 50 });
      try {
        expect((await asAdmin(h, 'GET', `/v1/email-databases/${id}`)).json()).toMatchObject({
          retention: { messageMonths: 6, contentDays: 7 },
          keyLimits: { addressesPerDay: 500, automaticPerHour: 50 },
        });
        const [row] = await h.ctx.db.select().from(emailDatabases);
        expect(row).toMatchObject({ messageRetentionMonths: 13, contentRetentionDays: 30, keyAddressesPerDay: null });
      } finally {
        Object.assign(limits, saved);
      }
    });

    it('lets a key change what 7.2 leaves it, turn key sending off and lower a limit, and nothing that loosens', async () => {
      const { id } = await create();
      const key = await createCredential(h, projectId, 'secret', 'Reporting job');
      const byKey = (body: unknown) => withKey(h.app, key.secret, 'PATCH', `/v1/email-databases/${id}`, body);
      expect((await byKey({ name: 'By key', timezone: 'Europe/Paris', retention: { contentDays: 7 }, keyLimits: { automaticPerHour: 10 } })).statusCode).toBe(200);

      for (const body of [{ keySending: true }, { tracking: { clicks: 'off' } }, { keyLimits: { automaticPerHour: 11 } }, { keyLimits: { automaticPerHour: null } }]) {
        const refused = await byKey({ name: 'Refused', ...body });
        expect(refused.statusCode, JSON.stringify(body)).toBe(403);
        expect(refused.json().error.code).toBe('insufficient_scope');
        expect(refused.json().error.message).toMatch(/^Only a signed-in Admin can /);
      }
      expect((await patch(id, { keySending: true })).json().keySending).toBe(true);
      // Repeating the state is no change, and turning it off is the key's to do.
      expect((await byKey({ keySending: true, tracking: { clicks: 'total' } })).statusCode).toBe(200);
      expect((await byKey({ keySending: false })).json()).toMatchObject({ name: 'By key', keySending: false });
      expect((await activityOf(id))[0]).toMatchObject({ kind: 'key_sending_changed', actor: { kind: 'key', id: key.id, name: 'Reporting job' }, details: { keySending: false } });
    });

    it('turns key sending off at once while messages are being staged', async () => {
      const { id } = await create();
      await patch(id, { keySending: true });
      await h.ctx.db.transaction(async (tx) => {
        // What whoever inserts messages holds, for as long as it takes.
        await tx.execute(sql`select id from email_databases where id = ${id} for key share`);
        const off = await Promise.race([patch(id, { keySending: false }), new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000))]);
        expect(off?.json().keySending).toBe(false);
      });
    });

    it('refuses an unknown shape', async () => {
      const { id } = await create();
      for (const body of [{}, { name: '' }, { retention: { contentDays: 1.5 } }, { tracking: { clicks: 'everyone' } }, { keySending: 'yes' }]) {
        expect(errorCode(await patch(id, body)), JSON.stringify(body)).toBe('validation_failed');
      }
    });
  });

  describe('access (7.2, FD-007, EM-013)', () => {
    it('refuses a publishable key on every route, and another project’s secret key, as if the database did not exist', async () => {
      const { id } = await create();
      const publishable = await createCredential(h, projectId, 'publishable');
      const foreign = await createCredential(h, await createProject(h, 'Other'), 'secret');
      const routes: [Method, string, unknown?][] = [
        ['GET', `/v1/projects/${projectId}/email-databases`],
        ['POST', `/v1/projects/${projectId}/email-databases`, { name: 'x' }],
        ['GET', `/v1/email-databases/${id}`],
        ['PATCH', `/v1/email-databases/${id}`, { name: 'x' }],
        ['GET', `/v1/email-databases/${id}/activity`],
        ['GET', `/v1/email-databases/${id}/hold`],
        ['POST', `/v1/email-databases/${id}/hold/release`, { label: 'x' }],
        ['GET', `/v1/email-databases/${id}/analytics-link`],
        ['PUT', `/v1/email-databases/${id}/analytics-link`, { analyticsDatabaseId: null }],
        ['GET', `/v1/email-databases/${id}/deletion-impact`],
        ['DELETE', `/v1/email-databases/${id}`],
        ['GET', `/v1/email-databases/${id}/members`],
        ['GET', `/v1/email-databases/${id}/invitations`],
        ['POST', `/v1/email-databases/${id}/invitations`, { role: 'viewer' }],
        ['GET', `/v1/email-databases/${id}/slack-notifications`],
        ['PUT', `/v1/email-databases/${id}/members/usr_1`, { role: 'viewer' }],
        ['DELETE', `/v1/email-databases/${id}/members/usr_1`],
        ['POST', `/v1/email-databases/${id}/invitations/inv_1/revoke`],
        ['PATCH', `/v1/email-databases/${id}/slack-notifications`, { enabled: false }],
        ['POST', `/v1/email-databases/${id}/slack-notifications/test`],
        ['POST', `/v1/email-databases/${id}/content/check`, { content: { en: { subject: 's', markdown: 'x' } } }],
        ['POST', `/v1/email-databases/${id}/content/render`, { content: { en: { subject: 's', markdown: 'x' } } }],
        ['POST', `/v1/email-databases/${id}/content/convert`, { markdown: 'x' }],
        ['GET', `/v1/email-databases/${id}/content/reference`],
        ['POST', `/v1/email-databases/${id}/events`, { contact: { address: 'a@example.com' }, name: 'order_paid' }],
        ['GET', `/v1/email-databases/${id}/event-names`],
        ['GET', `/v1/email-databases/${id}/campaigns`],
        ['POST', `/v1/email-databases/${id}/campaigns`, { name: 'x' }],
        ['GET', `/v1/email-databases/${id}/campaigns/cmp_1`],
        ['PATCH', `/v1/email-databases/${id}/campaigns/cmp_1`, { revision: 0 }],
        ['DELETE', `/v1/email-databases/${id}/campaigns/cmp_1`],
        ['POST', `/v1/email-databases/${id}/campaigns/cmp_1/audience`, {}],
        ['POST', `/v1/email-databases/${id}/campaigns/cmp_1/duplicate`],
        ['POST', `/v1/email-databases/${id}/campaigns/cmp_1/archive`, {}],
        ['GET', `/v1/email-databases/${id}/newsletters`],
        ['POST', `/v1/email-databases/${id}/newsletters`, { name: 'x' }],
        ['GET', `/v1/email-databases/${id}/newsletters/free-slug?name=x`],
        ['GET', `/v1/email-databases/${id}/newsletters/nwl_1`],
        ['PATCH', `/v1/email-databases/${id}/newsletters/nwl_1`, { revision: 0 }],
        ['GET', `/v1/email-databases/${id}/newsletters/nwl_1/deletion-impact`],
        ['GET', `/v1/email-databases/${id}/newsletters/nwl_1/report`],
        ['POST', `/v1/email-databases/${id}/newsletters/nwl_1/preview`, { what: 'subscribe' }],
        ['DELETE', `/v1/email-databases/${id}/newsletters/nwl_1?confirm=x`],
        ['GET', `/v1/email-databases/${id}/newsletters/nwl_1/issues`],
        ['POST', `/v1/email-databases/${id}/newsletters/nwl_1/issues`, { name: 'x' }],
        ['GET', `/v1/email-databases/${id}/issues/iss_1`],
        ['PATCH', `/v1/email-databases/${id}/issues/iss_1`, { revision: 0 }],
        ['DELETE', `/v1/email-databases/${id}/issues/iss_1`],
        ['POST', `/v1/email-databases/${id}/issues/iss_1/duplicate`],
        ['POST', `/v1/email-databases/${id}/issues/iss_1/publish-web`, { revision: 0 }],
        ['GET', `/v1/email-databases/${id}/issues/iss_1/web-page`],
        ['PATCH', `/v1/email-databases/${id}/issues/iss_1/web-page`, { revision: 0, title: 'x' }],
        ['POST', `/v1/email-databases/${id}/sendings/cmp_1/test`, { to: ['a@example.com'] }],
        ['PUT', `/v1/email-databases/${id}/sendings/cmp_1/schedule`, { local: '2030-01-01T09:00', timezone: 'UTC' }],
        ['DELETE', `/v1/email-databases/${id}/sendings/cmp_1/schedule`],
        ...['preflight', 'send', 'update-scheduled', 'confirm', 'pause', 'resume', 'stop', 'hold', 'retry-failures'].map((act): [Method, string, unknown] => ['POST', `/v1/email-databases/${id}/sendings/cmp_1/${act}`, {}]),
        ['POST', `/v1/email-databases/${id}/sendings/cmp_1/release`, { people: 1, wave: 1 }],
        ['POST', `/v1/email-databases/${id}/sendings/cmp_1/choose-variant`, { winner: 'a' }],
        ['POST', `/v1/email-databases/${id}/sendings/cmp_1/follow-up`, { what: 'capped' }],
        ['GET', `/v1/email-databases/${id}/templates`],
        ['POST', `/v1/email-databases/${id}/templates`, { name: 'x', purpose: 'campaign' }],
        ['GET', `/v1/email-databases/${id}/templates/tpl_1`],
        ['PATCH', `/v1/email-databases/${id}/templates/tpl_1`, { revision: 0 }],
        ['DELETE', `/v1/email-databases/${id}/templates/tpl_1`],
        ['POST', `/v1/email-databases/${id}/templates/tpl_1/publish`, { revision: 0 }],
        ['GET', `/v1/email-databases/${id}/templates/tpl_1/versions`],
        ['GET', `/v1/email-databases/${id}/templates/tpl_1/versions/1`],
        ['POST', `/v1/email-databases/${id}/templates/tpl_1/versions/1/restore`],
        ['GET', `/v1/email-databases/${id}/templates/tpl_1/compare?from=1`],
        ['GET', `/v1/email-databases/${id}/brands`],
        ['POST', `/v1/email-databases/${id}/brands`, { name: 'x' }],
        ['GET', `/v1/email-databases/${id}/brands/brd_1`],
        ['PATCH', `/v1/email-databases/${id}/brands/brd_1`, { name: 'x' }],
        ['DELETE', `/v1/email-databases/${id}/brands/brd_1`],
        ['GET', `/v1/email-databases/${id}/media`],
        ['POST', `/v1/email-databases/${id}/media`],
        ['GET', `/v1/email-databases/${id}/media/med_1`],
        ['PATCH', `/v1/email-databases/${id}/media/med_1`, { filename: 'x' }],
        ['DELETE', `/v1/email-databases/${id}/media/med_1`],
        ['POST', `/v1/email-databases/${id}/contacts`, { address: 'a@example.com' }],
        ['POST', `/v1/email-databases/${id}/contacts/batch`, { contacts: [{ address: 'a@example.com' }] }],
        ['POST', `/v1/email-databases/${id}/contacts/search`, {}],
        ['POST', `/v1/email-databases/${id}/contacts/find`, { address: 'a@example.com' }],
        ['GET', `/v1/email-databases/${id}/contacts/ctc_1`],
        ['PATCH', `/v1/email-databases/${id}/contacts/ctc_1`, { firstName: 'A' }],
        ['DELETE', `/v1/email-databases/${id}/contacts/ctc_1`],
        ['GET', `/v1/email-databases/${id}/contacts/ctc_1/timeline`],
        ['GET', `/v1/email-databases/${id}/contacts/ctc_1/links`],
        ['GET', `/v1/email-databases/${id}/attributes`],
        ['GET', `/v1/email-databases/${id}/tags`],
        ['GET', `/v1/email-databases/${id}/lists`],
        ['POST', `/v1/email-databases/${id}/lists`, { name: 'x' }],
        ['GET', `/v1/email-databases/${id}/lists/lst_1`],
        ['PATCH', `/v1/email-databases/${id}/lists/lst_1`, { name: 'x' }],
        ['DELETE', `/v1/email-databases/${id}/lists/lst_1?confirm=x`],
        ['POST', `/v1/email-databases/${id}/lists/lst_1/subscriptions`, { address: 'a@example.com' }],
        ['GET', `/v1/email-databases/${id}/lists/lst_1/confirmation`],
        ['PUT', `/v1/email-databases/${id}/lists/lst_1/confirmation`, { revision: 0, content: null }],
        ['POST', `/v1/email-databases/${id}/lists/lst_1/confirmation/publish`, { revision: 0 }],
        ['GET', `/v1/email-databases/${id}/lists/lst_1/welcome`],
        ['PUT', `/v1/email-databases/${id}/lists/lst_1/welcome`, { revision: 0, content: null }],
        ['POST', `/v1/email-databases/${id}/lists/lst_1/welcome/publish`, { revision: 0 }],
        ['GET', `/v1/email-databases/${id}/held`],
        ['POST', `/v1/email-databases/${id}/held/release`, { all: true, confirmRecipientCount: 0 }],
        ['POST', `/v1/email-databases/${id}/held/drop`, { all: true, confirmRecipientCount: 0 }],
        ['POST', `/v1/email-databases/${id}/suppressions`, { address: 'a@example.com' }],
        ['POST', `/v1/email-databases/${id}/suppressions/search`, {}],
        ['POST', `/v1/email-databases/${id}/suppressions/remove`, { address: 'a@example.com', reason: 'manual' }],
        ['GET', `/v1/email-databases/${id}/segments`],
        ['POST', `/v1/email-databases/${id}/segments`, { name: 'x', definition: { groups: [{ rules: [{ field: 'userId', operator: 'exists' }] }] } }],
        ['POST', `/v1/email-databases/${id}/segments/preview`, { definition: { groups: [{ rules: [{ field: 'userId', operator: 'exists' }] }] } }],
        ['GET', `/v1/email-databases/${id}/segments/seg_1`],
        ['PATCH', `/v1/email-databases/${id}/segments/seg_1`, { name: 'x' }],
        ['DELETE', `/v1/email-databases/${id}/segments/seg_1`],
        ['POST', `/v1/email-databases/${id}/segments/seg_1/duplicate`],
        ['POST', `/v1/email-databases/${id}/contacts/bulk`, { filter: {}, action: { do: 'delete' } }],
        ['GET', `/v1/email-databases/${id}/contacts/ctc_1/export`],
        ['GET', `/v1/email-databases/${id}/imports`],
        ['POST', `/v1/email-databases/${id}/imports`, { csv: 'email' }],
        ['GET', `/v1/email-databases/${id}/imports/imp_1`],
        ['GET', `/v1/email-databases/${id}/imports/imp_1/problems`],
        ['POST', `/v1/email-databases/${id}/imports/imp_1/start`, {}],
        ['GET', `/v1/email-databases/${id}/export/contacts`],
        ['POST', `/v1/email-databases/${id}/export/contacts`, {}],
        ['GET', `/v1/email-databases/${id}/providers`],
        ['GET', `/v1/email-databases/${id}/connections`],
        ['POST', `/v1/email-databases/${id}/connections`, { name: 'x', provider: 'x' }],
        ['GET', `/v1/email-databases/${id}/connections/ecn_1`],
        ['PATCH', `/v1/email-databases/${id}/connections/ecn_1`, { name: 'x' }],
        ['DELETE', `/v1/email-databases/${id}/connections/ecn_1`],
        ['POST', `/v1/email-databases/${id}/connections/ecn_1/check`],
        ['POST', `/v1/email-databases/${id}/connections/ecn_1/pause`],
        ['POST', `/v1/email-databases/${id}/connections/ecn_1/resume`],
        ['POST', `/v1/email-databases/${id}/connections/ecn_1/setup-events`, {}],
        ['POST', `/v1/email-databases/${id}/connections/ecn_1/diagnostic`, {}],
        ['GET', `/v1/email-databases/${id}/streams`],
        ['PUT', `/v1/email-databases/${id}/streams/transactional`, { connectionId: 'ecn_1' }],
        ['GET', `/v1/email-databases/${id}/senders`],
        ['POST', `/v1/email-databases/${id}/senders`, { label: 'x', fromName: 'x', fromAddress: 'a@example.com' }],
        ['GET', `/v1/email-databases/${id}/senders/snd_1`],
        ['PATCH', `/v1/email-databases/${id}/senders/snd_1`, { label: 'x' }],
        ['DELETE', `/v1/email-databases/${id}/senders/snd_1`],
        ['POST', `/v1/email-databases/${id}/connections/ecn_1/import-suppressions`],
        ['GET', `/v1/email-databases/${id}/connections/ecn_1/domains`],
        ['GET', `/v1/email-databases/${id}/domains`],
        ['POST', `/v1/email-databases/${id}/domains`, { connectionId: 'ecn_1', domain: 'mail.example.com' }],
        ['GET', `/v1/email-databases/${id}/domains/edm_1`],
        ['DELETE', `/v1/email-databases/${id}/domains/edm_1`],
        ['POST', `/v1/email-databases/${id}/domains/edm_1/check`],
        ['POST', `/v1/email-databases/${id}/domains/edm_1/resume`],
        ['PUT', `/v1/email-databases/${id}/domains/edm_1/return-path`, { host: null }],
        ['GET', `/v1/email-databases/${id}/receiving-domains`],
        ['POST', `/v1/email-databases/${id}/receiving-domains`, { connectionId: 'ecn_1', domain: 'help.example.com' }],
        ['GET', `/v1/email-databases/${id}/receiving-domains/rcd_1`],
        ['DELETE', `/v1/email-databases/${id}/receiving-domains/rcd_1`],
        ['POST', `/v1/email-databases/${id}/receiving-domains/rcd_1/check`],
        ['POST', `/v1/email-databases/${id}/receiving-domains/rcd_1/setup`, {}],
        ['POST', `/v1/email-databases/${id}/inspect-domain`, { domain: 'example.com' }],
        ['GET', `/v1/email-databases/${id}/link-domain`],
        ['PUT', `/v1/email-databases/${id}/link-domain`, { domain: null }],
        ['POST', `/v1/email-databases/${id}/link-domain/check`],
        ['GET', `/v1/email-databases/${id}/webhooks`],
        ['POST', `/v1/email-databases/${id}/webhooks`, { name: 'x', url: 'https://hooks.example.com', events: ['*'] }],
        ['GET', `/v1/email-databases/${id}/webhooks/whk_1`],
        ['PATCH', `/v1/email-databases/${id}/webhooks/whk_1`, { name: 'x' }],
        ['DELETE', `/v1/email-databases/${id}/webhooks/whk_1`],
        ...['pause', 'resume', 'rotate', 'test'].map((act): [Method, string] => ['POST', `/v1/email-databases/${id}/webhooks/whk_1/${act}`]),
        ['GET', `/v1/email-databases/${id}/webhooks/whk_1/deliveries`],
        ['POST', `/v1/email-databases/${id}/webhooks/whk_1/deliveries/whd_1/redeliver`],
        ['POST', `/v1/email-databases/${id}/messages`, { to: 'a@example.com', template: 'x' }],
        ['POST', `/v1/email-databases/${id}/messages/search`, {}],
        ['GET', `/v1/email-databases/${id}/messages/msg_1`],
        ['GET', `/v1/email-databases/${id}/messages/msg_1/events`],
        ['GET', `/v1/email-databases/${id}/messages/msg_1/content`],
        ['POST', `/v1/email-databases/${id}/messages/msg_1/cancel`],
        ['POST', `/v1/email-databases/${id}/messages/msg_1/resend`],
        ['GET', `/v1/email-databases/${id}/labels`],
        ...['overview', 'reports/transactional', 'reports/transactional/tpl_1', 'reports/transactional/tpl_1/hours', 'reports/transactional/tpl_1/time-to-click', 'history/sendings', 'history/recipient-domains', 'calendar?from=2027-03-01&to=2027-03-31', 'deliverability', 'limits', 'warmups', 'warmups/wup_1'].map((path): [Method, string] => ['GET', `/v1/email-databases/${id}/${path}`]),
        ['PATCH', `/v1/email-databases/${id}/limits`, { guard: { bouncePercent: 1 } }],
        ['POST', `/v1/email-databases/${id}/warmups`, { domainId: 'edm_1', firstVolume: 50, targetVolume: 100, days: 5 }],
        ['PATCH', `/v1/email-databases/${id}/warmups/wup_1`, { state: 'paused' }],
        ['POST', `/v1/email-databases/${id}/tests`, { to: ['a@example.com'], template: 'x' }],
        ['POST', `/v1/email-databases/${id}/preflight`, { content: { en: { format: 'text', subject: 'x', text: 'x' } } }],
      ];
      // No route is left out: a later piece adds its own above.
      const paths = Object.entries((h.app.swagger() as { paths: Record<string, object> }).paths).filter(([path]) => path.includes('/email-databases'));
      const documented = paths.flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${path.replace(/\{[^}]+\}/g, '*')}`));
      const wildcard = (url: string) => url.replace(/\?.*/, '').replace(/versions\/\d+/, 'versions/*').replace(/(prj|eml|usr|inv|tpl|brd|med|ctc|lst|seg|imp|ecn|snd|msg|whk|whd|edm|rcd|cmp|nwl|iss)_[^/]+/g, '*').replace('/export/contacts', '/export/*').replace('/streams/transactional', '/streams/*').replace('/reports/transactional', '/reports/*').replace('/warmups/wup_1', '/warmups/*');
      expect(routes.map(([method, url]) => `${method} ${wildcard(url)}`).sort()).toEqual(documented.sort());
      for (const [method, url, payload] of routes) {
        const refused = await withKey(h.app, publishable.secret, method, url, payload);
        expect([refused.statusCode, errorCode(refused)], `${method} ${url}`).toEqual([403, 'insufficient_scope']);
        const outside = await withKey(h.app, foreign.secret, method, url, payload);
        const missing = await withKey(h.app, foreign.secret, method, url.replace(id, 'eml_000000000000').replace(projectId, 'prj_000000000000'), payload);
        expect(outside.statusCode, `${method} ${url}`).toBe(404);
        expect(outside.json().error, `${method} ${url}`).toEqual(missing.json().error);
        expect((await h.app.inject({ method, url, ...(payload ? { payload: payload as object } : {}) })).statusCode).toBe(401);
      }
      expect((await asAdmin(h, 'GET', `/v1/email-databases/${id}`)).statusCode).toBe(200);
    });

    it('gives each role its rows, whether held on the project or on the database', async () => {
      const { id } = await create();
      const url = `/v1/email-databases/${id}`;
      for (const [index, scope] of [`/v1/projects/${projectId}`, url].entries()) {
        const viewer = await member(`viewer${index}@inlet.test`, 'viewer', scope);
        const creator = await member(`creator${index}@inlet.test`, 'creator', scope);
        for (const person of [viewer, creator]) {
          expect((await person.call('GET', url)).statusCode).toBe(200);
          expect((await person.call('GET', `${url}/activity`)).statusCode).toBe(200);
          expect((await person.call('PATCH', url, { timezone: 'Europe/Paris' })).statusCode).toBe(403);
          expect((await person.call('GET', `${url}/deletion-impact`)).statusCode).toBe(403);
          expect((await person.call('DELETE', url)).statusCode).toBe(403);
        }
        expect((await viewer.call('PATCH', url, { name: 'No' })).statusCode).toBe(403);
        expect((await creator.call('PATCH', url, { name: 'Renamed' })).statusCode).toBe(200);
        // A name and a setting together need the setting's role.
        expect((await creator.call('PATCH', url, { name: 'No', keySending: true })).statusCode).toBe(403);
      }
      const databaseAdmin = await member('admin@harbour.test', 'admin', url);
      expect((await databaseAdmin.call('PATCH', url, { keySending: true, tracking: { opens: 'total' } })).statusCode).toBe(200);
    });

    it('invites to one email database alone, and lets an assignment override the project role until it is cleared', async () => {
      const { id } = await create();
      const other = await create({ name: 'Other' });
      const guest = await member('guest@inlet.test', 'viewer', `/v1/email-databases/${id}`);
      expect(guest.invitation).toMatchObject({ scope: 'email_database', emailDatabaseId: id, projectId: null, scopeName: 'Harbour mail' });
      expect((await guest.call('GET', `/v1/email-databases/${id}`)).statusCode).toBe(200);
      expect((await guest.call('GET', `/v1/email-databases/${other.id}`)).statusCode).toBe(404);

      const creator = await member('maker@inlet.test', 'creator', `/v1/projects/${projectId}`);
      const assigned = await asAdmin(h, 'PUT', `/v1/email-databases/${id}/members/${creator.userId}`, { role: 'viewer' });
      expect(assigned.json()).toMatchObject({ role: 'viewer', effectiveRole: 'viewer' });
      expect((await creator.call('PATCH', `/v1/email-databases/${id}`, { name: 'No' })).statusCode).toBe(403);
      expect((await creator.call('PATCH', `/v1/email-databases/${other.id}`, { name: 'Yes' })).statusCode).toBe(200);
      expect((await asAdmin(h, 'DELETE', `/v1/email-databases/${id}/members/${creator.userId}`)).statusCode).toBe(200);
      expect((await creator.call('PATCH', `/v1/email-databases/${id}`, { name: 'Now' })).statusCode).toBe(200);

      // Leaving the project clears an assignment on its email databases.
      await asAdmin(h, 'PUT', `/v1/email-databases/${id}/members/${creator.userId}`, { role: 'viewer' });
      await asAdmin(h, 'DELETE', `/v1/projects/${projectId}/members/${creator.userId}`);
      expect((await creator.call('GET', `/v1/email-databases/${id}`)).statusCode).toBe(404);
    });

    it('names the key behind an invitation in the activity of every email database it opens (EM-150)', async () => {
      const first = await create();
      const second = await create({ name: 'Second' });
      const key = await createCredential(h, projectId, 'secret', 'Agent');
      await withKey(h.app, key.secret, 'POST', `/v1/projects/${projectId}/invitations`, { role: 'admin' });
      await withKey(h.app, key.secret, 'POST', `/v1/email-databases/${second.id}/invitations`, { role: 'viewer' });
      const byKey = { kind: 'member_invited', actor: { kind: 'key', id: key.id, name: 'Agent' } };
      expect(await activityOf(first.id)).toEqual([expect.objectContaining({ ...byKey, details: { role: 'admin', scope: 'project' } })]);
      expect(await activityOf(second.id)).toEqual([
        expect.objectContaining({ ...byKey, details: { role: 'viewer', scope: 'database' } }),
        expect.objectContaining({ ...byKey, details: { role: 'admin', scope: 'project' } }),
      ]);
      expect((await h.ctx.db.select().from(invitations)).map((row) => [row.createdBy, row.createdByCredentialId])).toEqual([[null, key.id], [null, key.id]]);
    });
  });

  describe('activity (EM-120)', () => {
    it('pages newest first, and keeps an entry whose key is gone or that Inlet made', async () => {
      const { id } = await create();
      await h.ctx.db.insert(emailActivity).values([
        { emailDatabaseId: id, kind: 'retention_changed', actorCredentialId: 'cred_gone' },
        { emailDatabaseId: id, kind: 'tracking_changed' },
        { emailDatabaseId: id, kind: 'key_limits_changed' },
      ]);
      const first = (await asAdmin(h, 'GET', `/v1/email-databases/${id}/activity?limit=2`)).json();
      expect(first.activity.map((entry: { kind: string; actor: unknown }) => [entry.kind, entry.actor])).toEqual([['key_limits_changed', null], ['tracking_changed', null]]);
      const rest = (await asAdmin(h, 'GET', `/v1/email-databases/${id}/activity?limit=2&cursor=${first.nextCursor}`)).json();
      expect(rest).toMatchObject({ activity: [{ kind: 'retention_changed', actor: { kind: 'key', id: 'cred_gone', name: null } }], nextCursor: null });
      expect(errorCode(await asAdmin(h, 'GET', `/v1/email-databases/${id}/activity?cursor=x`))).toBe('validation_failed');
    });
  });

  describe('deletion (EM-004 to EM-006)', () => {
    it('states its impact: contacts, messages, what stays at the provider and until when links are owed', async () => {
      const { id } = await create();
      await fillEmailDatabase(h.ctx.db, id);
      const impact = async () => (await asAdmin(h, 'GET', `/v1/email-databases/${id}/deletion-impact`)).json();
      expect(await impact()).toMatchObject({
        contacts: 1,
        subscribedContacts: 1,
        messages: 1,
        sendingsInProgress: 0,
        unsubscribeLinksUntil: null,
        remainsAtProvider: [{ connection: 'Test connection', kind: 'domain', name: 'mail.example.com' }],
        notice: expect.stringContaining('suppressions and opt-outs'),
      });
      expect((await impact()).notice).toContain('The conversations of the support databases linked to it stay, without the originals');
      const counter = (day: string, test: boolean) => sql`insert into email_counters (email_database_id, sending_id, dimension, day, stream, sending_kind, on_test_connection, accepted) values (${id}, 'cmp_1', 'total', ${day}, 'marketing', 'campaign', ${test}, 3)`;
      const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
      // Test mail owes nothing, nor does what left more than 60 days ago.
      await h.ctx.db.execute(counter(daysAgo(1), true));
      await h.ctx.db.execute(counter(daysAgo(61), false));
      expect((await impact()).unsubscribeLinksUntil).toBeNull();
      await h.ctx.db.execute(counter(daysAgo(20), false));
      expect((await impact()).unsubscribeLinksUntil).toBe(daysAgo(-40));
      await h.ctx.db.update(emailConnections).set({ providerResources: [{ kind: 'queue', name: 'inlet-events' }] }).where(eq(emailConnections.emailDatabaseId, id));
      expect((await impact()).remainsAtProvider).toHaveLength(2);
    });

    it('is refused while a sending is in progress, of the database and of its project, and not for a receipt that waits', async () => {
      const { id } = await create();
      const stage = (message: string, kind: string, sending: string, state: string) =>
        h.ctx.db.execute(sql`insert into email_messages (id, email_database_id, address, address_normalized, recipient_domain, sending_kind, sending_id, stream, sender_domain, priority, state)
          values (${message}, ${id}, 'a@example.com', 'a@example.com', 'example.com', ${kind}::inlet_email_sending_kind, ${sending}, 'marketing', 'test.inlet', 3, ${state}::inlet_email_message_state)`);
      await stage('msg_1', 'campaign', 'cmp_1', 'pending');
      await stage('msg_2', 'campaign', 'cmp_1', 'queued');
      await stage('msg_3', 'issue', 'iss_1', 'sending');
      await stage('msg_4', 'issue', 'iss_2', 'delivered');
      await stage('msg_5', 'transactional', 'tpl_1', 'queued');
      // One that is sent, one that is held while what it released still leaves, one that is over and one paused: two go on.
      for (const [sending, state] of [['cmp_1', 'sending'], ['cmp_3', 'held'], ['cmp_2', 'sent'], ['cmp_4', 'paused'], ['cmp_5', 'held']]) await h.ctx.db.execute(sql`insert into email_sendings (id, email_database_id, kind, name, state, draft) values (${sending}, ${id}, 'campaign', 'x', ${state}::inlet_email_sending_state, '{}')`);
      await stage('msg_6', 'campaign', 'cmp_3', 'queued');
      expect((await asAdmin(h, 'GET', `/v1/email-databases/${id}/deletion-impact`)).json().sendingsInProgress).toBe(2);
      for (const url of [`/v1/email-databases/${id}`, `/v1/projects/${projectId}`]) {
        const refused = await asAdmin(h, 'DELETE', url);
        expect([refused.statusCode, errorCode(refused)], url).toEqual([409, 'email_sending_in_progress']);
      }
      // Nothing of the refused deletion stays: no removal, no purge.
      expect(await h.ctx.db.select().from(emailDatabaseRemovals)).toEqual([]);
      await h.ctx.db.execute(sql`update email_messages set state = 'canceled' where sending_kind in ('campaign', 'issue')`);
      await h.ctx.db.execute(sql`update email_sendings set state = 'paused' where state = 'sending'`);
      expect((await asAdmin(h, 'DELETE', `/v1/email-databases/${id}`)).statusCode).toBe(200);
    });

    it.each(['database', 'project'] as const)('of the %s leaves nothing in any table, purges the files, and spares the neighbour', async (what) => {
      const neighbourProject = await createProject(h, 'Neighbour');
      const neighbour = await create({ name: 'Neighbour' }, neighbourProject);
      await fillEmailDatabase(h.ctx.db, neighbour.id, 'b');
      const before = await emailRowCounts(h.ctx.db);

      const { id } = await create();
      const { storageKeys } = await fillEmailDatabase(h.ctx.db, id);
      await member('guest@inlet.test', 'viewer', `/v1/email-databases/${id}`);
      await asAdmin(h, 'PATCH', `/v1/email-databases/${id}/slack-notifications`, { webhookUrl: webhook, enabled: true });
      await h.ctx.db.insert(notificationDeliveries).values({ feedbackDatabaseId: id });
      // The seed covers the schema: a table a later piece adds is added to `fillEmailDatabase`.
      const full = await emailRowCounts(h.ctx.db);
      const unfilled = Object.keys(full).filter((table) => full[table]! <= before[table]! && !['email_database_removals', 'email_pending_erasures', 'email_click_removals', 'email_analytics_copies'].includes(table));
      expect(unfilled).toEqual([]);
      const [{ key } = { key: 0 }] = await h.ctx.db.select({ key: emailDatabases.key }).from(emailDatabases).where(eq(emailDatabases.id, id));

      const deleted = await asAdmin(h, 'DELETE', what === 'database' ? `/v1/email-databases/${id}` : `/v1/projects/${projectId}`);
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect((await asAdmin(h, 'GET', `/v1/email-databases/${id}`)).statusCode).toBe(404);
      expect(await h.ctx.db.select().from(slackNotifications)).toEqual([]);
      expect(await h.ctx.db.select().from(notificationDeliveries)).toEqual([]);
      expect((await h.ctx.db.select().from(invitations)).filter((row) => row.emailDatabaseId === id)).toEqual([]);
      expect((await h.ctx.db.select().from(storagePurgeQueue)).map((row) => row.storageKey).sort()).toEqual([...storageKeys].sort());
      expect(await h.ctx.db.select().from(emailDatabaseRemovals)).toEqual([expect.objectContaining({ emailDatabaseId: id, databaseKey: key })]);

      // The five large tables are the worker's, and the log of webhooks that of its own pass.
      expect(await runEmailRemovals(h.ctx)).toBe(5);
      expect(await forgetOldDeliveries(h.ctx)).toBe(1);
      expect(await emailRowCounts(h.ctx.db)).toEqual({ ...before, email_database_removals: 1 });
      // The record stays while the event store may hold a copy, and for a day without one.
      const withoutStore = { ...h.ctx, eventStore: null };
      await runEmailRemovals(withoutStore);
      expect(await h.ctx.db.select().from(emailDatabaseRemovals)).toHaveLength(1);
      await h.ctx.db.update(emailDatabaseRemovals).set({ recordedAt: sql`now() - interval '25 hours'` });
      await runEmailRemovals(h.ctx);
      expect(await h.ctx.db.select().from(emailDatabaseRemovals)).toHaveLength(1);
      await runEmailRemovals(withoutStore);
      expect(await h.ctx.db.select().from(emailDatabaseRemovals)).toEqual([]);
    });

    it.each([['before', 200], ['as', 0]] as const)('waits for the messages being queued and takes them with it, one that comes %s the first is committed too, and lets none be queued after', async (_when, head) => {
      const { id } = await create();
      const queue = async (db: Db, message: string) => {
        // The rule of docs/plans/email-release-10.md: lock the database, then insert.
        const found = await db.execute(sql`select id from email_databases where id = ${id} for key share`);
        if (found.rows.length === 0) return false;
        await db.execute(sql`insert into email_messages (id, email_database_id, address, address_normalized, recipient_domain, sending_kind, stream, sender_domain, priority, state)
          values (${message}, ${id}, 'a@example.com', 'a@example.com', 'example.com', 'transactional', 'transactional', 'test.inlet', 1, 'queued')`);
        await db.execute(sql`insert into email_attachments (id, email_database_id, message_id, position, filename, content_type, bytes, storage_key)
          values (${`att_${message}`}, ${id}, ${message}, 0, 'a.pdf', 'application/pdf', 1, ${`email/${message}.pdf`})`);
        return true;
      };
      let commit!: () => void;
      let queued!: () => void;
      const inserted = new Promise<void>((resolve) => (queued = resolve));
      const before = h.ctx.db.transaction(async (tx) => {
        expect(await queue(tx, 'msg_before')).toBe(true);
        queued();
        await new Promise<void>((resolve) => (commit = resolve));
      });
      await inserted;
      const deletion = asAdmin(h, 'DELETE', `/v1/email-databases/${id}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      // A share of the lock is given past a deletion that waits. Which of the two comes first is PostgreSQL's to say, unless this one has a head start.
      const during = h.ctx.db.transaction((tx) => queue(tx, 'msg_during'));
      if (head) await new Promise((resolve) => setTimeout(resolve, head));
      commit();
      await before;
      expect((await deletion).statusCode).toBe(200);
      const taken = (await during) ? ['msg_before', 'msg_during'] : ['msg_before'];
      if (head) expect(taken).toHaveLength(2);
      expect(await h.ctx.db.transaction((tx) => queue(tx, 'msg_after'))).toBe(false);
      expect((await h.ctx.db.select().from(storagePurgeQueue)).map((row) => row.storageKey).sort()).toEqual(taken.map((message) => `email/${message}.pdf`));
      expect((await h.ctx.db.execute(sql`select id from email_messages order by id`)).rows).toEqual(taken.map((message) => ({ id: message })));
      expect(await runEmailRemovals(h.ctx)).toBe(taken.length);
    });

    it('goes on where a restart stopped it, and after a failure', async () => {
      const { id } = await create();
      await h.ctx.db.execute(sql`insert into email_provider_events (connection_id, email_database_id, event_id) select 'ecn_1', ${id}, i::text from generate_series(1, 12000) i`);
      await asAdmin(h, 'DELETE', `/v1/email-databases/${id}`);
      const left = async () => (await emailRowCounts(h.ctx.db)).email_provider_events;
      // Stopped after two batches of 5,000: the three smaller tables are asked first.
      let asked = 0;
      expect(await runEmailRemovals(h.ctx, () => (asked += 1) > 5)).toBe(10_000);
      expect(await left()).toBe(2_000);
      const failing = { ...h.ctx, db: new Proxy(h.ctx.db, { get: (db, key) => (key === 'execute' ? () => Promise.reject(new Error('gone')) : Reflect.get(db, key)) }) };
      await expect(runEmailRemovals(failing)).rejects.toThrow('gone');
      expect(await runEmailRemovals(h.ctx)).toBe(2_000);
      expect(await left()).toBe(0);
    });

    it('is not held back by what the streams use, while a connection or a sender in use cannot be deleted', async () => {
      const { id } = await create();
      await expect(h.ctx.db.delete(emailConnections).where(eq(emailConnections.emailDatabaseId, id))).rejects.toThrow();
      await expect(h.ctx.db.delete(emailSenders).where(eq(emailSenders.emailDatabaseId, id))).rejects.toThrow();
      expect((await asAdmin(h, 'DELETE', `/v1/email-databases/${id}`)).statusCode).toBe(200);
      expect(errorCode(await asAdmin(h, 'DELETE', `/v1/email-databases/${id}`))).toBe('email_database_not_found');
    });
  });

  it('serves the shared Slack settings and a test message without an address (EM-121, EM-122)', async () => {
    const { id } = await create({ name: 'Harbour <mail>' });
    const url = `/v1/email-databases/${id}/slack-notifications`;
    expect((await asAdmin(h, 'PATCH', url, { webhookUrl: webhook, enabled: true })).statusCode).toBe(200);
    expect((await asAdmin(h, 'GET', url)).json()).toMatchObject({ enabled: true, webhookConfigured: true });
    expect((await asAdmin(h, 'POST', `${url}/test`)).statusCode).toBe(200);
    const sent = JSON.stringify(received);
    expect(received).toHaveLength(1);
    expect(sent).toContain('Harbour &lt;mail&gt;');
    expect(sent).toContain(`/email-databases/${id}|Open in Inlet`);
    expect(sent).not.toMatch(/@|response/);
  });

  it('is listed by the health probe, whatever the event store (EM-002, FD-015)', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/v1/health' })).json().capabilities).toContain('email');
    const bare = await createHarness({ INLET_CLICKHOUSE_URL: '', INLET_CLICKHOUSE_READ_URL: '' });
    try {
      expect((await bare.app.inject({ method: 'GET', url: '/v1/health' })).json().capabilities).toEqual(expect.arrayContaining(['email']));
    } finally {
      await bare.close();
    }
  });

  describe('event partitions (9.1)', () => {
    it('creates this month and the next three once, and takes in what the default partition caught', async () => {
      const { id } = await create();
      // A year no other test uses, since partitions outlive a reset.
      const now = new Date(`${2100 + Math.floor(Math.random() * 7_000)}-11-15T12:00:00Z`);
      const at = (month: number, year = now.getUTCFullYear()) => new Date(Date.UTC(year, month, 20));
      await h.ctx.db.insert(emailMessageEvents).values([
        { emailDatabaseId: id, type: 'delivered', recordedAt: at(10) },
        { emailDatabaseId: id, type: 'clicked', recordedAt: at(1, now.getUTCFullYear() + 1) },
        { emailDatabaseId: id, type: 'opened', recordedAt: at(6) },
      ]);
      const created = await ensureEventPartitions(h.ctx.db, now);
      const year = now.getUTCFullYear();
      expect(created).toEqual([`${year}_11`, `${year}_12`, `${year + 1}_01`, `${year + 1}_02`].map((month) => `email_message_events_${month}`));
      expect(await ensureEventPartitions(h.ctx.db, now)).toEqual([]);
      const places = await h.ctx.db.execute<{ type: string; place: string }>(sql`select type, tableoid::regclass::text as place from email_message_events order by recorded_at`);
      expect(places.rows).toEqual([
        { type: 'opened', place: 'email_message_events_default' },
        { type: 'delivered', place: `email_message_events_${year}_11` },
        { type: 'clicked', place: `email_message_events_${year + 1}_02` },
      ]);
      await h.ctx.db.execute(sql.raw(`drop table ${created.join(', ')}`));
    });

    it('creates a month that events are being written to, and at its exact edges in UTC', async () => {
      const { id } = await create();
      const year = 2100 + Math.floor(Math.random() * 7_000);
      const now = new Date(`${year}-05-31T23:30:00Z`);
      const write = (db: Db, type: 'delivered' | 'clicked' | 'opened', recordedAt: string) => db.insert(emailMessageEvents).values({ emailDatabaseId: id, type, recordedAt: new Date(recordedAt) });
      // Written before the partition is asked for, and committed while it is being made.
      let commit!: () => void;
      let started!: () => void;
      const writing = new Promise<void>((resolve) => (started = resolve));
      const event = h.ctx.db.transaction(async (tx) => {
        await write(tx, 'delivered', `${year}-05-31T23:59:59.999Z`);
        started();
        await new Promise<void>((resolve) => (commit = resolve));
      });
      await writing;
      const partitions = ensureEventPartitions(h.ctx.db, now);
      await new Promise((resolve) => setTimeout(resolve, 300));
      commit();
      await event;
      const created = await partitions;
      try {
        await write(h.ctx.db, 'opened', `${year}-05-01T00:00:00Z`);
        await write(h.ctx.db, 'clicked', `${year}-06-01T00:00:00Z`);
        const places = await h.ctx.db.execute<{ type: string; place: string }>(sql`select type, tableoid::regclass::text as place from email_message_events order by recorded_at`);
        expect(places.rows).toEqual([
          { type: 'opened', place: `email_message_events_${year}_05` },
          { type: 'delivered', place: `email_message_events_${year}_05` },
          { type: 'clicked', place: `email_message_events_${year}_06` },
        ]);
        // Retention drops a whole month: its rows go, and the others stay.
        await h.ctx.db.execute(sql.raw(`drop table email_message_events_${year}_05`));
        expect(await h.ctx.db.select({ type: emailMessageEvents.type }).from(emailMessageEvents)).toEqual([{ type: 'clicked' }]);
      } finally {
        await h.ctx.db.execute(sql.raw(`drop table if exists ${created.join(', ')}`));
      }
    });
  });

  describe('stored secrets (FD-035)', () => {
    const SECRET = 're_live_do-not-show-me-4242';
    const [current, former] = TEST_ENCRYPTION_KEYS;
    const under = (keys: string) => ({ ...h.ctx, env: { ...h.ctx.env, encryptionKeys: parseEncryptionKeys(keys) } });

    /** Everything in the database, as `pg_dump` would write it. */
    const dump = async () => {
      const tables = await h.ctx.db.execute<{ name: string }>(sql`select tablename as name from pg_tables where schemaname = 'public'`);
      const parts = await Promise.all(tables.rows.map(({ name }) => h.ctx.db.execute<{ row: string }>(sql`select t::text as row from ${sql.identifier(name)} t`)));
      return parts.flatMap((part) => part.rows.map(({ row }) => row)).join('\n');
    };

    it('does not appear in a copy of the database, and moves to the new key at start', async () => {
      const { id: databaseId } = await create();
      const [connection] = await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.emailDatabaseId, databaseId));
      const id = connection!.id;
      const store = (keys: string) => h.ctx.db.update(emailConnections).set({ credentialEncrypted: sealSecret(under(keys), 'connectionCredential', id, SECRET) }).where(eq(emailConnections.id, id));
      const stored = async () => (await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, id)))[0]!.credentialEncrypted!;

      await store(former);
      const copy = await dump();
      expect(copy).toContain(id);
      for (const form of [SECRET, Buffer.from(SECRET).toString('base64').slice(0, 30), Buffer.from(SECRET).toString('hex')]) expect(copy).not.toContain(form);

      const before = await stored();
      expect(await rotateStoredSecrets(under(`${current},${former}`))).toEqual({ rotated: 1, unreadable: 0 });
      expect(await stored()).not.toBe(before);
      // The old key can go now.
      expect(openSecret(under(current), 'connectionCredential', id, await stored())).toBe(SECRET);
      expect(await rotateStoredSecrets(under(`${current},${former}`))).toEqual({ rotated: 0, unreadable: 0 });

      // A start with the wrong key, or none, leaves the secret where it is.
      const kept = await stored();
      expect(await rotateStoredSecrets(under(former))).toEqual({ rotated: 0, unreadable: 1 });
      expect(await rotateStoredSecrets(h.ctx)).toEqual({ rotated: 0, unreadable: 1 });
      expect(await stored()).toBe(kept);
      expect(() => openSecret(under(current), 'connectionSigningSecret', id, kept)).toThrow(/cannot be read/);
    });

    it('takes up a rotation that stopped half way, and says where the secrets are that no key opens', async () => {
      const ids: string[] = [];
      for (const [name, keys] of [['Moved', current], ['Left', former]] as const) {
        const { id: databaseId } = await create({ name });
        const [connection] = await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.emailDatabaseId, databaseId));
        ids.push(connection!.id);
        await h.ctx.db.update(emailConnections).set({ credentialEncrypted: sealSecret(under(keys), 'connectionCredential', connection!.id, SECRET) }).where(eq(emailConnections.id, connection!.id));
      }
      // The old key was removed too early: nothing is lost, and the log names the row and no secret.
      const warnings: unknown[][] = [];
      const log = { ...h.ctx.log, warn: (...args: unknown[]) => warnings.push(args) } as unknown as typeof h.ctx.log;
      expect(await rotateStoredSecrets({ ...under(current), log })).toEqual({ rotated: 0, unreadable: 1 });
      expect(JSON.stringify(warnings)).toContain(`email_connections.credential_encrypted of ${ids[1]}`);
      expect(JSON.stringify(warnings)).not.toContain(SECRET);

      expect(await rotateStoredSecrets(under(`${current},${former}`))).toEqual({ rotated: 1, unreadable: 0 });
      for (const row of await h.ctx.db.select().from(emailConnections)) expect(openSecret(under(current), 'connectionCredential', row.id, row.credentialEncrypted!)).toBe(SECRET);
    });

    it('is refused with encryption_key_missing on a deployment without a key', () => {
      expect(() => sealSecret(h.ctx, 'connectionCredential', 'ecn_1', SECRET)).toThrow(expect.objectContaining({ code: 'encryption_key_missing' }) as Error);
    });
  });
});
