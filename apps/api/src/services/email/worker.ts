import type { AppContext } from '../../context.js';
import { ensureEventPartitions } from './partitions.js';
import { runEmailRemovals } from './removals.js';

/**
 * The email worker: passes on timers in the API process, each running once at a time, as the
 * analytics and config workers'. A pass that fails is logged and runs at its next tick. Later
 * pieces add theirs to `passes`; the queue itself has a loop of its own (piece 5).
 */
type Pass = { name: string; intervalMs: number; run: (ctx: AppContext, stopping: () => boolean) => Promise<unknown> };

const passes: Pass[] = [
  { name: 'event partitions', intervalMs: 24 * 60 * 60_000, run: (ctx) => ensureEventPartitions(ctx.db, new Date()) },
  { name: 'removals', intervalMs: 30_000, run: runEmailRemovals },
];

export function startEmailWorker(ctx: AppContext): () => Promise<void> {
  let stopping = false;
  const running = new Map<string, Promise<void>>();
  const tick = (pass: Pass): void => {
    if (running.has(pass.name)) return;
    const run = pass
      .run(ctx, () => stopping)
      .then(() => undefined)
      .catch((error: unknown) => ctx.log.error({ err: error, pass: pass.name }, 'email worker pass failed'))
      .finally(() => running.delete(pass.name));
    running.set(pass.name, run);
  };
  const timers = passes.map((pass) => {
    tick(pass);
    const timer = setInterval(() => tick(pass), pass.intervalMs);
    timer.unref();
    return timer;
  });
  return async () => {
    stopping = true;
    for (const timer of timers) clearInterval(timer);
    await Promise.all(running.values());
  };
}
