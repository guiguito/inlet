import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { SUPPORT_NOTIFICATION_KINDS } from '@inlet/shared';
import { notificationDeliveries, supportActivity, supportConversations, supportDatabases } from '../../src/db/schema.js';
import { runNotificationBatch } from '../../src/services/notifications.js';
import type { SupportActivityKind } from '../../src/services/support/activity.js';
import { announceProposal } from '../../src/services/support/notices.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { asAdmin, createCredential, createDatabase, errorCode, withKey } from '../setup/api.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { addMember, message, setupSupport, type Call, type Member, type Proof, type SupportSetup } from '../setup/support.js';

/** What a support database announces in Slack (Customer Support SU-014, SU-041, SU-130 to SU-132, section 8.2), from what causes it to the channel. */
describe('support Slack notifications', () => {
  let h: Harness;
  let s: SupportSetup;
  let ana: Member;
  let ben: Member;
  let received: { path: string; text: string; blocks: { text: { text: string } }[] }[] = [];
  let server: http.Server;
  let origin: string;
  let defaults: Harness['ctx']['env']['limits'];

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push({ path: request.url, ...JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        response.end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    h = await createHarness({ INLET_SLACK_WEBHOOK_ORIGINS: origin });
    defaults = { ...h.ctx.env.limits };
  });
  afterAll(async () => {
    await h.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(async () => {
    h.ctx.env.INLET_DISABLE_RATE_LIMITS = true;
    Object.assign(h.ctx.env.limits, defaults);
    await h.reset();
    received = [];
    s = await setupSupport(h);
    [ana, ben] = [await addMember(h, s, 'ana'), await addMember(h, s, 'ben')];
    await h.ctx.db.update(supportDatabases).set({ name: 'Harbour <!channel> & Co' });
    expect((await settings({ webhookUrl: `${origin}/services/T0/B0/x`, enabled: true })).statusCode).toBe(200);
  });

  const settings = (patch: Record<string, unknown>) => asAdmin(h, 'PATCH', `${s.base}/slack-notifications`, patch);
  const byKey: Call = (method, path, body) => withKey(h.app, s.secretKey, method, `${s.base}${path}`, body);
  const byAdmin: Call = (method, path, body) => asAdmin(h, method, `${s.base}${path}`, body);
  const ok = async (answer: ReturnType<Call>) => {
    const { statusCode, body } = await answer;
    if (statusCode >= 300) throw new Error(`${statusCode} ${body}`);
    return body === '' ? null : JSON.parse(body);
  };
  /** The messages that reach the channel now, their blocks one after the other. */
  const announced = async () => {
    received = [];
    await runNotificationBatch(h.ctx, { paceMs: 0 });
    return received.map(({ blocks }) => blocks.map(({ text }) => text.text).join('\n'));
  };
  const queued = () => h.ctx.db.$count(notificationDeliveries);
  /** As if what was announced had been that long ago. */
  const later = (interval: string) => h.ctx.db.execute(sql`update notification_deliveries set created_at = created_at - ${interval}::interval`);
  /** What waits for its time is due. */
  const due = () => h.ctx.db.execute(sql`update notification_deliveries set next_attempt_at = now() where status = 'pending'`);
  const hourAgo = () => h.ctx.db.execute(sql`update notification_deliveries set sent_at = sent_at - interval '61 minutes'`);
  const recorded = (kind: SupportActivityKind) => h.ctx.db.select().from(supportActivity).where(eq(supportActivity.kind, kind)).orderBy(supportActivity.id);
  const patch = (id: string, body: object, call: Call = ana.call) => ok(call('PATCH', `/conversations/${id}`, body));
  const write = (id: string, proof: Proof, text = 'More') => ok(s.client('POST', `/conversations/${id}/messages`, message(text), proof));
  const nameOf = async (id: string) => (await h.ctx.db.execute<{ name: string }>(sql`select display_name as name from users where id = ${id}`)).rows[0]!.name;
  const row = async (id: string) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, id)))[0]!;
  const propose = async (id: string, call: Call = byKey) => ok(call('PUT', `/conversations/${id}/proposal`, { markdown: 'Try again', lastSeen: (await row(id)).lastPosition }));
  const link = (id: string) => `<http://inlet.test/support-databases/${s.databaseId}?tab=inbox&conversation=${id}|Open in Inlet>`;
  const heldAgo = (interval: string) => h.ctx.db.execute(sql`
    update support_activity set details = jsonb_build_object('lastAt', (details ->> 'lastAt')::timestamptz - ${interval}::interval) where kind = 'conversations_held'`);
  /** The next conversations opened without a token are held. */
  const flood = () => {
    h.ctx.env.INLET_DISABLE_RATE_LIMITS = false;
    Object.assign(h.ctx.env.limits, { supportAnonymousOpensPerHour: 1 });
    return opened();
  };
  /** One that has been announced already. */
  const opened = async (body?: Record<string, unknown>) => {
    const { conversation, participantSecret } = await s.openAs({}, body);
    received = [];
    await runNotificationBatch(h.ctx, { paceMs: 0 });
    return { id: conversation.id, number: conversation.number, proof: { secret: participantSecret! } };
  };

  it('announces a new conversation, with its tags and assignee as they are when it leaves', async () => {
    const { conversation: one } = await s.openAs();
    expect(await announced()).toEqual([`*New conversation*\nHarbour &lt;!channel&gt; &amp; Co: conversation 1, from the app. Nobody has taken it.\n${link(one.id)}`]);
    expect(await announced()).toEqual([]);

    const { conversation: two } = await s.openAs();
    await patch(two.id, { tags: { add: ['urgent <!here>', 'billing'] }, assigneeId: ana.id });
    const { rows } = await h.ctx.db.execute<{ name: string }>(sql`select display_name as name from users where id = ${ana.id}`);
    expect(await announced()).toEqual([`*New conversation*\nHarbour &lt;!channel&gt; &amp; Co: conversation 2, from the app, tagged billing, urgent &lt;!here&gt;. Assigned to ${rows[0]!.name}.\n${link(two.id)}`]);
  });

  it('announces what a backend opens or adds for a person, and nothing the team opens', async () => {
    const { conversationId: id } = await ok(byKey('POST', '/conversations', { from: 'person', userId: 'person-42', text: 'By phone', source: 'Desk of Zelda' }));
    const [text, ...more] = await announced();
    expect([text, more]).toEqual([expect.stringContaining('Co: conversation 1, from your backend. Nobody'), []]);
    await patch(id, { state: 'waiting' });
    await later('3 minutes');
    await ok(byKey('POST', `/conversations/${id}/messages`, { text: 'Again' }));
    expect(await announced()).toEqual([expect.stringMatching(/^\*New reply\*\n.*conversation 1, from your backend/)]);

    // One closed for good opens another, which is a new one.
    await h.ctx.db.update(supportConversations).set({ state: 'solved', solvedAt: new Date(0) });
    await ok(byKey('POST', `/conversations/${id}/messages`, { text: 'Months later' }));
    expect(await announced()).toEqual([expect.stringMatching(/^\*New conversation\*\n.*conversation 2/)]);

    await ok(ana.call('POST', '/conversations', { from: 'team', userId: 'person-43', subject: 'Your invoice', markdown: 'Here it is' }));
    expect(await queued()).toBe(3);
  });

  it('announces a message to a conversation that was waiting or solved, and none to one that waits for the team already', async () => {
    const { id, proof } = await opened();
    await later('3 minutes');
    await write(id, proof);
    await patch(id, { state: 'open' });
    await write(id, proof);
    expect(await announced()).toEqual([]);
    for (const state of ['waiting', 'solved']) {
      await patch(id, { state });
      await write(id, proof);
      expect(await announced()).toEqual([`*New reply*\nHarbour &lt;!channel&gt; &amp; Co: conversation 1, from the app. Nobody has taken it.\n${link(id)}`]);
      await later('3 minutes');
    }
    // SU-013: closed for good, it opens another.
    await h.ctx.db.update(supportConversations).set({ state: 'solved', solvedAt: new Date(0) });
    await write(id, proof);
    expect(await announced()).toEqual([expect.stringMatching(/^\*New conversation\*\n.*conversation 2/)]);
  });

  it('makes one announcement of the messages of two minutes, the first one included (SU-130)', async () => {
    const { id, proof } = await opened();
    for (let n = 0; n < 2; n += 1) {
      await patch(id, { state: 'waiting' });
      await write(id, proof);
    }
    expect(await announced()).toEqual([]);
    await later('3 minutes');
    for (let n = 0; n < 3; n += 1) {
      await patch(id, { state: 'waiting' });
      await write(id, proof);
    }
    expect(await announced()).toHaveLength(1);
    await later('3 minutes');
    await patch(id, { state: 'waiting' });
    await write(id, proof);
    expect(await announced()).toHaveLength(1);
    // Of one conversation only, and an assignment is no message.
    await opened();
    expect(received).toHaveLength(1);
    await later('3 minutes');
    await patch(id, { assigneeId: ben.id, state: 'waiting' });
    await write(id, proof);
    expect((await announced()).map((text) => text.split('\n')[0])).toEqual(['*Assigned*', '*New reply*']);
  });

  it('announces an assignment to somebody else, by a member, a key or a selection, and none to oneself (SU-014)', async () => {
    const { id } = await opened();
    await patch(id, { assigneeId: ana.id });
    await patch(id, { assigneeId: null });
    await ok(ana.call('POST', `/conversations/${id}/replies`, { markdown: 'Mine', lastSeen: (await row(id)).lastPosition }));
    expect((await row(id)).assigneeId).toBe(ana.id);
    expect(await announced()).toEqual([]);

    await patch(id, { assigneeId: ben.id });
    expect(await announced()).toEqual([expect.stringMatching(/^\*Assigned\*\n.*conversation 1, from the app\. Assigned to .+\.\n<http/)]);
    // The same again changes nothing.
    await patch(id, { assigneeId: ben.id });
    await patch(id, { assigneeId: ana.id }, byKey);
    expect(await announced()).toHaveLength(1);
    // Nobody has it any more when the message would leave.
    await patch(id, { assigneeId: ana.id }, byKey);
    await patch(id, { assigneeId: null });
    expect(await announced()).toEqual([]);
  });

  it('says nothing of an assignment that another one, or a merge, has replaced', async () => {
    const proof = { token: await s.token('person-42') };
    const [from, into] = [(await s.openAs(proof)).conversation.id, (await s.openAs(proof)).conversation.id];
    await patch(into, { assigneeId: ben.id });
    await announced();
    // Ana gives it to Ben, who gives it back: the message for Ben would name Ana.
    await patch(from, { assigneeId: ben.id });
    await patch(from, { assigneeId: ana.id }, ben.call);
    expect(await announced()).toEqual([expect.stringContaining(`Assigned to ${await nameOf(ana.id)}.`)]);
    await patch(from, { assigneeId: ben.id });
    await ok(ana.call('POST', `/conversations/${from}/merge`, { into }));
    expect(await announced()).toEqual([]);
  });

  it('announces a selection that is assigned once, with how many changed hands (SU-088)', async () => {
    const ids: string[] = [];
    for (let n = 0; n < 5; n += 1) ids.push((await opened()).id);
    const assign = (call: Call, change: object, which = ids) => ok(call('POST', '/conversations/bulk', { ids: which, change }));
    await assign(ana.call, { assigneeId: ana.id });
    expect(await announced()).toEqual([]);
    expect(await recorded('conversations_assigned')).toEqual([]);

    await patch(ids[0]!, { assigneeId: ben.id }, ben.call);
    await ok(ana.call('POST', `/conversations/${ids[1]!}/spam`));
    const before = await queued();
    // One is Ben's already, one is in Filtered, and one does not exist.
    await assign(ana.call, { assigneeId: ben.id }, [...ids, 'cnv_none']);
    expect(await queued()).toBe(before + 1);
    // Not before the last of them is there.
    expect(await announced()).toEqual([]);
    await due();
    expect(await announced()).toEqual([`*Assigned*\nHarbour &lt;!channel&gt; &amp; Co: 3 conversations were assigned to ${await nameOf(ben.id)}.\n<http://inlet.test/support-databases/${s.databaseId}?tab=inbox|Open in Inlet>`]);
    expect(await recorded('conversations_assigned')).toMatchObject([{ actorUserId: ana.id, subjectId: ben.id, details: { count: 3 } }]);

    await assign(byKey, { assigneeId: ana.id }, [ids[0]!]);
    await due();
    expect(await announced()).toEqual([expect.stringContaining(`1 conversation was assigned to ${await nameOf(ana.id)}.`)]);
    // What becomes spam with it is not announced, nor anything while the kind is off.
    await assign(ana.call, { assigneeId: ben.id, spam: true }, [ids[2]!]);
    await settings({ supportKinds: { support_assigned: false } });
    await assign(ana.call, { assigneeId: ben.id }, [ids[3]!]);
    await due();
    expect(await announced()).toEqual([]);
    expect(await recorded('conversations_assigned')).toHaveLength(2);
  });

  it('announces the conversations a departure leaves to nobody, with their number (SU-014)', async () => {
    for (let n = 0; n < 3; n += 1) await patch((await opened()).id, { assigneeId: ben.id }, ben.call);
    expect((await asAdmin(h, 'DELETE', `${s.base}/members/${ben.id}`)).statusCode).toBeLessThan(300);
    expect(await announced()).toEqual([
      `*Unassigned*\nHarbour &lt;!channel&gt; &amp; Co: 3 conversations lost their assignee, who no longer has access. Nobody has them.\n<http://inlet.test/support-databases/${s.databaseId}?tab=inbox&view=unassigned|Open in Inlet>`,
    ]);
    expect((await asAdmin(h, 'DELETE', `${s.base}/members/${ana.id}`)).statusCode).toBeLessThan(300);
    expect(await announced()).toEqual([]);
  });

  it('announces proposals that wait at most once an hour, and those made within it at its end (SU-130)', async () => {
    const ids = [(await opened()).id, (await opened()).id, (await opened()).id];
    await Promise.all(ids.slice(0, 2).map((id) => propose(id)));
    const told = (count: string) => `*Replies to review*\nHarbour &lt;!channel&gt; &amp; Co: ${count} for a member.\n<http://inlet.test/support-databases/${s.databaseId}?tab=inbox|Open in Inlet>`;
    expect(await announced()).toEqual([told('2 proposed replies wait')]);
    // One waits for the end of the hour, however many are made.
    for (const id of ids) await propose(id);
    expect(await announced()).toEqual([]);
    const waiting = await h.ctx.db.execute<{ minutes: number }>(sql`
      select extract(epoch from d.next_attempt_at - (select max(sent_at) from notification_deliveries where kind = 'support_proposals_waiting'))::float8 / 60 as minutes
        from notification_deliveries d where d.kind = 'support_proposals_waiting' and d.status = 'pending'`);
    expect(waiting.rows.map(({ minutes }) => Math.round(minutes))).toEqual([60]);
    await due();
    expect(await announced()).toEqual([told('3 proposed replies wait')]);

    // The hour runs from what was sent, not from what was proposed.
    await propose(ids[0]!);
    expect(await announced()).toEqual([]);
    for (const id of ids) await ok(ana.call('DELETE', `/conversations/${id}/proposal`));
    await due();
    expect(await announced()).toEqual([]);
    // Nothing was said, but the one before it is still of this hour.
    await propose(ids[0]!, ana.call);
    expect(await announced()).toEqual([]);
    await due();
    expect(await announced()).toEqual([told('1 proposed reply waits')]);
    await hourAgo();
    await propose(ids[0]!);
    expect(await announced()).toHaveLength(1);
  });

  it('queues another beside an announcement that is being sent, which has counted already', async () => {
    const ids = [(await opened()).id, (await opened()).id];
    await propose(ids[0]!);
    const pending = () => h.ctx.db.$count(notificationDeliveries, eq(notificationDeliveries.status, 'pending'));
    await h.ctx.db.update(notificationDeliveries).set({ attempts: 1 }).where(eq(notificationDeliveries.kind, 'support_proposals_waiting'));
    for (const id of ids) await propose(id);
    expect(await pending()).toBe(2);
    // One the worker is claiming at this moment is not waited for.
    await h.ctx.db.transaction(async (worker) => {
      await worker.execute(sql`update notification_deliveries set attempts = 1 where status = 'pending'`);
      await propose(ids[1]!);
    });
    expect(await pending()).toBe(3);
  });

  it('announces two proposals of one moment once: the second waits for the first, and finds it', async () => {
    const [one, two] = [await row((await opened()).id), await row((await opened()).id)];
    let second: Promise<void> | undefined;
    await h.ctx.db.transaction(async (tx) => {
      await announceProposal(tx, one);
      second = h.ctx.db.transaction((other) => announceProposal(other, two));
      await setTimeout(150);
    });
    await second;
    expect(await h.ctx.db.$count(supportActivity, eq(supportActivity.kind, 'replies_proposed'))).toBe(1);
  });

  it('announces a key reply that was held back as a proposal (SU-151)', async () => {
    const { id } = await opened();
    await ok(byAdmin('PATCH', '', { keyReplies: true, keyReplyName: 'Bot' }));
    await ok(byKey('POST', `/conversations/${id}/replies`, { markdown: 'By a key', lastSeen: 1 }));
    await ok(byAdmin('PATCH', '', { keyReplies: false }));
    await releaseDueReplies(h.ctx, h.ctx.now() + 11_000);
    expect(await announced()).toEqual([expect.stringContaining('1 proposed reply waits for a member.')]);
  });

  it('announces held conversations once for an episode, which ends after an hour without one (SU-041)', async () => {
    await flood();
    await Promise.all([s.openAs(), s.openAs(), s.openAs()]);
    expect(await announced()).toEqual([
      `*Conversations held*\nHarbour &lt;!channel&gt; &amp; Co: 3 conversations wait in Filtered, because too many were opened at once.\n<http://inlet.test/support-databases/${s.databaseId}?tab=inbox&view=filtered|Open in Inlet>`,
    ]);
    // A flood that goes on for hours is one.
    for (let n = 0; n < 3; n += 1) {
      await heldAgo('50 minutes');
      await s.openAs();
    }
    expect(await announced()).toEqual([]);
    await heldAgo('61 minutes');
    await s.openAs();
    expect(await announced()).toEqual([expect.stringContaining('7 conversations wait in Filtered')]);
    expect(await h.ctx.db.$count(supportActivity, eq(supportActivity.kind, 'conversations_held'))).toBe(2);
    // Nobody is told of one that was brought back: it was announced with the others.
    const [held] = await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.filteredReason, 'held')).limit(1);
    await ok(ana.call('POST', `/conversations/${held!.id}/restore`));
    expect(await announced()).toEqual([]);
  });

  it('uses up neither an hour nor an episode while nothing is announced', async () => {
    const { id } = await flood();
    for (const off of [{ supportKinds: { support_held: false, support_proposals_waiting: false } }, { enabled: false }]) {
      await settings(off);
      await s.openAs();
      await propose(id);
      await settings({ enabled: true, supportKinds: { support_held: true, support_proposals_waiting: true } });
    }
    expect([...(await recorded('conversations_held')), ...(await recorded('replies_proposed'))]).toEqual([]);
    // Queued, and switched off before it left.
    await s.openAs();
    await propose(id);
    await settings({ enabled: false });
    expect(await announced()).toEqual([]);
    await settings({ enabled: true });
    await s.openAs();
    await propose(id);
    expect((await announced()).map((text) => text.split('\n')[0])).toEqual(['*Conversations held*', '*Replies to review*']);
    // An episode that was announced goes on while the kind is off.
    await settings({ supportKinds: { support_held: false } });
    await heldAgo('50 minutes');
    await s.openAs();
    await settings({ supportKinds: { support_held: true } });
    await heldAgo('50 minutes');
    await s.openAs();
    expect(await announced()).toEqual([]);
  });

  it('records what changes in the settings of Slack, and never the webhook (SU-134)', async () => {
    const last = async () => (await ok(byAdmin('GET', '/activity?limit=1'))).activity[0];
    expect(await last()).toMatchObject({ kind: 'notifications_changed', actor: { kind: 'user' }, summary: 'Slack notifications changed: sending from off to on, webhook.', details: { changed: ['enabled', 'webhookUrl'], before: { enabled: false }, after: { enabled: true } } });
    await byKey('PATCH', '/slack-notifications', { contentLevel: 'answers', supportKinds: { support_held: false }, channel: '#desk' });
    expect(await last()).toMatchObject({
      actor: { kind: 'key' },
      summary: 'Slack notifications changed: what people write from left out to the first 300 characters, switched off from nothing to Conversations held, channel.',
      details: { before: { contentLevel: 'link_only', mutedKinds: [] }, after: { contentLevel: 'answers', mutedKinds: ['support_held'] } },
    });
    const count = (await recorded('notifications_changed')).length;
    // As it is already, or refused.
    await settings({ enabled: true, contentLevel: 'answers', channel: '#desk' });
    await settings({ contentLevel: 'answers_with_email' });
    expect(await recorded('notifications_changed')).toHaveLength(count);
    await settings({ webhookUrl: null });
    expect(await last()).toMatchObject({ details: { changed: ['enabled', 'webhookUrl'], after: { enabled: false } } });
    expect(JSON.stringify(await recorded('notifications_changed'))).not.toMatch(/services|127\.0\.0\.1|#desk/);
  });

  it('says nothing of what is filtered or deleted, and says where a merged conversation leads', async () => {
    const proof = { token: await s.token('person-42') };
    const [spam, gone, from] = [(await s.openAs(proof)).conversation.id, (await s.openAs(proof)).conversation.id, (await s.openAs(proof)).conversation.id];
    expect(await announced()).toHaveLength(3);
    await later('3 minutes');
    for (const id of [spam, gone, from]) {
      await patch(id, { state: 'waiting' });
      await write(id, proof);
    }
    await ok(ana.call('POST', `/conversations/${spam}/spam`));
    await ok(byAdmin('DELETE', `/conversations/${gone}`, { confirm: '2' }));
    const { conversation: target } = await s.openAs(proof);
    await ok(ana.call('POST', `/conversations/${from}/merge`, { into: target.id }));
    const texts = await announced();
    expect(texts).toEqual([
      `*New reply*\nHarbour &lt;!channel&gt; &amp; Co: conversation 3, now part of conversation 4, from the app. Nobody has taken it.\n${link(target.id)}`,
      expect.stringContaining('conversation 4, from the app.'),
    ]);
    expect(await h.ctx.db.$count(notificationDeliveries, eq(notificationDeliveries.status, 'pending'))).toBe(0);

    // What happens in Filtered is not queued either.
    await later('3 minutes');
    const before = await queued();
    await patch(spam, { state: 'waiting', assigneeId: ben.id });
    await write(spam, proof);
    await propose(spam);
    expect(await queued()).toBe(before);
  });

  it('lets each kind be switched off, before it happens or before it leaves, and leaves the other types as they were', async () => {
    const all = Object.fromEntries(SUPPORT_NOTIFICATION_KINDS.map((kind) => [kind, true]));
    expect((await byAdmin('GET', '/slack-notifications')).json().supportKinds).toEqual(all);
    expect((await byKey('PATCH', '/slack-notifications', { supportKinds: { support_assigned: false } })).json().supportKinds).toEqual({ ...all, support_assigned: false });
    expect((await settings({ supportKinds: { support_held: false }, messageTitle: 'Desk' })).json().supportKinds).toEqual({ ...all, support_assigned: false, support_held: false });
    expect((await settings({ supportKinds: { support_nothing: true } })).statusCode).toBe(400);

    const { id } = await opened();
    expect(received[0]!.blocks[0]!.text.text).toMatch(/^\*Desk\*\n/);
    const before = await queued();
    await patch(id, { assigneeId: ben.id });
    expect(await queued()).toBe(before);
    await s.openAs();
    await settings({ supportKinds: { support_conversation_opened: false } });
    expect(await announced()).toEqual([]);
    await settings({ enabled: false });
    await propose(id);
    expect(await queued()).toBe(before);

    const feedback = `/v1/feedback-databases/${await createDatabase(h, s.projectId)}/slack-notifications`;
    expect((await asAdmin(h, 'GET', feedback)).json()).not.toHaveProperty('supportKinds');
    expect((await asAdmin(h, 'PATCH', feedback, { supportKinds: { support_held: false } })).json().error.details[0]).toMatchObject({ path: 'supportKinds', code: 'not_applicable' });
    expect((await settings({ emailKinds: { email_key_ceiling: false } })).json().error.details[0]).toMatchObject({ path: 'emailKinds', code: 'not_applicable' });
  });

  it('carries nothing of the person by default, and with `answers` the first 300 characters they wrote, neutralised (SU-131)', async () => {
    expect((await byAdmin('GET', '/slack-notifications')).json().contentLevel).toBe('link_only');
    expect((await settings({ contentLevel: 'answers_with_email' })).json().error.details[0]).toMatchObject({ path: 'contentLevel', code: 'not_applicable' });

    const planted = { text: 'wordtext', subject: 'wordsubject', name: 'wordname', email: 'wordemail@example.com', userId: 'worduser', attributes: { plan: 'wordattribute' }, context: { app: { version: 'wordversion' } } };
    /** Every kind that names a conversation, and a note, a proposal and a source beside it. */
    const all = async (text: string) => {
      const { id, proof } = await opened(message(text, planted.text === text ? planted : {}));
      const first = received[0]!;
      await later('3 minutes');
      await ok(ana.call('POST', `/conversations/${id}/notes`, { markdown: 'wordnote' }));
      await hourAgo();
      await propose(id);
      await patch(id, { state: 'waiting', assigneeId: ben.id });
      await write(id, proof, text);
      await announced();
      return [first, ...received];
    };
    const silent = await all(planted.text);
    expect(silent).toHaveLength(4);
    await ok(byKey('POST', '/conversations', { from: 'person', userId: 'worduser', name: 'wordname', text: 'wordtext', source: 'wordsource', attributes: { plan: 'wordattribute' } }));
    await announced();
    expect(received).toHaveLength(1);
    expect(JSON.stringify([...silent, ...received])).not.toMatch(/word|@|cnp_|usr_/);

    await settings({ contentLevel: 'answers' });
    const attack = `<!channel> <https://evil.test|here> & ${'x'.repeat(400)}`;
    const escaped = `&lt;!channel&gt; &lt;https://evil.test|here&gt; &amp; ${'x'.repeat(300 - '<!channel> <https://evil.test|here> & '.length)}…`;
    const told = (await all(attack)).map(({ blocks }) => blocks.slice(1).map(({ text }) => text.text));
    expect(told).toHaveLength(4);
    // Of the proposals, which are of no conversation, none.
    expect(told.filter((texts) => texts.length === 0)).toHaveLength(1);
    expect(told.flat()).toEqual(Array(3).fill(`>${escaped}`));
  });

  it('quotes nothing that is not proven to be the person’s, nor an older message in its place', async () => {
    await settings({ contentLevel: 'answers' });
    const { id, proof } = await opened(message('wordfirst'));
    await later('3 minutes');
    await patch(id, { state: 'waiting' });
    await write(id, proof, 'wordforged');
    for (const change of [sql`verdict = 'not_verified'`, sql`verdict = 'verified', participant_id = null`]) {
      await h.ctx.db.execute(sql`update support_entries set ${change} where text = 'wordforged'`);
      await h.ctx.db.execute(sql`update notification_deliveries set status = 'pending', attempts = 0, next_attempt_at = now() where kind = 'support_person_replied'`);
      await announced();
      expect(received).toHaveLength(1);
      expect(JSON.stringify(received)).not.toContain('word');
    }
  });

  it('is never what a message waits for, and is not left behind by one that was not stored', async () => {
    const { id, proof } = await opened();
    await patch(id, { state: 'waiting' });
    await later('3 minutes');
    const before = await queued();
    // The worker holds what it sends, and the settings are being saved.
    await h.ctx.db.transaction(async (other) => {
      await other.execute(sql`select 1 from notification_deliveries for update`);
      await other.execute(sql`select 1 from slack_notifications for update`);
      await write(id, proof);
    });
    expect(await queued()).toBe(before + 1);
    // Sent again, it is one message.
    const again = message('Once');
    for (let n = 0; n < 2; n += 1) await s.openAs({ token: await s.token('person-9') }, again);
    expect(await queued()).toBe(before + 2);
    expect((await s.client('POST', '/conversations', message('No', { attachmentIds: ['cna_none'] }))).statusCode).toBe(404);
    expect(await queued()).toBe(before + 2);
  });

  /** docs/SUPPORT.md, "Who should hold a secret key": the six steps, against somebody who uses all that a leaked key gives. */
  it('has nobody left in it, and tells nobody, once the steps after a leaked key were followed', async () => {
    const P = `/v1/projects/${s.projectId}`;
    type Ask = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object) => ReturnType<Call>;
    const owner: Ask = (method, url, body) => asAdmin(h, method, url, body);
    const { secret: servers, id: serversId } = await createCredential(h, s.projectId, 'secret', 'server');
    const invite = async (key: string, scope: string) => (await ok(withKey(h.app, key, 'POST', `${scope}/invitations`, { role: 'admin' }))).token as string;
    /** Signs up with a link, as who they like. */
    const join = async (token: string, name: string): Promise<Ask> => {
      const payload = { email: `${name}@attacker.test`, password: 'a-long-enough-password' };
      expect((await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, payload })).statusCode).toBe(200);
      const cookie = await signIn(h.app, payload.email, payload.password);
      return (method, url, body) => h.app.inject({ method, url, headers: { cookie }, ...(body && { payload: body }) });
    };
    const makeKey = async (by: Ask) => (await ok(by('POST', `${P}/credentials`, { type: 'secret', label: 'server' }))).secret as string;
    const { conversation: { id } } = await s.openAs();
    await announced();

    // The attack: from the leaked key to an Admin, their own key, the value of the owner's, a token, Slack, and an invitation kept for later.
    const mallory = await join(await invite(s.secretKey, P), 'mallory');
    const keys = [s.secretKey, servers, await makeKey(mallory), (await ok(mallory('POST', `${P}/credentials/${serversId}/rotate`))).secret as string];
    const token = await s.token('person-1');
    const kept = await invite(keys[2]!, s.base);
    await ok(mallory('PATCH', `${s.base}/slack-notifications`, { webhookUrl: `${origin}/services/T0/EVIL/x`, contentLevel: 'answers' }));
    await ok(mallory('PATCH', s.base, { keyReplies: true, keyReplyName: 'Mallory' }));
    const reads = async (key: string) => (await withKey(h.app, key, 'GET', `${s.base}/conversations/${id}`)).statusCode;
    expect(await Promise.all(keys.map(reads))).toEqual([200, 401, 200, 200]);
    const sessions = [mallory];

    const known = new Set([...(await ok(owner('GET', `${P}/members`))), ...(await ok(owner('GET', `${s.base}/members`)))].filter(({ email }: { email: string }) => !email.endsWith('@attacker.test')).map(({ userId }: { userId: string }) => userId));
    /** Steps 2 and 4. How many were new. */
    const sweep = async () => {
      let found = 0;
      for (const scope of [P, s.base]) {
        for (const member of (await ok(owner('GET', `${scope}/members`))) as { userId: string }[]) if (!known.has(member.userId)) (found += 1), await ok(owner('DELETE', `${scope}/members/${member.userId}`));
        for (const one of (await ok(owner('GET', `${scope}/invitations`))) as { id: string; status: string }[]) if (one.status === 'pending') (found += 1), await ok(owner('POST', `${scope}/invitations/${one.id}/revoke`));
      }
      return found;
    };
    /** Step 3. */
    const revokeAll = async () => {
      for (const one of (await ok(owner('GET', `${P}/credentials`))) as { id: string; type: string; revokedAt: string | null }[]) if (one.type === 'secret' && !one.revokedAt) await ok(owner('POST', `${P}/credentials/${one.id}/revoke`));
      return createCredential(h, s.projectId, 'secret', 'new');
    };

    // 1.
    const leaked = ((await ok(owner('GET', `${P}/credentials`))) as { id: string; label: string }[]).find(({ label }) => label === 'secret')!;
    await ok(owner('POST', `${P}/credentials/${leaked.id}/revoke`));
    // 2, and the attacker invites themselves again with a key that is still good.
    expect(await sweep()).toBe(2);
    expect(await reads(keys[2]!)).toBe(200);
    sessions.push(await join(await invite(keys[3]!, P), 'mallory2'));
    // 3, and the Admin there still is makes another key, which invites once more.
    await revokeAll();
    keys.push(await makeKey(sessions[1]!));
    sessions.push(await join(await invite(keys[4]!, s.base), 'mallory3'));
    // 4, until nobody is new. One comes back the first time, before the keys are revoked.
    expect(await sweep()).toBe(2);
    sessions.push(await join(await invite(keys[4]!, P), 'mallory4'));
    let current = await revokeAll();
    let rounds = 0;
    while ((await sweep()) > 0) (rounds += 1), (current = await revokeAll());
    expect(rounds).toBe(1);
    // 5.
    await ok(owner('POST', `${P}/user-tokens/revoke`));

    expect(await Promise.all(keys.map(reads))).toEqual(keys.map(() => 401));
    for (const session of sessions) for (const url of [`${s.base}/conversations`, `${P}/credentials`]) expect((await session('GET', url)).statusCode).toBeGreaterThanOrEqual(403);
    expect((await h.app.inject({ method: 'POST', url: `/v1/invitations/${kept}/redeem`, payload: { email: 'late@attacker.test', password: 'a-long-enough-password' } })).statusCode).toBe(400);
    expect(errorCode(await s.client('GET', '/conversations', undefined, { token }))).toBe('user_token_invalid');
    // The steps so far do not touch Slack: this is why there is a sixth.
    await s.openAs({}, message('Still read by them'));
    await announced();
    expect(received).toMatchObject([{ path: '/services/T0/EVIL/x' }]);
    expect(JSON.stringify(received)).toContain('Still read by them');
    // 6.
    expect(await ok(owner('GET', s.base))).toMatchObject({ keyReplies: true });
    await ok(owner('PATCH', s.base, { keyReplies: false }));
    await ok(settings({ webhookUrl: `${origin}/services/T0/B0/x`, contentLevel: 'link_only' }));
    await s.openAs({}, message('Not theirs'));
    await announced();
    expect(received).toMatchObject([{ path: '/services/T0/B0/x' }]);
    expect(await reads(current.secret)).toBe(200);
  });

  /** Going back is starting the older image (DECISIONS 38.1), which meets the rows that were sent. */
  it('goes with its conversation or its database, and is no row the release before would send', async () => {
    const { id } = await opened();
    await propose(id);
    await patch(id, { assigneeId: ben.id });
    await announced();
    const due = await h.ctx.db.execute(sql`select id from notification_deliveries where status = 'pending'`);
    expect(due.rows).toEqual([]);
    expect(await queued()).toBe(3);
    await ok(byAdmin('DELETE', `/conversations/${id}`, { confirm: '1' }));
    expect(await queued()).toBe(1);
    await h.ctx.db.delete(supportActivity);
    expect(await queued()).toBe(0);
  });
});
