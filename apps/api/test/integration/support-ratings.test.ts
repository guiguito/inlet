import { eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WORDS_LANGUAGES, wordsFor } from '@inlet/shared/email';
import type { ClientConversation, ClientRating } from '@inlet/shared/support-core';
import { supportConversations, supportDatabases, supportEmails, supportEntries, supportRatings, supportWebhookDeliveries } from '../../src/db/schema.js';
import { registerContentSource } from '../../src/services/email/outgoing.js';
import { solveSilent } from '../../src/services/support/changes.js';
import { measureChanged } from '../../src/services/support/measures.js';
import { releaseDueReplies } from '../../src/services/support/replies.js';
import { supportSource } from '../../src/services/support/support-mail.js';
import { asAdmin, errorCode, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { deliver } from '../setup/mail.js';
import { press, visit } from '../setup/public.js';
import { addMember, everyClientAnswer, message, setupSupport, type Member, type Proof, type SupportSetup } from '../setup/support.js';
import { setupMail, type MailSetup } from '../setup/support-mail.js';

/** Whether people were helped: the question, its answers in the application and by the link of the email, and what a No does (Customer Support SU-125). */

const DAY = 86_400_000;
const LINK = /http:\/\/inlet\.test(\/s\/r\/[\w.]+)/;

describe('ratings', () => {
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
    h.ctx.now = Date.now;
    await h.reset();
    logged.length = 0;
    registerContentSource('support', supportSource);
    s = await setupSupport(h);
    m = await setupMail(h, s);
    ana = await addMember(h, s, 'ana');
    await m.admin('PATCH', s.base, { ratings: true });
  });

  const ok = async (answer: PromiseLike<{ statusCode: number; body: string }>) => {
    const { statusCode, body } = await answer;
    if (statusCode >= 300) throw new Error(`${statusCode} ${body}`);
    return body === '' ? null : JSON.parse(body);
  };
  const c = supportConversations;
  const row = async (id: string) => (await h.ctx.db.select().from(c).where(eq(c.id, id)))[0]!;
  const ratings = () => h.ctx.db.select().from(supportRatings).orderBy(supportRatings.solution);
  type One = { id: string; proof: Proof };
  const inApp = async (over: object = {}, proof?: Proof): Promise<One> => {
    const { conversation, participantSecret } = await s.openAs(proof ?? {}, message('It crashes', { email: 'bo@example.net', ...over }));
    return { id: conversation.id, proof: proof ?? { secret: participantSecret! } };
  };
  const write = ({ id, proof }: One, text = 'Still there') => ok(s.client('POST', `/conversations/${id}/messages`, message(text), proof));
  const patch = (id: string, body: object) => ok(ana.call('PATCH', `/conversations/${id}`, body));
  const reply = async (id: string, then: 'wait' | 'solve' | 'open' = 'solve', markdown = 'It is fixed'): Promise<string> => (await ok(ana.call('POST', `/conversations/${id}/replies`, { markdown, then, lastSeen: (await row(id)).lastPosition }))).id;
  const undo = (id: string, entryId: string) => ok(ana.call('POST', `/conversations/${id}/replies/${entryId}/undo`));
  const release = () => releaseDueReplies(h.ctx, Date.now() + 11_000);
  const seen = async ({ id, proof }: One): Promise<ClientConversation> => (await ok(s.client('GET', `/conversations/${id}`, undefined, proof))).conversation;
  const asked = async (one: One): Promise<ClientRating | null> => (await seen(one)).rating!;
  /** As the module sends it: about the solution that it shows. */
  const rate = async (one: One, answer: string, more: object = {}) => s.client('POST', `/conversations/${one.id}/rating`, { solution: (await asked(one))?.solution ?? (await row(one.id)).solvedAt, answer, ...more }, one.proof);
  const back = (what: 'rated' | 'solved', id: string, by: number) =>
    what === 'rated'
      ? h.ctx.db.execute(sql`update support_ratings set created_at = created_at - ${`${by} milliseconds`}::interval where conversation_id = ${id}`)
      : h.ctx.db.transaction(async (tx) => {
          await tx.execute(sql`update support_conversations set solved_at = solved_at - ${`${by} milliseconds`}::interval, state_since = state_since - ${`${by} milliseconds`}::interval where id = ${id}`);
          await tx.execute(sql`update support_entries set created_at = created_at - ${`${by} milliseconds`}::interval where conversation_id = ${id}`);
        });
  /** Every email that has left, and the path of the question in the last one. */
  const mailed = async () => {
    await h.ctx.db.execute(sql`update email_messages set not_before = not_before - interval '11 minutes'`);
    await deliver(h.ctx);
    return m.fake.accepted;
  };
  const linkIn = (text: string): string | null => LINK.exec(text)?.[1] ?? null;
  /** One that began by email and was solved by a reply, with its link. */
  const solvedByEmail = async () => {
    const { id, person } = await m.begun();
    await reply(id);
    await release();
    const [email] = (await mailed()).slice(-1);
    return { id, person, link: linkIn(email!.text)!, email: email! };
  };
  const webhook = () => m.admin('POST', `${s.base}/webhooks`, { name: 'Tracker', url: 'https://hooks.example.com/t', events: ['conversation.rated', 'conversation.state_changed'] });
  const told = async () => (await h.ctx.db.select().from(supportWebhookDeliveries).orderBy(supportWebhookDeliveries.createdAt)).map(({ event, data }) => ({ event, ...(data as Record<string, unknown>) }));

  describe('in the application', () => {
    it('asks after a solution by the team, once for each, and never after an automatic one', async () => {
      const one = await inApp();
      expect(await asked(one)).toBeNull();
      await patch(one.id, { state: 'solved' });
      const first = (await row(one.id)).solvedAt!.toISOString();
      expect(await asked(one)).toEqual({ solution: first, canRate: true, answer: null, comment: null });
      expect((await ok(s.client('GET', '/conversations', undefined, one.proof))).conversations[0].rating).toEqual({ solution: first, canRate: true, answer: null, comment: null });

      const answer = await rate(one, 'yes', { comment: ' Quick and clear.\r\nThanks ' });
      expect(answer.statusCode).toBe(200);
      expect(answer.json().conversation).toMatchObject({ id: one.id, state: 'solved', rating: { solution: first, canRate: true, answer: 'yes', comment: 'Quick and clear.\nThanks' } });
      expect(await ratings()).toMatchObject([{ conversationId: one.id, answer: 'yes', by: 'app' }]);

      // Opened again, and solved again, by a key this time: it is asked anew.
      await write(one);
      expect(await asked(one)).toMatchObject({ solution: first, answer: 'yes' });
      await ok(withKey(h.app, s.secretKey, 'PATCH', `${s.base}/conversations/${one.id}`, { state: 'solved' }));
      const second = await asked(one);
      expect(second).toMatchObject({ canRate: true, answer: null });
      expect(second!.solution > first).toBe(true);

      // By itself.
      const silent = await inApp();
      await m.admin('PATCH', s.base, { autoSolveDays: 1 });
      await reply(silent.id, 'wait');
      await release();
      await h.ctx.db.execute(sql`update support_conversations set state_since = state_since - interval '2 days', last_replied_at = last_replied_at - interval '2 days' where id = ${silent.id}`);
      await solveSilent(h.ctx, new Date());
      expect((await seen(silent)).state).toBe('solved');
      expect(await asked(silent)).toBeNull();
      expect(errorCode(await rate(silent, 'no'))).toBe('rating_closed');
      expect((await row(silent.id)).state).toBe('solved');
    });

    it('asks nothing of a reply on its way, nor of one that was taken back, nor where an Admin asks nothing, nor in Filtered', async () => {
      const one = await inApp();
      const entry = await reply(one.id);
      expect(await asked(one)).toBeNull();
      expect(errorCode(await rate(one, 'yes'))).toBe('rating_closed');
      await undo(one.id, entry);
      expect(await asked(one)).toBeNull();
      await reply(one.id);
      await release();
      expect(await asked(one)).toMatchObject({ canRate: true });

      const solution = (await asked(one))!.solution;
      const send = () => s.client('POST', `/conversations/${one.id}/rating`, { solution, answer: 'no' }, one.proof);
      await m.admin('PATCH', s.base, { ratings: false });
      expect(await asked(one)).toBeNull();
      expect(errorCode(await send())).toBe('rating_closed');
      await m.admin('PATCH', s.base, { ratings: true });
      await ok(ana.call('POST', `/conversations/${one.id}/spam`));
      expect(errorCode(await send())).toBe('rating_closed');
      expect(await ratings()).toEqual([]);
    });

    it('reopens the conversation on a No, once, and leaves it on a change back to Yes', async () => {
      await webhook();
      const one = await inApp();
      await patch(one.id, { state: 'solved' });
      await h.ctx.db.delete(supportWebhookDeliveries);
      expect((await rate(one, 'no', { comment: 'It still crashes' })).json().conversation).toMatchObject({ state: 'open', rating: { canRate: true, answer: 'no', comment: 'It still crashes' } });
      expect(await row(one.id)).toMatchObject({ state: 'open', timesReopened: 1 });
      expect((await told()).sort((a, b) => a.event.localeCompare(b.event))).toMatchObject([{ event: 'conversation.rated', answer: 'no', state: 'open' }, { event: 'conversation.state_changed', previousState: 'solved', state: 'open' }]);
      expect(JSON.stringify(await told())).not.toContain('still crashes');

      // The answer was lost, and it is sent again.
      const before = await row(one.id);
      expect((await rate(one, 'no', { comment: 'It still crashes' })).statusCode).toBe(200);
      expect((await rate(one, 'no')).json().conversation.rating.comment).toBe('It still crashes');
      expect(await row(one.id)).toEqual(before);
      expect(await told()).toHaveLength(2);

      // What was said with the other answer is not said with this one.
      expect((await rate(one, 'yes')).json().conversation).toMatchObject({ state: 'open', rating: { answer: 'yes', comment: null } });
      expect(await row(one.id)).toMatchObject({ state: 'open', timesReopened: 1 });
      expect(await told()).toHaveLength(3);
      expect(await ratings()).toHaveLength(1);
      const { entries } = await ok(ana.call('GET', `/conversations/${one.id}`));
      expect(entries.at(-1)).toMatchObject({ author: { kind: 'person' }, activity: { kind: 'state_changed', details: { from: 'solved', to: 'open', cause: 'rated_no' } } });
    });

    it('takes a No about a solution while a reply is on its way, and keeps the conversation open once that reply is taken back', async () => {
      const one = await inApp();
      await patch(one.id, { state: 'solved' });
      const entry = await reply(one.id, 'wait', 'One more thing');
      expect((await seen(one)).state).toBe('solved');
      expect((await rate(one, 'no')).json().conversation.state).toBe('open');
      await undo(one.id, entry);
      expect(await row(one.id)).toMatchObject({ state: 'open', timesReopened: 1 });
      expect(await ratings()).toMatchObject([{ answer: 'no' }]);
    });

    it('opens the conversation on a No also when another reply has followed the solution, whether it has left or not', async () => {
      // It has left, and the person had said Yes.
      const one = await inApp();
      await patch(one.id, { state: 'solved' });
      await rate(one, 'yes');
      await reply(one.id, 'wait', 'One more thing');
      await release();
      expect((await row(one.id)).state).toBe('waiting');
      expect((await rate(one, 'no')).json().conversation.state).toBe('open');
      expect((await row(one.id)).state).toBe('open');

      // It leaves after the No.
      const two = await inApp();
      await patch(two.id, { state: 'solved' });
      await reply(two.id, 'wait', 'One more thing');
      expect((await rate(two, 'no')).json().conversation.state).toBe('open');
      await release();
      expect([(await row(two.id)).state, (await seen(two)).state]).toEqual(['open', 'open']);
    });

    it('tells an open application at once that ratings were switched off', async () => {
      const one = await inApp();
      await patch(one.id, { state: 'solved' });
      const cursor = (await ok(s.client('GET', '/conversations', undefined, one.proof))).cursor;
      await m.admin('PATCH', s.base, { ratings: false });
      const again = await s.client('GET', `/conversations?cursor=${encodeURIComponent(cursor)}`, undefined, one.proof);
      expect(again.statusCode).toBe(200);
      expect(again.json().conversations[0].rating).toBeNull();
    });

    it('takes a late No about the last solution, and none about one that another followed', async () => {
      const one = await inApp();
      await patch(one.id, { state: 'solved' });
      const { solution } = (await asked(one))!;
      const send = (answer: string, at = solution) => s.client('POST', `/conversations/${one.id}/rating`, { solution: at, answer }, one.proof);
      await write(one);
      // It is open already.
      expect((await send('no')).json().conversation).toMatchObject({ state: 'open', rating: { answer: 'no' } });
      expect((await row(one.id)).timesReopened).toBe(1);
      await patch(one.id, { state: 'solved' });
      expect(errorCode(await send('yes'))).toBe('rating_closed');
      // One of their own invention.
      expect(errorCode(await send('no', new Date(Date.now() + DAY).toISOString()))).toBe('rating_closed');
      expect((await row(one.id)).state).toBe('solved');
      expect(await ratings()).toMatchObject([{ answer: 'no' }]);
    });

    it('lets the answer be changed for seven days, and refuses it after', async () => {
      const one = await inApp();
      await patch(one.id, { state: 'solved' });
      await rate(one, 'yes');
      await back('rated', one.id, 7 * DAY - 60_000);
      expect((await rate(one, 'yes', { comment: 'Well done' })).statusCode).toBe(200);
      await back('rated', one.id, 120_000);
      // The answer of a poll that found nothing new is remembered, and time alone changes this.
      await write(one);
      expect(await asked(one)).toMatchObject({ canRate: false, answer: 'yes', comment: 'Well done' });
      expect(errorCode(await rate(one, 'no'))).toBe('rating_closed');

      // A date that the database does not know.
      const never = await inApp();
      expect(errorCode(await s.client('POST', `/conversations/${never.id}/rating`, { solution: '0000-01-01T00:00:00Z', answer: 'no' }, never.proof))).toBe('rating_closed');

      // A first answer is taken for as long as the conversation can be opened again (SU-013).
      const old = await inApp();
      await patch(old.id, { state: 'solved' });
      await back('solved', old.id, 31 * DAY);
      expect(await asked(old)).toBeNull();
      expect(errorCode(await rate(old, 'no'))).toBe('rating_closed');
      expect(await ratings()).toHaveLength(1);
    });

    it('is of whoever may write in the conversation, and takes nothing else than an answer', async () => {
      const one = await inApp();
      const other = await inApp({ email: 'zoe@example.net' });
      await patch(one.id, { state: 'solved' });
      const solution = (await asked(one))!.solution;
      const send = (body: object, proof: Proof = one.proof) => s.client('POST', `/conversations/${one.id}/rating`, body, proof);
      expect(errorCode(await send({ solution, answer: 'no' }, other.proof))).toBe('conversation_not_found');
      expect(errorCode(await send({ solution, answer: 'no' }, {}))).toBe('conversation_not_found');
      expect(errorCode(await send({ solution, answer: 'no', by: 'email' }))).toBe('unknown_field');
      for (const body of [{ solution, answer: 'maybe' }, { answer: 'no' }, { solution: 'yesterday', answer: 'no' }, { solution, answer: 'no', comment: 'x'.repeat(1_001) }]) expect(errorCode(await send(body)), JSON.stringify(body).slice(0, 80)).toBe('validation_failed');

      const { requester } = await ok(ana.call('GET', `/conversations/${one.id}`));
      await ok(ana.call('POST', '/blocks', { kind: 'device', value: requester.deviceId }));
      expect(errorCode(await send({ solution, answer: 'no' }))).toBe('support_blocked');
      expect(await asked(one)).toMatchObject({ canRate: false });
      expect((await row(one.id)).state).toBe('solved');
      expect(await ratings()).toEqual([]);
    });

    it('moves with a merge, and its link leads to the conversation that is left', async () => {
      const token = await s.token('ada');
      const [one, two] = [await inApp({}, { token }), await inApp({}, { token })];
      await reply(one.id);
      await release();
      const link = linkIn((await mailed()).at(-1)!.text)!;
      await rate(one, 'yes', { comment: 'Fine' });
      await patch(two.id, { state: 'solved' });
      await ok(ana.call('POST', `/conversations/${one.id}/merge`, { into: two.id }));
      expect(await ratings()).toMatchObject([{ conversationId: two.id, answer: 'yes', comment: 'Fine' }]);
      // The later solution is the other's.
      expect((await press(h.app, link, { answer: 'no' })).body).toContain(wordsFor('en').words.ratingPage.closedTitle);
      expect(await asked(two)).toMatchObject({ canRate: true, answer: null });

      // The other way round it is the last one, and a No opens what is left.
      const three = await inApp({}, { token });
      await patch(three.id, { state: 'solved' });
      await reply(three.id, 'open', 'Look');
      await release();
      await reply(three.id);
      await release();
      const last = linkIn((await mailed()).at(-1)!.text)!;
      await ok(ana.call('POST', `/conversations/${three.id}/merge`, { into: two.id }));
      expect((await row(two.id)).state).toBe('solved');
      expect((await press(h.app, last, { answer: 'no' })).body).toContain(wordsFor('en').words.ratingPage.saved);
      expect(await row(two.id)).toMatchObject({ state: 'open' });
      expect(await ratings()).toMatchObject([{ conversationId: two.id }, { conversationId: two.id, answer: 'no', by: 'email' }]);
    });

    it('is counted in the report, and shown to the team', async () => {
      const [one, two] = [await inApp(), await inApp()];
      await patch(one.id, { state: 'solved' });
      await patch(two.id, { state: 'solved' });
      await measureChanged(h.ctx);
      await rate(one, 'yes');
      await rate(two, 'no', { comment: 'It still crashes' });
      await measureChanged(h.ctx);
      const today = new Date().toISOString().slice(0, 10);
      expect((await ok(ana.call('GET', `/report?from=${today}&to=${today}&timezone=UTC`))).current.ratings).toEqual({ answers: 2, share: null });
      const solution = (await ratings()).find(({ conversationId }) => conversationId === two.id)!.solution.toISOString();
      for (const answer of await everyClientAnswer(s, one.proof, one.id)) expect(answer).not.toContain(ana.id);
      expect((await ok(ana.call('GET', `/conversations/${two.id}`))).ratings).toMatchObject([{ solution, answer: 'no', comment: 'It still crashes', by: 'app' }]);
    });
  });

  describe('by the link of the email', () => {
    it('puts the question in the email of the requester alone, and in none of the others', async () => {
      const { id } = await m.begun();
      await ok(ana.call('POST', `/conversations/${id}/participants`, { email: 'boss@example.org' }));
      await reply(id, 'wait', 'We are looking');
      await release();
      expect((await mailed()).filter(({ text }) => linkIn(text))).toEqual([]);

      await reply(id, 'solve');
      await release();
      const emails = (await mailed()).slice(-2);
      const toPerson = emails.find(({ to }) => to.address === 'ana@example.org')!;
      const toBoss = emails.find(({ to }) => to.address === 'boss@example.org')!;
      const { question, link: words } = wordsFor('en').words.ratingPage;
      expect(toPerson.text).toMatch(new RegExp(`It is fixed\\n\\n${question.replace('?', '\\?')}\\n${words}: http://inlet\\.test/s/r/`));
      expect(toPerson.html).toContain(`<a href="http://inlet.test${linkIn(toPerson.text)}">${words}</a>`);
      for (const part of [toBoss.text, toBoss.html!]) {
        expect(part).toContain('It is fixed');
        expect(part).not.toContain('/s/r/');
        expect(part).not.toContain(question);
      }

      // One that somebody solves without a reply has no email. Nor is anybody asked where an Admin asks nothing.
      await patch(id, { state: 'open' });
      await patch(id, { state: 'solved' });
      await m.admin('PATCH', s.base, { ratings: false });
      const quiet = await m.begun({ from: 'Cy <cy@example.org>', returnPath: 'cy@example.org' });
      const count = m.fake.accepted.length;
      await reply(quiet.id);
      await release();
      expect((await mailed()).slice(count).map(({ text }) => linkIn(text))).toEqual([null]);
    });

    it('asks in an email that joins several replies, and not in one whose solution is no more', async () => {
      const joined = await inApp();
      await reply(joined.id, 'wait', 'One');
      await release();
      await reply(joined.id, 'solve', 'Two');
      await release();
      const [email] = (await mailed()).slice(-1);
      expect(email!.text).toMatch(/One\n\nTwo\n\n/);
      expect(linkIn(email!.text)).not.toBeNull();

      const again = await inApp({ email: 'cy@example.net' });
      await reply(again.id, 'solve', 'Three');
      // Within the ten seconds.
      await write(again);
      await release();
      const [last] = (await mailed()).slice(-1);
      expect(last!.text).toContain('Three');
      expect(linkIn(last!.text)).toBeNull();
    });

    it('records nothing when the link is opened, by GET or HEAD, and records the button that is pressed', async () => {
      const { id, link } = await solvedByEmail();
      const page = await visit(h.app, link);
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('Did this solve your problem?');
      expect((await visit(h.app, link, {}, 'HEAD')).statusCode).toBe(200);
      // A form that no button sent, and programs that say what they are.
      for (const answer of [await press(h.app, link), await press(h.app, link, { comment: 'x' }), await press(h.app, link, { answer: 'maybe' }), await press(h.app, link, { answer: 'no' }, { 'user-agent': 'Mozilla/5.0 Barracuda Sentinel' }), await press(h.app, link, { answer: 'no' }, { 'user-agent': '' })]) {
        expect(answer.statusCode).toBe(200);
        expect(answer.body).toContain('Did this solve your problem?');
      }
      expect(await ratings()).toEqual([]);
      expect((await row(id)).state).toBe('solved');

      const pressed = await press(h.app, link, { answer: 'no', comment: 'It still\r\ncrashes <b>' });
      expect(pressed.body).toContain(wordsFor('en').words.ratingPage.saved);
      expect(await ratings()).toMatchObject([{ conversationId: id, answer: 'no', comment: 'It still\ncrashes <b>', by: 'email' }]);
      // The seven days are from the first answer, and are not promised again.
      const again = await press(h.app, link, { answer: 'no', comment: 'It still\r\ncrashes <b>' });
      expect([again.statusCode, again.body.includes(wordsFor('en').words.ratingPage.saved)]).toEqual([200, false]);
      expect((await row(id)).state).toBe('open');
      // Whoever has the link is told nothing of what was said.
      expect((await visit(h.app, link)).body).not.toContain('crashes');

      expect((await press(h.app, link, { answer: 'yes' })).statusCode).toBe(200);
      expect(await ratings()).toMatchObject([{ answer: 'yes', comment: null }]);
      expect((await row(id)).state).toBe('open');
      await back('rated', id, 8 * DAY);
      expect((await press(h.app, link, { answer: 'no' })).body).toContain(wordsFor('en').words.ratingPage.closedTitle);
      expect((await visit(h.app, link)).body).toContain(wordsFor('en').words.ratingPage.closedTitle);
      expect(await ratings()).toMatchObject([{ answer: 'yes' }]);
    });

    it('takes no more than 1,000 characters, and nothing from who is blocked', async () => {
      const { link, person } = await solvedByEmail();
      await press(h.app, link, { answer: 'yes', comment: 'é'.repeat(2_000) });
      expect((await ratings())[0]!.comment).toBe('é'.repeat(1_000));
      expect((await press(h.app, link, { answer: 'no', comment: 'x'.repeat(100_000) })).statusCode).toBe(413);
      await ok(ana.call('POST', '/blocks', { kind: 'address', value: person.email! }));
      expect((await press(h.app, link, { answer: 'no' })).body).toContain(wordsFor('en').words.ratingPage.closedTitle);
      expect(await ratings()).toMatchObject([{ answer: 'yes' }]);
    });

    it('opens to its own token alone, which is in no log, no answer to the team, no webhook and no export', async () => {
      const { id, link, email } = await solvedByEmail();
      const secret = link.split('.').at(-1)!;
      expect(secret).toMatch(/^r[a-z2-7]{26}$/);
      const [, , , token] = link.split('/') as [string, string, string, string];
      const [conversation, at] = token.split('.') as [string, string];
      const another = await m.begun({ from: 'Cy <cy@example.org>', returnPath: 'cy@example.org' });
      for (const wrong of [`${conversation}.${at}.${secret.slice(0, -1)}${secret.endsWith('a') ? 'b' : 'a'}`, `${conversation}.${at}0.${secret}`, `${another.id}.${at}.${secret}`, `${conversation}.${at}`, `cnv_x.${at}.${secret}`, 'x'.repeat(5_000), '%00']) {
        expect((await visit(h.app, `/s/r/${wrong}`)).statusCode, wrong.slice(0, 80)).toBe(404);
        expect((await press(h.app, `/s/r/${wrong}`, { answer: 'no' })).statusCode).toBe(404);
      }
      expect(await ratings()).toEqual([]);

      // Stored nowhere either, but as what it is made of.
      expect(JSON.stringify(await h.ctx.db.select().from(supportEmails))).not.toContain(secret);
      await m.admin('POST', `${s.base}/webhooks`, { name: 'All', url: 'https://hooks.example.com/t', events: ['*'] });
      await press(h.app, link, { answer: 'no' });
      // Their mail program quotes the whole of it, as text and as HTML.
      const to = m.replyTo;
      const [person] = [await m.requester(id)];
      const quoted = email.text.split('\n').map((line) => `> ${line}`).join('\r\n');
      const html = `<p>No</p><blockquote>${email.html}</blockquote>`;
      const original = Buffer.from(['From: Ana <ana@example.org>', `To: ${await to(person!.id)}`, 'Subject: Re: It does not start', 'Message-ID: <again@example.org>', 'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary=b', '', '--b', 'Content-Type: text/plain; charset=utf-8', '', `It still fails\r\n\r\n${quoted}`, '--b', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(html).toString('base64').replace(/.{76}/g, '$&\r\n'), '--b--'].join('\r\n'));
      await m.arrive({ to: await to(person!.id), original });
      const [entry] = (await m.messages(id)).slice(-1);
      expect(entry!.text).toContain('It still fails');
      const answers = [
        await ok(ana.call('GET', `/conversations/${id}`)), (await asAdmin(h, 'GET', `${s.base}/conversations/${id}/entries/${entry!.id}/html`)).body, (await asAdmin(h, 'GET', `${s.base}/conversations/${id}/entries/${entry!.id}/original`)).body,
        (await asAdmin(h, 'GET', `${s.base}/export?format=json`)).body, (await asAdmin(h, 'GET', `${s.base}/export?format=csv`)).body, await ok(ana.call('POST', '/export/person', { kind: 'address', id: 'ana@example.org' })),
        await h.ctx.db.select().from(supportWebhookDeliveries), await h.ctx.db.select().from(supportEntries), logged,
      ];
      expect(JSON.stringify(answers)).not.toContain(secret);
      expect(logged.join('')).toContain('/s/r/:token');
    });

    it('answers as for an unknown address once the conversation or its database is gone, and during a hold records all the same', async () => {
      const [one, two] = [await solvedByEmail(), await solvedByEmail()];
      const unknown = await visit(h.app, '/s/r/cnv_7h2k9m4q1x0b.k3j.raaaaaaaaaaaaaaaaaaaaaaaaaa');
      expect(unknown.statusCode).toBe(404);
      const admin = (method: 'DELETE' | 'POST', path: string, body: object) => ok(asAdmin(h, method, path, body));
      await admin('DELETE', `${s.base}/conversations/${one.id}`, { confirm: String((await row(one.id)).number) });
      for (const answer of [await visit(h.app, one.link), await press(h.app, one.link, { answer: 'no' })]) expect([answer.statusCode, answer.body]).toEqual([404, unknown.body]);

      // A restored deployment that nobody has released: a person answers, and nothing leaves.
      const label = h.ctx.env.INLET_EMAIL_HOLD;
      h.ctx.env.INLET_EMAIL_HOLD = 'restored';
      try {
        expect((await press(h.app, two.link, { answer: 'no' })).statusCode).toBe(200);
      } finally {
        h.ctx.env.INLET_EMAIL_HOLD = label;
      }
      expect(await ratings()).toMatchObject([{ conversationId: two.id, answer: 'no' }]);
      await h.ctx.db.delete(supportDatabases).where(eq(supportDatabases.id, s.databaseId));
      expect((await press(h.app, two.link, { answer: 'yes' })).body).toBe(unknown.body);
    });

    it('takes the comment of whoever had an address out of the conversation that stays, and keeps the answer', async () => {
      const { id, person, link } = await solvedByEmail();
      await press(h.app, link, { answer: 'no', comment: 'My own words' });
      await patch(id + `/participants/${person!.id}`, { email: 'ana@new.example' });
      await ok(asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures`, { kind: 'address', id: 'ana@example.org', confirm: 'ana@example.org', databases: [s.databaseId] }));
      expect(await ratings()).toMatchObject([{ conversationId: id, answer: 'no', comment: null }]);
    });

    it('takes the comment out with an erasure, and has it in the export of the person', async () => {
      const { id, link } = await solvedByEmail();
      await press(h.app, link, { answer: 'no', comment: 'The harbour gate' });
      const person = await ok(ana.call('POST', '/export/person', { kind: 'address', id: 'ana@example.org' }));
      expect(person.conversations[0].ratings).toMatchObject([{ answer: 'no', comment: 'The harbour gate', by: 'email' }]);
      expect((await ok(asAdmin(h, 'GET', `${s.base}/export?format=json`))).conversations[0].ratings).toMatchObject([{ answer: 'no', comment: 'The harbour gate' }]);
      const [header, line] = (await asAdmin(h, 'GET', `${s.base}/export?format=csv`)).body.split('\r\n');
      expect(header).toMatch(/,rating,rating_comment$/);
      expect(line).toMatch(/,no,The harbour gate$/);
      await ok(asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures`, { kind: 'address', id: 'ana@example.org', confirm: 'ana@example.org', databases: [s.databaseId] }));
      expect(await ratings()).toEqual([]);
      expect(await row(id)).toBeUndefined();
      expect((await visit(h.app, link)).statusCode).toBe(404);
    });

    it('limits what one link changes in an hour, and never whoever opens it', async () => {
      const { link } = await solvedByEmail();
      const env = h.ctx.env as { INLET_DISABLE_RATE_LIMITS: boolean };
      env.INLET_DISABLE_RATE_LIMITS = false;
      try {
        for (let i = 0; i < 10; i += 1) expect((await press(h.app, link, { answer: i % 2 ? 'yes' : 'no' })).statusCode).toBe(200);
        const over = await press(h.app, link, { answer: 'no' });
        expect(over.statusCode).toBe(429);
        expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
        expect((await visit(h.app, link)).statusCode).toBe(200);
        expect(await ratings()).toMatchObject([{ answer: 'yes' }]);
      } finally {
        env.INLET_DISABLE_RATE_LIMITS = true;
      }
    });

    it('has the page in the languages of the emails, without a cookie or a script', async () => {
      const { id, link } = await solvedByEmail();
      for (const language of WORDS_LANGUAGES) {
        await h.ctx.db.update(c).set({ language }).where(eq(c.id, id));
        const page = await visit(h.app, link, { 'accept-language': 'en' });
        const { question, yes, no, comment } = wordsFor(language).words.ratingPage;
        expect(page.body).toContain(`<html lang="${language}" dir="${language === 'ar' ? 'rtl' : 'ltr'}">`);
        for (const words of [question, yes, no, comment]) expect(page.body.replaceAll('&#39;', "'")).toContain(words);
      }
      const page = await visit(h.app, link);
      expect(page.headers['set-cookie']).toBeUndefined();
      expect(page.body).not.toMatch(/<script|javascript:|https?:\/\//);
      expect(page.headers).toMatchObject({ 'cache-control': expect.stringContaining('no-store'), 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' });
      expect(page.headers['content-security-policy']).toContain("default-src 'none'");
      // Nothing of the conversation, of the person or of the team's members.
      for (const word of ['It does not start', 'ana@example.org', 'It is fixed', id]) expect(page.body).not.toContain(word);
    });
  });
});
