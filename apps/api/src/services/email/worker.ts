import type { AppContext } from '../../context.js';
import { AnalyticsCopy, forgetCopiedClicks } from './analytics-link.js';
import { checkDueConnections } from './connections.js';
import { startDelivery } from './delivery.js';
import { checkDueDomains } from './domains.js';
import { checkDueReceivingDomains } from './inbound/domains.js';
import { takeMail } from './inbound/mail.js';
import { closeHeldNotices } from './automatic.js';
import { forgetOldKeys } from './idempotency.js';
import { checkDueLinkDomains } from './link-domain.js';
import { forgetOldReach } from './key-ceilings.js';
import { closeKeyCeilings } from './notices.js';
import { expireImportFiles, runImports } from './imports.js';
import { freezeGoals } from './goals.js';
import { refreshProductGoals } from './product-goals.js';
import { EventStoreCopy } from './event-store.js';
import { ensureEventPartitions } from './partitions.js';
import { forgetOldEvents, processEvents } from './provider-events.js';
import { EventPulls, MailPulls } from './provider-pulls.js';
import { readDueSuppressions } from './provider-suppressions.js';
import { runEmailRemovals } from './removals.js';
import { watchTransactional } from './reputation.js';
import { flushPageFigures } from './page-figures.js';
import { runEmailRetention } from './retention.js';
import { forgetSecretContent } from './secret-content.js';
import { startSendings } from './sending-runner.js';
import { forgetUnconfirmed } from './subscriptions-confirmation.js';
import { flushTracking } from './tracking.js';
import { rollWarmups } from './warmups.js';
import { forgetOldDeliveries, startWebhookSender } from './webhook-sender.js';

/**
 * The email worker: passes on timers in the API process, each running once at a time, as the
 * analytics and config workers'. A pass that fails is logged and runs at its next tick. Later
 * pieces add theirs to `passes`; the queue itself has a loop of its own (`delivery.ts`).
 */
type Pass = { name: string; intervalMs: number; run: (ctx: AppContext, stopping: () => boolean) => Promise<unknown> };

const HOUR = 60 * 60_000;
const COPY = 'copy to the event store';
const ANALYTICS = 'copy to the linked analytics databases';

const passes: Pass[] = [
  { name: 'event partitions', intervalMs: 24 * HOUR, run: (ctx) => ensureEventPartitions(ctx.db, new Date()) },
  { name: 'removals', intervalMs: 30_000, run: runEmailRemovals },
  { name: 'imports', intervalMs: 2_000, run: runImports },
  { name: 'import files', intervalMs: 60 * 60_000, run: expireImportFiles },
  { name: 'provider events', intervalMs: 1_000, run: processAll },
  { name: 'opens and clicks', intervalMs: 2_000, run: flushTracking },
  { name: 'figures of the public pages', intervalMs: 2_000, run: flushPageFigures },
  { name: 'subscriptions nobody confirmed', intervalMs: HOUR, run: forgetUnconfirmed },
  { name: 'connection checks', intervalMs: 15_000, run: checkDueConnections },
  { name: 'domain checks', intervalMs: 15_000, run: checkDueDomains },
  { name: 'receiving domain checks', intervalMs: 15_000, run: checkDueReceivingDomains },
  { name: 'link domain checks', intervalMs: 15_000, run: checkDueLinkDomains },
  { name: 'suppression lists of providers', intervalMs: 20_000, run: readDueSuppressions },
  { name: 'retention', intervalMs: 60_000, run: runEmailRetention },
  { name: 'content not to keep', intervalMs: 60_000, run: forgetSecretContent },
  { name: 'old provider events', intervalMs: HOUR, run: forgetOldEvents },
  { name: 'idempotency keys', intervalMs: HOUR, run: (ctx) => forgetOldKeys(ctx.db) },
  { name: 'reach of keys', intervalMs: HOUR, run: (ctx) => forgetOldReach(ctx.db) },
  { name: 'notices of automatic messages that wait', intervalMs: 60_000, run: closeHeldNotices },
  { name: 'key ceilings', intervalMs: 60_000, run: (ctx) => closeKeyCeilings(ctx.db) },
  { name: 'guard on the transactional stream', intervalMs: 30_000, run: watchTransactional },
  { name: 'days of warm-up plans', intervalMs: 60_000, run: rollWarmups },
  { name: 'goals on product events', intervalMs: 60_000, run: refreshProductGoals },
  { name: 'goals whose time is over', intervalMs: 5 * 60_000, run: freezeGoals },
  { name: 'copied clicks to delete', intervalMs: 5 * 60_000, run: (ctx) => forgetCopiedClicks(ctx) },
  { name: 'log of outbound webhooks', intervalMs: 60_000, run: forgetOldDeliveries },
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
  const mail = new MailPulls(ctx);
  const copy = new EventStoreCopy(ctx);
  const analytics = new AnalyticsCopy(ctx);
  const sendings = startSendings(ctx);
  const every: Pass[] = [...passes, { name: 'issues and campaigns', intervalMs: 1_000, run: () => sendings.tick() }, { name: 'events to pull', intervalMs: 1_000, run: () => pulls.tick() }, { name: 'mail to ask for', intervalMs: 1_000, run: () => mail.tick() }, { name: 'mail that arrived', intervalMs: 1_000, run: (_, over) => takeMail(ctx, over, mail.stopping) }, { name: COPY, intervalMs: 2_000, run: (_, over) => copy.tick(over) }, { name: ANALYTICS, intervalMs: 2_000, run: (_, over) => analytics.tick(over) }];
  const timers = every.map((pass) => {
    tick(pass);
    const timer = setInterval(() => tick(pass), pass.intervalMs);
    timer.unref();
    return timer;
  });
  const stopDelivery = startDelivery(ctx);
  const stopWebhooks = startWebhookSender(ctx);
  return async () => {
    stopping = true;
    for (const timer of timers) clearInterval(timer);
    // Each of its steps may be done again, so it ends after the one it is at.
    const sendingsAtRest = sendings.stop();
    // The queue first: what it was sending is answered and written before the rest ends.
    await stopDelivery();
    await Promise.all([sendingsAtRest, pulls.stop(), mail.stop(), stopWebhooks()]);
    const copying = [running.get(COPY), running.get(ANALYTICS)];
    await Promise.all([...running.values()].filter((run) => !copying.includes(run)));
    // After the last request was answered (EM-254).
    await flushTracking(ctx).catch((error: unknown) => ctx.log.error({ err: error }, 'the last opens and clicks could not be written'));
    await flushPageFigures(ctx).catch((error: unknown) => ctx.log.error({ err: error }, 'the last figures of the public pages could not be written'));
    // Last: an event store that hangs keeps its answer for thirty seconds, which is all the time Docker gives, and nothing else may be lost to it (EM-107).
    await Promise.all(copying);
  };
}
