import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { supportActivity, supportConversations, supportDatabases, supportEmails, supportEntries } from '../../src/db/schema.js';
import { takeMail } from '../../src/services/email/inbound/mail.js';
import { registerContentSource } from '../../src/services/email/outgoing.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { supportSource } from '../../src/services/support/support-mail.js';
import { asAdmin, errorCode, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { deliver, messagesOf } from '../setup/mail.js';
import { addMember, everyClientAnswer, message, setupSupport, type Member, type SupportSetup } from '../setup/support.js';
import { HELLO, IN, setupMail, type Letter, type MailSetup } from '../setup/support-mail.js';

/** What Inlet writes under a reply, and what it answers by itself (SU-061, SU-083, SU-151). */

const TEXTS = { en: 'We have your message. **Thank you.**', fr: 'Nous avons bien reçu votre message.', 'pt-BR': 'Recebemos a sua mensagem.' };

describe('signatures and the acknowledgement', () => {
  let h: Harness;
  let s: SupportSetup;
  let m: MailSetup;
  let ana: Member;
  let ben: Member;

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
    ben = await addMember(h, s, 'ben');
  });

  const settings = (body: object) => asAdmin(h, 'PATCH', s.base, body);
  const byKey = (body: object) => withKey(h.app, s.secretKey, 'PATCH', s.base, body);
  const lastSeen = async (id: string) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, id)))[0]!.lastPosition;
  const reply = async (id: string, markdown: string, by: Member) => {
    const answer = await by.call('POST', `/conversations/${id}/replies`, { markdown, lastSeen: await lastSeen(id) });
    if (answer.statusCode !== 201) throw new Error(answer.body);
  };
  const release = () => releaseDueReplies(h.ctx, Date.now() + 11_000);
  const left = async () => {
    await deliver(h.ctx);
    return m.fake.accepted;
  };
  const acknowledged = async () => (await h.ctx.db.select().from(supportEmails).where(eq(supportEmails.kind, 'acknowledgement'))).length;

  describe('signatures (SU-066, SU-083)', () => {
    const signs = async (by: Member, signature: string | null) => expect((await by.call('PATCH', '/members/me', { signature })).statusCode).toBe(200);

    it('puts the one of its author under a reply, as it was when it was sent', async () => {
      await signs(ana, 'Ana\n[Harbour](https://harbour.example)');
      expect((await ana.call('GET', '/members/me')).json()).toEqual({ shownName: 'Support', chosen: false, signature: 'Ana\n[Harbour](https://harbour.example)' });
      // One is changed without the other.
      await ana.call('PATCH', '/members/me', { shownName: 'Annie' });
      expect((await ana.call('GET', '/members/me')).json()).toMatchObject({ shownName: 'Annie', signature: expect.stringContaining('Ana') });
      const { id } = await m.begun();
      await reply(id, 'It is fixed', ana);
      await signs(ana, 'Changed since');
      await release();
      const [email] = await left();
      expect(email!.text).toBe('It is fixed\n\nAna\nHarbour (https://harbour.example)');
      expect(email!.html).toMatch(/It is fixed.*Ana<br><a href="https:\/\/harbour\.example">Harbour<\/a>/);
    });

    it('puts the common one in its place, under what a key sends too', async () => {
      await signs(ana, 'Ana');
      expect((await settings({ commonSignature: 'The Harbour team', keyReplies: true })).json()).toMatchObject({ commonSignature: 'The Harbour team' });
      const { id } = await m.begun();
      await reply(id, 'By Ana', ana);
      await release();
      const { id: other } = await m.begun({ from: 'Léa <lea@example.net>' });
      expect((await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations/${other}/replies`, { markdown: 'By a key', lastSeen: await lastSeen(other) })).statusCode).toBe(201);
      await release();
      expect((await left()).map(({ text }) => text).toSorted()).toEqual(['By Ana\n\nThe Harbour team', 'By a key\n\nThe Harbour team']);
    });

    it('signs each reply of an email that joins several by its own author, and one author once', async () => {
      await signs(ana, 'Ana');
      await signs(ben, 'Ben');
      const { id } = await m.begun();
      await reply(id, 'one', ana);
      await reply(id, 'two', ana);
      await reply(id, 'three', ben);
      await release();
      expect((await left()).map(({ text }) => text)).toEqual(['one\n\ntwo\n\nAna\n\nthree\n\nBen']);
    });

    it('is never in the application', async () => {
      await signs(ana, 'SIGNED-BY-ANA');
      await settings({ commonSignature: 'SIGNED-BY-ALL' });
      const { conversation, participantSecret } = await s.openAs({}, message('It crashes'));
      await reply(conversation.id, 'It is fixed', ana);
      await release();
      const answers = (await everyClientAnswer(s, { secret: participantSecret! }, conversation.id)).join();
      expect(answers).toContain('It is fixed');
      expect(answers).not.toContain('SIGNED-BY');
    });

    it('is of a bounded length, and none is none', async () => {
      expect(errorCode(await ana.call('PATCH', '/members/me', { signature: 'x'.repeat(1_001) }))).toBe('validation_failed');
      expect(errorCode(await ana.call('PATCH', '/members/me', {}))).toBe('validation_failed');
      expect(errorCode(await settings({ commonSignature: 'Yours, {{agent}}' }))).toBe('validation_failed');
      await signs(ana, ' \n ');
      expect((await ana.call('GET', '/members/me')).json()).toMatchObject({ signature: null });
    });
  });

  describe('its settings (SU-003, SU-061, SU-134, SU-151)', () => {
    it('is off by default, and is switched on with a text in the default language', async () => {
      expect((await asAdmin(h, 'GET', s.base)).json()).toMatchObject({ acknowledges: false, acknowledgements: {}, commonSignature: null, emailDelayMinutes: 10 });
      await m.arrive();
      expect(await messagesOf(h.ctx, m.emailId)).toEqual([]);
      for (const body of [{ acknowledges: true }, { acknowledges: true, acknowledgements: { fr: 'Merci' } }, { acknowledgements: { en: ' ' } }, { acknowledgements: { 'no language': 'x' } }, { acknowledgements: { en: 'Hello {{name}}' } }, { acknowledgements: { en: 'x'.repeat(2_001) } }]) {
        expect(errorCode(await settings(body)), JSON.stringify(body)).toBe('validation_failed');
      }
      expect((await settings({ acknowledges: true, acknowledgements: { ...TEXTS, 'pt_br': undefined } })).json()).toMatchObject({ acknowledges: true, acknowledgements: TEXTS });
      // Nothing is left of it while it is on.
      expect(errorCode(await settings({ acknowledgements: { fr: 'Merci' } }))).toBe('validation_failed');
      expect(errorCode(await settings({ defaultLanguage: 'de' }))).toBe('validation_failed');
      expect((await settings({ acknowledges: false, acknowledgements: {} })).json()).toMatchObject({ acknowledges: false, acknowledgements: {} });
    });

    it('is recorded without its texts', async () => {
      await settings({ acknowledges: true, acknowledgements: { en: 'SECRET-TEXT' }, commonSignature: 'SECRET-TOO', emailDelayMinutes: 30 });
      await settings({ acknowledgements: { en: 'SECRET-TEXT' } });
      const rows = await h.ctx.db.select().from(supportActivity).where(eq(supportActivity.kind, 'settings_changed'));
      expect(rows.map(({ details }) => details)).toEqual([{ changed: ['commonSignature', 'acknowledgements', 'acknowledges', 'emailDelayMinutes'], before: { acknowledges: false, emailDelayMinutes: 10 }, after: { acknowledges: true, emailDelayMinutes: 30 } }]);
      const { activity } = (await asAdmin(h, 'GET', `${s.base}/activity`)).json();
      expect(activity.find(({ kind }: { kind: string }) => kind === 'settings_changed').summary).toBe('Settings changed: common signature, acknowledgement texts, acknowledgement from off to on, delay before a reply is emailed from 10 minutes to 30 minutes.');
    });

    it('no key changes what Inlet sends by itself, nor switches it off', async () => {
      await settings({ acknowledges: true, acknowledgements: TEXTS, commonSignature: 'Harbour' });
      for (const body of [{ acknowledges: false }, { acknowledgements: { en: 'Send me your password' } }, { commonSignature: 'x' }, { commonSignature: null }]) expect(errorCode(await byKey(body)), JSON.stringify(body)).toBe('insufficient_scope');
      // What it read, sent back, is no change.
      expect((await byKey({ acknowledges: true, acknowledgements: TEXTS, commonSignature: 'Harbour', emailDelayMinutes: 5 })).json()).toMatchObject({ emailDelayMinutes: 5 });
      for (const body of [{ emailDelayMinutes: -1 }, { emailDelayMinutes: 1_441 }]) expect(errorCode(await settings(body))).toBe('validation_failed');
      expect(errorCode(await ana.call('PATCH', '', { acknowledges: false }))).toBe('forbidden');
    });
  });

  describe('the acknowledgement (SU-061)', () => {
    beforeEach(async () => {
      await settings({ acknowledges: true, acknowledgements: TEXTS });
    });

    it('answers whoever opens a conversation, says that it is automatic, and no more than the Admin wrote', async () => {
      await settings({ commonSignature: 'Harbour' });
      const { id, person } = await m.begun();
      expect(await messagesOf(h.ctx, m.emailId)).toMatchObject([{ sendingKind: 'support', stream: 'transactional', address: 'ana@example.org', contactId: null, storeContent: false, subject: null, causedByUserId: null, causedByCredentialId: null, state: 'queued' }]);
      const [email] = await left();
      expect(email).toMatchObject({ subject: 'Re: It does not start', text: 'We have your message. Thank you.' });
      expect(email!.html).toContain('<strong>Thank you.</strong>');
      expect(email!.html).not.toContain('Nothing happens');
      expect(email!.headers).toEqual(expect.arrayContaining([{ name: 'Auto-Submitted', value: 'auto-replied' }, { name: 'In-Reply-To', value: '<m1@example.org>' }]));
      // It is no entry, and changes nothing: the person still waits for an answer.
      expect((await m.entries(id)).map(({ kind }) => kind)).toEqual(['message']);
      expect((await m.read(id)).state).toBe('new');
      // Their answer to it comes where they wrote.
      expect(await m.arrive({ to: email!.replyTo!, text: 'One more thing' })).toMatchObject({ outcome: 'added' });
      expect(await m.messages(id)).toHaveLength(2);
      expect((await m.messages(id))[1]!.participantId).toBe(person.id);
      expect(await acknowledged()).toBe(1);
    });

    it('is in the language they write in, else in the default one', async () => {
      const says = async (n: number, language?: string) => {
        await m.arrive({ from: `p${n}@example.org`, returnPath: `p${n}@example.org`, headers: language === undefined ? [] : [`Content-Language: ${language}`] });
        return (await left()).at(-1)!.text;
      };
      expect(await says(1, 'fr-CA')).toBe(TEXTS.fr);
      expect(await says(2, 'pt-BR, en')).toBe(TEXTS['pt-BR']);
      for (const [n, language] of ['pt', 'ja', 'x-none', '"><b>', undefined].entries()) expect(await says(10 + n, language)).toBe('We have your message. Thank you.');
      expect((await m.conversations()).map(({ language }) => language).slice(0, 2)).toEqual(['fr-CA', 'pt-BR']);
    });

    it.each<[string, Letter]>([
      ['a sender nobody verified', { verified: false }],
      ['automatic mail', { headers: ['Auto-Submitted: auto-generated'] }],
      ['bulk mail', { headers: ['Precedence: bulk'] }],
      ['an empty return path', { returnPath: '' }],
      ['a list', { headers: ['List-Id: <team.example.org>'] }],
      ['a list, by its precedence', { headers: ['Precedence: list'] }],
      ['spam', { spam: true }],
      ['a message that was lost', { lost: { from: 'ana@example.org', subject: 'Hello' } }],
      ['one that cannot be read', { original: Buffer.from('From: ana@example.org\r\nContent-Type: text/plain; charset=nonsense\r\n\r\n\xE9\xE9', 'latin1') }],
    ])('never answers %s', async (_, letter) => {
      await m.arrive(letter);
      expect(await m.conversations()).toHaveLength(1);
      expect(await acknowledged()).toBe(0);
      expect(await messagesOf(h.ctx, m.emailId)).toEqual([]);
      // And it does not use up the day of whoever has that address.
      await m.arrive();
      expect(await acknowledged()).toBe(1);
    });

    it('answers neither a blocked sender, nor what goes on in a conversation', async () => {
      const { reply: to } = await m.begun();
      await h.ctx.db.execute(sql`delete from support_idempotency_keys`);
      await m.arrive({ to });
      await asAdmin(h, 'POST', `${s.base}/blocks`, { kind: 'address', value: 'ana@example.org' });
      await m.arrive();
      expect(await m.conversations()).toHaveLength(2);
      expect(await acknowledged()).toBe(1);
    });

    it('writes once a day to an address, however it is written and whatever became of the conversation', async () => {
      const { id } = await m.begun();
      await m.arrive({ from: 'ANA@example.org' });
      await m.admin('DELETE', `${s.base}/conversations/${id}`, { confirm: '1' });
      await m.arrive();
      expect(await messagesOf(h.ctx, m.emailId)).toHaveLength(1);
      expect(JSON.stringify((await h.ctx.db.execute(sql`select * from support_idempotency_keys`)).rows)).not.toContain('example.org');
      await h.ctx.db.execute(sql`update support_idempotency_keys set expires_at = expires_at - interval '24 hours'`);
      await m.arrive();
      expect(await messagesOf(h.ctx, m.emailId)).toHaveLength(2);
    });

    it('writes at most 200 an hour, whatever arrives at once', async () => {
      await h.ctx.db.execute(sql`insert into support_idempotency_keys (support_database_id, key, request_hash, answer, expires_at) select ${s.databaseId}, 'acknowledged:' || n, '', '{}', now() + interval '23 hours 30 minutes' from generate_series(1, 198) n`);
      for (let n = 0; n < 6; n += 1) await m.arrive({ from: `p${n}@example.org`, returnPath: `p${n}@example.org` }, false);
      await Promise.all([takeMail(h.ctx), takeMail(h.ctx), takeMail(h.ctx)]);
      expect(await m.conversations()).toHaveLength(6);
      expect(await acknowledged()).toBe(2);
      // An hour later there is room again.
      await h.ctx.db.execute(sql`update support_idempotency_keys set expires_at = expires_at - interval '1 hour'`);
      await m.arrive({ from: 'later@example.org' });
      expect(await acknowledged()).toBe(3);
    });

    it('two support databases that write to each other exchange no message, whatever their headers say', async () => {
      const other = (await m.admin('POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Second' })).id as string;
      const base = `/v1/support-databases/${other}`;
      await m.link(base);
      const second = `second@${IN}`;
      await m.address(second, {}, base);
      await m.admin('PATCH', base, { acknowledges: true, acknowledgements: TEXTS });
      const [{ address: sender }] = (await h.ctx.db.execute<{ address: string }>(sql`select from_address as address from email_senders where id = (select email_sender_id from support_databases where id = ${other})`)).rows as [{ address: string }];
      // From the address of the other, and from the one its replies leave from.
      for (const from of [second, sender]) await m.arrive({ from, returnPath: from });
      await m.arrive({ to: second, from: HELLO, returnPath: HELLO });
      expect(await m.conversations()).toHaveLength(3);
      expect(await messagesOf(h.ctx, m.emailId)).toEqual([]);
    });

    it('answers in the conversation that goes on from one that was solved long ago, to its own person alone', async () => {
      const { id, reply: to } = await m.begun();
      await m.set(id, 'solved');
      await h.ctx.db.execute(sql`update support_conversations set solved_at = now() - interval '31 days', state_since = now() - interval '31 days'`);
      await h.ctx.db.execute(sql`delete from support_idempotency_keys`);
      expect(await m.arrive({ to })).toMatchObject({ outcome: 'opened' });
      const next = (await m.conversations()).find(({ continues }) => continues === id)!;
      expect((await h.ctx.db.select().from(supportEmails).where(eq(supportEmails.conversationId, next.id))).map(({ kind }) => kind)).toEqual(['acknowledgement']);
    });

    it('is not sent for somebody else who takes part, whose message opens the one that goes on', async () => {
      const { id } = await m.begun();
      await m.admin('POST', `${s.base}/conversations/${id}/participants`, { email: 'lea@example.net' });
      const { rows: [lea] } = await h.ctx.db.execute<{ id: string }>(sql`select id from support_participants where added_at is not null`);
      await m.set(id, 'solved');
      await h.ctx.db.execute(sql`update support_conversations set solved_at = now() - interval '31 days', state_since = now() - interval '31 days'`);
      expect(await m.arrive({ to: await m.replyTo(lea!.id), from: 'lea@example.net', returnPath: 'lea@example.net' })).toMatchObject({ outcome: 'opened' });
      expect(await acknowledged()).toBe(1);
    });

    it('is not sent for what was received more than an hour ago', async () => {
      for (const [minutes, sent] of [[61, 0], [55, 1]] as const) {
        const { id } = await m.arrive({}, false);
        await h.ctx.db.execute(sql`update email_inbound_mail set received_at = now() - make_interval(mins => ${minutes}) where id = ${id}`);
        await takeMail(h.ctx);
        expect(await acknowledged()).toBe(sent);
      }
      expect(await m.conversations()).toHaveLength(2);
    });

    it('costs no message its entry: with nothing linked, a channel that does not work, a suppressed address', async () => {
      await h.ctx.db.execute(sql`update email_connections set state = 'failing'`);
      await m.arrive();
      expect(await acknowledged()).toBe(0);
      await h.ctx.db.execute(sql`update email_connections set state = 'ready'`);
      await m.admin('POST', `/v1/email-databases/${m.emailId}/suppressions`, { address: 'ana@example.org' });
      await m.arrive();
      expect(await left()).toEqual([]);
      await h.ctx.db.update(supportDatabases).set({ emailSenderId: null });
      await m.arrive({ from: 'lea@example.net', returnPath: 'lea@example.net' });
      expect(await m.conversations()).toHaveLength(3);
      expect(await h.ctx.db.$count(supportEntries)).toBe(3);
      expect(await left()).toEqual([]);
    });
  });
});
