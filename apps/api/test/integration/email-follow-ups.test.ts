import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { emailActivity, emailConsentRecords, emailMessages, emailRecipients, emailSendBatches, emailSendings } from '../../src/db/schema.js';
import { retryFailures } from '../../src/services/email/follow-ups.js';
import { runEmailRetention } from '../../src/services/email/retention.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { stageMessages } from '../../src/services/email/staging.js';
import { changeMessages } from '../../src/services/email/states.js';
import { errorCode, errorDetails } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { interrupted } from '../setup/interrupted.js';
import { fakeEvents } from '../setup/mail-events.js';
import { countersAndTruth, databaseRow, deliver, messagesOf, stateCounts } from '../setup/mail.js';
import { addPeople, sendingRow } from '../setup/sendings.js';

/** What a sending left, reached by another (EM-218), and what failed, sent again in place (EM-226): nobody twice, unless a person said so. */
describe('follow-ups and retries', () => {
  let h: Harness;
  let c: Campaigns;
  let fake: FakeProvider;
  const provider = fakeEvents(() => h, () => c.connectionId);

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    c = await campaigns(h);
  });

  const people = (n: number, prefix = 'p') => addPeople(h.ctx, c.id, n, { prefix, lists: [c.listId] });
  const byHand = (percent: number) => ({ steps: [{ percent }, { rest: true }], release: 'by_hand' });
  const send = (id: string, confirmRecipientCount: number) => c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount });
  const started = async (confirmRecipientCount: number, more: object = {}): Promise<string> => {
    const { id } = await c.write(more);
    await send(id, confirmRecipientCount);
    await c.leave();
    return id;
  };
  const release = async (id: string, n: number) => {
    const { nextWave: { number: wave } } = await c.read(id);
    await c.ok('POST', `/sendings/${id}/release`, { people: n, wave, confirmRecipientCount: n });
    await c.leave();
  };
  const follow = (id: string, what: string, more: object = {}) => c.act(id, 'follow-up', { what, ...more });
  const followed = async (id: string, what: string, more: object = {}): Promise<string> => {
    const answer = await follow(id, what, more);
    expect(answer.statusCode, answer.body).toBe(201);
    // It has the plan of the first one, which was by hand.
    await c.ok('PATCH', `/campaigns/${answer.json().id}`, { revision: 0, plan: null });
    return answer.json().id;
  };
  const reach = async (id: string): Promise<number> => (await c.ok('POST', `/sendings/${id}/preflight`, {})).recipients;
  const got = () => fake.accepted.map(({ to: { address } }) => address).toSorted();
  const refusing = (...addresses: string[]) => {
    fake.answer = ({ messages }) => (addresses.includes(messages[0]!.to.address) ? every(messages, { outcome: 'rejected', diagnostic: 'No' }) : undefined);
  };
  const conflict = (answer: { statusCode: number; body: string }) => expect([answer.statusCode, errorCode(answer)]).toEqual([409, 'sending_state_conflict']);
  const over = async (id: string) => {
    await c.ok('POST', `/sendings/${id}/stop`);
    await c.leave();
  };

  describe('a follow-up (EM-218)', () => {
    /**
     * Twelve people in two waves. Of the first six one is refused, and nobody knows of another, who got nothing. Of the others two are over the cap,
     * and four are never released. Three join meanwhile.
     */
    async function leaves() {
      const ids = await people(12);
      const { id } = await c.write({ plan: byHand(50) });
      await send(id, 12);
      await drainSendings(h.ctx);
      const messages = await messagesOf(h.ctx, c.id);
      const at = (place: number) => messages.find((message) => message.place === place)!.address!;
      fake.answer = ({ messages: [one] }) => (one!.to.address === at(1) ? every([one], { outcome: 'rejected', diagnostic: 'No' }) : one!.to.address === at(2) ? every([one], { outcome: 'unknown', diagnostic: 'Lost' }) : undefined);
      await release(id, 6);
      await h.ctx.db.transaction((tx) => changeMessages(tx, messages.filter(({ place }) => place === 7 || place === 8).map((message) => message.id), () => ({ state: 'skipped', stateReason: 'frequency_cap' })));
      await people(3, 'late');
      await over(id);
      fake.answer = () => undefined;
      return { id, ids, at };
    }

    it('each way forward writes to nobody twice', async () => {
      const { id, at } = await leaves();
      expect(got()).toHaveLength(4);
      const numbers: Record<string, number> = {};
      const all: string[] = [];
      for (const what of ['capped', 'joined_since', 'not_released', 'not_received']) {
        const more = what === 'not_received' ? { mayReceiveTwice: true } : {};
        // Two people had the same idea.
        for (let n = 0; n < 2; n += 1) all.push(await followed(id, what, more));
        numbers[what] = await reach(all.at(-1)!);
      }
      expect(numbers).toEqual({ capped: 2, joined_since: 3, not_released: 4, not_received: 2 });
      // One of the capped is refused this time, and is what the follow-up of the follow-up is for.
      refusing(at(7));
      for (const one of all) await send(one, await reach(one));
      await c.leave();
      expect(got()).toHaveLength(4 + 11 - 1);
      expect(new Set(got()).size).toBe(14);
      expect([...got(), at(7)].toSorted()).toEqual((await messagesOf(h.ctx, c.id)).filter(({ sendingId }) => sendingId === id).map(({ address }) => address!).concat(['late1@example.com', 'late2@example.com', 'late3@example.com']).toSorted());
      // The second of each found nobody left, and says so.
      const states = await Promise.all(all.map(async (one) => (await c.read(one)).state));
      expect(states.filter((state) => state === 'held')).toHaveLength(4);

      fake.answer = () => undefined;
      const [first] = await Promise.all(all.slice(0, 2).map(async (one) => ({ one, state: (await c.read(one)).state }))).then((read) => read.filter(({ state }) => state !== 'held'));
      const again = await followed(first!.one, 'not_received');
      const other = await followed(id, 'capped');
      expect([await reach(again), await reach(other)]).toEqual([1, 0]);
      await send(again, 1);
      await c.leave();
      expect(got()).toHaveLength(15);
      expect(new Set(got()).size).toBe(15);
      expect((await c.read(again)).followsId).toBe(first!.one);
    }, 60_000);

    it('two of one kind that begin at the same instant share nobody', async () => {
      const { id } = await leaves();
      const [a, b] = [await followed(id, 'not_released'), await followed(id, 'not_released')];
      await send(a, 4);
      await send(b, 4);
      await Promise.all([drainSendings(h.ctx), drainSendings(h.ctx)]);
      await c.leave();
      expect(got()).toHaveLength(8);
      expect(new Set(got()).size).toBe(8);
    });

    it('is a draft of its own, linked to the first, with what it said and none of who it was for', async () => {
      await people(4);
      const id = await started(3, { holdoutPercent: 25, audience: { tags: [], exclude: { tags: ['staff'] } }, plan: byHand(50), guard: { bouncePercent: 1, complaintPercent: null } });
      await release(id, 1);
      await over(id);
      const made = (await follow(id, 'not_released')).json();
      expect(made).toMatchObject({ state: 'draft', name: 'Spring (follow-up)', followsId: id, followsWhat: 'not_released', draft: { holdoutPercent: 0, plan: byHand(50), guard: { bouncePercent: 1 }, audience: { tags: [], exclude: { tags: ['staff'] } } } });
      expect(made.key).not.toBe((await c.read(id)).key);
      // Whoever is held out of the first stays so.
      expect(await reach(made.id)).toBe(2);
    });

    it('its copy follows too, and never writes to the whole list', async () => {
      const { id } = await leaves();
      const one = await followed(id, 'capped');
      const copy = await c.ok('POST', `/campaigns/${one}/duplicate`);
      expect(copy).toMatchObject({ followsId: id, followsWhat: 'capped' });
      expect([await reach(one), await reach(copy.id)]).toEqual([2, 2]);
      expect((await c.ok('POST', `/campaigns/${one}/audience`, {})).recipients).toBe(2);
    });

    it('some may have received it: it asks to be told that they may twice, and names no number to a key', async () => {
      const { id } = await leaves();
      const answer = await follow(id, 'not_received');
      expect([answer.statusCode, errorCode(answer), errorDetails(answer)]).toMatchObject([400, 'confirmation_mismatch', [{ path: 'mayReceiveTwice' }]]);
      // A key writes one, as any draft, and does not send it.
      const byKey = await c.byKey('POST', `/sendings/${id}/follow-up`, { what: 'capped' });
      expect(byKey.statusCode).toBe(201);
      expect(errorCode(await c.byKey('POST', `/sendings/${byKey.json().id}/send`, { confirmRecipientCount: 2 }))).toBe('key_sending_disabled');
    });

    it('waits until the first is over, and one that failed goes back to being a draft instead', async () => {
      await people(4);
      const id = await started(4, { plan: byHand(50) });
      conflict(await follow(id, 'not_received'));
      await c.ok('POST', `/sendings/${id}/stop`);
      // Stopped, its last messages are not canceled yet.
      conflict(await follow(id, 'not_released'));
      await c.leave();
      expect((await follow(id, 'not_released')).statusCode).toBe(201);
      fake.answer = ({ messages }) => every(messages, { outcome: 'rejected', diagnostic: 'No' });
      const failed = await started(4);
      expect((await c.read(failed)).state).toBe('failed');
      conflict(await follow(failed, 'not_received'));
      expect((await c.ask('DELETE', `/sendings/${failed}/schedule`)).statusCode).toBe(200);
    });

    it('stopped before everybody had their message, the others are among those it was stopped before', async () => {
      await people(6);
      const { id } = await c.write();
      await send(id, 6);
      await h.ctx.db.execute(sql`update email_sendings set state = 'paused', paused_by = 'person' where id = ${id}`);
      await drainSendings(h.ctx);
      await h.ctx.db.execute(sql`update email_sendings set state = 'sending', paused_by = null where id = ${id}`);
      await drainSendings(h.ctx);
      // As a server that died after the first four of the only batch would leave it.
      await h.ctx.db.execute(sql`delete from email_messages where sending_id = ${id} and place > 4`);
      await h.ctx.db.execute(sql`update email_sendings set staged_place = 4, staged_at = null where id = ${id}`);
      await over(id);
      expect(await stageMessages(h.ctx, id)).toBe(true);
      expect(await reach(await followed(id, 'not_released'))).toBe(6);
    });

    it('a family is deleted together, once every one of it is over, so that none is left to write twice', async () => {
      // B and D follow the first, and C follows B.
      const { id, at } = await leaves();
      const b = await followed(id, 'capped');
      refusing(at(7));
      await send(b, 2);
      await c.leave();
      fake.answer = () => undefined;
      const d = await followed(id, 'capped');
      const third = await followed(b, 'not_received');
      await c.ok('PUT', `/sendings/${third}/schedule`, { local: '2030-01-01T09:00', timezone: 'UTC', confirmRecipientCount: 1 });
      // One that left says alone whom it reached.
      conflict(await c.ask('DELETE', `/campaigns/${b}`));
      expect((await c.read(id)).followUps).toBe(3);
      const waiting = await c.ask('DELETE', `/campaigns/${id}`);
      conflict(waiting);
      expect(waiting.body).toContain('1 of the 3');
      expect(await h.ctx.db.select().from(emailSendings)).toHaveLength(4);
      await c.ok('DELETE', `/sendings/${third}/schedule`);
      expect(await c.ok('DELETE', `/campaigns/${id}`)).toEqual({ deleted: true, followUps: 3 });
      expect(await h.ctx.db.select().from(emailSendings)).toEqual([]);
      for (const gone of [b, d, third]) expect((await c.ask('GET', `/campaigns/${gone}`)).statusCode).toBe(404);
      expect(await c.leave()).toBeUndefined();
      expect(new Set(got()).size).toBe(got().length);
    });

    it('a draft that follows is deleted alone, and the first stays', async () => {
      const { id } = await leaves();
      expect(await c.ok('DELETE', `/campaigns/${await followed(id, 'capped')}`)).toEqual({ deleted: true, followUps: 0 });
      expect((await c.read(id)).followUps).toBe(0);
    });

    it('one whose first is gone all the same is for nobody, and never for everybody', async () => {
      const { id } = await leaves();
      const one = await followed(id, 'joined_since');
      await h.ctx.db.delete(emailSendings).where(eq(emailSendings.id, id));
      const { sendable, checks, recipients } = await c.ok('POST', `/sendings/${one}/preflight`, {});
      expect([sendable, recipients, checks.find(({ check }: { check: string }) => check === 'audience').status]).toEqual([false, null, 'failure']);
    });

    it.each(['refused', 'stopped'] as const)('nobody is lost along a chain: given up by the first, %s in the second, reached by the third, once', async (what) => {
      await people(4);
      const id = await started(4);
      const [x, y, ...others] = await messagesOf(h.ctx, c.id);
      await provider.happens(provider.event('failed', x!.id), provider.event('failed', y!.id), ...others.map((one) => provider.event('delivered', one.id)));
      const b = (await follow(id, 'not_received')).json().id;
      await c.ok('PATCH', `/campaigns/${b}`, { revision: 0, plan: byHand(50) });
      await send(b, 2);
      await drainSendings(h.ctx);
      const last = (await messagesOf(h.ctx, c.id)).find(({ sendingId, place }) => sendingId === b && place === 2)!;
      await release(b, 1);
      if (what === 'refused') {
        refusing(last.address!);
        await release(b, 1);
        fake.answer = () => undefined;
      } else await over(b);
      const third = await followed(b, what === 'refused' ? 'not_received' : 'not_released');
      const again = await followed(id, 'not_received');
      expect([await reach(third), await reach(again)]).toEqual([1, 0]);
      // Once what the first one did of them has expired, only that it was accepted is known, and they are left alone.
      const first = (await messagesOf(h.ctx, c.id)).find(({ sendingId, address }) => sendingId === id && address === last.address)!;
      await h.ctx.db.delete(emailMessages).where(eq(emailMessages.id, first.id));
      expect(await reach(third)).toBe(0);
      await h.ctx.db.insert(emailMessages).values(first);
      await send(third, 1);
      await c.leave();
      expect(got().filter((address) => address === last.address)).toHaveLength(2);
      expect(await reach(await followed(b, 'not_received'))).toBe(0);
    });

    it('whoever joins again is not new to what is further up: one nobody knows of there is not written to without a word', async () => {
      const ids = await people(4);
      const { id } = await c.write({ plan: byHand(50) });
      await send(id, 4);
      await drainSendings(h.ctx);
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'Lost' });
      await release(id, 1);
      fake.answer = () => undefined;
      await release(id, 1);
      await over(id);
      const lost = (await messagesOf(h.ctx, c.id)).find(({ state }) => state === 'unknown')!;
      expect(ids).toContain(lost.contactId);
      const b = await followed(id, 'not_released');
      await send(b, 2);
      await c.leave();
      // They left and came back by confirming, which only a reader can do.
      await h.ctx.db.execute(sql`update email_subscriptions set since = now() where contact_id = ${lost.contactId} and list_id = ${c.listId}`);
      await people(1, 'late');
      const third = await followed(b, 'joined_since');
      expect(await reach(third)).toBe(1);
      await send(third, 1);
      await c.leave();
      expect(got()).toContain('late1@example.com');
      expect(got()).not.toContain(lost.address);
      expect(await reach(await followed(id, 'not_received', { mayReceiveTwice: true }))).toBe(1);
    });

    it('drawn and then held, it is updated: those it was drawn for are its own to draw again', async () => {
      const { id } = await leaves();
      const one = (await follow(id, 'not_released')).json().id;
      await send(one, 4);
      await drainSendings(h.ctx);
      expect((await c.act(one, 'hold')).statusCode).toBe(200);
      expect((await c.ok('POST', `/campaigns/${one}/audience`, {})).recipients).toBe(4);
      expect((await c.act(one, 'update-scheduled', { confirmRecipientCount: 4 })).json()).toMatchObject({ state: 'held', audience: null });
      await c.ok('POST', `/sendings/${one}/confirm`, { confirmRecipientCount: 4 });
      await c.leave();
      await release(one, 4);
      expect(got()).toHaveLength(8);
      expect(new Set(got()).size).toBe(8);
    });

    it('accepted, given up by the provider, sent again and stopped before that: a follow-up reaches them, once', async () => {
      await people(4);
      const { id } = await c.write({ plan: byHand(50) });
      await send(id, 4);
      await drainSendings(h.ctx);
      await release(id, 2);
      const [one, other] = (await messagesOf(h.ctx, c.id)).filter(({ state }) => state === 'accepted');
      await provider.happens(provider.event('failed', one!.id), provider.event('delivered', other!.id));
      await c.ok('POST', `/sendings/${id}/pause`, {});
      await c.ok('POST', `/sendings/${id}/retry-failures`, { confirmRecipientCount: 1 });
      await over(id);
      const [a, b] = [await followed(id, 'not_released'), await followed(id, 'not_received')];
      expect([await reach(a), await reach(b)]).toEqual([3, 0]);
      await send(a, 3);
      await c.leave();
      const all = got();
      // The provider took the first one, and gave it up.
      expect(all.filter((address) => address === one!.address)).toHaveLength(2);
      expect([all.length, new Set(all).size]).toEqual([5, 4]);
      expect(await reach(await followed(id, 'not_released'))).toBe(0);
    });

    it('to exclude who received the first excludes who its follow-ups reached', async () => {
      const { id } = await leaves();
      const one = await followed(id, 'not_released');
      await send(one, 4);
      await c.leave();
      const next = await c.write({ audience: { exclude: { sendings: [id] } } });
      expect(await reach(next.id)).toBe(15 - 8);
    });

    it('an issue’s has no page of its own', async () => {
      await people(2);
      await h.ctx.db.execute(sql`insert into email_newsletters (id, email_database_id, list_id, name, slug, timezone, default_language) values ('nws_1', ${c.id}, ${c.listId}, 'Notes', 'notes', 'UTC', 'en')`);
      const id = await started(2);
      const issue = newId('emailIssue');
      await h.ctx.db.insert(emailSendings).values({ ...(await sendingRow(h.ctx, id)), id: issue, kind: 'issue', newsletterId: 'nws_1', slug: 'first', key: null });
      const made = (await follow(issue, 'joined_since')).json();
      expect(made).toMatchObject({ kind: 'issue', draft: { public: false } });
      expect(await sendingRow(h.ctx, made.id)).toMatchObject({ slug: null, public: false, newsletterId: 'nws_1' });
    });

    it('leaves out what the guard named: an import when most of it came from there, and the domains otherwise (EM-263)', async () => {
      const ids = await people(100);
      await h.ctx.db.execute(sql`insert into email_imports (id, email_database_id, kind, state, bytes, actor_user_id) values ('imp_old', ${c.id}, 'contacts', 'finished', 1, 'usr_1')`);
      await h.ctx.db.insert(emailConsentRecords).values(ids.slice(0, 40).map((contactId) => ({ contactId, listId: c.listId, state: 'subscribed' as const, source: 'import' as const, importId: 'imp_old' })));
      const stoppedBy = async (bad: (contact: string) => boolean): Promise<string> => {
        const id = await started(await reach((await c.write()).id), { plan: byHand(80) });
        await release(id, 60);
        const sent = await h.ctx.db.select().from(emailMessages).where(and(eq(emailMessages.sendingId, id), eq(emailMessages.state, 'accepted')));
        await provider.happens(...sent.filter(({ contactId }) => bad(contactId!)).slice(0, 12).map((row) => provider.event('bounced', row.id, { bounceClass: 'hard' })));
        await drainSendings(h.ctx);
        expect((await c.read(id)).state).toBe('paused');
        await over(id);
        return id;
      };
      const imported = new Set(ids.slice(0, 40));
      const one = await stoppedBy((contact) => imported.has(contact));
      expect((await c.read(one)).guardCause).toEqual({ imports: ['imp_old'], domains: [] });
      const [whole, without] = [await followed(one, 'not_released'), await followed(one, 'not_released', { excludeCause: true })];
      expect((await c.read(without)).draft.audience.exclude).toMatchObject({ imports: ['imp_old'], domains: [] });
      const left = (await h.ctx.db.select({ contactId: emailMessages.contactId }).from(emailMessages).where(and(eq(emailMessages.sendingId, one), eq(emailMessages.state, 'canceled')))).map(({ contactId }) => contactId!);
      expect([await reach(whole), await reach(without)]).toEqual([left.length, left.filter((contact) => !imported.has(contact)).length]);
      const other = await stoppedBy((contact) => !imported.has(contact));
      expect((await c.read(await followed(other, 'not_released', { excludeCause: true }))).draft.audience.exclude).toMatchObject({ domains: ['example.com'] });
      // One that no guard paused names no cause.
      const quiet = await started(await reach((await c.write()).id), { plan: byHand(50) });
      await over(quiet);
      expect((await c.read(quiet)).guardCause).toBeNull();
      expect(errorCode(await follow(quiet, 'not_released', { excludeCause: true }))).toBe('validation_failed');
      // An import that is not there is refused, and never left out of what is excluded.
      const typo = await c.write({ audience: { exclude: { imports: ['imp_none'] } } });
      expect((await c.ok('POST', `/sendings/${typo.id}/preflight`, {})).recipients).toBeNull();
    });
  });

  describe('failed messages, sent again in place (EM-226)', () => {
    const retry = (id: string, body: object = {}) => c.act(id, 'retry-failures', body);

    it('once the cause is gone, between two waves and while it is paused: each once more, by the number of people', async () => {
      await people(6);
      refusing('p1@example.com', 'p2@example.com', 'p3@example.com');
      const id = await started(6, { plan: byHand(50) });
      await release(id, 5);
      const failed = (await stateCounts(h.ctx, c.id)).failed!;
      expect(failed).toBeGreaterThan(1);
      const unsaid = await retry(id);
      expect([errorCode(unsaid), errorDetails(unsaid)]).toMatchObject(['recipient_count_mismatch', [{ message: String(failed) }]]);
      await c.ok('POST', `/sendings/${id}/pause`, {});
      fake.answer = () => undefined;
      expect((await retry(id, { confirmRecipientCount: failed })).json()).toMatchObject({ state: 'paused', retried: { queued: failed, contentRemoved: 0, unknown: 0 } });
      await c.leave();
      expect(got()).toHaveLength(5 - failed);
      await c.ok('POST', `/sendings/${id}/resume`, {});
      await c.leave();
      expect(got()).toHaveLength(5);
      expect(new Set(got()).size).toBe(5);
      const { counted, truth } = await countersAndTruth(h.ctx, c.id);
      expect(counted).toEqual(truth);
      const kinds = (await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.subjectId, id))).map(({ kind }) => kind);
      expect(kinds.filter((kind) => kind === 'sending_retried')).toHaveLength(1);
    });

    it('one whose content is no longer kept is not sent again, is counted, and the answer says so', async () => {
      await people(4);
      await c.ok('PATCH', '', { retention: { contentDays: 0 } });
      refusing('p1@example.com', 'p2@example.com', 'p3@example.com', 'p4@example.com');
      const id = await started(4, { plan: byHand(50) });
      await release(id, 2);
      await h.ctx.db.execute(sql`update email_messages set last_attempt_at = now() - interval '1 hour' where state = 'failed'`);
      await runEmailRetention(h.ctx);
      await release(id, 1);
      fake.answer = () => undefined;
      expect((await retry(id, { confirmRecipientCount: 1 })).json().retried).toEqual({ queued: 1, contentRemoved: 2, unknown: 0, beingRepeated: 0 });
      await c.leave();
      expect([got().length, (await stateCounts(h.ctx, c.id)).failed]).toEqual([1, 2]);
    });

    it('an unknown one only when a person accepts that somebody may receive it twice, and not while its batch goes again under its key', async () => {
      await people(4);
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'Lost' });
      const id = await started(4, { plan: byHand(50) });
      await release(id, 2);
      fake.answer = () => undefined;
      expect((await retry(id, { confirmRecipientCount: 0 })).json().retried).toEqual({ queued: 0, contentRemoved: 0, unknown: 2, beingRepeated: 0 });
      await c.leave();
      expect(got()).toEqual([]);
      const [batch] = await h.ctx.db.select().from(emailSendBatches);
      await h.ctx.db.update(emailSendBatches).set({ idempotencyKey: 'key', resolveAt: new Date(Date.now() + 60_000) }).where(eq(emailSendBatches.id, batch!.id));
      expect((await retry(id, { mayReceiveTwice: true, confirmRecipientCount: 1 })).json().retried).toEqual({ queued: 1, contentRemoved: 0, unknown: 0, beingRepeated: 1 });
      await c.leave();
      expect(got()).toHaveLength(1);
    });

    it('stopped before it leaves again, an unknown one is still unknown, and the sending ends', async () => {
      await people(2);
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'Lost' });
      const id = await started(2, { plan: byHand(50) });
      await release(id, 1);
      await c.ok('POST', `/sendings/${id}/pause`, {});
      expect((await retry(id, { mayReceiveTwice: true, confirmRecipientCount: 1 })).statusCode).toBe(200);
      await c.ok('POST', `/sendings/${id}/stop`);
      await drainSendings(h.ctx);
      expect([await stateCounts(h.ctx, c.id), (await c.read(id)).finishedAt === null]).toEqual([{ unknown: 1, canceled: 1 }, false]);
    });

    it('requeued and held, one that may have left still keeps its sending from being a draft again', async () => {
      await people(2);
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'Lost' });
      const id = await started(2, { plan: byHand(50) });
      await release(id, 1);
      await c.ok('POST', `/sendings/${id}/pause`, {});
      await retry(id, { mayReceiveTwice: true, confirmRecipientCount: 1 });
      await h.ctx.db.update(emailSendings).set({ state: 'held', heldReason: 'key_sending_off', heldAt: new Date(), pausedBy: null }).where(eq(emailSendings.id, id));
      conflict(await c.ask('DELETE', `/sendings/${id}/schedule`));
    });

    it('proved delivered while it waits to leave again, it does not', async () => {
      await people(2);
      refusing('p1@example.com', 'p2@example.com');
      const id = await started(2, { plan: byHand(50) });
      await release(id, 1);
      const [failed] = (await messagesOf(h.ctx, c.id)).filter(({ state }) => state === 'failed');
      await c.ok('POST', `/sendings/${id}/pause`, {});
      fake.answer = () => undefined;
      await retry(id, { confirmRecipientCount: 1 });
      await provider.happens(provider.event('delivered', failed!.id));
      await c.ok('POST', `/sendings/${id}/resume`, {});
      await deliver(h.ctx);
      expect([got(), await stateCounts(h.ctx, c.id)]).toEqual([[], { delivered: 1, pending: 1 }]);
    });

    it('proved delivered after a stop canceled its second attempt, it was delivered, and no follow-up writes to them', async () => {
      await people(2);
      const id = await started(2, { plan: byHand(50) });
      await release(id, 1);
      const [one] = (await messagesOf(h.ctx, c.id)).filter(({ state }) => state === 'accepted');
      await provider.happens(provider.event('failed', one!.id));
      await c.ok('POST', `/sendings/${id}/pause`, {});
      await retry(id, { confirmRecipientCount: 1 });
      await over(id);
      expect(await stateCounts(h.ctx, c.id)).toEqual({ canceled: 2 });
      await provider.happens(provider.event('delivered', one!.id));
      expect(await stateCounts(h.ctx, c.id)).toEqual({ canceled: 1, delivered: 1 });
      expect([await reach(await followed(id, 'not_released')), await reach(await followed(id, 'not_received'))]).toEqual([1, 0]);
      const { counted, truth } = await countersAndTruth(h.ctx, c.id);
      expect(counted).toEqual(truth);
    });

    it('two people press it, and each message goes once more', async () => {
      await people(8);
      refusing(...Array.from({ length: 8 }, (_, i) => `p${i + 1}@example.com`));
      const id = await started(8, { plan: byHand(50) });
      await release(id, 6);
      fake.answer = () => undefined;
      await Promise.all([retry(id, { confirmRecipientCount: 6 }), retry(id, { confirmRecipientCount: 6 }), deliver(h.ctx)]);
      await c.leave();
      expect(got()).toHaveLength(6);
      expect(new Set(got()).size).toBe(6);
    });

    it('sent again and unknown again since another person read it, it does not go a third time for them', async () => {
      await people(2);
      fake.answer = (call) => {
        fake.accept(call);
        return every(call.messages, { outcome: 'unknown', diagnostic: 'Lost' });
      };
      const id = await started(2, { plan: byHand(50) });
      await release(id, 1);
      const twice = { mayReceiveTwice: true, confirmRecipientCount: 1 };
      const other = interrupted(h.ctx, 1, async () => {
        expect((await retry(id, twice)).json().retried.queued).toBe(1);
        await deliver(h.ctx);
      });
      const principal = { kind: 'user', userId: (await h.ctx.db.execute<{ id: string }>(sql`select id from users limit 1`)).rows[0]!.id } as never;
      const { retried } = await retryFailures(other.ctx, await databaseRow(h.ctx, c.id), principal, id, { unknown: true, confirmRecipientCount: 1 });
      await c.leave();
      expect([retried.queued, got().length]).toEqual([0, 2]);
    });

    it('that sends nothing again is not said to have', async () => {
      await people(3);
      const id = await started(3, { plan: byHand(50) });
      await release(id, 1);
      const entries = async () => (await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.kind, 'sending_retried'))).map(({ details }) => details);
      await retry(id, { confirmRecipientCount: 0 });
      expect(await entries()).toEqual([]);
      refusing('p1@example.com', 'p2@example.com', 'p3@example.com');
      await release(id, 1);
      const principal = { kind: 'user', userId: (await h.ctx.db.execute<{ id: string }>(sql`select id from users limit 1`)).rows[0]!.id } as never;
      // Two at once: whoever comes second finds nothing to do.
      const other = interrupted(h.ctx, 1, () => retry(id, { confirmRecipientCount: 1 }));
      expect((await retryFailures(other.ctx, await databaseRow(h.ctx, c.id), principal, id, { confirmRecipientCount: 1 })).retried.queued).toBe(0);
      expect(await entries()).toEqual([{ recipients: 1, unknown: 0 }]);
    });

    it('has a day of attempts of its own, and whoever left the list meanwhile is skipped', async () => {
      const ids = await people(2);
      refusing('p1@example.com', 'p2@example.com');
      const id = await started(2, { plan: byHand(99) });
      await release(id, 2 - 1);
      await h.ctx.db.execute(sql`update email_messages set attempts = 12, first_attempt_at = now() - interval '2 days' where state = 'failed'`);
      fake.answer = ({ messages }) => every(messages, { outcome: 'retry', diagnostic: 'Busy' });
      await retry(id, { confirmRecipientCount: 1 });
      await deliver(h.ctx);
      const [again] = (await messagesOf(h.ctx, c.id)).filter(({ state }) => state === 'queued');
      expect(again).toMatchObject({ waitReason: 'retry', attempts: 2 });
      await c.ask('POST', `/lists/${c.listId}/subscriptions`, { contactId: ids.find((one) => one === again!.contactId), state: 'unsubscribed' });
      await h.ctx.db.update(emailMessages).set({ notBefore: sql`now()` }).where(eq(emailMessages.id, again!.id));
      fake.answer = () => undefined;
      await deliver(h.ctx);
      expect((await messagesOf(h.ctx, c.id)).find((message) => message.id === again!.id)).toMatchObject({ state: 'skipped', stateReason: 'not_subscribed' });
    });

    it('is refused once it is over, before it starts, and to a key while key sending is off', async () => {
      await people(2);
      refusing('p1@example.com');
      const draft = await c.write();
      conflict(await retry(draft.id, { confirmRecipientCount: 0 }));
      const id = await started(2);
      conflict(await retry(id, { confirmRecipientCount: 1 }));
      const open = await started(2, { plan: byHand(50) });
      expect(errorCode(await c.byKey('POST', `/sendings/${open}/retry-failures`, { confirmRecipientCount: 0 }))).toBe('key_sending_disabled');
    });
  });

  it('a sending called failed that reached somebody, as an event proved before its messages expired, is no draft again; it is followed (EM-217)', async () => {
    const ids = await people(3);
    refusing('p1@example.com', 'p2@example.com', 'p3@example.com');
    const id = await started(3);
    expect((await c.read(id)).state).toBe('failed');
    const [one] = await messagesOf(h.ctx, c.id);
    await provider.happens(provider.event('delivered', one!.id));
    // Its messages go with their retention; that it reached somebody stays (EM-142).
    await h.ctx.db.delete(emailMessages).where(eq(emailMessages.id, one!.id));
    expect(await h.ctx.db.select().from(emailRecipients).where(inArray(emailRecipients.contactId, ids))).toHaveLength(1);
    conflict(await c.ask('DELETE', `/sendings/${id}/schedule`));
    expect(await reach(await followed(id, 'not_received'))).toBe(2);
  });

  it('the messages of a batch in doubt are one request: a retry waits for the answer to it', async () => {
    fake.use(BATCHES_WITH_KEYS);
    await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify(fake.capabilities)}::jsonb where id = ${c.connectionId}`);
    await people(4);
    fake.answer = (call) => {
      fake.accept(call);
      return every(call.messages, { outcome: 'unknown', diagnostic: 'Lost' });
    };
    const id = await started(4, { plan: byHand(50) });
    await release(id, 2);
    expect((await c.act(id, 'retry-failures', { mayReceiveTwice: true, confirmRecipientCount: 0 })).json().retried).toMatchObject({ queued: 0, beingRepeated: 2 });
    fake.answer = () => undefined;
    await h.ctx.db.update(emailSendBatches).set({ resolveAt: new Date() });
    await c.leave();
    expect([got().length, await stateCounts(h.ctx, c.id)]).toEqual([2, { accepted: 2, pending: 2 }]);
  });
});
