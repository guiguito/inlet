import { eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { emailConnections, emailMessages, supportConversations, supportDatabases, supportDeliveries, supportEmails, supportEntries, supportParticipants } from '../../src/db/schema.js';
import { registerContentSource, type ContentSource } from '../../src/services/email/outgoing.js';
import { copyToAnalytics } from '../../src/services/email/analytics-link.js';
import { forgetSecretContent } from '../../src/services/email/secret-content.js';
import { forgetReach } from '../../src/services/email/key-ceilings.js';
import { settleEvents, countersAndTruth, deliver, messagesOf, batchesOf } from '../setup/mail.js';
import { isReplyLocal, replyAddress } from '../../src/services/support/reply-address.js';
import { moveEmails } from '../../src/services/support/deliveries.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { supportSource } from '../../src/services/support/support-mail.js';
import { asAdmin, errorCode, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, every } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { png } from '../setup/images.js';
import { addMember, message, setupSupport, type Member, type SupportSetup } from '../setup/support.js';
import { IN, setupMail, type MailSetup } from '../setup/support-mail.js';

/** A reply becomes an email: to whom and when, what it says, and each of its moments (SU-012, SU-050, SU-065 to SU-069, SU-081, SU-082, SU-151). */

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** Opened by hand, and what waits for it. */
function gate() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  return { open, arrived, wait: () => (reached(), opened) };
}

describe('replies by email', () => {
  let h: Harness;
  let s: SupportSetup;
  let m: MailSetup;
  let ana: Member;
  const logged: string[] = [];

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_WEBHOOK_ORIGINS: 'https://hooks.example.com' }, { log: pino({ level: 'trace' }, { write: (line: string) => void logged.push(line) }) });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    forgetReach();
    logged.length = 0;
    registerContentSource('support', supportSource);
    s = await setupSupport(h);
    m = await setupMail(h, s);
    ana = await addMember(h, s, 'ana');
  });

  const lastSeen = async (id: string) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, id)))[0]!.lastPosition;
  const reply = async (id: string, markdown = 'It is **fixed**', over: object = {}, by: Member = ana) => by.call('POST', `/conversations/${id}/replies`, { markdown, lastSeen: await lastSeen(id), ...over });
  const sent = async (id: string, markdown?: string, over?: object): Promise<string> => {
    const answer = await reply(id, markdown, over);
    if (answer.statusCode !== 201) throw new Error(answer.body);
    return answer.json().id;
  };
  const release = () => releaseDueReplies(h.ctx, Date.now() + 11 * SECOND);
  const replied = async (id: string, markdown?: string, over?: object): Promise<string> => {
    const entry = await sent(id, markdown, over);
    await release();
    return entry;
  };
  const reach = async (id: string) => (await ana.call('GET', `/conversations/${id}/reach`)).json();
  const mail = () => messagesOf(h.ctx, m.emailId);
  const emails = () => h.ctx.db.select().from(supportEmails).orderBy(supportEmails.createdAt);
  const deliveries = () => h.ctx.db.select().from(supportDeliveries).orderBy(supportDeliveries.createdAt);
  const states = async () => (await mail()).map(({ state }) => state);
  /** Lets the delay pass for whatever waits. */
  const later = (minutes = 11) => h.ctx.db.execute(sql`update email_messages set not_before = not_before - make_interval(mins => ${minutes})`);
  const accepted = () => m.fake.accepted;
  /** Of the application, with the address its person typed, if any. */
  const inApp = async (over: object = { email: 'bo@example.net' }, token?: string) => {
    const { conversation, participantSecret } = await s.openAs(token ? { token } : {}, message('It crashes', over));
    return { id: conversation.id, proof: token ? { token } : { secret: participantSecret! } };
  };
  type Proof = { secret?: string; token?: string };
  const position = async (entryId: string) => (await h.ctx.db.select({ at: supportEntries.clientPosition }).from(supportEntries).where(eq(supportEntries.id, entryId)))[0]!.at!;
  const markRead = (id: string, at: number, proof: Proof) => s.client('POST', `/conversations/${id}/read`, { position: at }, proof);
  const person = (id: string) => m.requester(id);
  const link = (set: Partial<typeof supportDatabases.$inferInsert>) => h.ctx.db.update(supportDatabases).set(set).where(eq(supportDatabases.id, s.databaseId));
  const suppress = (address: string) => m.admin('POST', `/v1/email-databases/${m.emailId}/suppressions`, { address });
  const connection = (set: Partial<typeof emailConnections.$inferInsert>) => h.ctx.db.update(emailConnections).set(set).where(eq(emailConnections.id, m.connectionId));
  const entryView = async (id: string, entryId: string) => (await m.read(id)).entries.find((entry: { id: string }) => entry.id === entryId);

  describe('who, and when (SU-065)', () => {
    it('leaves at once to who has no application, on the transactional stream', async () => {
      const { id, person: them } = await m.begun();
      expect(await reach(id)).toEqual({ position: await lastSeen(id), problem: null, held: false, participants: [{ participantId: them.id, app: false, email: { address: 'ana@example.org', certainty: 'verified', suppressed: null, when: 'now' } }] });
      const entry = await sent(id);
      // Written with the reply, so that unlinking in its ten seconds knows of it.
      expect(await deliveries()).toMatchObject([{ entryId: entry, participantId: them.id, channel: 'email', state: 'waiting', messageId: null }]);
      await deliver(h.ctx);
      expect(await mail()).toEqual([]);
      await release();
      expect(await mail()).toMatchObject([{ sendingKind: 'support', stream: 'transactional', labels: ['support'], address: 'ana@example.org', contactId: null, sendingId: null, replyTo: null, recipientName: null, storeContent: false, subject: null, values: {}, inlineContent: null, causedByUserId: ana.id, state: 'queued' }]);
      await deliver(h.ctx);
      expect(accepted()).toHaveLength(1);
      expect(accepted()[0]!.to).toEqual({ name: null, address: 'ana@example.org' });
      await release();
      await deliver(h.ctx);
      expect(accepted()).toHaveLength(1);
    });

    it('says of each delivery whether it went through the test connection, which delivers nothing', async () => {
      const { id } = await m.begun();
      const real = await replied(id);
      await deliver(h.ctx);
      await h.ctx.db.execute(sql`update email_stream_assignments set connection_id = (select id from email_connections where provider = 'test') where email_database_id = ${m.emailId}`);
      const tried = await replied(id, 'Once more');
      await deliver(h.ctx);
      expect(await mail()).toMatchObject([{ state: 'accepted', onTestConnection: false }, { onTestConnection: true }]);
      expect((await entryView(id, real)).deliveries).toMatchObject([{ address: 'ana@example.org', test: false }]);
      expect((await entryView(id, tried)).deliveries).toMatchObject([{ address: 'ana@example.org', test: true }]);
    });

    it('waits for who has the application, which shows it at once, and leaves unless it is read there', async () => {
      const { id, proof } = await inApp();
      expect((await reach(id)).participants).toMatchObject([{ app: true, email: { address: 'bo@example.net', certainty: 'claimed', when: 'if_unread' } }]);
      const before = Date.now();
      const entry = await replied(id);
      const read = (await s.client('GET', `/conversations/${id}`, undefined, proof)).json();
      expect(read.entries.at(-1)).toMatchObject({ id: entry, kind: 'reply' });
      const [waiting] = await mail();
      expect(waiting!.notBefore.getTime() - before).toBeGreaterThanOrEqual(10 * MINUTE);
      expect(waiting!.notBefore.getTime() - before).toBeLessThan(10 * MINUTE + 30 * SECOND);
      await deliver(h.ctx);
      expect(accepted()).toEqual([]);
      // It was fetched, which is not reading it.
      await later();
      await deliver(h.ctx);
      expect(accepted()).toHaveLength(1);
    });

    it('takes the delay of the support database, none included', async () => {
      await link({ emailDelayMinutes: 0 });
      const { id } = await inApp();
      await sent(id);
      await h.ctx.db.execute(sql`update support_entries set leaves_at = now() - interval '1 second' where kind = 'reply'`);
      await releaseDueReplies(h.ctx);
      await deliver(h.ctx);
      expect(accepted()).toHaveLength(1);
    });

    it('leaves at once to who has the application and wrote last by email, themselves and verified', async () => {
      const { id, proof } = await inApp();
      const to = await m.replyTo((await person(id)).id);
      const when = async () => (await reach(id)).participants[0].email.when;
      await m.arrive({ to, from: 'bo@example.net', verified: false });
      expect(await when()).toBe('if_unread');
      // Neither a robot nor a stranger is them, though the second opens the conversation.
      await m.arrive({ to, from: 'bo@example.net', headers: ['Auto-Submitted: auto-replied'] });
      await m.arrive({ to, from: 'lea@example.com' });
      expect(await when()).toBe('if_unread');
      await m.arrive({ to, from: 'bo@example.net' });
      expect(await when()).toBe('now');
      await m.arrive({ to, from: 'lea@example.com' });
      expect(await when()).toBe('now');
      await s.client('POST', `/conversations/${id}/messages`, message('Here again'), proof);
      expect(await when()).toBe('if_unread');
    });

    it('takes the address that was given, by its order, and no other', async () => {
      // Of a contact with the user ID somebody claims: never.
      await m.admin('POST', `/v1/email-databases/${m.emailId}/contacts`, { address: 'real@example.org', userId: 'u1' });
      const claimed = await inApp({ userId: 'u1' });
      expect((await reach(claimed.id)).participants).toMatchObject([{ app: true, email: null }]);
      await replied(claimed.id);
      expect(await mail()).toEqual([]);
      // One that a user token vouches for goes before what they type.
      const token = await s.token('u2', { email: 'vouched@example.org' });
      const vouched = await inApp({ email: 'typed@example.org' }, token);
      expect((await reach(vouched.id)).participants[0].email).toMatchObject({ address: 'vouched@example.org', certainty: 'vouched' });
      // A message from another address changes it for nobody.
      const { id, reply: to } = await m.begun();
      await m.arrive({ to, from: 'other@example.com' });
      expect((await reach(id)).participants).toMatchObject([{ email: { address: 'ana@example.org' } }]);
    });

    it('writes to each who takes part, apart, and to nobody who was removed; after a merge, to one person once', async () => {
      const { id, person: them } = await m.begun();
      const add = (email: string, over: object = {}) => h.ctx.db.insert(supportParticipants).values({ id: `prt_${email.split('@')[0]}`, supportDatabaseId: s.databaseId, conversationId: id, isRequester: false, email, emailCertainty: 'claimed', addedBy: ana.id, addedAt: new Date(), ...over });
      await add('lea@example.com');
      await add('gone@example.com', { removedAt: new Date() });
      // The requester of a conversation that was merged into this one.
      await add('ana@example.org', { addedBy: null, addedAt: null, mergedFrom: 'cnv_x' });
      expect((await reach(id)).participants.map(({ participantId, app, email }: any) => [participantId, app, email.address, email.when])).toEqual([[them.id, false, 'ana@example.org', 'now'], ['prt_lea', false, 'lea@example.com', 'now']]);
      await replied(id);
      await deliver(h.ctx);
      expect(accepted().map(({ to }) => to.address).toSorted()).toEqual(['ana@example.org', 'lea@example.com']);
      expect(new Set(accepted().map(({ replyTo }) => replyTo)).size).toBe(2);
      // Without an address of their own, the one they gave in the other conversation.
      await h.ctx.db.update(supportParticipants).set({ email: null, emailCertainty: null }).where(eq(supportParticipants.id, them.id));
      expect((await reach(id)).participants[0]).toMatchObject({ participantId: them.id, email: { address: 'ana@example.org' } });
    });

    it('refuses a reply that reaches nobody, and says why', async () => {
      const { id } = await m.begun();
      await h.ctx.db.update(supportParticipants).set({ email: null, emailCertainty: null });
      expect(errorCode(await reply(id))).toBe('recipient_unreachable');
      await h.ctx.db.update(supportParticipants).set({ email: 'ana@example.org', emailCertainty: 'verified' });
      await suppress('ana@example.org');
      expect((await reach(id)).participants).toMatchObject([{ app: false, email: { suppressed: 'manual' } }]);
      const refused = await reply(id);
      expect(errorCode(refused)).toBe('recipient_suppressed');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.details).toMatchObject([{ code: 'manual' }]);
      expect(await deliveries()).toEqual([]);
      // Unlinked, nobody is written to by email.
      await m.admin('DELETE', `${s.base}/channel`);
      expect((await reach(id)).participants).toMatchObject([{ app: false, email: null }]);
      expect(errorCode(await reply(id))).toBe('recipient_unreachable');
    });

    it('refuses for a connection or a domain that cannot send only when email is the one way, and otherwise waits', async () => {
      const { id } = await m.begun();
      const app = await inApp();
      await connection({ state: 'failing' });
      expect((await reach(id)).problem).toMatchObject({ code: 'connection_not_ready' });
      expect(errorCode(await reply(id))).toBe('connection_not_ready');
      await connection({ state: 'ready' });
      await h.ctx.db.execute(sql`update email_domains set state = 'pending'`);
      expect(errorCode(await reply(id))).toBe('domain_not_verified');
      const entry = await replied(app.id);
      expect((await s.client('GET', `/conversations/${app.id}`, undefined, app.proof)).json().entries.at(-1).id).toBe(entry);
      expect(await states()).toEqual(['queued']);
      // A day after it was due it is not sent any more (SU-050).
      await h.ctx.db.execute(sql`update email_messages set scheduled_at = now() - interval '25 hours', not_before = now() - interval '25 hours'`);
      await forgetSecretContent(h.ctx);
      expect(await mail()).toMatchObject([{ state: 'canceled', stateReason: 'content_expired' }]);
    });

    it('does not write to a suppressed address that the application makes up for, and shows it', async () => {
      const { id } = await inApp();
      await suppress('bo@example.net');
      const entry = await replied(id);
      expect(await mail()).toEqual([]);
      expect((await entryView(id, entry)).deliveries).toMatchObject([{ state: 'failed', reason: 'manual' }]);
      // Known before it was sent, it is no failure to tell of (Task 11).
      expect((await deliveries())[0]!.failureToldAt).not.toBeNull();
    });

    it('asks again when it leaves, for one suppressed since (EM-054)', async () => {
      const { id } = await m.begun();
      await sent(id);
      await suppress('ana@example.org');
      await release();
      expect(await mail()).toMatchObject([{ state: 'skipped', stateReason: 'suppressed' }]);
      expect(await deliveries()).toMatchObject([{ state: 'failed', reason: 'manual', failureToldAt: null }]);
      await m.admin('POST', `/v1/email-databases/${m.emailId}/suppressions/remove`, { address: 'ana@example.org', reason: 'manual' });
      await replied(id, 'Again');
      await suppress('ana@example.org');
      await deliver(h.ctx);
      expect((await states()).toSorted()).toEqual(['skipped', 'skipped']);
      expect(accepted()).toEqual([]);
    });

    it('is refused when whom it reaches was changed since its author looked, by themselves too, and by nothing else that is an activity (SU-082)', async () => {
      const { id } = await m.begun();
      const [them] = (await ana.call('GET', `/conversations/${id}`)).json().participants;
      const refused = async (seen: number) => {
        for (const answer of [await reply(id, 'Hi', { lastSeen: seen }), await ana.call('POST', `/conversations/${id}/proposal/send`, { then: 'wait', lastSeen: seen, assign: false, createdAt: (await ana.call('GET', `/conversations/${id}/proposal`)).json().createdAt })]) {
          expect(answer.statusCode, answer.body).toBe(409);
          expect(answer.json().error).toMatchObject({ code: 'conversation_changed', message: expect.stringContaining('Whom a reply reaches was changed'), details: { conversationId: id, before: null, entries: [{ kind: 'activity' }] } });
        }
        expect(await deliveries()).toEqual([]);
      };
      expect((await withKey(h.app, s.secretKey, 'PUT', `${s.base}/conversations/${id}/proposal`, { markdown: 'Proposed', lastSeen: await lastSeen(id) })).statusCode).toBeLessThan(300);
      let seen = await lastSeen(id);
      const other = (await ana.call('POST', `/conversations/${id}/participants`, { email: 'lea@example.org' })).json().id;
      await refused(seen);
      expect((await reach(id)).position).toBe(seen + 1);
      seen = await lastSeen(id);
      await ana.call('DELETE', `/conversations/${id}/participants/${other}`);
      await refused(seen);
      seen = await lastSeen(id);
      await ana.call('PATCH', `/conversations/${id}/participants/${them.id}`, { email: 'new@example.org' });
      await refused(seen);
      seen = await lastSeen(id);
      await ana.call('PATCH', `/conversations/${id}`, { priority: 'urgent' });
      expect(await lastSeen(id)).toBeGreaterThan(seen);
      expect((await reply(id, 'Hi', { lastSeen: seen })).statusCode).toBe(201);
    });

    it('says where each reply went, whatever address they have since', async () => {
      const { id } = await m.begun();
      const entry = await sent(id);
      expect((await entryView(id, entry)).deliveries).toMatchObject([{ state: 'waiting', address: null }]);
      await release();
      await deliver(h.ctx);
      const [them] = (await ana.call('GET', `/conversations/${id}`)).json().participants;
      expect((await ana.call('PATCH', `/conversations/${id}/participants/${them.id}`, { email: 'new@example.org' })).statusCode).toBeLessThan(300);
      const next = await replied(id, 'And this');
      expect((await entryView(id, entry)).deliveries).toMatchObject([{ address: 'ana@example.org' }]);
      expect((await entryView(id, next)).deliveries).toMatchObject([{ address: 'new@example.org' }]);
    });

    it('answers who is reached to a Viewer and a key, and not to a stranger', async () => {
      const { id } = await m.begun();
      const viewer = await addMember(h, s, 'vic', 'viewer');
      expect((await viewer.call('GET', `/conversations/${id}/reach`)).statusCode).toBe(200);
      expect((await withKey(h.app, s.secretKey, 'GET', `${s.base}/conversations/${id}/reach`)).statusCode).toBe(200);
      expect((await withKey(h.app, s.key, 'GET', `${s.base}/conversations/${id}/reach`)).statusCode).toBeGreaterThanOrEqual(401);
      expect((await ana.call('GET', '/conversations/cnv_none/reach')).statusCode).toBe(404);
    });
  });

  describe('what it says (SU-066, SU-067)', () => {
    it('is from the sender, answers what they wrote, threads with it, and holds the reply alone', async () => {
      const { id } = await m.begun({ subject: 'It does not start', text: 'SECRET-OF-THE-EXCHANGE', headers: ['Message-ID: <one@example.org>'] });
      await h.ctx.db.update(supportParticipants).set({ replyHash: null });
      await replied(id, 'It is **fixed**, {{first_name}} {% if x %}y{% endif %}\n\n- see [this](https://a.example/x)');
      await deliver(h.ctx);
      const [email] = accepted();
      expect(email).toMatchObject({
        from: { name: 'Harbour', address: 'hello@mail.example.com' }, subject: 'Re: It does not start', attachments: [],
        headers: [{ name: 'In-Reply-To', value: '<one@example.org>' }, { name: 'References', value: '<one@example.org>' }],
        text: 'It is fixed, {{first_name}} {% if x %}y{% endif %}\n\n- see this (https://a.example/x)',
      });
      const [row] = await h.ctx.db.select().from(supportDatabases);
      const them = await person(id);
      expect(email!.replyTo).toBe(replyAddress(row!, them.id, IN));
      expect(email!.html).toContain('<a href="https://a.example/x">this</a>');
      expect(email!.html).toContain('{{first_name}} {% if x %}y{% endif %}');
      for (const said of [email!.html!, email!.text]) expect(said).not.toMatch(/SECRET|\/e\/|\/n\/|unsubscribe|<img|Quay Street/i);
      // What they answer finds its conversation.
      expect(await m.arrive({ to: email!.replyTo! })).toMatchObject({ outcome: 'added' });
      expect(await m.messages(id)).toHaveLength(2);
    });

    it('says to who began in the application where it comes from, once, under a subject that nobody typed, in their language', async () => {
      const { conversation } = await s.openAs({}, message('Cheap pills', { subject: 'Cheap pills', email: 'bo@example.net', name: 'http://pills.example', context: { locale: 'fr-FR' } }));
      const { id } = conversation;
      await replied(id);
      await later();
      await deliver(h.ctx);
      await replied(id, 'And more');
      await later();
      await deliver(h.ctx);
      const [first, second] = accepted();
      expect(first).toMatchObject({ subject: 'Votre message à Support', headers: [], to: { name: null } });
      expect(first!.text).toMatch(/^.+ Support.*\n\nIt is fixed$/);
      expect(second).toMatchObject({ subject: 'Votre message à Support', text: 'And more' });
      expect(JSON.stringify(accepted())).not.toMatch(/pills/i);
      // A robot of theirs is no answer.
      await m.arrive({ to: first!.replyTo!, from: 'bo@example.net', headers: ['Auto-Submitted: auto-replied', 'Message-ID: <robot@example.net>'] });
      await replied(id, 'Third');
      await later();
      await deliver(h.ctx);
      expect(accepted()[2]).toMatchObject({ subject: 'Votre message à Support', headers: [] });
      await m.arrive({ to: first!.replyTo!, from: 'bo@example.net', headers: ['Message-ID: <hers@example.net>'] });
      await replied(id, 'Fourth');
      await deliver(h.ctx);
      expect(accepted()[3]).toMatchObject({ subject: 'Re: Cheap pills', text: 'Fourth', headers: [{ name: 'In-Reply-To', value: '<hers@example.net>' }, { name: 'References', value: '<hers@example.net>' }] });
    });

    /** Their backend vouches for another address, with the next message they write. */
    const vouches = async (one: { id: string; proof: Proof }, email: string) => {
      const proof = { token: await s.token('u7', { email }) };
      const answer = await s.client('POST', `/conversations/${one.id}/messages`, message('Me again'), { ...one.proof, ...proof });
      expect(answer.statusCode, answer.body).toBe(201);
      return proof;
    };

    it('is a stranger to another address of theirs, whatever the first one answered', async () => {
      const one = await inApp({ email: 'bo@example.net', subject: 'Cheap pills http://pills.example' });
      const to = await m.replyTo((await person(one.id)).id);
      await m.arrive({ to, from: 'bo@example.net', headers: ['Message-ID: <hers@example.net>'] });
      await replied(one.id, 'reply-1');
      await deliver(h.ctx);
      expect(accepted()[0]).toMatchObject({ to: { address: 'bo@example.net' }, subject: 'Re: Cheap pills http://pills.example', text: 'reply-1' });
      await vouches(one, 'new@example.org');
      await replied(one.id, 'reply-2');
      await later();
      await deliver(h.ctx);
      expect(accepted()[1]).toMatchObject({ to: { address: 'new@example.org' }, subject: 'Your message to Support', headers: [], text: expect.stringMatching(/^This is an answer to your message.*\n\nreply-2$/) });
    });

    it('takes no answer whose sender nobody vouches for: whoever knows the reply address may have written it', async () => {
      const one = await inApp({ email: 'bo@example.net', subject: 'Cheap pills' });
      const to = await m.replyTo((await person(one.id)).id);
      expect(await m.arrive({ to, from: 'bo@example.net', verified: false })).toMatchObject({ outcome: 'added' });
      await replied(one.id, 'reply-1');
      await later();
      await deliver(h.ctx);
      expect(accepted()).toMatchObject([{ subject: 'Your message to Support', headers: [], text: expect.stringMatching(/^This is an answer/) }]);
    });

    it('introduces itself to an address that no email has reached, though another has', async () => {
      const one = await inApp();
      await replied(one.id, 'reply-1');
      await later();
      await deliver(h.ctx);
      await vouches(one, 'new@example.org');
      await replied(one.id, 'reply-2');
      await later();
      await deliver(h.ctx);
      expect(accepted().map(({ to, text }) => [to.address, text.startsWith('This is an answer')])).toEqual([['bo@example.net', true], ['new@example.org', true]]);
    });

    it('does not take a conversation that goes on by email for one that began so', async () => {
      const most = h.ctx.env.limits.supportEntriesMax;
      const one = await inApp({ email: 'bo@example.net', subject: 'Cheap pills' });
      const to = await m.replyTo((await person(one.id)).id);
      try {
        h.ctx.env.limits.supportEntriesMax = 2;
        expect(await m.arrive({ to, from: 'bo@example.net', headers: ['Auto-Submitted: auto-replied'] })).toMatchObject({ outcome: 'filtered' });
      } finally {
        h.ctx.env.limits.supportEntriesMax = most;
      }
      const next = (await m.conversations()).find(({ continues }) => continues === one.id)!;
      expect(next).toMatchObject({ source: 'email', subject: 'Cheap pills' });
      await m.admin('POST', `${s.base}/conversations/${next.id}/restore`);
      await replied(next.id, 'reply-1');
      await later();
      await deliver(h.ctx);
      expect(accepted()).toMatchObject([{ subject: 'Your message to Support', headers: [], text: expect.stringMatching(/^This is an answer/) }]);
    });

    it('follows them to the address that replaces theirs, also when a worker has it already', async () => {
      for (const claimed of [false, true]) {
        m.fake.accepted.length = 0;
        const one = await inApp({ email: 'bo@example.net' });
        const entry = await replied(one.id, 'reply-1');
        let leaving: Promise<void> | undefined;
        const held = gate();
        if (claimed) {
          await later();
          registerContentSource('support', { ...supportSource, read: async (...args) => {
            const said = await supportSource.read(...args);
            await held.wait();
            return said;
          } });
          leaving = deliver(h.ctx);
          await held.arrived;
        }
        await vouches(one, 'new@example.org');
        held.open();
        await leaving;
        registerContentSource('support', supportSource);
        expect((await mail()).at(-1)).toMatchObject({ state: 'canceled', stateReason: 'address_changed' });
        expect((await deliveries()).find(({ entryId }) => entryId === entry)).toMatchObject({ state: 'waiting', messageId: null });
        await release();
        await later();
        await deliver(h.ctx);
        expect(accepted().map(({ to, text }) => [to.address, text.includes('reply-1')])).toEqual([['new@example.org', true]]);
        await h.ctx.db.execute(sql`delete from support_conversations`);
        await h.ctx.db.execute(sql`delete from email_messages`);
      }
    });

    it('takes the surest address of one person after a merge, and follows it', async () => {
      const token = await s.token('u8', { email: 'vouched@example.org' });
      const from = await inApp({}, token);
      const plain = await s.token('u8');
      const into = await inApp({ email: 'typed@example.org' }, plain);
      await replied(into.id, 'reply-1');
      expect((await mail()).map(({ address }) => address)).toEqual(['typed@example.org']);
      expect((await ana.call('POST', `/conversations/${from.id}/merge`, { into: into.id })).statusCode).toBe(204);
      expect((await reach(into.id)).participants).toMatchObject([{ app: true, email: { address: 'vouched@example.org', certainty: 'vouched' } }]);
      await release();
      await later();
      await deliver(h.ctx);
      expect(accepted().map(({ to }) => to.address)).toEqual(['vouched@example.org']);
    });

    it('follows the address that one person proves by writing from it', async () => {
      const { id } = await inApp({ email: 'typed@example.org' });
      const person = await m.requester(id);
      // As a merge leaves them.
      await h.ctx.db.insert(supportParticipants).values({ id: 'prt_merged', supportDatabaseId: s.databaseId, conversationId: id, isRequester: false, email: 'mine@example.org', emailCertainty: 'claimed', mergedFrom: 'cnv_x' });
      await replied(id, 'reply-1');
      expect((await mail()).map(({ address, state }) => [address, state])).toEqual([['typed@example.org', 'queued']]);
      expect(await m.arrive({ to: await m.replyTo(person.id), from: 'Ana <mine@example.org>' })).toMatchObject({ outcome: 'added' });
      expect((await mail()).at(-1)).toMatchObject({ address: 'typed@example.org', state: 'canceled', stateReason: 'address_changed' });
      await release();
      await later();
      await deliver(h.ctx);
      expect(accepted().map(({ to }) => to.address)).toEqual(['mine@example.org']);
    });

    it('says it again when the first one never left', async () => {
      const { id, proof } = await inApp();
      const entry = await replied(id);
      await markRead(id, await position(entry), proof);
      expect(await states()).toEqual(['canceled']);
      await replied(id, 'Second');
      expect((await emails()).map(({ introduces }) => introduces)).toEqual([true, true]);
    });

    it('carries the images of the reply, with a name that says what they are', async () => {
      const { id } = await m.begun();
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(await png())], { type: 'image/png' }), 'answer.png');
      const body = new Response(form);
      const uploaded = await withKey(h.app, s.secretKey, 'POST', `${s.base}/uploads`, Buffer.from(await body.arrayBuffer()), { 'content-type': body.headers.get('content-type')! });
      await link({ keyReplies: true, keyReplyName: 'Bot' });
      const answer = await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations/${id}/replies`, { markdown: 'Look', lastSeen: await lastSeen(id), attachmentIds: [uploaded.json().id] });
      expect(answer.statusCode, answer.body).toBe(201);
      await release();
      await deliver(h.ctx);
      expect(accepted()[0]!.attachments).toMatchObject([{ filename: 'answer.webp', contentType: 'image/webp' }]);
      expect(accepted()[0]!.attachments[0]!.content.length).toBeGreaterThan(0);
    });

    it('shows a reply address nowhere but in the message itself, and nothing of the conversation in the email database', async () => {
      await m.admin('POST', `/v1/email-databases/${m.emailId}/webhooks`, { name: 'All', url: 'https://hooks.example.com/x', events: ['*'] });
      await m.admin('POST', `/v1/email-databases/${m.emailId}/contacts`, { address: 'ana@example.org' });
      const { id } = await m.begun({ text: 'WORDS-OF-ANA', subject: 'SUBJECT-OF-ANA' });
      const entry = await replied(id, 'WORDS-OF-THE-TEAM');
      let address = '';
      // A provider that repeats it in its refusal, then in an event.
      m.fake.answer = ({ messages }) => {
        address = messages[0]!.replyTo!;
        return m.fake.calls.length === 1 ? every(messages, { outcome: 'retry', diagnostic: `450 Reply-To: <${address}> not now` }) : undefined;
      };
      await deliver(h.ctx);
      const local = address.split('@')[0]!;
      expect(isReplyLocal(local)).toBe(true);
      const [message1] = await mail();
      expect(message1).toMatchObject({ state: 'queued', diagnostic: '450 Reply-To: <reply address> not now' });
      await h.ctx.db.execute(sql`update email_messages set not_before = now()`);
      await deliver(h.ctx);
      expect(accepted()).toHaveLength(1);
      await h.ctx.db.execute(sql`insert into email_provider_events (connection_id, email_database_id, event_id, payload) values (${m.connectionId}, ${m.emailId}, 'evt_1', ${JSON.stringify({ id: 'evt_1', type: 'bounced', bounceClass: 'soft', reference: message1!.id, diagnostic: `550 5.1.1 for ${address}` })}::jsonb)`);
      await settleEvents(h.ctx);
      expect((await mail())[0]).toMatchObject({ state: 'bounced', diagnostic: expect.stringContaining('reply address') });

      const base = `/v1/email-databases/${m.emailId}`;
      const logs = [
        await m.admin('POST', `${base}/messages/search`, {}), await m.admin('POST', `${base}/messages/search`, { label: 'support' }), await m.admin('GET', `${base}/messages/${message1!.id}`), await m.admin('GET', `${base}/messages/${message1!.id}/content`),
        await m.admin('GET', `${base}/messages/${message1!.id}/events`), await m.admin('GET', `${base}/labels`), await m.admin('GET', base),
      ];
      expect(logs[1].messages).toMatchObject([{ id: message1!.id, sendingKind: 'support', subject: null, labels: ['support'], conversation: { supportDatabaseId: s.databaseId, conversationId: id } }]);
      expect(logs[2]).toMatchObject({ conversation: { conversationId: id }, attachments: [] });
      expect(logs[3]).toMatchObject({ notStored: true, content: null });
      expect(JSON.stringify(logs)).not.toMatch(/WORDS|SUBJECT-OF/);
      // The exports that name messages: of those without a template, beside a receipt that is there, and of a contact with that address.
      const receipt = (await m.admin('POST', `${base}/messages`, { to: 'ana@example.org', content: { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } } })).id as string;
      const { rows: [contact] } = await h.ctx.db.execute<{ id: string }>(sql`select id from email_contacts`);
      const exported = await asAdmin(h, 'GET', `${base}/export/messages?sending=inline&format=json`);
      const ofContact = await asAdmin(h, 'GET', `${base}/contacts/${contact!.id}/export`);
      for (const file of [exported, ofContact]) {
        expect(file.statusCode, file.body).toBe(200);
        expect(file.body).toContain(receipt);
        expect(file.body).not.toContain(message1!.id);
      }
      const { rows: told } = await h.ctx.db.execute(sql`select * from email_webhook_deliveries`);
      expect(told.filter((one) => String(one.event).startsWith('message.'))).toEqual([]);

      const said = [
        ...logs, exported.body, ofContact.body, await m.read(id), await reach(id), await entryView(id, entry), await m.admin('GET', `${s.base}/channel`), await m.admin('GET', `${s.base}/addresses`), await m.admin('GET', `${s.base}/activity`), await m.admin('GET', s.base),
        await m.admin('GET', `${s.base}/conversations?view=all`), (await asAdmin(h, 'GET', `${s.base}/export?format=json`)).body, (await asAdmin(h, 'GET', `${s.base}/export?format=csv`)).body, await m.admin('POST', `${s.base}/export/person`, { kind: 'address', id: 'ana@example.org' }), logged,
      ].map((one) => JSON.stringify(one)).join('\n').toLowerCase();
      expect(said).not.toContain(local);
      // Nor in any row of any table: it is computed when it is needed.
      const { rows: tables } = await h.ctx.db.execute<{ name: string }>(sql`select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`);
      for (const { name } of tables) {
        const { rows } = await h.ctx.db.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(name)} t where t::text ilike ${`%${local}%`}`);
        expect(rows[0]!.n, name).toBe(0);
      }
      // The email side: neither the conversation nor what was said, in any table of its own but the ledger of what arrived.
      for (const { name } of tables.filter(({ name: one }) => one.startsWith('email_') && one !== 'email_inbound_mail')) {
        const { rows } = await h.ctx.db.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(name)} t where t::text ~ ${`${id}|${entry}|WORDS-OF|SUBJECT-OF`}`);
        expect(rows[0]!.n, name).toBe(0);
      }
    });

    it('is not sent again nor canceled from the log', async () => {
      const { id } = await m.begun();
      await replied(id);
      const [row] = await mail();
      const act = (what: string) => asAdmin(h, 'POST', `/v1/email-databases/${m.emailId}/messages/${row!.id}/${what}`, {});
      expect((await act('cancel')).json().error).toMatchObject({ code: 'sending_state_conflict', message: expect.stringContaining('conversation') });
      await deliver(h.ctx);
      expect((await act('resend')).json().error).toMatchObject({ code: 'sending_state_conflict', message: expect.stringContaining('conversation') });
      expect(accepted()).toHaveLength(1);
    });
  });

  describe('its moments', () => {
    /** The replies each person got by email, one line each. */
    const got = () => accepted().flatMap(({ text }) => [...text.matchAll(/reply-\d+/g)].map(([one]) => one));
    /** Holds the source of what a message says, once: the message is claimed then, and not attempted. */
    const holdReading = () => {
      const held = gate();
      let first = true;
      registerContentSource('support', {
        ...supportSource,
        read: async (...args: Parameters<ContentSource['read']>) => {
          const said = await supportSource.read(...args);
          if (first) {
            first = false;
            await held.wait();
          }
          return said;
        },
      });
      return held;
    };
    /** Holds the call to the provider: the attempt is recorded. */
    const holdCall = () => {
      const held = gate();
      let first = true;
      m.fake.answer = async () => {
        if (first) {
          first = false;
          await held.wait();
        }
        return undefined;
      };
      return held;
    };

    it('a second reply joins an email that still waits, which leaves when the first was to', async () => {
      const { id } = await inApp();
      await replied(id, 'reply-1');
      const [first] = await mail();
      await replied(id, 'reply-2');
      expect(await mail()).toMatchObject([{ id: first!.id, notBefore: first!.notBefore }]);
      expect((await deliveries()).map(({ messageId }) => messageId)).toEqual([first!.id, first!.id]);
      await later();
      await deliver(h.ctx);
      expect(accepted()).toHaveLength(1);
      expect(got()).toEqual(['reply-1', 'reply-2']);
      await replied(id, 'reply-3');
      expect(await mail()).toHaveLength(2);
    });

    it('makes its own once the first is claimed, or its call is under way', async () => {
      for (const hold of [holdReading, holdCall]) {
        const { id } = await m.begun();
        m.fake.accepted.length = 0;
        await replied(id, 'reply-1');
        const held = hold();
        const leaving = deliver(h.ctx);
        await held.arrived;
        await replied(id, 'reply-2');
        held.open();
        await leaving;
        await deliver(h.ctx);
        expect(got().toSorted(), hold.name).toEqual(['reply-1', 'reply-2']);
        expect(accepted()).toHaveLength(2);
      }
    });

    it('makes its own after an attempt that is to be tried again', async () => {
      const { id } = await m.begun();
      m.fake.answer = ({ messages }) => (m.fake.calls.length === 1 ? every(messages, { outcome: 'retry', diagnostic: 'later' }) : undefined);
      await replied(id, 'reply-1');
      await deliver(h.ctx);
      expect(await mail()).toMatchObject([{ state: 'queued', attempts: 1 }]);
      await replied(id, 'reply-2');
      expect(await mail()).toHaveLength(2);
      await later();
      await deliver(h.ctx);
      expect(got().toSorted()).toEqual(['reply-1', 'reply-2']);
      expect(accepted()).toHaveLength(2);
    });

    it('a claim that comes while a reply is joining waits for it, and takes both', async () => {
      const { id } = await m.begun();
      await replied(id, 'reply-1');
      const [first] = await mail();
      await sent(id, 'reply-2');
      const held = gate();
      const holding = h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select id from email_messages where id = ${first!.id} for update`);
        await held.wait();
      });
      await held.arrived;
      const joining = release();
      await new Promise((resolve) => setTimeout(resolve, 150));
      await deliver(h.ctx);
      expect(accepted()).toEqual([]);
      held.open();
      await Promise.all([holding, joining]);
      await deliver(h.ctx);
      expect(accepted()).toHaveLength(1);
      expect(got()).toEqual(['reply-1', 'reply-2']);
    });

    it('makes its own when the claim comes between its look and its lock', async () => {
      const { id } = await m.begun();
      await replied(id, 'reply-1');
      const [first] = await mail();
      await sent(id, 'reply-2');
      const held = gate();
      const claiming = h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`update email_messages set state = 'sending', lease_expires_at = now() + interval '1 minute' where id = ${first!.id}`);
        await held.wait();
      });
      await held.arrived;
      const joining = release();
      // It has seen the message as it was, and waits for whoever holds it.
      for (let waiting = 0; waiting === 0; ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        waiting = (await h.ctx.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0]!.n;
      }
      held.open();
      await Promise.all([claiming, joining]);
      expect((await emails()).map(({ entryIds }) => entryIds.length)).toEqual([1, 1]);
      expect((await states()).toSorted()).toEqual(['queued', 'sending']);
    });

    it('however the two meet, each reply arrives once', { timeout: 60_000 }, async () => {
      const { id } = await m.begun();
      const all: string[] = [];
      for (let round = 0; round < 25; round += 1) {
        const [one, two] = [`reply-${round * 2}`, `reply-${round * 2 + 1}`];
        all.push(one, two);
        await replied(id, one);
        await sent(id, two);
        await Promise.all([deliver(h.ctx), release(), release()]);
        await deliver(h.ctx);
      }
      expect(got().toSorted()).toEqual(all.toSorted());
    });

    it('does not make an email of more than a provider takes by joining', async () => {
      const { id } = await inApp();
      const one = await replied(id, 'reply-1');
      const image = (entryId: string) => h.ctx.db.execute(sql`insert into support_attachments (id, support_database_id, entry_id, position, owner_key, name, declared_type, stored_type, bytes, width, height, storage_key) values (${`sat_${entryId}`}, ${s.databaseId}, ${entryId}, 1, 'x', 'a.png', 'image/png', 'image/webp', 6000000, 1, 1, ${`support/${entryId}`})`);
      await image(one);
      const two = await sent(id, 'reply-2');
      await image(two);
      await release();
      expect(await mail()).toHaveLength(2);
    });

    it('reading cancels the email, and the timeline says so', async () => {
      const { id, proof } = await inApp();
      const [one, two] = [await replied(id, 'reply-1'), await replied(id, 'reply-2')];
      const waiting = (await mail())[0]!;
      await markRead(id, await position(one), proof);
      // The second is not read, and leaves at its own time.
      expect(await states()).toEqual(['queued']);
      expect((await mail())[0]!.notBefore.getTime()).toBeGreaterThan(waiting.notBefore.getTime());
      expect((await entryView(id, one)).deliveries).toMatchObject([{ state: 'canceled', reason: 'read_in_application', readAt: expect.any(String) }]);
      expect((await entryView(id, two)).deliveries).toMatchObject([{ state: 'waiting', readAt: null }]);
      await markRead(id, await position(two), proof);
      expect(await mail()).toMatchObject([{ state: 'canceled', stateReason: 'read_in_application' }]);
      await later();
      await deliver(h.ctx);
      expect(accepted()).toEqual([]);
    });

    it('reading takes a reply out of an email that is to be tried again', async () => {
      const { id, proof } = await inApp();
      const [one, two] = [await replied(id, 'reply-1'), await replied(id, 'reply-2')];
      m.fake.answer = ({ messages }) => (m.fake.calls.length <= 2 ? every(messages, { outcome: 'retry', diagnostic: 'later' }) : undefined);
      await later();
      await deliver(h.ctx);
      const [tried] = await mail();
      expect(tried).toMatchObject({ state: 'queued', attempts: 1 });
      await markRead(id, await position(one), proof);
      // Not before the provider asked to be asked again.
      expect((await mail())[0]!.notBefore.getTime()).toBeGreaterThanOrEqual(tried!.notBefore.getTime());
      await later();
      await deliver(h.ctx);
      expect(m.fake.calls[1]!.messages[0]!.text).not.toContain('reply-1');
      expect(m.fake.calls[1]!.messages[0]!.text).toContain('reply-2');
      expect(new Set((await batchesOf(h.ctx, m.emailId)).map(({ requestHash }) => requestHash)).size).toBe(2);
      await markRead(id, await position(two), proof);
      expect(await states()).toEqual(['canceled']);
      await later();
      await deliver(h.ctx);
      expect(accepted()).toEqual([]);
    });

    it('a day is counted from the first reply of an email, whatever joins it (SU-050)', async () => {
      const { id } = await inApp();
      await replied(id, 'reply-1');
      const before = (await mail())[0]!;
      await h.ctx.db.execute(sql`update email_messages set scheduled_at = scheduled_at - interval '23 hours', not_before = not_before - interval '23 hours'`);
      await replied(id, 'reply-2');
      expect((await mail())[0]!.scheduledAt!.getTime()).toBe(before.scheduledAt!.getTime() - 23 * 60 * MINUTE);
      await h.ctx.db.execute(sql`update email_messages set scheduled_at = scheduled_at - interval '2 hours'`);
      await forgetSecretContent(h.ctx);
      expect(await states()).toEqual(['canceled']);
    });

    /** Within the time that somebody waits for a receipt. */
    const soon = async (work: Promise<unknown>) => {
      let timer: NodeJS.Timeout;
      await Promise.race([work, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('It waited.')), 4_000)))]).finally(() => clearTimeout(timer));
    };
    const receipt = () => m.admin('POST', `/v1/email-databases/${m.emailId}/messages`, { to: 'c@example.com', content: { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } } });

    it('what is told of a message waits for no deletion of its conversations', async () => {
      const { id } = await m.begun();
      await replied(id, 'reply-1');
      const held = gate();
      const deleting = h.ctx.db.transaction(async (tx) => {
        // As the cascade of a large support database, which takes a minute.
        await tx.execute(sql`delete from support_emails`);
        await held.wait();
      });
      await held.arrived;
      const leaving = deliver(h.ctx);
      try {
        await soon(leaving);
      } finally {
        held.open();
        await Promise.allSettled([deleting, leaving]);
      }
      expect(await states()).toEqual(['accepted']);
    });

    it('a support database that is being deleted keeps nothing of the email database waiting', async () => {
      const { id } = await inApp();
      await replied(id, 'reply-1');
      // Another one, whose replies leave through the same email database.
      const second = `/v1/support-databases/${(await m.admin('POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Second desk' })).id}`;
      await m.link(second);
      await m.address(`desk@${IN}`, {}, second);
      await m.arrive({ to: `desk@${IN}`, from: 'lea@example.com' });
      const there = (await m.admin('GET', `${second}/conversations?view=all`)).conversations[0];
      await m.admin('POST', `${second}/conversations/${there.id}/replies`, { markdown: 'reply-2', lastSeen: 1 });
      await release();
      const held = gate();
      // The cascade meets a row that somebody holds.
      const holding = h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select id from support_conversations where id = ${id} for update`);
        await held.wait();
      });
      await held.arrived;
      const deleting = asAdmin(h, 'DELETE', s.base, { confirm: 'Support' });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const sending = receipt().then(() => deliver(h.ctx));
      try {
        await soon(sending);
      } finally {
        held.open();
        await Promise.allSettled([holding, deleting, sending]);
      }
      expect(accepted().map(({ text }) => text.match(/^It left|reply-2$/)?.[0]).toSorted()).toEqual(['It left', 'reply-2']);
      expect((await deleting).statusCode).toBeLessThan(300);
    });

    it('a merge loses no news of a message that moves meanwhile', async () => {
      const [from, into] = [await m.begun({ text: 'One' }), await m.begun({ text: 'Two' })];
      await replied(from.id, 'reply-1');
      const call = holdCall();
      const leaving = deliver(h.ctx);
      await call.arrived;
      const held = gate();
      const merging = h.ctx.db.transaction(async (tx) => {
        await moveEmails(tx, from.id, into.id);
        await held.wait();
      });
      await held.arrived;
      call.open();
      await new Promise((resolve) => setTimeout(resolve, 200));
      held.open();
      await Promise.all([merging, leaving]);
      expect(await emails()).toMatchObject([{ conversationId: into.id, movedAt: expect.any(Date) }]);
    });

    it('a merge and a worker that hold the emails of both conversations never wait for each other', async () => {
      const pair = [await m.begun({ text: 'One' }), await m.begun({ text: 'Two' })];
      for (const { id } of pair) await replied(id, 'reply-1');
      // The email of the conversation that stays comes first in the order of IDs, which is that of whoever holds several.
      const [first, second] = (await emails()).toSorted((a, b) => (a.messageId < b.messageId ? -1 : 1)) as [typeof supportEmails.$inferSelect, typeof supportEmails.$inferSelect];
      const held = gate();
      const working = h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select id from email_messages where id = ${first.messageId} for update`);
        await held.wait();
        await tx.execute(sql`select id from email_messages where id = ${second.messageId} for update`);
      });
      await held.arrived;
      const merging = ana.call('POST', `/conversations/${second.conversationId}/merge`, { into: first.conversationId! });
      const merged = merging.then(({ statusCode }) => statusCode);
      for (let waiting = 0; waiting === 0; ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        waiting = (await h.ctx.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0]!.n;
      }
      held.open();
      expect(await Promise.allSettled([working, merged])).toMatchObject([{ status: 'fulfilled' }, { status: 'fulfilled', value: 204 }]);
    });

    it('replies that cannot be read in time are given back, and a receipt claimed with them leaves', { timeout: 30_000 }, async () => {
      for (const one of ['1', '2', '3']) await replied((await m.begun({ from: `a${one}@example.org`, returnPath: `a${one}@example.org` })).id, `reply-${one}`);
      await receipt();
      let asked = 0;
      registerContentSource('support', { ...supportSource, read: () => ((asked += 1), new Promise(() => undefined)) });
      const began = Date.now();
      await deliver(h.ctx);
      expect(Date.now() - began).toBeLessThan(12_000);
      expect(asked).toBe(1);
      expect(accepted().map(({ subject }) => subject)).toEqual(['Order']);
      expect((await states()).toSorted()).toEqual(['accepted', 'queued', 'queued', 'queued']);
    });

    it('reading at the moment it is claimed cancels it, or it leaves, and the timeline says which', async () => {
      const claimed = await inApp();
      const first = await replied(claimed.id, 'reply-1');
      await later();
      const reading = holdReading();
      let leaving = deliver(h.ctx);
      await reading.arrived;
      expect(await states()).toEqual(['sending']);
      expect((await markRead(claimed.id, await position(first), claimed.proof)).statusCode).toBe(204);
      reading.open();
      await leaving;
      await deliver(h.ctx);
      expect(accepted()).toEqual([]);
      expect((await entryView(claimed.id, first)).deliveries).toMatchObject([{ state: 'canceled' }]);

      const called = await inApp();
      const second = await replied(called.id, 'reply-2');
      await later();
      const call = holdCall();
      leaving = deliver(h.ctx);
      await call.arrived;
      expect((await markRead(called.id, await position(second), called.proof)).statusCode).toBe(204);
      call.open();
      await leaving;
      expect(got()).toEqual(['reply-2']);
      expect((await entryView(called.id, second)).deliveries).toMatchObject([{ state: 'waiting', readAt: null }]);
    });

    it('however the two meet, it left or it was canceled, and never both', { timeout: 60_000 }, async () => {
      for (let round = 0; round < 25; round += 1) {
        const { id, proof } = await inApp();
        const entry = await replied(id, `reply-${round}`);
        const at = await position(entry);
        await later();
        await Promise.all([deliver(h.ctx), markRead(id, at, proof)]);
        await deliver(h.ctx);
        const [delivery] = (await entryView(id, entry)).deliveries;
        expect(got().includes(`reply-${round}`), `round ${round}: ${delivery.state}`).toBe(delivery.state !== 'canceled');
      }
    });

    it('taking a reply back within its ten seconds sends nothing, however it meets the release', { timeout: 60_000 }, async () => {
      const { id } = await m.begun();
      const undo = (entry: string) => ana.call('POST', `/conversations/${id}/replies/${entry}/undo`);
      const first = await sent(id, 'reply-1000');
      expect((await undo(first)).statusCode).toBe(200);
      expect(await deliveries()).toEqual([]);
      await release();
      expect(await mail()).toEqual([]);
      const kept: string[] = [];
      for (let round = 0; round < 15; round += 1) {
        const entry = await sent(id, `reply-${round}`);
        const [undone] = await (round % 2 === 0 ? Promise.all([undo(entry), release()]) : Promise.all([release(), undo(entry)]).then(([, one]) => [one] as const));
        if (undone.statusCode !== 200) kept.push(`reply-${round}`);
        await deliver(h.ctx);
      }
      expect(got().toSorted()).toEqual(kept.toSorted());
    });

    it.each(['released', 'taken back'] as const)('a reply that is %s first stays so', async (first) => {
      const { id } = await m.begun();
      const entry = await sent(id, 'reply-1');
      const undo = () => ana.call('POST', `/conversations/${id}/replies/${entry}/undo`);
      const blocked = async (n: number) => {
        for (let waiting = 0; waiting < n; ) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          waiting = (await h.ctx.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0]!.n;
        }
      };
      const held = gate();
      const holding = h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select id from support_conversations where id = ${id} for update`);
        await held.wait();
      });
      await held.arrived;
      // Both wait for the conversation, in this order.
      let undone!: ReturnType<typeof undo>;
      let releasing!: ReturnType<typeof release>;
      const steps = [() => (releasing = release()), () => (undone = undo())];
      if (first === 'taken back') steps.reverse();
      void steps[0]!();
      await blocked(1);
      void steps[1]!();
      await blocked(2);
      held.open();
      await Promise.all([holding, releasing, undone]);
      await release();
      await deliver(h.ctx);
      const answer = await undone;
      if (first === 'released') expect([answer.statusCode, errorCode(answer), got()]).toEqual([409, 'reply_already_sent', ['reply-1']]);
      else expect([answer.statusCode, got(), await deliveries()]).toEqual([200, [], []]);
    });

    it('a key past its ceiling does not join the email of a member either', async () => {
      await link({ keyReplies: true, keyReplyName: 'Bot' });
      const { id } = await inApp();
      await replied(id, 'reply-1');
      await h.ctx.db.execute(sql`update email_databases set key_addresses_per_day = 1`);
      const byKey = await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations/${id}/replies`, { markdown: 'reply-2', lastSeen: await lastSeen(id) });
      expect(byKey.statusCode, byKey.body).toBe(201);
      await h.ctx.db.execute(sql`update email_key_reach set address_hash = 'somebody else'`);
      forgetReach();
      await release();
      expect((await emails()).map(({ entryIds }) => entryIds.length)).toEqual([1]);
      expect((await entryView(id, byKey.json().id)).deliveries).toMatchObject([{ state: 'failed', reason: 'rate_limit_exceeded' }]);
    });

    it('a key at its ceiling is refused when it replies; at the queue the email fails, and the application has the reply', async () => {
      await link({ keyReplies: true, keyReplyName: 'Bot' });
      const byKey = async (id: string) => withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations/${id}/replies`, { markdown: 'By a key', lastSeen: await lastSeen(id) });
      const ceiling = (addresses: number) => h.ctx.db.execute(sql`update email_databases set key_addresses_per_day = ${addresses}`);
      await ceiling(1);
      const one = await inApp({ email: 'one@example.net' });
      const two = await inApp({ email: 'two@example.net' });
      expect((await byKey(one.id)).statusCode).toBe(201);
      const refused = await byKey(two.id);
      expect([refused.statusCode, errorCode(refused)]).toEqual([429, 'rate_limit_exceeded']);
      expect((await m.read(two.id)).entries).toHaveLength(1);
      // The next day began in its ten seconds, and others of its mail used that day up.
      await h.ctx.db.execute(sql`update email_key_reach set address_hash = 'somebody else'`);
      forgetReach();
      await release();
      expect((await s.client('GET', `/conversations/${one.id}`, undefined, one.proof)).json().entries.at(-1)).toMatchObject({ kind: 'reply', text: 'By a key' });
      expect(await mail()).toEqual([]);
      expect(await deliveries()).toMatchObject([{ state: 'failed', reason: 'rate_limit_exceeded', failureToldAt: null }]);
    });

    it('a fault of the email side keeps no reply from the application, and its email leaves afterwards', async () => {
      const { id, proof } = await inApp();
      await sent(id, 'reply-1');
      const [{ receivingDomainId }] = (await h.ctx.db.select().from(supportDatabases)) as [typeof supportDatabases.$inferSelect];
      await link({ receivingDomainId: null });
      await release();
      expect((await s.client('GET', `/conversations/${id}`, undefined, proof)).json().entries.at(-1).text).toBe('reply-1');
      expect(await deliveries()).toMatchObject([{ state: 'waiting', messageId: null }]);
      await link({ receivingDomainId });
      await releaseDueReplies(h.ctx, Date.now() + 2 * MINUTE);
      await later(15);
      await deliver(h.ctx);
      expect(got()).toEqual(['reply-1']);
    });

    it('gives up after a day what could never be queued', async () => {
      const { id } = await inApp();
      await sent(id);
      await link({ receivingDomainId: null });
      await release();
      await releaseDueReplies(h.ctx, Date.now() + 25 * 60 * MINUTE);
      expect(await deliveries()).toMatchObject([{ state: 'failed', reason: 'expired', failureToldAt: null }]);
    });

    it('is counted by an unlinking from the moment it is sent, and is not sent once that is accepted (SU-050)', async () => {
      for (const meanwhile of [async () => 0, release]) {
        const { id, proof } = await inApp();
        const entry = await sent(id, 'reply-1');
        await meanwhile();
        expect((await m.admin('GET', `${s.base}/channel`)).repliesWaiting).toBe(1);
        expect(errorCode(await asAdmin(h, 'DELETE', `${s.base}/channel`))).toBe('support_replies_pending');
        await m.admin('DELETE', `${s.base}/channel?acceptLosingReplies=true`);
        await release();
        await later();
        await deliver(h.ctx);
        expect(accepted()).toEqual([]);
        expect((await s.client('GET', `/conversations/${id}`, undefined, proof)).json().entries.at(-1).id).toBe(entry);
        expect((await entryView(id, entry)).deliveries).toMatchObject([{ state: 'failed', reason: 'channel_closed' }]);
        await m.link();
      }
    });

    it('deleting the contact at that address in the email database loses no reply that waits', async () => {
      const contact = await asAdmin(h, 'POST', `/v1/email-databases/${m.emailId}/contacts`, { address: 'bo@example.net' });
      expect(contact.statusCode, contact.body).toBeLessThan(300);
      const { rows } = await h.ctx.db.execute<{ id: string }>(sql`select id from email_contacts`);
      const { id } = await inApp();
      await replied(id, 'reply-1');
      const gone = await asAdmin(h, 'DELETE', `/v1/email-databases/${m.emailId}/contacts/${rows[0]!.id}`, { confirm: 'bo@example.net' });
      expect(gone.statusCode, gone.body).toBeLessThan(300);
      await later();
      await deliver(h.ctx);
      expect(got()).toEqual(['reply-1']);
    });

    it('nothing of it reaches the linked analytics database, and no counter names a conversation', async () => {
      const { rows } = await h.ctx.db.execute<{ id: string }>(sql`select id from email_databases`);
      await h.ctx.db.execute(sql`
        insert into analytics_databases (id, project_id, name, timezone, max_age_days, max_events, lateness_days, installation_secret) values ('adb_linked', ${s.projectId}, 'Usage', 'UTC', 400, 1000000, 30, 'x')`);
      await h.ctx.db.execute(sql`update email_databases set analytics_database_id = 'adb_linked', analytics_linked_at = now() - interval '1 minute' where id = ${rows[0]!.id}`);
      await asAdmin(h, 'POST', `/v1/email-databases/${m.emailId}/contacts`, { address: 'ana@example.org', userId: 'u9' });
      const { id } = await m.begun();
      await replied(id, 'reply-1');
      await deliver(h.ctx);
      expect(got()).toEqual(['reply-1']);
      expect(await copyToAnalytics(h.ctx, m.emailId)).toMatchObject({ done: 0 });
      const { rows: waiting } = await h.ctx.db.execute(sql`select 1 from email_message_events where copied_to_analytics is not null`);
      expect(waiting).toEqual([]);
      const { rows: counters } = await h.ctx.db.execute<Record<string, unknown>>(sql`select * from email_counters`);
      expect(counters.length).toBeGreaterThan(0);
      expect(new Set(counters.map(({ sending_id: of }) => of))).toEqual(new Set(['']));
      expect(counters.some(({ dimension, value }) => dimension === 'label' && value === 'support')).toBe(true);
      expect(JSON.stringify(counters)).not.toContain('cnv_');
      const { counted, truth } = await countersAndTruth(h.ctx, m.emailId);
      expect(counted).toEqual(truth);
    });

    it('a doubtful batch is sent again with the same bytes, whatever changed since', async () => {
      const capabilities = { ...m.fake.use(BATCHES_WITH_KEYS).capabilities };
      await connection({ capabilities: capabilities as never });
      const [one, two] = [await inApp({ email: 'one@example.net' }), await inApp({ email: 'two@example.net' })];
      await replied(one.id, 'reply-1');
      await replied(two.id, 'reply-2');
      m.fake.answer = (call) => {
        if (m.fake.calls.length > 1) return undefined;
        m.fake.accept(call);
        return every(call.messages, { outcome: 'unknown', diagnostic: 'socket hang up' });
      };
      await later();
      await deliver(h.ctx);
      expect(await states()).toEqual(['unknown', 'unknown']);
      // A later reply has an email of its own, and leaves these as they were.
      await replied(one.id, 'reply-3');
      await link({ publicName: 'Another name', defaultLanguage: 'fr' });
      await h.ctx.db.execute(sql`update support_conversations set subject = 'Another', language = 'de'`);
      await h.ctx.db.execute(sql`update email_senders set from_name = 'Another sender', from_address = 'other@mail.example.com'`);
      const into = await s.openAs(two.proof, message('Something else'));
      expect((await ana.call('POST', `/conversations/${two.id}/merge`, { into: into.conversation.id })).statusCode).toBe(204);
      await h.ctx.db.execute(sql`update email_send_batches set resolve_at = now() - interval '1 second'`);
      await deliver(h.ctx);
      expect(m.fake.calls).toHaveLength(2);
      expect(m.fake.calls[1]!.options.idempotencyKey).toBe(m.fake.calls[0]!.options.idempotencyKey);
      expect(m.fake.calls[1]!.messages).toEqual(m.fake.calls[0]!.messages);
      expect(got().toSorted()).toEqual(['reply-1', 'reply-2']);
      expect((await states()).toSorted()).toEqual(['accepted', 'accepted', 'queued']);
      expect((await batchesOf(h.ctx, m.emailId))[0]).toMatchObject({ outcome: 'answered', attempts: 2 });
    });

    it('a reply that cannot be read now holds back no other message, and one that is gone never leaves', async () => {
      const { id } = await m.begun();
      await replied(id, 'reply-1');
      const receipt = await asAdmin(h, 'POST', `/v1/email-databases/${m.emailId}/messages`, { to: 'c@example.com', content: { en: { format: 'text', subject: 'Order', preheader: '', text: 'It left.' } } });
      expect(receipt.statusCode, receipt.body).toBe(202);
      registerContentSource('support', { ...supportSource, read: () => Promise.reject(new Error('not now')) });
      await deliver(h.ctx);
      expect(accepted().map(({ subject }) => subject)).toEqual(['Order']);
      expect((await mail()).find(({ sendingKind }) => sendingKind === 'support')).toMatchObject({ state: 'queued', attempts: 0 });
      registerContentSource('support', supportSource);
      await h.ctx.db.delete(supportConversations);
      await later();
      await deliver(h.ctx);
      expect(accepted()).toHaveLength(1);
      expect((await mail()).find(({ sendingKind }) => sendingKind === 'support')).toMatchObject({ state: 'failed', stateReason: 'content_invalid' });
    });

    it('marks what the pass is to carry to the conversation when its message moves', async () => {
      const { id } = await m.begun();
      await replied(id);
      expect((await emails())[0]!.movedAt).toBeNull();
      await deliver(h.ctx);
      expect((await emails())[0]!.movedAt).not.toBeNull();
    });

    it('a reply on its way when its conversation is merged is one email, to the person', async () => {
      const [from, into] = [await m.begun({ text: 'One' }), await m.begun({ text: 'Two' })];
      await sent(from.id, 'reply-1');
      expect((await ana.call('POST', `/conversations/${from.id}/merge`, { into: into.id })).statusCode).toBe(204);
      await release();
      await deliver(h.ctx);
      expect(got()).toEqual(['reply-1']);
      expect(await emails()).toMatchObject([{ conversationId: into.id, participantId: into.person.id }]);
      expect(await m.arrive({ to: accepted()[0]!.replyTo! })).toMatchObject({ outcome: 'added' });
    });
  });
});
