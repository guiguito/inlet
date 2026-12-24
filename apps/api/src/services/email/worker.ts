import type { AppContext } from '../../context.js';
import { checkDueConnections } from './connections.js';
import { startDelivery } from './delivery.js';
import { forgetOldKeys } from './idempotency.js';
import { forgetOldReach } from './key-ceilings.js';
import { closeKeyCeilings } from './notices.js';
import { expireImportFiles, runImports } from './imports.js';
import { ensureEventPartitions } from './partitions.js';
import { forgetOldEvents, processEvents } from './provider-events.js';
import { EventPulls } from './provider-pulls.js';
import { runEmailRemovals } from './removals.js';
import { forgetSecretContent } from './secret-content.js';

/**
 * The email worker: passes on timers in the API process, each running once at a time, as the
 * analytics and config workers'. A pass that fails is logged and runs at its next tick. Later
 * pieces add theirs to `passes`; the queue itself has a loop of its own (`delivery.ts`).
 */
type Pass = { name: string; intervalMs: number; run: (ctx: AppContext, stopping: () => boolean) => Promise<unknown> };

const HOUR = 60 * 60_000;

const passes: Pass[] = [
  { name: 'event partitions', intervalMs: 24 * HOUR, run: (ctx) => ensureEventPartitions(ctx.db, new Date()) },
  { name: 'removals', intervalMs: 30_000, run: runEmailRemovals },
  { name: 'imports', intervalMs: 2_000, run: runImports },
  { name: 'import files', intervalMs: 60 * 60_000, run: expireImportFiles },
  { name: 'provider events', intervalMs: 1_000, run: processAll },
  { name: 'connection checks', intervalMs: 15_000, run: checkDueConnections },
  { name: 'content not to keep', intervalMs: 60_000, run: forgetSecretContent },
  { name: 'old provider events', intervalMs: HOUR, run: forgetOldEvents },
  { name: 'idempotency keys', intervalMs: HOUR, run: (ctx) => forgetOldKeys(ctx.db) },
  { name: 'reach of keys', intervalMs: HOUR, run: (ctx) => forgetOldReach(ctx.db) },
  { name: 'key ceilings', intervalMs: 60_000, run: (ctx) => closeKeyCeilings(ctx.db) },
];

/** Until none is due: a campaign brings events faster than one batch a second. */
export async function processAll(ctx: AppContext, stopping: () => boolean = () => false): Promise<void> {
  while (!stopping() && (await processEvents(ctx)) > 0);
}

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
  const pulls = new EventPulls(ctx);
  const every: Pass[] = [...passes, { name: 'events to pull', intervalMs: 1_000, run: () => pulls.tick() }];
  const timers = every.map((pass) => {
    tick(pass);
    const timer = setInterval(() => tick(pass), pass.intervalMs);
    timer.unref();
    return timer;
  });
  const stopDelivery = startDelivery(ctx);
  return async () => {
    stopping = true;
    for (const timer of timers) clearInterval(timer);
    // The queue first: what it was sending is answered and written before the rest ends.
    await stopDelivery();
    await pulls.stop();
    await Promise.all(running.values());
  };
}
