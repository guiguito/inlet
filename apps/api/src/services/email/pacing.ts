import type { Capabilities } from './providers/contract.js';

/**
 * EM-227: how fast one connection may be called, across every sending that uses it. Two buckets fill at
 * the rate of the record: one that every message draws from, and one a tenth slower that marketing and
 * service messages draw from as well, so that a transactional message always finds the last tenth free.
 * While one waits for its turn, nothing else is given a place.
 *
 * In memory: one API instance is the supported topology (Foundations section 4). The daily quota, which
 * a restart must not forget, is in PostgreSQL.
 */

export const RESERVED = 0.1;

/**
 * Marketing and service messages a second, of every connection together, however fast a provider takes them. Rendering, recording and
 * counting them uses the processor the rest of Inlet answers with: on 2 vCPU a campaign without a pace left at 1,400 a second, and a receipt waited its turn (hub 9.3, which asks for 300).
 *
 * ponytail: one figure for every host. A large one that has to send faster needs it to be the operator's (Foundations FD-032).
 */
export const BULK_MOST = 400;

export class Bucket {
  private tokens: number;
  private at: number;
  constructor(public perSecond: number, now: number) {
    this.tokens = this.capacity;
    this.at = now;
  }
  /** A quarter of a second's worth, so that after a pause no second sees much more than the rate. One at least: a rate of 0.5 sends every two seconds. */
  private get capacity(): number {
    return Math.max(1, this.perSecond / 4);
  }
  available(now: number): number {
    this.tokens = Math.min(this.capacity, this.tokens + (Math.max(0, now - this.at) / 1000) * this.perSecond);
    this.at = now;
    return this.tokens;
  }
  take(n: number): void {
    this.tokens -= n;
  }
  /** Until one token is there. */
  waitMs(now: number): number {
    return Math.max(0, Math.ceil(((1 - this.available(now)) / this.perSecond) * 1000));
  }
  set rate(perSecond: number) {
    this.perSecond = perSecond;
  }
}

type Kind = 'messages' | 'calls';

export class Pacer {
  private readonly buckets = new Map<Kind, { all: Bucket; bulk: Bucket }>();
  /** Lanes of transactional messages that found no place. */
  private urgent = 0;
  private stoppedUntil = 0;

  /** `together`: what bulk messages of every connection draw from. */
  constructor(private readonly now: () => number = Date.now, private readonly together?: Bucket) {}

  /** The record may change with each check. */
  use(rate: Capabilities['rate']): void {
    for (const kind of ['messages', 'calls'] as const) {
      const perSecond = rate[kind];
      const known = this.buckets.get(kind);
      if (perSecond === null || perSecond <= 0) this.buckets.delete(kind);
      else if (!known) this.buckets.set(kind, { all: new Bucket(perSecond, this.now()), bulk: new Bucket(perSecond * (1 - RESERVED), this.now()) });
      else [known.all.rate, known.bulk.rate] = [perSecond, perSecond * (1 - RESERVED)];
    }
  }

  /** The provider asked to slow down: nothing leaves until then. */
  hold(ms: number): void {
    this.stoppedUntil = Math.max(this.stoppedUntil, this.now() + ms);
  }

  /** How many messages, and calls, may leave now. */
  room(bulk: boolean): Record<Kind, number> {
    const now = this.now();
    if (now < this.stoppedUntil || (bulk && this.urgent > 0)) return { messages: 0, calls: 0 };
    const of = (kind: Kind): number => {
      const pair = this.buckets.get(kind);
      if (!pair) return Number.POSITIVE_INFINITY;
      return Math.floor(bulk ? Math.min(pair.all.available(now), pair.bulk.available(now)) : pair.all.available(now));
    };
    return { messages: Math.min(of('messages'), bulk && this.together ? Math.floor(this.together.available(now)) : Number.POSITIVE_INFINITY), calls: of('calls') };
  }

  take(bulk: boolean, used: Record<Kind, number>): void {
    for (const [kind, pair] of this.buckets) {
      pair.all.available(this.now());
      pair.all.take(used[kind]);
      pair.bulk.available(this.now());
      if (bulk) pair.bulk.take(used[kind]);
    }
    if (bulk) this.together?.take(used.messages);
  }

  /** Until there may be room. */
  waitMs(bulk: boolean): number {
    const now = this.now();
    const waits = [...this.buckets.values()].map((pair) => (bulk ? Math.max(pair.all.waitMs(now), pair.bulk.waitMs(now)) : pair.all.waitMs(now)));
    return Math.max(1, this.stoppedUntil - now, ...waits, bulk ? Math.max(this.together?.waitMs(now) ?? 0, this.urgent > 0 ? 50 : 0) : 0);
  }

  /** While a transactional lane waits for its turn, bulk is given none. */
  async whileUrgent<T>(work: () => Promise<T>): Promise<T> {
    this.urgent += 1;
    try {
      return await work();
    } finally {
      this.urgent -= 1;
    }
  }
}
