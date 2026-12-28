import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { emailMessages, notificationDeliveries, supportActivity, supportAddresses, supportConversations, supportDatabases, supportDeliveries, supportParticipants } from '../../src/db/schema.js';
import { Delivery } from '../../src/services/email/delivery.js';
import { registerConsumer, takeMail } from '../../src/services/email/inbound/mail.js';
import { receivingDomainProblem, receivingDomainRecovered } from '../../src/services/email/notices.js';
import { MailPulls } from '../../src/services/email/provider-pulls.js';
import { runNotificationBatch } from '../../src/services/notifications.js';
import { arrivedAt, channelOf, replyAddressee, watchChannels } from '../../src/services/support/channel.js';
import { replyAddress, replyHash } from '../../src/services/support/reply-address.js';
import { asAdmin, createProject, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { FAKE_CAPABILITIES, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake } from '../setup/mail.js';
import { fakeEvents } from '../setup/mail-events.js';
import { mailFrom, Mailroom, receivingDomain } from '../setup/mailroom.js';
import { addMember, setupSupport, type Call, type Member, type SupportSetup } from '../setup/support.js';

/** The link of a support database to an email database, its addresses, and what keeps them from working (SU-050, SU-052, SU-053, SU-067, SU-130). */

const DOMAIN = 'in.example.com';
const HELLO = `hello@${DOMAIN}`;
const CAPABILITIES = { ...FAKE_CAPABILITIES, receives: { spam: true, virus: true, dkimComparesFrom: true, largest: 40_000_000 } };
type Answer = { statusCode: number; body: string; json: () => any };

describe('the email channel', () => {
  let h: Harness;
  let s: SupportSetup;
  let fake: FakeProvider;
  let room: Mailroom;
  let emailId: string;
  let connectionId: string;
  let senderId: string;
  let link: { emailDatabaseId: string; senderId: string; receivingDomainId: string };

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    room = new Mailroom();
    fake = installFakeProvider().use(CAPABILITIES);
    fake.receive = () => room.operations();
    s = await setupSupport(h);
    emailId = await emailDatabase('Harbour letters');
    ({ connectionId, senderId } = await connectFake(h.ctx, emailId, { capabilities: CAPABILITIES }));
    await receivingDomain(h.ctx, emailId, connectionId, DOMAIN);
    link = { emailDatabaseId: emailId, senderId, receivingDomainId: `rcd_${DOMAIN}` };
  });

  const emailDatabase = async (name: string, projectId = s.projectId) => (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name })).json().id as string;
  const byAdmin: Call = (method, path, body) => asAdmin(h, method, `${s.base}${path}`, body);
  const byKey: Call = (method, path, body) => withKey(h.app, s.secretKey, method, `${s.base}${path}`, body);
  const mail = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${emailId}${path}`, body);
  const ok = async (answer: PromiseLike<Answer>, status = 200) => {
    const { statusCode, body } = await answer;
    expect(statusCode, body).toBe(status);
    return body === '' ? null : JSON.parse(body);
  };
  const refused = async (answer: PromiseLike<Answer>, status: number, code: string) => {
    const response = await answer;
    expect([response.statusCode, response.json().error?.code], response.body).toEqual([status, code]);
    return response.json().error.message as string;
  };
  const linked = () => ok(byAdmin('PUT', '/channel', link));
  const add = (address = HELLO, more: object = {}, call: Call = byAdmin) => call('POST', '/addresses', { address, name: 'Hello', ...more });
  const addresses = async (call: Call = byAdmin) => (await ok(call('GET', '/addresses'))).addresses as any[];
  const row = async () => (await h.ctx.db.select().from(supportDatabases).where(eq(supportDatabases.id, s.databaseId)))[0]!;
  const activity = async () => (await ok(byAdmin('GET', '/activity'))).activity as any[];
  const anotherSupport = async () => `/v1/support-databases/${(await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Second desk' })).json().id}`;
  const joinsEmail = (member: Member, role: string, id = emailId) => h.ctx.db.execute(sql`insert into email_database_memberships (email_database_id, user_id, role) values (${id}, ${member.id}, ${role}::inlet_role)`);

  /** A reply to somebody at an address, as the email side holds it (Task 10). */
  const reply = async (state: string | null, n = 1) => {
    const { conversation } = await s.openAs();
    const entry = await ok(byAdmin('POST', `/conversations/${conversation.id}/replies`, { markdown: 'Yes', lastSeen: 1 }), 201);
    const [person] = await h.ctx.db.select().from(supportParticipants).where(eq(supportParticipants.conversationId, conversation.id));
    const messageId = state === null ? null : `msg_reply_${n}`;
    if (messageId !== null) {
      await h.ctx.db.execute(sql`insert into email_messages (id, email_database_id, address, address_normalized, recipient_domain, sending_kind, stream, sender_domain, priority, state, batch_id)
        values (${messageId}, ${emailId}, 'ana@example.org', 'ana@example.org', 'example.org', 'support', 'transactional', 'mail.example.com', 1, ${state}::inlet_email_message_state, ${state === 'sending' ? 'ebt_1' : null})`);
      await h.ctx.db.execute(sql`insert into support_emails (message_id, support_database_id, kind, conversation_id, participant_id, entry_ids, sender, subject) values (${messageId}, ${s.databaseId}, 'reply', ${conversation.id}, ${person!.id}, ${`{${entry.id}}`}, '{}', 'Hello')`);
    }
    await h.ctx.db.insert(supportDeliveries).values({ entryId: entry.id, participantId: person!.id, channel: 'email', supportDatabaseId: s.databaseId, messageId });
    return { entryId: entry.id as string, participantId: person!.id, conversationId: conversation.id, messageId };
  };
  const deliveries = async () => (await h.ctx.db.select().from(supportDeliveries).orderBy(supportDeliveries.messageId)).map(({ messageId, state, reason }) => [messageId, state, reason]);
  const messages = async () => (await h.ctx.db.select().from(emailMessages).orderBy(emailMessages.id)).map(({ id, state, stateReason }) => [id, state, stateReason]);

  it('says whether the provider takes the mail of a domain, or that it is not known, to who cannot open the email database too (SU-052)', async () => {
    await linked();
    await ok(add(), 201);
    const vic = await addMember(h, s, 'vic', 'viewer');
    const told = async () => {
      const { linked: of } = await ok(vic.call('GET', '/channel'));
      const [one] = await addresses(vic.call);
      expect([of.name, one.receivingDomain.providerTakes]).toEqual([null, of.receivingDomain.providerTakes]);
      return of.receivingDomain.providerTakes;
    };
    expect(await told()).toBeNull();
    await h.ctx.db.execute(sql`update email_receiving_domains set problems_read_at = now()`);
    expect(await told()).toBe(true);
    await h.ctx.db.execute(sql`update email_receiving_domains set problems = '[{"code": "domain_not_verified", "message": "Account 4411 has not verified it"}]'`);
    expect(await told()).toBe(false);
    expect(JSON.stringify([await ok(vic.call('GET', '/channel')), await addresses(vic.call)])).not.toContain('4411');
    // What it said before the last set-up was of something else, and before it said anything there is nothing to tell.
    await h.ctx.db.execute(sql`update email_receiving_domains set problems = '[]', set_up_at = problems_read_at + interval '1 minute'`);
    expect(await told()).toBeNull();
    await h.ctx.db.execute(sql`update email_receiving_domains set problems_read_at = null, set_up_at = null`);
    expect(await told()).toBeNull();
  });

  describe('what the provider has against a receiving domain (SU-052, SU-053)', () => {
    /** Every code that `check` of the two adapters gives, and whether it keeps the mail away or only says that Inlet cannot tell. */
    const CODES: [string, string, false | null][] = [
      ['ses', 'receiving_settings', false], ['ses', 'receipt_rule_missing', false], ['ses', 'receipt_rule_changed', false], ['ses', 'domain_not_verified', false],
      ['ses', 'receipt_rule_stopped', null], ['ses', 'receiving_permission', null],
      ['resend', 'receiving_not_set_up', false], ['resend', 'receiving_domain_missing', false], ['resend', 'receiving_off', false], ['resend', 'receiving_not_verified', false],
      // The key may only send: Inlet cannot fetch what Resend receives.
      ['resend', 'receiving_permission', false],
      ['resend', 'webhook_missing', false], ['resend', 'webhook_address', false], ['resend', 'webhook_disabled', false], ['resend', 'webhook_receiving_missing', false], ['resend', 'signing_secret_missing', false], ['resend', 'signing_secret_wrong', false],
      // Of what was sent. Whether it posts received mail is a problem of its own.
      ['resend', 'webhook_events_missing', null],
    ];
    const has = async (provider: string, codes: string[]) => {
      await h.ctx.db.execute(sql`update email_connections set provider = ${provider} where id = ${connectionId}`);
      await h.ctx.db.execute(sql`update email_receiving_domains set problems_read_at = now(), problems = ${JSON.stringify(codes.map((code) => ({ code, message: `About ${code}.` })))}::jsonb`);
    };
    const takes = async () => {
      const { receivingDomain: own } = (await ok(byAdmin('GET', '/channel'))).linked;
      expect((await addresses())[0].receivingDomain.providerTakes).toBe(own.providerTakes);
      const page = await ok(mail('GET', `/receiving-domains/rcd_${DOMAIN}`));
      expect(page.providerTakes).toBe(own.providerTakes);
      return [own.providerTakes, page.problems.map(({ stopsMail }: { stopsMail: boolean }) => stopsMail)];
    };
    beforeEach(async () => {
      await linked();
      await ok(add(), 201);
    });

    it.each(CODES)('%s, %s', async (provider, code, expected) => {
      await has(provider, [code]);
      expect(await takes()).toEqual([expected, [expected === false]]);
    });

    it('is not known while the MX record is not found, for the one code that waits for it: Resend says so until the record is there', async () => {
      for (const state of ['pending', 'lost']) {
        await h.ctx.db.execute(sql`update email_receiving_domains set state = ${state}`);
        await has('resend', ['receiving_not_verified']);
        expect(await takes()).toEqual([null, [false]]);
        await has('resend', ['receiving_not_verified', 'receiving_off']);
        expect(await takes()).toEqual([false, [false, true]]);
      }
    });

    it('is false for one that stops mail, whatever else cannot be told', async () => {
      await has('ses', ['receipt_rule_stopped', 'receiving_permission']);
      expect(await takes()).toEqual([null, [false, false]]);
      await has('ses', ['receipt_rule_stopped', 'domain_not_verified']);
      expect(await takes()).toEqual([false, [false, true]]);
    });

    const incident = (kind: string, subject: string, code: string) => h.ctx.db.execute(sql`insert into email_incidents (id, email_database_id, kind, subject, opened_at, figures) values (${`ein_${kind}_${subject}`}, ${emailId}, ${kind}, ${subject}, now(), ${JSON.stringify({ code })}::jsonb)`);
    const open = async () => {
      const { problems, receivingDomain: own } = (await ok(byAdmin('GET', '/channel'))).linked;
      return [problems.map(({ code }: { code: string }) => code), own.problems, Object.fromEntries((await addresses()).map(({ address, receivingDomain: of }) => [address, of.problems]))];
    };

    it('is no problem of the channel while Inlet cannot tell whether mail arrives', async () => {
      await has('ses', ['receipt_rule_stopped']);
      await incident('receiving_domain', `rcd_${DOMAIN} provider`, 'receipt_rule_stopped');
      expect(await open()).toEqual([[], [], { [HELLO]: [] }]);
      // Something that stops it came since, and the incident is the same one.
      await has('ses', ['receipt_rule_stopped', 'receipt_rule_missing']);
      expect(await open()).toEqual([['receiving_domain'], ['receiving_domain'], { [HELLO]: ['receiving_domain'] }]);
    });

    it('is told of the domains it is about, and of the connection whose mail cannot be read', async () => {
      const other = 'other.example.com';
      const { rows } = await h.ctx.db.execute<{ id: string }>(sql`select id from email_connections where email_database_id = ${emailId} and provider = 'test'`);
      await receivingDomain(h.ctx, emailId, rows[0]!.id, other);
      await ok(add(`hello@${other}`), 201);
      expect(await open()).toEqual([[], [], { [HELLO]: [], [`hello@${other}`]: [] }]);
      await incident('receiving', `${rows[0]!.id} reading`, 'mail_unreadable');
      expect(await open()).toEqual([['mail_unreadable'], [], { [HELLO]: [], [`hello@${other}`]: ['mail_unreadable'] }]);
      await incident('receiving_domain', `rcd_${DOMAIN} record`, 'mx_lost');
      expect(await open()).toEqual([['receiving_domain', 'mail_unreadable'], ['receiving_domain'], { [HELLO]: ['receiving_domain'], [`hello@${other}`]: ['mail_unreadable'] }]);
    });

    it('says that a domain is on the test connection, though replies leave through a provider', async () => {
      expect((await ok(byAdmin('GET', '/channel'))).linked.receivingDomain.testConnection).toBe(false);
      await h.ctx.db.execute(sql`update email_receiving_domains set connection_id = (select id from email_connections where email_database_id = ${emailId} and provider = 'test')`);
      const { linked: of } = await ok(byAdmin('GET', '/channel'));
      expect([of.testConnection, of.receivingDomain.testConnection, (await addresses())[0].receivingDomain.testConnection]).toEqual([false, true, true]);
      expect((await ok(mail('GET', '/receiving-domains'))).domains[0].testConnection).toBe(true);
    });
  });

  describe('linking (SU-050)', () => {
    it('names an email database, one of its senders and one of its receiving domains, and says how they are', async () => {
      expect(await ok(byAdmin('GET', '/channel'))).toEqual({ linked: null, repliesWaiting: 0 });
      const answer = await linked();
      expect(answer).toEqual({
        linked: {
          emailDatabaseId: emailId, name: 'Harbour letters', testConnection: false, problems: [],
          sender: { id: senderId, fromName: 'Harbour', fromAddress: 'hello@mail.example.com' },
          receivingDomain: { id: `rcd_${DOMAIN}`, name: DOMAIN, state: 'found', providerTakes: null, testConnection: false, problems: [], unknownMail: 0 },
        },
        repliesWaiting: 0,
      });
      expect(await ok(byKey('GET', '/channel'))).toEqual(answer);
      expect((await activity())[0]).toMatchObject({ kind: 'channel_linked', subjectId: emailId, summary: 'Email was linked, and replies may leave by it.' });
      // The same again is no change; another sender is one.
      await linked();
      const other = (await ok(mail('POST', '/senders', { label: 'Desk', fromName: 'Desk', fromAddress: 'desk@mail.example.com' }), 201)).id;
      expect((await ok(byAdmin('PUT', '/channel', { ...link, senderId: other }))).linked.sender.fromAddress).toBe('desk@mail.example.com');
      expect((await activity()).map(({ kind }) => kind)).toEqual(['channel_changed', 'channel_linked']);
    });

    it('cannot be made without a sender and a receiving domain of that database, nor with one of another project', async () => {
      for (const missing of ['senderId', 'receivingDomainId', 'emailDatabaseId']) await refused(byAdmin('PUT', '/channel', { ...link, [missing]: undefined }), 400, 'validation_failed');
      const second = await emailDatabase('Second');
      await refused(byAdmin('PUT', '/channel', { ...link, emailDatabaseId: second }), 404, 'not_found');
      const [own] = (await asAdmin(h, 'GET', `/v1/email-databases/${second}/senders`)).json().senders;
      await refused(byAdmin('PUT', '/channel', { ...link, senderId: own.id }), 404, 'not_found');
      await refused(byAdmin('PUT', '/channel', { emailDatabaseId: second, senderId: own.id, receivingDomainId: link.receivingDomainId }), 404, 'not_found');
      const elsewhere = await emailDatabase('Elsewhere', await createProject(h, 'Other'));
      await refused(byAdmin('PUT', '/channel', { ...link, emailDatabaseId: elsewhere }), 400, 'validation_failed');
      expect(await row()).toMatchObject({ emailDatabaseId: null, emailSenderId: null, receivingDomainId: null });
      // One at a time: its addresses would go with it.
      await linked();
      await refused(byAdmin('PUT', '/channel', { ...link, emailDatabaseId: second }), 400, 'validation_failed');
    });

    it('takes an Admin of both, and never a key', async () => {
      const [ana, ben] = [await addMember(h, s, 'ana', 'admin'), await addMember(h, s, 'ben', 'creator')];
      const secret = await refused(ana.call('PUT', '/channel', link), 404, 'email_database_not_found');
      expect(secret).not.toContain('Harbour');
      await joinsEmail(ana, 'creator');
      await refused(ana.call('PUT', '/channel', link), 403, 'forbidden');
      await joinsEmail(ben, 'admin');
      await refused(ben.call('PUT', '/channel', link), 403, 'forbidden');
      await refused(byKey('PUT', '/channel', link), 403, 'insufficient_scope');
      expect((await row()).emailDatabaseId).toBeNull();
      await h.ctx.db.execute(sql`update email_database_memberships set role = 'admin'`);
      await ok(ana.call('PUT', '/channel', link));

      const { id } = await ok(add(), 201);
      for (const [method, path, body] of [['DELETE', '/channel'], ['POST', '/addresses', { address: `b@${DOMAIN}`, name: 'B' }], ['PATCH', `/addresses/${id}`, { name: 'B' }], ['DELETE', `/addresses/${id}`]] as const) {
        await refused(byKey(method, path, body), 403, 'insufficient_scope');
        await refused(ben.call(method, path, body), 403, 'forbidden');
      }
      // To end it takes no right on the other side: whoever lost theirs could not close the door.
      await h.ctx.db.execute(sql`delete from email_database_memberships`);
      await ok(ana.call('DELETE', '/channel'));
    });

    it('tells a reader who cannot open the email database what people see of it, and no more', async () => {
      await linked();
      await ok(add(), 201);
      await h.ctx.db.execute(sql`update email_connections set state = 'failing', state_reasons = '[{"code": "refused", "message": "The key of account 4411 was withdrawn"}]'`);
      const vic = await addMember(h, s, 'vic', 'viewer');
      const seen = await ok(vic.call('GET', '/channel'));
      expect(seen.linked).toMatchObject({ emailDatabaseId: emailId, name: null, sender: { fromAddress: 'hello@mail.example.com' }, problems: [{ code: 'connection_not_ready' }] });
      const words = JSON.stringify([seen, await addresses(vic.call), await ok(vic.call('GET', '/activity'))]);
      for (const hidden of ['Harbour letters', 'Fake account', '4411', connectionId, (await row()).secret]) expect(words).not.toContain(hidden);
      await joinsEmail(vic, 'viewer');
      expect((await ok(vic.call('GET', '/channel'))).linked.name).toBe('Harbour letters');
      const nia = await addMember(h, s, 'nia', 'viewer', 'project');
      expect((await ok(nia.call('GET', '/channel'))).linked.name).toBe('Harbour letters');
    });
  });

  it('says what forbids sending, the test connection apart (SU-050)', async () => {
    const problem = async () => (await channelOf(h.ctx.db, await row()))?.problem?.code ?? null;
    expect(await channelOf(h.ctx.db, await row())).toBeNull();
    await linked();
    expect(await channelOf(h.ctx.db, await row())).toMatchObject({ emailDatabase: { id: emailId }, sender: { id: senderId }, connection: { id: connectionId }, domain: DOMAIN, problem: null });
    await h.ctx.db.execute(sql`update email_domains set state = 'pending'`);
    expect(await problem()).toBe('domain_not_verified');
    await h.ctx.db.execute(sql`update email_connections set state = 'failing' where id = ${connectionId}`);
    expect(await problem()).toBe('connection_not_ready');
    // One paused until a known time takes the message, which waits.
    await h.ctx.db.execute(sql`update email_domains set state = 'verified'`);
    await h.ctx.db.execute(sql`update email_connections set state = 'paused', paused_by = 'provider', paused_until = now() + interval '1 hour' where id = ${connectionId}`);
    expect(await problem()).toBeNull();
    await h.ctx.db.execute(sql`update email_connections set paused_by = 'person', paused_until = null where id = ${connectionId}`);
    expect(await problem()).toBe('connection_not_ready');
    await h.ctx.db.execute(sql`update email_domains set state = 'pending'`);
    await h.ctx.db.execute(sql`update email_stream_assignments set connection_id = (select id from email_connections where provider = 'test') where stream = 'transactional'`);
    expect(await problem()).toBeNull();
    expect((await ok(byAdmin('GET', '/channel'))).linked.testConnection).toBe(true);
  });

  describe('the support addresses (SU-052)', () => {
    beforeEach(linked);

    it('are at most ten, on a receiving domain of the linked database, each of one support database', async () => {
      const made = await ok(add('Hello@IN.example.com', { name: ' Hello\nthere ' }), 201);
      expect(made).toEqual({
        id: expect.stringMatching(/^sad_/), address: HELLO, name: 'Hello there', tagIds: [], receivingDomain: { id: `rcd_${DOMAIN}`, name: DOMAIN, state: 'found', providerTakes: null, testConnection: false, problems: [] },
        automaticMailUntil: expect.any(String), lastMailAt: null, lastTestBackAt: null, test: null, createdAt: expect.any(String),
      });
      expect(await refused(add(), 409, 'support_address_taken')).toMatch(/already/);
      await refused(add('hello@elsewhere.example.com'), 400, 'validation_failed');
      await refused(add('hello'), 400, 'invalid_email_address');
      // One of this form would take what is for a conversation.
      await refused(add(replyAddress(await row(), 'prt_x', DOMAIN)), 400, 'validation_failed');

      const second = await anotherSupport();
      await refused(asAdmin(h, 'POST', `${second}/addresses`, { address: `second@${DOMAIN}`, name: 'x' }), 400, 'validation_failed');
      await ok(asAdmin(h, 'PUT', `${second}/channel`, link));
      const taken = await refused(asAdmin(h, 'POST', `${second}/addresses`, { address: HELLO, name: 'x' }), 409, 'support_address_taken');
      expect(taken).not.toContain('"Support"');

      const nine = await Promise.all(Array.from({ length: 12 }, (_, i) => add(`a${i}@${DOMAIN}`)));
      expect(nine.map(({ statusCode }) => statusCode).toSorted()).toEqual([...Array(9).fill(201), ...Array(3).fill(409)]);
      expect(await refused(add(`more@${DOMAIN}`), 409, 'support_limit_reached')).toContain('10');
      expect(await addresses()).toHaveLength(10);
      expect(await addresses(byKey)).toHaveLength(10);
    });

    it('have a name and tags, which change, and take automatic mail for 24 hours after their page is opened (SU-062)', async () => {
      const tag = (await ok(byAdmin('POST', '/tags', { name: 'billing' }), 201)).id;
      const { id } = await ok(add(HELLO, { tagIds: [tag, tag] }), 201);
      await refused(byAdmin('PATCH', `/addresses/${id}`, { tagIds: ['tag_none'] }), 400, 'validation_failed');
      expect(await ok(byAdmin('PATCH', `/addresses/${id}`, { name: 'Sales' }))).toMatchObject({ name: 'Sales', tagIds: [tag] });
      // A tag that is deleted is passed over.
      await ok(byAdmin('DELETE', `/tags/${tag}`));
      expect((await addresses())[0]).toMatchObject({ name: 'Sales', tagIds: [] });

      await h.ctx.db.execute(sql`update support_addresses set forwarding_opened_at = now() - interval '3 days'`);
      expect(Date.parse((await addresses())[0].automaticMailUntil)).toBeLessThan(Date.now());
      await ok(byAdmin('PATCH', `/addresses/${id}`, { name: 'Hello' }));
      expect(Date.parse((await addresses())[0].automaticMailUntil)).toBeLessThan(Date.now());
      const { automaticMailUntil } = await ok(byAdmin('PATCH', `/addresses/${id}`, { forwarding: true }));
      expect(Math.abs(Date.parse(automaticMailUntil) - Date.now() - 86_400_000)).toBeLessThan(5_000);
      await refused(byAdmin('PATCH', `/addresses/${id}`, {}), 400, 'validation_failed');

      await refused(byAdmin('DELETE', '/addresses/sad_none'), 404, 'not_found');
      const second = await anotherSupport();
      await refused(asAdmin(h, 'DELETE', `${second}/addresses/${id}`), 404, 'not_found');
      expect((await byAdmin('DELETE', `/addresses/${id}`)).statusCode).toBe(204);
      expect(await addresses()).toEqual([]);
      expect((await activity()).filter(({ kind }) => kind.startsWith('address_')).map(({ summary }) => summary)).toEqual([
        `The support address ${HELLO} was deleted.`, `The support address ${HELLO} was changed.`, `The support address ${HELLO} was changed.`, `The support address ${HELLO} was added.`,
      ]);
    });
  });

  describe('what the link holds in the email database', () => {
    beforeEach(linked);

    it('keeps its sender from being deleted, and names its database to who may open it (EM-245)', async () => {
      const other = (await ok(mail('POST', '/senders', { label: 'Desk', fromName: 'Desk', fromAddress: 'desk@mail.example.com' }), 201)).id;
      await ok(byAdmin('PUT', '/channel', { ...link, senderId: other }));
      expect(await refused(mail('DELETE', `/senders/${other}`), 409, 'sending_state_conflict')).toContain('The support database Support');
      const eve = await addMember(h, s, 'eve', 'viewer');
      await joinsEmail(eve, 'admin');
      await h.ctx.db.execute(sql`delete from support_database_memberships where user_id = ${eve.id}`);
      const [session] = [await h.app.inject({ method: 'POST', url: '/v1/auth/sign-in', payload: { email: 'eve@inlet.test', password: 'a-long-enough-password' } })];
      const cookie = String(session.headers['set-cookie']).split(';')[0]!;
      const told = await refused(h.app.inject({ method: 'DELETE', url: `/v1/email-databases/${emailId}/senders/${other}`, headers: { cookie } }), 409, 'sending_state_conflict');
      expect(told).toContain('A support database that you cannot open');
      expect(told).not.toContain('database Support');
      await ok(byAdmin('PUT', '/channel', link));
      expect((await mail('DELETE', `/senders/${other}`)).statusCode).toBeLessThan(300);
    });

    it('keeps the transactional stream from a connection where the sender’s domain is not verified (EM-201)', async () => {
      await h.ctx.db.execute(sql`insert into email_connections (id, email_database_id, name, provider, state) values ('ecn_other', ${emailId}, 'Other', 'fake', 'ready')`);
      await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values ('edm_other', ${emailId}, 'ecn_other', 'news.example.com', 'verified')`);
      const news = (await ok(mail('POST', '/senders', { label: 'News', fromName: 'News', fromAddress: 'a@news.example.com' }), 201)).id;
      const move = () => mail('PUT', '/streams/transactional', { connectionId: 'ecn_other', defaultSenderId: news });
      expect(await refused(move(), 409, 'domain_not_verified')).toMatch(/mail\.example\.com of the support database Support/);
      // Nor does its address move to a domain that is not verified there.
      await h.ctx.db.execute(sql`update email_stream_assignments set default_sender_id = (select id from email_senders where sample) where stream <> 'transactional'`);
      const desk = (await ok(mail('POST', '/senders', { label: 'Desk', fromName: 'Desk', fromAddress: 'desk@mail.example.com' }), 201)).id;
      await ok(byAdmin('PUT', '/channel', { ...link, senderId: desk }));
      await refused(mail('PATCH', `/senders/${desk}`, { fromAddress: 'desk@news.example.com' }), 409, 'domain_not_verified');
      await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values ('edm_mail', ${emailId}, 'ecn_other', 'mail.example.com', 'verified')`);
      await ok(move());
    });

    it('keeps the sending domain that its replies leave from, on the connection they leave through', async () => {
      await h.ctx.db.execute(sql`insert into email_connections (id, email_database_id, name, provider, state) values ('ecn_other', ${emailId}, 'Other', 'fake', 'ready')`);
      for (const [id, connection, name] of [['edm_here', connectionId, 'news.example.com'], ['edm_other', 'ecn_other', 'news.example.com']]) await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values (${id}, ${emailId}, ${connection}, ${name}, 'verified')`);
      const news = (await ok(mail('POST', '/senders', { label: 'News', fromName: 'News', fromAddress: 'a@news.example.com' }), 201)).id;
      await ok(byAdmin('PUT', '/channel', { ...link, senderId: news }));
      expect(await refused(mail('DELETE', '/domains/edm_here'), 409, 'sending_state_conflict')).toBe('The support database Support replies from news.example.com. Choose another sender there, or give the transactional stream another connection, first.');
      await ok(mail('DELETE', '/domains/edm_other'));
      await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values ('edm_other', ${emailId}, 'ecn_other', 'news.example.com', 'verified')`);
      await ok(byAdmin('PUT', '/channel', link));
      await ok(mail('DELETE', '/domains/edm_here'));
    });

    it('names, of those that use a receiving domain, only what the reader may open, and counts the others', async () => {
      await ok(add(), 201);
      const second = await anotherSupport();
      await ok(asAdmin(h, 'PUT', `${second}/channel`, link));
      await ok(asAdmin(h, 'POST', `${second}/addresses`, { address: `second@${DOMAIN}`, name: 'x' }), 201);
      const remove = () => mail('DELETE', `/receiving-domains/${link.receivingDomainId}`);
      expect(await refused(remove(), 409, 'sending_state_conflict')).toBe(`${DOMAIN} is used by the support addresses ${HELLO}, second@${DOMAIN} and by the support databases Second desk, Support, whose reply addresses are on it. Have them use another domain, or unlink them, first.`);
      const eve = await addMember(h, s, 'eve', 'viewer');
      await joinsEmail(eve, 'admin');
      const cookie = String((await h.app.inject({ method: 'POST', url: '/v1/auth/sign-in', payload: { email: 'eve@inlet.test', password: 'a-long-enough-password' } })).headers['set-cookie']).split(';')[0]!;
      const byEve = () => refused(h.app.inject({ method: 'DELETE', url: `/v1/email-databases/${emailId}/receiving-domains/${link.receivingDomainId}`, headers: { cookie } }), 409, 'sending_state_conflict');
      expect(await byEve()).toBe(`${DOMAIN} is used by the support address ${HELLO} and by the support database Support, whose reply addresses are on it and by 1 support database that you cannot open. Have them use another domain, or unlink them, first.`);
      await h.ctx.db.execute(sql`delete from support_database_memberships where user_id = ${eve.id}`);
      expect(await byEve()).toBe(`${DOMAIN} is used by 2 support databases that you cannot open. Have them use another domain, or unlink them, first.`);
    });

    it('keeps its receiving domain (EM-247), and is counted when the email database is to be deleted (EM-004)', async () => {
      await ok(add(), 201);
      await refused(mail('DELETE', `/receiving-domains/${link.receivingDomainId}`), 409, 'sending_state_conflict');
      await reply(null);
      expect(await ok(mail('GET', '/deletion-impact'))).toMatchObject({ supportDatabases: 1, supportRepliesWaiting: 1 });
      expect(await ok(byAdmin('GET', '/deletion-impact'))).toMatchObject({ addresses: [HELLO], notice: expect.stringContaining('forward') });
    });
  });

  describe('unlinking (SU-050)', () => {
    beforeEach(async () => {
      await linked();
      await ok(add(), 201);
    });

    it('is refused while replies wait to leave, until their loss is accepted, and leaves the conversations', async () => {
      await reply('queued', 1);
      await reply('sending', 2);
      await reply('delivered', 3);
      const { conversationId } = await reply(null, 4);
      expect((await ok(byAdmin('GET', '/channel'))).repliesWaiting).toBe(2);
      expect(await refused(byAdmin('DELETE', '/channel'), 409, 'support_replies_pending')).toMatch(/^2 replies .*acceptLosingReplies=true/);
      expect([await addresses(), (await row()).emailDatabaseId]).toEqual([[expect.anything()], emailId]);

      expect(await ok(byAdmin('DELETE', '/channel?acceptLosingReplies=true'))).toEqual({ linked: null, repliesWaiting: 0 });
      expect(await row()).toMatchObject({ emailDatabaseId: null, emailSenderId: null, receivingDomainId: null, channelProblem: null });
      expect(await addresses()).toEqual([]);
      expect(await messages()).toEqual([['msg_reply_1', 'canceled', 'support_unlinked'], ['msg_reply_2', 'sending', null], ['msg_reply_3', 'delivered', null]]);
      // One that is with the provider already is told of by the pass, as any other.
      expect(await deliveries()).toEqual([['msg_reply_1', 'failed', 'channel_closed'], ['msg_reply_2', 'waiting', null], ['msg_reply_3', 'waiting', null], [null, 'failed', 'channel_closed']]);
      expect((await byAdmin('GET', `/conversations/${conversationId}`)).statusCode).toBe(200);
      expect((await activity())[0]).toMatchObject({ kind: 'channel_unlinked', details: { addresses: 1, repliesLost: 2 } });
      // Nothing to end twice.
      await ok(byAdmin('DELETE', '/channel'));
      expect((await activity()).filter(({ kind }) => kind === 'channel_unlinked')).toHaveLength(1);
    });

    it('waits for no reply that has left, or was read in the application', async () => {
      await reply('delivered');
      await h.ctx.db.update(supportDeliveries).set({ state: 'sent' });
      await reply(null, 2);
      expect(await refused(byAdmin('DELETE', '/channel'), 409, 'support_replies_pending')).toMatch(/^1 reply waits/);
      await h.ctx.db.update(supportDeliveries).set({ state: 'canceled' }).where(sql`message_id is null`);
      await ok(byAdmin('DELETE', '/channel'));
      expect((await deliveries()).map(([, state]) => state)).toEqual(['sent', 'canceled']);
    });

    it('lets the answers to earlier replies arrive, and says that the channel is closed', async () => {
      const { participantId, conversationId } = await reply('delivered');
      const [local] = replyAddress(await row(), participantId, DOMAIN).split('@') as [string];
      await h.ctx.db.update(supportParticipants).set({ replyHash: replyHash(local) }).where(eq(supportParticipants.id, participantId));
      const at = (recipient: string) => replyAddressee(h.ctx.db, recipient);
      const found = { participantId, conversationId, supportDatabaseId: s.databaseId };
      expect(await at(`${local}@${DOMAIN}`)).toEqual({ ...found, closed: false });
      await ok(byAdmin('DELETE', '/channel'));
      expect(await at(`${local}@${DOMAIN}`)).toEqual({ ...found, closed: true });
      // On any receiving domain of the project, and on none of another's.
      const other = await emailDatabase('Elsewhere', await createProject(h, 'Other'));
      const [test] = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_connections where email_database_id = ${other}`)).rows;
      await receivingDomain(h.ctx, other, test!.id, 'other.example.com');
      await receivingDomain(h.ctx, emailId, connectionId, 'new.example.com');
      expect(await at(`${local}@new.example.com`)).toEqual({ ...found, closed: true });
      for (const nobody of [`${local}@other.example.com`, `${local}@example.com`, HELLO, `r${'a'.repeat(26)}@${DOMAIN}`]) expect(await at(nobody)).toBeNull();
    });

    it.each(['email database', 'project'] as const)('deleting the %s is refused in the same way (EM-005)', async (what) => {
      await reply('queued', 1);
      await reply('sending', 2);
      const url = what === 'project' ? `/v1/projects/${s.projectId}` : `/v1/email-databases/${emailId}`;
      expect(await refused(asAdmin(h, 'DELETE', url), 409, 'support_replies_pending')).toContain('acceptLosingReplies=true');
      expect([(await row()).emailDatabaseId, (await messages())[0]![1]]).toEqual([emailId, 'queued']);
      await ok(asAdmin(h, 'DELETE', `${url}?acceptLosingReplies=true`));
      if (what === 'project') return expect(await h.ctx.db.$count(supportDatabases)).toBe(0);
      expect(await row()).toMatchObject({ emailDatabaseId: null, emailSenderId: null, receivingDomainId: null });
      expect(await h.ctx.db.$count(supportAddresses)).toBe(0);
      expect(await h.ctx.db.$count(supportConversations)).toBe(2);
      // Of the one that was leaving nobody will tell any more.
      expect(await deliveries()).toEqual([['msg_reply_1', 'failed', 'channel_closed'], ['msg_reply_2', 'unknown', 'channel_closed']]);
    });

    it('takes what is known of each reply when the email database goes, before anybody has carried it over', async () => {
      const states = ['accepted', 'bounced', 'canceled', 'delivered', 'failed', 'skipped', 'unknown'];
      for (const state of states) await reply(state, states.indexOf(state) + 1);
      await h.ctx.db.execute(sql`update email_messages set state_reason = 'mailbox_full', state_at = '2026-01-02T03:04:05Z' where state = 'bounced'`);
      // Nothing waits: no loss has to be accepted.
      await ok(mail('DELETE', ''));
      expect((await deliveries()).map(([, state, reason]) => [state, reason])).toEqual([
        ['sent', null], ['bounced', 'mailbox_full'], ['failed', 'channel_closed'], ['delivered', null], ['failed', null], ['failed', null], ['unknown', 'channel_closed'],
      ]);
      const [bounced] = await h.ctx.db.select().from(supportDeliveries).where(eq(supportDeliveries.state, 'bounced'));
      expect(bounced!.stateAt.toISOString()).toBe('2026-01-02T03:04:05.000Z');
    });

    it.each(['channel', 'email database', 'project'] as const)('counts, for the %s, what it finds once the queue has let go of a message', async (what) => {
      await reply('queued', 1);
      const url = { channel: `${s.base}/channel`, 'email database': `/v1/email-databases/${emailId}`, project: `/v1/projects/${s.projectId}` }[what];
      let answer: PromiseLike<Answer> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        // As the queue does: the email database, then the message, which it hands to the provider.
        await tx.execute(sql`select id from email_databases where id = ${emailId} for key share`);
        await tx.execute(sql`update email_messages set state = 'sending', batch_id = 'ebt_1' where id = 'msg_reply_1'`);
        answer = Promise.resolve(asAdmin(h, 'DELETE', url));
        await new Promise((resolve) => setTimeout(resolve, 300));
        await tx.execute(sql`select id from email_databases where id = ${emailId} for key share`);
      });
      await ok(answer!);
    });

    it('is not done by a deletion that is refused for a sending', async () => {
      await h.ctx.db.execute(sql`insert into email_sendings (id, email_database_id, kind, name, state, draft) values ('cmp_1', ${emailId}, 'campaign', 'Spring', 'sending', '{}')`);
      await refused(mail('DELETE', '?acceptLosingReplies=true'), 409, 'email_sending_in_progress');
      expect((await row()).emailDatabaseId).toBe(emailId);
    });

    it('meets a conversation being opened and one being linked, in no circle', async () => {
      const second = await anotherSupport();
      const answers = await Promise.all([
        ...Array.from({ length: 5 }, () => s.client('POST', '/conversations', { messageId: crypto.randomUUID(), text: 'Hello' })),
        asAdmin(h, 'PUT', `${second}/channel`, link), mail('DELETE', ''), byAdmin('PUT', '/channel', link), add(`b@${DOMAIN}`),
      ]);
      expect(answers.slice(0, 5).map(({ statusCode }) => statusCode)).toEqual(Array(5).fill(201));
      expect(answers[6]!.statusCode, answers[6]!.body).toBe(200);
      for (const { statusCode } of answers) expect(statusCode).toBeLessThan(500);
      expect(await h.ctx.db.$count(supportDatabases, sql`email_database_id is not null or email_sender_id is not null or receiving_domain_id is not null`)).toBe(0);
    });

    it('a support database that is deleted takes its queued replies out of the queue (SU-004)', async () => {
      await reply('queued', 1);
      await reply('sending', 2);
      await ok(byAdmin('DELETE', '', { confirm: 'Support' }));
      expect(await messages()).toEqual([['msg_reply_1', 'canceled', 'support_database_deleted'], ['msg_reply_2', 'sending', null]]);
    });
  });

  describe('the test of an address (SU-053)', () => {
    let id: string;
    beforeEach(async () => {
      await linked();
      ({ id } = await ok(add(), 201));
      took = [];
      // In the place of support's own consumer (Task 8).
      registerConsumer({
        name: 'test',
        claims: async (tx, recipient) => (await tx.$count(supportAddresses, eq(supportAddresses.address, recipient))) > 0,
        take: async (ctx, one) => {
          const arrived = await ctx.db.transaction((tx) => arrivedAt(tx, one.recipient, { subject: one.read?.subject ?? null, receivedAt: one.receivedAt }));
          took.push(arrived!.test ? 'test' : 'mail');
          return { outcome: 'entry' };
        },
        lost: async () => undefined,
      });
    });
    let took: string[];
    const test = (call: Call = byAdmin) => call('POST', `/addresses/${id}/test`);
    /** What left comes to the receiving domain, and is dealt with. */
    const comesBack = async (messageId: string, subject: string) => {
      room.arrives(messageId, [HELLO], mailFrom('Harbour <hello@mail.example.com>', subject));
      const pulls = new MailPulls(h.ctx);
      await h.ctx.db.execute(sql`update email_connections set mail_read_at = null`);
      await pulls.drain();
      await pulls.stop();
      await takeMail(h.ctx);
    };

    it('leaves through the channel, is known when it comes back, and is no conversation', async () => {
      const sent = await ok(test());
      expect(sent.test).toEqual({ sentAt: expect.any(String), receivedAt: null, bouncedAt: null, reason: null });
      await new Delivery(h.ctx).drain();
      expect(fake.accepted).toMatchObject([{ to: { address: HELLO }, from: { address: 'hello@mail.example.com' } }]);
      const { subject } = fake.accepted[0]!;
      await comesBack('m1', 'Another thing');
      expect((await addresses())[0]).toMatchObject({ lastMailAt: expect.any(String), test: { receivedAt: null } });
      const written = (await addresses())[0].lastMailAt;
      await comesBack('m2', subject);
      expect(took).toEqual(['mail', 'test']);
      const [back] = await addresses();
      expect(back.lastTestBackAt).toBe(back.test.receivedAt);
      expect(Date.parse(back.test.receivedAt)).toBeGreaterThanOrEqual(Date.parse(back.test.sentAt));

      // Asked again meanwhile: the first is a test all the same, and says nothing of the second.
      await ok(test());
      await comesBack('m3', subject);
      expect(took.at(-1)).toBe('test');
      const [again] = await addresses();
      expect(again.test.receivedAt).toBeNull();
      expect(Date.parse(again.lastTestBackAt)).toBeGreaterThanOrEqual(Date.parse(back.lastTestBackAt));
      // SU-053: a test is not a message that somebody sent, whichever came last.
      expect(again.lastMailAt).toBe(written);
      await new Delivery(h.ctx).drain();
      await comesBack('m4', `Fwd: ${fake.accepted[1]!.subject.toUpperCase()}`);
      expect((await addresses())[0].test.receivedAt).not.toBeNull();
      expect(await h.ctx.db.$count(supportConversations)).toBe(0);
      expect(JSON.stringify(await addresses())).not.toContain('inlet-test');
    });

    it('moves nothing but its own times at an address that nobody has written to', async () => {
      await ok(test());
      await new Delivery(h.ctx).drain();
      await comesBack('m1', fake.accepted[0]!.subject);
      expect((await addresses())[0]).toMatchObject({ lastMailAt: null, lastTestBackAt: expect.any(String), test: { receivedAt: expect.any(String) } });
    });

    it('is not taken for that of another address, nor made up', async () => {
      await ok(test());
      await new Delivery(h.ctx).drain();
      const { subject } = fake.accepted[0]!;
      await ok(add(`sales@${DOMAIN}`), 201);
      const arrives = (recipient: string, text: string | null) => h.ctx.db.transaction((tx) => arrivedAt(tx, recipient, { subject: text, receivedAt: new Date() }));
      expect(await arrives(`sales@${DOMAIN}`, subject)).toMatchObject({ test: false });
      expect(await arrives(HELLO, subject.replace(/[a-z2-7]{5}\)$/, 'aaaaa)'))).toMatchObject({ test: false });
      expect(await arrives(HELLO, null)).toMatchObject({ address: { id }, test: false });
      expect(await arrives(`nobody@${DOMAIN}`, subject)).toBeNull();
      // What a mail server is slow to bring does not move the time back.
      const { lastMailAt } = (await addresses())[0];
      await h.ctx.db.transaction((tx) => arrivedAt(tx, HELLO, { subject: null, receivedAt: new Date(Date.now() - 3_600_000) }));
      expect((await addresses())[0].lastMailAt).toBe(lastMailAt);
    });

    it.each([
      ['test_connection', sql`update email_connections set provider = 'test' where id = (select connection_id from email_receiving_domains limit 1)`],
      ['record_not_found', sql`update email_receiving_domains set state = 'pending'`],
      ['record_not_found', sql`update email_receiving_domains set state = 'lost'`],
      ['provider_refuses_mail', sql`update email_receiving_domains set problems = '[{"code": "rule_missing", "message": "Rule 4411 is not there"}]', problems_read_at = now() + interval '1 minute'`],
    ])('is refused where it is known that it cannot arrive: %s', async (code, change) => {
      await h.ctx.db.execute(change);
      const answer = await test();
      expect(answer.statusCode).toBe(409);
      const { error } = answer.json();
      expect([error.code, error.details[0].code]).toEqual(['connection_not_ready', code]);
      // What to do, and nothing that the provider said, which is for who may open the email database.
      expect(error.message).toMatch(/Link|Create|change|Choose/);
      expect(answer.body).not.toContain('4411');
      expect(await messages()).toEqual([]);
      expect((await addresses())[0].test).toBeNull();
    });

    it('leaves where nobody knows whether the provider takes the mail: only a test tells', async () => {
      await h.ctx.db.execute(sql`update email_receiving_domains set problems_read_at = null, problems = '[]'`);
      expect((await addresses())[0].receivingDomain.providerTakes).toBeNull();
      await ok(test());
    });

    it('that comes back undelivered says when and why, and suppresses nothing: the next one leaves', async () => {
      const { event, happens } = fakeEvents(() => h, () => connectionId);
      await ok(test());
      await new Delivery(h.ctx).drain();
      const [{ id: messageId }] = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_messages`)).rows as [{ id: string }];
      await happens(event('bounced', messageId, { bounceClass: 'hard', diagnostic: '550 5.1.1 No such user here', recipient: HELLO }));
      expect((await addresses())[0].test).toEqual({ sentAt: expect.any(String), receivedAt: null, bouncedAt: expect.any(String), reason: '550 5.1.1 No such user here' });
      expect((await h.ctx.db.execute(sql`select 1 from email_suppressions union all select 1 from email_opt_outs`)).rows).toEqual([]);
      const again = await ok(test());
      expect(again.test).toEqual({ sentAt: expect.any(String), receivedAt: null, bouncedAt: null, reason: null });
      await new Delivery(h.ctx).drain();
      expect(fake.accepted).toHaveLength(2);
    });

    it('a diagnostic message to anybody else suppresses as before', async () => {
      const { event, happens } = fakeEvents(() => h, () => connectionId);
      await ok(test());
      await new Delivery(h.ctx).drain();
      await h.ctx.db.execute(sql`delete from support_addresses`);
      const [{ id: messageId }] = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_messages`)).rows as [{ id: string }];
      await happens(event('bounced', messageId, { bounceClass: 'hard', recipient: HELLO }));
      expect((await h.ctx.db.execute(sql`select 1 from email_suppressions`)).rows).toHaveLength(1);
    });

    it('may be asked for by a key and by a Creator, and says why it cannot leave', async () => {
      const [ben, vic] = [await addMember(h, s, 'ben', 'creator'), await addMember(h, s, 'vic', 'viewer')];
      await ok(test(byKey));
      await ok(test(ben.call));
      await refused(test(vic.call), 403, 'forbidden');
      await refused(byAdmin('POST', '/addresses/sad_none/test'), 404, 'not_found');
      await h.ctx.db.execute(sql`update email_domains set state = 'pending'`);
      await refused(test(), 409, 'domain_not_verified');
      await h.ctx.db.execute(sql`update email_connections set state = 'failing', state_reasons = '[{"code": "refused", "message": "Account 4411"}]' where id = ${connectionId}`);
      expect(await refused(test(ben.call), 409, 'connection_not_ready')).not.toMatch(/4411|Fake account/);
      await h.ctx.db.execute(sql`update email_connections set state = 'ready' where id = ${connectionId}`);
      await h.ctx.db.execute(sql`update email_domains set state = 'verified'`);
      await ok(mail('POST', '/suppressions', { address: HELLO }));
      const { test: before } = (await addresses())[0];
      await refused(test(), 409, 'recipient_suppressed');
      expect((await addresses())[0].test).toEqual(before);
    });
  });

  describe('a fault of the channel (SU-130)', () => {
    const queued = async () => (await h.ctx.db.select({ kind: notificationDeliveries.kind }).from(notificationDeliveries)).map(({ kind }) => kind);
    const recorded = async () => (await h.ctx.db.select().from(supportActivity).orderBy(supportActivity.id)).filter(({ kind }) => /problem|recovered/.test(kind)).map(({ kind, details }) => [kind, details.code]);
    const domain = { id: `rcd_${DOMAIN}`, emailDatabaseId: '', name: DOMAIN };
    beforeEach(async () => {
      domain.emailDatabaseId = emailId;
      await h.ctx.db.execute(sql`insert into slack_notifications (feedback_database_id, enabled, webhook_url) values (${s.databaseId}, true, 'https://hooks.slack.com/services/T0/B0/x')`);
    });
    const lost = () => h.ctx.db.transaction((tx) => receivingDomainProblem(tx, domain, 'record', { code: 'mx_lost', message: 'It is gone.' }));
    const found = () => h.ctx.db.transaction((tx) => receivingDomainRecovered(tx, domain, 'record'));
    const fails = (state: string) => h.ctx.db.execute(sql`update email_connections set state = ${state}::inlet_email_connection_state where id = ${connectionId}`);

    it('is announced once when it opens and once when it ends, whatever else fails meanwhile', async () => {
      await linked();
      await watchChannels(h.ctx);
      expect(await queued()).toEqual([]);
      await lost();
      expect((await ok(byAdmin('GET', '/channel'))).linked.problems).toMatchObject([{ code: 'receiving_domain' }]);
      await Promise.all([watchChannels(h.ctx), watchChannels(h.ctx)]);
      await fails('failing');
      await watchChannels(h.ctx);
      await found();
      await watchChannels(h.ctx);
      expect(await recorded()).toEqual([['channel_problem', 'receiving_domain']]);
      expect(await row()).toMatchObject({ channelProblem: 'receiving_domain', channelProblemSince: expect.any(Date) });
      await fails('ready');
      await Promise.all([watchChannels(h.ctx), watchChannels(h.ctx)]);
      expect(await recorded()).toEqual([['channel_problem', 'receiving_domain'], ['channel_recovered', undefined]]);
      expect(await queued()).toEqual(['support_channel_problem', 'support_channel_problem']);
      expect(await row()).toMatchObject({ channelProblem: null, channelProblemSince: null });
    });

    it('is of what this support database uses: another domain or connection is not its own', async () => {
      await linked();
      await receivingDomain(h.ctx, emailId, connectionId, 'other.example.com');
      await h.ctx.db.transaction((tx) => receivingDomainProblem(tx, { ...domain, id: 'rcd_other.example.com', name: 'other.example.com' }, 'record', { code: 'mx_lost', message: 'x' }));
      const ofConnection = (id: string, about: string, code: string) => h.ctx.db.execute(sql`insert into email_incidents (id, email_database_id, kind, subject, figures) values (${`inc_${id}_${about}`}, ${emailId}, 'receiving', ${`${id} ${about}`}, ${JSON.stringify({ code })}::jsonb)`);
      await ofConnection('ecn_other', 'reading', 'mail_unreadable');
      // A message that was given up is told where it should have been.
      await ofConnection(connectionId, 'lost', 'mail_lost');
      await watchChannels(h.ctx);
      expect(await recorded()).toEqual([]);
      // An address there makes it one.
      await ok(add('hello@other.example.com'), 201);
      await ofConnection(connectionId, 'reading', 'mail_unreadable');
      expect((await ok(byAdmin('GET', '/channel'))).linked.problems.map(({ code }: { code: string }) => code)).toEqual(['receiving_domain', 'mail_unreadable']);
      await watchChannels(h.ctx);
      expect(await recorded()).toEqual([['channel_problem', 'receiving_domain']]);
    });

    it('is no news to who has just linked it, nor when it is unlinked', async () => {
      await fails('failing');
      await linked();
      await watchChannels(h.ctx);
      await fails('ready');
      await watchChannels(h.ctx);
      expect(await recorded()).toEqual([]);
      await fails('failing');
      await watchChannels(h.ctx);
      expect(await recorded()).toHaveLength(1);
      await ok(byAdmin('DELETE', '/channel'));
      await watchChannels(h.ctx);
      expect(await recorded()).toHaveLength(1);
    });

    it('says in Slack what no longer works, without a name of the email database', async () => {
      const sent: string[] = [];
      const real = globalThis.fetch;
      globalThis.fetch = (async (_: unknown, init: RequestInit) => (sent.push(String(init.body)), new Response('ok'))) as typeof fetch;
      try {
        await linked();
        await lost();
        await watchChannels(h.ctx);
        await found();
        await watchChannels(h.ctx);
        await runNotificationBatch(h.ctx, { paceMs: 0 });
      } finally {
        globalThis.fetch = real;
      }
      expect(sent).toHaveLength(2);
      expect(sent[0]).toMatch(/Email channel.*Support: .*does not arrive.*tab=channels(?:&|&amp;|\\u0026)panel=email/s);
      expect(sent[1]).toMatch(/Email channel.*Support: .*works again/s);
      for (const one of sent) expect(one).not.toMatch(/Harbour|Fake account/);
    });
  });
});
