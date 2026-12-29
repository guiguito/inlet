import type { AppContext } from '../../context.js';
import { forgetOldDeliveries, startWebhookSender } from '../email/webhook-sender.js';
import { watchChannels } from './channel.js';
import { solveSilent, tellRegressions, wakeForCrashGroups, wakeSnoozed } from './changes.js';
import { carryNews, missedNews } from './delivery-news.js';
import { forgetOldKeys } from './idempotency.js';
import { announceLate } from './late.js';
import { measureChanged } from './measures.js';
import { releaseDueReplies } from './replies.js';
import { runSupportRetention } from './retention.js';
import { forgetLostWishes, openWishes } from './submissions.js';
import { deleteFiltered } from './triage.js';
import { pruneUploads } from './uploads.js';
import { SUPPORT_WEBHOOKS } from './webhooks.js';

/** The support worker: passes on timers in the API process, each running once at a time, as the config worker's. A pass that fails is logged and runs at its next tick. */

type Pass = { name: string; intervalMs: number; run: (ctx: AppContext) => Promise<unknown> };

const passes: Pass[] = [
  { name: 'replies on their way', intervalMs: 1_000, run: (ctx) => releaseDueReplies(ctx) },
  { name: 'what became of emails', intervalMs: 2_000, run: (ctx) => carryNews(ctx) },
  { name: 'emails that nothing was told of', intervalMs: 60_000, run: (ctx) => missedNews(ctx) },
  { name: 'snoozes at their end', intervalMs: 30_000, run: (ctx) => wakeSnoozed(ctx) },
  { name: 'snoozes on a crash group', intervalMs: 5_000, run: (ctx) => wakeForCrashGroups(ctx) },
  { name: 'crashes that came back', intervalMs: 5_000, run: (ctx) => tellRegressions(ctx) },
  { name: 'waits past the reply target', intervalMs: 30_000, run: (ctx) => announceLate(ctx) },
  { name: 'figures of what changed', intervalMs: 30_000, run: (ctx) => measureChanged(ctx, new Date(Date.now() - 15 * 60_000)) },
  { name: 'figures of whatever is left', intervalMs: 60 * 60_000, run: (ctx) => measureChanged(ctx) },
  { name: 'conversations from submissions', intervalMs: 2_000, run: (ctx) => openWishes(ctx, new Date(ctx.now())) },
  { name: 'submissions and support databases that are gone', intervalMs: 10 * 60_000, run: (ctx) => forgetLostWishes(ctx.db) },
  { name: 'email channels', intervalMs: 60_000, run: (ctx) => watchChannels(ctx) },
  { name: 'conversations without an answer', intervalMs: 10 * 60_000, run: (ctx) => solveSilent(ctx) },
  { name: 'images and devices of no conversation', intervalMs: 10 * 60_000, run: (ctx) => pruneUploads(ctx, new Date(ctx.now())) },
  { name: 'idempotency keys', intervalMs: 60 * 60_000, run: (ctx) => forgetOldKeys(ctx.db) },
  { name: 'filtered conversations', intervalMs: 10 * 60_000, run: (ctx) => deleteFiltered(ctx, new Date(ctx.now())) },
  { name: 'retention', intervalMs: 60 * 60_000, run: (ctx) => runSupportRetention(ctx) },
  { name: 'log of outbound webhooks', intervalMs: 60_000, run: (ctx) => forgetOldDeliveries(ctx, undefined, SUPPORT_WEBHOOKS) },
];

/** Every pass runs at once, then on its timer. What it returns stops them, and waits for those under way. */
export function startSupportWorker(ctx: AppContext): () => Promise<void> {
  const running = new Map<string, Promise<void>>();
  const tick = (pass: Pass): void => {
    if (running.has(pass.name)) return;
    const run = pass
      .run(ctx)
      .then(() => undefined)
      .catch((error: unknown) => ctx.log.error({ err: error, pass: pass.name }, 'support worker pass failed'))
      .finally(() => running.delete(pass.name));
    running.set(pass.name, run);
  };
  const timers = passes.map((pass) => {
    tick(pass);
    return setInterval(() => tick(pass), pass.intervalMs).unref();
  });
  const stopWebhooks = startWebhookSender(ctx, SUPPORT_WEBHOOKS);
  return async () => {
    for (const timer of timers) clearInterval(timer);
    await Promise.all([...running.values(), stopWebhooks()]);
  };
}
