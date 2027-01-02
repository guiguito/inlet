import { Writable } from 'node:stream';
import { and, eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { emailStreamAssignments, supportAttachments, supportConversations, supportDeliveries, supportDevices, supportEntries, supportParticipants } from '../../src/db/schema.js';
import { registerContentSource } from '../../src/services/email/outgoing.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { supportSource } from '../../src/services/support/support-mail.js';
import { errorCode, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { docx, PDF, PROGRAM } from '../setup/files.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { png } from '../setup/images.js';
import { deliver, messagesOf } from '../setup/mail.js';
import { addMember, message, setupSupport, type Member, type Proof, type SupportSetup } from '../setup/support.js';
import { HELLO, setupMail, type MailSetup } from '../setup/support-mail.js';

/** Who takes part in a conversation, and what of it each may read (SU-017, SU-032, SU-058, SU-065, SU-073, SU-074, SU-081). */

const LEA = 'lea@example.net';

describe('who takes part', () => {
  let h: Harness;
  let s: SupportSetup;
  let m: MailSetup;
  let ana: Member;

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

  type Answer = Awaited<ReturnType<Member['call']>>;
  const ok = (answer: Answer) => {
    if (answer.statusCode >= 300) throw new Error(`${answer.statusCode} ${answer.body}`);
    return answer.body === '' ? null : answer.json();
  };
  const row = async (id: string) => (await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, id)))[0]!;
  const reply = async (id: string, markdown = 'It is fixed', over: object = {}, by: Member = ana) => by.call('POST', `/conversations/${id}/replies`, { markdown, lastSeen: (await row(id)).lastPosition, ...over });
  const release = () => releaseDueReplies(h.ctx, Date.now() + 11_000);
  const leave = async () => {
    await release();
    await h.ctx.db.execute(sql`update email_messages set not_before = now() - interval '1 second' where state = 'queued'`);
    await deliver(h.ctx);
  };
  const replied = async (id: string, markdown?: string) => {
    ok(await reply(id, markdown));
    await leave();
  };
  const add = (id: string, email: string, by: Member = ana) => by.call('POST', `/conversations/${id}/participants`, { email });
  const added = async (id: string, email = LEA): Promise<string> => ok(await add(id, email)).id;
  const remove = (id: string, participantId: string) => ana.call('DELETE', `/conversations/${id}/participants/${participantId}`);
  const change = (id: string, participantId: string, email: string) => ana.call('PATCH', `/conversations/${id}/participants/${participantId}`, { email });
  const attach = (id: string, userId: string, over: object = { personMayReadAll: true }) => ana.call('POST', `/conversations/${id}/attach`, { userId, ...over });
  const merge = (from: string, into: string, over: object = {}) => ana.call('POST', `/conversations/${from}/merge`, { into, ...over });
  const letters = () => m.fake.accepted.map(({ to, text }) => [to.address, text.split('\n').at(-1)]);
  const activities = async (id: string) => (await m.entries(id)).flatMap(({ activityKind, details, userId }) => (activityKind ? [{ kind: activityKind, details, userId }] : []));
  const read = (id: string, proof: Proof) => s.client('GET', `/conversations/${id}`, undefined, proof);
  const listed = async (proof: Proof) => (await s.client('GET', '/conversations', undefined, proof)).json().conversations.map(({ id }: { id: string }) => id);
  const inApp = async (over: object = {}) => {
    const { conversation, participantSecret } = await s.openAs({}, message('It crashes', over));
    return { id: conversation.id, proof: { secret: participantSecret! } };
  };

  describe('added by a member (SU-058)', () => {
    it('receives the replies sent from then on, in a message and at a reply address of their own, and nothing earlier', async () => {
      const { id } = await m.begun({ text: 'SECRET of Ana' });
      await replied(id, 'one');
      // On its way when Léa is added.
      ok(await reply(id, 'two'));
      const lea = await added(id);
      await leave();
      await replied(id, 'three');
      expect(letters().toSorted()).toEqual([['ana@example.org', 'one'], ['ana@example.org', 'three'], ['ana@example.org', 'two'], [LEA, 'three']]);
      const [hers] = m.fake.accepted.filter(({ to }) => to.address === LEA);
      // Whole words: the random letters of a reply address spell anything one day.
      expect(JSON.stringify(hers).replaceAll('\\n', ' ')).not.toMatch(/SECRET|ana@example|\b(one|two)\b/);
      expect(hers!.replyTo).not.toBe(m.fake.accepted.find(({ to }) => to.address === 'ana@example.org')!.replyTo);
      expect((await m.read(id)).participants).toEqual([
        expect.objectContaining({ email: 'ana@example.org', isRequester: true, addedAt: null, addedByUserId: null, removedAt: null }),
        { id: lea, isRequester: false, name: null, email: LEA, emailCertainty: 'claimed', givenByMember: true, addedByUserId: ana.id, addedAt: expect.any(String), removedAt: null, merged: false },
      ]);
      expect(await activities(id)).toContainEqual({ kind: 'participant_added', details: { participantId: lea }, userId: ana.id });
      // The address is said from its one place, which an erasure empties.
      expect((await m.read(id)).entries.find(({ activity }: any) => activity?.kind === 'participant_added').activity.details).toEqual({ participantId: lea, address: LEA });
      // What she answers opens it for the team, and no application shows it.
      await m.set(id, 'waiting');
      expect(await m.arrive({ to: hers!.replyTo!, from: LEA, text: 'From Léa' })).toMatchObject({ outcome: 'added' });
      expect((await m.messages(id)).at(-1)).toMatchObject({ participantId: lea, clientPosition: null });
      expect((await row(id)).state).toBe('open');
    });

    it('ten at most, each once, and never by an email that names them', async () => {
      const { id, person } = await m.begun({ headers: [`Cc: ${LEA}`] });
      expect((await m.read(id)).participants).toHaveLength(1);
      const lea = await added(id);
      // Pressed twice, or written otherwise.
      expect(await added(id, 'LEA@Example.net')).toBe(lea);
      expect(errorCode(await add(id, 'ANA@example.org'))).toBe('validation_failed');
      for (let i = 1; i < 10; i += 1) await added(id, `p${i}@example.net`);
      expect(errorCode(await add(id, 'p10@example.net'))).toBe('support_limit_reached');
      ok(await remove(id, lea));
      await added(id, 'p10@example.net');
      expect(errorCode(await remove(id, person.id))).toBe('validation_failed');
      expect(errorCode(await remove(id, 'prt_none'))).toBe('not_found');
      // Two at once, for the last place.
      const other = await m.begun();
      for (let i = 1; i < 10; i += 1) await added(other.id, `p${i}@example.net`);
      const answers = await Promise.all(['a', 'b', 'c'].map((name) => add(other.id, `${name}@example.net`)));
      expect(answers.map(({ statusCode }) => statusCode).toSorted()).toEqual([201, 409, 409]);
    });

    it('is no address of Inlet’s, and needs email to be linked', async () => {
      const { id, reply: to } = await m.begun();
      for (const address of [to, HELLO, 'nobody']) expect(errorCode(await add(id, address)), address).toBe('validation_failed');
      await m.admin('DELETE', `${s.base}/channel`);
      expect(errorCode(await add(id, LEA))).toBe('recipient_unreachable');
    });

    it('receives nothing once removed, not even what waits; what they send is added, and marked', async () => {
      const { id } = await m.begun();
      const lea = await added(id);
      await replied(id, 'one');
      const to = m.fake.accepted.find((one) => one.to.address === LEA)!.replyTo!;
      // One in the queue, and one in its ten seconds.
      ok(await reply(id, 'two'));
      await release();
      ok(await reply(id, 'three'));
      ok(await remove(id, lea));
      ok(await remove(id, lea));
      await leave();
      await replied(id, 'four');
      expect(letters().filter(([address]) => address === LEA)).toEqual([[LEA, 'one']]);
      expect(await h.ctx.db.select({ state: supportDeliveries.state, reason: supportDeliveries.reason }).from(supportDeliveries).where(and(eq(supportDeliveries.participantId, lea), sql`${supportDeliveries.state} <> 'sent'`, sql`${supportDeliveries.messageId} is null`))).toEqual([
        { state: 'canceled', reason: 'participant_removed' },
        { state: 'canceled', reason: 'participant_removed' },
      ]);
      expect(await m.arrive({ to, from: LEA, text: 'Still here' })).toMatchObject({ outcome: 'added' });
      expect((await m.messages(id)).at(-1)).toMatchObject({ participantId: null, senderAddress: LEA, clientPosition: null });
      expect((await m.read(id)).lastMessage).toMatchObject({ line: 'Still here', email: { sender: LEA, partOfConversation: false } });
      expect((await activities(id)).filter(({ kind }) => kind === 'participant_removed')).toEqual([{ kind: 'participant_removed', details: { participantId: lea }, userId: ana.id }]);
      // Added again, they begin anew.
      expect(await added(id)).not.toBe(lea);
      await replied(id, 'five');
      expect(letters().filter(([address]) => address === LEA)).toEqual([[LEA, 'one'], [LEA, 'five']]);
    });

    it('receives nothing once removed, when email could not leave at that moment either', async () => {
      const { id } = await m.begun();
      const lea = await added(id);
      ok(await reply(id, 'one'));
      await release();
      const ofReplies = and(eq(emailStreamAssignments.emailDatabaseId, m.emailId), eq(emailStreamAssignments.stream, 'transactional'));
      const [assignment] = await h.ctx.db.delete(emailStreamAssignments).where(ofReplies).returning();
      ok(await remove(id, lea));
      expect((await messagesOf(h.ctx, m.emailId)).find(({ address }) => address === LEA)).toMatchObject({ state: 'canceled', stateReason: 'address_changed' });
      await release();
      await h.ctx.db.insert(emailStreamAssignments).values(assignment!);
      // What could not be queued is looked at again half a minute later.
      await releaseDueReplies(h.ctx, Date.now() + 60_000);
      await deliver(h.ctx);
      expect(letters()).toEqual([['ana@example.org', 'one']]);
    });

    it('is told by a line of its own that the team writes, where the conversation did not begin by email', async () => {
      const { id } = await inApp({ email: 'bo@example.net', subject: 'Cheap pills' });
      await added(id);
      await replied(id);
      const line = (address: string) => m.fake.accepted.find(({ to }) => to.address === address)!.text;
      expect(line(LEA)).toMatch(/^This is a message from Support\./);
      expect(line('bo@example.net')).toMatch(/^This is an answer to your message to Support\./);
      expect(JSON.stringify(m.fake.accepted)).not.toContain('pills');
      const about = (address: string) => m.fake.accepted.filter(({ to }) => to.address === address).map(({ subject }) => subject);
      expect([about(LEA), about('bo@example.net')]).toEqual([['A message from Support'], ['Your message to Support']]);
      // Once she has answered, she knows what it is about.
      await m.arrive({ to: m.fake.accepted.find(({ to }) => to.address === LEA)!.replyTo!, from: LEA });
      await replied(id, 'Again');
      expect(about(LEA)).toEqual(['A message from Support', 'Re: Cheap pills']);
    });

    it('is written to once after a merge, from whichever of the two they come', async () => {
      const token = await s.token('u1', { email: 'bo@example.net' });
      const [from, into] = [(await s.openAs({ token })).conversation.id, (await s.openAs({ token })).conversation.id];
      for (const id of [from, into]) await added(id);
      ok(await merge(from, into));
      await replied(into, 'one');
      expect(letters().toSorted()).toEqual([['bo@example.net', 'one'], [LEA, 'one']]);
    });

    it('is one of the conversation after a merge that brings them twice, with what they wrote and what waits, and leaves it at once', async () => {
      const token = await s.token('u1');
      const [from, into] = [(await s.openAs({ token })).conversation.id, (await s.openAs({ token })).conversation.id];
      const [first, second] = [await added(from), await added(into, 'LEA@example.net')];
      ok(await reply(from, 'waits'));
      await release();
      const to = await m.replyTo(first);
      await m.arrive({ to, from: LEA, text: 'From Léa' });
      ok(await merge(from, into));
      expect((await m.read(into)).participants.filter(({ isRequester, removedAt }: any) => !isRequester && removedAt === null)).toMatchObject([{ id: second, merged: false }]);
      expect((await m.messages(into)).find(({ text }) => text === 'From Léa')).toMatchObject({ participantId: second });
      await leave();
      expect(letters().map(([to, text]) => [to!.toLowerCase(), text])).toEqual([[LEA, 'waits']]);
      // Her other reply address is hers still.
      await m.arrive({ to, from: LEA, text: 'Again' });
      expect((await m.messages(into)).at(-1)).toMatchObject({ text: 'Again', participantId: second });
      ok(await reply(into, 'late'));
      await release();
      ok(await remove(into, second));
      await replied(into, 'later');
      expect(letters().map(([to, text]) => [to!.toLowerCase(), text])).toEqual([[LEA, 'waits']]);
      await m.arrive({ to, from: LEA, text: 'Still here' });
      expect((await m.messages(into)).at(-1)).toMatchObject({ text: 'Still here', participantId: null });
    });

    it('is not somebody who is blocked, nor is the address of the person', async () => {
      const { id, person } = await m.begun();
      ok(await ana.call('POST', '/blocks', { kind: 'address', value: LEA }));
      ok(await ana.call('POST', '/blocks', { kind: 'domain', value: 'corp.example' }));
      for (const address of [LEA, 'bo@corp.example']) {
        const refused = await add(id, address);
        expect([errorCode(refused), refused.json().error.message]).toEqual(['support_blocked', expect.stringContaining('Lift the block first')]);
        expect(errorCode(await change(id, person.id, address))).toBe('support_blocked');
      }
    });

    it('is told apart in the export: when they were added and removed, and who a merge left', async () => {
      const token = await s.token('u1', { email: 'bo@example.net' });
      const [from, into] = [(await s.openAs({ token })).conversation.id, (await s.openAs({ token })).conversation.id];
      ok(await remove(into, await added(into)));
      ok(await merge(from, into));
      const { conversations } = (await ana.call('GET', '/export?format=json')).json();
      const [person, ...others] = conversations[0].participants;
      expect(person).toMatchObject({ isRequester: true, merged: false, addedAt: null, removedAt: null });
      expect(others).toHaveLength(2);
      expect(others).toEqual(expect.arrayContaining([expect.objectContaining({ email: LEA, merged: false, addedAt: expect.any(String), removedAt: expect.any(String) }), expect.objectContaining({ email: 'bo@example.net', merged: true, addedAt: null, removedAt: null })]));
    });

    it('is nobody the context panel or another page takes for the person', async () => {
      const { id } = await m.begun({ from: `Léa <${LEA}>`, returnPath: LEA });
      const other = await m.begun();
      await added(other.id);
      const part = ok(await ana.call('GET', `/conversations/${id}/context/conversations`));
      expect(part.items).toEqual([]);
      const found = await withKey(h.app, s.secretKey, 'POST', `/v1/projects/${s.projectId}/support-conversations/find`, { addresses: [LEA] });
      expect(found.json().items.map((one: { id: string }) => one.id)).toEqual([id]);
    });
  });

  describe('the address of the person (SU-065)', () => {
    it('is a member’s to change: what waits follows it, and nothing leaves to the old one', async () => {
      const { id, person, reply: to } = await m.begun();
      ok(await reply(id, 'one'));
      await release();
      ok(await reply(id, 'two'));
      ok(await change(id, person.id, 'new@example.org'));
      await leave();
      expect(m.fake.accepted.map(({ to: { address }, text }) => [address, text])).toEqual([['new@example.org', 'one\n\ntwo']]);
      expect((await m.read(id)).participants).toMatchObject([{ email: 'new@example.org', emailCertainty: 'claimed', givenByMember: true }]);
      expect(await activities(id)).toContainEqual({ kind: 'address_changed', details: { participantId: person.id }, userId: ana.id });
      // The same again is no change.
      ok(await change(id, person.id, 'New@example.org'));
      expect((await activities(id)).filter(({ kind }) => kind === 'address_changed')).toHaveLength(1);
      // Who had it is not part of it any more, and who has it proves it by writing.
      await m.arrive({ to, text: 'From the old one' });
      expect((await m.messages(id)).at(-1)).toMatchObject({ participantId: null });
      await m.arrive({ to, from: 'new@example.org' });
      expect(await m.requester(id)).toMatchObject({ id: person.id, emailCertainty: 'verified' });
    });

    it('goes before one that is vouched for or proven, and stays when their application gives another', async () => {
      const token = await s.token('u1', { email: 'vouched@example.org' });
      const from = (await s.openAs({ token })).conversation.id;
      const into = (await s.openAs({ token: await s.token('u1') })).conversation.id;
      const { id: person } = await m.requester(into);
      ok(await change(into, person, 'given@example.org'));
      ok(await merge(from, into));
      const address = async (id: string) => ok(await ana.call('GET', `/conversations/${id}/reach`)).participants[0].email.address;
      expect(await address(into)).toBe('given@example.org');
      expect((await s.client('POST', `/conversations/${into}/messages`, message('More'), { token })).statusCode).toBe(201);
      expect(await address(into)).toBe('given@example.org');
      // Also in the conversation that goes on from it.
      await m.set(into, 'solved');
      await h.ctx.db.execute(sql`update support_conversations set solved_at = now() - interval '31 days' where id = ${into}`);
      const next = (await s.client('POST', `/conversations/${into}/messages`, message('Again'), { token })).json().conversation.id;
      expect(next).not.toBe(into);
      expect(await address(next)).toBe('given@example.org');
    });

    it('is not one of somebody else there, nor changed for whom a member added', async () => {
      const { id, person } = await m.begun();
      const lea = await added(id);
      expect(errorCode(await change(id, person.id, LEA))).toBe('validation_failed');
      expect(errorCode(await change(id, lea, 'x@example.net'))).toBe('validation_failed');
      expect(errorCode(await change(id, person.id, HELLO))).toBe('validation_failed');
      expect(errorCode(await change(id, 'prt_none', 'x@example.net'))).toBe('not_found');
    });
  });

  describe('attached to a user ID (SU-032)', () => {
    it('is read by that user from then on, and by the device that had it no more', async () => {
      const token = await s.token('u1');
      await s.openAs({ token });
      const { id, proof } = await inApp();
      const other = (await s.openAs(proof, message('Another'))).conversation.id;
      // Remembered answers of both.
      expect(await listed(proof)).toEqual([other, id]);
      expect(await listed({ token })).toHaveLength(1);
      const cursor = (await read(id, proof)).json().cursor;

      expect(errorCode(await attach(id, 'u1', {}))).toBe('confirmation_mismatch');
      expect((await read(id, proof)).statusCode).toBe(200);
      ok(await attach(id, 'u1'));
      expect(await listed({ token })).toContain(id);
      const seen = (await read(id, { token })).json();
      // As their own, or an application that keeps what it sent would show it twice.
      expect(seen.entries).toMatchObject([{ text: 'It crashes', messageId: expect.any(String) }]);
      expect(await listed(proof)).toEqual([other]);
      expect((await s.client('GET', `/conversations/${id}?cursor=${cursor}`, undefined, proof)).statusCode).toBe(404);
      expect((await s.client('POST', `/conversations/${id}/messages`, message(), proof)).statusCode).toBe(404);
      expect(await activities(id)).toEqual([{ kind: 'attached', details: {}, userId: ana.id }]);
      expect(await m.requester(id)).toMatchObject({ userId: 'u1', userIdVerified: true, deviceId: null });
      // Again, nothing changes. The device goes on with what is its own, and is claimed by whoever signs in on it.
      ok(await attach(id, 'u1', {}));
      expect(await activities(id)).toHaveLength(1);
      const zoe = await s.token('zoe');
      expect(await listed({ ...proof, token: zoe })).toEqual([other]);
      expect(await listed({ token })).toContain(id);
    });

    it('lets them read what the person wrote by email and the replies, and nothing unproven or of the others', async () => {
      const token = await s.token('u1');
      await s.openAs({ token });
      const { id, reply: to } = await m.begun({ text: 'Mine' });
      await added(id);
      await replied(id, 'The answer');
      const hers = m.fake.accepted.find((one) => one.to.address === LEA)!.replyTo!;
      await m.arrive({ to: hers, from: LEA, text: 'HIDDEN added' });
      await m.arrive({ to, from: 'x@example.com', text: 'HIDDEN stranger' });
      await m.arrive({ to, verified: false, text: 'HIDDEN forged' });
      ok(await ana.call('POST', `/conversations/${id}/notes`, { markdown: 'HIDDEN note' }));
      expect(await listed({ token })).not.toContain(id);
      ok(await attach(id, 'u1'));
      const seen = await read(id, { token });
      expect(seen.json().entries.map(({ text }: { text: string }) => text)).toEqual(['Mine', 'The answer']);
      expect(seen.body).not.toMatch(/HIDDEN|example\.net/);
    });

    it('takes a proven user ID alone: not one that is claimed, that a member typed, or of another project', async () => {
      const { id } = await m.begun();
      await inApp({ userId: 'claimed' });
      ok(await ana.call('POST', '/conversations', { from: 'team', userId: 'typed', subject: 'Hello', markdown: 'Hello' }));
      await release();
      const other = await setupSupport(h);
      await other.openAs({ token: await other.token('elsewhere') });
      for (const userId of ['claimed', 'typed', 'elsewhere', 'nobody']) expect(errorCode(await attach(id, userId)), userId).toBe('validation_failed');
      // Once they have written there under a token, it is.
      const typed = { token: await s.token('typed') };
      expect((await s.client('POST', `/conversations/${(await listed(typed))[0]}/messages`, message(), typed)).statusCode).toBe(201);
      ok(await attach(id, 'typed'));
      // One that a backend gave.
      const mine = await m.begun({ from: 'Bo <bo@example.net>' });
      expect((await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations`, { from: 'person', text: 'x', userId: 'given' })).statusCode).toBe(201);
      ok(await attach(mine.id, 'given'));
      // It is that one's by now, who would lose it.
      expect(errorCode(await attach(mine.id, 'typed'))).toBe('validation_failed');
    });

    it('takes no ID that a conversation has only because it goes on from another', async () => {
      const { id } = await m.begun();
      const opened = ok(await ana.call('POST', '/conversations', { from: 'team', userId: 'typed', subject: 'Hello', markdown: 'Hello' })).conversationId;
      await release();
      await m.set(opened, 'solved');
      await h.ctx.db.execute(sql`update support_conversations set solved_at = now() - interval '31 days' where id = ${opened}`);
      const next = ok(await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations/${opened}/messages`, { text: 'x' })).conversationId;
      expect(await m.requester(next)).toMatchObject({ userId: 'typed', userIdVerified: true });
      expect(errorCode(await attach(id, 'typed'))).toBe('validation_failed');
      // One that a key opened to is what the key gave.
      await m.admin('PATCH', s.base, { keyReplies: true, keyReplyName: 'Bot' });
      ok(await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations`, { from: 'team', userId: 'by-key', subject: 'x', markdown: 'x' }));
      ok(await attach(id, 'by-key'));
    });

    it('shows no subject that the person is not shown to have written, and the warning says which they will see', async () => {
      const token = await s.token('u1');
      await s.openAs({ token });
      const subject = async (id: string) => (await read(id, { token })).json().conversation.subject;
      // Forged, then their own.
      const forged = await m.begun({ verified: false, subject: 'FORGED words', text: 'x' });
      await m.arrive({ to: forged.reply, subject: 'Mine', text: 'y' });
      const warned = await attach(forged.id, 'u1', {});
      expect(warned.json().error.message).toContain('“Mine”');
      expect((await row(forged.id)).subject).toBe('FORGED words');
      ok(await attach(forged.id, 'u1'));
      expect(await subject(forged.id)).toBe('Mine');
      expect(await activities(forged.id)).toContainEqual({ kind: 'subject_changed', details: { from: 'FORGED words', to: 'Mine' }, userId: ana.id });
      // Nothing of theirs is shown but the reply.
      const alone = await m.begun({ verified: false, subject: 'FORGED words' });
      await replied(alone.id);
      ok(await attach(alone.id, 'u1'));
      expect(await subject(alone.id)).toBe('A message from Support');
      // What they wrote themselves stays, and so does what a member chose.
      const own = await m.begun({ subject: 'Mine too' });
      ok(await attach(own.id, 'u1'));
      expect(await subject(own.id)).toBe('Mine too');
      const chosen = await m.begun({ verified: false, subject: 'FORGED words' });
      ok(await ana.call('PATCH', `/conversations/${chosen.id}`, { subject: 'Chosen' }));
      await replied(chosen.id);
      ok(await attach(chosen.id, 'u1'));
      expect(await subject(chosen.id)).toBe('Chosen');
    });

    it('takes the block of the device along to the user ID, as a claim does, and says so', async () => {
      const token = await s.token('u1');
      const theirs = (await s.openAs({ token })).conversation.id;
      const { id, proof } = await inApp();
      const other = (await s.openAs(proof, message('Another'))).conversation.id;
      const { deviceId } = await m.requester(id);
      ok(await ana.call('POST', '/blocks', { kind: 'device', value: deviceId, note: 'Insults' }));
      expect((await attach(id, 'u1', {})).json().error.message).toMatch(/blocked/);
      ok(await attach(id, 'u1'));
      expect(errorCode(await s.client('POST', `/conversations/${theirs}/messages`, message(), { token }))).toBe('support_blocked');
      // The device keeps what is its own, and its block.
      expect(errorCode(await s.client('POST', `/conversations/${other}/messages`, message(), proof))).toBe('support_blocked');
      expect(ok(await ana.call('GET', '/blocks'))).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'user', value: 'u1', note: 'Insults' }), expect.objectContaining({ kind: 'device' })]));
      expect(JSON.stringify(ok(await ana.call('GET', '/activity')))).toContain('was attached to a user ID, who is blocked now');
      // Blocked already, nothing is added.
      const again = await inApp();
      ok(await ana.call('POST', '/blocks', { kind: 'device', value: (await m.requester(again.id)).deviceId }));
      ok(await attach(again.id, 'u1'));
      expect(ok(await ana.call('GET', '/blocks'))).toHaveLength(3);
    });

    it('takes one that signed in on a device, wherever in the project', async () => {
      const { id } = await m.begun();
      const { proof } = await inApp();
      const token = await s.token('u5');
      await listed({ ...proof, token });
      await h.ctx.db.execute(sql`delete from support_conversations where source = 'app'`);
      expect(await h.ctx.db.$count(supportDevices, eq(supportDevices.userId, 'u5'))).toBe(1);
      ok(await attach(id, 'u5'));
    });

    it('waits for what the device is writing, and one of two that meet finds it gone', async () => {
      await s.openAs({ token: await s.token('u1') });
      for (let i = 0; i < 4; i += 1) {
        const { id, proof } = await inApp();
        const zoe = await s.token(`zoe${i}`);
        const [attached, claimed] = await Promise.all([attach(id, 'u1'), s.client('GET', '/conversations', undefined, { ...proof, token: zoe })]);
        expect(claimed.statusCode, claimed.body).toBe(200);
        expect([204, 400]).toContain(attached.statusCode);
        expect((await m.requester(id)).userId).toBe(attached.statusCode === 204 ? 'u1' : `zoe${i}`);
      }
    });
  });

  describe('a merge by an address (SU-017)', () => {
    it('is asked for again where somebody would read what they could not, and refused where one side only claims it', async () => {
      const token = await s.token('u1', { email: 'ana@example.org' });
      const app = (await s.openAs({ token })).conversation.id;
      const mailed = await m.begun();
      // Vouched on one side: not proven.
      expect(errorCode(await merge(mailed.id, app, { personMayReadAll: true }))).toBe('merge_refused');
      await m.arrive({ to: await m.replyTo((await m.requester(app)).id) });
      for (const [from, into] of [[mailed.id, app], [app, mailed.id]] as const) expect(errorCode(await merge(from, into))).toBe('confirmation_mismatch');
      expect(await listed({ token })).toEqual([app]);
      ok(await merge(mailed.id, app, { personMayReadAll: true }));
      expect((await read(app, { token })).json().entries).toHaveLength(3);
      // Neither is read in an application: nothing to warn of.
      const [one, two] = [await m.begun(), await m.begun()];
      ok(await merge(one.id, two.id));
    });

    it('warns that a member changed an address, and shows no subject that a stranger wrote', async () => {
      const token = await s.token('u1', { email: 'ana@example.org' });
      const app = (await s.openAs({ token })).conversation.id;
      await m.arrive({ to: await m.replyTo((await m.requester(app)).id) });
      const plain = await m.begun({ verified: false, subject: 'FORGED words' });
      await m.arrive({ to: plain.reply, subject: 'Mine' });
      const warned = await merge(app, plain.id);
      expect(warned.json().error.message).toContain('“Mine”');
      expect(warned.json().error.message).not.toMatch(/member/);
      const changed = await m.begun({ from: 'Bo <bo@example.net>', returnPath: 'bo@example.net' });
      ok(await change(changed.id, changed.person.id, 'ana@example.org'));
      await m.arrive({ to: changed.reply });
      const both = await merge(changed.id, app);
      expect([errorCode(both), both.json().error.message]).toEqual(['confirmation_mismatch', expect.stringMatching(/a member gave or changed the address/i)]);
      ok(await merge(app, plain.id, { personMayReadAll: true }));
      expect((await read(plain.id, { token })).json().conversation.subject).toBe('Mine');
    });
  });

  describe('opened to an address (SU-073)', () => {
    const start = (over: object = {}, headers: Record<string, string> = {}) => ana.call('POST', '/conversations', { from: 'team', email: 'zoe@example.org', subject: 'Your invoice', markdown: 'Here it is', ...over }, headers);

    it('is one email under the subject the team gave, and what they answer comes back', async () => {
      const { conversationId: id } = ok(await start({}, { 'idempotency-key': 'one' }));
      expect(ok(await start({}, { 'idempotency-key': 'one' })).conversationId).toBe(id);
      expect(await m.requester(id)).toMatchObject({ email: 'zoe@example.org', emailCertainty: 'claimed', userId: null });
      await leave();
      expect(m.fake.accepted).toMatchObject([{ to: { address: 'zoe@example.org' }, subject: 'Your invoice', text: expect.stringMatching(/^This is a message from Support\..*\n\nHere it is$/) }]);
      expect(await m.arrive({ to: m.fake.accepted[0]!.replyTo!, from: 'Zoe <zoe@example.org>', text: 'Thanks' })).toMatchObject({ outcome: 'added' });
      expect(await row(id)).toMatchObject({ source: 'team', state: 'open' });
      expect((await m.requester(id)).emailCertainty).toBe('verified');
      await replied(id, 'Again');
      expect(m.fake.accepted.at(-1)).toMatchObject({ subject: 'Re: Your invoice', text: 'Again' });
    });

    it('goes when it is taken back, and nothing was sent', async () => {
      const { conversationId: id, entryId } = ok(await start());
      ok(await ana.call('POST', `/conversations/${id}/replies/${entryId}/undo`));
      await leave();
      expect(m.fake.accepted).toEqual([]);
      expect(await h.ctx.db.$count(supportConversations)).toBe(0);
    });

    it('is refused where nothing can reach them, and opens nothing', async () => {
      await m.admin('POST', `/v1/email-databases/${m.emailId}/suppressions`, { address: 'zoe@example.org' });
      expect(errorCode(await start())).toBe('recipient_suppressed');
      expect(errorCode(await start({ email: HELLO }))).toBe('validation_failed');
      ok(await ana.call('POST', '/blocks', { kind: 'domain', value: 'corp.example' }));
      ok(await ana.call('POST', '/blocks', { kind: 'user', value: 'u9' }));
      for (const over of [{ email: 'bo@corp.example' }, { email: undefined, userId: 'u9' }]) {
        const refused = await start(over);
        expect([errorCode(refused), refused.json().error.message]).toEqual(['support_blocked', expect.stringContaining('Lift the block first')]);
      }
      expect(errorCode(await withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations`, { from: 'team', email: 'bo@example.net', subject: 'x', markdown: 'x' }))).toBe('key_replies_disabled');
      await m.admin('DELETE', `${s.base}/channel`);
      expect(errorCode(await start({ email: 'bo@example.net' }))).toBe('recipient_unreachable');
      expect(await h.ctx.db.$count(supportConversations)).toBe(0);
      // A user ID needs no email.
      ok(await start({ email: undefined, userId: 'u1' }));
    });
  });

  describe('an address that a key gives (SU-074)', () => {
    const behalf = (path: string, body: object) => withKey(h.app, s.secretKey, 'POST', `${s.base}/conversations${path}`, body);

    it('is vouched, and replies reach it at once', async () => {
      const { conversationId: id } = ok(await behalf('', { from: 'person', text: 'From the forum', email: 'zoe@example.org' }));
      expect(await m.requester(id)).toMatchObject({ email: 'zoe@example.org', emailCertainty: 'vouched' });
      await replied(id);
      expect(letters()).toEqual([['zoe@example.org', 'It is fixed']]);
    });

    it('is refused when it is blocked, itself or its domain', async () => {
      const { conversationId: id } = ok(await behalf('', { from: 'person', text: 'x', email: 'zoe@corp.example' }));
      ok(await ana.call('POST', '/blocks', { kind: 'address', value: 'zoe@example.org' }));
      ok(await ana.call('POST', '/blocks', { kind: 'domain', value: 'corp.example' }));
      for (const email of ['Zoe@example.org', 'bo@corp.example']) expect(errorCode(await behalf('', { from: 'person', text: 'x', email }))).toBe('support_blocked');
      expect(errorCode(await behalf(`/${id}/messages`, { text: 'x' }))).toBe('support_blocked');
    });

    it('is of somebody outside', async () => {
      const { reply: to } = await m.begun();
      for (const email of [HELLO, to]) expect(errorCode(await behalf('', { from: 'person', text: 'x', email }))).toBe('validation_failed');
    });
  });

  describe('files of a reply (SU-081)', () => {
    const upload = async (file: Buffer, name: string, type = 'application/octet-stream') => {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(file)], { type }), name);
      const sent = new Response(form);
      return withKey(h.app, s.secretKey, 'POST', `${s.base}/uploads`, Buffer.from(await sent.arrayBuffer()), { 'content-type': sent.headers.get('content-type')! });
    };
    /** Its uploads are the key's: they are made this member's. */
    const uploaded = async (file: Buffer, name: string): Promise<{ id: string; type: string }> => {
      const one = ok(await upload(file, name));
      await h.ctx.db.update(supportAttachments).set({ ownerKey: `m:${ana.id}` }).where(eq(supportAttachments.id, one.id));
      return one;
    };

    it('are of any kind to who can be written to by email, by the type of their bytes', async () => {
      const { id } = await m.begun();
      const files = [await uploaded(PDF, 'in/voice.pdf'), await uploaded(docx(), 'letter.pdf'), await uploaded(await png(), 'shot.png'), await uploaded(Buffer.from([0, 1, 2, 3]), 'data.bin')];
      expect(files).toMatchObject([{ name: 'voice.pdf', type: 'application/pdf', width: null }, { type: expect.stringContaining('wordprocessingml') }, { type: 'image/webp', width: expect.any(Number) }, { type: null }]);
      ok(await reply(id, 'See', { attachmentIds: files.map((one) => one.id) }));
      await leave();
      expect(m.fake.accepted[0]!.attachments.map(({ filename, contentType }) => [filename, contentType])).toEqual([
        ['voice.pdf', 'application/pdf'], ['letter.pdf', expect.stringContaining('wordprocessingml')], ['shot.webp', 'image/webp'], ['data.bin', 'application/octet-stream'],
      ]);
      expect(Buffer.from(m.fake.accepted[0]!.attachments[0]!.content)).toEqual(PDF);
      // Eleven are too many, whatever they are.
      expect(errorCode(await reply(id, 'See', { attachmentIds: Array.from({ length: 11 }, (_, i) => `sat_${i}`) }))).toBe('validation_failed');
    });

    it('are images alone where the application alone shows it, whoever else is written to', async () => {
      const { id } = await inApp();
      await added(id);
      const pdf = await uploaded(PDF, 'a.pdf');
      const refused = await reply(id, 'See', { attachmentIds: [pdf.id] });
      expect(errorCode(refused)).toBe('validation_failed');
      expect(refused.json().error.details[0].path).toBe('attachmentIds');
      ok(await reply(id, 'See', { attachmentIds: [(await uploaded(await png(), 'a.png')).id] }));
      // With an address of theirs it may leave by email too, and one that is suppressed is none.
      const both = await inApp({ email: 'bo@example.net' });
      ok(await reply(both.id, 'See', { attachmentIds: [pdf.id] }));
      await release();
      const [shown] = (await read(both.id, both.proof)).json().entries.at(-1).attachments;
      expect(shown).toMatchObject({ id: pdf.id, type: 'application/pdf', width: null });
      const got = await s.client('GET', `/attachments/${pdf.id}`, undefined, both.proof);
      expect([got.statusCode, got.headers['content-type'], got.headers['content-disposition']]).toEqual([200, 'application/octet-stream', expect.stringMatching(/^attachment/)]);
      await m.admin('POST', `/v1/email-databases/${m.emailId}/suppressions`, { address: 'bo@example.net' });
      expect(errorCode(await reply(both.id, 'See', { attachmentIds: [(await uploaded(PDF, 'b.pdf')).id] }))).toBe('validation_failed');
    });

    it('are of any kind too where the person has no application, whoever of them can be written to', async () => {
      const { id } = await m.begun();
      await added(id);
      await m.admin('POST', `/v1/email-databases/${m.emailId}/suppressions`, { address: 'ana@example.org' });
      ok(await reply(id, 'See', { attachmentIds: [(await uploaded(PDF, 'a.pdf')).id] }));
      await leave();
      expect(m.fake.accepted.map(({ to, attachments }) => [to.address, attachments.length])).toEqual([[LEA, 1]]);
    });

    it('are no programs, and weigh 10,000,000 bytes in all', async () => {
      for (const [file, name] of [[PROGRAM, 'a.txt'], [Buffer.from('x'), 'a.exe']] as const) expect(errorCode(await upload(file, name)), name).toBe('validation_failed');
      expect(errorCode(await upload(Buffer.alloc(0), 'a.txt'))).toBe('validation_failed');
      expect(await h.ctx.db.$count(supportAttachments)).toBe(0);
      const { id } = await m.begun();
      const half = Buffer.alloc(5_000_001, 'a');
      const ids = [(await uploaded(half, 'a.txt')).id, (await uploaded(half, 'b.txt')).id];
      expect(errorCode(await reply(id, 'See', { attachmentIds: ids }))).toBe('validation_failed');
      expect(await h.ctx.db.$count(supportEntries, eq(supportEntries.kind, 'reply'))).toBe(0);
      ok(await reply(id, 'See', { attachmentIds: [ids[0]] }));
    });
  });

  it('writes no address and no user ID in a log', async () => {
    const lines: string[] = [];
    const logged = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' }, { log: pino({ level: 'trace' }, new Writable({ write: (chunk: Buffer, _, done) => (lines.push(chunk.toString('utf8')), done()) })) });
    try {
      // It begins with an empty database.
      s = await setupSupport(logged);
      ana = await addMember(logged, s, 'ana');
      const { id, person } = await (await setupMail(logged, s)).begun();
      await h.ctx.db.execute(sql`alter table support_participants rename column added_by to away`);
      lines.length = 0;
      const tries = [
        ['POST', `/conversations/${id}/participants`, { email: 'secret-lea@example.net' }], ['PATCH', `/conversations/${id}/participants/${person.id}`, { email: 'secret-lea@example.net' }],
        ['POST', `/conversations/${id}/attach`, { userId: 'secret-u1' }], ['POST', '/conversations', { from: 'team', email: 'secret-lea@example.net', subject: 'x', markdown: 'x' }],
      ] as const;
      for (const [method, path, payload] of tries) {
        const failed = await ana.call(method, path, payload);
        expect([path, failed.statusCode, errorCode(failed)]).toEqual([path, 500, 'internal_error']);
      }
      expect(lines.join('')).toContain('42703');
      // By `withoutTheId`: what PostgreSQL says of a refused row holds its values, and would be logged with any other error.
      for (const said of ['a change of who takes part failed', 'opening a conversation failed']) expect(lines.join('')).toContain(said);
      expect(lines.join('')).not.toMatch(/secret-/);
    } finally {
      await h.ctx.db.execute(sql`alter table support_participants rename column away to added_by`).catch(() => undefined);
      await logged.close();
    }
  });

  it('is a signed-in Creator’s to decide, never a key’s nor a Viewer’s (matrix 7.3)', async () => {
    const { id, person } = await m.begun();
    const viewer = await addMember(h, s, 'vic', 'viewer');
    const tries = [['POST', '/participants', { email: LEA }], ['PATCH', `/participants/${person.id}`, { email: LEA }], ['DELETE', `/participants/${person.id}`, undefined], ['POST', '/attach', { userId: 'u1', personMayReadAll: true }]] as const;
    for (const [method, path, body] of tries) {
      expect(errorCode(await withKey(h.app, s.secretKey, method, `${s.base}/conversations/${id}${path}`, body)), path).toBe('insufficient_scope');
      expect((await viewer.call(method, `/conversations/${id}${path}`, body)).statusCode, path).toBe(403);
    }
    expect((await viewer.call('GET', `/conversations/${id}`)).json().participants).toHaveLength(1);
    expect(await h.ctx.db.$count(supportParticipants)).toBe(1);
  });
});
