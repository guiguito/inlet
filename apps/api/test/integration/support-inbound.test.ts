import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { notificationDeliveries, supportConversations, supportEntries, supportParticipants } from '../../src/db/schema.js';
import { takeMail } from '../../src/services/email/inbound/mail.js';
import { changeConversation, wakeSnoozed } from '../../src/services/support/changes.js';
import { supportConsumer } from '../../src/services/support/inbound.js';
import { mergeConversation } from '../../src/services/support/merge.js';
import { releaseDueReplies, sendReply, undoReply } from '../../src/services/support/replies.js';
import { asAdmin } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { requireSupportDatabase } from '../../src/services/access.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { addMember, everyClientAnswer, message, setupSupport, type SupportSetup } from '../setup/support.js';
import { HELLO, IN, setupMail, type Letter, type MailSetup } from '../setup/support-mail.js';

/** Whose conversation a mail belongs to, and who is told of it (SU-054 to SU-058, SU-067). The rules that filter are in support-inbound-rules.test.ts. */

const LEA = 'Léa <lea@example.net>';

describe('what arrives by email', () => {
  let h: Harness;
  let s: SupportSetup;
  let m: MailSetup;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    s = await setupSupport(h);
    m = await setupMail(h, s);
  });

  const one = async (id: string) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, id)))[0]!;
  const ago = (id: string, days: number) => h.ctx.db.execute(sql`update support_conversations set solved_at = now() - make_interval(days => ${days}) where id = ${id}`);
  const client = async (path: string, secret: string) => (await s.client('GET', path, undefined, { secret })).json();
  const release = () => releaseDueReplies(h.ctx, Date.now() + 60_000);
  /** A conversation of the application whose person gave an address, answered once, and the address their email would go to. */
  const fromTheApp = async (email = 'ana@example.org') => {
    const { conversation, participantSecret } = await s.openAs({}, message('It crashes', { email }));
    const [person] = await h.ctx.db.select().from(supportParticipants).where(eq(supportParticipants.conversationId, conversation.id));
    return { id: conversation.id, secret: participantSecret!, person: person!, reply: await m.replyTo(person!.id) };
  };

  describe('which conversation (SU-056)', () => {
    it('opens one, with the tags of its address', async () => {
      const tag = await m.admin('POST', `${s.base}/tags`, { name: 'Sales', color: 'blue' });
      await m.address(`sales@${IN}`, { tagIds: [tag.id] });
      await h.ctx.db.execute(sql`update support_addresses set tag_ids = tag_ids || '{tag_gone}'`);
      expect(await m.arrive({ to: `sales@${IN}`, text: 'Nothing happens.\r\n\r\nAna' })).toMatchObject({ state: 'done', outcome: 'opened' });
      const [opened, ...others] = await m.conversations();
      expect(others).toEqual([]);
      expect(opened).toMatchObject({ source: 'email', subject: 'It does not start', state: 'new', filteredReason: null, awaitingSince: expect.any(Date) });
      expect(await m.requester(opened!.id)).toMatchObject({ email: 'ana@example.org', emailCertainty: 'verified', name: 'Ana', userId: null, deviceId: null });
      const view = await m.read(opened!.id);
      expect(view.tags.map(({ name }: { name: string }) => name)).toEqual(['Sales']);
      expect(view.entries[0]).toMatchObject({ kind: 'message', text: 'Nothing happens.\n\nAna', author: { kind: 'person', name: 'Ana' }, email: { verified: true, sender: 'ana@example.org', partOfConversation: true, automatic: false, fault: null, folded: null, leftOut: [] } });
      const listed = await m.admin('GET', `${s.base}/conversations?view=to_answer&channel=email`);
      expect(listed.conversations.map(({ id }: { id: string }) => id)).toEqual([opened!.id]);
      expect((await m.admin('GET', `${s.base}/conversations?view=to_answer&channel=app`)).conversations).toEqual([]);
      expect((await m.admin('GET', `${s.base}/addresses`)).addresses.find(({ address }: { address: string }) => address.startsWith('sales')).lastMailAt).not.toBeNull();
    });

    it('finds it by the reply address, whoever writes', async () => {
      const { id, reply } = await m.begun();
      for (const letter of [{}, { verified: false }, { from: LEA, returnPath: 'lea@example.net' }, { from: LEA, verified: false }] satisfies Letter[]) expect(await m.arrive({ ...letter, to: reply.toUpperCase(), subject: 'Something else' })).toMatchObject({ outcome: 'added' });
      expect(await m.conversations()).toHaveLength(1);
      expect(await m.messages(id)).toHaveLength(5);
      expect((await one(id)).subject).toBe('It does not start');
    });

    it('finds it by References when the sender is verified and takes part, and not otherwise', async () => {
      const { id, person } = await m.begun({ headers: ['Message-ID: <first@example.org>'] });
      await h.ctx.db.execute(sql`insert into support_emails (message_id, support_database_id, kind, conversation_id, participant_id, entry_ids, sender, subject, provider_message_id) values ('msg_1', ${s.databaseId}, 'reply', ${id}, ${person.id}, '{}', '{}', 'Re', 'ses-0102')`);
      expect(await m.arrive({ headers: ['In-Reply-To: <first@example.org>'] })).toMatchObject({ outcome: 'added' });
      expect(await m.arrive({ headers: ['In-Reply-To: <unknown@example.org>', 'References: <ses-0102@eu-west-3.amazonses.com>'] })).toMatchObject({ outcome: 'added' });
      expect(await m.messages(id)).toHaveLength(3);
      for (const letter of [{ verified: false }, { from: LEA }] satisfies Letter[]) expect(await m.arrive({ ...letter, headers: ['In-Reply-To: <first@example.org>'] })).toMatchObject({ outcome: 'opened' });
      // Whoever was taken out of it takes part no more.
      await h.ctx.db.update(supportParticipants).set({ removedAt: new Date() }).where(eq(supportParticipants.id, person.id));
      expect(await m.arrive({ headers: ['In-Reply-To: <first@example.org>'] })).toMatchObject({ outcome: 'opened' });
      expect(await m.messages(id)).toHaveLength(3);
    });

    it('never finds it by subject or number', async () => {
      const { id } = await m.begun({ subject: 'It does not start' });
      const { number } = await one(id);
      for (const letter of [{ subject: `Re: [#${number}] It does not start` }, { subject: 'Re: It does not start' }, { subject: `Re: [#${number}]`, verified: false }] satisfies Letter[]) expect(await m.arrive(letter)).toMatchObject({ outcome: 'opened' });
      expect(await m.messages(id)).toHaveLength(1);
    });

    it('a reply address of a merged conversation leads to the one that is left', async () => {
      const [first, second] = [await m.begun(), await m.begun()];
      await m.admin('POST', `${s.base}/conversations/${first.id}/merge`, { into: second.id });
      expect(await m.arrive({ to: first.reply })).toMatchObject({ outcome: 'added' });
      expect(await m.messages(second.id)).toHaveLength(3);
      expect((await h.ctx.db.select().from(supportParticipants).where(eq(supportParticipants.id, first.person.id)))[0]).toMatchObject({ mergedFrom: first.id, isRequester: false });
    });

    it('to one solved for 31 days, opens another that names it, and the next mail to that address goes there too', async () => {
      const { id, reply } = await m.begun();
      await m.set(id, 'solved');
      await ago(id, 31);
      expect(await m.arrive({ to: reply, subject: 'Another matter' })).toMatchObject({ outcome: 'opened' });
      const [, next] = await m.conversations();
      expect(next).toMatchObject({ continues: id, subject: 'Another matter', state: 'new', source: 'email' });
      expect(await m.requester(next!.id)).toMatchObject({ email: 'ana@example.org', emailCertainty: 'verified' });
      expect(await m.arrive({ to: reply })).toMatchObject({ outcome: 'added' });
      expect(await m.arrive({ to: reply, verified: false })).toMatchObject({ outcome: 'added' });
      expect(await m.conversations()).toHaveLength(2);
      expect(await m.messages(next!.id)).toHaveLength(3);
      expect(await one(id)).toMatchObject({ state: 'solved' });
      // A stranger opens no other, and is read where they wrote, by the team alone.
      expect(await m.arrive({ to: reply, from: LEA })).toMatchObject({ outcome: 'added' });
      expect(await m.conversations()).toHaveLength(2);
      expect(await m.messages(id)).toHaveLength(2);
      expect(await one(id)).toMatchObject({ state: 'open', awaitingSince: null });
    });

    it('is not led into Filtered by what somebody else wrote, and goes first where we answered', async () => {
      const { id, person } = await m.begun();
      await h.ctx.db.execute(sql`insert into support_emails (message_id, support_database_id, kind, conversation_id, participant_id, entry_ids, sender, subject, provider_message_id) values ('msg_1', ${s.databaseId}, 'reply', ${id}, ${person.id}, '{}', '{}', 'Re', 'ses-0102')`);
      // Forged under her address, with the ID of a message of hers to come.
      const trap = await m.begun({ verified: false, headers: ['Message-ID: <hers@example.org>'] });
      expect(await m.arrive({ headers: ['In-Reply-To: <hers@example.org>'] })).toMatchObject({ outcome: 'opened' });
      const own = await m.begun({ headers: ['Message-ID: <own@example.org>'] });
      expect(await m.arrive({ headers: ['In-Reply-To: <own@example.org>', 'References: <ses-0102@eu-west-3.amazonses.com>'] })).toMatchObject({ outcome: 'added' });
      expect(await m.messages(id)).toHaveLength(2);
      await m.admin('POST', `${s.base}/conversations/${own.id}/spam`);
      expect(await m.arrive({ headers: ['In-Reply-To: <own@example.org>'] })).toMatchObject({ outcome: 'opened' });
      expect(await m.messages(trap.id)).toHaveLength(1);
    });

    it('keeps both addresses of one person in the conversation that goes on', async () => {
      const both = [await m.begun(), await m.begun({ from: 'Ana <ana@work.example>' })] as const;
      for (const { person } of both) await h.ctx.db.execute(sql`update support_participants set user_id = 'u1', user_id_verified = true where id = ${person.id}`);
      await m.admin('POST', `${s.base}/conversations/${both[1].id}/merge`, { into: both[0].id });
      await m.set(both[0].id, 'solved');
      await ago(both[0].id, 31);
      expect(await m.arrive({ to: both[0].reply })).toMatchObject({ outcome: 'opened' });
      const next = (await m.conversations()).at(-1)!;
      expect(await m.arrive({ to: both[1].reply, from: 'ana@work.example' })).toMatchObject({ outcome: 'added' });
      expect((await m.read(next.id)).entries.findLast(({ kind }: any) => kind === 'message').email).toMatchObject({ sender: 'ana@work.example', partOfConversation: true, shownToPerson: true });
    });

    it('goes on in another when one is full, and puts in Filtered what may open none', async () => {
      const { id, reply } = await m.begun();
      const { limits } = h.ctx.env;
      const before = limits.supportEntriesMax;
      limits.supportEntriesMax = 4;
      try {
        expect(await m.arrive({ to: reply, from: LEA })).toMatchObject({ outcome: 'added' });
        // Half of the room is the most that others take.
        expect(await m.arrive({ to: reply, from: LEA, text: 'Again' })).toMatchObject({ outcome: 'filtered' });
        expect(await m.arrive({ to: reply })).toMatchObject({ outcome: 'added' });
        expect(await m.arrive({ to: reply })).toMatchObject({ outcome: 'added' });
        expect(await m.arrive({ to: reply })).toMatchObject({ outcome: 'opened' });
      } finally {
        limits.supportEntriesMax = before;
      }
      expect((await m.conversations()).map(({ continues, filteredReason }) => [continues, filteredReason])).toEqual([[null, null], [id, 'conversation_full'], [id, null]]);
    });

    it('takes a message to two of our addresses once in a conversation', async () => {
      const { id, reply } = await m.begun();
      const first = await m.arrive({ to: reply });
      expect(await m.arrive({ to: HELLO, as: first.messageId, verified: false })).toMatchObject({ outcome: 'same_message' });
      // The other way round: the support address is dealt with first.
      const other = await m.arrive({ to: HELLO, verified: false }, false);
      const last = await m.arrive({ to: reply, as: other.messageId, verified: false });
      expect(last).toMatchObject({ outcome: 'added' });
      expect(await m.conversations()).toHaveLength(1);
      expect(await m.messages(id)).toHaveLength(3);
    });
  });

  describe('who wrote (SU-055, SU-057, SU-058)', () => {
    it('marks one who is not part of it, and one who is not verified', async () => {
      const { id, reply } = await m.begun();
      await m.arrive({ to: reply, from: LEA, returnPath: 'lea@example.net' });
      await m.arrive({ to: reply, verified: false });
      await m.arrive({ to: reply, original: Buffer.from('From: ana@example.org\r\nFrom: lea@example.net\r\nSubject: Two\r\n\r\nWho am I?') });
      const { entries } = await m.read(id);
      const mails = entries.filter(({ kind }: { kind: string }) => kind === 'message').slice(1);
      expect(mails.map(({ author, email }: any) => [author.kind, author.name, email.sender, email.partOfConversation, email.verified])).toEqual([
        ['person', 'lea@example.net', 'lea@example.net', false, true],
        ['person', 'Ana', 'ana@example.org', true, false],
        ['person', 'Ana', 'ana@example.org', true, false],
      ]);
      // Nobody joined, and nobody's address changed.
      expect((await h.ctx.db.select().from(supportParticipants)).map(({ email }) => email)).toEqual(['ana@example.org']);
    });

    it('shows Cc and adds nobody', async () => {
      const { id, reply } = await m.begun();
      await m.arrive({ to: reply, headers: [`Cc: Bo <Bo@example.org>, ${reply}, bo@example.org`] });
      expect((await m.read(id)).entries.at(-1).email.cc).toEqual(['bo@example.org']);
      expect(await h.ctx.db.$count(supportParticipants)).toBe(1);
    });

    it('a stranger opens it for the team, and wakes nothing and starts no wait', async () => {
      const { id, reply } = await m.begun();
      await h.ctx.db.execute(sql`insert into slack_notifications (feedback_database_id, enabled, webhook_url) values (${s.databaseId}, true, 'x')`);
      for (const state of ['waiting', 'solved'] as const) {
        await m.set(id, state);
        if (state === 'waiting') await m.admin('PATCH', `${s.base}/conversations/${id}`, { snooze: { untilReply: true } });
        const { snoozedUntilReply, awaitingSince, lastPersonAt, lastClientPosition } = await one(id);
        await m.arrive({ to: reply, from: LEA, text: 'I am their colleague' });
        expect(await one(id)).toMatchObject({ state: 'open', snoozedUntilReply, awaitingSince, lastPersonAt, lastClientPosition });
        const { entries } = await m.read(id);
        // Neither Inlet nor the person did it.
        expect(entries.at(-1)).toMatchObject({ author: { kind: 'person', id: null, name: 'lea@example.net' }, activity: { kind: 'state_changed', details: { from: state, to: 'open', cause: 'unseen_message', sender: 'lea@example.net', verified: true, partOfConversation: false } } });
        await m.admin('PATCH', `${s.base}/conversations/${id}`, { snooze: null });
      }
      expect((await h.ctx.db.select().from(notificationDeliveries)).map(({ kind }) => kind)).toEqual(['support_person_replied']);
    });

    it('lists and pages in To answer what a stranger opened, after those who wait', async () => {
      const waits = await m.begun();
      const opened: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const { id, reply } = await m.begun();
        await m.set(id, 'solved');
        await m.arrive({ to: reply, from: LEA });
        opened.push(id);
      }
      const seen: string[] = [];
      for (let cursor = ''; ; ) {
        const page = await m.admin('GET', `${s.base}/conversations?view=to_answer&limit=1${cursor}`);
        expect(page.counts.to_answer).toBe(4);
        seen.push(...page.conversations.map(({ id }: { id: string }) => id));
        if (!page.nextCursor) break;
        cursor = `&cursor=${encodeURIComponent(page.nextCursor)}`;
      }
      expect(seen[0]).toBe(waits.id);
      expect(seen.slice(1).sort()).toEqual(opened.sort());
    });

    it('says of an unproven message who sent it, in the list, in the timeline and nowhere that the person did', async () => {
      const { id, reply } = await m.begun();
      await m.admin('PATCH', `${s.base}/conversations/${id}`, { state: 'waiting', snooze: { untilReply: true } });
      await m.arrive({ to: reply, verified: false, text: 'Forged' });
      const { entries, lastMessage } = await m.read(id);
      expect(lastMessage).toEqual({ kind: 'message', line: 'Forged', leaving: false, email: { verified: false, sender: 'ana@example.org', partOfConversation: true } });
      for (const kind of ['snooze_ended', 'state_changed']) expect(entries.findLast(({ activity }: any) => activity?.kind === kind)).toMatchObject({ author: { id: null, name: 'ana@example.org' }, activity: { details: { verified: false, sender: 'ana@example.org' } } });
      await m.arrive({ to: reply, from: LEA, text: 'Of Léa' });
      expect((await m.read(id)).lastMessage).toMatchObject({ line: 'Of Léa', email: { sender: 'lea@example.net', partOfConversation: false } });
    });

    it('one who takes part reopens it and ends the snooze, verified or not', async () => {
      for (const verified of [true, false]) {
        const { id, reply } = await m.begun();
        await m.set(id, 'waiting');
        await m.admin('PATCH', `${s.base}/conversations/${id}`, { snooze: { untilReply: true } });
        await m.arrive({ to: reply, verified });
        expect(await one(id)).toMatchObject({ state: 'open', snoozedUntilReply: false, awaitingSince: expect.any(Date) });
        await m.set(id, 'solved');
        await m.arrive({ to: reply, verified });
        expect(await one(id)).toMatchObject({ state: 'open', timesReopened: 1, awaitingSince: expect.any(Date) });
      }
    });

    it('takes an address for proven once its holder wrote from it, and not where somebody typed it in the application', async () => {
      const mailed = await m.begun({ verified: false });
      expect(mailed.person.emailCertainty).toBe('claimed');
      await m.arrive({ to: mailed.reply });
      expect((await m.requester(mailed.id)).emailCertainty).toBe('verified');
      const typed = await fromTheApp();
      await m.arrive({ to: typed.reply });
      expect(await m.requester(typed.id)).toMatchObject({ emailCertainty: 'claimed' });
      // Nor in the conversation that goes on, where it is of whom a merge left beside the person.
      const into = (await s.openAs({ secret: typed.secret }, message('Another', { email: 'other@example.org' }))).conversation.id;
      await m.admin('POST', `${s.base}/conversations/${typed.id}/merge`, { into });
      await m.set(into, 'solved');
      await ago(into, 31);
      expect(await m.arrive({ to: typed.reply })).toMatchObject({ outcome: 'opened' });
      expect(await m.arrive({ to: typed.reply })).toMatchObject({ outcome: 'added' });
      expect(await h.ctx.db.$count(supportParticipants, sql`email = 'ana@example.org' and email_certainty = 'verified' and conversation_id <> ${mailed.id}`)).toBe(0);
      // It would show what Ana wrote to whoever typed her address.
      const refused = await asAdmin(h, 'POST', `${s.base}/conversations/${mailed.id}/merge`, { into });
      expect(refused.json().error.code).toBe('merge_refused');
      expect((await m.arrive({ to: mailed.reply, from: LEA })).outcome).toBe('added');
      expect((await m.requester(mailed.id)).email).toBe('ana@example.org');
    });

    it('joins by an address verified on both, and whoever read either in the application reads the one that is left', async () => {
      const token = await s.token('u1', { email: 'ana@example.org' });
      const { conversation } = await s.openAs({ token });
      const person = await m.requester(conversation.id);
      expect(person.emailCertainty).toBe('vouched');
      await m.arrive({ to: await m.replyTo(person.id) });
      // It is not taken back by the next message under a token.
      await s.client('POST', `/conversations/${conversation.id}/messages`, message('More'), { token });
      expect((await m.requester(conversation.id)).emailCertainty).toBe('verified');
      const mailed = await m.begun();
      await m.arrive({ to: mailed.reply, from: LEA, text: 'SECRET of Léa' });
      await m.admin('POST', `${s.base}/conversations/${conversation.id}/merge`, { into: mailed.id, personMayReadAll: true });
      const read = await s.client('GET', `/conversations/${conversation.id}`, undefined, { token });
      expect(read.json().entries).toHaveLength(4);
      expect(read.body).not.toContain('SECRET');
    });
  });

  describe('what the application shows (SU-039)', () => {
    it('only what its person sent, verified, through every route', async () => {
      const { id, secret, reply } = await fromTheApp();
      await m.admin('POST', `${s.base}/conversations/${id}/replies`, { markdown: 'Which version?', lastSeen: 1 });
      await h.ctx.db.execute(sql`update support_entries set leaves_at = now() - interval '1 minute' where kind = 'reply'`);
      await releaseDueReplies(h.ctx, Date.now() + 60_000);

      const list = await client('/conversations', secret);
      const read = await client(`/conversations/${id}`, secret);
      expect(list.conversations[0]).toMatchObject({ state: 'answered', unread: 1 });
      const hidden = ['HIDDEN-stranger', 'HIDDEN-forged', 'HIDDEN-robot', 'HIDDEN-spam', 'lea@example.net', 'not be read', 'is not here'];
      const strange: Letter[] = [
        { from: LEA, text: 'HIDDEN-stranger', subject: 'HIDDEN-stranger' },
        { verified: false, text: 'HIDDEN-forged', subject: 'HIDDEN-forged' },
        { text: 'HIDDEN-robot', headers: ['Auto-Submitted: auto-replied'] },
        { text: 'HIDDEN-spam', spam: true },
        { original: Buffer.from('From: ana@example.org\r\nContent-Type: text/plain; charset=x-nobody\r\n\r\n\xff\xfe\xfd', 'latin1') },
        { lost: { from: 'ana@example.org', subject: 'HIDDEN-stranger' } },
      ];
      for (const letter of strange) await m.arrive({ ...letter, to: reply });
      expect(await m.messages(id)).toHaveLength(7);
      // The team has it to answer, and the application is not told of that either.
      expect(await one(id)).toMatchObject({ state: 'open', lastClientPosition: 2 });
      expect(await client('/conversations', secret)).toEqual(list);
      expect(await client(`/conversations/${id}`, secret)).toEqual(read);
      expect(await client(`/conversations?cursor=${list.cursor}`, secret)).toMatchObject({ notModified: true });
      expect(await client(`/conversations/${id}?cursor=${read.cursor}`, secret)).toMatchObject({ notModified: true });

      await m.arrive({ to: reply, text: 'Version 2, from my mailbox' });
      const after = await client(`/conversations/${id}?cursor=${read.cursor}`, secret);
      expect(after.entries).toMatchObject([{ kind: 'message', text: 'Version 2, from my mailbox', author: null, messageId: null }]);
      expect(after.conversation).toMatchObject({ state: 'open', lastEntry: { text: 'Version 2, from my mailbox' } });

      const answers = (await everyClientAnswer(s, { secret }, id)).join('\n');
      for (const word of hidden) expect(answers).not.toContain(word);
    });

    describe.each([['a forger', { verified: false }], ['a stranger', { from: LEA }]] as [string, Letter][])('nothing of the state that %s caused', (_, letter) => {
      type Talk = Awaited<ReturnType<typeof fromTheApp>>;
      const told = async ({ id, secret }: Pick<Talk, 'id' | 'secret'>) => (await client(`/conversations/${id}`, secret)).conversation.state as string;
      const send = async (id: string, then: 'wait' | 'solve' | 'open') => m.admin('POST', `${s.base}/conversations/${id}/replies`, { markdown: 'Yes', then, lastSeen: (await m.read(id)).entries.at(-1).position });
      const undo = (id: string, entryId: string) => m.admin('POST', `${s.base}/conversations/${id}/replies/${entryId}/undo`);

      it('beside a reply that opens it', async () => {
        for (const back of [true, false]) {
          const talk = await fromTheApp();
          await m.set(talk.id, 'waiting');
          const sent = await send(talk.id, 'open');
          await m.arrive({ ...letter, to: talk.reply });
          expect(await told(talk)).toBe('answered');
          if (back) await undo(talk.id, sent.id);
          else await release();
          expect((await one(talk.id)).state).toBe('open');
          expect(await told(talk)).toBe(back ? 'answered' : 'open');
        }
        // The mail first.
        const talk = await fromTheApp();
        await m.set(talk.id, 'waiting');
        await m.arrive({ ...letter, to: talk.reply });
        await send(talk.id, 'open');
        expect(await told(talk)).toBe('answered');
        await release();
        expect(await told(talk)).toBe('open');
      });

      it('after a reply that solved it is taken back', async () => {
        const talk = await fromTheApp();
        const sent = await send(talk.id, 'solve');
        await m.arrive({ ...letter, to: talk.reply });
        expect(await told(talk)).toBe('open');
        await undo(talk.id, sent.id);
        expect(await told(talk)).toBe('open');
      });

      it('after a reply to a solved one is taken back', async () => {
        const talk = await fromTheApp();
        await m.set(talk.id, 'solved');
        const sent = await send(talk.id, 'wait');
        await m.arrive({ ...letter, to: talk.reply });
        expect(await told(talk)).toBe('solved');
        await undo(talk.id, sent.id);
        expect((await one(talk.id)).state).toBe('open');
        expect(await told(talk)).toBe('solved');
      });

      it('in a new one, before a reply on its way has left', async () => {
        const mid = async (then: 'wait' | 'solve', act: (talk: Talk) => Promise<unknown>) => {
          const talk = await fromTheApp();
          await send(talk.id, then);
          await m.arrive({ ...letter, to: talk.reply });
          await act(talk);
          await release();
          return told(talk);
        };
        expect(await mid('solve', ({ id, secret }) => s.client('POST', `/conversations/${id}/messages`, message('Wait'), { secret }))).toBe('open');
        const [{ id: admin }] = (await h.ctx.db.execute<{ id: string }>(sql`select id from users limit 1`)).rows as [{ id: string }];
        expect(await mid('wait', ({ id }) => m.admin('PATCH', `${s.base}/conversations/${id}`, { assigneeId: admin }))).toBe('answered');
        expect(await mid('wait', async ({ id, secret }) => {
          const other = (await s.openAs({ secret }, message('Another'))).conversation.id;
          await m.set(other, 'solved');
          await m.admin('POST', `${s.base}/conversations/${other}/merge`, { into: id });
        })).toBe('answered');
      });

      it('nor where the person’s own next mail goes, once it is closed', async () => {
        for (const goesOn of [false, true]) {
          const { id, reply } = await m.begun();
          await m.set(id, 'solved');
          await ago(id, 31);
          if (goesOn) expect(await m.arrive({ to: reply })).toMatchObject({ outcome: 'opened' });
          await m.arrive({ ...letter, to: reply, from: LEA });
          expect((await one(id)).state).toBe('open');
          expect(await m.arrive({ to: reply })).toMatchObject({ outcome: goesOn ? 'added' : 'opened' });
          expect(await m.messages(id)).toHaveLength(2);
          expect(await m.messages((await m.conversations()).at(-1)!.id)).toHaveLength(goesOn ? 2 : 1);
        }
      });

      it('once a snooze of the team is over', async () => {
        const talk = await fromTheApp();
        await m.set(talk.id, 'solved');
        await m.arrive({ ...letter, to: talk.reply });
        await m.admin('PATCH', `${s.base}/conversations/${talk.id}`, { snooze: { until: new Date(Date.now() + 60_000).toISOString() } });
        await wakeSnoozed(h.ctx, Date.now() + 120_000);
        expect(await one(talk.id)).toMatchObject({ state: 'open', snoozedUntil: null });
        expect(await told(talk)).toBe('solved');
      });

      it('through a merge, whichever it came to', async () => {
        for (const toTarget of [true, false]) {
          const talk = await fromTheApp();
          const other = (await s.openAs({ secret: talk.secret }, message('Another'))).conversation.id;
          for (const id of [talk.id, other]) await m.set(id, 'solved');
          await m.arrive({ ...letter, to: talk.reply });
          const [from, into] = toTarget ? [other, talk.id] : [talk.id, other];
          await m.admin('POST', `${s.base}/conversations/${from}/merge`, { into });
          expect((await one(into)).state).toBe('open');
          expect(await told({ id: into, secret: talk.secret })).toBe('solved');
        }
      });
    });

    // Found what reading did not: of two conversations that live the same, one also receives what the person did not send.
    it('is told the same with and without them, whatever else happens', async () => {
      let seed = 20261228;
      const random = (n: number) => (seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0 && ((seed ^ (seed >>> 13)) >>> 0) % n;
      const team = await addMember(h, s, 'ana', 'admin');
      const access = await requireSupportDatabase(h.ctx.db, team.principal, s.databaseId, 'creator');
      const change = (id: string, patch: Parameters<typeof changeConversation>[4]) => changeConversation(h.ctx, access, team.principal, id, patch);
      for (let n = 0; n < 60; n += 1) {
        const { id: plain, secret } = await fromTheApp();
        const other = (await s.openAs({ secret }, message('It crashes'))).conversation.id;
        const reply = await m.replyTo((await m.requester(other)).id);
        const both = [plain, other];
        const each = async (work: (id: string) => Promise<unknown>) => { for (const id of both) await work(id); };
        const last = async (id: string) => (await m.entries(id)).at(-1)!.position;
        const sent: string[][] = [];
        const done: string[] = [];
        for (let step = 0; step < 5; step += 1) {
          const what = random(8);
          if (what <= 1) {
            const then = (['wait', 'solve', 'open'] as const)[random(3)]!;
            const pair: string[] = [];
            await each(async (id) => pair.push((await sendReply(h.ctx, access, team.principal, id, { markdown: 'Yes', attachmentIds: [], then, assign: true, lastSeen: await last(id) })).id));
            sent.push(pair);
            done.push(`reply and ${then}`);
          } else if (what === 2 && sent.length > 0) {
            const [pair] = sent.splice(random(sent.length), 1);
            for (const [i, id] of both.entries()) await undoReply(h.ctx, access, team.principal, id, pair![i]!);
            done.push('taken back');
          } else if (what === 3) {
            await release();
            sent.length = 0;
            done.push('left');
          } else if (what === 4) {
            const state = (['open', 'waiting', 'solved'] as const)[random(3)]!;
            await each((id) => change(id, { state }));
            done.push(state);
          } else if (what === 5) {
            await each((id) => change(id, { assigneeId: team.id }));
            done.push('assigned');
          } else if (what === 6) {
            await each((id) => s.client('POST', `/conversations/${id}/messages`, message('More'), { secret }));
            done.push('they wrote');
          } else if (what === 7) {
            const state = (['waiting', 'solved'] as const)[random(2)]!;
            await each(async (id) => {
              const from = (await s.openAs({ secret }, message('Another'))).conversation.id;
              await change(from, { state });
              await mergeConversation(h.ctx, access, team.principal, from, id);
            });
            done.push(`merged, ${state}`);
          }
          if (random(2) === 0) {
            const stranger = random(2) === 0;
            await m.arrive({ to: reply, ...(stranger ? { from: LEA } : { verified: false }) });
            done.push(stranger ? '(a stranger)' : '(a forger)');
          }
          const { conversations } = await client('/conversations', secret);
          const states = both.map((id) => conversations.find((row: { id: string }) => row.id === id).state);
          expect(states[1], `${n}: ${done.join(', ')}`).toBe(states[0]);
        }
        await release();
      }
    }, 60_000);

    it('shows no empty message for a mail without text', async () => {
      const { id, secret, reply } = await fromTheApp();
      const before = await client(`/conversations/${id}`, secret);
      await m.arrive({ to: reply, text: ' ' });
      expect(await client(`/conversations/${id}`, secret)).toEqual(before);
      expect(await m.messages(id)).toHaveLength(2);
      const file = await m.admin('POST', `${s.base}/export/person`, { kind: 'address', id: 'ana@example.org' });
      expect(file.claimed[0].unproven.messages).toEqual([]);
    });

    it('is open for them once they write themselves, and stays closed for them what a forger reopened', async () => {
      const { id, secret, reply } = await fromTheApp();
      await m.set(id, 'solved');
      await m.arrive({ to: reply, verified: false });
      expect((await one(id)).state).toBe('open');
      expect((await client(`/conversations/${id}`, secret)).conversation).toMatchObject({ state: 'solved', writable: true });
      const sent = await s.client('POST', `/conversations/${id}/messages`, message('Still broken'), { secret });
      expect(sent.json().conversation).toMatchObject({ id, state: 'open' });
    });

    it('shows no conversation, and no subject, that somebody else opened in their name', async () => {
      const { id, secret, reply } = await fromTheApp();
      await m.set(id, 'solved');
      await ago(id, 31);
      expect(await m.arrive({ to: reply, verified: false, subject: 'HIDDEN' })).toMatchObject({ outcome: 'opened' });
      expect((await client('/conversations', secret)).conversations).toHaveLength(1);
      const [, next] = await m.conversations();
      expect(next!.subject).toBe('It crashes');
    });

    it('hides it from the export of the person too', async () => {
      const { id, reply } = await fromTheApp();
      await m.arrive({ to: reply, from: LEA, text: 'WORDS of Léa' });
      await m.arrive({ to: reply, verified: false, text: 'WORDS unproven' });
      await m.arrive({ to: reply, text: 'WORDS of Ana\r\n\r\nSent from my iPhone' });
      const file = await m.admin('POST', `${s.base}/export/person`, { kind: 'address', id: 'ana@example.org' });
      const [held] = file.claimed;
      expect(held.id).toBe(id);
      expect(held.entries.map(({ text }: { text: string }) => text)).toEqual(['It crashes', 'WORDS of Ana']);
      expect(held.entries.map(({ foldedText }: { foldedText: string | null }) => foldedText)).toEqual([null, 'Sent from my iPhone']);
      expect(held.unproven.messages.map(({ text }: { text: string }) => text)).toEqual(['WORDS unproven']);
      expect(JSON.stringify(file)).not.toContain('Léa');
      expect(JSON.stringify(file)).not.toContain('lea@');
    });
  });

  describe('what is kept', () => {
    it('removes reply addresses from text, subject, name and quoted text', async () => {
      const { id, reply } = await m.begun();
      const local = reply.split('@')[0]!;
      await m.arrive({ from: `"${reply}" <ana@example.org>`, subject: `About ${reply}`, text: `See ${reply}\r\n\r\nOn Mon, 28 Dec 2026, Harbour <${reply}> wrote:\r\n> write to ${reply}` });
      await m.arrive({ to: reply, text: `Me again ${reply}` });
      const all = JSON.stringify([await m.conversations(), await h.ctx.db.select().from(supportEntries), await h.ctx.db.select({ name: supportParticipants.name }).from(supportParticipants)]);
      expect(all.toLowerCase()).not.toContain(local);
      const [, other] = await m.conversations();
      expect(other!.subject).toBe('About reply address');
      expect((await m.messages(other!.id))[0]).toMatchObject({ text: 'See reply address', foldedText: expect.stringContaining('write to reply address') });
      expect(await m.messages(id)).toHaveLength(2);
    });

    it('folds what is quoted, and not what is forwarded', async () => {
      const quote = 'My answer\r\n\r\nFrom: Bo <bo@example.org>\r\nSent: Monday\r\nTo: Ana\r\nSubject: The original\r\n\r\nWhat Bo wrote';
      const plain = await m.begun({ text: quote });
      expect((await m.messages(plain.id))[0]).toMatchObject({ text: 'My answer', foldedText: expect.stringContaining('What Bo wrote') });
      for (const mark of ['FW', 'Fwd', 'TR', 'WG', 'RV']) {
        const { id } = await m.begun({ subject: `${mark}: The original`, text: quote });
        expect((await m.messages(id))[0]).toMatchObject({ text: expect.stringContaining('What Bo wrote'), foldedText: null });
      }
    });

    it('cuts what is too long, and says so', async () => {
      const b = 'x';
      const { id } = await m.begun({
        original: Buffer.from([
          'From: Ana <ana@example.org>', `Subject: ${'long '.repeat(200)}`, `Message-ID: <${'i'.repeat(5_000)}@example.org>`, `Content-Type: multipart/mixed; boundary=${b}`, '',
          `--${b}`, 'Content-Type: text/plain; charset=utf-8', '', 'word '.repeat(30_000), `--${b}`, 'Content-Type: application/pdf', 'Content-Disposition: attachment; filename="invoice.pdf"', '', 'pdf', `--${b}--`,
        ].join('\r\n')),
      });
      const [entry] = await m.messages(id);
      expect(entry!.text).toHaveLength(20_000);
      expect(entry!.foldedText).toHaveLength(50_000);
      expect(entry).toMatchObject({ emailMessageId: null, leftOut: [{ name: 'The end of the text', reason: 'too_long' }] });
      expect((await one(id)).subject.length).toBeLessThanOrEqual(200);
    });

    it('stores what is cut inside a character, and an ID longer than an index takes', async () => {
      const b = 'x';
      const long = `${'a'.repeat(199)}😀.pdf`;
      expect(await m.arrive({
        original: Buffer.from([
          `From: "${'n'.repeat(99)}😀" <ana@example.org>`, `Subject: ${'s'.repeat(199)}😀`, `Message-ID: <${'漢'.repeat(990)}>`, `References: <${'漢'.repeat(990)}>`, `Content-Type: multipart/mixed; boundary=${b}`, '',
          `--${b}`, 'Content-Type: text/plain; charset=utf-8', '', `${'t'.repeat(19_999)}😀${'f'.repeat(49_997)}😀 end`, `--${b}`, 'Content-Type: application/pdf', `Content-Disposition: attachment; filename="${long}"`, '', 'pdf', `--${b}--`,
        ].join('\r\n')),
      })).toMatchObject({ outcome: 'opened' });
      const [opened] = await m.conversations();
      const [entry] = await m.messages(opened!.id);
      expect(entry!.emailMessageId).toBeNull();
      const [file] = (await m.read(opened!.id)).entries[0].attachments;
      expect(file.name).toBe(`${'a'.repeat(196)}.pdf`);
      expect(JSON.stringify([opened, entry, file, (await m.requester(opened!.id)).name])).not.toMatch(/\uFFFD|\\ud83d/i);
    });

    it('keeps what cannot be read, as an entry that says so', async () => {
      const broken = Buffer.from('From: ana@example.org\r\nContent-Type: text/plain; charset=x-nobody\r\n\r\n\xff\xfe\xfd', 'latin1');
      expect(await m.arrive({ original: broken })).toMatchObject({ outcome: 'opened' });
      const [opened] = await m.conversations();
      expect(opened).toMatchObject({ subject: 'A message that could not be read' });
      expect((await m.messages(opened!.id))[0]).toMatchObject({ mailFault: 'unreadable', verdict: 'not_verified', inboundId: expect.any(String), text: expect.stringContaining('could not be read') });
    });

    it('puts what was lost in the conversation its recipient names, or in Filtered', async () => {
      const { id, reply } = await m.begun();
      expect(await m.arrive({ to: reply, lost: { from: 'Ana <ana@example.org>', subject: 'My answer' } })).toMatchObject({ state: 'failed' });
      expect((await m.messages(id)).at(-1)!.text).not.toContain('My answer');
      expect((await m.read(id)).entries.findLast(({ kind }: any) => kind === 'message').email).toMatchObject({ fault: 'lost', subject: 'My answer' });
      expect(await m.arrive({ lost: { from: null, subject: null }, returnPath: null })).toMatchObject({ state: 'failed' });
      const [, other] = await m.conversations();
      expect(other).toMatchObject({ filteredReason: 'lost', subject: 'A message that was lost' });
      // Not ours: left alone, for whoever it is of.
      await supportConsumer.lost(h.ctx, { id: 'eim_other', emailDatabaseId: m.emailId, recipient: `news@${IN}`, returnPath: null, receivedAt: new Date(), from: null, subject: null, stored: false }, { code: 'gone', message: 'Gone.' });
      expect(await m.conversations()).toHaveLength(2);
    });

    it('makes one entry of one mail, however often it is told, and none of one that waits no more', async () => {
      const mail = await m.arrive();
      await h.ctx.db.execute(sql`update email_inbound_mail set state = 'fetched', next_attempt_at = now() where id = ${mail.id}`);
      await Promise.all([takeMail(h.ctx), takeMail(h.ctx)]);
      expect(await h.ctx.db.$count(supportEntries)).toBe(1);
      const late = await m.arrive({}, false);
      await h.ctx.db.execute(sql`update email_inbound_mail set state = 'done' where id = ${late.id}`);
      const given = { id: late.id, emailDatabaseId: m.emailId, recipient: HELLO, returnPath: null, verified: true, verdicts: { spam: 'pass', virus: 'pass', spf: 'pass', dkim: 'pass', dmarc: 'pass' } as const, original: Buffer.alloc(0), read: null, storageKey: 'x', receivedAt: new Date() };
      expect(await supportConsumer.take(h.ctx, given)).toMatchObject({ outcome: 'over' });
      expect(await h.ctx.db.$count(supportConversations)).toBe(1);
    });

    it('leaves the mail waiting when it fails, and nothing half written', async () => {
      await h.ctx.db.execute(sql`alter table support_entries add constraint no_room check (text is distinct from 'boom')`);
      try {
        expect(await m.arrive({ text: 'boom' })).toMatchObject({ state: 'fetched', outcome: null, problem: expect.any(String) });
        expect(await m.conversations()).toEqual([]);
      } finally {
        await h.ctx.db.execute(sql`alter table support_entries drop constraint no_room`);
      }
      await h.ctx.db.execute(sql`update email_inbound_mail set next_attempt_at = now()`);
      await takeMail(h.ctx);
      expect(await m.conversations()).toHaveLength(1);
    });

    it('says in the conversation that its email channel is closed', async () => {
      const { id, reply } = await m.begun();
      await m.admin('DELETE', `${s.base}/channel`);
      expect(await m.arrive({ to: reply })).toMatchObject({ outcome: 'added' });
      expect((await m.entries(id)).map(({ kind, activityKind }) => activityKind ?? kind)).toEqual(['message', 'message', 'channel_closed']);
      // Its address is gone, and is nobody's.
      expect(await m.arrive()).toMatchObject({ outcome: 'nobody' });
      expect(await m.conversations()).toHaveLength(1);
    });

    it('opens nothing for the test of an address', async () => {
      await m.admin('POST', `${s.base}/addresses/${m.addressId}/test`);
      const { rows } = await h.ctx.db.execute<{ token: string }>(sql`select test_token as token from support_addresses where id = ${m.addressId}`);
      expect(await m.arrive({ subject: `Test of ${HELLO} (${rows[0]!.token})` })).toMatchObject({ outcome: 'test' });
      expect(await m.conversations()).toEqual([]);
      expect((await m.admin('GET', `${s.base}/addresses`)).addresses[0].test.receivedAt).not.toBeNull();
    });
  });

  it('is taken along by a claim, what a mail opened in the person’s name too', async () => {
    const { id, secret, reply } = await fromTheApp();
    await m.set(id, 'solved');
    await ago(id, 31);
    await m.arrive({ to: reply });
    const token = await s.token('u1');
    const list = (await s.client('GET', '/conversations', undefined, { secret, token })).json();
    expect(list.conversations).toHaveLength(2);
  });
});
