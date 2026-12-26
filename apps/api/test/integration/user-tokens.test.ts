import { Writable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { projects } from '../../src/db/schema.js';
import { requireDatabase, requireProject } from '../../src/services/access.js';
import { createProject as insertProject, listProjects, renameProject } from '../../src/services/projects.js';
import { createUserToken, forgetUserTokenSecret, readUserToken, revokeUserTokens } from '../../src/services/user-tokens.js';
import { asAdmin, createCredential, createDatabase, createProject, errorCode, withKey } from '../setup/api.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';

/** User tokens (Foundations FD-036): who obtains one, what it proves, and what ends it. */
describe('user tokens', () => {
  let h: Harness;
  let projectId: string;
  let url: string;
  let secret: string;
  let publishable: string;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    projectId = await createProject(h, 'Shop');
    url = `/v1/projects/${projectId}/user-tokens`;
    secret = (await createCredential(h, projectId, 'secret')).secret;
    publishable = (await createCredential(h, projectId, 'publishable')).secret;
  });

  const byKey = (method: 'GET' | 'POST' | 'PATCH', at: string, body?: unknown) => withKey(h.app, secret, method, at, body);
  const tokenFor = async (body: Record<string, unknown> = { userId: 'u-1' }) => {
    const made = await byKey('POST', url, body);
    expect(made.statusCode, made.body).toBe(201);
    return (made.json() as { token: string }).token;
  };
  const storedSecret = async (of = projectId) =>
    (await h.ctx.db.select({ value: projects.userTokenSecret }).from(projects).where(eq(projects.id, of)))[0]!.value;
  const refused = (token: string, of = projectId, now?: number) =>
    expect(readUserToken(h.ctx, of, token, now), token.slice(0, 60)).rejects.toMatchObject({ code: 'user_token_invalid', status: 401 });

  it('gives a secret key a token of one hour, and nobody else', async () => {
    const made = await byKey('POST', url, { userId: 'u-1', email: 'ana@example.com' });
    expect(made.statusCode).toBe(201);
    expect(made.json()).toEqual({ token: expect.stringMatching(/^iut_/), expiresAt: expect.any(String) });
    const life = Date.parse(made.json().expiresAt) - Date.now();
    expect(life).toBeGreaterThan(3_590_000);
    expect(life).toBeLessThanOrEqual(3_600_000);

    expect(errorCode(await withKey(h.app, publishable, 'POST', url, { userId: 'u-1' }))).toBe('insufficient_scope');
    expect(errorCode(await asAdmin(h, 'POST', url, { userId: 'u-1' }))).toBe('insufficient_scope');
    expect(errorCode(await h.app.inject({ method: 'POST', url, payload: { userId: 'u-1' } }))).toBe('unauthenticated');
    const other = await createProject(h, 'Other');
    expect(errorCode(await byKey('POST', `/v1/projects/${other}/user-tokens`, { userId: 'u-1' }))).toBe('project_not_found');
    expect(await storedSecret(other)).toBeNull();
  });

  it('says what the backend said, cleaned, and nothing more', async () => {
    const claims = (body: Record<string, unknown>) => tokenFor(body).then((token) => readUserToken(h.ctx, projectId, token));
    expect(await claims({ userId: 'u-1' })).toEqual({ userId: 'u-1', email: null, name: null, expiresAt: expect.any(Number) });
    expect(await claims({ userId: 'Zoë | 7', email: ' ana@Exämple.com ', name: ' Ana\nLópez ' })).toMatchObject({ userId: 'Zoë | 7', email: 'ana@xn--exmple-cua.com', name: 'Ana López' });
    expect(await claims({ userId: 'u-1', email: null, name: ' ' })).toMatchObject({ email: null, name: null });
    // The longest a token gets still reads: nothing over 2,000 characters is parsed.
    const longest = { userId: '語'.repeat(128), email: `${'a'.repeat(242)}@example.com`, name: '語'.repeat(100) };
    expect(await claims(longest)).toMatchObject(longest);
  });

  it.each(['null', 'undefined', '0', 'anonymous', '', ' ', '00000000-0000-0000-0000-000000000000', 'u'.repeat(129), 'u\u0000', 7, null])('refuses the user ID %j', async (userId) => {
    expect(errorCode(await byKey('POST', url, { userId }))).toBe('validation_failed');
  });

  it('refuses an address that is none, and a name over 100 characters', async () => {
    for (const body of [{ email: 'ana' }, { email: `${'a'.repeat(250)}@example.com` }, { name: 'n'.repeat(101) }]) {
      expect(errorCode(await byKey('POST', url, { userId: 'u-1', ...body }))).toBe('validation_failed');
    }
  });

  it('bounds the life of a token', async () => {
    for (const ttlSeconds of [299, 86_401, 300.5, '3600']) expect(errorCode(await byKey('POST', url, { userId: 'u-1', ttlSeconds }))).toBe('validation_failed');
    for (const ttlSeconds of [300, 86_400]) {
      const made = await byKey('POST', url, { userId: 'u-1', ttlSeconds });
      const end = Date.parse(made.json().expiresAt);
      expect(Math.abs(end - Date.now() - ttlSeconds * 1000)).toBeLessThan(10_000);
      expect(await readUserToken(h.ctx, projectId, made.json().token, end - 1)).toMatchObject({ userId: 'u-1', expiresAt: end / 1000 });
      await refused(made.json().token, projectId, end);
    }
  });

  it('refuses an altered token, one of another project and garbage', async () => {
    const token = await tokenFor({ userId: 'u-1' });
    const [payload, signature] = token.slice(4).split('.') as [string, string];
    const fields = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown[];
    expect(fields).toEqual([projectId, 'u-1', null, null, expect.any(Number)]);
    const rewritten = (change: unknown[]) => Buffer.from(JSON.stringify(change), 'utf8').toString('base64url');

    await refused(`iut_${rewritten(fields.with(1, 'u-2'))}.${signature}`);
    await refused(`iut_${rewritten(fields.with(4, (fields[4] as number) + 1))}.${signature}`);
    // The last character of a signature holds two bits that decoding ignores: every other one is refused all the same.
    const last = signature.at(-1)!;
    for (const other of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_') if (other !== last) await refused(`iut_${payload}.${signature.slice(0, -1)}${other}`);
    for (const garbage of ['', 'iut_', 'iut_.', `iut_${payload}`, `iut_${payload}.`, `iut_.${signature}`, `${payload}.${signature}`, `${token}.`, `${token}=`, ` ${token}`, `${token}\n`, `iut_${payload}.${'é'.repeat(43)}`, `iut_${'a'.repeat(3_000)}.${signature}`, secret]) await refused(garbage);

    const other = await createProject(h, 'Other');
    await refused(token, other); // It has no secret yet, and reading gives it none.
    expect(await storedSecret(other)).toBeNull();
    const { token: theirs } = await createUserToken(h.ctx, other, { userId: 'u-1', ttlSeconds: 300 });
    await refused(token, other);
    await refused(theirs);
    // A project that would share the secret: the project it names still decides.
    await h.ctx.db.update(projects).set({ userTokenSecret: await storedSecret() }).where(eq(projects.id, other));
    forgetUserTokenSecret(other);
    await refused(token, other);

    expect(await readUserToken(h.ctx, projectId, token)).toMatchObject({ userId: 'u-1' });
  });

  it('ends every token at once, by a signed-in project Admin only', async () => {
    const before = await tokenFor();
    const creator = async () => {
      const invitation = await asAdmin(h, 'POST', `/v1/projects/${projectId}/invitations`, { role: 'creator' });
      await h.app.inject({ method: 'POST', url: `/v1/invitations/${invitation.json().token}/redeem`, payload: { email: 'cleo@example.com', password: 'a-long-enough-password' } });
      return signIn(h.app, 'cleo@example.com', 'a-long-enough-password');
    };
    expect(errorCode(await byKey('POST', `${url}/revoke`))).toBe('insufficient_scope');
    expect(errorCode(await withKey(h.app, publishable, 'POST', `${url}/revoke`))).toBe('insufficient_scope');
    expect(errorCode(await h.app.inject({ method: 'POST', url: `${url}/revoke` }))).toBe('unauthenticated');
    expect(errorCode(await h.app.inject({ method: 'POST', url: `${url}/revoke`, headers: { cookie: await creator() } }))).toBe('forbidden');
    expect(await readUserToken(h.ctx, projectId, before)).toMatchObject({ userId: 'u-1' });

    const revoked = await asAdmin(h, 'POST', `${url}/revoke`);
    expect([revoked.statusCode, revoked.body]).toEqual([204, '']);
    await refused(before);
    expect(await readUserToken(h.ctx, projectId, await tokenFor())).toMatchObject({ userId: 'u-1' });
    await refused(before);
  });

  it('refuses a read under way when the tokens end, and does not bring the old secret back', async () => {
    const before = await tokenFor();
    forgetUserTokenSecret(projectId);
    // PostgreSQL answers with the old secret, and the answer arrives after the revocation.
    let answered!: () => void;
    let deliver!: () => void;
    const hasAnswered = new Promise<void>((resolve) => (answered = resolve));
    const delivered = new Promise<void>((resolve) => (deliver = resolve));
    const query = h.handle.pool.query.bind(h.handle.pool) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(h.handle.pool, 'query').mockImplementationOnce((async (...args: unknown[]) => {
      const result = await query(...args);
      answered();
      await delivered;
      return result;
    }) as never);
    try {
      const reading = readUserToken(h.ctx, projectId, before).then(() => 'accepted', (error: { code?: string }) => error.code);
      await hasAnswered;
      await revokeUserTokens(h.ctx, projectId);
      deliver();
      expect(await reading).toBe('user_token_invalid');
      await refused(before);
    } finally {
      deliver();
      spy.mockRestore();
    }
  });

  it('gives simultaneous first tokens the same secret', async () => {
    const made = await Promise.all(Array.from({ length: 6 }, (_, index) => createUserToken(h.ctx, projectId, { userId: `u-${index}`, ttlSeconds: 300 })));
    forgetUserTokenSecret(projectId);
    for (const [index, { token }] of made.entries()) expect(await readUserToken(h.ctx, projectId, token)).toMatchObject({ userId: `u-${index}` });
  });

  it('returns the secret from no route, and hands it to none', async () => {
    const databaseId = await createDatabase(h, projectId);
    await tokenFor();
    const value = (await storedSecret())!;
    expect(value.length).toBeGreaterThanOrEqual(43);
    const at = `/v1/projects/${projectId}`;
    const answers = [
      await byKey('GET', at),
      await byKey('GET', '/v1/projects'),
      await asAdmin(h, 'GET', at),
      await asAdmin(h, 'GET', '/v1/projects'),
      await asAdmin(h, 'PATCH', at, { name: 'Shop 2' }),
      await asAdmin(h, 'GET', `/v1/feedback-databases/${databaseId}`),
      await asAdmin(h, 'GET', `/v1/feedback-databases/${databaseId}/submissions/export?format=json`),
    ];
    expect(answers.map((answer) => answer.statusCode)).toEqual(answers.map(() => 200));
    for (const answer of answers) expect(answer.body).not.toContain(value);

    // The rows the services pass around do not hold it either, so a route cannot let it out by mistake.
    const [{ createdBy: userId }] = (await h.ctx.db.select({ createdBy: projects.createdBy }).from(projects).where(eq(projects.id, projectId))) as [{ createdBy: string }];
    const principal = { kind: 'user' as const, userId, email: '' };
    const rows = [
      await requireProject(h.ctx.db, principal, projectId, 'viewer'),
      await requireDatabase(h.ctx.db, principal, databaseId, 'viewer'),
      await listProjects(h.ctx, principal),
      await renameProject(h.ctx, projectId, 'Shop 3'),
      await insertProject(h.ctx, userId, 'Third'),
    ];
    expect(JSON.stringify(rows)).toContain('Shop 3');
    expect(JSON.stringify(rows)).not.toContain(value);
    expect(JSON.stringify(rows)).not.toContain('userTokenSecret');
  });

  it('logs neither a token nor the secret', async () => {
    const lines: string[] = [];
    const log = pino({ level: 'trace' }, new Writable({ write: (chunk: Buffer, _, done) => (lines.push(chunk.toString('utf8')), done()) }));
    const logged = await createHarness({}, { log });
    try {
      const project = await createProject(logged, 'Shop');
      const at = `/v1/projects/${project}/user-tokens`;
      const key = (await createCredential(logged, project, 'secret')).secret;
      const { token } = (await withKey(logged.app, key, 'POST', at, { userId: 'u-1' })).json() as { token: string };
      await withKey(logged.app, key, 'POST', at, { userId: token.repeat(2) });
      await withKey(logged.app, key, 'GET', `/v1/projects/${project}`, undefined, { 'inlet-user-token': token });
      const value = await storedSecret(project);
      // A revocation that PostgreSQL refuses: the new secret is among the parameters, and in the row its error quotes.
      await h.ctx.db.execute('alter table projects add constraint refuse_secret check (user_token_secret is null) not valid');
      const queries = vi.spyOn(logged.handle.pool, 'query');
      expect((await asAdmin(logged, 'POST', `${at}/revoke`)).statusCode).toBe(500);
      const parameters = (queries.mock.calls as unknown as [{ text: string }, string[]][]).find(([query]) => query.text.startsWith('update "projects"'))![1];
      expect(parameters).toEqual([expect.stringMatching(/^[\w-]{43}$/), project]);
      const written = lines.join('');
      expect(written).toContain('user-tokens');
      expect(written).toContain('refuse_secret');
      for (const parameter of parameters) expect(written).not.toContain(parameter);
      expect(written).not.toContain(token.slice(4, 40));
      expect(written).not.toContain(token.split('.')[1]);
      expect(written).not.toContain(value);
    } finally {
      await h.ctx.db.execute('alter table projects drop constraint if exists refuse_secret');
      await logged.close();
    }
  });
});
