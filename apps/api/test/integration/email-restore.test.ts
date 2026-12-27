import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { buildApp } from '../../src/app.js';
import type { AppContext } from '../../src/context.js';
import { emailActivity, emailDatabases, emailSendings } from '../../src/db/schema.js';
import { Delivery } from '../../src/services/email/delivery.js';
import { beginHold } from '../../src/services/email/hold.js';
import { readDueSuppressions } from '../../src/services/email/provider-suppressions.js';
import { confirmHeld } from '../../src/services/email/sending-acts.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { errorCode, withKey } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { interrupted, mortal } from '../setup/interrupted.js';
import { countersAndTruth, databaseRow } from '../setup/mail.js';
import { addPeople, audienceOf, sendingRow, stagedOf } from '../setup/sendings.js';

/** What becomes of issues and campaigns in a database restored from a backup (Email PRD section 11, EM-217, EM-218, EM-226). The hold itself is in `email-hold.test.ts`. */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const LABEL = '2026-12-25';
const person = { kind: 'user', userId: 'usr_1' } as never;
const PLAN = { steps: [{ percent: 50 }, { rest: true }], release: 'by_hand' };

describe('sendings of a database restored from a backup', () => {
  let h: Harness;
  /** The same database, as the server started on it with the label. */
  let held: AppContext;
  let app: FastifyInstance;
  let c: Campaigns;
  let fake: FakeProvider;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
    held = { ...h.ctx, env: { ...h.ctx.env, INLET_EMAIL_HOLD: LABEL } };
    app = await buildApp(held);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await h.close();
  });
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    c = await campaigns(h);
    await c.ok('PATCH', '', { keySending: true });
  });

  const call = (method: Method, path: string, body?: unknown) => app.inject({ method, url: `${c.base}${path}`, headers: { cookie: h.cookie }, ...(body === undefined ? {} : { payload: body as never }) });
  const ok = async (method: Method, path: string, body?: unknown): Promise<Json> => {
    const answer = await call(method, path, body);
    if (answer.statusCode >= 300) throw new Error(`${method} ${path} ${answer.statusCode}: ${answer.body}`);
    return answer.json();
  };
  const byKey = (method: Method, path: string, body?: unknown) => withKey(app, c.secret, method, `${c.base}${path}`, body);
  const refused = async (answer: Promise<{ statusCode: number; json: () => any }>) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const got = await answer;
    return [got.statusCode, errorCode(got as never)];
  };
  /** Everything a worker does now. */
  const work = async (ctx = held) => {
    for (let n = 0; n < 3; n += 1) {
      await drainSendings(ctx);
      await new Delivery(ctx).drain();
    }
    await drainSendings(ctx);
  };
  const release = async () => {
    await readDueSuppressions(held);
    await ok('POST', '/hold/release', { label: LABEL });
  };
  const reached = () => fake.accepted.map(({ to }) => to.address).sort();
  const people = (n: number, prefix = 'p') => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}@example.com`).sort();
  const states = async (id: string) => (await stagedOf(h.ctx, id)).map(({ state }) => state);
  const agree = async () => {
    const { counted, truth } = await countersAndTruth(h.ctx, c.id);
    expect(counted).toEqual(truth);
  };
  /** Scheduled, and its time came after the backup. */
  const scheduled = async (more: Json = {}): Promise<string> => {
    const { id } = await c.write(more);
    const { recipients } = await c.ok('POST', `/sendings/${id}/preflight`, {});
    await c.ok('PUT', `/sendings/${id}/schedule`, { local: '2090-01-01T09:00', confirmRecipientCount: recipients });
    await h.ctx.db.update(emailSendings).set({ scheduledAt: new Date(Date.now() - 60_000) }).where(eq(emailSendings.id, id));
    return id;
  };
  /** Half of ten people reached; the second half released, and one of them handed over without an answer. */
  const halfSent = async (): Promise<string> => {
    await addPeople(h.ctx, c.id, 10, { lists: [c.listId] });
    const { id } = await c.write({ plan: PLAN });
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 10 });
    await drainSendings(h.ctx);
    await c.ok('POST', `/sendings/${id}/release`, { people: 5, wave: 1, confirmRecipientCount: 5 });
    await c.leave();
    expect(fake.accepted).toHaveLength(5);
    await c.ok('POST', `/sendings/${id}/release`, { people: 3, wave: 2, confirmRecipientCount: 3 });
    await drainSendings(h.ctx);
    return id;
  };

  it('a restored campaign that was only scheduled sends nothing until a person says whether it had left', async () => {
    await addPeople(h.ctx, c.id, 3, { lists: [c.listId] });
    const [id, other] = [await scheduled(), await scheduled({ name: 'Other' })];
    await beginHold(held);
    expect(await c.read(id)).toMatchObject({ state: 'held', held: { reason: 'restored_from_backup' } });
    await work();
    const hold = await ok('GET', '/hold');
    expect(hold.waiting).toMatchObject({ sendings: 2 });
    expect(hold.sendings).toMatchObject([{ kind: 'campaign', startedAt: null, people: 3, hadLeft: null }, { scheduledAt: expect.any(String) }]);
    expect(hold.sendings.map((one: { id: string }) => one.id).toSorted()).toEqual([id, other].toSorted());
    // Not before the release, which makes what waited unknown.
    expect(await refused(call('POST', `/sendings/${id}/confirm`, { hadLeft: false, confirmRecipientCount: 3 }))).toEqual([409, 'sending_state_conflict']);
    await release();
    await work();
    expect(fake.calls).toEqual([]);

    // Nobody goes on without saying it, by whatever way.
    expect(await refused(call('POST', `/sendings/${id}/confirm`, { confirmRecipientCount: 3 }))).toEqual([400, 'confirmation_mismatch']);
    expect(await refused(call('PUT', `/sendings/${id}/schedule`, { local: '2090-01-01T09:00', confirmRecipientCount: 3 }))).toEqual([400, 'confirmation_mismatch']);
    expect(await refused(call('DELETE', `/sendings/${id}/schedule`))).toEqual([400, 'confirmation_mismatch']);
    // And no key, whatever it may send.
    for (const answer of [byKey('POST', `/sendings/${id}/confirm`, { hadLeft: false, confirmRecipientCount: 3 }), byKey('POST', `/sendings/${id}/confirm`, { hadLeft: true }), byKey('PUT', `/sendings/${id}/schedule`, { hadLeft: false, local: '2090-01-01T09:00', confirmRecipientCount: 3 }), byKey('DELETE', `/sendings/${id}/schedule?hadLeft=false`), byKey('POST', `/sendings/${id}/update-scheduled`, { confirmRecipientCount: 3 })]) {
      expect(await refused(answer)).toEqual([403, 'insufficient_scope']);
    }
    // Nor does a week make it a draft, which anybody could send.
    await h.ctx.db.update(emailSendings).set({ heldAt: new Date(Date.now() - 8 * 86_400_000) });
    await work();
    expect([fake.calls, (await sendingRow(h.ctx, id)).state]).toEqual([[], 'held']);

    // It had not: once its number is confirmed, everybody gets it once.
    expect(await refused(call('POST', `/sendings/${id}/confirm`, { hadLeft: false, confirmRecipientCount: 2 }))).toEqual([409, 'recipient_count_mismatch']);
    await ok('POST', `/sendings/${id}/confirm`, { hadLeft: false, confirmRecipientCount: 3 });
    await work();
    expect(reached()).toEqual(people(3));
    expect((await sendingRow(h.ctx, id)).state).toBe('sent');

    // It had: its people are recorded, and nobody is written to.
    expect(await ok('POST', `/sendings/${other}/confirm`, { hadLeft: true })).toMatchObject({ state: 'stopped', audience: { size: 3 } });
    await work();
    expect(reached()).toEqual(people(3));
    expect(await states(other)).toEqual(['unknown', 'unknown', 'unknown']);
    expect((await stagedOf(h.ctx, other)).every(({ stateReason }) => stateReason === 'restored_from_backup')).toBe(true);
    expect((await sendingRow(h.ctx, other)).finishedAt).not.toBeNull();
    expect(await refused(byKey('POST', `/sendings/${other}/follow-up`, { what: 'not_received', mayReceiveTwice: true }))).toEqual([403, 'insufficient_scope']);
    // It began at its time, which a follow-up asks for, and that one can be sent.
    expect((await sendingRow(h.ctx, other)).startedAt).toEqual((await sendingRow(h.ctx, other)).scheduledAt);
    const { id: next } = await ok('POST', `/sendings/${other}/follow-up`, { what: 'not_received', mayReceiveTwice: true });
    fake.accepted.length = 0;
    await ok('POST', `/sendings/${next}/send`, { confirmRecipientCount: 3 });
    await work();
    expect(reached()).toEqual(people(3));
    const entries = await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.kind, 'sending_confirmed'));
    expect(entries.map(({ subjectId, details }) => [subjectId, details])).toEqual([[id, { reason: 'restored_from_backup', hadLeft: false, recipients: 3 }], [other, { reason: 'restored_from_backup', hadLeft: true, unknown: 3 }]]);
    await agree();
  });

  it('one half sent goes on without writing twice', async () => {
    const id = await halfSent();
    // The one that was in the hands of the provider when the backup was taken.
    const doubt = (await stagedOf(h.ctx, id)).find(({ state }) => state === 'queued')!;
    fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'no answer' });
    await h.ctx.db.execute(sql`update email_messages set not_before = now() + interval '1 hour' where sending_id = ${id} and state = 'queued' and id <> ${doubt.id}`);
    await new Delivery(h.ctx).drain();
    fake.answer = () => undefined;
    const first = reached();
    fake.calls.length = 0;
    await h.ctx.db.execute(sql`update email_messages set not_before = now() - interval '1 minute' where sending_id = ${id} and state = 'queued'`);

    await beginHold(held);
    await release();
    await work();
    expect(fake.calls).toEqual([]);
    expect((await states(id)).toSorted()).toEqual([...Array(5).fill('accepted'), ...Array(5).fill('unknown')]);
    // Two were released, two were not, and nobody knows of the fifth.
    expect(await refused(call('POST', `/sendings/${id}/confirm`, { hadLeft: false, confirmRecipientCount: 5 }))).toEqual([409, 'recipient_count_mismatch']);
    await ok('POST', `/sendings/${id}/confirm`, { hadLeft: false, confirmRecipientCount: 4 });
    await work();
    expect(reached()).toHaveLength(7);
    // The plan is as it was: the last wave waits for a person.
    const { nextWave } = await ok('GET', `/campaigns/${id}`);
    expect(nextWave).toMatchObject({ number: 3, people: 2 });
    await ok('POST', `/sendings/${id}/release`, { people: 2, wave: 3, confirmRecipientCount: 2 });
    await work();
    expect(reached()).toHaveLength(9);
    expect(new Set(reached()).size).toBe(9);
    expect(first.every((address) => reached().includes(address))).toBe(true);
    expect((await stagedOf(h.ctx, id)).find((one) => one.id === doubt.id)).toMatchObject({ state: 'unknown' });
    expect((await sendingRow(h.ctx, id)).state).toBe('sent');
    await agree();
  });

  it('one half sent that had left ends, and nobody is written to again', async () => {
    const id = await halfSent();
    await beginHold(held);
    await release();
    fake.calls.length = 0;
    const answer = await ok('POST', `/sendings/${id}/confirm`, { hadLeft: true });
    expect(answer).toMatchObject({ state: 'stopped', nextWave: null });
    await work();
    expect(fake.calls).toEqual([]);
    expect((await states(id)).toSorted()).toEqual([...Array(5).fill('accepted'), ...Array(5).fill('unknown')]);
    await agree();
  });

  it('holds whatever could send by itself, and nothing that is a draft or over', async () => {
    await addPeople(h.ctx, c.id, 4, { lists: [c.listId] });
    const all: Record<string, string> = {};
    for (const name of ['draft', 'sending', 'person', 'guard', 'wave', 'sent']) all[name] = (await c.write({ name, plan: PLAN })).id;
    for (const name of ['sending', 'person', 'guard', 'wave', 'sent']) {
      await c.ok('POST', `/sendings/${all[name]}/send`, { confirmRecipientCount: 4 });
      await drainSendings(h.ctx);
    }
    all.scheduled = await scheduled();
    await c.ok('POST', `/sendings/${all.person}/pause`, { until: new Date(Date.now() + 1_000).toISOString() });
    await h.ctx.db.execute(sql`update email_sendings set state = 'paused', paused_by = 'guard' where id = ${all.guard}`);
    await c.ok('POST', `/sendings/${all.wave}/hold`);
    await h.ctx.db.execute(sql`update email_sendings set state = 'sent', finished_at = now() where id = ${all.sent}`);
    await beginHold(held);
    // A second start changes nothing.
    await beginHold(held);
    const found = Object.fromEntries(await Promise.all(Object.entries(all).map(async ([name, id]) => {
      const { state, heldReason, heldDetails } = await sendingRow(h.ctx, id);
      return [name, [state, heldReason, heldDetails]];
    })));
    const reason = 'restored_from_backup';
    expect(found).toEqual({
      draft: ['draft', null, null], sent: ['sent', null, null], sending: ['held', reason, {}], person: ['held', reason, { paused: { by: 'person', until: expect.any(String), figures: null } }], scheduled: ['held', reason, {}],
      guard: ['held', reason, { guard: true, paused: { by: 'guard', until: null, figures: null } }], wave: ['held', reason, { waveHeld: true }],
    });
    expect(await h.ctx.db.$count(emailActivity, sql`kind = 'sending_held' and details ->> 'reason' = ${reason}`)).toBe(5);
    await release();
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await work();
    expect(fake.calls).toEqual([]);
    // What was on hold is on hold again, once somebody has said that it had not left.
    expect(await ok('POST', `/sendings/${all.wave}/confirm`, { hadLeft: false, confirmRecipientCount: 4 })).toMatchObject({ state: 'held', held: { reason: 'wave_held' } });
    // One whose time has not come goes back to it.
    await h.ctx.db.update(emailSendings).set({ scheduledAt: new Date(Date.now() + 3_600_000) }).where(eq(emailSendings.id, all.scheduled));
    expect(await ok('POST', `/sendings/${all.scheduled}/confirm`, { hadLeft: false, confirmRecipientCount: 4 })).toMatchObject({ state: 'scheduled' });
    // Of one that was not restored it is no question.
    const fresh = await scheduled({ name: 'Fresh' });
    await h.ctx.db.execute(sql`update email_sendings set state = 'held', held_reason = 'audience_grew', held_at = now() where id = ${fresh}`);
    expect(await refused(call('POST', `/sendings/${fresh}/confirm`, { hadLeft: true }))).toEqual([400, 'validation_failed']);
  });

  it('what was asked for since the restart is not held, and leaves at the release', async () => {
    await addPeople(h.ctx, c.id, 2, { lists: [c.listId] });
    const { id } = await c.write();
    await beginHold(held);
    await ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 2 });
    await work();
    expect(fake.calls).toEqual([]);
    await release();
    await work();
    expect(reached()).toEqual(people(2));
  });

  it('an upgrade in place is no restore: nothing is held, with an old label left in the settings or without one', async () => {
    await addPeople(h.ctx, c.id, 2, { lists: [c.listId] });
    await beginHold(held);
    await release();
    const id = await scheduled();
    await beginHold(held);
    expect((await sendingRow(h.ctx, id)).state).toBe('scheduled');
    await beginHold(h.ctx);
    expect((await sendingRow(h.ctx, id)).state).toBe('scheduled');
    await work();
    expect(reached()).toEqual(people(2));
  });

  it('a key never sends again what was there at the restore, even once a person has tried it again', async () => {
    await addPeople(h.ctx, c.id, 2, { lists: [c.listId] });
    const { id } = await c.write({ plan: PLAN });
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 2 });
    await drainSendings(h.ctx);
    await beginHold(held);
    await release();
    await ok('POST', `/sendings/${id}/confirm`, { hadLeft: false, confirmRecipientCount: 2 });
    fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'no answer' });
    await ok('POST', `/sendings/${id}/release`, { people: 1, wave: 1, confirmRecipientCount: 1 });
    await work();
    await h.ctx.db.execute(sql`update email_send_batches set resolve_at = null, idempotency_key = null`);
    expect(await states(id)).toEqual(['unknown', 'pending']);
    // The claim took the mark away, and the restore is remembered all the same.
    expect((await stagedOf(h.ctx, id))[0]!.stateReason).toBeNull();
    expect(await refused(byKey('POST', `/sendings/${id}/retry-failures`, { mayReceiveTwice: true, confirmRecipientCount: 1 }))).toEqual([403, 'insufficient_scope']);
    await ok('POST', `/sendings/${id}/retry-failures`, { mayReceiveTwice: true, confirmRecipientCount: 1 });
    await work();
    await h.ctx.db.execute(sql`update email_send_batches set resolve_at = null, idempotency_key = null`);
    await ok('POST', `/sendings/${id}/stop`);
    await work();
    expect(await refused(byKey('POST', `/sendings/${id}/follow-up`, { what: 'not_received', mayReceiveTwice: true }))).toEqual([403, 'insufficient_scope']);
  });

  it.each([true, false])('an answer cut short (it had left: %s) is given again, and the numbers hold', async (hadLeft) => {
    await addPeople(h.ctx, c.id, 3, { lists: [c.listId] });
    for (let at = 1; at < 12; at += 1) {
      const half = at % 2 === 0;
      const id = half ? (await c.write({ plan: PLAN })).id : await scheduled();
      if (half) {
        await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 3 });
        await drainSendings(h.ctx);
      }
      await h.ctx.db.update(emailDatabases).set({ holdLabel: null, releasedHoldLabel: null });
      await beginHold(held);
      await release();
      const say = { hadLeft, ...(hadLeft ? {} : { confirmRecipientCount: 3 }) };
      const database = await databaseRow(h.ctx, c.id);
      let died = false;
      for (const after of [false, true]) await confirmHeld(mortal(held, Math.ceil(at / 2), after), database, person, id, say).catch((error: Error) => void (died = /dead/.test(error.message) || died));
      const between = await sendingRow(h.ctx, id);
      if (between.state === 'held') await confirmHeld(held, database, person, id, say);
      fake.accepted.length = 0;
      await work();
      const audience = await audienceOf(h.ctx, id);
      expect([at, audience.length, (await stagedOf(h.ctx, id)).length]).toEqual([at, 3, 3]);
      if (hadLeft) {
        expect([(await sendingRow(h.ctx, id)).state, await states(id), fake.accepted.length]).toEqual(['stopped', ['unknown', 'unknown', 'unknown'], 0]);
      } else {
        expect(new Set(reached()).size).toBe(reached().length);
        expect((await states(id)).includes('unknown')).toBe(false);
      }
      await agree();
      if (!died && at > 6) break;
    }
  }, 60_000);

  it('two opposite answers at the same instant: one is refused, and the other is what happens', async () => {
    await addPeople(h.ctx, c.id, 3_000, { lists: [c.listId] });
    const no = { hadLeft: false, confirmRecipientCount: 3_000 };
    for (let round = 0; round < 6; round += 1) {
      const id = (await c.write({ plan: PLAN })).id as string;
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 3_000 });
      await drainSendings(h.ctx);
      await h.ctx.db.update(emailDatabases).set({ holdLabel: null, releasedHoldLabel: null });
      await beginHold(held);
      await release();
      const row = await databaseRow(h.ctx, c.id);
      const say = (hadLeft: boolean, ctx = held) => confirmHeld(ctx, row, person, id, hadLeft ? { hadLeft } : no);
      let answers: PromiseSettledResult<unknown>[];
      let said: boolean[];
      if (round < 2) {
        // Just before the last word of one, the other has done a part of its work.
        const first = round === 0;
        let other: Promise<PromiseSettledResult<unknown>[]> = Promise.resolve([]);
        const { ctx } = interrupted(held, first ? 2 : 7, () => (other = Promise.allSettled([say(!first, mortal(held, 3, true))])));
        answers = [...(await Promise.allSettled([say(first, ctx)])), ...(await other)];
        said = [first, !first];
      } else {
        // Whoever says no is counted first, so whoever says yes comes at any moment of it.
        said = [false, false, true, true, true, true];
        answers = await Promise.allSettled(said.map(async (hadLeft, i) => {
          if (hadLeft) await new Promise((resolve) => setTimeout(resolve, (round - 1) * 40 + i * 5));
          return say(hadLeft);
        }));
      }
      const won = said.filter((_, i) => answers[i]!.status === 'fulfilled');
      expect([round, won.length >= 1, new Set(won).size]).toEqual([round, true, 1]);
      const found = (await h.ctx.db.execute(sql`select state, count(*)::int as n from email_messages where sending_id = ${id} group by state`)).rows;
      expect([round, (await sendingRow(h.ctx, id)).state, found]).toEqual([round, won[0] ? 'stopped' : 'sending', [{ state: won[0] ? 'unknown' : 'pending', n: 3_000 }]]);
      for (const answer of answers) if (answer.status === 'rejected') expect(answer.reason).toMatchObject({ code: 'sending_state_conflict' });
      await h.ctx.db.execute(sql`update email_sendings set state = 'stopped', finished_at = now() where id = ${id}`);
      await agree();
    }
  }, 120_000);

  it('does not end one that had left while a message of it still waits', async () => {
    await addPeople(h.ctx, c.id, 3, { lists: [c.listId] });
    const id = await scheduled();
    await beginHold(held);
    await release();
    const database = await databaseRow(h.ctx, c.id);
    // The draw, the messages, then the end, just before which one of them is put back.
    const { ctx } = interrupted(held, 3, () => h.ctx.db.execute(sql`update email_messages set state = 'pending', state_reason = null where sending_id = ${id} and place = 1`));
    await expect(confirmHeld(ctx, database, person, id, { hadLeft: true })).rejects.toMatchObject({ code: 'sending_state_conflict' });
    expect((await sendingRow(h.ctx, id)).state).toBe('held');
    await ok('POST', `/sendings/${id}/confirm`, { hadLeft: true });
    expect(await states(id)).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('a key does not get round the question by stopping it and following it up', async () => {
    const id = await halfSent();
    // Its last two had no message yet when the backup was taken.
    await h.ctx.db.execute(sql`delete from email_messages where sending_id = ${id} and place > 8`);
    await h.ctx.db.execute(sql`update email_sendings set staged_place = 8, staged_at = null where id = ${id}`);
    await beginHold(held);
    await release();
    expect((await byKey('POST', `/sendings/${id}/stop`)).statusCode).toBe(200);
    await work();
    for (const what of ['capped', 'joined_since', 'not_released', 'not_received']) expect([what, await refused(byKey('POST', `/sendings/${id}/follow-up`, { what, mayReceiveTwice: true }))]).toEqual([what, [403, 'insufficient_scope']]);
    // Nobody answered, so a person accepts that it may have left.
    expect(await refused(call('POST', `/sendings/${id}/follow-up`, { what: 'not_released' }))).toEqual([400, 'confirmation_mismatch']);
    expect((await call('POST', `/sendings/${id}/follow-up`, { what: 'not_released', mayReceiveTwice: true })).statusCode).toBe(201);

    // Of one that was over by then, that it may have been followed up is what nobody knows.
    await h.ctx.db.execute(sql`update email_sendings set finished_at = started_at where id = ${id}`);
    const { error } = (await call('POST', `/sendings/${id}/follow-up`, { what: 'joined_since' })).json();
    expect(error).toMatchObject({ code: 'confirmation_mismatch', message: expect.stringMatching(/was over when the backup was taken .+ and may have been followed up since/) });
    expect(error.message).not.toMatch(/under way|nobody has said/);

    // Once somebody has said that it had not left, a person needs nothing more, and a key still may not.
    const { id: other } = await c.write({ plan: PLAN });
    await c.ok('POST', `/sendings/${other}/send`, { confirmRecipientCount: 10 });
    await drainSendings(h.ctx);
    await h.ctx.db.update(emailDatabases).set({ holdLabel: null, releasedHoldLabel: null });
    await beginHold(held);
    await release();
    await ok('POST', `/sendings/${other}/confirm`, { hadLeft: false, confirmRecipientCount: 10 });
    await ok('POST', `/sendings/${other}/stop`);
    await work();
    expect(await refused(byKey('POST', `/sendings/${other}/follow-up`, { what: 'not_released' }))).toEqual([403, 'insufficient_scope']);
    expect((await call('POST', `/sendings/${other}/follow-up`, { what: 'not_released' })).statusCode).toBe(201);
  });

  it('an act that is refused does not answer for whoever asked', async () => {
    const id = await halfSent();
    await beginHold(held);
    await release();
    const before = await states(id);
    expect(await refused(call('DELETE', `/sendings/${id}/schedule?hadLeft=false`))).toEqual([409, 'sending_state_conflict']);
    expect(await refused(call('PUT', `/sendings/${id}/schedule`, { hadLeft: false, local: '2090-01-01T09:00', confirmRecipientCount: 10 }))).toEqual([409, 'sending_state_conflict']);
    expect([(await sendingRow(h.ctx, id)).heldDetails, await states(id)]).toEqual([{}, before]);
    expect(await ok('POST', `/sendings/${id}/confirm`, { hadLeft: true })).toMatchObject({ state: 'stopped' });
  });

  it.each([-60_000, 3_600_000])('one whose answer was cut short and that was then stopped can be followed up, by a person (its time: %s ms from now)', async (from) => {
    await addPeople(h.ctx, c.id, 3, { lists: [c.listId] });
    const id = await scheduled();
    await h.ctx.db.update(emailSendings).set({ scheduledAt: new Date(Date.now() + from) }).where(eq(emailSendings.id, id));
    await beginHold(held);
    await release();
    const database = await databaseRow(h.ctx, c.id);
    // Drawn, and no message made.
    await expect(confirmHeld(mortal(held, 1, true), database, person, id, { hadLeft: true })).rejects.toThrow('dead');
    // Nothing takes it for one under way meanwhile.
    await work();
    expect([await sendingRow(h.ctx, id), fake.calls]).toMatchObject([{ state: 'held', heldReason: 'restored_from_backup' }, []]);
    await ok('POST', `/sendings/${id}/stop`);
    await work();
    expect(await refused(byKey('POST', `/sendings/${id}/follow-up`, { what: 'not_released', mayReceiveTwice: true }))).toEqual([403, 'insufficient_scope']);
    const { id: next } = await ok('POST', `/sendings/${id}/follow-up`, { what: 'not_released', mayReceiveTwice: true });
    await ok('POST', `/sendings/${next}/send`, { confirmRecipientCount: 3 });
    await work();
    expect(reached()).toEqual(people(3));
  });

  it('is not updated until somebody has answered, which would forget who was drawn', async () => {
    await addPeople(h.ctx, c.id, 3, { lists: [c.listId] });
    const id = await scheduled();
    await beginHold(held);
    await release();
    expect(await refused(call('POST', `/sendings/${id}/update-scheduled`, { confirmRecipientCount: 3 }))).toEqual([409, 'sending_state_conflict']);
  });

  it('two servers that start together hold it once', async () => {
    await addPeople(h.ctx, c.id, 3, { lists: [c.listId] });
    await scheduled();
    let since: Date | null = null;
    const { ctx } = interrupted(held, 1, async () => {
      await beginHold(held);
      since = (await databaseRow(h.ctx, c.id)).holdSince;
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await beginHold(ctx);
    expect(since).not.toBeNull();
    expect((await databaseRow(h.ctx, c.id)).holdSince).toEqual(since);
  });

  it('an answer stands after a crash, and another restore asks again', async () => {
    await addPeople(h.ctx, c.id, 3, { lists: [c.listId] });
    const id = await scheduled();
    await h.ctx.db.update(emailSendings).set({ scheduledAt: new Date(Date.now() + 3_600_000) }).where(eq(emailSendings.id, id));
    await beginHold(held);
    await release();
    // Its people were drawn and written as unknown, and the server stopped before it ended.
    const database = await databaseRow(h.ctx, c.id);
    await expect(confirmHeld(mortal(held, 2, true), database, person, id, { hadLeft: true })).rejects.toThrow('dead');
    expect(await states(id)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(await refused(call('POST', `/sendings/${id}/confirm`, { hadLeft: false, confirmRecipientCount: 3 }))).toEqual([409, 'sending_state_conflict']);
    expect(await refused(call('DELETE', `/sendings/${id}/schedule?hadLeft=false`))).toEqual([409, 'sending_state_conflict']);
    // Of a backup made at that moment, the answer was about the one before.
    await h.ctx.db.update(emailDatabases).set({ holdLabel: null, releasedHoldLabel: null });
    await beginHold(held);
    await release();
    expect((await sendingRow(h.ctx, id)).startedAt).toBeNull();
    // It leaves at its time, and not at once.
    expect(await ok('POST', `/sendings/${id}/confirm`, { hadLeft: false, confirmRecipientCount: 3 })).toMatchObject({ state: 'scheduled', audience: null });
    await work();
    expect(fake.calls).toEqual([]);
    await h.ctx.db.update(emailSendings).set({ scheduledAt: new Date(Date.now() - 1_000) }).where(eq(emailSendings.id, id));
    await work();
    expect(reached()).toEqual(people(3));
    await agree();
  });
});
