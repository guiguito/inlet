import type { AppContext } from '../../src/context.js';
import type { Db } from '../../src/db/index.js';

/** `ctx` whose transactions, and other queries, go through these. */
function through(ctx: AppContext, alive: () => void, transaction: (work: (tx: Db) => Promise<unknown>, config?: unknown) => Promise<unknown>): AppContext {
  const db = new Proxy(ctx.db, {
    get: (target, name) => {
      if (name === 'transaction') return transaction;
      const value = Reflect.get(target, name) as unknown;
      return typeof value === 'function' ? (...args: unknown[]) => (alive(), (value as (...all: unknown[]) => unknown).apply(target, args)) : value;
    },
  });
  return { ...ctx, db };
}

/** A process that dies: at its nth transaction, before it or right after its commit, and is never heard of again. */
export function mortal(ctx: AppContext, at: number, afterCommit: boolean): AppContext {
  let [dead, n] = [false, 0];
  const alive = () => {
    if (dead) throw new Error('This process is dead.');
  };
  return through(ctx, alive, async (work) => {
    alive();
    n += 1;
    const last = n === at;
    if (last && !afterCommit) dead = true;
    alive();
    const result = await ctx.db.transaction(async (tx) => work(tx as unknown as Db));
    if (last) dead = true;
    alive();
    return result;
  });
}

/** The same, during which somebody else acts, once: just before its nth transaction. `count` says how many there were. */
export function interrupted(ctx: AppContext, at: number, act: () => Promise<unknown>): { ctx: AppContext; count: () => number } {
  let n = 0;
  return {
    count: () => n,
    ctx: through(ctx, () => undefined, async (work) => {
      n += 1;
      if (n === at) await act();
      return ctx.db.transaction(async (tx) => work(tx as unknown as Db));
    }),
  };
}
