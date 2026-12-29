import { eq, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { notificationDeliveries, supportActivity, supportConversations, supportWebhookDeliveries, supportWebhookEndpoints } from '../../src/db/schema.js';
import { runNotificationBatch } from '../../src/services/notifications.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import { beginHold, releaseHold } from '../../src/services/email/hold.js';
import { registerContentSource } from '../../src/services/email/outgoing.js';
import { claimSql, forgetOldDeliveries, WebhookSender, webhookTimings } from '../../src/services/email/webhook-sender.js';
import { solveSilent } from '../../src/services/support/changes.js';
import { carryNews, missedNews } from '../../src/services/support/delivery-news.js';
import { beginSupportHold, releaseSupportHold } from '../../src/services/support/hold.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { supportSource } from '../../src/services/support/support-mail.js';
import { queueSupportEvents } from '../../src/services/support/webhook-events.js';
import { SUPPORT_WEBHOOKS } from '../../src/services/support/webhooks.js';
import { asAdmin, createCredential, createDatabase, createIntent, errorCode, finalize, publish, saveDraft, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { findPerson } from '../setup/find-person.js';
import { createHarness, ids, referenceAnswers, referenceDefinition, type Harness } from '../setup/harness.js';
import { deliver, settleEvents } from '../setup/mail.js';
import { fakeEvents } from '../setup/mail-events.js';
import { addMember, message, setupSupport, type Member, type SupportSetup } from '../setup/support.js';
import { setupMail, type MailSetup } from '../setup/support-mail.js';
import { Receiver, verify } from '../setup/webhook-receiver.js';

/** The outbound webhooks of a support database (Customer Support SU-133, Foundations FD-034), against a program that receives them. */
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

describe('the webhooks of a support database', () => {
  let h: Harness;
  let s: SupportSetup;
  let lea: Member;
  const near = new Receiver();
  const far = new Receiver();
  const times = { ...webhookTimings };

  beforeAll(async () => {
    await Promise.all([near.start(), far.start()]);
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_WEBHOOK_ORIGINS: `${near.origin},${far.origin}`, INLET_SLACK_WEBHOOK_ORIGINS: near.origin });
  });
  afterAll(async () => {
    await h.close();
    await Promise.all([near.stop(), far.stop()]);
  });
  beforeEach(async () => {
    Object.assign(webhookTimings, times, { timeoutMs: 2_000, restMs: 0 });
    h.ctx.now = Date.now;
    await h.reset();
    near.reset();
    far.reset();
    s = await setupSupport(h);
    lea = await addMember(h, s, 'lea');
  });

  const call = (method: Method, path: string, body?: unknown) => asAdmin(h, method, `${s.base}${path}`, body);
  const ok = async (answer: PromiseLike<{ statusCode: number; body: string }>) => {
    const { statusCode, body } = await answer;
    if (statusCode >= 300) throw new Error(`${statusCode} ${body}`);
    return body === '' ? null : JSON.parse(body);
  };
  const webhook = (more: object = {}): Promise<{ id: string; secret: string }> => ok(call('POST', '/webhooks', { name: 'Tracker', url: `${near.origin}/tracker`, events: ['*'], ...more }));
  const send = (ctx = h.ctx) => new WebhookSender(ctx, SUPPORT_WEBHOOKS).drain();
  const rows = () => h.ctx.db.select().from(supportWebhookDeliveries).orderBy(supportWebhookDeliveries.createdAt);
  /** What was queued since the last look, in an order of its own: that of a transaction is not promised. */
  const news = async () => {
    const all = await rows();
    await h.ctx.db.delete(supportWebhookDeliveries);
    return all.map(({ event, data }) => ({ event, ...data }) as Record<string, unknown> & { event: string }).sort((a, b) => a.event.localeCompare(b.event));
  };
  const names = async () => (await news()).map(({ event }) => event);
  const row = async (id: string) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, id)))[0]!;
  const reply = async (id: string, markdown = 'It is **fixed**', more: object = {}): Promise<string> => (await ok(lea.call('POST', `/conversations/${id}/replies`, { markdown, lastSeen: (await row(id)).lastPosition, ...more }))).id;
  const undo = (id: string, entryId: string) => ok(lea.call('POST', `/conversations/${id}/replies/${entryId}/undo`));
  const release = () => releaseDueReplies(h.ctx, Date.now() + 11_000);
  const change = (id: string, body: object) => ok(lea.call('PATCH', `/conversations/${id}`, body));
  const open = async (text = 'It crashes', over: Record<string, unknown> = {}) => {
    const { conversation, entry, participantSecret } = await s.openAs({}, message(text, over));
    return { id: conversation.id, entryId: entry.id, proof: { secret: participantSecret! } };
  };

  describe('what is told', () => {
    it('sends each event once, signed, in the transaction that recorded it', async () => {
      const { secret } = await webhook();
      const { id, entryId, proof } = await open('It crashes', { email: 'Ada@Example.com', userId: 'user-1' });
      const said = await ok(s.client('POST', `/conversations/${id}/messages`, message('Still there?'), proof));
      const answer = await reply(id, 'It is **fixed**', { then: 'solve' });
      await change(id, { tags: { add: ['billing', 'vip'] } });
      expect((await rows()).map(({ event }) => event).sort()).toEqual(['conversation.opened', 'conversation.tagged', 'message.received']);
      await release();
      await release();
      await send();

      const got = near.received.map(({ body }) => body);
      const number = (await row(id)).number;
      const about = { conversationId: id, number, address: 'Ada@example.com', addressVerified: false, userId: 'user-1', userIdVerified: false };
      const of = (event: string) => got.filter((one) => one.event === event).map(({ data }) => data);
      expect(of('conversation.opened')).toEqual([{ ...about, state: 'new', entryId, text: 'It crashes', senderVerified: null, fromRequester: true }]);
      expect(of('message.received')).toEqual([{ ...about, state: 'new', entryId: said.entry.id, text: 'Still there?', senderVerified: null, fromRequester: true }]);
      expect(of('conversation.tagged')).toEqual([{ ...about, state: 'new', added: expect.arrayContaining([{ id: expect.stringMatching(/^tag_/), name: 'billing' }, { id: expect.stringMatching(/^tag_/), name: 'vip' }]), removed: [] }]);
      expect(of('reply.sent')).toEqual([{ ...about, state: 'solved', entryId: answer, text: 'It is fixed' }]);
      expect(of('conversation.state_changed')).toEqual([{ ...about, state: 'solved', previousState: 'new', mergedInto: null }]);
      expect(of('conversation.assigned')).toEqual([{ ...about, state: 'solved', assigneeId: lea.id, previousAssigneeId: null }]);
      expect(got).toHaveLength(6);
      for (const { headers, raw, body } of near.received) {
        expect(verify(secret, headers, raw)).toBe(true);
        expect(Object.keys(body)).toEqual(['id', 'event', 'occurredAt', 'databaseId', 'data']);
        expect(body).toMatchObject({ id: headers['inlet-webhook-id'], databaseId: s.databaseId });
      }
      expect(new Set(got.map(({ id: one }) => one)).size).toBe(6);

      // Rolled back, nothing was.
      await expect(s.asTeam(id, { databaseId: s.databaseId, kind: 'user', id: 'x' }, async (tx) => {
        await queueSupportEvents(tx, s.databaseId, [{ event: 'conversation.rated', conversationId: id, answer: 'yes' }]);
        throw new Error('undone');
      })).rejects.toThrow('undone');
      expect(await h.ctx.db.$count(supportWebhookDeliveries)).toBe(6);
      await h.ctx.db.transaction((tx) => queueSupportEvents(tx, s.databaseId, [{ event: 'conversation.rated', conversationId: id, answer: 'yes' }]));
      expect((await news()).find(({ event }) => event === 'conversation.rated')).toMatchObject({ conversationId: id, answer: 'yes' });
    });

    it('sends each endpoint only what it asked for, and nothing of another support database', async () => {
      await webhook({ url: `${near.origin}/opened`, events: ['conversation.opened'] });
      await webhook({ url: `${near.origin}/state`, events: ['conversation.state_changed', 'reply.sent'] });
      const other = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Other' })).json().id;
      await ok(asAdmin(h, 'POST', `/v1/support-databases/${other}/webhooks`, { name: 'Other', url: `${near.origin}/other`, events: ['*'] }));
      const { id } = await open();
      await change(id, { state: 'open', assigneeId: lea.id, tags: { add: ['x'] } });
      await send();
      expect(near.received.map(({ path, body }) => [path, body.event]).sort()).toEqual([['/opened', 'conversation.opened'], ['/state', 'conversation.state_changed']]);
    });

    it('carries the text and never a note, a name, or the address of a member', async () => {
      await webhook();
      const token = await s.token('user-7', { email: 'ada@example.com', name: 'Augusta' });
      const id = (await s.openAs({ token }, message('zanzibar', { subject: 'A subject' }))).conversation.id;
      await ok(lea.call('POST', `/conversations/${id}/notes`, { markdown: 'a secret note', mentions: [lea.id] }));
      await reply(id);
      await release();
      const all = await rows();
      expect(all[0]!.data).toMatchObject({ text: 'zanzibar', address: 'ada@example.com', addressVerified: false, userId: 'user-7', userIdVerified: true });
      expect(JSON.stringify(all)).not.toMatch(/secret note|Augusta|lea@|admin@|A subject/);
    });

    it('tells what a reply does once it leaves, and nothing of one that is taken back', async () => {
      const { id, proof } = await open();
      await webhook();
      const first = await reply(id, 'One', { then: 'solve' });
      expect(await news()).toEqual([]);
      await undo(id, first);
      expect(await news()).toEqual([]);

      // Between a reply and its ten seconds, what others do is told from what is known.
      await reply(id, 'Two', { then: 'solve' });
      await ok(s.client('POST', `/conversations/${id}/messages`, message('Not yet'), proof));
      expect(await news()).toMatchObject([{ event: 'conversation.state_changed', previousState: 'new', state: 'open' }, { event: 'message.received', state: 'open' }]);
      await release();
      expect(await news()).toMatchObject([{ event: 'conversation.assigned', assigneeId: lea.id }, { event: 'reply.sent', state: 'open' }]);

      // Of two on their way, the first is taken back: the second did it all.
      const [a] = [await reply(id, 'Three'), await reply(id, 'Four')];
      await undo(id, a);
      await release();
      expect((await news()).map(({ event, previousState, state }) => [event, previousState, state])).toEqual([['conversation.state_changed', 'open', 'waiting'], ['reply.sent', undefined, 'waiting']]);

      // Somebody solves it while the reply is on its way: told once, by whoever it is.
      await change(id, { state: 'open' });
      await reply(id, 'Five');
      await news();
      await change(id, { state: 'solved' });
      expect(await news()).toMatchObject([{ event: 'conversation.state_changed', previousState: 'open', state: 'solved' }]);
      await release();
      expect(await names()).toEqual(['reply.sent']);
    });

    it('tells of a conversation the team opened once its reply leaves', async () => {
      await webhook();
      const start = (): Promise<{ conversationId: string; entryId: string }> => ok(lea.call('POST', '/conversations', { from: 'team', userId: 'user-5', subject: 'Hello', markdown: 'Your invoice' }));
      const gone = await start();
      await change(gone.conversationId, { tags: { add: ['x'] } });
      await undo(gone.conversationId, gone.entryId);
      expect(await news()).toEqual([]);
      const { conversationId, entryId } = await start();
      await release();
      expect(await news()).toMatchObject([
        { event: 'conversation.assigned', assigneeId: lea.id },
        { event: 'conversation.opened', conversationId, text: null, entryId: null, userId: 'user-5', userIdVerified: true, state: 'waiting' },
        { event: 'reply.sent', conversationId, entryId, text: 'Your invoice' },
      ]);
    });

    it('says nothing of a filtered conversation, and that it opened when it is brought back', async () => {
      await webhook();
      const { id, proof } = await open('Held');
      await news();
      // As one that is held when it opens (SU-041).
      await h.ctx.db.update(supportConversations).set({ filteredReason: 'held', filteredAt: (await row(id)).createdAt }).where(eq(supportConversations.id, id));
      await ok(s.client('POST', `/conversations/${id}/messages`, message('Hello?'), proof));
      await change(id, { state: 'open', assigneeId: lea.id, tags: { add: ['x'] } });
      expect(await news()).toEqual([]);
      await ok(lea.call('POST', `/conversations/${id}/restore`));
      expect(await news()).toMatchObject([{ event: 'conversation.assigned' }, { event: 'conversation.opened', text: 'Held', state: 'new' }]);
      // Known by then, it opens no second time.
      await change(id, { state: 'open' });
      await news();
      await ok(lea.call('POST', `/conversations/${id}/spam`));
      expect(await news()).toEqual([]);
      await ok(lea.call('POST', `/conversations/${id}/restore`));
      expect(await news()).toMatchObject([{ event: 'conversation.state_changed', previousState: 'open', state: 'new' }]);
    });

    it('is told by whatever opens a conversation, once: a backend, a submission, one that goes on', async () => {
      await webhook();
      const byKey = (path: string, body: object) => ok(withKey(h.app, s.secretKey, 'POST', `${s.base}${path}`, body));
      const forum = await byKey('/conversations', { from: 'person', text: 'From the forum', userId: 'user-3', tags: ['forum'] });
      expect(await news()).toMatchObject([{ event: 'conversation.opened', conversationId: forum.conversationId, text: 'From the forum' }, { event: 'conversation.tagged', added: [{ name: 'forum' }] }]);
      await byKey(`/conversations/${forum.conversationId}/messages`, { text: 'More' });
      expect(await news()).toMatchObject([{ event: 'message.received', text: 'More' }]);

      const { id, proof } = await open();
      await change(id, { state: 'solved' });
      await h.ctx.db.update(supportConversations).set({ solvedAt: new Date(Date.now() - 40 * 86_400_000), stateSince: new Date(Date.now() - 40 * 86_400_000) }).where(eq(supportConversations.id, id));
      await news();
      const next = await ok(s.client('POST', `/conversations/${id}/messages`, message('It is back'), proof));
      expect(next.conversation.id).not.toBe(id);
      expect(await news()).toMatchObject([{ event: 'conversation.opened', conversationId: next.conversation.id, text: 'It is back' }]);
    });

    it('is told of one that a submission opens, with the first of its texts', async () => {
      await webhook();
      const f = ids();
      const feedbackDatabaseId = await createDatabase(h, s.projectId);
      await saveDraft(h, feedbackDatabaseId, referenceDefinition(f));
      await publish(h, feedbackDatabaseId);
      const { submissionId } = (await finalize(h, s.key, feedbackDatabaseId, await createIntent(h, s.key, feedbackDatabaseId), { formVersion: 1, answers: referenceAnswers(f) })).json();
      const { conversationId, entryId } = await ok(call('POST', '/conversations', { from: 'submission', feedbackDatabaseId, submissionId }));
      expect(await news()).toMatchObject([{ event: 'conversation.opened', conversationId, entryId, text: expect.any(String) }]);
    });

    it('is told of what Inlet does by itself, and of a member who leaves', async () => {
      await webhook();
      const [a, b] = [await open(), await open()];
      for (const { id } of [a, b]) await change(id, { assigneeId: lea.id });
      await reply(a.id);
      await release();
      await ok(call('PATCH', '', { autoSolveDays: 1 }));
      await news();
      await solveSilent(h.ctx, Date.now() + 3 * 86_400_000);
      expect(await news()).toMatchObject([{ event: 'conversation.state_changed', conversationId: a.id, previousState: 'waiting', state: 'solved' }]);
      await ok(call('PUT', `/members/${lea.id}`, { role: 'viewer' }));
      expect(await news()).toMatchObject([{ event: 'conversation.assigned', conversationId: b.id, assigneeId: null, previousAssigneeId: lea.id }]);
    });

    it('tells a merge of both, and of what the one that is left gained', async () => {
      const from = await open('One');
      const into = (await s.openAs(from.proof, message('Two'))).conversation.id;
      await change(from.id, { tags: { add: ['x'] } });
      await change(into, { state: 'waiting' });
      await webhook();
      await ok(lea.call('POST', `/conversations/${from.id}/merge`, { into }));
      const told = await news();
      expect(told.filter(({ event }) => event === 'conversation.state_changed').sort((x) => (x.conversationId === from.id ? -1 : 1))).toMatchObject([{ conversationId: from.id, previousState: 'new', state: 'solved', mergedInto: into }, { conversationId: into, previousState: 'waiting', state: 'open', mergedInto: null }]);
      expect(told.filter(({ event }) => event !== 'conversation.state_changed')).toMatchObject([{ event: 'conversation.tagged', conversationId: into, added: [{ name: 'x' }] }]);
    });

    it('tells the merge of a conversation that was solved already', async () => {
      const from = await open('One');
      const into = (await s.openAs(from.proof, message('Two'))).conversation.id;
      await change(from.id, { state: 'solved' });
      await webhook();
      await ok(lea.call('POST', `/conversations/${from.id}/merge`, { into }));
      expect((await news()).filter(({ conversationId }) => conversationId === from.id)).toMatchObject([{ event: 'conversation.state_changed', previousState: 'solved', state: 'solved', mergedInto: into }]);
    });

    it('costs a database without an endpoint two looks for a message', async () => {
      const { id, proof } = await open();
      const all: string[] = [];
      const query = Client.prototype.query as (...args: unknown[]) => unknown;
      const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) {
        all.push(typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text);
        return query.apply(this, args);
      } as never);
      try {
        await ok(s.client('POST', `/conversations/${id}/messages`, message('Again'), proof));
      } finally {
        spy.mockRestore();
      }
      expect(all.length).toBeGreaterThan(5);
      expect(all.filter((text) => text.includes('support_webhook_'))).toHaveLength(2);
      expect(await rows()).toEqual([]);
    });
  });

  describe('by email', () => {
    let m: MailSetup;
    const { event, happens } = fakeEvents(() => h, () => m.connectionId);
    beforeEach(async () => {
      registerContentSource('support', supportSource);
      m = await setupMail(h, s);
    });
    const leave = async () => {
      await release();
      await h.ctx.db.execute(sql`update email_messages set not_before = now() - interval '1 second' where state = 'queued'`);
      await deliver(h.ctx);
      await carryNews(h.ctx);
      await missedNews(h.ctx);
    };

    it('says whether the sender is verified and is the person, and nothing of a robot or a blocked sender', async () => {
      const tag = (await ok(call('POST', '/tags', { name: 'mail' }))).id;
      await ok(call('PATCH', `/addresses/${m.addressId}`, { tagIds: [tag] }));
      await webhook();
      const { id, reply: at } = await m.begun({ text: 'Nothing happens.' });
      expect(await news()).toMatchObject([{ event: 'conversation.opened', address: 'ana@example.org', addressVerified: true, text: 'Nothing happens.', senderVerified: true }, { event: 'conversation.tagged', added: [{ id: tag, name: 'mail' }] }]);
      await change(id, { state: 'waiting' });
      await news();
      await m.arrive({ to: at, text: `Forged, from ${at}`, verified: false });
      const [state, forged] = await news();
      expect(state).toMatchObject({ event: 'conversation.state_changed', previousState: 'waiting', state: 'open' });
      expect(forged).toMatchObject({ event: 'message.received', senderVerified: false, fromRequester: true });
      expect(JSON.stringify(forged)).not.toContain(at.split('@')[0]);
      await m.arrive({ to: at, from: 'Eve <eve@example.net>', returnPath: 'eve@example.net', text: 'I am new' });
      const [stranger] = await news();
      expect(stranger).toMatchObject({ event: 'message.received', address: 'ana@example.org', fromRequester: false, senderVerified: true, text: 'I am new' });
      expect(JSON.stringify(stranger)).not.toContain('eve@');
      // Pasted in an application (SU-067).
      const pasted = await open(`I wrote to ${at}`);
      expect(await news()).toMatchObject([{ event: 'conversation.opened', conversationId: pasted.id, text: expect.stringMatching(/^I wrote to .*reply address/) }]);
      await m.arrive({ to: at, headers: ['Auto-Submitted: auto-replied'], text: 'Away' });
      await ok(call('POST', '/blocks', { kind: 'address', value: 'eve@example.net' }));
      await m.arrive({ to: at, from: 'Eve <eve@example.net>', returnPath: 'eve@example.net', text: 'Again' });
      await m.arrive({ from: 'Spam <x@example.net>', returnPath: 'x@example.net', spam: true });
      expect(await news()).toEqual([]);
    });

    it('does not give the words of somebody who was added as those of the person, where they open the conversation that follows', async () => {
      await webhook();
      const { id, reply: at } = await m.begun({ text: 'Nothing happens.' });
      await ok(call('POST', `/conversations/${id}/participants`, { email: 'eve@example.net' }));
      await change(id, { state: 'solved' });
      await h.ctx.db.execute(sql`update support_conversations set solved_at = now() - interval '31 days', state_since = now() - interval '31 days' where id = ${id}`);
      await news();
      await m.arrive({ to: at, from: 'Eve <eve@example.net>', returnPath: 'eve@example.net', text: 'Eve wrote this' });
      expect((await news()).find(({ event: name }) => name === 'conversation.opened')).toMatchObject({ address: 'ana@example.org', addressVerified: true, text: 'Eve wrote this', senderVerified: true, fromRequester: false });
    });

    it('tells why a reply did not arrive, once for each cause', async () => {
      const { id, person } = await m.begun();
      await webhook({ events: ['reply.failed', 'reply.sent'] });
      const bounced = await reply(id);
      await leave();
      expect(await names()).toEqual(['reply.sent']);
      const [sent] = (await h.ctx.db.execute<{ id: string }>(sql`select message_id as id from support_emails where ${bounced} = any(entry_ids)`)).rows;
      await happens(event('bounced', sent!.id, { bounceClass: 'hard', diagnostic: '550 no such user' }));
      await settleEvents(h.ctx);
      for (let n = 0; n < 2; n += 1) await leave();
      expect(await news()).toMatchObject([{ event: 'reply.failed', conversationId: id, entryId: bounced, participantId: person.id, reason: 'hard_bounce', state: 'open' }]);

      // It waited for a day.
      const other = await m.begun({ from: 'Bo <bo@example.org>', returnPath: 'bo@example.org' });
      const late = await reply(other.id);
      await h.ctx.db.execute(sql`update support_databases set receiving_domain_id = null`);
      await release();
      await news();
      await h.ctx.db.execute(sql`update support_entries set released_at = released_at - interval '3 days' where id = ${late}`);
      await h.ctx.db.execute(sql`update support_deliveries set due_at = due_at - interval '3 days' where entry_id = ${late}`);
      for (let n = 0; n < 2; n += 1) await leave();
      expect(await news()).toMatchObject([{ event: 'reply.failed', entryId: late, reason: 'expired' }]);
    });

    it('tells of an address that was suppressed before the reply, when the reply leaves', async () => {
      const { id, proof } = await open('Hello', { email: 'cy@example.org' });
      await ok(asAdmin(h, 'POST', `/v1/email-databases/${m.emailId}/suppressions`, { address: 'cy@example.org' }));
      await webhook({ events: ['reply.failed'] });
      const taken = await reply(id);
      await undo(id, taken);
      expect(await news()).toEqual([]);
      const entryId = await reply(id);
      await leave();
      await leave();
      expect(await news()).toMatchObject([{ event: 'reply.failed', entryId, reason: 'manual' }]);
      expect(proof.secret).toBeTruthy();
    });

    it('takes a person out of the deliveries when they are erased, waiting ones included', async () => {
      const LONG = 'The zanzibar page stays white since I installed the update of yesterday evening.';
      const { id: made } = await webhook();
      const erase = (kind: string, id: string) => ok(asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures`, { kind, id, confirm: id, databases: [s.databaseId] }));
      const bo = await m.begun({ from: 'Bo <bo@example.org>', returnPath: 'bo@example.org', text: 'Of Bo' });
      const ana = await m.begun({ text: 'zanzibar' });
      await send();
      await m.arrive({ to: ana.reply, text: 'zanzibar waits' });
      // In the conversation of somebody else: what she wrote, and what he quotes of it.
      await m.arrive({ to: bo.reply, from: 'Ana <ana@example.org>', text: LONG });
      await m.arrive({ to: bo.reply, from: 'Bo <bo@example.org>', returnPath: 'bo@example.org', text: 'I agree' });
      await m.arrive({ to: bo.reply, from: 'Bo <bo@example.org>', returnPath: 'bo@example.org', text: `> ${LONG}` });
      expect((await rows()).filter(({ data }) => String(data.text).includes('zanzibar'))).toHaveLength(4);
      expect(new Set((await rows()).map(({ status }) => status))).toEqual(new Set(['pending', 'sent']));
      near.reset();
      await erase('address', 'ana@example.org');
      expect((await rows()).map(({ data }) => data.text ?? null).sort()).toEqual(['I agree', 'Of Bo']);
      await runPurgeBatch(h.ctx);
      expect(await findPerson(h, ['zanzibar', 'ana@example.org', ana.id])).toEqual([]);
      await send();
      expect(near.received.map(({ body }) => body.data.text)).toEqual(['I agree']);

      // By an ID that the conversation no longer has.
      const { id, proof } = await open('Mine', { userId: 'user-a' });
      await ok(s.client('POST', `/conversations/${id}/messages`, message('Ours', { userId: 'user-b' }), proof));
      await erase('user', 'user-a');
      expect((await rows()).filter((one) => one.conversationId === id).map(({ data }) => data.userId)).toEqual(['user-b']);
      expect((await ok(call('GET', `/webhooks/${made}/deliveries`))).deliveries).toHaveLength(3);
    });

    it('keeps what waits during a hold, and lets it go under the same IDs', async () => {
      await webhook();
      await open();
      const waited = (await rows()).map(({ id }) => id);
      const held = { ...h.ctx, env: { ...h.ctx.env, INLET_EMAIL_HOLD: '2026-12-28' } };
      const admin = { kind: 'user' as const, userId: (await h.ctx.db.execute<{ id: string }>(sql`select id from users where email like 'admin%'`)).rows[0]!.id, email: 'admin@inlet.test' };
      await beginSupportHold(held);
      await beginHold(held);
      await send(held);
      const { readSupportHold } = await import('../../src/services/support/hold.js');
      expect(await readSupportHold(held, s.databaseId)).toMatchObject({ held: true, waiting: { webhooks: 1 }, notice: expect.stringContaining('no webhook') });
      await releaseSupportHold(held, s.databaseId, admin, '2026-12-28');
      await send(held);
      // The email database that it is linked to is held still (section 11).
      expect(near.received).toEqual([]);
      await h.ctx.db.execute(sql`update email_connections set suppressions_read_at = now()`);
      await releaseHold(held, m.emailId, admin, '2026-12-28');
      await send(held);
      expect(near.received.map(({ headers }) => headers['inlet-webhook-id'])).toEqual(waited);
    });
  });

  describe('sending', () => {
    const stage = (webhookId: string, n: number) => h.ctx.db.execute(sql`insert into support_webhook_deliveries (id, endpoint_id, event, occurred_at, data) select ${webhookId} || '-' || i, ${webhookId}, 'message.received', now(), '{}' from generate_series(1, ${n}) i`);
    const later = () => h.ctx.db.execute(sql`update support_webhook_deliveries set next_attempt_at = now() where status = 'pending'`);

    it('takes no place from the webhooks of Email, nor they from it', async () => {
      webhookTimings.timeoutMs = 8_000;
      const emailId = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/email-databases`, { name: 'Letters' })).json().id;
      const gates: (() => void)[] = [];
      far.answer = (response) => void gates.push(() => void response.writeHead(500).end());
      for (let n = 0; n < 10; n += 1) await stage((await webhook({ name: `Slow ${n}`, url: `${far.origin}/${n}` })).id, 20);
      const support = new WebhookSender(h.ctx, SUPPORT_WEBHOOKS);
      support.start();
      await expect.poll(() => far.open).toBe(80);
      await ok(asAdmin(h, 'POST', `/v1/email-databases/${emailId}/webhooks`, { name: 'CRM', url: `${near.origin}/crm`, events: ['*'] }));
      await ok(asAdmin(h, 'POST', `/v1/email-databases/${emailId}/contacts`, { address: 'ada@example.com' }));
      await new WebhookSender(h.ctx).drain();
      expect(near.events('/crm')).toContain('contact.created');
      // Nor does a person wait for it.
      const begun = Date.now();
      await open();
      expect(Date.now() - begun).toBeLessThan(1_000);
      for (const release of gates) release();
      await support.stop();
    });

    it('disables an endpoint that failed for three days, and announces it', async () => {
      await ok(call('PATCH', '/slack-notifications', { webhookUrl: `${near.origin}/services/T0/B0/x`, enabled: true }));
      const { id } = await webhook({ url: `${far.origin}/tracker` });
      far.answer = (response) => void response.writeHead(503).end();
      await stage(id, 3);
      await send();
      expect((await ok(call('GET', `/webhooks/${id}`))).state).toBe('failing');
      await h.ctx.db.update(supportWebhookEndpoints).set({ failingSince: new Date(Date.now() - 73 * 3_600_000) });
      await later();
      await send();
      expect(await ok(call('GET', `/webhooks/${id}`))).toMatchObject({ state: 'disabled' });
      expect(await h.ctx.db.select().from(supportActivity).where(eq(supportActivity.kind, 'webhook_disabled'))).toMatchObject([{ actorUserId: null, subjectId: id, details: { name: 'Tracker', status: 503 } }]);
      expect(await h.ctx.db.select().from(notificationDeliveries)).toMatchObject([{ kind: 'support_webhook_disabled' }]);
      await runNotificationBatch(h.ctx, { paceMs: 0 });
      const text = JSON.stringify(near.received.at(-1)!.body);
      expect(text).toMatch(/the webhook Tracker has failed since \S+ \S+ UTC, and is disabled/);
      expect(text).toContain('?tab=settings&panel=webhooks');
      expect((await ok(call('GET', '/activity'))).activity[0].summary).toBe('The webhook Tracker had failed for three days, and was disabled.');

      const got = far.received.length;
      await later();
      await send();
      expect(far.received).toHaveLength(got);
      far.answer = (response) => void response.end();
      expect((await ok(call('POST', `/webhooks/${id}/resume`))).state).toBe('active');
      await send();
      expect(far.received).toHaveLength(got + 3);
    });

    it('writes no answer over an erasure, nor waits for a deletion of the database', async () => {
      const { id: made } = await webhook();
      const { id } = await open();
      let answer = () => {};
      near.answer = (response) => void (answer = () => void response.writeHead(500).end());
      const under = send();
      await expect.poll(() => near.received.length).toBe(1);
      await ok(call('DELETE', `/conversations/${id}`, { confirm: String((await row(id)).number) }));
      expect(await rows()).toEqual([]);
      const undone = new Error('undone');
      await h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`delete from support_databases where id = ${s.databaseId}`);
        answer();
        await under;
        throw undone;
      }).catch((error: unknown) => expect(error).toBe(undone));
      expect(await rows()).toEqual([]);
      expect((await ok(call('GET', `/webhooks/${made}`))).state).toBe('active');
    }, 10_000);

    it('looks for what is due without compiling the question, and forgets what is 30 days old or of nobody', async () => {
      const { id } = await webhook();
      await stage(id, 20_000);
      await h.ctx.db.execute(sql`analyze support_webhook_deliveries`);
      const plan = (await h.ctx.db.execute<{ 'QUERY PLAN': { Plan: { 'Total Cost': number } }[] }>(sql`explain (format json) ${claimSql({}, 100, 'x', SUPPORT_WEBHOOKS)}`)).rows[0]!;
      expect(plan['QUERY PLAN'][0]!.Plan['Total Cost']).toBeLessThan(20_000);
      await h.ctx.db.execute(sql`update support_webhook_deliveries set created_at = now() - interval '31 days' where id in (select id from support_webhook_deliveries limit 7)`);
      const forget = () => forgetOldDeliveries(h.ctx, undefined, SUPPORT_WEBHOOKS);
      expect(await forget()).toBe(7);
      await ok(call('DELETE', '', { confirm: 'Support' }));
      expect(await forget()).toBe(19_993);
      expect(await rows()).toEqual([]);
    });
  });

  it('gives a key what the matrix does: read, pause, test, send again; never create or resume', async () => {
    const { id, secret } = await webhook({ url: `${near.origin}/a-credential` });
    const at = `${s.base}/webhooks`;
    const asKey = (method: Method, path: string, body?: unknown) => withKey(h.app, s.secretKey, method, `${at}${path}`, body);
    for (const [method, path, body] of [['POST', '', { name: 'x', url: `${near.origin}/x`, events: ['*'] }], ['PATCH', `/${id}`, { url: `${far.origin}/mine` }], ['POST', `/${id}/rotate`], ['POST', `/${id}/resume`]] as [Method, string, unknown?][]) {
      const refused = await asKey(method, path, body);
      expect([refused.statusCode, errorCode(refused)], `${method} ${path}`).toEqual([403, 'insufficient_scope']);
    }
    expect((await asKey('GET', '')).json()).toMatchObject({ webhooks: [{ id, state: 'active' }], allowedOrigins: [near.origin, far.origin], canStoreSecrets: true });
    const test = (await asKey('POST', `/${id}/test`)).json();
    expect((await asKey('POST', `/${id}/pause`)).json().state).toBe('paused');
    await open();
    await send();
    // While it is paused, a test leaves and what happens waits.
    expect(near.events()).toEqual(['test']);
    expect((await asKey('POST', `/${id}/deliveries/${test.id}/redeliver`)).statusCode).toBe(202);
    await send();
    expect(near.received.map(({ body }) => body.id)).toEqual([test.id, test.id]);
    expect((await asKey('GET', `/${id}/deliveries`)).json().deliveries).toHaveLength(2);
    for (const [method, path] of [['GET', '/webhooks'], ['POST', `/webhooks/${id}/pause`], ['DELETE', `/webhooks/${id}`]] as [Method, string][]) expect((await lea.call(method, path)).statusCode).toBe(403);
    expect((await withKey(h.app, (await createCredential(h, s.projectId, 'publishable')).secret, 'GET', at)).statusCode).toBe(403);

    expect(errorCode(await call('POST', '/webhooks', { name: 'x', url: 'https://elsewhere.example/x', events: ['*'] }))).toBe('validation_failed');
    expect((await call('POST', '/webhooks', { name: 'x', url: `${near.origin}/x`, events: ['contact.created'] })).json().error.details[0].code).toBe('unknown_event');
    expect((await call('POST', '/webhooks', { name: 'x', url: `${near.origin}/x`, events: ['*'], filters: {} })).statusCode).toBe(400);
    expect(await ok(call('PATCH', `/webhooks/${id}`, { name: 'Issues', events: ['reply.sent', 'conversation.opened'] }))).toMatchObject({ name: 'Issues', events: ['conversation.opened', 'reply.sent'] });
    const { secret: next } = await ok(call('POST', `/webhooks/${id}/rotate`));
    await ok(call('POST', `/webhooks/${id}/resume`));
    expect((await asKey('DELETE', `/${id}`)).statusCode).toBe(200);
    const { activity } = await ok(call('GET', '/activity'));
    expect(activity.filter(({ kind }: { kind: string }) => kind.startsWith('webhook_')).map(({ kind }: { kind: string }) => kind)).toEqual(['webhook_deleted', 'webhook_resumed', 'webhook_secret_rotated', 'webhook_changed', 'webhook_paused', 'webhook_created']);
    for (const hidden of [secret, next, 'a-credential']) expect(JSON.stringify(activity)).not.toContain(hidden);

    const answers = await Promise.all(Array.from({ length: 13 }, (_, n) => call('POST', '/webhooks', { name: `W${n}`, url: `${near.origin}/x`, events: ['*'] })));
    expect(answers.filter(({ statusCode }) => statusCode === 201)).toHaveLength(10);
    expect(new Set(answers.filter(({ statusCode }) => statusCode !== 201).map(errorCode))).toEqual(new Set(['support_limit_reached']));
  });
});
