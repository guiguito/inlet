import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { emailConnections, supportConversations, supportDatabases, supportDeliveries, supportEmails, supportEntries, supportParticipants } from '../../src/db/schema.js';
import { registerContentSource } from '../../src/services/email/outgoing.js';
import { forgetSecretContent } from '../../src/services/email/secret-content.js';
import { carryNews, missedNews, missedSql } from '../../src/services/support/delivery-news.js';
import { followAddresses } from '../../src/services/support/deliveries.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { supportSource } from '../../src/services/support/support-mail.js';
import { asAdmin, errorCode, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { every } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { deliver, messagesOf, settleEvents } from '../setup/mail.js';
import { addMember, message, setupSupport, type Member, type SupportSetup } from '../setup/support.js';
import { setupMail, type MailSetup } from '../setup/support-mail.js';

/** What became of a reply sent by email, and sending it again (SU-012, SU-050, SU-056, SU-068, SU-069). */

const SECOND = 1_000;

describe('what became of a reply', () => {
  let h: Harness;
  let s: SupportSetup;
  let m: MailSetup;
  let ana: Member;
  let events = 0;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    registerContentSource('support', supportSource);
    s = await setupSupport(h);
    m = await setupMail(h, s);
    ana = await addMember(h, s, 'ana');
  });

  const row = async (id: string) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, id)))[0]!;
  const sent = async (id: string, markdown = 'It is fixed', over: object = {}): Promise<string> => {
    const answer = await ana.call('POST', `/conversations/${id}/replies`, { markdown, lastSeen: (await row(id)).lastPosition, ...over });
    if (answer.statusCode !== 201) throw new Error(answer.body);
    return answer.json().id;
  };
  const release = () => releaseDueReplies(h.ctx, Date.now() + 11 * SECOND);
  const replied = async (id: string, markdown?: string, over?: object): Promise<string> => {
    const entry = await sent(id, markdown, over);
    await release();
    return entry;
  };
  const mail = () => messagesOf(h.ctx, m.emailId);
  const later = (minutes = 11) => h.ctx.db.execute(sql`update email_messages set not_before = not_before - make_interval(mins => ${minutes})`);
  const leave = async () => {
    await later();
    await deliver(h.ctx);
    await carryNews(h.ctx);
  };
  /** What the provider says of a message, and the pass that carries it. */
  const event = async (messageId: string, type: string, more: object = {}, carried = true) => {
    events += 1;
    await h.ctx.db.execute(sql`insert into email_provider_events (connection_id, email_database_id, event_id, payload) values (${m.connectionId}, ${m.emailId}, ${`evt_${events}`}, ${JSON.stringify({ id: `evt_${events}`, type, reference: messageId, ...more })}::jsonb)`);
    await settleEvents(h.ctx);
    if (carried) await carryNews(h.ctx);
  };
  const bounce = (messageId: string, bounceClass = 'soft') => event(messageId, 'bounced', { bounceClass });
  const delivered = (messageId: string) => event(messageId, 'delivered');
  const last = async () => (await mail()).at(-1)!.id;
  const how = async (id: string, entryId: string) => (await m.read(id)).entries.find((one: { id: string }) => one.id === entryId).deliveries as { participantId: string; state: string; reason: string | null; readAt: string | null }[];
  const states = async (id: string, entryId: string) => (await how(id, entryId)).map(({ state }) => state);
  const activities = async (id: string, kind?: string) => (await m.entries(id)).filter((one) => one.kind === 'activity' && (!kind || one.activityKind === kind)).map(({ activityKind, details, userId }) => ({ kind: activityKind, details: details as Record<string, unknown>, by: userId }));
  const inApp = async (over: object = { email: 'bo@example.net' }) => {
    const { conversation, participantSecret } = await s.openAs({}, message('It crashes', over));
    return { id: conversation.id, proof: { secret: participantSecret! } };
  };
  const markRead = async (id: string, entryId: string, proof: { secret: string }) => {
    const [at] = await h.ctx.db.select({ at: supportEntries.clientPosition }).from(supportEntries).where(eq(supportEntries.id, entryId));
    expect((await s.client('POST', `/conversations/${id}/read`, { position: at!.at }, proof)).statusCode).toBe(204);
  };
  const addLea = (id: string) => h.ctx.db.insert(supportParticipants).values({ id: 'prt_lea', supportDatabaseId: s.databaseId, conversationId: id, isRequester: false, email: 'lea@example.com', emailCertainty: 'claimed', addedBy: ana.id, addedAt: new Date() });
  const messageTo = async (address: string) => (await mail()).filter((one) => one.address === address).at(-1)!.id;
  const moveTo = async (id: string, email: string) => {
    await h.ctx.db.update(supportParticipants).set({ email }).where(and(eq(supportParticipants.conversationId, id), eq(supportParticipants.isRequester, true)));
    await h.ctx.db.transaction((tx) => followAddresses(tx, { id, supportDatabaseId: s.databaseId }));
  };
  const again = (id: string, entryId: string, body: object = {}, by: Member['call'] = ana.call) => by('POST', `/conversations/${id}/replies/${entryId}/resend`, body);

  describe('its states (SU-068)', () => {
    it('follows its message, once for each piece of news', async () => {
      const { id } = await m.begun();
      const entry = await replied(id);
      expect(await how(id, entry)).toMatchObject([{ state: 'waiting' }]);
      await leave();
      expect(await how(id, entry)).toMatchObject([{ state: 'sent', reason: null }]);
      await delivered(await last());
      expect(await how(id, entry)).toMatchObject([{ state: 'delivered' }]);
      expect((await h.ctx.db.select().from(supportEmails))[0]!.movedAt).toBeNull();
      expect((await row(id)).state).toBe('waiting');
      expect(await activities(id, 'email_outcome')).toEqual([]);
    });

    it.each([['rejected', 'failed', 'rejected'], ['unknown', 'unknown', null]] as const)('of a message the provider answers %s to', async (outcome, state, reason) => {
      const { id } = await m.begun();
      m.fake.answer = ({ messages }) => every(messages, { outcome, diagnostic: 'no' });
      const entry = await replied(id);
      await leave();
      expect(await how(id, entry)).toMatchObject([{ state, reason }]);
      expect((await row(id)).state).toBe(state === 'failed' ? 'open' : 'waiting');
      // In doubt, it turns out to have arrived.
      await delivered(await last());
      expect(await states(id, entry)).toEqual(['delivered']);
    });

    it('is canceled by reading after an attempt, and delivered when that attempt had reached them', async () => {
      const { id, proof } = await inApp();
      const entry = await replied(id);
      m.fake.answer = ({ messages }) => every(messages, { outcome: 'retry', diagnostic: 'later' });
      await leave();
      expect(await states(id, entry)).toEqual(['waiting']);
      await markRead(id, entry, proof);
      await carryNews(h.ctx);
      expect(await how(id, entry)).toMatchObject([{ state: 'canceled', reason: 'read_in_application', readAt: expect.any(String) }]);
      await delivered(await last());
      expect(await how(id, entry)).toMatchObject([{ state: 'delivered', reason: null, readAt: expect.any(String) }]);
      expect((await row(id)).state).toBe('waiting');
    });

    it('shows each reply of one email as the others, but one that was read and taken out of it', async () => {
      const { id, proof } = await inApp();
      const [one, two, three] = [await replied(id, 'One'), await replied(id, 'Two'), await replied(id, 'Three')];
      expect(await mail()).toHaveLength(1);
      await markRead(id, one, proof);
      await leave();
      await bounce(await last());
      expect([await states(id, one), await states(id, two), await states(id, three)]).toEqual([['canceled'], ['bounced'], ['bounced']]);
    });

    it('is failed for an address suppressed after it was queued', async () => {
      const { id } = await m.begun();
      const entry = await replied(id);
      await m.admin('POST', `/v1/email-databases/${m.emailId}/suppressions`, { address: 'ana@example.org' });
      await leave();
      expect(await how(id, entry)).toMatchObject([{ state: 'failed', reason: 'suppressed' }]);
      expect((await row(id)).state).toBe('open');
    });

    it.each(['a paused connection', 'a link that lost its domain'])('has failed a day after it was due, held by %s (SU-050)', async (what) => {
      const { id } = await m.begun();
      if (what === 'a paused connection') {
        const entry = await replied(id);
        await h.ctx.db.update(emailConnections).set({ state: 'failing' });
        await h.ctx.db.execute(sql`update email_messages set scheduled_at = now() - interval '25 hours', not_before = now() - interval '25 hours'`);
        await forgetSecretContent(h.ctx);
        await carryNews(h.ctx);
        expect(await how(id, entry)).toMatchObject([{ state: 'failed', reason: 'expired' }]);
      } else {
        const entry = await sent(id);
        await h.ctx.db.update(supportDatabases).set({ receivingDomainId: null });
        await release();
        await missedNews(h.ctx);
        expect(await states(id, entry)).toEqual(['waiting']);
        await h.ctx.db.update(supportDeliveries).set({ dueAt: sql`now() - interval '25 hours'` });
        await missedNews(h.ctx);
        expect(await how(id, entry)).toMatchObject([{ state: 'failed', reason: 'expired' }]);
      }
      expect((await row(id)).state).toBe('open');
    });

    it('is compared with its message now and then, for news that was lost', async () => {
      const { id } = await m.begun();
      const entry = await replied(id);
      const lose = () => h.ctx.db.update(supportEmails).set({ movedAt: null });
      await deliver(h.ctx);
      await lose();
      await carryNews(h.ctx);
      expect(await states(id, entry)).toEqual(['waiting']);
      await missedNews(h.ctx);
      expect(await states(id, entry)).toEqual(['sent']);
      await event(await last(), 'bounced', { bounceClass: 'soft' }, false);
      await lose();
      await missedNews(h.ctx);
      expect(await states(id, entry)).toEqual(['bounced']);
      expect((await row(id)).state).toBe('open');
      // One that waits, and whose message the log has no more.
      const second = await replied(id, 'Second');
      await h.ctx.db.execute(sql`delete from email_messages`);
      await missedNews(h.ctx);
      expect(await how(id, second)).toMatchObject([{ state: 'unknown', reason: 'message_forgotten' }]);
    });

    it('loses no news that comes while other news is being carried', async () => {
      const { id } = await m.begun();
      const entry = await replied(id);
      await deliver(h.ctx);
      const messageId = await last();
      for (let round = 0; round < 10; round += 1) {
        await h.ctx.db.execute(sql`update email_messages set state = 'accepted', delivered_at = null, bounced_at = null, bounce_class = null`);
        await h.ctx.db.update(supportEmails).set({ movedAt: new Date() });
        await Promise.all([carryNews(h.ctx), event(messageId, 'delivered', {}, false)]);
        await carryNews(h.ctx);
        expect(await states(id, entry), `round ${round}`).toEqual(['delivered']);
        await h.ctx.db.update(supportDeliveries).set({ state: 'sent' });
      }
    });
  });

  describe('who is told that it did not arrive (SU-012, SU-068)', () => {
    it('opens the conversation of the requester, solved or waiting, once', async () => {
      for (const then of ['wait', 'solve'] as const) {
        const { id } = await m.begun({ from: `${then}@example.org` });
        const entry = await replied(id, undefined, { then });
        await leave();
        const messageId = await last();
        await bounce(messageId);
        expect(await row(id)).toMatchObject({ state: 'open' });
        expect((await activities(id)).at(-1)).toMatchObject({ kind: 'state_changed', details: { cause: 'delivery_failed', to: 'open' }, by: null });
        // The team decides, and the provider goes on talking: soft, then hard, then the same again.
        await m.set(id, 'solved');
        const { lastPosition } = await row(id);
        await bounce(messageId, 'hard');
        await bounce(messageId, 'hard');
        await missedNews(h.ctx);
        expect(await row(id)).toMatchObject({ state: 'solved', lastPosition });
        expect(await states(id, entry)).toEqual(['bounced']);
      }
    });

    it('follows a bounce that said nothing and turns out delivered, and the other way round, and tells one', async () => {
      const { id } = await m.begun();
      const entry = await replied(id);
      await leave();
      const messageId = await last();
      await bounce(messageId, 'undetermined');
      expect(await states(id, entry)).toEqual(['bounced']);
      await delivered(messageId);
      expect(await how(id, entry)).toMatchObject([{ state: 'delivered', reason: null }]);
      await m.set(id, 'waiting');
      await bounce(messageId, 'hard');
      expect(await how(id, entry)).toMatchObject([{ state: 'bounced', reason: 'hard_bounce' }]);
      expect((await row(id)).state).toBe('waiting');
    });

    it('adds an activity for somebody else, once for an email, and changes no state', async () => {
      const { id } = await m.begun();
      await addLea(id);
      const one = await sent(id, 'One');
      const two = await sent(id, 'Two');
      await release();
      await leave();
      await bounce(await messageTo('lea@example.com'));
      await missedNews(h.ctx);
      expect(await activities(id, 'email_outcome')).toEqual([{ kind: 'email_outcome', by: null, details: { participantId: 'prt_lea', messageId: await messageTo('lea@example.com'), replyIds: [one, two], outcome: 'bounced', reason: 'soft_bounce', oldAddress: false } }]);
      expect((await row(id)).state).toBe('waiting');
      expect((await how(id, one)).map(({ participantId, state }) => [participantId, state])).toContainEqual(['prt_lea', 'bounced']);
      expect((await states(id, one)).toSorted()).toEqual(['bounced', 'sent']);
    });

    it('opens nothing for a reply they had read in the application, and tells the application nothing but that it is open', async () => {
      const { id, proof } = await inApp();
      const entry = await replied(id);
      await leave();
      await markRead(id, entry, proof);
      await bounce(await last());
      expect(await states(id, entry)).toEqual(['bounced']);
      expect((await row(id)).state).toBe('waiting');
      const second = await replied(id, 'Second');
      await leave();
      await bounce(await last());
      expect((await row(id)).state).toBe('open');
      const seen = await s.client('GET', `/conversations/${id}`, undefined, proof);
      expect(seen.json().conversation.state).toBe('open');
      expect(seen.json().entries.at(-1).id).toBe(second);
      expect(seen.body).not.toMatch(/bounce|email_outcome|delivery/);
    });

    it('ends a snooze that waits for an answer they cannot give, and no other', async () => {
      for (const [snooze, over] of [[{ untilReply: true }, true], [{ until: new Date(Date.now() + 86_400_000).toISOString() }, false]] as const) {
        const { id } = await m.begun();
        await replied(id);
        await m.admin('PATCH', `${s.base}/conversations/${id}`, { snooze });
        await leave();
        await bounce(await last());
        const { state, snoozedUntil, snoozedUntilReply } = await row(id);
        expect([state, snoozedUntil === null && !snoozedUntilReply]).toEqual(['open', over]);
        expect((await activities(id, 'snooze_ended')).map(({ details }) => details)).toEqual(over ? [{ reason: 'delivery_failed' }] : []);
      }
    });

    it('stays open when the reply on its way that had opened it is taken back', async () => {
      const { id } = await m.begun();
      await replied(id);
      await leave();
      const next = await sent(id, 'Second', { then: 'open' });
      await bounce(await last());
      expect((await ana.call('POST', `/conversations/${id}/replies/${next}/undo`)).statusCode).toBe(200);
      expect((await row(id)).state).toBe('open');
    });

    it('tells what failed before it was a message: with the link gone, and at the queue', async () => {
      const lost = await inApp();
      const entry = await replied(lost.id);
      await m.admin('DELETE', `${s.base}/channel?acceptLosingReplies=true`);
      await carryNews(h.ctx);
      await missedNews(h.ctx);
      expect(await how(lost.id, entry)).toMatchObject([{ state: 'failed', reason: 'channel_closed' }]);
      expect((await row(lost.id)).state).toBe('open');
      await m.link();
      const { id } = await m.begun({ to: 'desk@in.example.com' }).catch(async () => (await m.address(), m.begun()));
      await sent(id);
      await m.admin('POST', `/v1/email-databases/${m.emailId}/suppressions`, { address: 'ana@example.org' });
      await release();
      expect((await row(id)).state).toBe('waiting');
      await missedNews(h.ctx);
      expect((await row(id)).state).toBe('open');
    });

    it('says nothing of what its author knew when they sent it', async () => {
      const { id } = await inApp();
      await m.admin('POST', `/v1/email-databases/${m.emailId}/suppressions`, { address: 'bo@example.net' });
      await replied(id);
      await missedNews(h.ctx);
      expect((await row(id)).state).toBe('waiting');
    });

    it('one conversation that fails keeps no other back', async () => {
      const [first, second] = [await m.begun(), await m.begun({ from: 'c@example.org' })];
      await replied(first.id);
      const entry = await replied(second.id);
      await deliver(h.ctx);
      // A state that nothing can be written of.
      await h.ctx.db.execute(sql`create or replace function refuse() returns trigger language plpgsql as $$ begin raise exception 'no'; end $$`);
      await h.ctx.db.execute(sql.raw(`create trigger refuse_one before update on support_deliveries for each row when (old.participant_id = '${first.person.id}') execute function refuse()`));
      try {
        await carryNews(h.ctx);
        expect(await states(second.id, entry)).toEqual(['sent']);
      } finally {
        await h.ctx.db.execute(sql`drop trigger refuse_one on support_deliveries`);
      }
      await carryNews(h.ctx, Date.now() + 31 * SECOND);
      expect(await h.ctx.db.$count(supportDeliveries, eq(supportDeliveries.state, 'sent'))).toBe(2);
    });
  });

  it.each([['carried', carryNews], ['compared', missedNews]] as const)('five hundred conversations that always fail are left aside for a while, and hold no other back: %s', { timeout: 60_000 }, async (name, pass) => {
    const { id } = await m.begun();
    const entry = await replied(id);
    await deliver(h.ctx);
    // Without a requester, nothing can be said of whom a reply reached.
    await h.ctx.db.execute(sql`insert into support_conversations (id, support_database_id, number, source, subject) select ${`cnv_${name}`}::text || n, ${s.databaseId}, 1000 + n, 'email', 'x' from generate_series(1, 510) n`);
    await h.ctx.db.execute(sql`insert into support_emails (message_id, support_database_id, kind, conversation_id, entry_ids, sender, subject, moved_at) select 'msg_bad' || n, ${s.databaseId}, 'reply', ${`cnv_${name}`}::text || n, '{}', '{}', 'x', now() - interval '1 day' from generate_series(1, 510) n`);
    await h.ctx.db.execute(sql`insert into support_entries (id, support_database_id, conversation_id, position, kind, text, markdown, leaves_at) select 'ent_bad' || n, ${s.databaseId}, ${`cnv_${name}`}::text || n, 1, 'reply', 'x', 'x', now() from generate_series(1, 510) n`);
    await h.ctx.db.execute(sql`insert into support_deliveries (entry_id, participant_id, channel, support_database_id, state, state_at) select 'ent_bad' || n, ${(await m.requester(id)).id}, 'email', ${s.databaseId}, 'failed', now() - interval '1 day' from generate_series(1, 510) n`);
    let errors = 0;
    const { error } = h.ctx.log;
    h.ctx.log.error = (() => void (errors += 1)) as typeof error;
    try {
      const now = Date.now();
      await pass(h.ctx, now);
      expect(errors).toBe(500);
      await pass(h.ctx, now + 2 * SECOND);
      expect(errors).toBe(510);
      expect(await states(id, entry)).toEqual(['sent']);
      await pass(h.ctx, now + 4 * SECOND);
      expect(errors).toBe(510);
      await pass(h.ctx, now + 31 * SECOND);
      expect(errors).toBe(1010);
    } finally {
      h.ctx.log.error = error;
    }
  });

  it('the comparison reads neither the deliveries nor the messages whole', async () => {
    const { rows } = await h.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      return tx.execute<{ 'QUERY PLAN': string }>(sql`explain ${missedSql(500)}`);
    });
    const plan = rows.map((one) => one['QUERY PLAN']).join('\n');
    expect(plan).not.toMatch(/Seq Scan on (support_deliveries|email_messages)/);
    expect(plan.match(/support_deliveries_unsettled_idx/g)?.length, plan).toBe(2);
    expect(plan).toContain('support_deliveries_waiting_idx');
  });

  describe('an address that is no longer theirs', () => {
    it('is said, and opens nothing for the new one', async () => {
      const { id, person } = await m.begun();
      const entry = await replied(id);
      await leave();
      await moveTo(id, 'new@example.org');
      await bounce(await last());
      expect((await row(id)).state).toBe('waiting');
      expect(await activities(id, 'email_outcome')).toMatchObject([{ details: { participantId: person.id, replyIds: [entry], outcome: 'bounced', oldAddress: true } }]);
      expect(await states(id, entry)).toEqual(['bounced']);
    });

    it.each(['delivered', 'bounced'] as const)('a message that was withdrawn from it and turns out %s is told once, and its reply goes on to the new one', async (outcome) => {
      const { id } = await m.begun();
      m.fake.answer = ({ messages }) => every(messages, { outcome: 'retry', diagnostic: 'later' });
      const entry = await replied(id);
      await leave();
      const old = await last();
      await moveTo(id, 'new@example.org');
      await carryNews(h.ctx);
      expect(await how(id, entry)).toMatchObject([{ state: 'waiting', reason: null }]);
      m.fake.answer = () => undefined;
      await release();
      await event(old, outcome, { bounceClass: 'hard' });
      expect(await states(id, entry)).toEqual(['waiting']);
      await leave();
      await event(old, 'complained');
      expect(await states(id, entry)).toEqual(['sent']);
      expect(m.fake.accepted.map(({ to }) => to.address)).toEqual(['new@example.org']);
      expect((await activities(id, 'email_outcome')).map(({ details }) => [details.messageId, details.outcome, details.oldAddress])).toEqual([[old, outcome, true]]);
      expect((await row(id)).state).toBe('waiting');
    });

    it('is still one of theirs after a merge: a bounce there opens the conversation that is left', async () => {
      const [from, into] = [await m.begun({ text: 'One' }), await m.begun({ text: 'Two' })];
      const entry = await replied(from.id);
      await replied(into.id);
      await deliver(h.ctx);
      const messageId = (await h.ctx.db.select().from(supportEmails).where(eq(supportEmails.conversationId, from.id)))[0]!.messageId;
      expect((await ana.call('POST', `/conversations/${from.id}/merge`, { into: into.id })).statusCode).toBe(204);
      await carryNews(h.ctx);
      expect((await row(into.id)).state).toBe('waiting');
      await bounce(messageId);
      expect((await row(into.id)).state).toBe('open');
      expect(await states(into.id, entry)).toEqual(['bounced']);
    });
  });

  describe('sending again (SU-069)', () => {
    const failed = async (id: string) => {
      const entry = await replied(id);
      await leave();
      await bounce(await last());
      return entry;
    };

    it('is for a Creator, never for a key or a Viewer', async () => {
      const { id } = await m.begun();
      const entry = await failed(id);
      const viewer = await addMember(h, s, 'vic', 'viewer');
      expect((await again(id, entry, {}, viewer.call)).statusCode).toBe(403);
      await h.ctx.db.update(supportDatabases).set({ keyReplies: true, keyReplyName: 'Bot' });
      const byKey = await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations/${id}/replies/${entry}/resend`, {});
      expect([byKey.statusCode, errorCode(byKey)]).toEqual([403, 'insufficient_scope']);
      expect(await mail()).toHaveLength(1);
      const answer = await again(id, entry);
      expect(answer.statusCode, answer.body).toBe(200);
      expect(answer.json()).toMatchObject({ id: entry, deliveries: [{ state: 'waiting', reason: null }] });
      expect((await activities(id)).at(-1)).toMatchObject({ kind: 'sent_again', by: ana.id, details: { replyId: entry } });
      await release();
      expect(await mail()).toHaveLength(2);
      await leave();
      expect(m.fake.accepted).toHaveLength(2);
      expect(await states(id, entry)).toEqual(['sent']);
      // What fails a second time is told a second time.
      await m.set(id, 'waiting');
      await bounce(await last());
      expect((await row(id)).state).toBe('open');
    });

    it('goes to those who did not get it, and once however often it is pressed', async () => {
      const { id, person } = await m.begun();
      await addLea(id);
      const entry = await replied(id);
      await leave();
      await delivered(await messageTo('ana@example.org'));
      expect(errorCode(await again(id, entry, { participantIds: [person.id] }))).toBe('sending_state_conflict');
      expect(errorCode(await again(id, entry))).toBe('sending_state_conflict');
      await bounce(await messageTo('lea@example.com'));
      const answers = await Promise.all([again(id, entry), again(id, entry), again(id, entry)]);
      expect(answers.map(({ statusCode }) => statusCode).toSorted()).toEqual([200, 409, 409]);
      await release();
      await leave();
      expect(m.fake.accepted.map(({ to }) => to.address).toSorted()).toEqual(['ana@example.org', 'lea@example.com', 'lea@example.com']);
      expect((await states(id, entry)).toSorted()).toEqual(['delivered', 'sent']);
    });

    it('asks before one that may have arrived, by what the provider has said until then', async () => {
      const { id } = await m.begun();
      m.fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'hang up' });
      const entry = await replied(id);
      await leave();
      const refused = await again(id, entry);
      expect([refused.statusCode, errorCode(refused)]).toEqual([400, 'confirmation_mismatch']);
      // Said, and not carried yet.
      const first = await last();
      m.fake.answer = () => undefined;
      expect((await again(id, entry, { mayReceiveTwice: true })).statusCode).toBe(200);
      await release();
      await h.ctx.db.execute(sql`update email_messages set not_before = now() + interval '1 hour' where state = 'queued'`);
      // The first had arrived: the second does not leave.
      await delivered(first);
      expect(await states(id, entry)).toEqual(['delivered']);
      expect((await mail()).at(-1)).toMatchObject({ state: 'canceled', stateReason: 'arrived_already' });
      await later(120);
      await deliver(h.ctx);
      await carryNews(h.ctx);
      expect(m.fake.accepted).toEqual([]);
      expect(await states(id, entry)).toEqual(['delivered']);
      expect(errorCode(await again(id, entry, { mayReceiveTwice: true }))).toBe('sending_state_conflict');
    });

    /** Sent again while in doubt, and the first arrives before the second has left. `also`: with another reply in the second. */
    const withdrawn = async (also = false) => {
      const { id } = await m.begun();
      m.fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'hang up' });
      const entry = await replied(id);
      await leave();
      const first = await last();
      m.fake.answer = () => undefined;
      expect((await again(id, entry, { mayReceiveTwice: true })).statusCode).toBe(200);
      const other = also ? await sent(id, 'Another') : null;
      await release();
      await h.ctx.db.execute(sql`update email_messages set not_before = now() + interval '1 hour' where state = 'queued'`);
      await delivered(first);
      // The news of the one that was withdrawn.
      await carryNews(h.ctx);
      expect(await states(id, entry)).toEqual(['delivered']);
      return { id, entry, first, other };
    };

    it.each([false, true])('a bounce of the first, once the second was withdrawn, is a bounce, and is told (another reply in it: %s)', async (also) => {
      const { id, entry, first, other } = await withdrawn(also);
      expect((await row(id)).state).toBe('waiting');
      await bounce(first, 'hard');
      expect(await how(id, entry)).toMatchObject([{ state: 'bounced', reason: 'hard_bounce' }]);
      expect((await row(id)).state).toBe('open');
      if (other) expect(await states(id, other)).toEqual(['waiting']);
    });

    it.each([false, true])('what the first brought stays delivered when their address changes, and is not sent again (another reply in it: %s)', async (also) => {
      const { id, entry } = await withdrawn(also);
      await moveTo(id, 'new@example.org');
      await carryNews(h.ctx);
      await missedNews(h.ctx);
      expect(errorCode(await again(id, entry, { mayReceiveTwice: true }))).toBe('sending_state_conflict');
      await h.ctx.db.update(supportEmails).set({ movedAt: new Date() });
      await carryNews(h.ctx);
      expect(await how(id, entry)).toMatchObject([{ state: 'delivered', reason: null }]);
      expect((await row(id)).state).toBe('waiting');
    });

    it('a bounce of the first while the second is on its way leaves the second to say', async () => {
      const { id } = await m.begun();
      m.fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'hang up' });
      const entry = await replied(id);
      await leave();
      const first = await last();
      m.fake.answer = () => undefined;
      await again(id, entry, { mayReceiveTwice: true });
      await release();
      await leave();
      await delivered(first);
      expect(await states(id, entry)).toEqual(['delivered']);
      await bounce(first, 'hard');
      expect(await states(id, entry)).toEqual(['sent']);
      expect((await row(id)).state).toBe('waiting');
      await bounce(await last());
      expect((await row(id)).state).toBe('open');
    });

    it('does not join an email older than itself, whose day would be over before its own', async () => {
      const { id } = await m.begun();
      const entry = await failed(id);
      const waits = await replied(id, 'Waits');
      await h.ctx.db.execute(sql`update email_messages set scheduled_at = now() - interval '23 hours', not_before = now() - interval '23 hours' where state = 'queued'`);
      expect((await again(id, entry)).statusCode).toBe(200);
      await release();
      await h.ctx.db.execute(sql`update email_messages set scheduled_at = coalesce(scheduled_at, created_at) - interval '2 hours', created_at = created_at - interval '2 hours'`);
      await forgetSecretContent(h.ctx);
      await carryNews(h.ctx);
      expect(await how(id, waits)).toMatchObject([{ state: 'failed', reason: 'expired' }]);
      expect(await states(id, entry)).toEqual(['waiting']);
    });

    it('reads the news that no pass has carried yet', async () => {
      const { id } = await m.begun();
      const entry = await failed(id);
      await h.ctx.db.execute(sql`update email_messages set bounce_class = 'undetermined'`);
      await event(await last(), 'delivered', {}, false);
      expect(errorCode(await again(id, entry, { mayReceiveTwice: true }))).toBe('sending_state_conflict');
    });

    it('leaves days later, by who sends it, whatever a key could still do', async () => {
      await h.ctx.db.update(supportDatabases).set({ keyReplies: true, keyReplyName: 'Bot' });
      const { id } = await m.begun();
      const byKey = await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations/${id}/replies`, { markdown: 'By a key', lastSeen: (await row(id)).lastPosition });
      expect(byKey.statusCode, byKey.body).toBe(201);
      await release();
      await leave();
      await bounce(await last());
      await h.ctx.db.execute(sql`update support_entries set released_at = released_at - interval '5 days', leaves_at = leaves_at - interval '5 days' where kind = 'reply'`);
      await h.ctx.db.execute(sql`update email_databases set key_addresses_per_day = 1`);
      await h.ctx.db.execute(sql`update email_key_reach set address_hash = 'somebody else'`);
      expect((await again(id, byKey.json().id)).statusCode).toBe(200);
      await release();
      await forgetSecretContent(h.ctx);
      expect((await mail()).at(-1)).toMatchObject({ state: 'queued', causedByUserId: ana.id, causedByCredentialId: null });
      await leave();
      expect(await states(id, byKey.json().id)).toEqual(['sent']);
    });

    it('reaches somebody who was added to both of two conversations that were merged since', async () => {
      const [from, into] = [await m.begun({ text: 'One' }), await m.begun({ text: 'Two' })];
      const entry = await replied(from.id);
      for (const { id } of [from, into]) await m.admin('POST', `${s.base}/conversations/${id}/participants`, { email: 'lea@example.com' });
      const second = await replied(from.id, 'For both');
      await leave();
      const messageId = await messageTo('lea@example.com');
      expect((await ana.call('POST', `/conversations/${from.id}/merge`, { into: into.id })).statusCode).toBe(204);
      await bounce(messageId);
      const lea = (await h.ctx.db.select().from(supportParticipants).where(and(eq(supportParticipants.email, 'lea@example.com'), sql`removed_at is null`)))[0]!.id;
      expect(await activities(into.id, 'email_outcome')).toMatchObject([{ details: { participantId: lea, replyIds: [second], outcome: 'bounced', oldAddress: false } }]);
      expect(errorCode(await again(into.id, entry, { participantIds: [lea] }))).toBe('sending_state_conflict');
      const answer = await again(into.id, second, { participantIds: [lea] });
      expect(answer.statusCode, answer.body).toBe(200);
      await release();
      await leave();
      expect(m.fake.accepted.filter(({ to }) => to.address === 'lea@example.com')).toHaveLength(2);
      expect((await how(into.id, second)).find(({ participantId }) => participantId === lea)).toMatchObject({ state: 'sent' });
      // What the first one says yet is of the same person.
      await delivered(messageId);
      expect((await how(into.id, second)).find(({ participantId }) => participantId === lea)).toMatchObject({ state: 'sent' });
      expect(await activities(into.id, 'email_outcome')).toHaveLength(1);
    });

    it('goes to the address they have now, and is refused where nothing can be sent', async () => {
      const { id } = await m.begun();
      const entry = await failed(id);
      await m.admin('POST', `/v1/email-databases/${m.emailId}/suppressions`, { address: 'ana@example.org' });
      expect(errorCode(await again(id, entry))).toBe('recipient_suppressed');
      await moveTo(id, 'new@example.org');
      await h.ctx.db.update(emailConnections).set({ state: 'failing' });
      expect(errorCode(await again(id, entry))).toBe('connection_not_ready');
      await h.ctx.db.update(emailConnections).set({ state: 'ready' });
      expect((await again(id, entry)).statusCode).toBe(200);
      await release();
      await leave();
      expect(m.fake.accepted.at(-1)!.to.address).toBe('new@example.org');
      expect(errorCode(await again(id, 'ent_none'))).toBe('not_found');
      await h.ctx.db.update(supportParticipants).set({ email: null, emailCertainty: null });
      await bounce(await last());
      expect(errorCode(await again(id, entry))).toBe('recipient_unreachable');
    });

    it('is not for one that they have read since, nor for one in Filtered', async () => {
      const { id, proof } = await inApp();
      const entry = await replied(id);
      await leave();
      await bounce(await last());
      await m.admin('POST', `${s.base}/conversations/${id}/spam`);
      expect(errorCode(await again(id, entry))).toBe('validation_failed');
      await m.admin('POST', `${s.base}/conversations/${id}/restore`);
      await markRead(id, entry, proof);
      expect(errorCode(await again(id, entry))).toBe('sending_state_conflict');
    });
  });

  it('an answer that names our message in References alone finds its conversation (SU-056)', async () => {
    const { id } = await m.begun();
    await replied(id);
    await leave();
    const providerId = (await mail())[0]!.providerMessageId!;
    expect(providerId).toBeTruthy();
    // As Amazon SES writes it.
    const named = [`In-Reply-To: <${providerId}@eu-west-3.amazonses.com>`];
    expect(await m.arrive({ headers: named })).toMatchObject({ outcome: 'added' });
    expect(await m.messages(id)).toHaveLength(2);
    // Whoever takes no part in it opens their own.
    expect(await m.arrive({ from: 'lea@example.com', headers: named })).toMatchObject({ outcome: 'opened' });
    // The provider's ID, known later than the state.
    await h.ctx.db.update(supportEmails).set({ providerMessageId: null });
    await h.ctx.db.execute(sql`update email_messages set provider_message_id = null`);
    await event((await mail())[0]!.id, 'delivered', { providerMessageId: 'pm-late' });
    expect((await h.ctx.db.select().from(supportEmails))[0]!.providerMessageId).toBe('pm-late');
    await h.ctx.db.execute(sql`update email_messages set provider_message_id = null`);
    await event((await mail())[0]!.id, 'accepted', { providerMessageId: 'pm-later' });
    expect((await h.ctx.db.select().from(supportEmails))[0]!.providerMessageId).toBe('pm-later');
  });

  it('takes the Message-ID that a provider tells of, before the ID it answered with', async () => {
    const { id } = await m.begun();
    await replied(id);
    await deliver(h.ctx);
    // It says nothing new of the state.
    await event(await last(), 'accepted', { messageIdHeader: '<111-222-333@email.example.com>' });
    await delivered(await last());
    expect((await h.ctx.db.select().from(supportEmails))[0]!.providerMessageId).toBe('<111-222-333@email.example.com>');
    expect(await m.arrive({ headers: ['References: <111-222-333@email.example.com>'] })).toMatchObject({ outcome: 'added' });
    expect(await m.messages(id)).toHaveLength(2);
  });

  it('the log shows the states, the label and a link that a reader of the email database alone cannot follow (SU-069)', async () => {
    const { id } = await m.begun();
    await replied(id);
    await leave();
    await bounce(await last());
    const password = 'a-long-enough-password';
    const invitation = (await m.admin('POST', `/v1/email-databases/${m.emailId}/invitations`, { role: 'viewer' })) as { token: string };
    await h.app.inject({ method: 'POST', url: `/v1/invitations/${invitation.token}/redeem`, payload: { email: 'eve@inlet.test', password } });
    const cookie = await signIn(h.app, 'eve@inlet.test', password);
    const get = (url: string) => h.app.inject({ method: 'GET', url, headers: { cookie } });
    const seen = await get(`/v1/email-databases/${m.emailId}/messages/${await last()}`);
    expect(seen.json()).toMatchObject({ state: 'bounced', labels: ['support'], subject: null, conversation: { supportDatabaseId: s.databaseId, conversationId: id } });
    expect(seen.json().events.map(({ type }: { type: string }) => type)).toEqual(expect.arrayContaining(['accepted', 'bounced']));
    expect((await get(`${s.base}/conversations/${id}`)).statusCode).toBe(404);
    expect((await asAdmin(h, 'GET', `${s.base}/conversations/${id}`)).statusCode).toBe(200);
  });
});
