import { describe, expect, it } from 'vitest';
import { figuresOf } from '../../src/services/email/counters.js';
import { Pacer } from '../../src/services/email/pacing.js';
import { isAuthenticationRefusal } from '../../src/services/email/provider-events.js';
import { afterEvent, afterOutcome, backoffMs, type Evidence, type MessageFacts } from '../../src/services/email/states.js';

/** What events and answers make of a message (EM-101, EM-220, EM-223, EM-234), without a database. */

const created = new Date('2026-12-24T08:00:00Z');
const now = new Date('2026-12-24T12:00:00Z');
const message = (change: Partial<MessageFacts> = {}): MessageFacts => ({
  id: 'msg_1', emailDatabaseId: 'eml_1', contactId: null, address: 'a@b.co', addressNormalized: 'a@b.co', addressRemoved: false, recipientDomain: 'b.co', senderDomain: 'c.co', sendingKind: 'transactional', sendingId: null, step: null, wave: null,
  variant: null, stream: 'transactional', listId: null, labels: [], critical: false, language: 'en', storeContent: true, contentRemovedAt: null, scheduledAt: null, notBefore: created, waitReason: null, state: 'accepted', stateReason: null, stateAt: created,
  diagnostic: null, connectionId: 'ecn_1', onTestConnection: false, attempts: 1, firstAttemptAt: created, lastAttemptAt: created, leaseExpiresAt: null, batchId: 'ebt_1', batchPosition: 0, sendAlone: false, repeatedAt: null, providerMessageId: null,
  trackedIndividually: false, acceptedAt: created, deliveredAt: null, bouncedAt: null, bounceClass: null, complainedAt: null, firstOpenedAt: null, firstClickedAt: null, unsubscribedAt: null, goalReachedAt: null, createdAt: created, causedByCredentialId: null, templateId: null,
  ...change,
});
const at = (minute: number) => new Date(created.getTime() + minute * 60_000);
const event = (type: Evidence['type'], minute: number, more: Partial<Evidence> = {}): Evidence => ({ type, at: at(minute), diagnostic: null, ...more });
const play = (start: MessageFacts, events: Evidence[]): MessageFacts => events.reduce((before, one) => ({ ...before, ...afterEvent(before, one, now) }), start);
const outcomes = ({ state, bounceClass, deliveredAt, bouncedAt, complainedAt, acceptedAt }: MessageFacts) => ({ state, bounceClass, delivered: deliveredAt !== null, bounced: bouncedAt !== null, complained: complainedAt !== null, accepted: acceptedAt !== null });
const permutations = <T>(all: T[]): T[][] => (all.length < 2 ? [all] : all.flatMap((one, index) => permutations([...all.slice(0, index), ...all.slice(index + 1)]).map((rest) => [one, ...rest])));

describe('the ranking of events (EM-234)', () => {
  it.each<[string, Evidence['type'][], string]>([
    ['a delivery outranks an acceptance', ['accepted', 'delivered'], 'delivered'],
    ['a bounce outranks a delivery', ['delivered', 'bounced'], 'bounced'],
    ['a complaint leaves the state and counts as delivered', ['complained'], 'delivered'],
    ['an opening implies a delivery', ['opened'], 'delivered'],
    ['a click implies a delivery', ['clicked'], 'delivered'],
    ['a delivery outranks a failure', ['failed', 'delivered'], 'delivered'],
    ['a delay changes nothing', ['delayed'], 'accepted'],
    ['what is only information changes nothing', ['informational'], 'accepted'],
    ['a refusal by the provider’s list is a bounce', ['suppressed'], 'bounced'],
  ])('%s', (_, types, state) => {
    for (const order of permutations(types)) expect(play(message(), order.map((type, n) => event(type, n)))).toMatchObject({ state });
  });

  it('ends the same whatever the order, from every state a message can be in when its events come', () => {
    const all = [event('accepted', 1), event('delivered', 2), event('bounced', 3, { bounceClass: 'soft' }), event('bounced', 4, { bounceClass: 'hard' }), event('complained', 5), event('failed', 6)];
    const subsets = Array.from({ length: 2 ** all.length - 1 }, (_, mask) => all.filter((_one, bit) => ((mask + 1) >> bit) & 1));
    for (const start of [message(), message({ state: 'sending', acceptedAt: null }), message({ state: 'unknown', acceptedAt: null })]) {
      for (const subset of subsets) {
        const ends = new Set(permutations(subset).map((order) => JSON.stringify(outcomes(play(start, order)))));
        expect([...ends], subset.map(({ type }) => type).join(', ')).toHaveLength(1);
        // Said twice, it is said once.
        expect(JSON.stringify(outcomes(play(start, [...subset, ...subset])))).toBe([...ends][0]);
      }
    }
  });

  it('settles a message that was in doubt, being sent, or waiting to be tried again after it had left', () => {
    for (const state of ['unknown', 'sending', 'queued'] as const) expect(play(message({ state, acceptedAt: null }), [event('delivered', 1)])).toMatchObject({ state: 'delivered', acceptedAt: at(1), deliveredAt: at(1) });
    // One that never left has no event: it is another's, or a mistake.
    for (const state of ['pending', 'canceled', 'skipped'] as const) expect(afterEvent(message({ state, acceptedAt: null, attempts: 0 }), event('delivered', 1), now)).toBeNull();
    expect(afterEvent(message({ state: 'queued', acceptedAt: null, attempts: 0 }), event('delivered', 1), now)).toBeNull();
  });

  it('believes no clock that is wrong', () => {
    expect(play(message(), [{ ...event('delivered', 0), at: new Date('2031-01-01') }]).deliveredAt).toEqual(now);
    expect(play(message(), [{ ...event('delivered', 0), at: new Date('1970-01-01') }]).deliveredAt).toEqual(created);
  });
});

describe('what a message counts for (EM-101)', () => {
  const counts = (one: MessageFacts) => figuresOf(one).map(({ figure }) => figure).sort();
  it('counts every outcome it had, and where it stands', () => {
    expect(counts(play(message(), [event('delivered', 1), event('complained', 2)]))).toEqual(['accepted', 'attempted', 'complained', 'delivered', 'recipients']);
    expect(counts(play(message(), [event('delivered', 1), event('bounced', 2, { bounceClass: 'hard' })]))).toEqual(['accepted', 'attempted', 'bouncedHard', 'delivered', 'recipients']);
    expect(counts(play(message(), [event('suppressed', 1)]))).toEqual(['accepted', 'attempted', 'bouncedSuppressed', 'recipients']);
    expect(counts(play(message(), [event('suppressed', 1, { countsAsBounce: true })]))).toEqual(['accepted', 'attempted', 'bouncedHard', 'recipients']);
    expect(counts(play(message(), [event('bounced', 1, { bounceClass: 'undetermined' })]))).toEqual(['accepted', 'attempted', 'bouncedSoft', 'recipients']);
    expect(counts(message({ state: 'unknown', acceptedAt: null }))).toEqual(['attempted', 'recipients', 'unknown']);
    expect(counts(message({ state: 'queued', acceptedAt: null }))).toEqual(['recipients']);
    expect(counts(message({ state: 'skipped', stateReason: 'marketing_paused', acceptedAt: null }))).toEqual(['recipients', 'skippedMarketingPaused']);
  });
});

describe('answers and retries (EM-223)', () => {
  it('waits from 30 seconds to an hour, spread', () => {
    for (let attempt = 0; attempt < 14; attempt += 1) {
      const [least, most] = [backoffMs(attempt, 1), backoffMs(attempt, 0)];
      expect(least).toBeGreaterThanOrEqual(30_000);
      expect(most).toBe(Math.min(3_600_000, 30_000 * 2 ** attempt));
      expect(least).toBeLessThanOrEqual(most);
    }
  });
  it('keeps what an event said before the answer, and takes the ID from the answer', () => {
    const delivered = play(message({ state: 'sending', acceptedAt: null }), [event('delivered', 1)]);
    expect(afterOutcome(delivered, { outcome: 'accepted', providerMessageId: 'x' }, now)).toEqual({ providerMessageId: 'x' });
    expect(afterOutcome(delivered, { outcome: 'unknown', diagnostic: 'lost' }, now)).toBeNull();
    expect(afterOutcome(delivered, { outcome: 'retry', diagnostic: 'busy' }, now)).toBeNull();
  });
});

describe('refusals that name authentication (EM-264)', () => {
  it('are told from the others by their code', () => {
    for (const words of ['550 5.7.515 Access denied, sending domain does not meet the required authentication level', '550-5.7.26 Unauthenticated email is not accepted']) expect(isAuthenticationRefusal(words)).toBe(true);
    for (const words of [null, '', '550 5.1.1 No such user', '550 5.7.1 Message blocked', '5.7.2600']) expect(isAuthenticationRefusal(words)).toBe(false);
  });
});

describe('the pace of a connection (EM-227)', () => {
  /** Runs two lanes against a clock, and counts what each was given. */
  const run = (rate: { messages: number | null; calls: number | null }, seconds: number, wants: { transactional: number }) => {
    let clock = 0;
    const pacer = new Pacer(() => clock);
    pacer.use(rate);
    const given = { transactional: 0, bulk: 0 };
    for (; clock < seconds * 1000; clock += 10) {
      const due = Math.min(Math.floor((wants.transactional * clock) / 1000) - given.transactional, pacer.room(false).messages, pacer.room(false).calls);
      if (due > 0) {
        pacer.take(false, { messages: due, calls: due });
        given.transactional += due;
      }
      const room = pacer.room(true);
      const n = Math.min(room.messages, room.calls, 1_000);
      if (n > 0) {
        pacer.take(true, { messages: n, calls: n });
        given.bulk += n;
      }
    }
    return given;
  };
  it('never passes the rate, and leaves bulk nine tenths of it', () => {
    const alone = run({ messages: 100, calls: null }, 10, { transactional: 0 });
    expect(alone.bulk).toBeGreaterThan(880);
    expect(alone.bulk).toBeLessThanOrEqual(925);
    const both = run({ messages: null, calls: 100 }, 10, { transactional: 30 });
    expect(both.transactional).toBeGreaterThanOrEqual(295);
    expect(both.transactional + both.bulk).toBeLessThanOrEqual(1_026);
  });
  it('gives bulk nothing while a transactional message waits its turn, or while the provider asked to wait', async () => {
    let clock = 0;
    const pacer = new Pacer(() => clock);
    pacer.use({ messages: 10, calls: null });
    await pacer.whileUrgent(async () => expect(pacer.room(true).messages).toBe(0));
    expect(pacer.room(true).messages).toBeGreaterThan(0);
    pacer.hold(2_000);
    clock = 1_999;
    expect([pacer.room(false).messages, pacer.waitMs(false)]).toEqual([0, 1]);
    clock = 2_000;
    expect(pacer.room(false).messages).toBeGreaterThan(0);
  });
});
