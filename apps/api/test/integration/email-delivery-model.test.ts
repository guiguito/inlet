import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import type { AppContext } from '../../src/context.js';
import type { Db } from '../../src/db/index.js';
import { emailConnections, emailContacts, emailMessages, emailSendBatches } from '../../src/db/schema.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { removeContact } from '../../src/services/email/contacts.js';
import { FAILURES_TO_PAUSE } from '../../src/services/email/connection-state.js';
import { Delivery } from '../../src/services/email/delivery.js';
import { storeEvents } from '../../src/services/email/provider-events.js';
import type { Capabilities, Outcome, SendResult } from '../../src/services/email/providers/contract.js';
import { cancelation, changeMessages } from '../../src/services/email/states.js';
import { suppressAddress } from '../../src/services/email/suppressions.js';
import { processAll } from '../../src/services/email/worker.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, FAKE_CAPABILITIES, installFakeProvider, type FakeCall } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, countersAndTruth, databaseRow, marketingVersion, messagesOf, stageBulk } from '../setup/mail.js';

/**
 * Random histories of the queue against a provider and a model of its own (EM-220 to EM-234). Calls are
 * accepted, refused, lost before or after the provider took them, and cut by the death of the worker; two
 * workers run at once; people leave, are suppressed and are deleted; the provider's news come in any order,
 * twice, before the answer or days later. Whatever happened:
 *
 * - nobody receives a message twice, a critical one after an unknown outcome excepted;
 * - nobody is written to who had left when the attempt began, a repeat under its key within fifteen minutes excepted;
 * - a message moves only as the table below says, which is EM-220's written again and not the code's;
 * - none waits for ever, none that left is said not to have, and the counters equal the messages.
 *
 * `INLET_MODEL_SEQUENCES=500 INLET_MODEL_SEED=7` plays more, or others. A failure names its seed.
 */
const SEQUENCES = Number(process.env.INLET_MODEL_SEQUENCES ?? 16);
const SEED = Number(process.env.INLET_MODEL_SEED ?? 1);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const ALLOWED: Record<string, string> = {
  pending: 'queued skipped canceled',
  // The last four by an event, of a message that had been attempted. `unknown`: a critical message refused before its second attempt.
  queued: 'sending skipped canceled unknown accepted delivered bounced failed',
  sending: 'accepted failed queued unknown skipped canceled delivered bounced',
  accepted: 'delivered bounced failed',
  delivered: 'bounced',
  failed: 'delivered bounced',
  unknown: 'accepted delivered bounced failed queued sending',
  // When all it had was a bounce that says nothing.
  bounced: 'delivered',
  skipped: '', canceled: '',
};

/** Mulberry32: the same history for a seed. */
const randomOf = (seed: number) => {
  let a = seed * 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

type News = { type: 'accepted' | 'delivered' | 'bounced' | 'complained' | 'failed' | 'suppressed'; bounceClass?: 'hard' | 'soft' | 'undetermined' };
/** What receivers may say of a message the provider took. */
const FATES: News[][] = [
  [], [{ type: 'accepted' }], [{ type: 'delivered' }], [{ type: 'accepted' }, { type: 'delivered' }], [{ type: 'accepted' }, { type: 'delivered' }], [{ type: 'bounced', bounceClass: 'soft' }], [{ type: 'bounced', bounceClass: 'hard' }],
  [{ type: 'delivered' }, { type: 'bounced', bounceClass: 'hard' }], [{ type: 'delivered' }, { type: 'complained' }], [{ type: 'failed' }], [{ type: 'accepted' }, { type: 'failed' }], [{ type: 'suppressed' }],
  [{ type: 'delivered' }, { type: 'bounced', bounceClass: 'undetermined' }], [{ type: 'bounced', bounceClass: 'undetermined' }], [{ type: 'complained' }, { type: 'bounced', bounceClass: 'undetermined' }],
];
const RANK = ['bounced', 'delivered', 'failed', 'accepted'] as const;
const stands = (news: readonly News[]): string | undefined => {
  const arrived = news.some(({ type }) => type === 'delivered' || type === 'complained');
  const said = new Set(news.filter(({ bounceClass }) => !(arrived && bounceClass === 'undetermined')).map(({ type }) => (type === 'suppressed' ? 'bounced' : type === 'complained' ? 'delivered' : type)));
  return RANK.find((state) => said.has(state));
};

const PROVIDERS: [string, Capabilities][] = [
  ['no key, one a call', FAKE_CAPABILITIES],
  ['no key, batches', { ...FAKE_CAPABILITIES, batch: { messages: 7, bytes: 5_000_000, attachments: true, refusedWhole: false } }],
  ['keys, batches refused whole', { ...FAKE_CAPABILITIES, ...BATCHES_WITH_KEYS, batch: { ...BATCHES_WITH_KEYS.batch!, messages: 7 } }],
];

describe('the queue against a model', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
    await h.ctx.db.execute(sql`create table if not exists model_moves (id text, before text, after text)`);
    await h.ctx.db.execute(sql`create or replace function model_move() returns trigger language plpgsql as $$ begin insert into model_moves values (new.id, old.state::text, new.state::text); return null; end $$`);
    await h.ctx.db.execute(sql`create or replace trigger model_move after update on email_messages for each row when (old.state is distinct from new.state) execute function model_move()`);
  });
  afterAll(async () => {
    await h.ctx.db.execute(sql`drop trigger if exists model_move on email_messages`);
    await h.ctx.db.execute(sql`drop function if exists model_move`);
    await h.ctx.db.execute(sql`drop table if exists model_moves`);
    await h.close();
  });

  /** A process that dies: at its nth transaction, before it or right after its commit, and is never heard of again. */
  function mortal(at: number, afterCommit: boolean): AppContext {
    let [dead, n] = [false, 0];
    const alive = () => {
      if (dead) throw new Error('This process is dead.');
    };
    const { db } = h.ctx;
    const transaction = async (work: (tx: Db) => Promise<unknown>) => {
      alive();
      n += 1;
      const last = n === at;
      if (last && !afterCommit) dead = true;
      alive();
      const result = await db.transaction(async (tx) => work(tx as unknown as Db));
      if (last) dead = true;
      alive();
      return result;
    };
    const mine = new Proxy(db, {
      get: (target, name) => {
        if (name === 'transaction') return transaction;
        const value = Reflect.get(target, name) as unknown;
        return typeof value === 'function' ? (...args: unknown[]) => (alive(), (value as (...all: unknown[]) => unknown).apply(target, args)) : value;
      },
    });
    return { ...h.ctx, db: mine };
  }

  async function play(seed: number): Promise<{ wrong: string[]; states: Record<string, number>; taken: number }> {
    const random = randomOf(seed);
    const below = (n: number) => Math.floor(random() * n);
    const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
    const chance = (p: number) => random() < p;
    const wrong: string[] = [];
    const [, capabilities] = PROVIDERS[seed % PROVIDERS.length]!;
    const keyed = capabilities.idempotency !== null;

    await h.reset();
    await h.ctx.db.execute(sql`truncate model_moves`);
    const fake = installFakeProvider().use(capabilities);
    const project = await createProject(h, 'Shop');
    const id = (await asAdmin(h, 'POST', `/v1/projects/${project}/email-databases`, { name: 'Harbour' })).json().id as string;
    const { connectionId, senderId, domain } = await connectFake(h.ctx, id, { capabilities });
    const database = await databaseRow(h.ctx, id);
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 14);
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'service'), 6, { stream: 'service', prefix: 's', sendingId: 'cmp_2' });
    for (let n = 0; n < 8; n += 1) {
      const answer = await asAdmin(h, 'POST', `/v1/email-databases/${id}/messages`, { to: `t${n}@example.com`, critical: n % 2 === 0, storeContent: n % 4 < 2, content: { en: { format: 'text', subject: 'Hello', preheader: '', text: 'It left.' } } });
      if (answer.statusCode !== 202) throw new Error(answer.body);
    }
    const staged = new Map((await messagesOf(h.ctx, id)).map((message) => [message.id, message]));

    // --- The provider, and what the model knows of people ---
    let clock = 0;
    let calm = false;
    const taken = new Map<string, number>();
    const news: { reference: string; eventId: string; news: News }[] = [];
    const said = new Map<string, News[]>();
    const keys = new Map<string, { body: string; at: number; result: SendResult | null }>();
    /** Who may not be written to: by address, for every stream but a critical one's lesser reasons. */
    const left = { hard: new Set<string>(), complaint: new Set<string>(), unsubscribed: new Set<string>(), deleted: new Set<string>() };
    const refused = (reference: string): boolean => {
      const { stream, critical, addressNormalized, contactId } = staged.get(reference)!;
      const address = addressNormalized!;
      if (left.hard.has(address) || (left.complaint.has(address) && !critical)) return true;
      return stream !== 'transactional' && (left.deleted.has(contactId!) || (stream === 'marketing' && left.unsubscribed.has(contactId!)));
    };
    const take = (references: readonly string[]): SendResult => {
      for (const reference of references) {
        const times = (taken.get(reference) ?? 0) + 1;
        taken.set(reference, times);
        if (times > (staged.get(reference)!.critical ? 2 : 1)) wrong.push(`${reference} (${staged.get(reference)!.stream}) left ${times} times`);
        const fate = pick(FATES);
        for (const one of fate) news.push({ reference, eventId: randomUUID(), news: one });
      }
      return { outcomes: references.map((reference) => ({ outcome: 'accepted', providerMessageId: `p-${reference}` })) };
    };
    const connectionRow = async () => (await h.ctx.db.select().from(emailConnections).where(eq(emailConnections.id, connectionId)))[0]!;
    const arrive = async (events: typeof news) => {
      await storeEvents(h.ctx, await connectionRow(), events.map(({ eventId, reference, news: one }) => ({ eventId, payload: { id: eventId, reference, recipient: staged.get(reference)!.address, ...one } })));
      for (const { reference, news: one } of events) {
        said.set(reference, [...(said.get(reference) ?? []), one]);
        const address = staged.get(reference)!.addressNormalized!;
        if (one.type === 'suppressed' || one.bounceClass === 'hard') left.hard.add(address);
        if (one.type === 'complained') left.complaint.add(address);
        if (one.type === 'complained' && staged.get(reference)!.contactId) left.unsubscribed.add(staged.get(reference)!.contactId!);
      }
    };
    /** Takes some of the news there are, a few of them for a second time later. */
    const someNews = (most: number, harmless: boolean) => {
      const chosen = news.map((one, index) => ({ one, index })).filter(({ one }) => !harmless || one.news.type === 'accepted' || one.news.type === 'delivered').sort(() => random() - 0.5).slice(0, most);
      for (const { index } of [...chosen].sort((a, b) => b.index - a.index)) if (chance(0.8)) news.splice(index, 1);
      return chosen.map(({ one }) => one);
    };

    fake.answer = async ({ messages, options }: FakeCall): Promise<SendResult> => {
      const references = messages.map(({ reference }) => reference);
      const key = options.idempotencyKey;
      if (keyed !== (key !== null)) wrong.push('a key where there is none, or none where there is one');
      const body = JSON.stringify(messages);
      const known = key === null ? undefined : keys.get(key);
      // The worker may have died between recording its attempt and calling: only its batch says that this is a repeat.
      const [batch] = key === null ? [] : await h.ctx.db.select().from(emailSendBatches).where(eq(emailSendBatches.idempotencyKey, key));
      const mayRepeat = batch !== undefined && batch.attempts > 1 && Date.now() - batch.firstAttemptAt.getTime() < 15 * MINUTE;
      if (!mayRepeat) for (const reference of references) if (refused(reference)) wrong.push(`${reference} was written to after they had left`);
      if (known && known.body !== body) wrong.push('a key was used again with another body');
      if (known && clock - known.at >= 24 * HOUR) wrong.push('a key was used again after the provider forgot it');
      const settled = (): SendResult => {
        if (known?.result) return known.result;
        const result = capabilities.batch.refusedWhole && messages.some(({ to }) => to.address === 'p3@example.com') ? { outcomes: messages.map((): Outcome => ({ outcome: 'rejected', diagnostic: 'Invalid address' })) } : take(references);
        if (key !== null && result.outcomes[0]!.outcome === 'accepted') keys.set(key, { body, at: known?.at ?? clock, result });
        return result;
      };
      const remember = () => key !== null && !known && keys.set(key, { body, at: clock, result: null });
      const all = (outcome: Outcome): SendResult => ({ outcomes: messages.map(() => outcome) });
      if (random() < 0.5) await new Promise((resolve) => setTimeout(resolve, below(4)));
      if (calm) return settled();
      const dice = random();
      if (dice < 0.45) {
        const result = settled();
        // The receivers are quicker than the answer.
        if (chance(0.3) && result.outcomes[0]!.outcome === 'accepted') {
          await arrive(someNews(3, true));
          await processAll(h.ctx);
        }
        return result;
      }
      if (dice < 0.6) {
        // Taken, and the answer lost; or thrown away by the adapter.
        if (settled().outcomes[0]!.outcome !== 'accepted') remember();
        if (chance(0.3)) throw new Error('socket hang up\u0000');
        return all({ outcome: 'unknown', diagnostic: 'socket hang up' });
      }
      remember();
      if (dice < 0.7) return all({ outcome: 'unknown', diagnostic: 'time-out, never taken' });
      if (dice < 0.78) return all({ outcome: 'retry', diagnostic: 'Busy', afterMs: below(3) });
      if (dice < 0.84) return all({ outcome: 'retry', diagnostic: 'ENOTFOUND', unreachable: true });
      if (dice < 0.88) return all({ outcome: 'pause', scope: 'connection', code: 'quota', diagnostic: 'Quota', until: new Date(Date.now() + below(3) * HOUR) });
      if (dice < 0.92) return all({ outcome: 'pause', scope: 'domain', code: 'unverified', diagnostic: 'Not verified', until: null });
      if (known?.result || capabilities.batch.refusedWhole) return settled();
      // Each its own answer.
      return { outcomes: references.map((reference): Outcome => {
        const one = random();
        if (one < 0.5) return take([reference]).outcomes[0]!;
        if (one < 0.65) return { outcome: 'rejected', diagnostic: 'No' };
        if (one < 0.8) return { outcome: 'retry', diagnostic: 'Later' };
        if (one < 0.9) take([reference]);
        return { outcome: 'unknown', diagnostic: 'Lost' };
      }) };
    };

    // --- What happens ---
    const later = async (ms: number) => {
      clock += ms;
      const by = sql.raw(`interval '${ms} milliseconds'`);
      await h.ctx.db.execute(sql`update email_messages set not_before = not_before - ${by}, lease_expires_at = lease_expires_at - ${by}, first_attempt_at = first_attempt_at - ${by}, last_attempt_at = last_attempt_at - ${by}`);
      await h.ctx.db.execute(sql`update email_send_batches set resolve_at = resolve_at - ${by}, first_attempt_at = first_attempt_at - ${by}, last_attempt_at = last_attempt_at - ${by}`);
      await h.ctx.db.execute(sql`update email_connections set paused_until = paused_until - ${by}`);
      await h.ctx.db.execute(sql`update email_domains set paused_until = paused_until - ${by}`);
      await h.ctx.db.execute(sql`update email_provider_events set next_attempt_at = next_attempt_at - ${by}`);
    };
    const contacts = await h.ctx.db.select().from(emailContacts);
    const acts: [number, () => Promise<unknown>][] = [
      [5, () => new Delivery(h.ctx).drain()],
      [2, () => Promise.all([new Delivery(h.ctx).drain(), new Delivery(h.ctx).drain()])],
      [3, () => new Delivery(mortal(1 + below(12), chance(0.5))).drain().catch(() => undefined)],
      [6, () => later(pick([31_000, 61_000, 3 * MINUTE, 6 * MINUTE, 16 * MINUTE, HOUR]))],
      [1, () => later(pick([5 * HOUR, 12 * HOUR, 23 * HOUR]))],
      [4, async () => {
        await arrive(someNews(1 + below(6), false));
        await Promise.all([processAll(h.ctx), processAll(h.ctx)]);
      }],
      [1, async () => {
        const { address, addressNormalized: key } = pick([...staged.values()]);
        const reason = pick(['hard_bounce', 'complaint'] as const);
        await contactTransaction(h.ctx, (tx) => suppressAddress(tx, database, { address: { address: address!, key: key! }, reason, source: 'bounce' }));
        (reason === 'hard_bounce' ? left.hard : left.complaint).add(key!);
      }],
      [1, async () => {
        const contact = pick(contacts);
        if (left.deleted.has(contact.id)) return;
        const answer = await asAdmin(h, 'POST', `/v1/email-databases/${id}/lists/${[...staged.values()].find(({ listId }) => listId)!.listId}/subscriptions`, { contactId: contact.id, state: 'unsubscribed' });
        if (answer.statusCode !== 200) throw new Error(answer.body);
        left.unsubscribed.add(contact.id);
      }],
      [1, async () => {
        const contact = pick(contacts);
        if (left.deleted.has(contact.id)) return;
        await contactTransaction(h.ctx, async (tx) => removeContact(tx, (await tx.select().from(emailContacts).where(eq(emailContacts.id, contact.id)).for('update'))[0]!));
        left.deleted.add(contact.id);
      }],
      [1, async () => {
        const reference = pick([...staged.keys()]);
        const before = (await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.id, reference)))[0]!;
        const [after] = await h.ctx.db.transaction((tx) => changeMessages(tx, [reference], (message) => cancelation(message, 'canceled')));
        if (after && (after.state !== 'canceled' || taken.has(reference))) wrong.push(`${reference} was canceled from ${before.state}, and had left`);
      }],
      [1, () => h.ctx.db.execute(sql`update email_connections set state = 'paused', paused_by = 'person', paused_until = null where id = ${connectionId}`)],
      [2, () => h.ctx.db.execute(sql`update email_connections set state = 'ready', paused_by = null, paused_until = null, consecutive_failures = ${pick([0, 0, FAILURES_TO_PAUSE])} where id = ${connectionId}`)],
    ];
    const weights = acts.reduce((sum, [weight]) => sum + weight, 0);
    for (let step = 0; step < 24; step += 1) {
      let at = below(weights);
      const [, act] = acts.find(([weight]) => (at -= weight) < 0)!;
      await act();
    }

    // --- The provider is well again, and everything it knows arrives ---
    calm = true;
    await h.ctx.db.execute(sql`update email_connections set state = 'ready', paused_by = null, paused_until = null, consecutive_failures = 0 where id = ${connectionId}`);
    for (let n = 0; n < 40; n += 1) {
      await new Delivery(h.ctx).drain();
      const [open] = (await h.ctx.db.execute<{ n: number }>(sql`select ((select count(*) from email_messages where state in ('queued', 'sending')) + (select count(*) from email_send_batches where resolve_at is not null))::int as n`)).rows;
      if (open!.n === 0) break;
      if (n === 39) wrong.push(`${open!.n} still wait`);
      await later(HOUR);
    }
    await arrive(news.splice(0).filter(() => true));
    await later(HOUR);
    await processAll(h.ctx);

    // --- What must hold ---
    const rows = await messagesOf(h.ctx, id);
    if (rows.length !== staged.size) wrong.push(`${rows.length} messages of ${staged.size}`);
    for (const { id: reference, state, storeContent, contentRemovedAt, values, inlineContent, critical } of rows) {
      const times = taken.get(reference) ?? 0;
      const says = `${reference} is ${state}, taken ${times} times, said ${JSON.stringify(said.get(reference) ?? [])}`;
      if (times === 0 && ['accepted', 'delivered', 'bounced'].includes(state)) wrong.push(says);
      if (times > 0 && ['queued', 'sending', 'skipped', 'canceled', 'pending'].includes(state)) wrong.push(says);
      const rank = stands(said.get(reference) ?? []);
      if (times > 0 && rank !== undefined && state !== rank && !(critical && rank === 'accepted')) wrong.push(says);
      if (!storeContent && state !== 'unknown' && (contentRemovedAt === null || values !== null || inlineContent !== null)) wrong.push(`${reference} kept its content`);
    }
    const moves = await h.ctx.db.execute<{ id: string; before: string; after: string }>(sql`select distinct id, before, after from model_moves`);
    for (const { id: reference, before, after } of moves.rows) {
      // One taken twice has the news of both.
      const sure = before === 'bounced' && taken.get(reference) === 1 && (said.get(reference) ?? []).some(({ type, bounceClass }) => type === 'suppressed' || (type === 'bounced' && bounceClass !== 'undetermined'));
      if (sure || !ALLOWED[before]!.split(' ').includes(after)) wrong.push(`${reference} went from ${before} to ${after}`);
    }
    // What the history says, the counters say (EM-103).
    const [told] = (await h.ctx.db.execute<{ events: number; messages: number }>(sql`select (select count(distinct message_id)::int from email_message_events where type in ('bounced', 'suppressed')) as events, (select count(*)::int from email_messages where bounced_at is not null) as messages`)).rows;
    if (told!.events !== told!.messages) wrong.push(`${told!.events} messages have a bounce in their history, and ${told!.messages} bounced`);
    const { counted, truth } = await countersAndTruth(h.ctx, id);
    if (JSON.stringify(Object.entries(counted).sort()) !== JSON.stringify(Object.entries(truth).sort())) wrong.push(`counters ${JSON.stringify(counted)} for ${JSON.stringify(truth)}`);
    const uneven = await h.ctx.db.execute(sql`
      select dimension from email_counters where dimension <> 'label' group by dimension
      having (sum(recipients), sum(accepted), sum(delivered), sum(failed), sum(unknown)) is distinct from (select (sum(recipients), sum(accepted), sum(delivered), sum(failed), sum(unknown)) from email_counters where dimension = 'total')`);
    if (uneven.rows.length > 0) wrong.push(`the dimensions do not add up: ${JSON.stringify(uneven.rows)}`);
    const negative = await h.ctx.db.execute(sql`select 1 from email_counters where least(recipients, attempted, accepted, delivered, bounced_hard, bounced_soft, failed, unknown, canceled) < 0`);
    if (negative.rows.length > 0) wrong.push('a counter is below zero');
    const states: Record<string, number> = {};
    for (const { state } of rows) states[state] = (states[state] ?? 0) + 1;
    return { wrong, states, taken: taken.size };
  }

  it(`holds over ${SEQUENCES} random histories`, async () => {
    const failures: string[] = [];
    const total: Record<string, number> = {};
    for (let n = 0; n < SEQUENCES && failures.length < 5; n += 1) {
      const seed = SEED * 1_000 + n;
      const { wrong, states } = await play(seed);
      for (const [state, count] of Object.entries(states)) total[state] = (total[state] ?? 0) + count;
      if (wrong.length > 0) failures.push(`seed ${seed} (${PROVIDERS[seed % PROVIDERS.length]![0]}): ${wrong.slice(0, 4).join('; ')}`);
    }
    if (process.env.INLET_MODEL_SEQUENCES) console.log(total);
    expect(failures).toEqual([]);
    // Not a history in which nothing happened.
    for (const state of ['accepted', 'delivered', 'bounced', 'failed', 'unknown', 'skipped']) expect(total[state] ?? 0, state).toBeGreaterThan(0);
  }, 600_000);
});
