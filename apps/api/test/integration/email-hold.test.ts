import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { buildApp } from '../../src/app.js';
import type { AppContext } from '../../src/context.js';
import { emailImports, emailMessages, emailSendBatches } from '../../src/db/schema.js';
import { forgetSecretContent } from '../../src/services/email/secret-content.js';
import { Delivery } from '../../src/services/email/delivery.js';
import { deliveryTimings } from '../../src/services/email/delivery-timings.js';
import { beginHold, releaseHold } from '../../src/services/email/hold.js';
import { EventPulls } from '../../src/services/email/provider-pulls.js';
import { readDueSuppressions } from '../../src/services/email/provider-suppressions.js';
import { WebhookSender } from '../../src/services/email/webhook-sender.js';
import { createCredential, createProject, asAdmin, errorCode } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { fakeEvents } from '../setup/mail-events.js';
import { connectFake, countersAndTruth, deliver, marketingVersion, stageBulk, stateCounts } from '../setup/mail.js';
import { Receiver } from '../setup/webhook-receiver.js';

/** A database restored from a backup, and its release (Email PRD section 11, the criterion of section 12). The procedure of docs/DEPLOYMENT.md does it with a real dump. */
type Method = 'GET' | 'POST' | 'PATCH';
const TEXT = { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } };
const LABEL = '2026-12-24';

describe('a restore under INLET_EMAIL_HOLD', () => {
  let h: Harness;
  /** The same database, as the server started on it with the label. */
  let held: AppContext;
  let app: FastifyInstance;
  let id: string;
  let projectId: string;
  let fake: FakeProvider;
  let connectionId: string;
  let senderId: string;
  const { event, happens } = fakeEvents(() => h, () => connectionId);
  const near = new Receiver();
  const times = { ...deliveryTimings };

  beforeAll(async () => {
    await near.start();
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_WEBHOOK_ORIGINS: near.origin });
    held = { ...h.ctx, env: { ...h.ctx.env, INLET_EMAIL_HOLD: LABEL } };
    app = await buildApp(held);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await h.close();
    await near.stop();
  });
  beforeEach(async () => {
    Object.assign(deliveryTimings, times);
    await h.reset();
    near.reset();
    fake = installFakeProvider();
    fake.use(BATCHES_WITH_KEYS);
    projectId = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json().id;
    ({ connectionId, senderId } = await connectFake(h.ctx, id, { capabilities: fake.capabilities }));
  });

  const call = (method: Method, path: string, body?: unknown, headers: Record<string, string> = { cookie: h.cookie }) => app.inject({ method, url: `/v1/email-databases/${id}${path}`, headers, ...(body === undefined ? {} : { payload: body as never }) });
  const ok = async (method: Method, path: string, body?: unknown) => {
    const answer = await call(method, path, body);
    if (answer.statusCode >= 300) throw new Error(`${method} ${path} ${answer.statusCode}: ${answer.body}`);
    return answer.json();
  };
  const send = async (to: string, more: Record<string, unknown> = {}) => (await ok('POST', '/messages', { to, content: TEXT, ...more })).id as string;
  const message = async (one: string) => (await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.id, one)))[0]!;
  const messages = () => h.ctx.db.select().from(emailMessages).where(eq(emailMessages.emailDatabaseId, id));
  const release = (label = LABEL) => call('POST', '/hold/release', { label });
  const everythingRuns = async (ctx: AppContext) => {
    const pulls = new EventPulls(ctx);
    await new Delivery(ctx).drain();
    await new WebhookSender(ctx).drain();
    await pulls.drain();
    await pulls.stop();
    await forgetSecretContent(ctx);
  };
  const leftFor = () => fake.calls.flatMap(({ messages: all }) => all.map(({ to }) => to.address)).sort();

  /** What a backup taken in the middle of sending holds. */
  async function backup() {
    await ok('POST', '/webhooks', { name: 'CRM', url: `${near.origin}/crm`, events: ['*'] });
    const ids: Record<string, string> = {};
    ids.gone = await send('gone@example.com');
    await deliver(h.ctx);
    // Two calls nobody answered, one of a critical message; both are due to be looked at again.
    fake.answer = ({ messages: all }) => every(all, { outcome: 'unknown', diagnostic: 'no answer' });
    ids.doubt = await send('doubt@example.com');
    await deliver(h.ctx);
    ids.alarm = await send('alarm@example.com', { critical: true });
    await deliver(h.ctx);
    await h.ctx.db.execute(sql`update email_send_batches set resolve_at = now() - interval '1 minute', first_attempt_at = first_attempt_at - interval '6 minutes' where resolve_at is not null`);
    fake.answer = () => undefined;
    ids.waiting = await send('waiting@example.com');
    ids.later = await send('later@example.com', { sendAt: new Date(Date.now() + 3_600_000).toISOString() });
    ids.secret = await send('secret@example.com', { storeContent: false });
    // Claimed, and in the hands of the provider, when the backup was taken.
    ids.claimed = await send('claimed@example.com');
    await h.ctx.db.execute(sql`update email_messages set state = 'sending', lease_expires_at = now() - interval '1 minute' where id = ${ids.claimed}`);
    ids.handed = await send('handed@example.com');
    await h.ctx.db.execute(sql`insert into email_send_batches (id, email_database_id, connection_id, message_ids, idempotency_key, request, request_hash) values ('ebt_handed', ${id}, ${connectionId}, ${`{${ids.handed}}`}, 'ebt_handed', '{}', 'h')`);
    await h.ctx.db.execute(sql`update email_messages set state = 'sending', lease_expires_at = now() + interval '1 minute', batch_id = 'ebt_handed', batch_position = 0, attempts = 1, first_attempt_at = now(), last_attempt_at = now(), connection_id = ${connectionId} where id = ${ids.handed}`);
    const version = await marketingVersion(h.ctx, id, senderId);
    await stageBulk(h.ctx, id, 'mail.example.com', version, 3, { prefix: 'm' });
    await stageBulk(h.ctx, id, 'mail.example.com', version, 2, { prefix: 'w', sendingId: 'cmp_2', state: 'pending' });
    fake.calls.length = 0;
    near.reset();
    return ids;
  }

  it('lets no message, no repeat, no webhook and no event out before the release, and sends again nothing that had left after it', async () => {
    const ids = await backup();
    const before = Date.now();
    await beginHold(held);
    await everythingRuns(held);
    expect(fake.calls).toEqual([]);
    expect(near.received).toEqual([]);

    // The team looks, while its programs go on.
    ids.fresh = await send('fresh@example.com');
    await everythingRuns(held);
    expect((await ok('GET', `/messages/${ids.fresh}`)).waitingFor).toEqual({ reason: 'hold', until: null });
    const read = await ok('GET', '');
    expect(read.hold).toEqual({ label: LABEL, since: expect.any(String) });
    expect((await ok('GET', '/overview')).attention).toContainEqual(expect.objectContaining({ about: 'hold', subjectId: id }));
    expect((await app.inject({ url: '/v1/health' })).json()).toMatchObject({ status: 'ok', heldEmailDatabases: 1 });
    expect((await h.app.inject({ url: '/v1/health' })).json()).not.toHaveProperty('heldEmailDatabases');
    const page = await ok('GET', '/hold');
    expect(page).toMatchObject({
      held: true, label: LABEL, since: read.hold.since, optOutsLostSince: page.lastActivityAt, canRelease: false, suppressionLists: [{ connectionId, state: 'reading' }],
      // The one that was claimed went back; the one handed over is in doubt once its lease has ended.
      waiting: { stagedBefore: { transactional: 5, service: 0, marketing: 5 }, inDoubt: 2, acceptedSince: 1 }, notice: expect.stringContaining('unknown'),
    });
    expect(page.waiting.webhooks).toBeGreaterThan(0);
    expect(Date.parse(page.lastActivityAt)).toBeLessThanOrEqual(before);
    expect(Date.parse(page.lastActivityAt)).toBeGreaterThan(before - 60_000);

    await readDueSuppressions(held);
    expect((await ok('GET', '/hold')).canRelease).toBe(true);
    const answer = await release();
    expect(answer.statusCode, answer.body).toBe(200);
    expect(answer.json()).toMatchObject({ held: false, waiting: null, notice: null });
    await vi.waitFor(async () => {
      await everythingRuns(held);
      expect((await message(ids.fresh!)).state).toBe('accepted');
    });
    // Days later too: neither under its key, nor once more for being critical.
    await h.ctx.db.execute(sql`update email_send_batches set first_attempt_at = first_attempt_at - interval '2 hours'`);
    await everythingRuns(held);
    expect(leftFor()).toEqual(['fresh@example.com']);
    for (const one of ['doubt', 'alarm', 'waiting', 'later', 'secret', 'claimed', 'handed']) expect([one, (await message(ids[one]!)).state]).toEqual([one, 'unknown']);
    expect(await message(ids.waiting!)).toMatchObject({ stateReason: 'restored_from_backup', contentRemovedAt: null });
    expect((await message(ids.gone!)).state).toBe('accepted');
    expect(await stateCounts(h.ctx, id)).toEqual({ unknown: 12, accepted: 2 });
    const { counted, truth } = await countersAndTruth(h.ctx, id);
    expect(counted).toEqual(truth);
    expect((await h.ctx.db.select().from(emailSendBatches)).every(({ resolveAt }) => resolveAt === null)).toBe(true);
    // Webhooks go under the IDs they had, which is how a receiver knows those it has.
    expect(near.received.length).toBeGreaterThan(0);
    expect((await ok('GET', '/activity')).activity.filter(({ kind }: { kind: string }) => kind === 'restore_released')).toMatchObject([{ details: { label: LABEL, unknown: 12 }, actor: { kind: 'user' } }]);

    // What had left tells it itself, and what had not is sent again by a person who knows.
    await happens(event('delivered', ids.waiting!));
    expect((await message(ids.waiting!)).state).toBe('delivered');
    expect(errorCode(await call('POST', `/messages/${ids.later}/resend`))).toBe('confirmation_mismatch');
    const key = { authorization: `Bearer ${(await createCredential(h, projectId, 'secret')).secret}` };
    expect(errorCode(await call('POST', `/messages/${ids.later}/resend`, { mayReceiveTwice: true }, key))).toBe('insufficient_scope');
    // One nobody had an answer about in the backup too: what became of it since is not known here.
    expect(errorCode(await call('POST', `/messages/${ids.doubt}/resend`, { mayReceiveTwice: true }, key))).toBe('insufficient_scope');
    for (const one of [ids.doubt, ids.later]) await ok('POST', `/messages/${one}/resend`, { mayReceiveTwice: true });
    await new Delivery(held).drain();
    expect(leftFor()).toEqual(['doubt@example.com', 'fresh@example.com', 'later@example.com']);
  }, 30_000);

  it('is released by a signed-in Admin who repeats the label, once for each label', async () => {
    const waiting = await send('waiting@example.com');
    expect(errorCode(await call('POST', '/hold/release', { label: LABEL }))).toBe('sending_state_conflict');
    await beginHold(held);
    await readDueSuppressions(held);
    const key = { authorization: `Bearer ${(await createCredential(h, projectId, 'secret')).secret}` };
    expect((await call('GET', '/hold', undefined, key)).json().held).toBe(true);
    const refused = await call('POST', '/hold/release', { label: LABEL }, key);
    expect([refused.statusCode, errorCode(refused)]).toEqual([403, 'insufficient_scope']);
    const wrong = await release('2026-12-23');
    expect([wrong.statusCode, errorCode(wrong)]).toEqual([400, 'confirmation_mismatch']);
    // Two at once, and one more: one release.
    expect((await Promise.all([release(), release(), release()])).map(({ statusCode }) => statusCode)).toEqual([200, 200, 200]);
    expect((await release()).statusCode).toBe(200);
    expect((await ok('GET', '/activity')).activity.filter(({ kind }: { kind: string }) => kind === 'restore_released')).toHaveLength(1);
    expect((await message(waiting)).state).toBe('unknown');

    // A restart under the same label holds nothing. A second restore has another label, and holds again.
    const again = await send('again@example.com');
    await beginHold(held);
    await new Delivery(held).drain();
    expect((await message(again)).state).toBe('accepted');
    const second = { ...held, env: { ...held.env, INLET_EMAIL_HOLD: '2026-12-25' } };
    const third = await send('third@example.com');
    await beginHold(second);
    await new Delivery(second).drain();
    expect((await message(third)).state).toBe('queued');
  });

  it('keeps the moment of the first start, so what was accepted before a restart still leaves', async () => {
    const old = await send('old@example.com');
    await beginHold(held);
    const { since } = (await ok('GET', '')).hold;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const fresh = await send('fresh@example.com');
    await beginHold(held);
    expect((await ok('GET', '')).hold.since).toBe(since);
    await readDueSuppressions(held);
    await release();
    await new Delivery(held).drain();
    expect([(await message(old)).state, (await message(fresh)).state]).toEqual(['unknown', 'accepted']);
  });

  it('tells what was staged before from what was accepted since when the clock of the backup was ahead', async () => {
    const old = await send('old@example.com');
    // As a statement of Release 11 dates what it stages: to the microsecond.
    await h.ctx.db.execute(sql`update email_messages set created_at = date_trunc('milliseconds', now()) + interval '2 hours 456 microseconds'`);
    await beginHold(held);
    const fresh = await send('fresh@example.com');
    await readDueSuppressions(held);
    expect((await ok('GET', '/hold')).waiting).toMatchObject({ stagedBefore: { transactional: 1 }, acceptedSince: 1 });
    expect((await release()).statusCode).toBe(200);
    await new Delivery(held).drain();
    expect([(await message(old)).state, (await message(fresh)).state]).toEqual(['unknown', 'accepted']);
    expect(leftFor()).toEqual(['fresh@example.com']);
  });

  it('holds again a second backup restored under the label of the first, left in the settings', async () => {
    await beginHold(held);
    await readDueSuppressions(held);
    await release();
    const other = (await app.inject({ method: 'POST', url: `/v1/projects/${projectId}/email-databases`, headers: { cookie: h.cookie }, payload: { name: 'New' } })).json().id;
    const waiting = await send('waiting@example.com');
    // A dump is restored into another database of PostgreSQL, which nothing else here can be made to be. One taken after the release, then one taken before it.
    for (const taken of [sql`true`, sql`released_hold_label is null`]) {
      await h.ctx.db.execute(sql`update email_databases set hold_labels_in = 1, released_hold_label = case when ${taken} then released_hold_label end`);
      await beginHold(held);
      expect((await h.ctx.db.execute(sql`select 1 from email_databases where released_hold_label is null and hold_label = ${LABEL} and hold_since > now() - interval '5 seconds'`)).rows).toHaveLength(2);
    }
    await new Delivery(held).drain();
    expect(fake.calls).toEqual([]);

    // Each is released by itself.
    await readDueSuppressions(held);
    expect((await app.inject({ method: 'POST', url: `/v1/email-databases/${other}/hold/release`, headers: { cookie: h.cookie }, payload: { label: LABEL } })).statusCode).toBe(200);
    await new Delivery(held).drain();
    expect((await message(waiting)).state).toBe('queued');
    expect((await app.inject({ url: '/v1/health' })).json().heldEmailDatabases).toBe(1);
    await release();
    expect((await message(waiting)).state).toBe('unknown');
  });

  it('goes on after a release that broke off, with nothing sent in between', async () => {
    const version = await marketingVersion(h.ctx, id, senderId);
    await stageBulk(h.ctx, id, 'mail.example.com', version, 1_200);
    await beginHold(held);
    await readDueSuppressions(held);
    let transactions = 0;
    const db = new Proxy(held.db, {
      get: (target, name) => {
        const value = Reflect.get(target, name) as unknown;
        if (name !== 'transaction') return typeof value === 'function' ? value.bind(target) : value;
        return (...args: unknown[]) => {
          if ((transactions += 1) === 2) throw new Error('killed');
          return (value as (...all: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const person = { kind: 'user', userId: 'usr_1' } as never;
    await expect(releaseHold({ ...held, db }, id, person, LABEL)).rejects.toThrow('killed');
    expect(await stateCounts(h.ctx, id)).toEqual({ unknown: 500, queued: 700 });
    await new Delivery(held).drain();
    expect(fake.calls).toEqual([]);
    expect((await release()).statusCode).toBe(200);
    await new Delivery(held).drain();
    expect(fake.calls).toEqual([]);
    expect(await stateCounts(h.ctx, id)).toEqual({ unknown: 1_200 });
    const { counted, truth } = await countersAndTruth(h.ctx, id);
    expect(counted).toEqual(truth);
  }, 30_000);

  it('waits for the provider’s list, goes on without one that cannot be read, and writes nothing to it meanwhile', async () => {
    const removed: string[] = [];
    let list: () => AsyncGenerator<{ address: string; reason: 'hard_bounce'; enteredAt: Date }[]> = async function* () {
      yield [{ address: 'bounced@example.com', reason: 'hard_bounce' as const, enteredAt: new Date() }];
    };
    const reads: (Date | undefined)[] = [];
    fake.suppressions = {
      list: (_signal: AbortSignal, since?: Date) => {
        reads.push(since);
        return list();
      },
      remove: async (address: string) => void removed.push(address),
    } as never;
    await ok('POST', '/contacts', { address: 'bounced@example.com' });
    await readDueSuppressions(h.ctx);
    await beginHold(held);
    const early = await release();
    expect([early.statusCode, errorCode(early)]).toEqual([409, 'sending_state_conflict']);
    await readDueSuppressions(held);
    const lift = { address: 'bounced@example.com', reason: 'hard_bounce', confirm: 'bounced@example.com' };
    expect(errorCode(await call('POST', '/suppressions/remove', { ...lift, atProvider: true }))).toBe('sending_state_conflict');
    expect(removed).toEqual([]);
    expect((await release()).statusCode).toBe(200);
    await readDueSuppressions(held);
    // Whole each time: once connected, once held, once released.
    expect(reads).toEqual([undefined, undefined, undefined]);
    expect((await call('POST', '/suppressions/remove', { ...lift, atProvider: true })).statusCode).toBe(200);
    expect(removed).toEqual(['bounced@example.com']);

    list = async function* () {
      throw new Error('away');
    };
    const second = { ...held, env: { ...held.env, INLET_EMAIL_HOLD: 'second' } };
    await beginHold(second);
    await readDueSuppressions(second);
    await releaseHold(second, id, { kind: 'user', userId: 'usr_1' } as never, 'second');
    expect((await h.ctx.db.execute(sql`select released_hold_label as label from email_databases where id = ${id}`)).rows).toEqual([{ label: 'second' }]);
  });

  it('holds nothing of an email database made under the label, and says when the label is gone too soon', async () => {
    await send('waiting@example.com');
    await beginHold(held);
    const made = (await app.inject({ method: 'POST', url: `/v1/projects/${projectId}/email-databases`, headers: { cookie: h.cookie }, payload: { name: 'New' } })).json();
    expect(made.hold).toBeNull();
    const sent = (await app.inject({ method: 'POST', url: `/v1/email-databases/${made.id}/messages`, headers: { cookie: h.cookie }, payload: { to: 'new@example.com', content: TEXT } })).json();
    await new Delivery(held).drain();
    expect((await message(sent.id)).state).toBe('accepted');
    expect((await messages())[0]!.state).toBe('queued');

    const warn = vi.fn();
    await beginHold({ ...h.ctx, log: { ...h.ctx.log, warn } as never });
    expect(warn).toHaveBeenCalledWith({ databases: 1 }, expect.stringContaining('removed before'));
    await beginHold({ ...h.ctx, log: { ...h.ctx.log, warn } as never });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('asks nobody twice to confirm: an import that was asking them stops, and one that asks nobody goes on', async () => {
    const upload = async () => (await ok('POST', '/imports', { csv: 'email\none@example.com\ntwo@example.com\n' })).id as string;
    const [asking, silent] = [await upload(), await upload()];
    const [list] = (await ok('GET', '/lists')).lists;
    await ok('POST', `/imports/${asking}/start`, { list: list.id, sendConfirmations: true, confirmRecipientCount: 2 });
    await ok('POST', `/imports/${silent}/start`, {});
    await beginHold(held);
    const rows = await h.ctx.db.select().from(emailImports);
    expect(rows.find((row) => row.id === asking)).toMatchObject({ state: 'failed', error: expect.stringContaining('backup') });
    expect(rows.find((row) => row.id === silent)!.state).toBe('running');
  });

  it('forgets a content not to keep after its day, without claiming that the message never left', async () => {
    const secret = await send('secret@example.com', { storeContent: false });
    await beginHold(held);
    await h.ctx.db.execute(sql`update email_messages set created_at = created_at - interval '25 hours'`);
    await forgetSecretContent(held);
    const row = await message(secret);
    expect([row.state, row.inlineContent, row.values]).toEqual(['unknown', null, null]);
  });
});
