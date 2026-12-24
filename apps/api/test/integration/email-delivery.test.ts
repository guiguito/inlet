import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailConnections, emailContacts, emailDomains, emailIncidents, emailMessages, emailSendBatches } from '../../src/db/schema.js';
import { checkDueConnections } from '../../src/services/email/connections.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { Delivery, startDelivery } from '../../src/services/email/delivery.js';
import { deliveryTimings } from '../../src/services/email/delivery-timings.js';
import { databaseOfLinkToken, readLinkToken } from '../../src/services/email/public-tokens.js';
import { addressHash, suppressAddress } from '../../src/services/email/suppressions.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { batchesOf, connectFake, countersAndTruth, databaseRow, deliver, marketingVersion, messagesOf, stageBulk, stateCounts } from '../setup/mail.js';

/** The queue against PostgreSQL and a provider the test drives (EM-220 to EM-228; Email Delivery section 6). */

describe('email delivery', () => {
  let h: Harness;
  let id: string;
  let fake: FakeProvider;
  const timings = { ...deliveryTimings };

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    Object.assign(deliveryTimings, timings);
    fake = installFakeProvider();
    const project = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id;
  });

  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const content = { en: { format: 'text', subject: 'Order {{value.order}}', preheader: '', text: 'Order {{value.order}} left.' } };
  const send = async (to: string, more: Record<string, unknown> = {}): Promise<string> => {
    const answer = await call('POST', '/messages', { to, content, values: { order: 'A-1' }, ...more });
    expect(answer.statusCode, answer.body).toBe(202);
    return answer.json().id;
  };
  const read = async (messageId: string) => (await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.id, messageId)))[0]!;
  const connection = async (connectionId: string) => (await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId)))[0]!;
  /** Lets time pass for whatever waits: retries, resolutions, leases, pauses. */
  const later = async (ms: number) => {
    const by = sql.raw(`interval '${ms} milliseconds'`);
    await h.ctx.db.execute(sql`update email_messages set not_before = not_before - ${by}, lease_expires_at = lease_expires_at - ${by}, first_attempt_at = first_attempt_at - ${by}, last_attempt_at = last_attempt_at - ${by}`);
    await h.ctx.db.execute(sql`update email_send_batches set resolve_at = resolve_at - ${by}, first_attempt_at = first_attempt_at - ${by}, last_attempt_at = last_attempt_at - ${by}`);
    await h.ctx.db.execute(sql`update email_connections set paused_until = paused_until - ${by}, next_check_at = next_check_at - ${by}`);
    await h.ctx.db.execute(sql`update email_domains set paused_until = paused_until - ${by}`);
  };
  const consistent = async () => {
    const { counted, truth } = await countersAndTruth(h.ctx, id);
    expect(counted).toEqual(truth);
  };

  it('hands a transactional message over with its attempt and batch recorded first (EM-213, EM-222, EM-225)', async () => {
    const { connectionId } = await connectFake(h.ctx, id);
    let recorded: unknown;
    fake.answer = async ({ messages }) => {
      recorded = (await h.ctx.db.select().from(emailSendBatches))[0];
      expect((await read(messages[0]!.reference)).state).toBe('sending');
      return undefined;
    };
    const message = await send('Ada@example.com', { name: 'Ada' });
    await deliver(h.ctx);
    expect(recorded).toMatchObject({ connectionId, messageIds: [message], outcome: null, idempotencyKey: null, requestHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(fake.accepted).toEqual([
      expect.objectContaining({ reference: message, from: { name: 'Harbour', address: 'hello@mail.example.com' }, to: { name: 'Ada', address: 'Ada@example.com' }, subject: 'Order A-1', headers: [], html: null }),
    ]);
    // EM-077, EM-222: no unsubscribe link, no address of the person in the record of the batch.
    expect(fake.accepted[0]!.text).not.toMatch(/\/e\/[up]\//);
    expect(JSON.stringify(recorded)).not.toMatch(/ada@/i);
    expect(await read(message)).toMatchObject({ state: 'accepted', connectionId, onTestConnection: false, attempts: 1, providerMessageId: expect.stringMatching(/^fake-/) });
    expect((await batchesOf(h.ctx, id))[0]).toMatchObject({ outcome: 'answered', resolveAt: null });
    await consistent();
  });

  it('gives a marketing message its two headers and links signed for its list, and a service message none (EM-041, EM-042)', async () => {
    const { senderId, domain } = await connectFake(h.ctx, id);
    const { listId } = await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 1);
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'service'), 1, { stream: 'service', prefix: 's', sendingId: 'cmp_2' });
    await deliver(h.ctx);
    const database = await databaseRow(h.ctx, id);
    const marketing = fake.accepted.find(({ to }) => to.address === 'p1@example.com')!;
    const [unsubscribe, post] = marketing.headers;
    expect(post).toEqual({ name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' });
    const [, token] = /^<http:\/\/inlet\.test\/e\/u\/([\w.-]+)>$/.exec(unsubscribe!.value)!;
    expect(databaseOfLinkToken(token!)).toBe(id);
    expect(readLinkToken(database, 'unsubscribe', token!)).toEqual({
      contactId: expect.stringMatching(/^ctc_/), addressHash: addressHash(database, { key: 'p1@example.com' }), listId, sendingId: 'cmp_1', messageId: marketing.reference, test: false,
    });
    // A token for one act performs no other.
    expect(readLinkToken(database, 'preferences', token!)).toBeNull();
    expect(readLinkToken({ ...database, signingSecret: 'another' }, 'unsubscribe', token!)).toBeNull();
    expect(marketing.html).toContain('/e/p/');
    const service = fake.accepted.find(({ to }) => to.address === 's1@example.com')!;
    expect(service.headers).toEqual([]);
    expect(service.html).toContain('/e/p/');
    expect(service.html).not.toContain('/e/u/');
  });

  describe('the last check (EM-228, EM-054)', () => {
    it('skips who left, paused, was suppressed or deleted between staging and sending, and says why', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id);
      const { listId } = await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 5);
      const contacts = await h.ctx.db.select().from(emailContacts).orderBy(emailContacts.addressNormalized);
      const at = (n: number) => contacts.find((one) => one.addressNormalized === `p${n}@example.com`)!;
      expect((await call('POST', `/lists/${listId}/subscriptions`, { contactId: at(1).id, state: 'unsubscribed' })).statusCode).toBe(200);
      await h.ctx.db.update(emailContacts).set({ marketingPausedUntil: new Date(Date.now() + 86_400_000) }).where(eq(emailContacts.id, at(2).id));
      expect((await call('POST', '/suppressions', { address: 'p3@example.com' })).statusCode).toBe(200);
      expect((await call('DELETE', `/contacts/${at(4).id}`)).statusCode).toBe(200);
      await deliver(h.ctx);
      expect(fake.accepted.map(({ to }) => to.address)).toEqual(['p5@example.com']);
      expect((await messagesOf(h.ctx, id)).map(({ state, stateReason }) => `${state} ${stateReason ?? ''}`.trim())).toEqual(['skipped not_subscribed', 'skipped marketing_paused', 'skipped suppressed', 'skipped contact_deleted', 'accepted']);
      await consistent();
    });

    it('settles an unsubscribe, a cancel and a pause that race the claim: the message left or it did not, never both', async () => {
      const { senderId, domain, connectionId } = await connectFake(h.ctx, id);
      const { listId } = await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 30);
      const contacts = await h.ctx.db.select().from(emailContacts);
      const receipts = await Promise.all(Array.from({ length: 20 }, (_, n) => send(`r${n}@example.com`)));
      const left = new Map<string, number>();
      const canceled = new Set<string>();
      const acts = [
        ...contacts.map((contact) => async () => {
          await call('POST', `/lists/${listId}/subscriptions`, { contactId: contact.id, state: 'unsubscribed' });
          left.set(contact.id, Date.now());
        }),
        ...receipts.map((message) => async () => {
          if ((await call('POST', `/messages/${message}/cancel`)).statusCode === 200) canceled.add(message);
        }),
      ];
      const delivering = deliver(h.ctx);
      await Promise.all(acts.map(async (act, n) => {
        await new Promise((resolve) => setTimeout(resolve, n % 40));
        await act();
      }));
      await delivering;
      await deliver(h.ctx);
      const rows = await messagesOf(h.ctx, id);
      const sent = fake.accepted.map(({ reference }) => reference);
      expect(new Set(sent).size).toBe(sent.length);
      for (const row of rows) {
        expect(['accepted', 'skipped', 'canceled']).toContain(row.state);
        expect(sent.includes(row.id), row.state).toBe(row.state === 'accepted');
        if (canceled.has(row.id)) expect(row.state).toBe('canceled');
        // EM-042: once an unsubscribe is answered, no attempt begins.
        if (row.state === 'accepted' && row.stream === 'marketing') expect(row.lastAttemptAt!.getTime()).toBeLessThanOrEqual(left.get(row.contactId!)!);
      }
      // Paused in the middle: nothing begins afterwards, and what waited is still there.
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 300, { prefix: 'q', sendingId: 'cmp_3' });
      const before = fake.calls.length;
      fake.latencyMs = 20;
      const again = deliver(h.ctx);
      await vi.waitFor(() => expect(fake.calls.length).toBeGreaterThan(before));
      expect((await call('POST', `/connections/${connectionId}/pause`)).json().state).toBe('paused');
      const pausedAt = Date.now();
      await again;
      expect(Math.max(...fake.calls.map(({ at }) => at)) - pausedAt).toBeLessThan(1_000);
      const states = await stateCounts(h.ctx, id);
      expect(states.queued).toBeGreaterThan(0);
      expect(states.sending ?? 0).toBe(0);
      await consistent();
    });

    it('follows a contact who moved while the message waited, and suppresses nothing by itself (EM-023)', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'service'), 1, { stream: 'service' });
      const [contact] = await h.ctx.db.select().from(emailContacts);
      expect((await call('PATCH', `/contacts/${contact!.id}`, { address: 'new@example.org' })).statusCode).toBe(200);
      await deliver(h.ctx);
      // And one that asks the new address to confirm the list with double opt-in.
      expect(fake.accepted.map(({ to }) => to.address)).toEqual(['new@example.org', 'new@example.org']);
      expect((await messagesOf(h.ctx, id)).find(({ stream }) => stream === 'service')).toMatchObject({ recipientDomain: 'example.org', state: 'accepted' });
      await consistent();
    });
  });

  describe('outcomes (EM-211, EM-223)', () => {
    it('marks what the provider will never take as failed, with its words', async () => {
      await connectFake(h.ctx, id);
      const message = await send('ada@example.com');
      fake.answer = ({ messages }) => every(messages, { outcome: 'rejected', diagnostic: 'The address is on a blocked domain' });
      await deliver(h.ctx);
      expect(await read(message)).toMatchObject({ state: 'failed', stateReason: 'rejected', diagnostic: 'The address is on a blocked domain' });
      await consistent();
    });

    it('delays a 429 and does not fail: backoff from 30 seconds, then the message leaves', async () => {
      await connectFake(h.ctx, id);
      const message = await send('ada@example.com');
      fake.answer = ({ messages }) => (fake.calls.length <= 3 ? every(messages, { outcome: 'retry', diagnostic: '429 Too many requests', afterMs: 1 }) : undefined);
      for (const least of [30_000, 30_000, 60_000]) {
        await deliver(h.ctx);
        const row = await read(message);
        expect(row).toMatchObject({ state: 'queued', waitReason: 'retry', diagnostic: '429 Too many requests', connectionId: null });
        expect(row.notBefore.getTime() - Date.now()).toBeGreaterThan(least - 5_000);
        expect((await call('GET', `/messages/${message}`)).json().waitingFor).toMatchObject({ reason: 'retry' });
        await later(3_600_000);
        await h.ctx.db.execute(sql`update email_messages set first_attempt_at = now()`);
      }
      await deliver(h.ctx);
      expect(await read(message)).toMatchObject({ state: 'accepted', attempts: 4 });
      await consistent();
    });

    it('gives up after twelve attempts, after a day, and after an hour for a critical message', async () => {
      await connectFake(h.ctx, id);
      fake.answer = ({ messages }) => every(messages, { outcome: 'retry', diagnostic: 'Busy' });
      const [twelve, day, critical] = [await send('a@example.com'), await send('b@example.com'), await send('c@example.com', { critical: true })];
      await h.ctx.db.execute(sql`update email_messages set attempts = 11, first_attempt_at = now() where id = ${twelve}`);
      await h.ctx.db.execute(sql`update email_messages set attempts = 3, first_attempt_at = now() - interval '24 hours' where id = ${day}`);
      await h.ctx.db.execute(sql`update email_messages set attempts = 3, first_attempt_at = now() - interval '1 hour' where id = ${critical}`);
      await deliver(h.ctx);
      for (const message of [twelve, day, critical]) expect(await read(message)).toMatchObject({ state: 'failed', stateReason: 'retries_exhausted' });
      await consistent();
    });

    it('sends a batch of 100 with one invalid address again message by message: 99 are accepted (section 6)', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id);
      fake.use(BATCHES_WITH_KEYS);
      await h.ctx.db.update(emailConnections).set({ capabilities: fake.capabilities }).where(eq(emailConnections.provider, 'fake'));
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 100);
      fake.answer = ({ messages }) => (messages.some(({ to }) => to.address === 'p42@example.com') ? every(messages, { outcome: 'rejected', diagnostic: 'Invalid `to` field' }) : undefined);
      await deliver(h.ctx);
      expect(fake.calls[0]!.messages).toHaveLength(100);
      expect(fake.calls.slice(1).every(({ messages }) => messages.length === 1)).toBe(true);
      expect(new Set(fake.calls.map(({ options }) => options.idempotencyKey)).size).toBe(101);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 99, failed: 1 });
      expect((await batchesOf(h.ctx, id))[0]!.outcome).toBe('split');
      await consistent();
    });

    it('pauses the connection when its quota is used up or its key revoked, and fails no message (section 6)', async () => {
      const { connectionId } = await connectFake(h.ctx, id);
      const message = await send('ada@example.com');
      const until = new Date(Date.now() + 3_600_000);
      fake.answer = ({ messages }) => every(messages, { outcome: 'pause', scope: 'connection', code: 'quota', diagnostic: 'Daily quota exceeded', until });
      await deliver(h.ctx);
      expect(await read(message)).toMatchObject({ state: 'queued', attempts: 0, firstAttemptAt: null });
      expect(await connection(connectionId)).toMatchObject({ state: 'paused', pausedBy: 'provider', pausedUntil: until, stateReasons: [{ code: 'quota', message: 'Daily quota exceeded' }] });
      expect((await call('GET', `/messages/${message}`)).json().waitingFor).toMatchObject({ reason: 'connection', until: until.toISOString() });
      // Another message is taken: the pause has an end. Nothing leaves meanwhile.
      await send('bob@example.com');
      await deliver(h.ctx);
      expect(fake.calls).toHaveLength(1);
      fake.answer = () => undefined;
      await later(3_600_000);
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 2 });
      expect((await connection(connectionId)).state).toBe('ready');

      fake.answer = ({ messages }) => every(messages, { outcome: 'pause', scope: 'connection', code: 'credential', diagnostic: 'The API key was revoked', until: null });
      const third = await send('eve@example.com');
      await deliver(h.ctx);
      expect((await read(third)).state).toBe('queued');
      const refused = await call('POST', '/messages', { to: 'x@example.com', content, values: { order: '1' } });
      expect([refused.statusCode, refused.json().error.code]).toEqual([409, 'connection_not_ready']);
      const incidents = await h.ctx.db.select().from(emailIncidents).orderBy(emailIncidents.openedAt);
      expect(incidents.map(({ kind, closedAt }) => [kind, closedAt !== null])).toEqual([['connection', true], ['connection', false]]);
      // A key put back is found by a check.
      fake.answer = () => undefined;
      expect((await call('POST', `/connections/${connectionId}/check`)).json().state).toBe('paused');
      await h.ctx.db.update(emailConnections).set({ lastCheckAt: null }).where(eq(emailConnections.id, connectionId));
      expect((await call('POST', `/connections/${connectionId}/check`)).json().state).toBe('ready');
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 3 });
      await consistent();
    });

    it('pauses one unverified domain and lets receipts from another go (section 6)', async () => {
      const { connectionId } = await connectFake(h.ctx, id);
      await h.ctx.db.execute(sql`insert into email_senders (id, email_database_id, label, from_name, from_address, from_domain) values ('snd_other', ${id}, 'Other', 'Other', 'a@other.example', 'other.example')`);
      fake.answer = ({ messages }) => (messages[0]!.from.address.endsWith('other.example') ? every(messages, { outcome: 'pause', scope: 'domain', code: 'unverified', diagnostic: 'other.example is not verified', until: null }) : undefined);
      const held = await send('a@example.com', { senderId: 'snd_other' });
      await deliver(h.ctx);
      const receipt = await send('b@example.com');
      const held2 = await send('c@example.com', { senderId: 'snd_other' });
      await deliver(h.ctx);
      expect([(await read(held)).state, (await read(receipt)).state, (await read(held2)).state]).toEqual(['queued', 'accepted', 'queued']);
      expect(fake.calls).toHaveLength(2);
      expect((await call('GET', `/messages/${held}`)).json().waitingFor).toEqual({ reason: 'domain', until: expect.any(String) });
      expect((await connection(connectionId)).state).toBe('ready');
      // An hour later one message tries, and the domain is back when it is accepted.
      fake.answer = () => undefined;
      await later(3_600_000);
      await deliver(h.ctx);
      expect((await read(held2)).state).toBe('accepted');
      expect((await h.ctx.db.select().from(emailDomains).where(eq(emailDomains.name, 'other.example')))[0]).toMatchObject({ pausedAt: null });
      expect((await h.ctx.db.select().from(emailIncidents)).map(({ kind, closedAt }) => [kind, closedAt !== null])).toEqual([['domain', true]]);
    });

    it('a minute without DNS leaves nothing unknown or failed, and everything leaves afterwards (section 6)', async () => {
      const { senderId, domain, connectionId } = await connectFake(h.ctx, id);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 400);
      fake.answer = ({ messages }) => every(messages, { outcome: 'retry', diagnostic: 'getaddrinfo ENOTFOUND', unreachable: true });
      await deliver(h.ctx);
      expect(await connection(connectionId)).toMatchObject({ state: 'paused', pausedBy: 'provider', stateReasons: [{ code: 'unreachable' }] });
      // Those under way when it began, and not four hundred.
      expect(fake.calls.length).toBeLessThanOrEqual(42);
      expect(await stateCounts(h.ctx, id)).toEqual({ queued: 400 });
      // Those that failed together are one outage: the first try comes after thirty seconds, whatever their number.
      expect(await connection(connectionId)).toMatchObject({ consecutiveFailures: 10 });
      // One at a time, less and less often.
      const failed = fake.calls.length;
      await later(31_000);
      await deliver(h.ctx);
      expect(fake.calls).toHaveLength(failed + 1);
      const { pausedUntil } = await connection(connectionId);
      expect(pausedUntil!.getTime() - Date.now()).toBeGreaterThan(50_000);
      fake.answer = () => undefined;
      await later(61_000);
      await deliver(h.ctx);
      expect(await connection(connectionId)).toMatchObject({ state: 'ready', consecutiveFailures: 0 });
      await later(3_600_000);
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 400 });
      expect(new Set(fake.accepted.map(({ reference }) => reference)).size).toBe(400);
      await consistent();
    });
  });

  describe('one message, or one connection, does not stop the others', () => {
    it('fails a message whose file is gone, and lets those claimed with it leave', async () => {
      await connectFake(h.ctx, id);
      const [broken, fine] = [await send('a@example.com'), await send('b@example.com')];
      await h.ctx.db.execute(sql`insert into email_attachments (id, email_database_id, message_id, position, filename, content_type, bytes, storage_key) values ('att_1', ${id}, ${broken}, 0, 'invoice.pdf', 'application/pdf', 1, 'test/none.pdf')`);
      await deliver(h.ctx);
      expect((await read(fine)).state).toBe('accepted');
      expect(await read(broken)).toMatchObject({ state: 'failed', stateReason: 'content_invalid', diagnostic: expect.stringContaining('invoice.pdf') });
      await consistent();
    });

    it('while object storage does not answer, only messages with files wait', async () => {
      await connectFake(h.ctx, id);
      await h.ctx.storage.putBound('test/a.txt', Buffer.from('x'), 'text/plain');
      const [withFile, fine] = [await send('a@example.com'), await send('b@example.com')];
      await h.ctx.db.execute(sql`insert into email_attachments (id, email_database_id, message_id, position, filename, content_type, bytes, storage_key) values ('att_1', ${id}, ${withFile}, 0, 'a.txt', 'text/plain', 1, 'test/a.txt')`);
      const storage = vi.spyOn(h.ctx.storage, 'get').mockRejectedValue(new Error('connect ECONNREFUSED'));
      await deliver(h.ctx);
      storage.mockRestore();
      expect([(await read(fine)).state, (await read(withFile)).state]).toEqual(['accepted', 'queued']);
      expect((await call('GET', `/messages/${withFile}`)).json().waitingFor).toMatchObject({ reason: 'retry', until: expect.any(String) });
      await later(61_000);
      await deliver(h.ctx);
      expect(fake.accepted.at(-1)!.attachments[0]!.content.toString()).toBe('x');
    });

    it('holds the files of a few messages at a time, however many wait (hub 9.3)', async () => {
      await connectFake(h.ctx, id, { capabilities: { ...fake.use(BATCHES_WITH_KEYS).capabilities } });
      await h.ctx.storage.putBound('test/big.pdf', Buffer.alloc(5_000_000, 1), 'application/pdf');
      const waiting = await Promise.all(Array.from({ length: 20 }, (_, n) => send(`a${n}@example.com`)));
      for (const message of waiting) await h.ctx.db.execute(sql`insert into email_attachments (id, email_database_id, message_id, position, filename, content_type, bytes, storage_key) values (${`att_${message}`}, ${id}, ${message}, 0, 'big.pdf', 'application/pdf', 5000000, 'test/big.pdf')`);
      const storage = vi.spyOn(h.ctx.storage, 'get');
      let first = 0;
      fake.answer = () => {
        first ||= storage.mock.calls.length;
        return undefined;
      };
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 20 });
      // Six of 5 MB are 30 MB, and no more are read until one of them has left.
      expect(first).toBe(6);
      storage.mockRestore();
    });

    it('hands a receipt over while the call of another is slow', async () => {
      await connectFake(h.ctx, id);
      fake.answer = async ({ messages }) => {
        if (messages[0]!.to.address === 'slow@example.com') await new Promise((resolve) => setTimeout(resolve, 3_000));
        return undefined;
      };
      const stop = startDelivery(h.ctx);
      try {
        await send('slow@example.com');
        await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
        // The lane has looked for more meanwhile, and waits for the answer.
        await new Promise((resolve) => setTimeout(resolve, 200));
        const asked = Date.now();
        await send('quick@example.com');
        await vi.waitFor(() => expect(fake.calls).toHaveLength(2), { timeout: 5_000 });
        expect(fake.calls[1]!.at - asked).toBeLessThan(1_500);
      } finally {
        await stop();
      }
    });

    it('keeps the answers written with one whose words PostgreSQL cannot store', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 10);
      fake.answer = ({ messages }) => (messages[0]!.to.address === 'p3@example.com' ? every(messages, { outcome: 'rejected', diagnostic: `No \u0000\ud800${'x'.repeat(5_000)}` }) : undefined);
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 9, failed: 1 });
    });

    it('gives a claim back at once when its attempt cannot be recorded', async () => {
      await connectFake(h.ctx, id);
      const message = await send('a@example.com');
      const transaction = h.ctx.db.transaction.bind(h.ctx.db);
      let n = 0;
      const failing = vi.spyOn(h.ctx.db, 'transaction').mockImplementation(((...args: Parameters<typeof transaction>) => ((n += 1) === 3 ? Promise.reject(new Error('deadlock detected')) : transaction(...args))) as never);
      await deliver(h.ctx);
      failing.mockRestore();
      expect(n).toBeGreaterThan(3);
      expect(await read(message)).toMatchObject({ state: 'accepted', attempts: 1 });
    });

    it('a connection whose credential nobody can open is paused, and its messages wait and are not in doubt (FD-035)', async () => {
      const { connectionId } = await connectFake(h.ctx, id);
      const { credentialEncrypted } = await connection(connectionId);
      const message = await send('a@example.com');
      await h.ctx.db.update(emailConnections).set({ credentialEncrypted: 'v1.deadbeef.AAAA.BBBB' }).where(eq(emailConnections.id, connectionId));
      await deliver(h.ctx);
      expect(await read(message)).toMatchObject({ state: 'queued', attempts: 0 });
      expect(await connection(connectionId)).toMatchObject({ state: 'paused', pausedBy: 'provider', stateReasons: [{ code: 'credential_unreadable' }] });
      // The earlier key is put back, which a check finds.
      await h.ctx.db.update(emailConnections).set({ credentialEncrypted, lastCheckAt: null }).where(eq(emailConnections.id, connectionId));
      expect((await call('POST', `/connections/${connectionId}/check`)).json().state).toBe('ready');
      await deliver(h.ctx);
      expect((await read(message)).state).toBe('accepted');
    });
  });

  describe('a call nobody answered (EM-224)', () => {
    const lost = { outcome: 'unknown', diagnostic: 'socket hang up' } as const;

    it('with a key, repeats the same request under the same key and sends nothing twice', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id, { capabilities: { ...fake.use(BATCHES_WITH_KEYS).capabilities } });
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 50);
      // The provider took them, and its answer was lost.
      fake.answer = (one) => {
        if (fake.calls.length > 1) return undefined;
        fake.accept(one);
        return every(one.messages, lost);
      };
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ unknown: 50 });
      expect((await batchesOf(h.ctx, id))[0]).toMatchObject({ outcome: 'unknown', resolveAt: expect.any(Date) });
      // Within fifteen minutes consent is not asked again: the first attempt may have reached them.
      await call('POST', '/suppressions', { address: 'p7@example.com' });
      await later(31_000);
      await deliver(h.ctx);
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[1]!.options.idempotencyKey).toBe(fake.calls[0]!.options.idempotencyKey);
      expect(fake.calls[1]!.messages).toEqual(fake.calls[0]!.messages);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 50 });
      expect(fake.accepted).toHaveLength(50);
      expect(await batchesOf(h.ctx, id)).toEqual([expect.objectContaining({ outcome: 'answered', attempts: 2, resolveAt: null })]);
      await consistent();
    });

    it('with a key, after fifteen minutes repeats only when every member may still be written to', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id, { capabilities: { ...fake.use(BATCHES_WITH_KEYS).capabilities } });
      const version = await marketingVersion(h.ctx, id, senderId);
      await stageBulk(h.ctx, id, domain, version, 3);
      fake.answer = ({ messages }) => every(messages, lost);
      await deliver(h.ctx);
      await later(16 * 60_000);
      await deliver(h.ctx);
      expect(fake.calls).toHaveLength(2);
      await call('POST', '/suppressions', { address: 'p2@example.com' });
      await later(16 * 60_000);
      await deliver(h.ctx);
      // As one without a key from now on: never again, not under this key nor another.
      expect(fake.calls).toHaveLength(2);
      expect((await batchesOf(h.ctx, id))[0]).toMatchObject({ idempotencyKey: null, outcome: 'unknown' });
      await later(3_600_000);
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ unknown: 3 });
      expect((await batchesOf(h.ctx, id))[0]!.resolveAt).toBeNull();
    });

    it('is not sent again after a renderer update, an erased member, a day, or a key used with another body', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id, { capabilities: { ...fake.use(BATCHES_WITH_KEYS).capabilities } });
      const version = await marketingVersion(h.ctx, id, senderId);
      fake.answer = ({ messages }) => every(messages, lost);
      const cases: [string, () => Promise<unknown>, number][] = [
        ['renderer', () => h.ctx.db.execute(sql`update email_send_batches set request = jsonb_set(request, '{renderer}', '0')`), 31_000],
        ['erased', async () => call('DELETE', `/contacts/${(await h.ctx.db.select().from(emailContacts).where(eq(emailContacts.addressNormalized, 'erased1@example.com')))[0]!.id}`), 31_000],
        ['day', async () => undefined, 24 * 3_600_000],
      ];
      for (const [prefix, happens, ms] of cases) {
        await stageBulk(h.ctx, id, domain, version, 2, { prefix, sendingId: `cmp_${prefix}` });
        await h.ctx.db.update(emailConnections).set({ consecutiveFailures: 0 });
        await deliver(h.ctx);
        const calls = fake.calls.length;
        await happens();
        await later(ms);
        await deliver(h.ctx);
        expect(fake.calls.length, prefix).toBe(calls);
      }
      // The provider says the key was used with another body: nothing more is sent under it.
      await stageBulk(h.ctx, id, domain, version, 2, { prefix: 'used', sendingId: 'cmp_used' });
      fake.answer = ({ messages }) => every(messages, { ...lost, keyUsed: true });
      await deliver(h.ctx);
      const calls = fake.calls.length;
      await later(31_000);
      await deliver(h.ctx);
      expect(fake.calls.length).toBe(calls);
      expect((await stateCounts(h.ctx, id)).unknown).toBe(8);
      await consistent();
    });

    it('a repeat that is told to wait stays in doubt: it never becomes a new request', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id, { capabilities: { ...fake.use(BATCHES_WITH_KEYS).capabilities } });
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 2);
      const answers = [lost, { outcome: 'retry', diagnostic: 'The first request is still running' }, { outcome: 'pause', scope: 'connection', code: 'quota', diagnostic: 'Quota', until: new Date(Date.now() + 1_000) }] as const;
      fake.answer = ({ messages }) => (answers[fake.calls.length - 1] ? every(messages, answers[fake.calls.length - 1]!) : undefined);
      for (let n = 0; n < 5; n += 1) {
        await deliver(h.ctx);
        await later(300_000);
      }
      expect(new Set(fake.calls.map(({ options }) => options.idempotencyKey)).size).toBe(1);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 2 });
      expect(fake.accepted).toHaveLength(2);
    });

    it('without a key, waits an hour for an event and never sends marketing again; a critical message goes once more after five minutes', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 2);
      const [plain, critical] = [await send('plain@example.com'), await send('critical@example.com', { critical: true })];
      fake.answer = ({ messages }) => every(messages, lost);
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ unknown: 4 });
      await later(4 * 60_000);
      await deliver(h.ctx);
      expect(fake.calls).toHaveLength(4);
      await later(61_000);
      await deliver(h.ctx);
      expect(fake.calls.map(({ messages }) => messages[0]!.reference).filter((reference) => reference === critical)).toHaveLength(2);
      for (let n = 0; n < 4; n += 1) {
        await later(30 * 60_000);
        await deliver(h.ctx);
      }
      expect(fake.calls).toHaveLength(5);
      expect(await stateCounts(h.ctx, id)).toEqual({ unknown: 4 });
      expect((await batchesOf(h.ctx, id)).every(({ resolveAt }) => resolveAt === null)).toBe(true);
      expect(await read(plain)).toMatchObject({ attempts: 1 });
      expect(await read(critical)).toMatchObject({ attempts: 2, repeatedAt: expect.any(Date) });
      await consistent();
    });

    it('a critical message refused before its second attempt stays in doubt: its first may have arrived', async () => {
      const { connectionId } = await connectFake(h.ctx, id);
      const [refused, gone, canceled] = [await send('ada@example.com', { critical: true }), await send('bob@example.com', { critical: true }), await send('eve@example.com', { critical: true })];
      fake.answer = ({ messages }) => every(messages, lost);
      await deliver(h.ctx);
      await contactTransaction(h.ctx, async (tx) => suppressAddress(tx, await databaseRow(h.ctx, id), { address: { address: 'ada@example.com', key: 'ada@example.com' }, reason: 'hard_bounce', source: 'bounce' }));
      await call('POST', `/connections/${connectionId}/pause`);
      await later(5 * 60_000 + 1_000);
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ queued: 3 });
      expect((await call('POST', `/messages/${canceled}/cancel`)).statusCode).toBe(409);
      await h.ctx.db.execute(sql`update email_messages set content_removed_at = now(), inline_content = null, values = null where id = ${gone}`);
      await call('POST', `/connections/${connectionId}/resume`);
      await deliver(h.ctx);
      expect(fake.calls.slice(3).map(({ messages }) => messages[0]!.reference)).toEqual([canceled]);
      expect((await read(refused)).state).toBe('unknown');
      await consistent();
    });

    it('returns a claim whose worker died to the queue, and puts an attempt in doubt', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 2);
      const [first, second] = await messagesOf(h.ctx, id);
      await h.ctx.db.execute(sql`update email_messages set state = 'sending', lease_expires_at = now() - interval '1 second' where id = ${first!.id}`);
      await h.ctx.db.execute(sql`insert into email_send_batches (id, email_database_id, connection_id, message_ids, request, request_hash) select 'ebt_x', ${id}, id, ${sql.param([second!.id])}::text[], '{}', 'h' from email_connections where provider = 'fake'`);
      await h.ctx.db.execute(sql`update email_messages set state = 'sending', batch_id = 'ebt_x', batch_position = 0, attempts = 1, first_attempt_at = now(), last_attempt_at = now(), lease_expires_at = now() - interval '1 second' where id = ${second!.id}`);
      await deliver(h.ctx);
      expect(fake.accepted.map(({ reference }) => reference)).toEqual([first!.id]);
      expect(await read(second!.id)).toMatchObject({ state: 'unknown' });
      await consistent();
    });
  });

  describe('order, pace and quota (EM-227)', () => {
    const paced = async (change: Parameters<FakeProvider['use']>[0]) => connectFake(h.ctx, id, { capabilities: { ...fake.use(change).capabilities } });

    it('takes critical, then transactional, then service, then marketing', async () => {
      const { senderId, domain } = await paced({ rate: { messages: 50, calls: null } });
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 5);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'service'), 5, { stream: 'service', prefix: 's', sendingId: 'cmp_2' });
      await send('t@example.com');
      await send('c@example.com', { critical: true });
      await deliver(h.ctx);
      const order = fake.accepted.map(({ to }) => to.address[0]);
      expect(order.indexOf('c')).toBeLessThan(order.indexOf('t'));
      expect(order.lastIndexOf('s')).toBeLessThan(order.indexOf('p'));
    });

    it('keeps to the rate of the record', async () => {
      const { senderId, domain } = await paced({ rate: { messages: 40, calls: null } });
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 60);
      const began = Date.now();
      await deliver(h.ctx);
      const seconds = (Date.now() - began) / 1000;
      // 36 a second for bulk, after a first quarter of a second’s worth.
      expect(fake.accepted).toHaveLength(60);
      expect(seconds).toBeGreaterThan(1.1);
      expect(seconds).toBeLessThan(6);
    });

    it('keeps a tenth of the daily quota for transactional messages, then waits for the renewal', async () => {
      const { senderId, domain, connectionId } = await paced({ daily: { messages: 10, window: 'utc_day' } });
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 12);
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 9, queued: 3 });
      const waiting = (await messagesOf(h.ctx, id)).at(-1)!;
      expect((await call('GET', `/messages/${waiting.id}`)).json().waitingFor).toMatchObject({ reason: 'quota' });
      const receipt = await send('ada@example.com');
      await deliver(h.ctx);
      expect((await read(receipt)).state).toBe('accepted');
      const late = await send('bob@example.com');
      await deliver(h.ctx);
      expect((await read(late)).state).toBe('queued');
      const midnight = new Date();
      midnight.setUTCHours(24, 0, 0, 0);
      expect(await connection(connectionId)).toMatchObject({ state: 'paused', pausedBy: 'provider', pausedUntil: midnight, usageCount: 10, stateReasons: [{ code: 'quota_used' }] });
      await h.ctx.db.update(emailConnections).set({ usageDay: '2020-01-01', pausedUntil: new Date(Date.now() - 1) }).where(eq(emailConnections.id, connectionId));
      await deliver(h.ctx);
      expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 14 });
    });
  });

  it('tries one message at a time after an outage, over both lanes (EM-224)', async () => {
    const { senderId, domain, connectionId } = await connectFake(h.ctx, id);
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 20);
    await Promise.all(Array.from({ length: 15 }, (_, n) => send(`t${n}@example.com`)));
    let [now, most] = [0, 0];
    fake.answer = async ({ messages }) => {
      most = Math.max(most, (now += 1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      now -= 1;
      return every(messages, { outcome: 'retry', diagnostic: 'ENOTFOUND', unreachable: true });
    };
    await deliver(h.ctx);
    expect((await connection(connectionId)).state).toBe('paused');
    const before = fake.calls.length;
    most = 0;
    await later(31_000);
    await deliver(h.ctx);
    expect([most, fake.calls.length - before]).toEqual([1, 1]);
  });

  it('counts in the quota what the provider took, and not what it sent back (EM-227)', async () => {
    const { senderId, domain, connectionId } = await connectFake(h.ctx, id, { capabilities: { ...fake.use({ daily: { messages: 20, window: 'utc_day' } }).capabilities } });
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 5);
    fake.answer = ({ messages }) => every(messages, { outcome: 'retry', diagnostic: '429', afterMs: 1 });
    for (let n = 0; n < 4; n += 1) {
      await deliver(h.ctx);
      await later(3_600_000);
      await h.ctx.db.execute(sql`update email_messages set first_attempt_at = now()`);
    }
    expect(fake.calls).toHaveLength(20);
    fake.answer = () => undefined;
    await deliver(h.ctx);
    expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 5 });
    expect((await connection(connectionId)).usageCount).toBe(5);
  });

  it('does not call a quota used up while calls that may come back are under way', async () => {
    const { connectionId } = await connectFake(h.ctx, id, { capabilities: { ...fake.use({ daily: { messages: 4, window: 'utc_day' } }).capabilities } });
    await Promise.all(Array.from({ length: 4 }, (_, n) => send(`t${n}@example.com`)));
    fake.latencyMs = 100;
    fake.answer = ({ messages }) => (fake.calls.length <= 4 ? every(messages, { outcome: 'retry', diagnostic: '429', afterMs: 1 }) : undefined);
    await deliver(h.ctx);
    expect(await connection(connectionId)).toMatchObject({ state: 'ready', usageCount: 0 });
    await later(61_000);
    await deliver(h.ctx);
    expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 4 });
  });

  it('announces a quota of any 24 hours once, for as long as a check finds it used up (EM-121, EM-227)', async () => {
    const { connectionId } = await connectFake(h.ctx, id, { capabilities: { ...fake.use({ daily: { messages: 3, window: 'rolling' } }).capabilities } });
    for (let n = 0; n < 5; n += 1) await send(`t${n}@example.com`);
    const quarter = async (used: number) => {
      fake.check = () => ({ state: 'ready', reasons: [], capabilities: fake.capabilities, usage: { messages: used } });
      await later(16 * 60_000);
      await deliver(h.ctx);
      await checkDueConnections(h.ctx);
    };
    await h.ctx.db.execute(sql`update email_connections set next_check_at = now() + interval '15 minutes'`);
    await deliver(h.ctx);
    for (let n = 0; n < 4; n += 1) await quarter(3);
    expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 3, queued: 2 });
    expect(await connection(connectionId)).toMatchObject({ state: 'paused', stateReasons: [{ code: 'quota_used' }] });
    expect(await h.ctx.db.$count(emailIncidents)).toBe(1);
    for (let n = 0; n < 2; n += 1) await quarter(0);
    expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 5 });
    expect((await h.ctx.db.select().from(emailIncidents)).map(({ closedAt }) => closedAt !== null)).toEqual([true]);
  });

  it('one message tries a domain whose pause has ended, and the others wait for its answer (EM-211)', async () => {
    const { senderId, domain } = await connectFake(h.ctx, id);
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 60);
    fake.answer = ({ messages }) => every(messages, { outcome: 'pause', scope: 'domain', code: 'unverified', diagnostic: 'Not verified', until: null });
    await deliver(h.ctx);
    const before = fake.calls.length;
    for (let n = 0; n < 3; n += 1) {
      await later(3_600_000);
      await deliver(h.ctx);
    }
    expect(fake.calls.length - before).toBe(3);
    fake.answer = () => undefined;
    await later(3_600_000);
    await deliver(h.ctx);
    expect(await stateCounts(h.ctx, id)).toEqual({ accepted: 60 });
  });

  it('refuses marketing and service on a connection that tracks or hears no event, and holds what waits (EM-203, EM-215)', async () => {
    const { senderId, domain, connectionId } = await connectFake(h.ctx, id, { streams: ['transactional'], capabilities: { ...fake.use({ tracking: { control: 'domain', state: 'on' } }).capabilities } });
    const refused = await call('PUT', '/streams/marketing', { connectionId, defaultSenderId: senderId });
    expect([refused.statusCode, refused.json().error.code]).toEqual([409, 'connection_not_ready']);
    expect(refused.json().error.details[0].code).toBe('provider_tracking');
    await h.ctx.db.execute(sql`update email_stream_assignments set connection_id = ${connectionId}, default_sender_id = ${senderId} where stream = 'marketing'`);
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 2);
    const receipt = await send('ada@example.com');
    await deliver(h.ctx);
    expect((await read(receipt)).state).toBe('accepted');
    expect((await stateCounts(h.ctx, id)).queued).toBe(2);
    // And the log does not say that it is their turn.
    expect((await call('GET', `/messages/${(await messagesOf(h.ctx, id)).find(({ stream }) => stream === 'marketing')!.id}`)).json().waitingFor).toEqual({ reason: 'connection', until: null });
  });

  it('stops in order: calls under way are answered and written, the rest stays queued, nothing is unknown (section 6)', async () => {
    const { senderId, domain } = await connectFake(h.ctx, id);
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 500);
    fake.latencyMs = 40;
    const stop = startDelivery(h.ctx);
    await vi.waitFor(() => expect(fake.calls.length).toBeGreaterThan(20), { timeout: 5_000 });
    await stop();
    const states = await stateCounts(h.ctx, id);
    expect(states.accepted).toBe(fake.accepted.length);
    expect(Object.keys(states).sort()).toEqual(['accepted', 'queued']);
    await consistent();
  });

  it('sends nothing of a deleted database, whose rows are still there', async () => {
    const { senderId, domain } = await connectFake(h.ctx, id);
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 3, { state: 'queued' });
    await h.ctx.db.execute(sql`update email_messages set state = 'canceled' where place = 3`);
    await h.ctx.db.execute(sql`delete from email_databases where id = ${id}`);
    await deliver(h.ctx);
    expect(fake.calls).toHaveLength(0);
  });

  it('counts by language, domain, sender and label, and bounds the names of a sending (EM-100)', async () => {
    await connectFake(h.ctx, id);
    for (const [to, labels] of [['a@gmail.com', ['receipt', 'eu']], ['b@gmail.com', ['receipt']], ['c@one.example', []]] as const) await send(to, { labels });
    await deliver(h.ctx);
    const rows = await h.ctx.db.execute<{ dimension: string; value: string; accepted: number }>(sql`select dimension, value, sum(accepted)::int as accepted from email_counters group by 1, 2 order by 1, 2`);
    expect(rows.rows).toEqual([
      { dimension: 'domain', value: 'gmail.com', accepted: 2 }, { dimension: 'domain', value: 'one.example', accepted: 1 },
      { dimension: 'label', value: 'eu', accepted: 1 }, { dimension: 'label', value: 'receipt', accepted: 2 },
      { dimension: 'language', value: 'en', accepted: 3 }, { dimension: 'sender_domain', value: 'mail.example.com', accepted: 3 }, { dimension: 'total', value: '', accepted: 3 },
    ]);
    expect((await call('GET', '/labels')).json().labels).toEqual([{ label: 'receipt', messages: 2 }, { label: 'eu', messages: 1 }]);
    await h.ctx.db.transaction(async (tx) => {
      const { moveCounters } = await import('../../src/services/email/counters.js');
      const [message] = await messagesOf(h.ctx, id);
      await moveCounters(tx, Array.from({ length: 300 }, (_, n) => ({ before: null, after: { ...message!, sendingId: 'tpl_big', labels: [`order-${n}`], recipientDomain: `d${n}.example` } })));
    });
    const bounded = await h.ctx.db.execute<{ dimension: string; names: number; n: number }>(sql`select dimension, count(distinct value)::int as names, sum(accepted)::int as n from email_counters where sending_id = 'tpl_big' group by 1 order by 1`);
    expect(bounded.rows.filter(({ dimension }) => dimension === 'domain' || dimension === 'label')).toEqual([{ dimension: 'domain', names: 101, n: 300 }, // The database has 200 names for its labels, and the two above are among them.
      { dimension: 'label', names: 199, n: 300 }]);
  });

  it('remembers when a contact was last written to, except by the test connection (EM-010, EM-202)', async () => {
    await call('POST', '/contacts', { address: 'ada@example.com' });
    await send('ada@example.com');
    await deliver(h.ctx);
    expect((await h.ctx.db.select().from(emailContacts))[0]!.lastMessageAt).toBeNull();
    await connectFake(h.ctx, id);
    await send('ada@example.com');
    await deliver(h.ctx);
    expect((await h.ctx.db.select().from(emailContacts))[0]!.lastMessageAt).toBeInstanceOf(Date);
  });

  it('a message suppressed after its claim and before its attempt is skipped', async () => {
    await connectFake(h.ctx, id);
    const message = await send('ada@example.com');
    const delivery = new Delivery(h.ctx);
    // The suppression commits while the message is being rendered.
    const original = h.ctx.storage.get;
    const files = vi.spyOn(h.ctx.storage, 'get').mockImplementation(async (key) => {
      await contactTransaction(h.ctx, async (tx) => suppressAddress(tx, await databaseRow(h.ctx, id), { address: { address: 'ada@example.com', key: 'ada@example.com' }, reason: 'complaint', source: 'complaint' }));
      return original.call(h.ctx.storage, key);
    });
    await h.ctx.storage.putBound('test/a.txt', Buffer.from('x'), 'text/plain');
    await h.ctx.db.execute(sql`insert into email_attachments (id, email_database_id, message_id, position, filename, content_type, bytes, storage_key) values ('att_1', ${id}, ${message}, 0, 'a.txt', 'text/plain', 1, 'test/a.txt')`);
    await delivery.drain();
    files.mockRestore();
    expect(fake.calls).toHaveLength(0);
    expect(await read(message)).toMatchObject({ state: 'skipped', stateReason: 'suppressed' });
  });
});
