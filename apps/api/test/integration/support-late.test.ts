import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { notificationDeliveries, supportConversations } from '../../src/db/schema.js';
import { runNotificationBatch } from '../../src/services/notifications.js';
import { announceLate } from '../../src/services/support/late.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { asAdmin, withKey } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { addMember, message, setupSupport, type Call, type Member, type SupportSetup } from '../setup/support.js';

/** The reply target of a support database, and who waits for longer: Customer Support SU-124, SU-130. */

const HOUR = 3_600_000;

describe('the reply target', () => {
  let h: Harness;
  let s: SupportSetup;
  let ana: Member;
  let received: string[] = [];
  let server: http.Server;
  let origin: string;

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')).blocks[0].text.text);
        response.end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    h = await createHarness({ INLET_SLACK_WEBHOOK_ORIGINS: origin });
  });
  afterAll(async () => {
    await h.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(async () => {
    h.ctx.now = Date.now;
    await h.reset();
    s = await setupSupport(h);
    ana = await addMember(h, s, 'ana');
    await slack({ webhookUrl: `${origin}/services/T0/B0/x`, enabled: true, supportKinds: { support_conversation_opened: false, support_person_replied: false } });
    await target(4);
  });

  const ok = async (answer: ReturnType<Call>) => {
    const { statusCode, body } = await answer;
    if (statusCode >= 300) throw new Error(`${statusCode} ${body}`);
    return body === '' ? null : JSON.parse(body);
  };
  const slack = (patch: object) => ok(asAdmin(h, 'PATCH', `${s.base}/slack-notifications`, patch));
  const target = (replyTargetHours: number | null) => ok(asAdmin(h, 'PATCH', s.base, { replyTargetHours }));
  const c = supportConversations;
  type One = { id: string; number: number; secret: string };
  const open = async (): Promise<One> => {
    const { conversation, participantSecret } = await s.openAs();
    return { id: conversation.id, number: conversation.number, secret: participantSecret! };
  };
  /** They have waited for that many hours. */
  const waited = async (hours: number): Promise<One> => {
    const one = await open();
    await h.ctx.db.update(c).set({ awaitingSince: new Date(Date.now() - hours * HOUR) }).where(eq(c.id, one.id));
    return one;
  };
  const row = async (id: string) => (await h.ctx.db.select().from(c).where(eq(c.id, id)))[0]!;
  const patch = (id: string, body: object) => ok(ana.call('PATCH', `/conversations/${id}`, body));
  const reply = async (id: string): Promise<string> => (await ok(ana.call('POST', `/conversations/${id}/replies`, { markdown: 'Try again', then: 'wait', lastSeen: (await row(id)).lastPosition }))).id;
  const write = ({ id, secret }: One) => ok(s.client('POST', `/conversations/${id}/messages`, message('Still there'), { secret }));
  const isLate = async (id: string): Promise<boolean> => (await ok(ana.call('GET', `/conversations/${id}`))).isLate;
  const announced = async () => {
    received = [];
    await runNotificationBatch(h.ctx, { paceMs: 0 });
    return received;
  };
  const about = ({ number }: One) => expect.stringMatching(new RegExp(`^\\*Late\\*\\nSupport: conversation ${number}, from the app\\. It has waited for an answer for longer than 4 hours\\. Nobody has taken it\\.`));

  it('is never Late when it is answered after three hours, whatever comes after', async () => {
    const one = await waited(3);
    expect([await announceLate(h.ctx), await isLate(one.id)]).toEqual([0, false]);
    await reply(one.id);
    await releaseDueReplies(h.ctx, Date.now() + 11_000);
    expect([await announceLate(h.ctx, Date.now() + 24 * HOUR), await isLate(one.id)]).toEqual([0, false]);
    expect(await h.ctx.db.$count(notificationDeliveries)).toBe(0);
  });

  it('is announced once when it is left for five hours, is first in To answer, and is Late again only for a new wait', async () => {
    const [young, late] = [await waited(1), await waited(5)];
    expect(await announceLate(h.ctx)).toBe(1);
    expect(await announced()).toEqual([about(late)]);
    expect(await announceLate(h.ctx)).toBe(0);
    const { conversations } = await ok(ana.call('GET', '/conversations?view=to_answer'));
    expect(conversations.map(({ id, isLate }: { id: string; isLate: boolean }) => [id, isLate])).toEqual([[late.id, true], [young.id, false]]);

    // Taken back, the same wait goes on, and is no news.
    const entryId = await reply(late.id);
    expect(await isLate(late.id)).toBe(false);
    await ok(ana.call('POST', `/conversations/${late.id}/replies/${entryId}/undo`));
    expect([await isLate(late.id), await announceLate(h.ctx)]).toEqual([true, 0]);

    await reply(late.id);
    await releaseDueReplies(h.ctx, Date.now() + 11_000);
    await write(late);
    expect([await isLate(late.id), await announceLate(h.ctx)]).toEqual([false, 0]);
    // Both by then.
    expect(await announceLate(h.ctx, Date.now() + 5 * HOUR)).toBe(2);
  });

  it('is not announced when it is snoozed, solved, filtered, answered or said to wait for the person', async () => {
    const meanwhile: ((id: string) => Promise<unknown>)[] = [
      (id) => patch(id, { snooze: { untilReply: true } }),
      (id) => patch(id, { state: 'solved' }),
      (id) => ok(ana.call('POST', `/conversations/${id}/spam`)),
      (id) => reply(id),
      (id) => patch(id, { state: 'waiting' }),
    ];
    for (const change of meanwhile) {
      const before = await waited(5);
      await change(before.id);
      expect([await isLate(before.id), await announceLate(h.ctx)]).toEqual([false, 0]);
      // Between the look and the message.
      const crossed = await waited(5);
      expect(await announceLate(h.ctx)).toBe(1);
      await change(crossed.id);
      expect(await announced()).toEqual([]);
      expect(await announceLate(h.ctx)).toBe(0);
    }
  });

  it('leaves the conversation to who answers it at this moment', async () => {
    const one = await waited(5);
    await h.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select id from support_conversations where id = ${one.id} for update`);
      expect(await announceLate(h.ctx)).toBe(0);
    });
    const told = await Promise.all([announceLate(h.ctx), announceLate(h.ctx), announceLate(h.ctx)]);
    expect(told.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(await announced()).toEqual([about(one)]);
  });

  it('announces those that wait already as one message with their number, when the target is switched on, or shortened, or Slack is', async () => {
    await target(null);
    const all = [await waited(5), await waited(6), await waited(30)];
    expect([await announceLate(h.ctx), await isLate(all[2]!.id)]).toEqual([0, false]);
    await target(24);
    expect(await announceLate(h.ctx)).toBe(1);
    expect(await announced()).toHaveLength(1);

    await target(4);
    expect(await announceLate(h.ctx)).toBe(2);
    // Those that this message is about, and not the one that was announced before.
    expect(await announced()).toEqual([expect.stringMatching(/^\*Late\*\nSupport: 2 conversations have waited for an answer for longer than 4 hours\.\n<http:\/\/inlet\.test\/support-databases\/sup_\w+\?tab=inbox&view=to_answer\|/)]);
    expect((await ok(ana.call('GET', '/activity'))).activity[0]).toMatchObject({ kind: 'conversations_late', summary: '2 conversations had waited for longer than the reply target, and were announced together.' });

    // All the new ones answered before it leaves: nothing is said, though those from before still wait.
    const crossed = [await waited(5), await waited(5)];
    expect(await announceLate(h.ctx)).toBe(2);
    for (const { id } of crossed) await patch(id, { state: 'solved' });
    expect(await announced()).toEqual([]);

    // Nothing is used up while nobody would be told.
    await slack({ supportKinds: { support_late: false } });
    const more = [await waited(5), await waited(5)];
    expect([await announceLate(h.ctx), await isLate(more[0]!.id)]).toEqual([0, true]);
    await slack({ supportKinds: { support_late: true } });
    expect(await announceLate(h.ctx)).toBe(2);
    for (const { id } of [...all, ...more]) await patch(id, { state: 'solved' });
    expect(await announced()).toEqual([]);
  });

  it('is not announced from a restored copy, until it is released', async () => {
    await waited(5);
    h.ctx.env.INLET_EMAIL_HOLD = 'copy';
    try {
      expect(await announceLate(h.ctx)).toBe(0);
    } finally {
      h.ctx.env.INLET_EMAIL_HOLD = '';
    }
    expect(await announceLate(h.ctx)).toBe(1);
  });

  it('is not announced again by a merge', async () => {
    const first = await waited(6);
    expect(await announceLate(h.ctx)).toBe(1);
    const second = (await s.openAs({ secret: first.secret })).conversation.id;
    await ok(ana.call('POST', `/conversations/${first.id}/merge`, { into: second }));
    expect([await isLate(second), await announceLate(h.ctx)]).toEqual([true, 0]);
  });

  it('is set by an Admin or a key, from 1 to 168 hours, and is in the activity', async () => {
    expect((await ana.call('PATCH', '', { replyTargetHours: 5 })).statusCode).toBe(403);
    for (const replyTargetHours of [0, 169]) expect((await asAdmin(h, 'PATCH', s.base, { replyTargetHours })).json().error.code).toBe('validation_failed');
    expect(await ok(withKey(h.app, s.secretKey, 'PATCH', s.base, { replyTargetHours: 168, ratings: true }))).toMatchObject({ replyTargetHours: 168, ratings: true });
    expect((await ok(ana.call('GET', '/activity'))).activity[0].summary).toBe('Settings changed: reply target from 4 hours to 168 hours, ratings from off to on.');
  });
});
