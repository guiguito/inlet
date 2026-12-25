import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { NEXT_SENDING_STATE, type SendingState } from '@inlet/shared/email';
import { emailContacts, emailMessages, emailSendings } from '../../src/db/schema.js';
import { Delivery } from '../../src/services/email/delivery.js';
import type { Capabilities, SendResult } from '../../src/services/email/providers/contract.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';
import { campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, every, FAKE_CAPABILITIES, installFakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { mortal } from '../setup/interrupted.js';
import { countersAndTruth, messagesOf } from '../setup/mail.js';
import { addPeople, audienceOf, edition } from '../setup/sendings.js';

/**
 * Random histories of campaigns (EM-217, EM-221, EM-229, EM-604): people write, send, schedule, move, update, pause, stop and confirm them, two at a
 * time and while the runner and the queue work; both die at any transaction; people join, leave and are deleted; the provider refuses, asks to wait
 * and loses answers; hours pass. Whatever happened:
 *
 * - a state changes only as `NEXT_SENDING_STATE` says, which `unit/email-sendings.test.ts` compares with EM-217;
 * - nobody receives a campaign twice, also when it went back to being a draft in between;
 * - every campaign that nobody holds ends, everybody drawn has one message, and none is left waiting;
 * - the counters equal the messages.
 *
 * `INLET_MODEL_SEQUENCES=500 INLET_MODEL_SEED=7` plays more, or others. A failure names its seed.
 */
const SEQUENCES = Number(process.env.INLET_MODEL_SEQUENCES ?? 16);
const SEED = Number(process.env.INLET_MODEL_SEED ?? 1);
const HOUR = 3_600_000;

/** Mulberry32: the same history for a seed, but for what two at once make of it. */
const randomOf = (seed: number) => {
  let a = seed * 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};
const PROVIDERS: Capabilities[] = [FAKE_CAPABILITIES, { ...FAKE_CAPABILITIES, ...BATCHES_WITH_KEYS, batch: { ...BATCHES_WITH_KEYS.batch!, messages: 5 } }];
const OVER: SendingState[] = ['sent', 'stopped', 'failed'];

describe('sendings against a model', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
    await h.ctx.db.execute(sql`create table if not exists model_sending_moves (id text, before text, after text)`);
    await h.ctx.db.execute(sql`create or replace function model_sending_move() returns trigger language plpgsql as $$ begin insert into model_sending_moves values (new.id, old.state::text, new.state::text); return null; end $$`);
    await h.ctx.db.execute(sql`create or replace trigger model_sending_move after update on email_sendings for each row when (old.state is distinct from new.state) execute function model_sending_move()`);
  });
  afterAll(async () => {
    await h.ctx.db.execute(sql`drop trigger if exists model_sending_move on email_sendings`);
    await h.ctx.db.execute(sql`drop function if exists model_sending_move`);
    await h.ctx.db.execute(sql`drop table if exists model_sending_moves`);
    await h.close();
  });

  async function play(seed: number): Promise<{ wrong: string[]; moves: string[] }> {
    const random = randomOf(seed);
    const below = (n: number) => Math.floor(random() * n);
    const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
    const chance = (p: number) => random() < p;
    const wrong: string[] = [];
    await h.reset();
    await h.ctx.db.execute(sql`truncate model_sending_moves`);
    const capabilities = PROVIDERS[seed % PROVIDERS.length]!;
    const fake = installFakeProvider().use(capabilities);
    const c = await campaigns(h);
    await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify(capabilities)}::jsonb where provider = 'fake'`);
    let joined = 0;
    const join = async (n: number) => {
      joined += 1;
      await addPeople(h.ctx, c.id, n, { prefix: `g${joined}x`, lists: [c.listId] });
    };
    await join(12);
    const ids: string[] = [];
    for (const holdoutPercent of [0, 25]) ids.push((await c.write({ holdoutPercent })).id);

    // --- The provider, which remembers whom it took each campaign for ---
    let calm = false;
    const taken = new Map<string, number>();
    const byKey = new Map<string, SendResult>();
    const take = async (messages: { reference: string; to: { address: string } }[], key: string | null): Promise<SendResult> => {
      const known = key === null ? undefined : byKey.get(key);
      if (known) return known;
      for (const { reference, to } of messages) {
        const [row] = await h.ctx.db.select({ sendingId: emailMessages.sendingId }).from(emailMessages).where(eq(emailMessages.id, reference));
        const who = `${row?.sendingId ?? 'gone'} ${to.address}`;
        taken.set(who, (taken.get(who) ?? 0) + 1);
        if (taken.get(who)! > 1) wrong.push(`${who} received it twice`);
      }
      const result = every(messages, { outcome: 'accepted', providerMessageId: 'p' });
      if (key !== null) byKey.set(key, result);
      return result;
    };
    fake.answer = async ({ messages, options: { idempotencyKey: key } }) => {
      const dice = calm ? 0 : random();
      if (dice < 0.6) return take(messages, key);
      if (dice < 0.7) return every(messages, { outcome: 'retry', diagnostic: 'Busy' });
      // To a key it has taken messages under, a provider never says that it did not: it gives its first answer.
      if (dice < 0.8 && !(key !== null && byKey.has(key))) return every(messages, { outcome: 'rejected', diagnostic: 'No' });
      if (dice < 0.9) await take(messages, key);
      return every(messages, { outcome: 'unknown', diagnostic: 'Lost' });
    };

    // --- What people do. An answer is what was asked for, or a refusal ---
    const refusals: Record<string, number> = {};
    const told = async (answer: Promise<{ statusCode: number; body: string }>) => {
      const { statusCode, body } = await answer;
      if (statusCode === 200) return true;
      const { code } = (JSON.parse(body) as { error: { code: string } }).error;
      refusals[code] = (refusals[code] ?? 0) + 1;
      if (!['sending_state_conflict', 'recipient_count_mismatch', 'preflight_failed', 'stale_revision'].includes(code)) wrong.push(`answered ${statusCode} ${body}`);
      return false;
    };
    /** With the right number, unless somebody joins between the two. */
    const confirming = async (id: string, act: (count: number) => Promise<{ statusCode: number; body: string }>) => {
      const first = await act(-1 >>> 1);
      const details = (JSON.parse(first.body) as { error?: { details?: { message: string }[]; code: string } }).error;
      if (details?.code !== 'recipient_count_mismatch') return told(Promise.resolve(first));
      return told(act(Number(details.details![0]!.message)));
    };
    const soon = () => {
      const at = new Date(Date.now() + (1 + below(4)) * HOUR);
      return { local: at.toISOString().slice(0, 16), timezone: 'UTC' };
    };
    const byPerson: [number, (id: string) => Promise<unknown>][] = [
      [3, (id) => confirming(id, (n) => c.act(id, 'send', { confirmRecipientCount: n }))],
      [3, (id) => confirming(id, (n) => c.ask('PUT', `/sendings/${id}/schedule`, { ...soon(), confirmRecipientCount: n }))],
      [1, (id) => told(c.ask('DELETE', `/sendings/${id}/schedule`))],
      [1, (id) => confirming(id, (n) => c.act(id, 'update-scheduled', { confirmRecipientCount: n }))],
      [3, (id) => confirming(id, (n) => c.act(id, 'confirm', { confirmRecipientCount: n }))],
      [2, (id) => told(c.act(id, 'pause', chance(0.5) ? { until: new Date(Date.now() + HOUR).toISOString() } : {}))],
      [3, (id) => told(c.act(id, 'resume'))],
      [1, (id) => told(c.act(id, 'stop'))],
      [2, async (id) => {
        const { revision } = await c.read(id);
        return told(c.ask('PATCH', `/campaigns/${id}`, { revision, content: { en: edition(`Typed ${below(1_000)}`, 'x') } }));
      }],
    ];
    const weighted = <T>(from: [number, T][]): T => {
      let at = below(from.reduce((sum, [weight]) => sum + weight, 0));
      return from.find(([weight]) => (at -= weight) < 0)![1];
    };
    const person = () => weighted(byPerson)(pick(ids));
    const quiet = { ...h.ctx.log, error: () => undefined, warn: () => undefined } as never;
    const works: [number, () => Promise<unknown>][] = [
      [4, () => drainSendings(h.ctx)],
      [2, () => drainSendings({ ...mortal(h.ctx, 1 + below(7), chance(0.5)), log: quiet }).catch(() => undefined)],
      [4, () => new Delivery(h.ctx).drain()],
      [2, () => new Delivery(mortal(h.ctx, 1 + below(8), chance(0.5))).drain().catch(() => undefined)],
    ];
    const later = async (ms: number) => {
      const by = sql.raw(`interval '${ms} milliseconds'`);
      await h.ctx.db.execute(sql`update email_sendings set scheduled_at = scheduled_at - ${by}, paused_until = paused_until - ${by}, held_at = held_at - ${by}`);
      await h.ctx.db.execute(sql`update email_messages set not_before = not_before - ${by}, lease_expires_at = lease_expires_at - ${by}, first_attempt_at = first_attempt_at - ${by}, last_attempt_at = last_attempt_at - ${by}`);
      await h.ctx.db.execute(sql`update email_send_batches set resolve_at = resolve_at - ${by}, first_attempt_at = first_attempt_at - ${by}, last_attempt_at = last_attempt_at - ${by}`);
      await h.ctx.db.execute(sql`update email_connections set paused_until = paused_until - ${by}`);
    };
    const acts: [number, () => Promise<unknown>][] = [
      [6, person],
      [3, () => Promise.all([person(), person()])],
      [4, () => Promise.all([person(), weighted(works)()])],
      [5, () => weighted(works)()],
      [2, () => Promise.all([weighted(works)(), weighted(works)()])],
      [4, () => later(pick([20 * 60_000, HOUR, 2 * HOUR]))],
      [1, () => later(8 * 24 * HOUR)],
      [1, () => join(pick([1, 15]))],
      [1, async () => {
        const [someone] = await h.ctx.db.select({ id: emailContacts.id }).from(emailContacts).orderBy(sql`md5(id || ${String(below(1_000))})`).limit(1);
        if (chance(0.5)) await c.ask('DELETE', `/contacts/${someone!.id}`);
        else await c.ask('POST', `/lists/${c.listId}/subscriptions`, { contactId: someone!.id, state: 'unsubscribed' });
      }],
    ];
    for (let step = 0; step < 30; step += 1) await weighted(acts)();

    // --- Nobody holds anything any more, and the provider is well ---
    calm = true;
    await h.ctx.db.execute(sql`update email_connections set state = 'ready', paused_by = null, paused_until = null, consecutive_failures = 0 where provider = 'fake'`);
    const states = async () => h.ctx.db.select().from(emailSendings).orderBy(emailSendings.id);
    for (let n = 0; n < 40; n += 1) {
      for (const { id, state } of await states()) {
        if (state === 'paused') await told(c.act(id, 'resume'));
        if (state === 'held' && !(await confirming(id, (count) => c.act(id, 'confirm', { confirmRecipientCount: count })))) await told(c.ask('DELETE', `/sendings/${id}/schedule`));
      }
      await drainSendings(h.ctx);
      await new Delivery(h.ctx).drain();
      await drainSendings(h.ctx);
      const open = (await states()).filter(({ state, finishedAt }) => state !== 'draft' && finishedAt === null);
      if (open.length === 0) break;
      if (n === 39) wrong.push(`never over: ${open.map(({ id, state }) => `${id} ${state}`).join(', ')}`);
      await later(2 * HOUR);
    }

    // --- What must hold ---
    const { rows: moves } = await h.ctx.db.execute<{ before: SendingState; after: SendingState }>(sql`select distinct before, after from model_sending_moves`);
    for (const { before, after } of moves) if (!NEXT_SENDING_STATE[before].includes(after)) wrong.push(`went from ${before} to ${after}`);
    const messages = await messagesOf(h.ctx, c.id);
    for (const { id, state, audienceSize } of await states()) {
      const own = messages.filter(({ sendingId }) => sendingId === id);
      if (state === 'draft' && (own.length > 0 || audienceSize !== null)) wrong.push(`${id} is a draft with ${own.length} messages`);
      if (!OVER.includes(state)) continue;
      const waiting = own.filter((message) => ['pending', 'queued', 'sending'].includes(message.state)).length;
      if (waiting > 0) wrong.push(`${id} is ${state}, and ${waiting} messages wait`);
      const places = own.map(({ place }) => place);
      if (new Set(places).size !== places.length) wrong.push(`${id} has two messages for a place`);
      const audience = await audienceOf(h.ctx, id);
      const drawn = audience.filter(({ heldOut }) => !heldOut);
      if (state !== 'stopped' && drawn.some(({ place }) => !places.includes(place))) wrong.push(`${id} is ${state} and somebody has no message`);
      if (audience.some(({ heldOut, place }) => heldOut && places.includes(place))) wrong.push(`${id} wrote to somebody held out`);
      if (state !== 'stopped' && audience.some(({ startedAt }) => startedAt === null)) wrong.push(`${id} is ${state} and somebody has not started`);
    }
    const { counted, truth } = await countersAndTruth(h.ctx, c.id);
    if (JSON.stringify(Object.entries(counted).sort()) !== JSON.stringify(Object.entries(truth).sort())) wrong.push(`counters ${JSON.stringify(counted)} for ${JSON.stringify(truth)}`);
    return { wrong, moves: moves.map(({ before, after }) => `${before} ${after}`) };
  }

  it(`holds over ${SEQUENCES} random histories`, async () => {
    const failures: string[] = [];
    const seen = new Set<string>();
    for (let n = 0; n < SEQUENCES && failures.length < 5; n += 1) {
      const seed = SEED * 1_000 + n;
      const { wrong, moves } = await play(seed);
      for (const move of moves) seen.add(move);
      if (wrong.length > 0) failures.push(`seed ${seed}: ${wrong.slice(0, 4).join('; ')}`);
    }
    if (process.env.INLET_MODEL_SEQUENCES) console.log([...seen].sort());
    expect(failures).toEqual([]);
    // Not a history in which nothing happened.
    for (const move of ['draft scheduled', 'draft sending', 'scheduled sending', 'scheduled held', 'held sending', 'sending paused', 'paused sending', 'sending stopped', 'sending sent']) expect([...seen]).toContain(move);
  }, 1_200_000);
});
