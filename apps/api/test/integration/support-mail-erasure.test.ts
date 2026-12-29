import { eq, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { emailInboundMail, emailMessages, supportAttachments, supportBlocks, supportConversations, supportDeliveries, supportEmails, supportEntries, supportParticipants } from '../../src/db/schema.js';
import { eraseEvents, EventStoreCopy, forgetErased } from '../../src/services/email/event-store.js';
import { eraseMail, takeMail } from '../../src/services/email/inbound/mail.js';
import { registerContentSource } from '../../src/services/email/outgoing.js';
import { deleteProject } from '../../src/services/projects.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import { carryNews, missedNews } from '../../src/services/support/delivery-news.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { runSupportRetention } from '../../src/services/support/retention.js';
import { supportSource } from '../../src/services/support/support-mail.js';
import { deleteFiltered } from '../../src/services/support/triage.js';
import { asAdmin, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { mailWith, PDF } from '../setup/files.js';
import { findPerson, storedKeys } from '../setup/find-person.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { countersAndTruth, deliver, settleEvents } from '../setup/mail.js';
import { fakeEvents } from '../setup/mail-events.js';
import { addMember, message, setupSupport, type Member, type SupportSetup } from '../setup/support.js';
import { HELLO, setupMail, type Letter, type MailSetup } from '../setup/support-mail.js';

/** Forgetting what came and went by email: SU-004, SU-018, SU-141, SU-142 and section 12, Foundations FD-033, Email EM-146. */

const ADA = 'ada.lovelace@example.org';
const BO = 'bo@example.net';
const WORD = 'zanzibar';
const ACK = 'We have your message.';

describe('forgetting mail', () => {
  let h: Harness;
  let s: SupportSetup;
  let m: MailSetup;
  let ana: Member;
  let earlier: Set<string>;
  const { event, happens } = fakeEvents(() => h, () => m.connectionId);

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0] });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    h.ctx.now = Date.now;
    await h.reset();
    registerContentSource('support', supportSource);
    earlier = await storedKeys();
    s = await setupSupport(h);
    m = await setupMail(h, s);
    ana = await addMember(h, s, 'ana');
  });

  type Answer = Awaited<ReturnType<Member['call']>>;
  const ok = (answer: Answer) => {
    if (answer.statusCode >= 300) throw new Error(`${answer.statusCode} ${answer.body}`);
    return answer.body === '' ? null : answer.json();
  };
  const row = async (id: string) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, id)))[0]!;
  const reply = async (id: string, markdown = 'It is fixed'): Promise<string> => ok(await ana.call('POST', `/conversations/${id}/replies`, { markdown, lastSeen: (await row(id)).lastPosition })).id;
  const release = () => releaseDueReplies(h.ctx, Date.now() + 11_000);
  const leave = async () => {
    await release();
    await h.ctx.db.execute(sql`update email_messages set not_before = now() - interval '1 second' where state = 'queued'`);
    await deliver(h.ctx);
    await carryNews(h.ctx);
  };
  const add = async (id: string, email: string): Promise<string> => ok(await ana.call('POST', `/conversations/${id}/participants`, { email })).id;
  const from = (address: string, more: Letter = {}): Letter => ({ from: `Somebody <${address}>`, returnPath: address, ...more });
  const preview = async (kind: string, id: string) => (ok(await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures/preview`, { kind, id })) as { databases: { type: string; counts: Record<string, number>; note?: string }[]; limits: string });
  const ofSupport = async (kind: string, id: string) => (await preview(kind, id)).databases.find(({ type }) => type === 'support')!;
  const erase = async (kind: string, id: string, databases = [s.databaseId]) => ok(await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures`, { kind, id, confirm: id, databases }));
  const acknowledges = () => m.admin('PATCH', s.base, { acknowledges: true, acknowledgements: { en: ACK } });
  const messages = () => h.ctx.db.select().from(emailMessages).orderBy(emailMessages.createdAt, emailMessages.id);
  const ids = async () => (await m.conversations()).map(({ id }) => id);
  const letter = (word: string, html = `<p>${word} html</p>`) => mailWith([{ name: `${word}.txt`, bytes: Buffer.from(`${word} in a file`) }, { name: `${word}.pdf`, bytes: PDF }], { text: `${word} text`, html });
  /** `mailWith` writes its own headers: those of the sender go in their place. */
  const by = (address: string, original: Buffer): Buffer => Buffer.from(original.toString('latin1').replace(/^From: .*$/m, `From: Somebody <${address}>`).replace(/^Subject: .*$/m, `Subject: ${WORD} subject`), 'latin1');
  /** The purge has run, and the event store holds nothing in any file. */
  const settled = async () => {
    await runPurgeBatch(h.ctx);
    const later = Date.now() + 60 * 86_400_000;
    for (let n = 0; n < 60 && (await h.ctx.db.execute(sql`select 1 from email_pending_erasures`)).rows.length > 0; n += 1) {
      await eraseEvents(h.ctx, h.ctx.eventStore!, later);
      await forgetErased(h.ctx, h.ctx.eventStore!, later);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const find = async (needles: string[]) => (await settled(), findPerson(h, needles, earlier));
  const tables = async (needles: string[]) => new Set((await findPerson(h, needles, earlier)).map((found) => found.split(':')[0]));

  /** One that began by email, with everything that may hang from it: an acknowledgement, a reply that arrived, one that waits, news of the provider. */
  const whole = async (address = ADA) => {
    await acknowledges();
    const { id, person, reply: at } = await m.begun(from(address, { original: by(address, letter(WORD)) }));
    await leave();
    const read = await reply(id, `Dear ${WORD}`);
    await leave();
    const sent = (await messages()).findLast(({ addressNormalized }) => addressNormalized === address)!;
    await happens(event('delayed', sent.id, { diagnostic: `452 4.2.2 <${address}> is full`, recipient: address }), event('delivered', sent.id, { recipient: address }));
    await settleEvents(h.ctx);
    await m.arrive(from(address, { to: at, text: `${WORD} again`, headers: ['Cc: carl@example.com'] }));
    await reply(id, `${WORD} waits`);
    await release();
    await new EventStoreCopy(h.ctx).tick();
    return { id, person, at, read, sent: sent.id };
  };

  it.each(['the address', 'the user ID', 'an Admin', 'retention', 'Filtered', 'the database'] as const)('leaves nothing of a conversation in any table, file, log or event store, by %s', async (how) => {
    const other = await m.begun(from(BO, { text: 'Of Bo' }));
    await reply(other.id);
    await leave();
    const { id, person, at } = await whole();
    if (how === 'the user ID') await h.ctx.db.update(supportParticipants).set({ userId: 'user-of-ada', userIdVerified: true }).where(eq(supportParticipants.id, person.id));
    const waiting = (await messages()).filter(({ state }) => state === 'queued').map((one) => one.id);
    expect(waiting).toHaveLength(1);
    // The reply address too: the ledger alone has it in clear.
    const needles = [ADA, WORD, at.split('@')[0]!, id, person.id, 'user-of-ada'];
    const before = await tables(needles);
    for (const table of ['support_conversations', 'support_entries', 'support_participants', 'support_attachments', 'support_emails', 'support_deliveries', 'email_inbound_mail', 'email_messages', 'email_message_events', 'object']) expect([...before], table).toContain(table);
    const ofHers = (await h.ctx.db.select({ id: supportEmails.messageId }).from(supportEmails).where(eq(supportEmails.conversationId, id))).map((one) => one.id);
    expect([...(await tables(ofHers))]).toContain('event store');

    if (how === 'the address') {
      const { counts } = await ofSupport('address', ADA);
      expect((await erase('address', ADA)).databases).toMatchObject([{ type: 'support', deleted: counts }]);
      expect(counts).toMatchObject({ conversations: 1, otherConversations: 0, images: 2 });
    } else if (how === 'the user ID') await erase('user', 'user-of-ada');
    else if (how === 'an Admin') ok(await asAdmin(h, 'DELETE', `${s.base}/conversations/${id}`, { confirm: String((await row(id)).number) }));
    else if (how === 'retention') {
      await h.ctx.db.update(supportConversations).set({ state: 'solved', lastEntryAt: new Date(Date.now() - 900 * 86_400_000) }).where(eq(supportConversations.id, id));
      expect(await runSupportRetention(h.ctx)).toBe(1);
    } else if (how === 'Filtered') {
      await h.ctx.db.update(supportConversations).set({ filteredReason: 'spam', filteredAt: new Date(Date.now() - 31 * 86_400_000) }).where(eq(supportConversations.id, id));
      expect(await deleteFiltered(h.ctx, new Date())).toBe(1);
    } else ok(await asAdmin(h, 'DELETE', s.base, { confirm: 'Support' }));

    expect(await find(needles)).toEqual([]);
    // Of the event store: the log keeps its messages, which name nobody.
    expect((await findPerson(h, ofHers)).filter((found) => found.startsWith('event store'))).toEqual([]);
    // What waited is said to be withdrawn, and not to have failed.
    for (const one of (await messages()).filter((of) => waiting.includes(of.id))) expect(one).toMatchObject({ state: 'canceled', stateReason: how === 'the database' ? 'support_database_deleted' : 'conversation_deleted' });
    await h.ctx.db.execute(sql`update email_messages set not_before = now()`);
    const accepted = m.fake.accepted.length;
    await deliver(h.ctx);
    expect(m.fake.accepted).toHaveLength(accepted);
    const { counted, truth } = await countersAndTruth(h.ctx, m.emailId);
    expect(counted).toEqual(truth);
    // Of somebody else, all of it.
    if (how === 'the database') return expect((await findPerson(h, [BO])).map((found) => found.split(':')[0])).toEqual([]);
    expect(await ids()).toEqual([other.id]);
    expect((await messages()).filter(({ address }) => address === BO)).toHaveLength(1);
    expect([...(await tables(['Of Bo']))].sort()).toEqual(['object', 'support_entries']);
    // It looks in every column and every file, which takes half a minute on a quiet machine.
  }, 180_000);

  it.each(['an Admin', 'the database'] as const)('withdraws an acknowledgement that waits, by %s', async (how) => {
    await acknowledges();
    const { id } = await m.begun(from(ADA));
    expect((await messages()).map(({ state }) => state)).toEqual(['queued']);
    ok(await (how === 'an Admin' ? asAdmin(h, 'DELETE', `${s.base}/conversations/${id}`, { confirm: '1' }) : asAdmin(h, 'DELETE', s.base, { confirm: 'Support' })));
    await deliver(h.ctx);
    expect((await messages()).map(({ state, stateReason }) => [state, stateReason])).toEqual([['canceled', how === 'an Admin' ? 'conversation_deleted' : 'support_database_deleted']]);
  });

  it('withdraws the test of an address with its database', async () => {
    ok(await asAdmin(h, 'POST', `${s.base}/addresses/${m.addressId}/test`));
    ok(await asAdmin(h, 'DELETE', s.base, { confirm: 'Support' }));
    expect((await messages()).map(({ sendingKind, state, stateReason }) => [sendingKind, state, stateReason])).toEqual([['diagnostic', 'canceled', 'support_database_deleted']]);
  });

  describe('of somebody who took part in the conversation of somebody else (SU-142)', () => {
    it('takes what they wrote, their address and what quotes them, and leaves the conversation and the others', async () => {
      const { id, person, reply: bos } = await m.begun(from(BO, { text: 'The words of Bo' }));
      const ada = await add(id, 'Ada.Lovelace@example.org');
      await reply(id, 'To both');
      await leave();
      const hers = await m.replyTo(ada);
      // By her own reply address, then as a stranger by that of Bo once she is removed, and in the copy of another conversation.
      await m.arrive(from(ADA, { to: hers, original: by(ADA, letter(WORD)) }));
      const carl = await m.begun(from('carl@example.com', { text: 'The words of Carl', headers: [`Cc: Ada <${ADA}>, dora@example.com`] }));
      const eve = await m.begun(from('eve@example.com', { text: 'The words of Eve' }));
      await m.arrive(from(ADA, { to: eve.reply, subject: `${WORD} forwarded`, text: `${WORD} as a stranger`, headers: ['Cc: dora@example.com'] }));
      // Bo answers, below which their mail program quotes her.
      const quoting = ['MIME-Version: 1.0', 'Message-ID: <of-bo@example.net>', 'Content-Type: multipart/alternative; boundary=q', '', '--q', 'Content-Type: text/plain; charset=utf-8', '', 'I agree with her.', '', `On Mon, Dec 28, 2026 at 9:00 AM Ada <${ADA}> wrote:`, `> ${WORD} text`, '> and so on', '', '--q', 'Content-Type: text/html; charset=utf-8', '', `<p>I agree with her.</p><blockquote>${ADA}: ${WORD} text</blockquote>`, '--q--', ''];
      await m.arrive(from(BO, { to: bos, original: Buffer.from([`From: Bo <${BO}>`, 'Subject: Re: It does not start', ...quoting].join('\r\n')) }));
      const [{ html_key: html }] = (await h.ctx.db.execute<{ html_key: string }>(sql`select html_key from support_entries where folded_text like '%' || ${ADA} || '%'`)).rows as [{ html_key: string }];
      expect(html).toBeTruthy();
      // Another program names nobody, and one keeps no trace of her at all.
      await m.arrive(from(BO, { to: bos, original: mailWith([{ name: 'of-bo.txt', bytes: Buffer.from('a file of Bo') }], { text: 'And I send this.', from: `Bo <${BO}>` }) }));
      await reply(id, 'To both, again');
      await release();
      // Fetched, and in no conversation yet.
      const late = await m.arrive(from(ADA, { to: hers, text: `${WORD} late` }), false);
      const needles = [ADA, WORD, hers.split('@')[0]!];
      expect([...(await tables(needles))]).toEqual(expect.arrayContaining(['support_entries', 'support_participants', 'support_attachments', 'email_messages', 'email_inbound_mail', 'object']));

      const looked = await ofSupport('address', ADA);
      expect(looked.counts).toMatchObject({ conversations: 0, otherConversations: 3, images: 2 });
      expect(looked.note).toMatch(/Conversations 1, 2, 3 .*stay/);
      expect((await erase('address', ADA)).databases[0].deleted).toEqual(looked.counts);
      expect((await ofSupport('address', ADA)).counts).toMatchObject({ conversations: 0, otherConversations: 0 });
      expect(await find(needles)).toEqual([]);

      expect(await ids()).toEqual([id, carl.id, eve.id]);
      const left = await m.messages(id);
      expect(left.map(({ text, participantId, foldedText }) => [text, participantId, foldedText])).toEqual([['The words of Bo', person.id, null], ['I agree with her.', person.id, null], ['And I send this.', person.id, null]]);
      expect((await h.ctx.db.select({ name: supportAttachments.name, entryId: supportAttachments.entryId }).from(supportAttachments))).toEqual([{ name: 'of-bo.txt', entryId: left[2]!.id }]);
      expect(left[1]!.leftOut).toEqual([{ name: 'What it quotes', reason: 'erased' }]);
      expect((await m.messages(carl.id)).map(({ text, cc }) => [text, cc])).toEqual([['The words of Carl', ['dora@example.com']]]);
      expect((await m.messages(eve.id)).map(({ text }) => text)).toEqual(['The words of Eve']);
      expect((await h.ctx.db.select().from(supportParticipants)).map(({ email }) => email).sort()).toEqual([BO, 'carl@example.com', 'eve@example.com']);
      // What was sent to Bo, and what waits for him.
      expect((await messages()).map(({ address, state, stateReason }) => [address, state, stateReason])).toEqual(expect.arrayContaining([[BO, 'accepted', null], [BO, 'queued', null], [null, 'canceled', 'conversation_deleted']]));
      expect((await h.ctx.db.select().from(supportDeliveries)).every(({ participantId }) => participantId === person.id)).toBe(true);
      // Read by the team as before, and what was late is dealt with and makes nothing.
      for (const one of [id, carl.id, eve.id]) await m.read(one);
      ok(await ana.call('GET', '/conversations?view=all'));
      await h.ctx.db.execute(sql`update email_inbound_mail set next_attempt_at = now()`);
      await takeMail(h.ctx);
      expect(await h.ctx.db.$count(supportEntries, eq(supportEntries.inboundId, late.id))).toBe(0);
      const { counted, truth } = await countersAndTruth(h.ctx, m.emailId);
      expect(counted).toEqual(truth);
      await leave();
      await missedNews(h.ctx);
      expect((await messages()).filter(({ address, state }) => address === BO && state === 'accepted')).toHaveLength(2);
    }, 60_000);

    it('ends the wait of the team that they alone began, and keeps one of the person', async () => {
      const [one, two] = [await m.begun(from(BO)), await m.begun(from('eve@example.com'))];
      for (const { id } of [one, two]) await add(id, ADA);
      await reply(one.id);
      await leave();
      const hers = (id: string) => sql`conversation_id = ${id} and email = ${ADA}`;
      for (const { id } of [one, two]) {
        const [p] = await h.ctx.db.select().from(supportParticipants).where(hers(id));
        await m.arrive(from(ADA, { to: await m.replyTo(p!.id) }));
      }
      expect((await row(one.id)).awaitingSince).not.toBeNull();
      const since = (await row(two.id)).awaitingSince;
      await erase('address', ADA);
      expect(await row(one.id)).toMatchObject({ awaitingSince: null, state: 'open' });
      expect((await row(two.id)).awaitingSince).toEqual(since);
    });

    it('takes whole a conversation whose person had the address before a merge, and not one where they were added (SU-017)', async () => {
      const token = await s.token('user-1');
      const open = async (email: string) => (await s.openAs({ token }, message('Hello', { email }))).conversation.id;
      const [first, second] = [await open(ADA), await open('ada@new.example')];
      ok(await ana.call('POST', `/conversations/${first}/merge`, { into: second }));
      const bos = await m.begun(from(BO));
      await add(bos.id, ADA);
      expect((await ofSupport('address', ADA)).counts).toMatchObject({ conversations: 1, otherConversations: 1 });
      await erase('address', ADA);
      expect(await ids()).toEqual([bos.id]);
      expect(await find([ADA, 'ada@new.example'])).toEqual([]);
    });

    it('finds an address that a member has replaced since, in what it wrote and in what was sent to it', async () => {
      const { id, person } = await m.begun(from(ADA, { from: `Miss ${WORD} <${ADA}>`, subject: `${WORD} subject`, text: `${WORD} text` }));
      await reply(id);
      await leave();
      ok(await ana.call('PATCH', `/conversations/${id}/participants/${person.id}`, { email: 'ada@new.example' }));
      await reply(id, 'To the new one');
      await release();
      await erase('address', ADA);
      expect(await find([ADA, WORD])).toEqual([]);
      expect(await ids()).toEqual([id]);
      expect(await row(id)).toMatchObject({ subject: 'No subject' });
      expect((await messages()).map(({ address, state }) => [address, state])).toEqual([[null, 'accepted'], ['ada@new.example', 'queued']]);
      await leave();
      await missedNews(h.ctx);
      expect((await messages())[1]).toMatchObject({ state: 'accepted' });
    });

    describe('in what the mail of others quotes', () => {
      const LONG = 'The window of the kitchen has not opened since the storm of last Tuesday, and I would like to know who can come and see it.';
      const HTML = ['MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary=q', ''];
      const part = (type: string, text: string) => ['--q', `Content-Type: text/${type}; charset=utf-8`, '', text, ''];
      /** One with HTML, from an address. */
      const mail = (address: string, name: string, text: string) =>
        Buffer.from([`From: ${name} <${address}>`, 'Subject: Re: It does not start', ...HTML, ...part('plain', text), ...part('html', `<div>${text.replaceAll('\n', '<br>')}</div>`), '--q--', ''].join('\r\n'));
      /** A conversation of Bo in which Ada wrote `theirs`, and Bo answers `answer` below it. */
      const quoted = async (theirs: string, answer: string, first = 'The words of Bo') => {
        const { id, reply: bos } = await m.begun(from(BO, { from: `Bo Diddley <${BO}>`, text: first }));
        const ada = await add(id, ADA);
        await m.arrive(from(ADA, { from: `"Ada Lovelace" <${ADA}>`, to: await m.replyTo(ada), original: mail(ADA, 'Ada Lovelace', theirs) }));
        const { id: mailId } = await m.arrive(from(BO, { to: bos, original: mail(BO, 'Bo Diddley', answer) }));
        await erase('address', ADA);
        const left = (await m.messages(id)).find(({ inboundId }) => inboundId === mailId)!;
        const [row] = await h.ctx.db.select().from(emailInboundMail).where(eq(emailInboundMail.id, mailId));
        return { id, text: left.text, foldedText: left.foldedText, isWhole: left.htmlKey !== null && row!.storageKey !== null, leftOut: left.leftOut };
      };
      const GONE = { isWhole: false, leftOut: [{ name: 'What it quotes', reason: 'erased' }] };
      const WHOLE = { isWhole: true, leftOut: null };
      const wrote = 'On Mon, Dec 28, 2026 at 9:00 AM Somebody wrote:';

      it('finds words that were wrapped at another width, and keeps the signature of who quotes them', async () => {
        const answer = `I can come.\n-- \nBo Diddley\nThe Harbour Company\n\n${wrote}\n> The window of the kitchen has not opened since\n> the storm of last Tuesday, and I would like to\n> know who can come and see it.`;
        expect(await quoted(LONG, answer)).toMatchObject({ ...GONE, text: 'I can come.', foldedText: '-- \nBo Diddley\nThe Harbour Company' });
        expect(await find(['kitchen', 'storm of'])).toEqual([]);
      });

      it.each([
        ['one', 'Yes please', '> Yes please'],
        ['one of two paragraphs, quoted twice', 'Hello Bo,\n\nyes please', '> See below.\n>\n> On Sun, Dec 27, 2026 at 9:00 AM Somebody wrote:\n>> Hello Bo,\n>>\n>> yes please'],
        ['one above what a program signs with', 'Yes please\n\nSent from my iPhone', '> Yes please\n> Sent from my iPhone'],
      ])('finds a short message where it is a whole block: %s', async (_what, theirs, quote) => {
        expect(await quoted(theirs, `Then I come.\n\n${wrote}\n${quote}`)).toMatchObject({ ...GONE, text: 'Then I come.', foldedText: null });
      });

      it('takes the line that names the person above a quote, where the program of the sender is not known', async () => {
        expect(await quoted(LONG, `I can come.\n\nAda Lovelace wrote:\n> ${LONG}`)).toMatchObject({ ...GONE, text: 'I can come.', foldedText: null });
        expect(await find(['Lovelace'])).toEqual([]);
      });

      it('reads the name as a mail program encodes it', async () => {
        const { id, reply: bos } = await m.begun(from(BO));
        const ada = await add(id, ADA);
        await m.arrive(from(ADA, { from: `=?UTF-8?Q?Ad=C3=A9la=C3=AFde_Lovelace?= <${ADA}>`, to: await m.replyTo(ada), text: 'The first words' }));
        await m.arrive(from(BO, { to: bos, text: 'I agree.\n\nLe lun. 28 déc. 2026 à 09:00, Adélaïde Lovelace a écrit :\n> Something else' }));
        await erase('address', ADA);
        expect((await m.messages(id)).map(({ text, foldedText }) => [text, foldedText])).toEqual([['Nothing happens.', null], ['I agree.', null]]);
      });

      it.each([
        ['marked', `${wrote}\n> ${LONG}`],
        ['of a program that is not known', `Ada Lovelace wrote:\n> ${LONG}`],
      ])('takes a message that is nothing but a quote: %s', async (_what, answer) => {
        const left = await quoted(LONG, answer);
        expect(left).toMatchObject({ ...GONE, text: '', foldedText: null });
        expect(await find(['Lovelace', 'kitchen'])).toEqual([]);
        // An empty message is nothing that an application shows, and the team reads why it is empty.
        const [entry] = await h.ctx.db.select().from(supportEntries).where(eq(supportEntries.text, ''));
        expect(entry!.clientPosition).toBeNull();
        await m.read(left.id);
        ok(await ana.call('GET', '/conversations?view=all'));
      });

      it('counts as theirs what somebody else has in a message that is nothing but a quote', async () => {
        const { id, reply: bos } = await m.begun(from(BO));
        const ada = await add(id, ADA);
        await m.arrive(from(ADA, { to: await m.replyTo(ada), text: LONG }));
        const outlook = `From: Somebody\nSent: Monday, December 28, 2026 9:00 AM\nSubject: Re: It does not start\n\n${LONG}`;
        for (const text of [outlook, `Again.\n\n${outlook}`]) await m.arrive(from(BO, { to: bos, text }));
        await erase('address', ADA);
        // The first has no mark that says where the words of Bo would begin, so it stays whole.
        expect((await m.messages(id)).map(({ text, foldedText }) => [text, foldedText])).toEqual([['Nothing happens.', null], [outlook, null], ['Again.', null]]);
      });

      const HEADERS = `From: Ada Lovelace <${ADA}>\nSent: Monday, December 28, 2026 9:00 AM\nTo: Bo Diddley <${BO}>\nSubject: Re: It does not start`;
      it.each([
        ['an answer below what Outlook quotes', `${HEADERS}\n\n${LONG}\n\nI can come on Monday, and I bring a ladder.`],
        ['the headers of another email, with a question', 'From: The Harbour Shop <shop@harbour.example>\nSent: Friday, December 25, 2026 9:00 AM\nSubject: Your order\n\nYour order has left.\n\nIs this the order that Ada Lovelace made for me?'],
        ['headers above a line with marks, and an answer', `${HEADERS}\n\nI can come on Monday.\n> ${LONG}`],
      ])('leaves a message whole that begins with headers and no marks: %s', async (_what, answer) => {
        expect(await quoted(LONG, answer)).toMatchObject({ ...WHOLE, text: answer, foldedText: null });
      });

      it('leaves the list of an application its last line, when a message that was nothing but a quote goes', async () => {
        const token = await s.token('user-of-bo', { email: BO });
        const { conversation } = await s.openAs({ token }, message('The words of Bo'));
        const [bo] = await h.ctx.db.select().from(supportParticipants).where(eq(supportParticipants.conversationId, conversation.id));
        const ada = await add(conversation.id, ADA);
        await m.arrive(from(ADA, { to: await m.replyTo(ada), text: LONG }));
        await m.arrive(from(BO, { to: await m.replyTo(bo!.id), text: `${wrote}\n> ${LONG}` }));
        const list = async () => (await s.client('GET', '/conversations', undefined, { token })).json().conversations[0];
        const read = (position: number) => s.client('POST', `/conversations/${conversation.id}/read`, { position }, { token });
        const last = (await list()).lastEntry;
        expect(last.text).toContain('kitchen');
        expect((await read(last.position)).statusCode).toBeLessThan(300);
        await erase('address', ADA);
        expect((await list()).lastEntry).toMatchObject({ text: 'The words of Bo' });
        // The next reply takes the position that is free again, and nobody has read it.
        await reply(conversation.id, 'An answer');
        await release();
        expect(await list()).toMatchObject({ unread: 1, lastEntry: { text: 'An answer', position: last.position } });
      });

      const OWN = `Do not use ${ADA} any more. My new number is 555 0199, and here is my answer:`;
      it.each([
        ['the lines of who quotes, though they name the person', OWN, OWN],
        ['a sentence that ends in a verb of writing', 'I disagree with what Ada Lovelace wrote:', 'I disagree with what Ada Lovelace wrote:'],
        ['a name before a colon', 'Dear Ada Lovelace:', 'Dear Ada Lovelace:'],
        ['a name with a number of a telephone', 'Ada Lovelace 555 0199:', 'Ada Lovelace 555 0199:'],
        ['a sentence with the address in it', `I moved on 12/01/2026. Write to me and not to <${ADA}> from now on, please, whatever it is about:`, `I moved on 12/01/2026. Write to me and not to <${ADA}> from now on, please, whatever it is about:`],
        ['what stands above such a line in Italian', `Va bene.\n\nIl giorno lun 28 dic 2026 alle ore 09:00 Ada Lovelace <${ADA}>\nha scritto:`, 'Va bene.'],
        ['what stands above such a line in Japanese', `了解しました。\n\n2026年12月28日(月) 9:00 Ada Lovelace <${ADA}>:`, '了解しました。'],
        ['what stands above such a line in Hungarian', `Rendben.\n\nAda Lovelace <${ADA}> ezt írta (időpont: 2026. dec. 28., H, 9:00):`, 'Rendben.'],
        ['what stands above the line that names its author', `See you on Monday\nAda Lovelace <${ADA}> schrieb:`, 'See you on Monday'],
        ['the same, where that line is broken', `See you.\n\n28.12.2026 09:00, Ada Lovelace\n<${ADA}>:`, 'See you.'],
      ])('leaves %s', async (_what, above, text) => {
        expect(await quoted(LONG, `${above}\n> ${LONG}`)).toMatchObject({ ...GONE, text, foldedText: null });
      });

      it('goes by the name alone too, where what it quotes was never here', async () => {
        expect(await quoted(LONG, `I can come.\n\nOn Mon, Dec 28, 2026 at 9:00 AM Ada Lovelace wrote:\n> Something from another thread`)).toMatchObject({ ...GONE, foldedText: null });
      });

      it.each([
        ['the footer of a company that both sign with', `${LONG}\n\nThe Harbour Company, 12 Quay Street, Rotterdam, The Netherlands`, `I can come.\n-- \nThe Harbour Company, 12 Quay Street, Rotterdam, The Netherlands\n\n${wrote}\n> The team is on its way\n> The Harbour Company, 12 Quay Street, Rotterdam, The Netherlands`],
        ['a signature alone', `${LONG}\n\nThe Harbour Company, 12 Quay Street, Rotterdam, The Netherlands`, 'I can come.\n-- \nThe Harbour Company, 12 Quay Street, Rotterdam, The Netherlands'],
        ['a short word inside another sentence', 'Yes please', `Then I come.\n\n${wrote}\n> She said yes please and left`],
        ['a short word that Bo wrote too', 'Thank you', `Good.\n\nThank you\n\n${wrote}\n> Thank you`],
      ])('leaves %s', async (_what, theirs, answer) => {
        const { foldedText, ...left } = await quoted(theirs, answer);
        expect(left).toMatchObject(WHOLE);
        expect(foldedText).toBeTruthy();
      });
    });

    it('leaves the subject of a conversation that somebody else began, whoever wrote the same (SU-142)', async () => {
      const greeting = 'Hello, I have a question';
      const { id, reply: bos } = await m.begun(from(BO, { subject: greeting, text: `${greeting}, says Bo` }));
      const ada = await add(id, ADA);
      await m.arrive(from(ADA, { to: await m.replyTo(ada), subject: greeting, text: `${greeting}, says Ada` }));
      const eve = 'eve@example.com';
      await m.arrive(from(eve, { to: bos, subject: greeting, text: `${greeting}, says Eve` }));
      await reply(id);
      await leave();
      const subjects = async () => (await h.ctx.db.select({ subject: supportEmails.subject }).from(supportEmails).where(eq(supportEmails.conversationId, id))).map(({ subject }) => subject);
      const before = new Set(await subjects());
      for (const address of [ADA, eve]) {
        await erase('address', address);
        expect(await row(id)).toMatchObject({ subject: greeting });
        expect(new Set(await subjects())).toEqual(before);
      }
      expect((await m.messages(id)).map(({ text }) => text)).toEqual([`${greeting}, says Bo`]);
    });

    it('leaves the subject of a conversation that their mail opened after a closed one of somebody else (SU-013)', async () => {
      const { id, reply: bos } = await m.begun(from(BO, { subject: 'The boiler of Bo' }));
      const hers = await m.replyTo(await add(id, ADA));
      ok(await ana.call('PATCH', `/conversations/${id}`, { state: 'solved' }));
      h.ctx.now = () => Date.now() + 60 * 86_400_000;
      await m.arrive(from(ADA, { to: hers, subject: 'The boiler of Bo', text: 'It leaks' }));
      const next = (await ids()).find((one) => one !== id)!;
      expect(next).toBeTruthy();
      expect(await row(next)).toMatchObject({ subject: 'The boiler of Bo' });
      expect(bos).toBeTruthy();
      await erase('address', ADA);
      expect(await row(next)).toMatchObject({ subject: 'The boiler of Bo' });
      expect(await m.messages(next)).toEqual([]);
    });

    it('leaves the reply address of who stays in the ledger, so that the same mail told again is known', async () => {
      const { id, reply: bos } = await m.begun(from(BO));
      const ada = await add(id, ADA);
      const hers = await m.replyTo(ada);
      const stranger = await m.arrive(from(ADA, { to: bos, text: 'By the address of Bo' }));
      const copy = await m.arrive(from(BO, { to: bos, headers: [`Cc: ${ADA}`] }));
      const byHers = await m.arrive(from(BO, { to: hers, text: 'Bo, by the address of Ada' }));
      const recipients = async () => Object.fromEntries((await h.ctx.db.select().from(emailInboundMail)).map((one) => [one.id, one.recipient]));
      for (const databases of [[m.emailId], [s.databaseId, m.emailId]]) {
        await erase('address', ADA, databases);
        expect(await recipients()).toMatchObject({ [stranger.id]: bos, [copy.id]: bos, ...(databases.length === 1 && { [byHers.id]: hers }) });
      }
      expect((await recipients())[byHers.id]).toMatch(/^gone-/);
      // The original of Bo's mail has it in its `To`, where it leads to nobody.
      expect([...(await tables([hers.split('@')[0]!]))]).toEqual(['object']);
    });
  });

  it('erases twenty thousand received messages at once', async () => {
    await h.ctx.db.execute(sql`
      insert into email_inbound_mail (id, email_database_id, connection_id, provider_message_id, recipient, notice, storage_key, bytes, state, received_at)
      select 'eim_many' || n, ${m.emailId}, ${m.connectionId}, 'many' || n, ${HELLO}, '{"from":"x","locator":{}}'::jsonb, 'many/' || least(n, 20000), 1, 'done', now() from generate_series(0, 20001) n`);
    const some = Array.from({ length: 20_001 }, (_, n) => `eim_many${n}`);
    await h.ctx.db.transaction((tx) => eraseMail(tx, some));
    const { rows } = await h.ctx.db.execute<{ n: number }>(sql`select count(*)::int as n from storage_purge_queue where storage_key like 'many/%'`);
    // The last original has another row, which stays.
    expect(rows[0]!.n).toBe(20_000);
    await h.ctx.db.execute(sql`delete from storage_purge_queue`);
  }, 30_000);

  it('erases somebody with twenty thousand conversations, and asks nothing with a parameter for each', async () => {
    const { id } = await whole();
    const many = 20_000;
    const copy = (table: string, set: string, where: string) => h.ctx.db.execute(sql.raw(`insert into ${table} select (jsonb_populate_record(x, ${set})).* from ${table} x, generate_series(1, ${many}) i where ${where}`));
    // As the server made the first. The generated column is left out by name.
    await copy('support_conversations', "jsonb_build_object('id', 'cnv_x' || i, 'number', 100 + i)", `x.id = '${id}'`);
    await copy('support_participants', "jsonb_build_object('id', 'prt_x' || i, 'conversation_id', 'cnv_x' || i, 'reply_hash', null)", `x.conversation_id = '${id}'`);
    await h.ctx.db.execute(sql.raw(`insert into support_entries (id, support_database_id, conversation_id, position, kind, channel, participant_id, text, created_at)
      select 'ent_x' || i, x.support_database_id, 'cnv_x' || i, 1, x.kind, x.channel, 'prt_x' || i, x.text, x.created_at from support_entries x, generate_series(1, ${many}) i where x.id = (select id from support_entries where conversation_id = '${id}' and kind = 'message' limit 1)`));
    await copy('email_messages', "jsonb_build_object('id', 'msg_x' || i, 'batch_id', null, 'batch_position', null, 'provider_message_id', null)", "x.state = 'queued'");
    await h.ctx.db.execute(sql.raw(`insert into support_emails select (jsonb_populate_record(x, jsonb_build_object('message_id', 'msg_x' || i, 'conversation_id', 'cnv_x' || i, 'participant_id', 'prt_x' || i, 'provider_message_id', null))).* from support_emails x, generate_series(1, ${many}) i where x.message_id = (select id from email_messages where state = 'queued' and id !~ '^msg_x[0-9]+$')`)); // The ID of the first is drawn, and may begin with an x.
    expect(await h.ctx.db.$count(supportEmails)).toBeGreaterThan(many);
    for (const table of ['support_conversations', 'support_participants', 'support_entries', 'support_emails', 'email_messages']) await h.ctx.db.execute(sql.raw(`analyze ${table}`));
    const asked = vi.spyOn(Client.prototype, 'query');
    const began = Date.now();
    const { databases } = await erase('address', ADA);
    const took = Date.now() - began;
    const most = (asked.mock.calls as unknown as [unknown, unknown[] | undefined][]).reduce((max, [, values]) => Math.max(max, Array.isArray(values) ? values.length : 0), 0);
    asked.mockRestore();
    console.log(`erased ${many} conversations in ${took} ms, ${most} parameters at most`);
    expect(databases[0].deleted.conversations).toBe(many + 1);
    expect(most).toBeLessThan(200);
    expect((await h.ctx.db.execute(sql`select 1 from email_messages where state = 'queued' or address is not null limit 1`)).rows).toEqual([]);
    await h.ctx.db.execute(sql`delete from storage_purge_queue`);
  }, 180_000);

  it('a block on the address becomes a hash without its note, and still holds', async () => {
    ok(await ana.call('POST', '/blocks', { kind: 'address', value: ADA, note: `Ada, ${ADA}` }));
    await m.arrive(from(ADA));
    await erase('address', ADA);
    expect(await h.ctx.db.select().from(supportBlocks)).toMatchObject([{ kind: 'address', value: expect.stringMatching(/^erased:/), note: null }]);
    await m.arrive(from(ADA));
    expect(await m.conversations()).toMatchObject([{ filteredReason: 'blocked' }]);
  });

  it('keeps neither the original nor the name of what is for somebody who is there no more', async () => {
    const { id, reply: at } = await m.begun(from(ADA));
    ok(await asAdmin(h, 'DELETE', `${s.base}/conversations/${id}`, { confirm: '1' }));
    // Claimed while the conversation was there.
    expect(await m.arrive(from(ADA, { to: at, text: `${WORD} too late` }))).toMatchObject({ state: 'done', outcome: 'nobody' });
    expect(await find([ADA, WORD, at.split('@')[0]!])).toEqual([]);
  });

  it('erases in the email database and in support at once, and in either alone', async () => {
    await whole();
    const both = [s.databaseId, m.emailId];
    const looked = (await preview('address', ADA)).databases;
    const { databases } = await erase('address', ADA, both);
    for (const { type, counts } of looked) expect(databases.find((one: { type: string }) => one.type === type).deleted, type).toEqual(counts);
    expect(await find([ADA, WORD])).toEqual([]);
    const { counted, truth } = await countersAndTruth(h.ctx, m.emailId);
    expect(counted).toEqual(truth);

    // In the email database alone, the conversation stays, and its messages name nobody.
    const { id } = await m.begun(from(ADA));
    await reply(id);
    await release();
    await erase('address', ADA, [m.emailId]);
    expect(await ids()).toEqual([id]);
    expect((await messages()).every(({ address }) => address === null)).toBe(true);
    await missedNews(h.ctx);
    await m.read(id);
  }, 60_000);

  it('exports name the files, the sender and the verdict, no reply address, and what a person wrote to others (SU-141)', async () => {
    const { id, reply: at } = await m.begun(from(ADA, { original: by(ADA, letter(WORD)) }));
    await reply(id);
    await leave();
    const bos = await m.begun(from(BO, { text: 'The words of Bo' }));
    const hers = await m.arrive(from(ADA, { to: bos.reply, text: `She says so to ${bos.reply}` }));
    expect(hers.outcome).toBe('added');
    const team = [ok(await ana.call('GET', '/export?view=all&format=json')), (await ana.call('GET', '/export?view=all&format=csv')).body];
    expect(team[0].conversations[0].entries[0]).toMatchObject({ email: { verified: true, sender: ADA }, attachments: [`${WORD}.txt`, `${WORD}.pdf`] });
    const person = ok(await ana.call('POST', '/export/person', { kind: 'address', id: ADA }));
    expect(person.conversations).toHaveLength(1);
    expect(person.conversations[0].entries[0]).toMatchObject({ kind: 'message', email: { verified: true, subject: `${WORD} subject` }, attachments: [`${WORD}.txt`, `${WORD}.pdf`] });
    expect(person.inOthers.messages).toEqual([{ conversation: 2, kind: 'message', author: null, at: expect.any(String), text: 'She says so to reply address', foldedText: null, attachments: [], email: { verified: true, subject: 'It does not start', leftOut: [] } }]);
    expect(JSON.stringify(person)).not.toContain('The words of Bo');
    for (const text of [JSON.stringify(team), JSON.stringify(person)]) for (const one of [at, bos.reply]) expect(text).not.toContain(one.split('@')[0]);
    expect(ok(await ana.call('POST', '/export/person', { kind: 'user', id: 'nobody' })).inOthers.messages).toEqual([]);
  });

  describe('beside what is under way', () => {
    const deadlocks = async () => {
      // Of this database alone; the figures of a session are sent when it is idle.
      await h.ctx.db.execute(sql`select pg_stat_clear_snapshot()`);
      return Number((await h.ctx.db.execute<{ n: string }>(sql`select deadlocks as n from pg_stat_database where datname = current_database()`)).rows[0]!.n);
    };
    /** Until `count` transactions wait for a lock. */
    const blocked = async (count = 1) => {
      for (let i = 0; i < 400; i += 1) {
        const { rows } = await h.ctx.db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
        if (rows.length >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('nothing waited');
    };

    it('mail that opens a conversation holds the ledger and asks for the row of the database: the erasure waits for it, and takes it', async () => {
      const { id } = await m.begun(from(ADA));
      const mail = await m.arrive(from(ADA, { text: `${WORD} arriving` }), false);
      const before = await deadlocks();
      let go = () => {};
      let held = () => {};
      const isHeld = new Promise<void>((resolve) => (held = resolve));
      const holder = h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select id from support_databases where id = ${s.databaseId} for no key update`);
        held();
        await new Promise<void>((resolve) => (go = resolve));
      });
      await isHeld;
      await h.ctx.db.execute(sql`update email_inbound_mail set next_attempt_at = now()`);
      const taking = takeMail(h.ctx);
      await blocked(1);
      const erasing = erase('address', ADA, [s.databaseId, m.emailId]);
      await blocked(2);
      go();
      await Promise.all([holder, taking, erasing]);
      expect(await ids()).toEqual([]);
      expect(id).toBeDefined();
      expect((await h.ctx.db.select().from(emailInboundMail).where(eq(emailInboundMail.id, mail.id)))[0]).toMatchObject({ outcome: expect.stringMatching(/erased|opened/), storageKey: null });
      expect(await find([ADA, WORD])).toEqual([]);
      expect(await deadlocks()).toBe(before);
    }, 30_000);

    it('the deletion of the project asks for the email databases before it holds anything of the ledger', async () => {
      await m.begun(from(ADA));
      let deleting: Promise<unknown> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        // As whoever deals with a mail: the email database, then its row.
        await tx.execute(sql`select id from email_databases for key share`);
        deleting = deleteProject(h.ctx, s.projectId, true);
        await blocked(1);
        expect((await tx.execute(sql`select id from email_inbound_mail order by id for update nowait`)).rows.length).toBeGreaterThan(0);
      });
      await deleting;
      expect(await h.ctx.db.$count(emailInboundMail)).toBe(0);
    });

    // What each writer takes, in its order: a mail the conversation, its row of the ledger, that of the database, then a message and its counters; a release and the news of a delivery all but two.
    const STEPS = ['the conversation', 'the conversation of somebody else', 'the ledger', 'the row of the database', 'a message', 'the counters'] as const;
    it.each(STEPS)('waits for whoever holds %s with nothing in hand that they may ask for next', async (step) => {
      const { id } = await m.begun(from(ADA));
      const bos = await m.begun(from(BO));
      await add(bos.id, ADA);
      await add(id, 'friend@example.org');
      await reply(id);
      await release();
      // To the same address, from the email database itself: it waits too, and moves the counters.
      await m.admin('POST', `/v1/email-databases/${m.emailId}/messages`, { to: ADA, content: { en: { format: 'text', subject: 'Hello', preheader: '', text: 'Your order left.' } }, sendAt: new Date(Date.now() + 86_400_000).toISOString() });
      const locks = {
        'the conversation': sql`select 1 from support_conversations where id = ${id} for update`,
        'the conversation of somebody else': sql`select 1 from support_conversations where id = ${bos.id} for update`,
        'the ledger': sql`select 1 from email_inbound_mail where email_database_id = ${m.emailId} order by id for update`,
        'the row of the database': sql`select 1 from support_databases where id = ${s.databaseId} for no key update`,
        // Of the conversation, and not to the address: nothing but the conversation leads to it.
        'a message': sql`select 1 from email_messages where address_normalized = 'friend@example.org' for update`,
        'the counters': sql`select 1 from email_counters where email_database_id = ${m.emailId} for update`,
      };
      let erasing: Promise<unknown> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        expect((await tx.execute(locks[step])).rows.length).toBeGreaterThan(0);
        erasing = erase('address', ADA, [s.databaseId, m.emailId]);
        await blocked(1);
        // Of two conversations nobody holds both.
        for (const later of STEPS.slice(Math.max(STEPS.indexOf(step) + 1, 2))) await tx.execute(sql`${locks[later]} nowait`).catch((error: unknown) => Promise.reject(new Error(`the erasure holds ${later}`, { cause: error })));
      });
      await erasing;
      expect(await ids()).toEqual([bos.id]);
      expect((await messages()).every(({ address, state }) => address === null && state !== 'queued')).toBe(true);
    });

    it('arriving mail, the release of replies, the news of the provider and erasures, all at once: none waits for another for ever, and nothing is left', async () => {
      await acknowledges();
      const people = Array.from({ length: 6 }, (_, i) => `person-${i}@example.org`);
      const bos = await m.begun(from(BO));
      const begun = [];
      for (const address of people) {
        const one = await m.begun(from(address, { text: `${WORD} ${address}` }));
        begun.push(one);
        await add(one.id, `friend-of-${address}`);
      }
      for (const address of people.slice(0, 3)) await add(bos.id, address);
      await leave();
      const before = await deadlocks();
      let over = false;
      const errors: unknown[] = [];
      const log = h.ctx.log.error;
      h.ctx.log.error = ((...args: unknown[]) => {
        // Deleted at this moment, which is what is tried here.
        if ((args[0] as { err?: { code?: string } }).err?.code !== 'conversation_not_found') errors.push(args);
      }) as never;
      const repeat = async (work: (n: number) => Promise<unknown>) => {
        for (let n = 0; !over; n += 1) await work(n).catch((error: unknown) => void errors.push(error));
      };
      const beside = [
        // Mail of everybody, erased or not: to the support address, and to the reply addresses.
        repeat(async (n) => {
          const i = n % people.length;
          await m.arrive(from(people[i]!, { to: n % 3 === 0 ? HELLO : n % 3 === 1 ? begun[i]!.reply : bos.reply, text: `${WORD} ${n}` }));
        }),
        repeat(async (n) => {
          const one = [bos, ...begun][n % (people.length + 1)]!;
          const found = (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, one.id)))[0];
          if (found) await ana.call('POST', `/conversations/${one.id}/replies`, { markdown: `Answer ${n}`, lastSeen: found.lastPosition });
          await release();
        }),
        repeat(async () => {
          await h.ctx.db.execute(sql`update email_messages set not_before = now() - interval '1 second' where id in (select id from email_messages where state = 'queued' for update skip locked)`);
          await deliver(h.ctx);
        }),
        repeat(async () => {
          const [some] = (await h.ctx.db.execute<{ id: string; address: string }>(sql`select id, address from email_messages where state = 'accepted' and address is not null order by random() limit 1`)).rows;
          if (some) await happens(event('delivered', some.id, { recipient: some.address }));
          await settleEvents(h.ctx);
          await carryNews(h.ctx);
          await missedNews(h.ctx);
        }),
      ];
      for (const address of people) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        await Promise.all([erase('address', address, people.indexOf(address) % 2 === 0 ? [s.databaseId, m.emailId] : [s.databaseId]), erase('address', `friend-of-${address}`, [m.emailId, s.databaseId])]);
      }
      over = true;
      await Promise.all(beside);
      h.ctx.log.error = log;
      expect(errors).toEqual([]);
      await h.ctx.db.execute(sql`select pg_sleep(1.1)`);
      expect(await deadlocks()).toBe(before);
      // They went on writing after they were erased, as new people. Once more, in quiet.
      for (const address of people) await erase('address', address);
      expect((await find([...people, WORD])).filter((found) => !/^email_(contacts|suppressions)/.test(found))).toEqual([]);
      expect(await ids()).toEqual([bos.id]);
      const { counted, truth } = await countersAndTruth(h.ctx, m.emailId);
      expect(counted).toEqual(truth);
    }, 120_000);
  });

  it('erases by a user ID what a backend said by its key too, and leaves the log of a key without an address', async () => {
    const opened = ok(await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations`, { from: 'person', text: `${WORD} forum`, userId: 'user-of-ada', email: ADA, name: 'Ada' }));
    await reply(opened.conversationId);
    await release();
    await erase('user', 'user-of-ada');
    expect(await find([ADA, WORD, 'user-of-ada'])).toEqual([]);
  });
});
