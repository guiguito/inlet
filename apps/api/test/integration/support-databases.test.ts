import http from 'node:http';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { projectCredentials, supportActivity, supportDatabases } from '../../src/db/schema.js';
import { requireClientSupportDatabase } from '../../src/services/access.js';
import { effectiveSupportRetention } from '../../src/services/support/databases.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';

/**
 * Support databases (Customer Support SU-001 to SU-005, SU-080, SU-134, sections 7.2 to 7.4):
 * creation, the settings with what a key may not change, deletion and its impact, the seventh
 * access scope, the rows of matrix 7.3 for these routes, and the shared Slack settings.
 */
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

describe('support databases', () => {
  let h: Harness;
  let projectId: string;
  let base: string;
  let id: string;
  let received: unknown[] = [];
  let server: http.Server;
  let webhook: string;

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        response.writeHead(200, { 'content-type': 'text/plain' });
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
    id = (await create()).id;
    base = `/v1/support-databases/${id}`;
  });

  const create = async (body: Record<string, unknown> = { name: 'Mobile app' }) => {
    const response = await asAdmin(h, 'POST', `/v1/projects/${projectId}/support-databases`, body);
    expect(response.statusCode, response.body).toBe(201);
    return response.json() as { id: string; name: string };
  };
  const patch = (body: unknown) => asAdmin(h, 'PATCH', base, body);
  const secretKey = async () => (await createCredential(h, projectId, 'secret', 'Agent')).secret;
  const activity = async (of = id) =>
    (await h.ctx.db.select().from(supportActivity).where(eq(supportActivity.supportDatabaseId, of)).orderBy(supportActivity.id)).map(({ kind, details, actorUserId, actorCredentialId }) => ({
      kind,
      details,
      actor: actorUserId ? 'user' : actorCredentialId ? 'key' : null,
    }));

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

  describe('creation', () => {
    it('creates one with its defaults (SU-001, SU-003)', async () => {
      const created = await asAdmin(h, 'POST', `/v1/projects/${projectId}/support-databases`, { name: 'Mobile app' });
      expect(created.statusCode).toBe(201);
      expect(created.json()).toEqual({
        id: expect.stringMatching(/^sup_[0-9a-z]{12}$/), projectId, type: 'support', name: 'Mobile app', publicName: 'Mobile app', defaultLanguage: 'en',
        userTokensRequired: false, autoSolveDays: null, keyReplies: false, keyReplyName: null, retentionMonths: 24, retentionBounds: { min: 1, max: 120 },
        createdAt: expect.any(String), updatedAt: expect.any(String),
      });
      expect((await asAdmin(h, 'GET', `/v1/support-databases/${created.json().id}`)).json()).toEqual(created.json());
      const listed = (await asAdmin(h, 'GET', `/v1/projects/${projectId}/support-databases`)).json() as { id: string }[];
      expect(listed.map((row) => row.id)).toEqual([created.json().id, id]);
      expect(errorCode(await asAdmin(h, 'GET', '/v1/support-databases/sup_nope'))).toBe('support_database_not_found');
      expect(errorCode(await asAdmin(h, 'POST', `/v1/projects/${projectId}/support-databases`, { name: '  ' }))).toBe('validation_failed');
    });

    it('takes a public name and a language, stored in its canonical form', async () => {
      expect(await create({ name: 'App', publicName: 'Harbour help', defaultLanguage: 'pt_br' })).toMatchObject({ publicName: 'Harbour help', defaultLanguage: 'pt-BR' });
      expect(errorCode(await asAdmin(h, 'POST', `/v1/projects/${projectId}/support-databases`, { name: 'App', defaultLanguage: 'nonsense' }))).toBe('validation_failed');
    });

    it('needs neither the event store nor an encryption key (SU-002)', async () => {
      const bare = await createHarness({ INLET_CLICKHOUSE_URL: '', INLET_CLICKHOUSE_READ_URL: '', INLET_ENCRYPTION_KEY: '' });
      try {
        const project = await createProject(bare, 'Bare');
        expect((await asAdmin(bare, 'POST', `/v1/projects/${project}/support-databases`, { name: 'Help' })).statusCode).toBe(201);
      } finally {
        await bare.close();
      }
    });
  });

  it('never answers or logs the secret (section 9.3)', async () => {
    const lines: string[] = [];
    const log = pino({ level: 'trace' }, new Writable({ write: (chunk: Buffer, _, done) => (lines.push(chunk.toString('utf8')), done()) }));
    const logged = await createHarness({}, { log });
    try {
      const project = await createProject(logged, 'Shop');
      const at = `/v1/projects/${project}/support-databases`;
      const created = await asAdmin(logged, 'POST', at, { name: 'Help' });
      const url = `/v1/support-databases/${created.json().id}`;
      const [row] = await logged.ctx.db.select().from(supportDatabases).where(eq(supportDatabases.id, created.json().id));
      expect(row!.secret.length).toBeGreaterThanOrEqual(32);
      const answers = [
        created,
        await asAdmin(logged, 'GET', at),
        await asAdmin(logged, 'GET', url),
        await asAdmin(logged, 'PATCH', url, { publicName: 'Harbour' }),
        await asAdmin(logged, 'GET', `${url}/deletion-impact`),
        await asAdmin(logged, 'GET', `${url}/members`),
        await asAdmin(logged, 'POST', `${url}/invitations`, { role: 'viewer' }),
        await asAdmin(logged, 'GET', `${url}/slack-notifications`),
      ];
      expect(answers.filter((answer) => answer.statusCode >= 300)).toEqual([]);
      for (const answer of answers) {
        expect(answer.body).not.toContain(row!.secret);
        expect(answer.body).not.toMatch(/"(secret|nextNumber)"/);
      }
      // A creation that PostgreSQL refuses puts the whole row, the secret in it, in the error.
      await h.ctx.db.execute(sql`alter table support_databases add constraint refuse_ada check (name <> 'Ada') not valid`);
      expect((await asAdmin(logged, 'POST', at, { name: 'Ada' })).statusCode).toBe(500);
      expect(lines.join('')).toContain('refuse_ada');
      expect(lines.join('')).not.toContain(row!.secret);
      expect(lines.join('')).not.toMatch(/params|Failing row contains/);
    } finally {
      await h.ctx.db.execute(sql`alter table support_databases drop constraint if exists refuse_ada`);
      await logged.close();
    }
  });

  describe('settings (SU-003)', () => {
    it('changes each, records them without their texts, and repeats without a trace (SU-134)', async () => {
      const change = { publicName: 'Harbour help', defaultLanguage: 'fr', userTokensRequired: true, autoSolveDays: 7, retentionMonths: null, keyReplies: true, keyReplyName: 'Harbour robot' };
      expect((await patch(change)).json()).toMatchObject({ name: 'Mobile app', ...change });
      expect((await patch(change)).statusCode).toBe(200);
      expect((await patch({ name: 'Renamed' })).json()).toMatchObject({ name: 'Renamed', ...change });
      expect(await activity()).toEqual([
        {
          kind: 'settings_changed',
          actor: 'user',
          details: {
            changed: ['publicName', 'keyReplyName', 'defaultLanguage', 'userTokensRequired', 'autoSolveDays', 'retentionMonths'],
            before: { defaultLanguage: 'en', userTokensRequired: false, autoSolveDays: null, retentionMonths: 24 },
            after: { defaultLanguage: 'fr', userTokensRequired: true, autoSolveDays: 7, retentionMonths: null },
          },
        },
        { kind: 'key_replies_changed', actor: 'user', details: { keyReplies: true } },
      ]);
      expect((await patch({ autoSolveDays: null, keyReplyName: null })).json()).toMatchObject({ autoSolveDays: null, keyReplyName: null });
    });

    it('refuses what is outside the bounds, and changes nothing of that request (SU-019, SU-140)', async () => {
      for (const body of [{ retentionMonths: 0 }, { retentionMonths: 121 }, { retentionMonths: 1.5 }, { autoSolveDays: 0 }, { autoSolveDays: 91 }, { defaultLanguage: 'nonsense' }, { publicName: ' ' }, { publicName: null }, {}]) {
        expect(errorCode(await patch({ ...body, ...(Object.keys(body).length > 0 ? { userTokensRequired: true } : {}) })), JSON.stringify(body)).toBe('validation_failed');
      }
      expect((await asAdmin(h, 'GET', base)).json()).toMatchObject({ userTokensRequired: false, retentionMonths: 24, autoSolveDays: null });
      expect(await activity()).toEqual([]);
      for (const body of [{ retentionMonths: 1 }, { retentionMonths: 120 }, { autoSolveDays: 1 }, { autoSolveDays: 90 }]) expect((await patch(body)).statusCode).toBe(200);
    });

    it('applies the operator’s bounds of today without rewriting what is stored (FD-032)', async () => {
      const limits = h.ctx.env.limits;
      const saved = { ...limits };
      Object.assign(limits, { supportRetentionMonthsMin: 3, supportRetentionMonthsMax: 12 });
      try {
        expect((await asAdmin(h, 'GET', base)).json()).toMatchObject({ retentionMonths: 12, retentionBounds: { min: 3, max: 12 } });
        expect((await patch({ retentionMonths: 24 })).json().error.details).toEqual([expect.objectContaining({ path: 'retentionMonths' })]);
        // The value in force, sent back, is no change.
        expect((await patch({ retentionMonths: 12 })).statusCode).toBe(200);
        expect((await h.ctx.db.select().from(supportDatabases))[0]!.retentionMonths).toBe(24);
        expect(effectiveSupportRetention({ retentionMonths: 1 }, limits)).toBe(3);
        expect(effectiveSupportRetention({ retentionMonths: null }, limits)).toBeNull();
      } finally {
        Object.assign(limits, saved);
      }
    });

    it('lets a key change neither the public name nor turn key replies on, and turn them off (matrix 7.3)', async () => {
      const key = await secretKey();
      const byKey = (body: unknown) => withKey(h.app, key, 'PATCH', base, body);
      expect(errorCode(await byKey({ publicName: 'x' }))).toBe('insufficient_scope');
      expect(errorCode(await byKey({ keyReplies: true }))).toBe('insufficient_scope');
      expect(errorCode(await byKey({ keyReplyName: 'x' }))).toBe('insufficient_scope');
      // Nothing of a refused request is applied, and what repeats a setting is no change.
      expect(errorCode(await byKey({ userTokensRequired: true, publicName: 'x' }))).toBe('insufficient_scope');
      expect((await byKey({ publicName: 'Mobile app', keyReplyName: null, keyReplies: false })).json()).toMatchObject({ userTokensRequired: false });
      await patch({ keyReplies: true });
      expect((await byKey({ keyReplies: false })).json()).toMatchObject({ keyReplies: false });
      expect((await byKey({ name: 'By key', defaultLanguage: 'de', userTokensRequired: true, autoSolveDays: 3, retentionMonths: 6 })).json()).toMatchObject({ name: 'By key', retentionMonths: 6 });
      expect((await activity()).map(({ kind, actor }) => [kind, actor])).toEqual([['key_replies_changed', 'user'], ['key_replies_changed', 'key'], ['settings_changed', 'key']]);
    });
  });

  describe('access (matrix 7.3, FD-007)', () => {
    it('refuses a publishable key on every route, and another project’s secret key as if it did not exist', async () => {
      const publishable = (await createCredential(h, projectId, 'publishable')).secret;
      const secret = await secretKey();
      const other = await createProject(h, 'Other');
      const foreign = (await createCredential(h, other, 'secret')).secret;
      const outsider = await member('outsider@inlet.test', 'admin', `/v1/projects/${other}`);
      const routes: [Method, string, unknown?][] = [
        ['GET', base],
        ['PATCH', base, { name: 'X' }],
        ['PATCH', base, { userTokensRequired: true }],
        ['GET', `${base}/deletion-impact`],
        ['DELETE', base, { confirm: 'Mobile app' }],
        ['GET', `${base}/members`],
        ['PUT', `${base}/members/usr_x`, { role: 'viewer' }],
        ['DELETE', `${base}/members/usr_x`],
        ['GET', `${base}/invitations`],
        ['POST', `${base}/invitations`, { role: 'viewer' }],
        ['POST', `${base}/invitations/inv_x/revoke`],
        ['GET', `${base}/slack-notifications`],
        ['PATCH', `${base}/slack-notifications`, { enabled: false }],
        ['POST', `${base}/slack-notifications/test`],
      ];
      for (const [method, url, body] of routes) {
        const said = `${method} ${url}`;
        expect(errorCode(await withKey(h.app, publishable, method, url, body)), said).toBe('insufficient_scope');
        expect(errorCode(await withKey(h.app, foreign, method, url, body)), said).toBe('support_database_not_found');
        expect(errorCode(await outsider.call(method, url, body)), said).toBe('support_database_not_found');
      }
      const list = `/v1/projects/${projectId}/support-databases`;
      for (const [method, body] of [['GET', undefined], ['POST', { name: 'X' }]] as const) {
        expect(errorCode(await withKey(h.app, publishable, method, list, body))).toBe('insufficient_scope');
        expect(errorCode(await withKey(h.app, foreign, method, list, body))).toBe('project_not_found');
      }
      // A secret key does what an Admin does.
      expect((await withKey(h.app, secret, 'GET', list)).json()).toHaveLength(1);
      expect((await withKey(h.app, secret, 'POST', list, { name: 'By key' })).statusCode).toBe(201);
      expect((await withKey(h.app, secret, 'GET', `${base}/deletion-impact`)).statusCode).toBe(200);
      expect((await withKey(h.app, secret, 'DELETE', base, { confirm: 'Mobile app' })).statusCode).toBe(200);
    });

    it('answers the matrix for each role, and lets a database role override the project role (SU-080)', async () => {
      for (const [index, scope] of [`/v1/projects/${projectId}`, base].entries()) {
        const viewer = await member(`viewer${index}@inlet.test`, 'viewer', scope);
        const creator = await member(`creator${index}@inlet.test`, 'creator', scope);
        for (const person of [viewer, creator]) {
          expect((await person.call('GET', base)).statusCode).toBe(200);
          for (const body of [{ publicName: 'No' }, { defaultLanguage: 'fr' }, { userTokensRequired: true }, { autoSolveDays: 7 }, { retentionMonths: 6 }, { keyReplies: true }, { keyReplyName: 'No' }, { name: 'No', keyReplies: false }]) {
            expect(errorCode(await person.call('PATCH', base, body)), JSON.stringify(body)).toBe('forbidden');
          }
          expect((await person.call('GET', `${base}/deletion-impact`)).statusCode).toBe(403);
          expect((await person.call('DELETE', base, { confirm: 'Mobile app' })).statusCode).toBe(403);
          expect((await person.call('POST', `${base}/invitations`, { role: 'viewer' })).statusCode).toBe(403);
        }
        // Foundations 9.6: a name takes a Creator.
        expect((await viewer.call('PATCH', base, { name: 'No' })).statusCode).toBe(403);
        expect((await creator.call('PATCH', base, { name: 'Mobile app' })).statusCode).toBe(200);
        // Creating takes a role on the project.
        const post = (person: typeof viewer) => person.call('POST', `/v1/projects/${projectId}/support-databases`, { name: 'Y' });
        expect((await post(viewer)).statusCode).toBe(index === 0 ? 403 : 404);
        expect((await post(creator)).statusCode).toBe(index === 0 ? 201 : 404);
      }
      const admin = await member('db-admin@inlet.test', 'admin', base);
      expect((await admin.call('PATCH', base, { publicName: 'Ours', keyReplies: true })).statusCode).toBe(200);

      // A support person: a Creator here and a Viewer of the project; then the other way round.
      const person = await member('person@inlet.test', 'viewer', `/v1/projects/${projectId}`);
      const assign = (role: string) => asAdmin(h, 'PUT', `${base}/members/${person.userId}`, { role });
      expect((await assign('creator')).json()).toMatchObject({ role: 'creator', effectiveRole: 'creator', inherited: false });
      expect((await person.call('PATCH', base, { name: 'Mine' })).statusCode).toBe(200);
      await asAdmin(h, 'PUT', `/v1/projects/${projectId}/members/${person.userId}`, { role: 'creator' });
      await assign('viewer');
      expect((await person.call('PATCH', base, { name: 'No' })).statusCode).toBe(403);
    });

    it('resolves a database for any key of its project, and answers a foreign and an unknown one alike (7.4)', async () => {
      const other = await createProject(h, 'Other');
      const row = async (project: string, type: 'publishable' | 'secret') => {
        const created = await createCredential(h, project, type);
        return (await h.ctx.db.select().from(projectCredentials).where(eq(projectCredentials.id, created.id)))[0]!;
      };
      for (const type of ['publishable', 'secret'] as const) {
        expect((await requireClientSupportDatabase(h.ctx.db, await row(projectId, type), id)).id).toBe(id);
        const foreign = await row(other, type);
        for (const target of [id, 'sup_nope']) {
          await expect(requireClientSupportDatabase(h.ctx.db, foreign, target)).rejects.toMatchObject({ code: 'support_database_inaccessible', status: 403 });
        }
      }
    });

    it('works for members, invitations, notification settings and removal from the project', async () => {
      const other = await create({ name: 'Other' });
      const guest = await member('guest@inlet.test', 'viewer', base);
      expect(guest.invitation).toMatchObject({ scope: 'support_database', supportDatabaseId: id, projectId: null, emailDatabaseId: null, scopeName: 'Mobile app' });
      expect((await guest.call('GET', base)).statusCode).toBe(200);
      expect((await guest.call('GET', `/v1/support-databases/${other.id}`)).statusCode).toBe(404);
      const members = (await asAdmin(h, 'GET', `${base}/members`)).json() as { userId: string }[];
      expect(members.find((one) => one.userId === guest.userId)).toMatchObject({ role: 'viewer', effectiveRole: 'viewer', inherited: false });
      expect((await asAdmin(h, 'GET', `${base}/invitations`)).json()).toMatchObject([{ status: 'redeemed' }]);
      // An invitation of a database is not one of its project.
      expect((await asAdmin(h, 'GET', `/v1/projects/${projectId}/invitations`)).json()).toEqual([]);

      const pending = (await asAdmin(h, 'POST', `${base}/invitations`, { role: 'creator' })).json();
      expect((await h.app.inject({ method: 'GET', url: `/v1/invitations/${pending.token}` })).json()).toMatchObject({ scope: 'support_database', scopeName: 'Mobile app', projectName: 'Shop' });
      expect((await asAdmin(h, 'POST', `${base}/invitations/${pending.id}/revoke`)).json().status).toBe('revoked');

      const creator = await member('maker@inlet.test', 'creator', `/v1/projects/${projectId}`);
      await asAdmin(h, 'PUT', `${base}/members/${creator.userId}`, { role: 'viewer' });
      expect((await asAdmin(h, 'DELETE', `${base}/members/${creator.userId}`)).statusCode).toBe(200);
      expect(errorCode(await asAdmin(h, 'DELETE', `${base}/members/${creator.userId}`))).toBe('not_found');
      expect((await creator.call('PATCH', base, { name: 'Mobile app' })).statusCode).toBe(200);
      // Leaving the project clears an assignment on its support databases.
      await asAdmin(h, 'PUT', `${base}/members/${creator.userId}`, { role: 'viewer' });
      await asAdmin(h, 'DELETE', `/v1/projects/${projectId}/members/${creator.userId}`);
      expect((await creator.call('GET', base)).statusCode).toBe(404);

      const slack = `${base}/slack-notifications`;
      expect((await asAdmin(h, 'PATCH', slack, { webhookUrl: webhook, enabled: true })).json()).toMatchObject({ enabled: true, webhookConfigured: true });
      expect((await asAdmin(h, 'GET', slack)).json()).toMatchObject({ enabled: true });
      expect((await guest.call('GET', slack)).statusCode).toBe(403);
      expect((await asAdmin(h, 'POST', `${slack}/test`)).statusCode).toBe(200);
      expect(received).toHaveLength(1);
      expect(JSON.stringify(received)).toContain(`/support-databases/${id}|Open in Inlet`);
      // Not the feedback sample.
      expect(JSON.stringify(received)).not.toContain('Example question');
    });

    it('names who invited in the activity of every support database the invitation opens (SU-134)', async () => {
      const second = await create({ name: 'Second' });
      const key = await secretKey();
      await withKey(h.app, key, 'POST', `/v1/projects/${projectId}/invitations`, { role: 'admin' });
      await withKey(h.app, key, 'POST', `/v1/support-databases/${second.id}/invitations`, { role: 'viewer' });
      const byKey = (role: string, scope: string) => ({ kind: 'member_invited', actor: 'key', details: { role, scope } });
      expect(await activity()).toEqual([byKey('admin', 'project')]);
      expect(await activity(second.id)).toEqual([byKey('admin', 'project'), byKey('viewer', 'database')]);
    });
  });

  describe('deletion (SU-004)', () => {
    const left = async () =>
      (
        await h.ctx.db.execute(sql`
          select (select count(*) from support_databases where id = ${id})::int as databases,
                 (select count(*) from support_activity where support_database_id = ${id})::int as activity,
                 (select count(*) from support_database_memberships where support_database_id = ${id})::int as memberships,
                 (select count(*) from invitations where support_database_id = ${id})::int as invitations,
                 (select count(*) from slack_notifications where feedback_database_id = ${id})::int as settings,
                 (select count(*) from notification_deliveries where feedback_database_id = ${id})::int as deliveries`)
      ).rows[0];
    const nothing = { databases: 0, activity: 0, memberships: 0, invitations: 0, settings: 0, deliveries: 0 };
    const fill = async () => {
      await member('guest@inlet.test', 'viewer', base);
      await asAdmin(h, 'PATCH', `${base}/slack-notifications`, { webhookUrl: webhook, enabled: true });
      await h.ctx.db.execute(sql`insert into notification_deliveries (feedback_database_id) values (${id})`);
      expect(await left()).toEqual({ databases: 1, activity: 1, memberships: 1, invitations: 1, settings: 1, deliveries: 1 });
    };

    it('deletes with its exact name and reports conversations, waiting and attachments (SU-004)', async () => {
      await fill();
      const other = await create({ name: 'Kept' });
      expect((await asAdmin(h, 'GET', `${base}/deletion-impact`)).json()).toMatchObject({ conversations: 0, waitingForTeam: 0, attachments: 0, notice: expect.stringContaining('export contains no attachment') });
      expect(errorCode(await asAdmin(h, 'DELETE', base, { confirm: 'wrong' }))).toBe('confirmation_mismatch');
      expect(errorCode(await asAdmin(h, 'DELETE', base))).toBe('validation_failed');
      expect((await left())!.databases).toBe(1);
      expect((await asAdmin(h, 'DELETE', base, { confirm: 'Mobile app' })).json()).toEqual({ deleted: true });
      expect(await left()).toEqual(nothing);
      expect(errorCode(await asAdmin(h, 'GET', base))).toBe('support_database_not_found');
      expect((await asAdmin(h, 'GET', `/v1/support-databases/${other.id}`)).statusCode).toBe(200);
    });

    it('goes with its project, notification settings included', async () => {
      await fill();
      expect((await asAdmin(h, 'DELETE', `/v1/projects/${projectId}`)).statusCode).toBe(200);
      expect(await left()).toEqual(nothing);
    });
  });

  /** Until the client routes exist (section 7.1), an application must not be told that it can use them. */
  it('is not listed by the health probe yet (FD-015)', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/v1/health' })).json().capabilities).not.toContain('support');
  });

  /** Going back is starting the older image (DECISIONS 38.1): what it writes names only the columns it knows. */
  it('runs the schema of the release before on the migrated database', async () => {
    await h.ctx.db.execute(sql`insert into projects (id, name, created_by) values ('prj_before', 'Before', null)`);
    await h.ctx.db.execute(sql`
      insert into invitations (id, token_hash, project_id, feedback_database_id, crash_database_id, analytics_database_id, config_database_id, email_database_id, role, created_by, created_by_credential_id, expires_at)
      values ('inv_before', 'hash', 'prj_before', null, null, null, null, null, 'viewer', null, 'cred_x', now() + interval '1 day')`);
    await h.ctx.db.execute(sql`
      insert into notification_deliveries (kind, submission_id, crash_group_id, analytics_incident_id, email_incident_id, analytics_resolution, config_activity_id, feedback_database_id)
      values ('submission_received', null, null, null, null, false, null, 'fdb_before')`);
    expect((await asAdmin(h, 'GET', `/v1/projects/${projectId}`)).statusCode).toBe(200);
    expect((await h.ctx.db.execute(sql`select support_database_id from invitations where id = 'inv_before'`)).rows).toEqual([{ support_database_id: null }]);
  });
});
