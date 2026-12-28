import { Readable } from 'node:stream';
import { and, asc, eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId, type FormDefinition } from '@inlet/shared';
import { attachments, emailMessages, submissions, supportAttachments, supportConversations, supportEmails, supportEntries, supportEntryColumns, supportParticipants, supportSubmissionLinks, supportSubmissionRules } from '../../src/db/schema.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { forgetLostWishes, forgetWishesOf, openWishes, wishTimings } from '../../src/services/support/submissions.js';
import { asAdmin, createDatabase, createIntent, createProject, enableHostedForm, errorCode, errorDetails, finalize, hostedIntent, hostedSubmit, publish, saveDraft, uploadScreenshot, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { createHarness, ids, referenceDefinition, signIn, type Fixture, type Harness } from '../setup/harness.js';
import { png } from '../setup/images.js';
import { deliver } from '../setup/mail.js';
import { setupMail } from '../setup/support-mail.js';
import { addMember, setupSupport, type Call, type Member, type SupportSetup } from '../setup/support.js';

/** Conversations from submissions (Customer Support SU-070, SU-071; Feedback Collection FR-213). */

const HOUR = 3_600_000;

describe('conversations from submissions', () => {
  let h: Harness;
  let s: SupportSetup;
  let f: Fixture;
  let feedbackId: string;
  /** A Creator of the whole project. */
  let ana: Member;
  const logged: string[] = [];

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' }, { log: pino({ level: 'trace' }, { write: (line: string) => void logged.push(line) }) });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    h.ctx.now = Date.now;
    await h.reset();
    f = ids();
    s = await setupSupport(h);
    ana = await addMember(h, s, 'ana', 'creator', 'project');
    feedbackId = await form(referenceDefinition(f));
  });

  const form = async (definition: FormDefinition, projectId = s.projectId): Promise<string> => {
    const id = await createDatabase(h, projectId);
    await saveDraft(h, id, definition);
    await publish(h, id);
    return id;
  };
  const byAdmin: Call = (method, path, body) => asAdmin(h, method, `${s.base}${path}`, body);
  const byKey: Call = (method, path, body, headers) => withKey(h.app, s.secretKey, method, `${s.base}${path}`, body, headers);
  const ok = async (answer: ReturnType<Call>) => {
    const { statusCode, body } = await answer;
    if (statusCode >= 300) throw new Error(`${statusCode} ${body}`);
    return body === '' ? null : JSON.parse(body);
  };

  const SAID = 'The freeze toggle takes three taps.';
  type Sent = { answers?: Record<string, unknown>; email?: string | null; text?: string; mood?: number; images?: Buffer[]; identity?: Record<string, string>; database?: string };
  const answersOf = ({ answers, email = 'zoe@example.org', text = SAID, mood = 0 }: Sent) =>
    answers ?? { [f.mood]: { optionId: f.moodOptions[mood] }, [f.detail]: { value: text }, ...(email === null ? {} : { [f.email]: { value: email } }) };
  /** As an application sends one. Answers its ID, and how it was sent, to send it again. */
  const submit = async (sent: Sent = {}) => {
    const database = sent.database ?? feedbackId;
    const intent = await createIntent(h, s.key, database);
    const attachmentIds: string[] = [];
    for (const image of sent.images ?? []) attachmentIds.push(JSON.parse((await uploadScreenshot(h, s.key, database, intent, f.shot, image)).body).attachmentId);
    const payload = { formVersion: intent.formVersion, answers: { ...answersOf(sent), ...(attachmentIds.length > 0 ? { [f.shot]: { attachmentIds } } : {}) }, ...sent.identity };
    const again = () => finalize(h, s.key, database, intent, payload);
    const answer = await again();
    if (answer.statusCode !== 201) throw new Error(`${answer.statusCode} ${answer.body}`);
    return { id: answer.json().submissionId as string, again };
  };
  const open = (submissionId: string, call: Call = ana.call, headers: Record<string, string> = {}, database = feedbackId) => call('POST', '/conversations', { from: 'submission', feedbackDatabaseId: database, submissionId }, headers);
  const rule = (over: object = {}, call: Call = byAdmin) => call('POST', '/rules', { feedbackDatabaseId: feedbackId, ...over });
  const conversations = () => h.ctx.db.select().from(supportConversations).orderBy(asc(supportConversations.number));
  const entries = (id: string) => h.ctx.db.select(supportEntryColumns).from(supportEntries).where(eq(supportEntries.conversationId, id)).orderBy(asc(supportEntries.position));
  const said = async (id: string) => (await entries(id)).filter(({ kind }) => kind === 'message').map(({ text }) => text);
  const wishes = () => h.ctx.db.select().from(supportSubmissionLinks).orderBy(asc(supportSubmissionLinks.createdAt));
  const page = async (submissionId: string): Promise<any[]> => {
    const answer = await asAdmin(h, 'GET', `/v1/feedback-databases/${feedbackId}/submissions/${submissionId}/support-conversations`);
    if (answer.statusCode !== 200) throw new Error(`${answer.statusCode} ${answer.body}`);
    return answer.json().databases;
  };
  const pass = (at = 0) => openWishes(h.ctx, new Date(Date.now() + at));

  /** The row of the support database held as its deletion holds it. */
  const whileDeleting = async (work: () => Promise<void>, sure = false) => {
    const undone = new Error('undone');
    await h.ctx.db
      .transaction(async (tx) => {
        await tx.execute(sql`select id from support_databases where id = ${s.databaseId} for update`);
        await tx.execute(sql`delete from support_databases where id = ${s.databaseId}`);
        await work();
        if (!sure) throw undone;
      })
      .catch((error: unknown) => {
        if (error !== undone) throw error;
      });
  };

  describe('one that a member opens (SU-070)', () => {
    it('holds the answers under their questions, the images, and whose it says it is', async () => {
      const identity = { userId: 'user-7', installationId: '7f4a0c5e-3b1d-4f7a-9c39-0f6f2a8d1b11', sessionId: '0d5e8a4c-6c5f-4c8e-8b1a-2f6a7c9e1d22' };
      const { id: submissionId } = await submit({ images: [await png(30, 20), await png(40, 25)], identity });
      const opened = await ok(open(submissionId));
      const [conversation] = await conversations();
      expect(opened).toMatchObject({ conversationId: conversation!.id, number: 1, continues: null });
      expect(conversation).toMatchObject({ source: 'submission', state: 'new', subject: SAID, filteredReason: null });
      expect(await said(conversation!.id)).toEqual([`How do you feel about the app?\n😍 Love it\n\nWhat should we fix first?\n${SAID}`]);
      expect(conversation!.awaitingSince).not.toBeNull();

      const [person] = await h.ctx.db.select().from(supportParticipants);
      expect(person).toMatchObject({ isRequester: true, userIdVerified: false, email: 'zoe@example.org', emailCertainty: 'claimed', sessionIds: [identity.sessionId], ...identity });

      const files = await h.ctx.db.select().from(supportAttachments).orderBy(asc(supportAttachments.position));
      expect(files.map(({ width, height, entryId }) => [width, height, entryId])).toEqual([[30, 20, opened.entryId], [40, 25, opened.entryId]]);
      const activity = (await entries(conversation!.id)).filter(({ kind }) => kind === 'activity');
      expect(activity.map(({ activityKind, details, userId }) => ({ activityKind, details, userId }))).toEqual([{ activityKind: 'opened_from_submission', details: { submissionId }, userId: ana.id }]);
    });

    it('is the only one of a submission there, and the refusal names it', async () => {
      const { id } = await submit();
      const { conversationId, number } = await ok(open(id));
      const again = await open(id);
      expect([again.statusCode, errorCode(again)]).toEqual([409, 'submission_has_conversation']);
      expect(errorDetails(again)).toMatchObject([{ path: 'conversationId', code: conversationId, message: `Conversation ${number}` }]);
      // Several who press at once.
      const { id: other } = await submit({ images: [await png(10, 10)] });
      const answers = await Promise.all(Array.from({ length: 4 }, () => open(other)));
      expect(answers.map(({ statusCode }) => statusCode).toSorted()).toEqual([201, 409, 409, 409]);
      expect(await conversations()).toHaveLength(2);
      // The images that three of them had copied are to be deleted.
      const { rows } = await h.ctx.db.execute<{ kept: number }>(sql`select count(*)::int as kept from storage_purge_queue q join support_attachments a on a.storage_key = q.storage_key`);
      expect(rows[0]!.kept).toBe(0);
      expect(await h.ctx.db.$count(supportAttachments)).toBe(1);
      // And that of one that is refused once it was copied.
      const { id: third } = await submit({ images: [await png(10, 10)] });
      await h.ctx.db.execute(sql`delete from storage_purge_queue`);
      const max = h.ctx.env.limits.supportConversationsMax;
      h.ctx.env.limits.supportConversationsMax = 2;
      try {
        expect(errorCode(await open(third))).toBe('support_limit_reached');
      } finally {
        h.ctx.env.limits.supportConversationsMax = max;
      }
      expect((await h.ctx.db.execute(sql`select 1 from storage_purge_queue`)).rows).toHaveLength(1);
    });

    it('answers a request sent again with its key as the first, and opens one again once that was deleted', async () => {
      const { id } = await submit();
      const first = await ok(open(id, byKey, { 'idempotency-key': 'k1' }));
      expect(await ok(open(id, byKey, { 'idempotency-key': 'k1' }))).toEqual(first);
      await ok(byAdmin('DELETE', `/conversations/${first.conversationId}`, { confirm: '1' }));
      expect((await open(id)).statusCode).toBe(201);
      expect(await conversations()).toHaveLength(1);
    });

    it('is several entries when it is long, and loses nothing', async () => {
      const three = [0, 1, 2].map((i) => ({ id: f.areaOptions[i]!.replace('op_', 'el_'), type: 'text' as const, label: `Question ${i}`, required: true, multiline: true, maxLength: 10_000 }));
      const database = await form({ pages: [{ id: f.page1, elements: three }] });
      const texts = ['a'.repeat(4_000), 'b'.repeat(10_000), `${'c'.repeat(9_980)}😀😀😀`];
      const { id } = await submit({ database, answers: Object.fromEntries(three.map((question, i) => [question.id, { value: texts[i] }])) });
      const { conversationId, entryId } = await ok(open(id, ana.call, {}, database));
      const parts = await said(conversationId);
      expect(parts.length).toBeGreaterThan(2);
      expect(parts.every((part) => part!.length <= 10_000)).toBe(true);
      expect(parts[0]).toBe(`Question 0\n${texts[0]}`);
      expect(parts.join('').replace(/\s/g, '')).toBe(three.map(({ label }, i) => `${label}${texts[i]}`).join('').replace(/\s/g, ''));
      expect(entryId).toBe((await entries(conversationId))[0]!.id);
    });

    it('keeps its images and stays when the submission is deleted, and says that it was', async () => {
      const { id } = await submit({ images: [await png(12, 12)] });
      const { conversationId } = await ok(open(id));
      const links = async (call: Call = ana.call) => (await ok(call('GET', `/conversations/${conversationId}/context/submissions`))).openedFrom;
      expect(await links()).toMatchObject([{ submissionId: id, readable: true, deleted: false, feedbackDatabaseId: feedbackId, feedbackDatabaseName: 'Feedback' }]);
      const ben = await addMember(h, s, 'ben');
      expect(await links(ben.call)).toEqual([{ submissionId: id, readable: false, deleted: false, feedbackDatabaseId: null, feedbackDatabaseName: null }]);

      expect((await asAdmin(h, 'DELETE', `/v1/feedback-databases/${feedbackId}/submissions/${id}`)).statusCode).toBe(200);
      await runPurgeBatch(h.ctx);
      expect(await h.ctx.db.$count(attachments)).toBe(0);
      const [file] = await h.ctx.db.select().from(supportAttachments);
      expect((await ana.call('GET', `/attachments/${file!.id}`)).statusCode).toBe(200);
      expect(await links()).toMatchObject([{ submissionId: id, readable: true, deleted: true }]);
      expect((await conversations())).toHaveLength(1);
      await forgetLostWishes(h.ctx.db);
      expect(await wishes()).toHaveLength(1);
    });

    it('needs both rights, and tells nobody of a submission they cannot read', async () => {
      const { id } = await submit();
      const ben = await addMember(h, s, 'ben');
      const vic = await addMember(h, s, 'vic', 'viewer', 'project');
      const elsewhere = await createProject(h, 'Other');
      const theirs = await form(referenceDefinition(f), elsewhere);
      expect(errorCode(await open(id, ben.call))).toBe('submission_not_found');
      expect((await open(id, vic.call)).statusCode).toBe(403);
      expect(errorCode(await open('sub_none'))).toBe('submission_not_found');
      expect(errorCode(await open(id, byAdmin, {}, theirs))).toBe('submission_not_found');
      expect(errorCode(await open(id, byAdmin, {}, 'fdb_none'))).toBe('submission_not_found');
      expect(await conversations()).toHaveLength(0);
      expect((await open(id, byKey)).statusCode).toBe(201);
    });

    it('opens without a word of what was not given: no text, no address, an address of ours', async () => {
      const mail = await setupMail(h, s);
      const plain = await form({ pages: [{ id: f.page1, elements: [{ id: f.email, type: 'email', label: 'Your address', required: false }] }] });
      const none = await submit({ database: plain, answers: {} });
      const { conversationId } = await ok(open(none.id, ana.call, {}, plain));
      expect(await said(conversationId)).toEqual(['']);
      const ours = await submit({ database: plain, answers: { [f.email]: { value: 'hello@in.example.com' } } });
      const second = await ok(open(ours.id, ana.call, {}, plain));
      expect((await mail.requester(second.conversationId)).email).toBeNull();
      // And it is said before.
      const third = await submit({ email: 'hello@in.example.com' });
      expect((await page(third.id))[0].unreachable).toBe('no_address');
    });

    it('shows a user ID it is attached to none of the words typed there, nor its images: nobody proved who typed them', async () => {
      const token = { token: await s.token('user-7') };
      await s.openAs(token);
      const { id: submissionId } = await submit({ text: 'STRANGE words', images: [await png(11, 11)], identity: { userId: 'user-7' } });
      const { conversationId } = await ok(open(submissionId));
      const attach = (more: object = {}) => ana.call('POST', `/conversations/${conversationId}/attach`, { userId: 'user-7', ...more });
      const warned = await attach();
      expect(errorCode(warned)).toBe('confirmation_mismatch');
      expect(warned.body).toContain('A message from Support');
      expect(warned.body).not.toContain('STRANGE');
      await ok(attach({ personMayReadAll: true }));
      const [conversation] = await h.ctx.db.select().from(supportConversations).where(eq(supportConversations.id, conversationId));
      expect(conversation!.subject).toBe('A message from Support');
      await ok(ana.call('POST', `/conversations/${conversationId}/replies`, { markdown: 'Hello', lastSeen: conversation!.lastPosition }));
      await releaseDueReplies(h.ctx, Date.now() + 11_000);
      const seen = [await s.client('GET', '/conversations', undefined, token), await s.client('GET', `/conversations/${conversationId}`, undefined, token)];
      expect(seen[1]!.json().entries.map(({ kind, text }: { kind: string; text: string }) => [kind, text])).toEqual([['reply', 'Hello']]);
      expect(seen.map(({ body }) => body).join()).not.toContain('STRANGE');
      const [file] = await h.ctx.db.select().from(supportAttachments);
      expect((await s.client('GET', `/attachments/${file!.id}`, undefined, token)).statusCode).toBe(404);
      // The team still reads it.
      expect((await said(conversationId))[0]).toContain('STRANGE words');
    });

    it('logs nothing of who it names when it fails', async () => {
      await ok(rule());
      const { id } = await submit({ identity: { userId: 'secret-u9' } });
      logged.length = 0;
      await h.ctx.db.execute(sql`alter table support_participants add constraint broken check (user_id is null) not valid`);
      try {
        expect((await open(id)).statusCode).toBe(500);
        await pass();
      } finally {
        await h.ctx.db.execute(sql`alter table support_participants drop constraint broken`);
      }
      expect(logged.join('')).toContain('opening a conversation failed');
      expect(logged.join('')).toContain('the conversation of a submission could not be opened');
      expect(logged.join('')).not.toMatch(/secret-u9|zoe@example/);
    });

    it('names an image that is not there any more', async () => {
      const { id } = await submit({ images: [await png(8, 8), await png(9, 9)] });
      const [first] = await h.ctx.db.select().from(attachments).where(eq(attachments.width, 8));
      await h.ctx.storage.delete(first!.storageKey);
      const { conversationId } = await ok(open(id));
      expect(await h.ctx.db.$count(supportAttachments)).toBe(1);
      expect((await entries(conversationId)).at(-1)!.details).toEqual({ submissionId: id, leftOut: [{ name: 'screenshot-1.webp', reason: 'missing' }] });
    });

    it('goes with a merge', async () => {
      const token = { token: await s.token('u-1') };
      const [a, b] = [await s.openAs(token), await s.openAs(token)];
      const { id } = await submit();
      const { conversationId } = await ok(open(id));
      // As if it were of the same person, who has proven it.
      await h.ctx.db.update(supportSubmissionLinks).set({ conversationId: a.conversation.id }).where(eq(supportSubmissionLinks.conversationId, conversationId));
      await ok(ana.call('POST', `/conversations/${a.conversation.id}/merge`, { into: b.conversation.id }));
      expect((await page(id))[0].conversation).toMatchObject({ id: b.conversation.id, number: 2 });
    });
  });

  describe('by email', () => {
    it('sends nothing by itself, and the first email has no word that was typed (SU-066)', async () => {
      const mail = await setupMail(h, s);
      await mail.admin('PATCH', s.base, { acknowledges: true, acknowledgements: { en: 'We have it.' } });
      await ok(rule());
      const { id } = await submit({ text: 'BUY AT EVIL.EXAMPLE' });
      expect((await page(id))[0]).toMatchObject({ conversation: null, pending: true, unreachable: null });
      await pass();
      const [conversation] = await conversations();
      await releaseDueReplies(h.ctx, Date.now() + 11_000);
      expect(await h.ctx.db.$count(emailMessages)).toBe(0);

      await ok(ana.call('POST', `/conversations/${conversation!.id}/replies`, { markdown: 'Hello', lastSeen: conversation!.lastPosition }));
      await releaseDueReplies(h.ctx, Date.now() + 11_000);
      const [email] = await h.ctx.db.select().from(supportEmails);
      expect(email!.subject).toBe('Your message to Support');
      expect(email!.introduces).toBe(true);
      await deliver(h.ctx);
      expect(mail.fake.accepted).toHaveLength(1);
      expect(JSON.stringify(mail.fake.accepted)).not.toContain('EVIL');
    });

    it('says before it is opened why nobody can receive a reply', async () => {
      const [withAddress, without] = [await submit(), await submit({ email: null, identity: { userId: 'user-7' } })];
      expect((await page(withAddress.id))[0]).toMatchObject({ supportDatabaseId: s.databaseId, name: 'Support', mayOpen: true, unreachable: 'not_linked' });
      const mail = await setupMail(h, s);
      expect((await page(withAddress.id))[0].unreachable).toBeNull();
      expect((await page(without.id))[0].unreachable).toBe('no_address');
      await mail.admin('POST', `/v1/email-databases/${mail.emailId}/suppressions`, { address: 'zoe@example.org' });
      expect((await page(withAddress.id))[0].unreachable).toBe('suppressed');
    });
  });

  describe('a rule (SU-071)', () => {
    it('opens one for each submission stored after it, never twice, a replay included', async () => {
      const before = await submit();
      await ok(rule());
      const after = await submit({ images: [await png(9, 9)] });
      expect((await after.again()).json()).toMatchObject({ status: 'duplicate', submissionId: after.id });
      expect((await wishes()).map(({ submissionId, conversationId }) => [submissionId, conversationId])).toEqual([[after.id, null]]);
      await Promise.all([pass(), pass()]);
      await pass(HOUR);
      expect((await after.again()).statusCode).toBeLessThan(300);
      await pass(HOUR);
      const [conversation, ...others] = await conversations();
      expect(others).toEqual([]);
      expect(await h.ctx.db.$count(supportAttachments)).toBe(1);
      expect((await entries(conversation!.id)).filter(({ kind }) => kind === 'activity')).toMatchObject([{ activityKind: 'opened_from_submission', userId: null, credentialId: null }]);
      expect((await page(after.id))[0]).toMatchObject({ pending: false, problem: null, conversation: { id: conversation!.id, number: 1, state: 'new', assignee: null, filtered: false } });
      expect((await page(before.id))[0]).toMatchObject({ pending: false, conversation: null, problem: null });
    });

    it('and somebody who presses at that moment make one', async () => {
      await ok(rule());
      for (let i = 0; i < 6; i += 1) {
        const { id } = await submit();
        const [, pressed] = await Promise.all([pass(), open(id)]);
        expect([201, 409]).toContain(pressed!.statusCode);
      }
      await pass(HOUR);
      expect(await conversations()).toHaveLength(6);
    });

    it('takes those that chose one of its options, of a hosted form too', async () => {
      await ok(rule({ questionId: f.mood, optionIds: [f.moodOptions[1], f.moodOptions[2]] }));
      const { slug } = await enableHostedForm(h, feedbackId);
      const hosted = async (mood: number) => {
        const intent = await hostedIntent(h, slug);
        return (await hostedSubmit(h, slug, intent, { formVersion: intent.formVersion, answers: answersOf({ mood }) })).json().submissionId as string;
      };
      const ids = [await submit({ mood: 0 }), await submit({ mood: 2 })].map(({ id }) => id);
      const [no, yes] = [await hosted(0), await hosted(1)];
      await pass();
      expect((await wishes()).map(({ submissionId }) => submissionId).toSorted()).toEqual([ids[1], yes].toSorted());
      expect(no).toBeTruthy();
      expect(await conversations()).toHaveLength(2);
    });

    it('opens one conversation where two rules agree, and one in each support database', async () => {
      await ok(rule());
      await ok(rule({ questionId: f.mood, optionIds: [f.moodOptions[0]] }));
      const second: string = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Sales' })).json().id;
      await ok(asAdmin(h, 'POST', `/v1/support-databases/${second}/rules`, { feedbackDatabaseId: feedbackId }));
      const { id } = await submit();
      await pass();
      expect((await conversations()).map(({ supportDatabaseId }) => supportDatabaseId).toSorted()).toEqual([s.databaseId, second].toSorted());
      expect((await page(id)).map(({ conversation }) => conversation?.number)).toEqual([1, 1]);
    });

    it('whose question or options are gone opens nothing, and says so', async () => {
      const { id } = await ok(rule({ questionId: f.mood, optionIds: [f.moodOptions[0], f.moodOptions[1]] }));
      const problem = async () => (await ok(byAdmin('GET', '/rules'))).rules.find((one: { id: string }) => one.id === id).problem;
      expect(await problem()).toBeNull();
      const old = await createIntent(h, s.key, feedbackId);
      const definition = referenceDefinition(f);
      const mood = definition.pages[0]!.elements[2] as { options: unknown[] };

      mood.options = mood.options.slice(1);
      await saveDraft(h, feedbackId, definition);
      await publish(h, feedbackId);
      expect(await problem()).toBe('some_options_gone');
      await submit({ mood: 1 });
      expect(await wishes()).toHaveLength(1);

      mood.options = [mood.options[1], { id: newId('option'), label: 'New', emoji: '🙃' }];
      await saveDraft(h, feedbackId, definition);
      await publish(h, feedbackId);
      expect(await problem()).toBe('options_gone');

      definition.pages[0]!.elements.splice(2, 1);
      await saveDraft(h, feedbackId, definition);
      await publish(h, feedbackId);
      expect(await problem()).toBe('question_gone');
      // An application that still shows the form of before.
      expect((await finalize(h, s.key, feedbackId, old, { formVersion: old.formVersion, answers: answersOf({ mood: 0 }) })).statusCode).toBe(201);
      expect(await wishes()).toHaveLength(1);
    });

    it('is of an Admin of both databases, and of no key', async () => {
      const { id: ruleId, ...made } = await ok(rule({ questionId: f.mood, optionIds: [f.moodOptions[0]] }));
      expect(made).toMatchObject({ feedbackDatabase: { id: feedbackId, name: 'Feedback' }, question: { id: f.mood, label: 'How do you feel about the app?' }, options: [{ id: f.moodOptions[0], label: '😍 Love it' }], problem: null });
      expect(errorCode(await rule({}, byKey))).toBe('insufficient_scope');
      expect(errorCode(await byKey('DELETE', `/rules/${ruleId}`))).toBe('insufficient_scope');
      expect((await rule({}, ana.call)).statusCode).toBe(403);
      // An Admin of the support database alone: may remove it, and is not told of what.
      const ben = await addMember(h, s, 'ben', 'admin');
      expect(errorCode(await rule({}, ben.call))).toBe('feedback_database_not_found');
      expect((await ok(ben.call('GET', '/rules'))).rules).toMatchObject([{ id: ruleId, feedbackDatabase: { id: feedbackId, name: null }, question: { id: f.mood, label: null }, options: [{ id: f.moodOptions[0], label: null }] }]);
      for (const wrong of [{ questionId: f.mood }, { optionIds: [f.moodOptions[0]] }, { questionId: f.detail, optionIds: [f.moodOptions[0]] }, { questionId: f.mood, optionIds: [f.areaOptions[0]] }, { questionId: f.mood, optionIds: [] }]) {
        expect(errorCode(await rule(wrong)), JSON.stringify(wrong)).toBe('validation_failed');
      }
      await ok(ben.call('DELETE', `/rules/${ruleId}`));
      expect((await byAdmin('DELETE', `/rules/${ruleId}`)).statusCode).toBe(404);
      await submit();
      expect(await wishes()).toHaveLength(0);
      const { activity } = await ok(byAdmin('GET', '/activity'));
      expect(activity.map(({ kind }: { kind: string }) => kind).filter((kind: string) => kind.startsWith('rule'))).toEqual(['rule_deleted', 'rule_added']);
    });

    it('puts what a blocked address sends, and too many of one address, in Filtered', async () => {
      await ok(rule());
      await ok(byAdmin('POST', '/blocks', { kind: 'address', value: 'zoe@example.org' }));
      await submit();
      h.ctx.env.limits.supportMailOpensPerAddressPerHour = 2;
      for (let i = 0; i < 3; i += 1) await submit({ email: 'yan@example.org' });
      for (let i = 0; i < 3; i += 1) await submit({ email: null });
      await pass();
      h.ctx.env.limits.supportMailOpensPerAddressPerHour = 20;
      expect((await conversations()).map(({ filteredReason }) => filteredReason)).toEqual(['blocked', null, null, 'too_many', null, null, null]);
    });
  });

  describe('a flood (SU-041)', () => {
    let was: { disabled: boolean; limits: Harness['ctx']['env']['limits'] };
    beforeEach(() => {
      was = { disabled: h.ctx.env.INLET_DISABLE_RATE_LIMITS, limits: { ...h.ctx.env.limits } };
      h.ctx.env.INLET_DISABLE_RATE_LIMITS = false;
      h.ctx.env.limits.supportAnonymousOpensPerHour = 2;
    });
    afterEach(() => {
      h.ctx.env.INLET_DISABLE_RATE_LIMITS = was.disabled;
      Object.assign(h.ctx.env.limits, was.limits);
    });

    it('is held past the value of the operator, without images, and announced once', async () => {
      await ok(byAdmin('PATCH', '/slack-notifications', { enabled: true, webhookUrl: 'https://hooks.slack.com/services/T/B/x' }));
      await ok(rule());
      // One that a member opened counts for nothing.
      await ok(open((await submit({ email: null })).id));
      for (let i = 0; i < 4; i += 1) await submit({ email: i % 2 ? null : `p${i}@example.org`, images: i === 3 ? [await png(7, 7)] : [] });
      await pass();
      expect((await conversations()).map(({ filteredReason }) => filteredReason)).toEqual([null, null, null, 'held', 'held']);
      const last = (await conversations()).at(-1)!;
      expect((await entries(last.id)).find(({ kind }) => kind === 'activity')!.details).toMatchObject({ leftOut: [{ name: 'screenshot-1.webp', reason: 'held' }] });
      expect(await h.ctx.db.$count(supportAttachments)).toBe(0);
      const { rows } = await h.ctx.db.execute<{ kind: string; n: number }>(sql`select kind::text, count(*)::int as n from notification_deliveries group by 1 order by 1`);
      expect(rows).toEqual([{ kind: 'support_conversation_opened', n: 2 }, { kind: 'support_held', n: 1 }]);

      // By the button, never.
      const { id } = await submit({ email: null });
      await ok(open(id));
      expect((await conversations()).at(-1)!.filteredReason).toBeNull();
      // Those held use up nothing: an hour later the inbox takes new ones.
      await h.ctx.db.execute(sql`update support_conversations set created_at = created_at - interval '61 minutes' where filtered_reason is null`);
      await submit({ email: null });
      await pass(HOUR);
      expect((await conversations()).at(-1)!.filteredReason).toBeNull();
    });

    it('of a blocked address takes the place of nobody else, and the oldest held go past their most', async () => {
      await ok(rule());
      await ok(byAdmin('POST', '/blocks', { kind: 'address', value: 'zoe@example.org' }));
      for (let i = 0; i < 3; i += 1) await submit();
      for (let i = 0; i < 2; i += 1) await submit({ email: null });
      await pass();
      expect((await conversations()).map(({ filteredReason }) => filteredReason)).toEqual(['blocked', 'blocked', 'blocked', null, null]);
      h.ctx.env.limits.supportHeldMax = 1;
      for (let i = 0; i < 3; i += 1) await submit({ email: null });
      await pass();
      expect((await conversations()).filter(({ filteredReason }) => filteredReason === 'held')).toHaveLength(1);
    });
  });

  describe('an erasure (SU-142)', () => {
    const forget = (subject: Parameters<typeof forgetWishesOf>[2]) =>
      h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select id from support_databases where id = ${s.databaseId} for no key update`);
        return forgetWishesOf(tx, s.databaseId, subject);
      });
    const [mine, other] = ['7f4a0c5e-3b1d-4f7a-9c39-0f6f2a8d1b11', '0d5e8a4c-6c5f-4c8e-8b1a-2f6a7c9e1d22'];
    const left = async () => (await wishes()).map(({ submissionId }) => submissionId);

    it('takes what a rule still wants of the person, by a user ID, an installation or any address given', async () => {
      const twice = await form({ pages: [{ id: f.page1, elements: [{ id: f.email, type: 'email', label: 'Yours', required: false }, { id: f.detail, type: 'email', label: 'Another', required: false }] }] });
      await ok(rule());
      await ok(rule({ feedbackDatabaseId: twice }));
      const user = (await submit({ email: null, identity: { userId: 'u-1', installationId: mine! } })).id;
      const device = (await submit({ email: null, identity: { installationId: mine! } })).id;
      const shared = (await submit({ email: null, identity: { userId: 'u-2', installationId: mine! } })).id;
      const second = (await submit({ database: twice, answers: { [f.email]: { value: 'a@example.org' }, [f.detail]: { value: 'Zoe@Example.org' } } })).id;
      const typed = (await submit({ text: 'zoe@example.org is not mine' , email: 'b@example.org', identity: { installationId: other! } })).id;
      expect(await left()).toEqual([user, device, shared, second, typed]);

      expect(await forget({ kind: 'address', id: 'zoe@example.org' })).toBe(1);
      expect(await left()).toEqual([user, device, shared, typed]);
      // Known later, of a user erased before: nothing that came since.
      expect(await forget({ kind: 'user', id: 'u-1', installationIds: [mine!], before: new Date(Date.now() - HOUR) })).toBe(0);
      expect(await forget({ kind: 'user', id: 'u-1', installationIds: [mine!] })).toBe(2);
      expect(await left()).toEqual([shared, typed]);
      expect(await forget({ kind: 'installation', id: mine! })).toBe(1);
      expect(await left()).toEqual([typed]);

      // One that was given up too, and none that has its conversation.
      await pass();
      const opened = (await wishes())[0]!;
      await h.ctx.db.insert(supportSubmissionLinks).values({ supportDatabaseId: s.databaseId, submissionId: shared, feedbackDatabaseId: feedbackId, problem: 'x' });
      expect(await forget({ kind: 'user', id: 'u-2' })).toBe(1);
      expect(await forget({ kind: 'installation', id: other! })).toBe(0);
      expect(await wishes()).toEqual([opened]);
    });

    it('and the worker that has it in hand do not wait for each other, and nothing comes back', async () => {
      await ok(rule());
      await submit({ email: null, identity: { userId: 'u-1' } });
      logged.length = 0;
      let worker: Promise<void> | undefined;
      await h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select id from support_databases where id = ${s.databaseId} for no key update`);
        worker = pass();
        for (let i = 0; i < 400; i += 1) {
          if ((await h.ctx.db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows.length > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(await forgetWishesOf(tx, s.databaseId, { kind: 'user', id: 'u-1' })).toBe(1);
      });
      await worker;
      // Neither was ended for a deadlock.
      expect(logged.join('')).not.toContain('could not be opened');
      await pass(HOUR);
      expect(await conversations()).toHaveLength(0);
    });

    it('and somebody who presses do not wait for each other, when a conversation came and goes meanwhile', async () => {
      const { id } = await submit({ images: [await png(8, 8)] });
      const real = h.ctx.storage.putBound.bind(h.ctx.storage);
      let release!: () => void;
      let held: Promise<void> | undefined;
      // It had none when it was pressed. While its image is copied another opens it, and an erasure deletes that one.
      h.ctx.storage.putBound = async (...args) => {
        h.ctx.storage.putBound = real;
        await real(...args);
        await ok(open(id));
        await new Promise<void>((ready) => {
          held = h.ctx.db.transaction(async (tx) => {
            await tx.delete(supportConversations);
            ready();
            await new Promise<void>((done) => (release = done));
          });
        });
      };
      try {
        const pressed = open(id);
        const first = await Promise.race([pressed, new Promise<null>((resolve) => setTimeout(resolve, 5_000, null))]);
        release();
        await Promise.all([held, pressed]);
        expect(first && errorCode(first)).toBe('submission_has_conversation');
      } finally {
        h.ctx.storage.putBound = real;
      }
    });

    it('takes what waits in memory for a locked table too', async () => {
      await ok(rule());
      await h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`lock table support_submission_rules in access exclusive mode`);
        await submit({ email: null, identity: { userId: 'u-1' } });
        await submit({ email: null, identity: { userId: 'u-2' } });
      });
      await forget({ kind: 'user', id: 'u-1' });
      await pass();
      expect(await wishes()).toHaveLength(1);
    });
  });

  describe('whatever support does, the submission is stored', () => {
    it('while the support database is being deleted, and the conversation comes later', async () => {
      await ok(rule());
      let id = '';
      await whileDeleting(async () => {
        // It has its wish while the row is held: it neither waited for it nor gave up.
        ({ id } = await submit());
        expect(await wishes()).toHaveLength(1);
        await pass();
      });
      expect((await page(id))[0]).toMatchObject({ conversation: null, pending: true, problem: expect.stringMatching(/being deleted/) });
      await pass();
      expect(await conversations()).toHaveLength(0);
      await pass(HOUR);
      expect(await conversations()).toHaveLength(1);
      expect((await page(id))[0]).toMatchObject({ pending: false, problem: null });
    });

    it('and nothing is left of what was to be opened there once it is gone', async () => {
      await ok(rule());
      await whileDeleting(async () => void (await submit()), true);
      expect(await wishes()).toHaveLength(1);
      await pass();
      expect(await wishes()).toHaveLength(0);
      // One that was given up before.
      const { id } = await submit();
      await h.ctx.db.insert(supportSubmissionLinks).values({ supportDatabaseId: 'sup_gone', submissionId: id, feedbackDatabaseId: feedbackId, problem: 'x' });
      await forgetLostWishes(h.ctx.db);
      expect(await wishes()).toHaveLength(0);
    });

    it('while a table of support is locked: it is stored, and its conversation comes once the table is free', async () => {
      const before = await submit();
      await ok(rule());
      logged.length = 0;
      await h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`lock table support_submission_links, support_submission_rules in access exclusive mode`);
        // Both end while it is locked.
        await submit();
        await pass();
      });
      expect(await h.ctx.db.$count(submissions)).toBe(2);
      expect(logged.find((line) => line.includes('the rules of support could not be asked'))).toContain(feedbackId);
      expect(await wishes()).toHaveLength(0);
      // Made after it was stored: it is not concerned, though it is asked later.
      const second: string = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Sales' })).json().id;
      await ok(asAdmin(h, 'POST', `/v1/support-databases/${second}/rules`, { feedbackDatabaseId: feedbackId }));
      await pass(1_000);
      await pass(HOUR);
      expect(await conversations()).toHaveLength(1);
      expect((await page(before.id))[0].conversation).toBeNull();
    });

    it('a storage that hangs holds up neither those without an image nor the next pass', async () => {
      const second: string = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/support-databases`, { name: 'Sales' })).json().id;
      await ok(rule());
      for (let i = 0; i < 3; i += 1) await submit({ images: [await png(8, 8)] });
      await ok(asAdmin(h, 'POST', `/v1/support-databases/${second}/rules`, { feedbackDatabaseId: feedbackId }));
      await submit();
      const [real, timings] = [h.ctx.storage.putBound.bind(h.ctx.storage), { ...wishTimings }];
      let asked = 0;
      h.ctx.storage.putBound = (_key, _body, _type, signal) => {
        asked += 1;
        return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason as Error)));
      };
      wishTimings.copyMs = 100;
      try {
        await pass();
        expect(asked).toBe(1);
        expect((await conversations()).map(({ supportDatabaseId }) => supportDatabaseId).toSorted()).toEqual([s.databaseId, second].toSorted());
        expect((await wishes()).filter(({ conversationId }) => conversationId === null).map(({ attempts }) => attempts).toSorted()).toEqual([0, 0, 1]);
        // One that is slow, and does answer.
        h.ctx.storage.putBound = async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, 60));
          return real(...args);
        };
        Object.assign(wishTimings, { copyMs: 10_000, passMs: 50 });
        await pass(HOUR);
        expect(await conversations()).toHaveLength(3);
        await pass(HOUR);
        expect(await conversations()).toHaveLength(4);
      } finally {
        h.ctx.storage.putBound = real;
        Object.assign(wishTimings, timings);
      }
    });

    it('one image that is never read, or is refused at once, costs the others nothing', async () => {
      await ok(rule());
      const sent: string[] = [];
      for (let i = 0; i < 4; i += 1) sent.push((await submit({ images: [await png(8, 8)] })).id);
      const [bad] = await h.ctx.db.select().from(attachments).where(eq(attachments.submissionId, sent[0]!));
      const [real, timings] = [h.ctx.storage.get.bind(h.ctx.storage), { ...wishTimings }];
      const left = async () => (await wishes()).filter(({ conversationId }) => conversationId === null).map(({ submissionId, attempts }) => [submissionId, attempts]);
      wishTimings.copyMs = 100;
      try {
        // Refused at once: the others go on in the same pass.
        h.ctx.storage.get = async (key, signal) => (key === bad!.storageKey ? Promise.reject(new Error('damaged')) : real(key, signal));
        await pass();
        expect(await left()).toEqual([[sent[0], 1]]);

        // Never read to its end: the others wait for the next pass, before it.
        for (let i = 0; i < 3; i += 1) sent.push((await submit({ images: [await png(8, 8)] })).id);
        h.ctx.storage.get = async (key, signal) => (key === bad!.storageKey ? { stream: new Readable({ read() {} }), contentType: 'image/webp' } : real(key, signal));
        await h.ctx.db.execute(sql`update support_submission_links set next_attempt_at = now() - interval '1 minute' where submission_id = ${sent[0]}`);
        await pass();
        expect((await left()).toSorted()).toEqual([[sent[0], 2], ...sent.slice(4).map((id) => [id, 0])].toSorted());
        await pass(2_000);
        expect(await left()).toEqual([[sent[0], 2]]);
        expect(await conversations()).toHaveLength(6);
      } finally {
        h.ctx.storage.get = real;
        Object.assign(wishTimings, timings);
      }
    });

    it('a copy that the purge has begun to delete is given to no conversation', async () => {
      const { id } = await submit({ images: [await png(8, 8)] });
      const real = h.ctx.storage.putBound.bind(h.ctx.storage);
      h.ctx.storage.putBound = async (...args) => {
        await real(...args);
        await h.ctx.db.execute(sql`update storage_purge_queue set attempts = 1`);
      };
      try {
        expect((await open(id)).statusCode).toBe(500);
      } finally {
        h.ctx.storage.putBound = real;
      }
      expect(await conversations()).toHaveLength(0);
      expect((await h.ctx.db.execute(sql`select 1 from storage_purge_queue`)).rows).toHaveLength(1);
    });

    it('a stop during the copy leaves nothing in the storage that nobody knows of', async () => {
      const { id } = await submit({ images: [await png(8, 8)] });
      const queued = async () => (await h.ctx.db.execute<{ storage_key: string; in_an_hour: boolean }>(sql`select storage_key, next_attempt_at > now() + interval '50 minutes' as in_an_hour from storage_purge_queue`)).rows;
      const real = h.ctx.storage.putBound.bind(h.ctx.storage);
      const seen: unknown[] = [];
      let stop = true;
      h.ctx.storage.putBound = async (key, ...rest) => {
        // What a server that stops here would leave.
        seen.push([key, await queued()]);
        await real(key, ...rest);
        if (stop) throw new Error('stopped');
      };
      try {
        expect((await open(id)).statusCode).toBe(500);
        const [[key, known]] = seen as [[string, unknown]];
        expect(known).toEqual([{ storage_key: key, in_an_hour: true }]);
        expect(await queued()).toHaveLength(1);
        expect(await h.ctx.storage.get(key)).not.toBeNull();
        await h.ctx.db.execute(sql`update storage_purge_queue set next_attempt_at = now()`);
        await runPurgeBatch(h.ctx);
        expect(await h.ctx.storage.get(key)).toBeNull();
        // And one that is kept is known as such with its row.
        stop = false;
        await ok(open(id));
        expect((await queued())).toEqual([]);
      } finally {
        h.ctx.storage.putBound = real;
      }
    });

    it('when it is full: the page says why not, a day long it is tried again, then a person may open it', async () => {
      await ok(rule());
      const max = h.ctx.env.limits.supportConversationsMax;
      h.ctx.env.limits.supportConversationsMax = 1;
      try {
        await s.openAs();
        const [first, second] = [await submit(), await submit()];
        await pass();
        for (const { id } of [first, second]) expect((await page(id))[0]).toMatchObject({ pending: true, conversation: null, problem: expect.stringMatching(/holds 1 conversations/) });
        expect(errorCode(await open(first.id))).toBe('support_limit_reached');
        await h.ctx.db.update(supportSubmissionLinks).set({ createdAt: new Date(Date.now() - 25 * HOUR) });
        await pass(2 * HOUR);
        expect((await page(first.id))[0]).toMatchObject({ pending: false, problem: expect.stringMatching(/holds 1/) });
        h.ctx.env.limits.supportConversationsMax = max;
        await pass(9 * HOUR);
        expect(await conversations()).toHaveLength(1);
        await ok(open(first.id));
        expect((await page(first.id))[0]).toMatchObject({ pending: false, problem: null, conversation: { number: 2 } });
      } finally {
        h.ctx.env.limits.supportConversationsMax = max;
      }
    });

    it('one that fails keeps no other from being opened', async () => {
      await ok(rule());
      const { id: bad } = await submit({ images: [await png(8, 8)] });
      const { id: good } = await submit();
      const real = h.ctx.storage.putBound.bind(h.ctx.storage);
      h.ctx.storage.putBound = () => Promise.reject(new Error('the storage is away'));
      try {
        await pass();
      } finally {
        h.ctx.storage.putBound = real;
      }
      expect((await page(good))[0].conversation).not.toBeNull();
      expect((await page(bad))[0]).toMatchObject({ conversation: null, pending: true, problem: expect.not.stringContaining('storage is away') });
      await pass(HOUR);
      expect((await page(bad))[0].conversation).not.toBeNull();
    });

    it('nothing comes back of a submission that is deleted meanwhile, and nobody waits', async () => {
      await ok(rule());
      const { id } = await submit();
      await h.ctx.db.transaction(async (tx) => {
        await tx.delete(submissions).where(eq(submissions.id, id));
        await pass();
      });
      expect(await conversations()).toHaveLength(0);
      await pass(HOUR);
      expect(await conversations()).toHaveLength(0);
      expect(await wishes()).toHaveLength(0);
    });
  });

  it('the page of a submission tells of support to who reads it alone (FR-213)', async () => {
    const { id } = await submit();
    await ok(open(id));
    const { conversationId } = (await wishes())[0]!;
    await ok(ana.call('PATCH', `/conversations/${conversationId}`, { assigneeId: ana.id }));
    const path = `/v1/feedback-databases/${feedbackId}/submissions/${id}/support-conversations`;
    await addMember(h, s, 'vic', 'viewer', 'project');
    const invitation = (await withKey(h.app, s.secretKey, 'POST', `/v1/feedback-databases/${feedbackId}/invitations`, { role: 'creator' })).json();
    await h.app.inject({ method: 'POST', url: `/v1/invitations/${invitation.token}/redeem`, payload: { email: 'kim@inlet.test', password: 'a-long-enough-password' } });
    const as = async (name: string) => h.app.inject({ url: path, headers: { cookie: await signIn(h.app, `${name}@inlet.test`, 'a-long-enough-password') } });
    const asKim = await as('kim');
    expect([asKim.statusCode, asKim.json()]).toEqual([200, { databases: [] }]);
    const seen = await as('vic');
    expect(seen.json().databases).toMatchObject([{ mayOpen: false, unreachable: null, conversation: { id: conversationId, state: 'open', assignee: expect.any(String) } }]);
    expect((await withKey(h.app, s.key, 'GET', path)).statusCode).toBe(403);
    expect((await asAdmin(h, 'GET', path.replace(id, 'sub_none'))).statusCode).toBe(404);
  });

  it('a rule goes with either database', async () => {
    await ok(rule());
    expect((await asAdmin(h, 'DELETE', `/v1/feedback-databases/${feedbackId}`, { confirm: 'Feedback' })).statusCode).toBeLessThan(300);
    expect(await h.ctx.db.$count(supportSubmissionRules, and(eq(supportSubmissionRules.supportDatabaseId, s.databaseId)))).toBe(0);
  });
});
