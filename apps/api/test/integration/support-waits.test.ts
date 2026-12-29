import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { crashGroups, projects, slackNotifications, supportDatabases, supportDevices } from '../../src/db/schema.js';
import { forgetDevice } from '../../src/services/support/proof.js';
import { asAdmin, createDatabase, createIntent, finalize, publish, saveDraft } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { createHarness, ids, referenceAnswers, referenceDefinition, type Harness } from '../setup/harness.js';
import { png } from '../setup/images.js';
import { addMember, message, setupSupport, type Member, type Opened, type SupportSetup } from '../setup/support.js';

/**
 * The deletion of a support database holds its row until the cascade ends (Customer Support SU-004). Whoever needs that
 * row holds one of the ten connections of the process meanwhile, so nobody waits for it long.
 */
describe('while a support database is being deleted', () => {
  let h: Harness;
  let s: SupportSetup;
  let ana: Opened;
  let lea: Member;
  let picture: Buffer;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_WEBHOOK_ORIGINS: 'https://hooks.example.com' });
    picture = await png(20, 20);
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    s = await setupSupport(h);
    ana = await s.openAs();
    lea = await addMember(h, s, 'lea');
  });

  const admin = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) => asAdmin(h, method, `${s.base}${path}`, body);

  /** The row held as a deletion holds it, with all that hangs from it gone already for whoever looks for it to write. */
  const whileDeleting = async (work: () => Promise<void>) => {
    const undone = new Error('undone');
    await h.ctx.db
      .transaction(async (tx) => {
        await tx.execute(sql`select id from support_databases where id = ${s.databaseId} for update`);
        await tx.execute(sql`delete from support_databases where id = ${s.databaseId}`);
        await work();
        throw undone;
      })
      .catch((error: unknown) => {
        if (error !== undone) throw error;
      });
  };

  it('every write is told to come back, soon, and the rest of Inlet answers', async () => {
    const proof = { secret: ana.participantSecret! };
    const id = ana.conversation.id;
    const { attachment } = (await s.upload(picture, proof)).json();
    const { id: tag } = (await admin('POST', '/tags', { name: 'billing' })).json();
    const block = (await admin('POST', '/blocks', { kind: 'user', value: 'u-9' })).json();
    const token = await s.token('u-1');
    const { id: crashDatabaseId } = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/crash-databases`, { name: 'Crashes' })).json();
    const groupId = 'cgr_1';
    await h.ctx.db.insert(crashGroups).values({ id: groupId, crashDatabaseId, fingerprint: 'x', kind: 'exception', firstSeenAt: new Date(), lastSeenAt: new Date() });
    // Sent once with a key that has expired since: the row that goes first, in the deletion too.
    const withKey = () => h.app.inject({ method: 'POST', url: `${s.base}/conversations`, headers: { authorization: `Bearer ${s.secretKey}`, 'idempotency-key': 'forum-1' }, payload: { from: 'person', text: 'Hello', userId: 'u-1' } });
    expect((await withKey()).statusCode).toBe(201);
    await h.ctx.db.execute(sql`update support_idempotency_keys set expires_at = now() - interval '1 hour'`);
    // Its use was written a day ago, so the next one is written again.
    for (const { id: device } of await h.ctx.db.update(supportDevices).set({ lastUsedAt: new Date(Date.now() - 86_400_000) }).returning()) forgetDevice(device);
    const { id: emailDatabaseId } = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/email-databases`, { name: 'Mail' })).json();
    await h.ctx.db.execute(sql`insert into email_receiving_domains (id, email_database_id, connection_id, name) select 'rcd_1', ${emailDatabaseId}, id, 'in.example.com' from email_connections where email_database_id = ${emailDatabaseId}`);
    await h.ctx.db.execute(sql`update support_databases set email_database_id = ${emailDatabaseId}, receiving_domain_id = 'rcd_1', email_sender_id = (select id from email_senders where email_database_id = ${emailDatabaseId}) where id = ${s.databaseId}`);
    await h.ctx.db.execute(sql`insert into support_addresses (id, support_database_id, receiving_domain_id, address, name) values ('sad_1', ${s.databaseId}, 'rcd_1', 'hello@in.example.com', 'Hello')`);
    const f = ids();
    const form = referenceDefinition(f);
    const feedbackDatabaseId = await createDatabase(h, s.projectId);
    await saveDraft(h, feedbackDatabaseId, form);
    await publish(h, feedbackDatabaseId);
    const intent = await createIntent(h, s.key, feedbackDatabaseId);
    const { submissionId } = (await finalize(h, s.key, feedbackDatabaseId, intent, { formVersion: 1, answers: referenceAnswers(f) })).json();
    const { id: rule } = (await admin('POST', '/rules', { feedbackDatabaseId })).json();
    const { id: hook } = (await admin('POST', '/webhooks', { name: 'x', url: 'https://hooks.example.com/x', events: ['*'] })).json();
    const writes: Record<string, () => PromiseLike<{ statusCode: number; json: () => any; body: string; headers: Record<string, unknown> }>> = {
      open: () => s.client('POST', '/conversations', message()),
      openWithToken: () => s.client('POST', '/conversations', message(), { token }),
      say: () => s.client('POST', `/conversations/${id}/messages`, message(), proof),
      clientRead: () => s.client('POST', `/conversations/${id}/read`, { position: 1 }, proof),
      firstReadOfADevice: () => s.client('GET', '/conversations', undefined, proof),
      upload: () => s.upload(picture, proof),
      discard: () => s.client('DELETE', `/uploads/${attachment.id}`, undefined, proof),
      claim: () => s.client('GET', '/conversations', undefined, { ...proof, token }),
      reply: () => lea.call('POST', `/conversations/${id}/replies`, { markdown: 'Yes', attachmentIds: [], then: 'wait', lastSeen: 1, assign: true }),
      sendAgain: () => lea.call('POST', `/conversations/${id}/replies/ent_none/resend`, {}),
      note: () => lea.call('POST', `/conversations/${id}/notes`, { markdown: 'Look' }),
      memberRead: () => lea.call('POST', `/conversations/${id}/read`, { position: 1 }),
      draft: () => lea.call('PUT', `/conversations/${id}/draft`, { kind: 'reply', markdown: 'Half' }),
      noDraft: () => lea.call('PUT', `/conversations/${id}/draft`, { kind: 'reply', markdown: '' }),
      change: () => lea.call('PATCH', `/conversations/${id}`, { state: 'solved', assigneeId: lea.id }),
      link: () => admin('POST', `/conversations/${id}/links`, { crashDatabaseId, groupId }),
      unlink: () => admin('DELETE', `/conversations/${id}/links/${groupId}`),
      start: () => lea.call('POST', '/conversations', { from: 'team', userId: 'u-1', subject: 'Hello', markdown: 'Hello' }),
      behalf: () => h.app.inject({ method: 'POST', url: `${s.base}/conversations`, headers: { authorization: `Bearer ${s.secretKey}` }, payload: { from: 'person', text: 'Hello', userId: 'u-1' } }),
      expiredKey: withKey,
      addSomebody: () => lea.call('POST', `/conversations/${id}/participants`, { email: 'bo@example.com' }),
      changePersonsAddress: () => lea.call('PATCH', `/conversations/${id}/participants/prt_none`, { email: 'bo@example.com' }),
      removeSomebody: () => lea.call('DELETE', `/conversations/${id}/participants/prt_none`),
      attach: () => lea.call('POST', `/conversations/${id}/attach`, { userId: 'u-1', personMayReadAll: true }),
      settings: () => admin('PATCH', '', { autoSolveDays: 9 }),
      tag: () => admin('POST', '/tags', { name: 'other' }),
      renameTag: () => admin('PATCH', `/tags/${tag}`, { name: 'invoices' }),
      shownName: () => lea.call('PATCH', '/members/me', { shownName: 'Léa' }),
      signature: () => lea.call('PATCH', '/members/me', { signature: 'Léa' }),
      block: () => admin('POST', '/blocks', { kind: 'user', value: 'u-2' }),
      unblock: () => admin('DELETE', `/blocks/${block.id}`),
      invite: () => admin('POST', '/invitations', { role: 'viewer' }),
      role: () => admin('PUT', `/members/${lea.id}`, { role: 'admin' }),
      slack: () => admin('PATCH', '/slack-notifications', { contentLevel: 'answers' }),
      exported: () => admin('POST', '/export', {}),
      linkChannel: () => admin('PUT', '/channel', { emailDatabaseId, senderId: 'snd_x', receivingDomainId: 'rcd_x' }),
      unlinkChannel: () => admin('DELETE', '/channel'),
      addAddress: () => admin('POST', '/addresses', { address: 'x@in.example.com', name: 'x' }),
      changeAddress: () => admin('PATCH', '/addresses/sad_1', { name: 'y' }),
      deleteAddress: () => admin('DELETE', '/addresses/sad_1'),
      testAddress: () => admin('POST', '/addresses/sad_1/test'),
      fromSubmission: () => admin('POST', '/conversations', { from: 'submission', feedbackDatabaseId, submissionId }),
      addRule: () => admin('POST', '/rules', { feedbackDatabaseId }),
      deleteRule: () => admin('DELETE', `/rules/${rule}`),
      addWebhook: () => admin('POST', '/webhooks', { name: 'y', url: 'https://hooks.example.com/y', events: ['*'] }),
      changeWebhook: () => admin('PATCH', `/webhooks/${hook}`, { name: 'y' }),
      rotateWebhook: () => admin('POST', `/webhooks/${hook}/rotate`),
      pauseWebhook: () => admin('POST', `/webhooks/${hook}/pause`),
      resumeWebhook: () => admin('POST', `/webhooks/${hook}/resume`),
      testWebhook: () => admin('POST', `/webhooks/${hook}/test`),
      sendWebhookAgain: () => admin('POST', `/webhooks/${hook}/deliveries/whd_none/redeliver`),
      deleteWebhook: () => admin('DELETE', `/webhooks/${hook}`),
      deleteItsEmailDatabase: () => asAdmin(h, 'DELETE', `/v1/email-databases/${emailDatabaseId}`),
    };
    await whileDeleting(async () => {
      const begun = Date.now();
      const answers = Promise.all(Object.entries(writes).map(async ([name, write]) => [name, await write()] as const));
      expect((await asAdmin(h, 'GET', '/v1/projects')).statusCode).toBe(200);
      const said = (await answers).map(([name, answer]) => [name, answer.statusCode, answer.json().error?.code]);
      // A test through the test connection is refused before it would write anything.
      expect(said).toEqual(Object.keys(writes).map((name) => (name === 'testAddress' ? [name, 409, 'connection_not_ready'] : [name, 503, 'support_busy'])));
      // Thirty-six at once share nine connections.
      expect(Date.now() - begun).toBeLessThan(6_000);
      expect((await writes.say!()).headers['retry-after']).toBeDefined();
    });
    // It was not deleted after all: what they come back with is taken.
    expect((await writes.say!()).statusCode).toBe(201);
    expect((await writes.reply!()).statusCode).toBe(409);
    expect((await withKey()).statusCode).toBe(201);
    expect((await h.ctx.db.execute(sql`select 1 from support_conversations where source = 'backend'`)).rows).toHaveLength(2);
    expect((await writes.draft!()).statusCode).toBe(204);
  });

  it('leaves no limit on the connections, nor on what a transaction does next', async () => {
    await whileDeleting(async () => {
      await Promise.all(Array.from({ length: 5 }, () => s.client('POST', '/conversations', message())));
    });
    await s.openAs();
    const limits = await Promise.all(Array.from({ length: 10 }, () => h.ctx.db.execute(sql`select current_setting('lock_timeout') as is, pg_sleep(0.05)`)));
    expect(new Set(limits.map(({ rows }) => rows[0]!.is))).toEqual(new Set(['0']));
    await s.asTeam(ana.conversation.id, { databaseId: s.databaseId, kind: 'user', id: 'u' }, async (tx) => {
      expect((await tx.execute(sql`select current_setting('lock_timeout') as is`)).rows[0]!.is).toBe('0');
    });
  });

  it('a project deleted while its Slack settings are saved waits for them, in no circle', async () => {
    await admin('GET', '/slack-notifications');
    let deleted: Promise<{ statusCode: number }> | undefined;
    // As `updateSlackNotifications`: the database, then its settings.
    await h.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select id from support_databases where id = ${s.databaseId} for key share`);
      deleted = Promise.resolve(asAdmin(h, 'DELETE', `/v1/projects/${s.projectId}`, { confirm: 'Shop' }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx.select().from(slackNotifications).where(eq(slackNotifications.feedbackDatabaseId, s.databaseId)).for('update');
    });
    expect((await deleted!).statusCode).toBeLessThan(300);
    expect(await h.ctx.db.$count(projects)).toBe(0);
    expect(await h.ctx.db.$count(supportDatabases)).toBe(0);
  });
});
