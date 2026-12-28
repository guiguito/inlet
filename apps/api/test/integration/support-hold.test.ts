import type { FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import type { AppContext } from '../../src/context.js';
import { supportActivity, supportConversations, supportDatabases, supportDeliveries } from '../../src/db/schema.js';
import { beginHold, releaseHold } from '../../src/services/email/hold.js';
import { takeMail } from '../../src/services/email/inbound/mail.js';
import { registerContentSource } from '../../src/services/email/outgoing.js';
import { forgetSecretContent } from '../../src/services/email/secret-content.js';
import { solveSilent } from '../../src/services/support/changes.js';
import { carryNews, missedNews } from '../../src/services/support/delivery-news.js';
import { beginSupportHold } from '../../src/services/support/hold.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { supportSource } from '../../src/services/support/support-mail.js';
import { asAdmin, errorCode } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { every } from '../setup/fake-provider.js';
import { deliver, messagesOf } from '../setup/mail.js';
import { message, setupSupport, type SupportSetup } from '../setup/support.js';
import { setupMail, type MailSetup } from '../setup/support-mail.js';

/** A support database restored from a backup, and its release (section 11, the criterion of section 12), beside the email database it is linked to. */

const LABEL = '2026-12-28';

describe('a restore of a support database under INLET_EMAIL_HOLD', () => {
  let h: Harness;
  let s: SupportSetup;
  let m: MailSetup;
  /** The same database, as the server started on it with the label. */
  let held: AppContext;
  let app: FastifyInstance;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
    held = { ...h.ctx, env: { ...h.ctx.env, INLET_EMAIL_HOLD: LABEL } };
    app = await buildApp(held);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await h.close();
  });
  beforeEach(async () => {
    await h.reset();
    registerContentSource('support', supportSource);
    s = await setupSupport(h);
    m = await setupMail(h, s);
  });

  const start = async (ctx = held) => {
    await beginSupportHold(ctx);
    await beginHold(ctx);
  };
  /** On the restored server. */
  const call = (method: 'GET' | 'POST' | 'PATCH', path: string, body?: object, headers: Record<string, string> = { cookie: h.cookie }) => app.inject({ method, url: `${s.base}${path}`, headers, ...(body ? { payload: body } : {}) });
  const ok = async (method: 'GET' | 'POST' | 'PATCH', path: string, body?: object) => {
    const answer = await call(method, path, body);
    if (answer.statusCode >= 300) throw new Error(`${method} ${path} ${answer.statusCode}: ${answer.body}`);
    return answer.json();
  };
  const release = (label = LABEL) => call('POST', '/hold/release', { label });
  const releaseEmail = async () => {
    // No list of a provider is read in a test.
    await h.ctx.db.execute(sql`update email_connections set suppressions_read_at = now()`);
    await releaseHold(held, m.emailId, { kind: 'user', userId: (await h.ctx.db.execute<{ id: string }>(sql`select id from users limit 1`)).rows[0]!.id, email: 'admin@inlet.test' }, LABEL);
  };
  const reply = async (id: string, markdown: string, via = app): Promise<string> => {
    const [row] = await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, id));
    const answer = await via.inject({ method: 'POST', url: `${s.base}/conversations/${id}/replies`, headers: { cookie: h.cookie }, payload: { markdown, lastSeen: row!.lastPosition } });
    if (answer.statusCode !== 201) throw new Error(answer.body);
    return answer.json().id;
  };
  /** Every pass of both workers that could send, give up or tell. */
  const everythingRuns = async (ctx = held) => {
    // Past the half minute that one waits which could not be queued, which this process remembers and a restarted one would not.
    await releaseDueReplies(ctx, Date.now() + 60_000);
    await deliver(ctx);
    await forgetSecretContent(ctx);
    await carryNews(ctx);
    await missedNews(ctx);
    await takeMail(ctx);
  };
  const daysPass = (days: number) =>
    h.ctx.db.execute(sql`
      with a as (update support_entries set created_at = created_at - make_interval(days => ${days}), leaves_at = leaves_at - make_interval(days => ${days}), released_at = released_at - make_interval(days => ${days})),
           b as (update email_messages set created_at = created_at - make_interval(days => ${days}), scheduled_at = scheduled_at - make_interval(days => ${days}), not_before = not_before - make_interval(days => ${days}))
      update support_deliveries set due_at = due_at - make_interval(days => ${days})`);
  const standing = async () => Object.fromEntries((await h.ctx.db.select().from(supportDeliveries)).map(({ entryId, state }) => [entryId, state]));
  const left = () => m.fake.accepted.map(({ text }) => text);
  const again = (id: string, entry: string) => call('POST', `/conversations/${id}/replies/${entry}/resend`, { mayReceiveTwice: true });

  /** What a backup holds that was taken while replies were on their way. */
  async function backup() {
    const person = async (n: number) => (await m.begun({ from: `p${n}@example.org`, returnPath: `p${n}@example.org` })).id;
    const people = [await person(0), await person(1), await person(2), await person(3)] as const;
    const gone = await reply(people[0], 'gone', h.app);
    await everythingRuns(h.ctx);
    expect(await standing()).toEqual({ [gone]: 'sent' });
    const queued = await reply(people[1], 'queued', h.app);
    await releaseDueReplies(h.ctx, Date.now() + 11_000);
    const { rows: [link] } = await h.ctx.db.execute<{ id: string }>(sql`select receiving_domain_id as id from support_databases`);
    const unqueued = await reply(people[2], 'unqueued', h.app);
    await h.ctx.db.update(supportDatabases).set({ receivingDomainId: null });
    await releaseDueReplies(h.ctx, Date.now() + 11_000);
    await h.ctx.db.update(supportDatabases).set({ receivingDomainId: link!.id });
    const leaving = await reply(people[3], 'leaving', h.app);
    m.fake.accepted.length = 0;
    return { people, gone, queued, unqueued, leaving };
  }

  it.each(['support first', 'email first'])('sends nothing until both are released, %s, then asks a person about each reply that waited (section 12)', async (order) => {
    const { people, gone, queued, unqueued, leaving } = await backup();
    await start();
    await everythingRuns();
    const fresh = await reply(people[0], 'fresh');
    await everythingRuns();
    await start();
    await everythingRuns();
    expect(left()).toEqual([]);
    expect(await standing()).toEqual({ [gone]: 'sent', [queued]: 'waiting', [unqueued]: 'waiting', [leaving]: 'waiting', [fresh]: 'waiting' });
    const page = await ok('GET', '/hold');
    expect(page).toMatchObject({ held: true, label: LABEL, waiting: { fromBackup: 3, acceptedSince: 1 }, toDecide: { replies: 3 }, emailDatabaseHeld: true, notice: expect.stringContaining('unknown') });
    expect(page.toDecide.conversations.map(({ id, entryIds }: { id: string; entryIds: string[] }) => [id, entryIds])).toEqual([[people[1], [queued]], [people[2], [unqueued]], [people[3], [leaving]]]);
    expect((await ok('GET', '')).hold).toEqual({ label: LABEL, since: page.since });

    const both = [() => release(), releaseEmail];
    if (order === 'email first') both.reverse();
    await both[0]!();
    await everythingRuns();
    expect(left()).toEqual([]);
    await both[1]!();
    await everythingRuns();
    expect(left()).toEqual(['fresh']);
    expect(await standing()).toEqual({ [gone]: 'sent', [queued]: 'unknown', [unqueued]: 'unknown', [leaving]: 'unknown', [fresh]: 'sent' });
    expect(await ok('GET', '/hold')).toMatchObject({ held: false, waiting: null, toDecide: { replies: 3 }, emailDatabaseHeld: false, notice: null });
    expect((await ok('GET', '')).hold).toBeNull();
    // Nobody is told of a failure: it is none.
    expect((await h.ctx.db.select().from(supportConversations)).map(({ state }) => state)).toEqual(['waiting', 'waiting', 'waiting', 'waiting']);

    // Of each a person decides, and is asked first.
    expect(errorCode(await call('POST', `/conversations/${people[1]}/replies/${queued}/resend`, {}))).toBe('confirmation_mismatch');
    expect((await again(people[1], queued)).statusCode).toBe(200);
    await everythingRuns();
    await everythingRuns();
    expect(left()).toEqual(['fresh', 'queued']);
    expect((await ok('GET', '/hold')).toDecide).toMatchObject({ replies: 2 });
  });

  it.each(['support first', 'email first'])('asks a person too about a reply that was in doubt already, or with the provider, %s', async (order) => {
    const doubt = (await m.begun({ from: 'doubt@example.org', returnPath: 'doubt@example.org' })).id;
    const handed = (await m.begun({ from: 'handed@example.org', returnPath: 'handed@example.org' })).id;
    m.fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'no answer' });
    const inDoubt = await reply(doubt, 'in doubt', h.app);
    await releaseDueReplies(h.ctx, Date.now() + 60_000);
    await deliver(h.ctx);
    await carryNews(h.ctx);
    expect(await standing()).toEqual({ [inDoubt]: 'unknown' });
    expect((await h.ctx.db.execute(sql`select 1 from email_send_batches where resolve_at is not null`)).rows).toHaveLength(1);
    // It answers nobody who did not have the first: it may not have left either.
    const second = await reply(doubt, 'second', h.app);
    m.fake.answer = () => undefined;
    // In the hands of the provider when the backup was taken: its message is found in doubt during the hold, with no reason of its own.
    const under = await reply(handed, 'handed over', h.app);
    await releaseDueReplies(h.ctx, Date.now() + 60_000);
    await start();
    await h.ctx.db.execute(sql`update support_emails set moved_at = now() where message_id = (select message_id from support_deliveries where entry_id = ${under})`);
    await h.ctx.db.execute(sql`update email_messages set state = 'unknown', state_reason = null where id = (select message_id from support_deliveries where entry_id = ${under})`);
    await everythingRuns();
    const asked = async () => (await ok('GET', '/hold')).toDecide;
    expect(await asked()).toMatchObject({ replies: 3, conversations: [{ id: doubt, entryIds: [inDoubt, second].toSorted() }, { id: handed, entryIds: [under] }] });
    const both = [() => release(), releaseEmail];
    if (order === 'email first') both.reverse();
    for (const one of both) {
      await one();
      await everythingRuns();
    }
    expect(left()).toEqual([]);
    expect(await standing()).toEqual({ [inDoubt]: 'unknown', [second]: 'unknown', [under]: 'unknown' });
    expect((await asked()).replies).toBe(3);
  });

  describe('what is still to decide', () => {
    const change = async (path: string, body: object) => expect((await call('PATCH', path, body)).statusCode).toBeLessThan(300);
    const asked = async () => (await ok('GET', '/hold')).toDecide.conversations.flatMap(({ entryIds }: { entryIds: string[] }) => entryIds).toSorted();

    it.each(['support first', 'email first'])('leaves out what was solved or answered since, during the hold and after the release, %s', async (order) => {
      const { people, queued, unqueued, leaving } = await backup();
      // Solved by the reply itself, in the backup: nobody has decided anything.
      const solving = (await m.begun({ from: 'solved@example.org', returnPath: 'solved@example.org' })).id;
      const answer = await h.app.inject({ method: 'POST', url: `${s.base}/conversations/${solving}/replies`, headers: { cookie: h.cookie }, payload: { markdown: 'solving', lastSeen: (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, solving)))[0]!.lastPosition, then: 'solve' } });
      const solved = answer.json().id as string;
      await start();
      await everythingRuns();
      expect(await asked()).toEqual([queued, unqueued, leaving, solved].toSorted());
      await change(`/conversations/${people[1]}`, { state: 'solved' });
      expect(await asked()).toEqual([unqueued, leaving, solved].toSorted());
      const both = [() => release(), releaseEmail];
      if (order === 'email first') both.reverse();
      for (const one of both) {
        await one();
        await everythingRuns();
      }
      expect(await asked()).toEqual([unqueued, leaving, solved].toSorted());
      await reply(people[2], 'Did you get my answer?');
      expect(await asked()).toEqual([leaving, solved].toSorted());
      await change(`/conversations/${people[3]}`, { state: 'solved' });
      // One that is solved already is opened, then solved.
      await change(`/conversations/${solving}`, { state: 'open' });
      expect(await asked()).toEqual([solved]);
      await change(`/conversations/${solving}`, { state: 'solved' });
      expect((await ok('GET', '/hold')).toDecide).toEqual({ replies: 0, conversations: [] });
    });

    it('keeps what Inlet solved by itself, and two of one conversation of which neither answers the other', async () => {
      const { people, queued, unqueued, leaving } = await backup();
      const second = await reply(people[3], 'second', h.app);
      await start();
      await everythingRuns();
      await release();
      await h.ctx.db.update(supportDatabases).set({ autoSolveDays: 1 });
      await solveSilent(held, Date.now() + 3 * 86_400_000);
      expect((await h.ctx.db.select().from(supportConversations)).map(({ state }) => state)).toEqual(['solved', 'solved', 'solved', 'solved']);
      expect(await asked()).toEqual([queued, unqueued, leaving, second].toSorted());
    });

    it('leaves out what its person has read in the application, and not what somebody else was to receive', async () => {
      const { conversation, participantSecret } = await s.openAs({}, message('It crashes', { email: 'bo@example.net' }));
      const proof = { secret: participantSecret! };
      await m.admin('POST', `${s.base}/conversations/${conversation.id}/participants`, { email: 'lea@example.net' });
      const waited = await reply(conversation.id, 'to both', h.app);
      await start();
      await everythingRuns();
      await release();
      expect((await h.ctx.db.select().from(supportDeliveries)).map(({ state }) => state)).toEqual(['unknown', 'unknown']);
      const { entries } = (await s.client('GET', `/conversations/${conversation.id}`, undefined, proof)).json();
      await s.client('POST', `/conversations/${conversation.id}/read`, { position: entries.at(-1).position }, proof);
      expect(await asked()).toEqual([waited]);
      await h.ctx.db.execute(sql`delete from support_deliveries where participant_id in (select id from support_participants where added_at is not null)`);
      expect(await asked()).toEqual([]);
    });
  });

  it.each(['unlinking', 'the deletion of the email database'])('says that nobody knows of what waited in the backup, after %s during the hold, and asks before it is sent again', async (how) => {
    const { people, queued, unqueued, leaving } = await backup();
    await start();
    const fresh = await reply(people[0], 'fresh');
    const unlink = (query = '') =>
      how === 'unlinking'
        ? app.inject({ method: 'DELETE', url: `${s.base}/channel${query}`, headers: { cookie: h.cookie } })
        : app.inject({ method: 'DELETE', url: `/v1/email-databases/${m.emailId}${query}`, headers: { cookie: h.cookie }, payload: { confirm: 'Letters' } });
    expect(errorCode(await unlink())).toBe('support_replies_pending');
    expect((await unlink('?acceptLosingReplies=true')).statusCode).toBeLessThan(300);
    await everythingRuns();
    expect(await standing()).toMatchObject({ [queued]: 'unknown', [unqueued]: 'unknown', [leaving]: 'unknown', [fresh]: 'failed' });
    expect((await ok('GET', '/hold')).toDecide.replies).toBe(3);
    expect((await h.ctx.db.select().from(supportActivity).where(eq(supportActivity.kind, 'channel_unlinked')))[0]!.details).toMatchObject({ repliesLost: 1 });
    // No failure opens these conversations.
    for (const id of people.slice(1)) expect((await ok('GET', `/conversations/${id}`)).state).toBe('waiting');
    expect(errorCode(await call('POST', `/conversations/${people[1]}/replies/${queued}/resend`, {}))).toBe('confirmation_mismatch');
  });

  it('is released by a signed-in Admin alone, with its label, and says from when to when messages may be missing', async () => {
    await backup();
    const before = Date.now();
    await start();
    expect(errorCode(await call('POST', '/hold/release', { label: LABEL }, { authorization: `Bearer ${s.secretKey}` }))).toBe('insufficient_scope');
    expect((await call('GET', '/hold', undefined, { authorization: `Bearer ${s.secretKey}` })).statusCode).toBe(200);
    expect(errorCode(await release('another'))).toBe('confirmation_mismatch');
    expect(errorCode(await asAdmin(h, 'POST', `${s.base}/hold/release`, { label: LABEL }))).toBe('sending_state_conflict');
    const { mailMissing: missing, lastActivityAt, since } = await ok('GET', '/hold');
    expect(missing).toEqual({ from: lastActivityAt, until: since });
    expect(Date.parse(missing.from)).toBeLessThanOrEqual(before);
    expect(Date.parse(missing.from)).toBeGreaterThan(before - 60_000);
    expect(Date.parse(missing.until)).toBeGreaterThanOrEqual(before - 1_000);
    // Each is released apart, and a monitor is told of both.
    const health = async () => (await app.inject({ url: '/v1/health' })).json();
    expect(await health()).toMatchObject({ status: 'ok', heldEmailDatabases: 1, heldSupportDatabases: 1 });
    const released = await release();
    expect(await health()).toMatchObject({ heldEmailDatabases: 1, heldSupportDatabases: 0 });
    expect((await h.app.inject({ url: '/v1/health' })).json()).not.toHaveProperty('heldSupportDatabases');
    expect(released.json()).toMatchObject({ held: false, mailMissing: missing });
    expect((await release()).statusCode).toBe(200);
    const said = await h.ctx.db.select().from(supportActivity).where(eq(supportActivity.kind, 'restore_released'));
    expect(said.map(({ details }) => details)).toEqual([{ label: LABEL, lastActivityAt, heldSince: since, unknown: 3 }]);
    expect((await ok('GET', '/activity')).activity[0].summary).toBe('It was released after a restore. 3 replies may have left or not, and are sent again only by a person.');
  });

  it('an address that is changed while it is held leaves the time from which a reply of the backup waits', async () => {
    const { people, queued } = await backup();
    await start();
    const at = async () => (await h.ctx.db.select().from(supportDeliveries).where(eq(supportDeliveries.entryId, queued)))[0]!;
    const before = await at();
    expect(before.messageId).not.toBeNull();
    const person = await m.requester(people[1]);
    expect((await call('PATCH', `/conversations/${people[1]}/participants/${person.id}`, { email: 'other@example.org' })).statusCode).toBe(204);
    expect(await at()).toMatchObject({ messageId: null, reason: 'restored_from_backup', stateAt: before.stateAt });
  });

  it('gives up nothing while it is held, however long that lasts, and sends afterwards what was written meanwhile', async () => {
    const { people, unqueued, leaving, queued } = await backup();
    await daysPass(3);
    await start();
    await everythingRuns();
    const fresh = await reply(people[0], 'fresh');
    // A person has decided already.
    await release();
    expect((await again(people[2], unqueued)).statusCode).toBe(200);
    await everythingRuns();
    // Stopped for days, and started again.
    await daysPass(3);
    await start();
    await everythingRuns();
    expect(left()).toEqual([]);
    expect(await standing()).toMatchObject({ [fresh]: 'waiting', [unqueued]: 'waiting', [leaving]: 'unknown', [queued]: 'unknown' });
    await releaseEmail();
    // Its day in the email queue begins now too.
    await releaseDueReplies(held, Date.now() + 60_000);
    await forgetSecretContent(held);
    await everythingRuns();
    expect(left().toSorted()).toEqual(['fresh', 'unqueued']);
  });

  it('keeps the decision of a person who sends one again before the release', async () => {
    const { people, gone, leaving } = await backup();
    await h.ctx.db.execute(sql`update support_deliveries set state = 'failed', reason = 'expired', failure_told_at = now() where entry_id = ${gone}`);
    await h.ctx.db.execute(sql`update email_messages set state = 'failed', state_reason = 'rejected' where id = (select message_id from support_deliveries where entry_id = ${gone})`);
    await start();
    expect((await again(people[0], gone)).statusCode).toBe(200);
    // Whatever changes the address of one that waited: it may have gone to the old one.
    await h.ctx.db.execute(sql`update support_participants set email = 'moved@example.org' where conversation_id = ${people[3]}`);
    await release();
    await releaseEmail();
    await everythingRuns();
    expect(left()).toEqual(['gone']);
    expect(await standing()).toMatchObject({ [leaving]: 'unknown' });
  });

  it('shows replies in the application meanwhile, and what is read there leaves by no email', async () => {
    const { conversation, participantSecret } = await s.openAs({}, message('It crashes', { email: 'bo@example.net' }));
    const proof = { secret: participantSecret! };
    const waited = await reply(conversation.id, 'from the backup', h.app);
    await start();
    await everythingRuns();
    const { entries } = (await s.client('GET', `/conversations/${conversation.id}`, undefined, proof)).json();
    expect(entries.at(-1)).toMatchObject({ id: waited, text: 'from the backup' });
    await s.client('POST', `/conversations/${conversation.id}/read`, { position: entries.at(-1).position }, proof);
    await release();
    expect(await standing()).toEqual({ [waited]: 'canceled' });
    expect((await ok('GET', '/hold')).toDecide.replies).toBe(0);
  });

  it('acknowledges nothing while it is held, nor afterwards what the backup had received', async () => {
    await m.admin('PATCH', s.base, { acknowledges: true, acknowledgements: { en: 'We have it.' } });
    await m.arrive({ from: 'old@example.org', returnPath: 'old@example.org' }, false);
    await start();
    await releaseEmail();
    await m.arrive({ from: 'during@example.org', returnPath: 'during@example.org' }, false);
    await h.ctx.db.execute(sql`update email_inbound_mail set next_attempt_at = now() + interval '1 hour' where recipient is not null and notice ->> 'from' = 'old@example.org'`);
    await takeMail(held);
    await release();
    await h.ctx.db.execute(sql`update email_inbound_mail set next_attempt_at = now()`);
    await takeMail(held);
    expect(await m.conversations()).toHaveLength(2);
    expect(await messagesOf(h.ctx, m.emailId)).toEqual([]);
    await m.arrive({ from: 'new@example.org', returnPath: 'new@example.org' }, false);
    await takeMail(held);
    await deliver(held);
    expect(left()).toEqual(['We have it.']);
  });

  it('says to who is about to reply that no email leaves, until both are released', async () => {
    const { id } = await m.begun();
    const isHeld = async () => (await ok('GET', `/conversations/${id}/reach`)).held;
    await start();
    expect(await isHeld()).toBe(true);
    await release();
    expect(await isHeld()).toBe(true);
    await releaseEmail();
    expect(await isHeld()).toBe(false);
  });

  it('tests no address while it is held', async () => {
    await start();
    const test = () => call('POST', `/addresses/${m.addressId}/test`);
    expect(errorCode(await test())).toBe('connection_not_ready');
    await release();
    expect(errorCode(await test())).toBe('connection_not_ready');
    await releaseEmail();
    expect((await test()).statusCode).toBe(200);
  });

  it('holds neither a new support database, nor those of an upgrade under the label of an earlier restore, and holds a second restore', async () => {
    await start();
    const made = (await app.inject({ method: 'POST', url: `/v1/projects/${s.projectId}/support-databases`, headers: { cookie: h.cookie }, payload: { name: 'New' } })).json();
    expect(made.hold).toBeNull();
    // As a version without a hold for support left it.
    await release();
    await releaseEmail();
    await h.ctx.db.update(supportDatabases).set({ holdLabel: null, releasedHoldLabel: null, holdLabelsIn: null, holdSince: null, holdLastActivityAt: null });
    await start();
    expect((await ok('GET', '')).hold).toBeNull();
    expect(await ok('GET', '/hold')).toMatchObject({ held: false, since: null, mailMissing: null });
    // A dump restored in another database of PostgreSQL, under a used label.
    await h.ctx.db.execute(sql`update support_databases set hold_labels_in = 1`);
    await h.ctx.db.execute(sql`update email_databases set hold_labels_in = 1`);
    await start();
    expect((await ok('GET', '')).hold).toMatchObject({ label: LABEL });
  });

  it('lets everything leave when the label is taken away before the release', async () => {
    await backup();
    await start();
    await start(h.ctx);
    // Nobody is asked about what leaves by itself.
    expect((await asAdmin(h, 'GET', `${s.base}/hold`)).json()).toMatchObject({ held: false, toDecide: { replies: 0, conversations: [] } });
    await everythingRuns(h.ctx);
    expect(left().toSorted()).toEqual(['leaving', 'queued', 'unqueued']);
  });
});
