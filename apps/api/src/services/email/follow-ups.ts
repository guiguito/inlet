import { and, desc, eq, sql } from 'drizzle-orm';
import type { GuardPause, SendingDraft, SendingState } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import { emailActivity, emailDatabases, emailSendings, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import type { Principal } from '../access.js';
import { actorOf } from '../config-databases.js';
import { recordEmailActivity } from './activity.js';
import { lockEmailDatabase } from './databases.js';
import { releasedMore } from './delivery.js';
import { answeredSinceBackup, fromBackupSql } from './restored-sendings.js';
import { findSending, hasLeft, moveSending, startedByKey, stateConflict, versionOf, wordOf, type SendingRow } from './sending-states.js';
import { assertMaySend, assertMaySendToMany, assertRecipientCount, SENDINGS_PAGE } from './sending-to-many.js';
import { nudgeSendings } from './sending-runner.js';
import { copyOf } from './sendings.js';
import { backToQueue, changeMessages, type MessageFacts, type MessagePatch } from './states.js';
import { withoutTest } from './variants.js';

/**
 * Whoever a sending left. Over, it is never started again: another one follows it, with an audience taken from it (EM-218, `audience.ts`). In progress,
 * its failed messages are sent again in place (EM-226).
 */

export const FOLLOW_UPS = ['capped', 'joined_since', 'not_released', 'not_received'] as const;
export type FollowUp = (typeof FOLLOW_UPS)[number];

/** Section 11 of the hub, EM-093: only a person decides that what a backup brought back did not leave. */
function assertMayRepeat(principal: Principal, restored: boolean): void {
  if (restored && principal.kind === 'credential') throw apiError('insufficient_scope', 'What was here when the backup was taken that this email database was restored from may have left since, or have been followed up. Only a signed-in person can send it again.');
}

/**
 * EM-263: what a copy leaves out so as not to be paused for the same reason: the imports the guard named when at least half of what it found came
 * from them, and otherwise the domains with them. From the activity, which keeps what each pause found.
 */
async function excludeCause(ctx: AppContext, sending: SendingRow, exclude: SendingDraft['audience']['exclude']): Promise<SendingDraft['audience']['exclude']> {
  const pauses = await ctx.db.select({ details: emailActivity.details }).from(emailActivity)
    .where(and(eq(emailActivity.emailDatabaseId, sending.emailDatabaseId), eq(emailActivity.kind, 'sending_paused'), eq(emailActivity.subjectId, sending.id), sql`${emailActivity.details} ->> 'by' = 'guard'`)).orderBy(desc(emailActivity.id));
  if (pauses.length === 0) throw apiError('validation_failed', `The guard did not pause this ${wordOf(sending)}, so it named nobody to leave out.`, [{ path: 'excludeCause', code: 'invalid', message: 'Take this out.' }]);
  const [imports, domains] = [new Set(exclude.imports), new Set(exclude.domains)];
  for (const { details } of pauses) {
    const found = details as unknown as GuardPause;
    for (const { importId } of found.imports) imports.add(importId);
    const all = (found.bounces.crossed ? found.bounces : found.complaints).count;
    if (found.imports.reduce((sum, { count }) => sum + count, 0) * 2 < all) for (const { domain } of found.domains) domains.add(domain);
  }
  return { ...exclude, imports: [...imports], domains: [...domains] };
}

/**
 * EM-218: a draft that follows one that is over, with what it said, for those it left. Nobody is written to: sending it is an act of its own, with its
 * pre-flight and its number, for whoever may (EM-150). Those who joined since are narrowed as the first one was; the others were chosen
 * already, so only what it excluded is kept. Nobody is held out of it, and it tests nothing: it sends the version that won, or A when none was chosen (EM-617).
 */
export async function followUp(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, what: FollowUp, { mayReceiveTwice = false, excludeCause: without = false }: { mayReceiveTwice?: boolean | undefined; excludeCause?: boolean | undefined } = {}): Promise<SendingRow> {
  const row = await findSending(ctx.db, database.id, id);
  const over: readonly SendingState[] = ['sent', 'stopped', 'failed'];
  if (!over.includes(row.state)) throw stateConflict(row, 'be followed up until it is over. Its failed messages can be sent again in place');
  if (row.finishedAt === null) throw stateConflict(row, 'be followed up until its last messages are canceled. Try again in a moment');
  if (row.audienceSize === null) throw stateConflict(row, 'be followed up: nobody was chosen yet. Duplicate it');
  // It would be sent whole, to those its follow-up reached as well.
  if (row.state === 'failed' && !(await hasLeft(ctx.db, id))) throw stateConflict(row, 'be followed up: it reached nobody. Make it a draft again');
  const twice = (who: string) => apiError('confirmation_mismatch', `${who}, so some people may receive this twice. If that is acceptable, repeat the request with \`mayReceiveTwice: true\`.`, [{ path: 'mayReceiveTwice', code: 'required', message: 'Confirm with true.' }]);
  // Whom it left when the backup was taken, it may have reached since, or a follow-up of it, those who joined later too.
  const answered = await answeredSinceBackup(ctx.db, database, row);
  assertMayRepeat(principal, answered !== null);
  if (answered === false && !mayReceiveTwice) {
    const over = row.finishedAt !== null && row.finishedAt <= database.holdSince!;
    throw twice(`This ${wordOf(row)} was ${over ? 'over' : 'under way'} when the backup was taken that this email database was restored from, and ${over ? 'may have been followed up since' : 'nobody has said whether it had left since'}`);
  }
  if (what === 'not_received') {
    const { rows: [doubt] } = await ctx.db.execute<{ unknown: number; restored: boolean }>(sql`select (count(*) filter (where m.state = 'unknown'))::int as unknown, coalesce(bool_or(${fromBackupSql(database)}), false) as restored from email_messages m where m.sending_id = ${id} and m.state in ('failed', 'unknown')`);
    assertMayRepeat(principal, doubt!.restored);
    if (doubt!.unknown > 0 && !mayReceiveTwice) throw twice(`Nobody knows whether ${doubt!.unknown.toLocaleString('en-US')} of these messages left`);
  }
  const version = withoutTest(versionOf(row), row.winner);
  const { audience } = version;
  const exclude = without ? await excludeCause(ctx, row, audience.exclude) : audience.exclude;
  const draft: SendingDraft = { ...version, holdoutPercent: 0, public: row.kind === 'issue' ? false : version.public, audience: what === 'joined_since' ? { ...audience, exclude } : { tags: [], exclude } };
  return ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id, 'no key update');
    // Deleted meanwhile, there is nobody to follow.
    await findSending(tx, database.id, id);
    return copyOf(tx, row, draft, `${row.name.slice(0, 188)} (follow-up)`, actorOf(principal), { id, followsId: id, followsWhat: what });
  });
}

const BATCH = 500;
const RETRIED_IN: readonly SendingState[] = ['sending', 'paused'];

export type Retry = { /** EM-226: a person has accepted that some may receive it twice. */ unknown?: boolean | undefined; confirmRecipientCount?: number | undefined; promotesNothing?: boolean | undefined };
export type Retried = { queued: number; contentRemoved: number; unknown: number; beingRepeated: number };

/**
 * As if it were new, but for what is known of it: an event of the attempt before still counts, so its attempts do not start from none (`afterEvent`),
 * and one that was unknown never becomes "canceled" or "skipped", which say that nobody received it. The next acceptance brings its own ID of the provider.
 */
const again = (message: MessageFacts, now: Date): MessagePatch => ({
  ...backToQueue(message), attempts: Math.min(1, message.attempts), firstAttemptAt: message.attempts > 0 ? now : null, providerMessageId: null, diagnostic: null,
  ...(message.state === 'unknown' ? { repeatedAt: now } : {}),
});

/**
 * EM-226: the failed messages of one in progress back in the queue, and with `unknown` those nobody knows of. Consent, suppressions and limits are looked at
 * as each leaves. A few hundred at a time, each on the condition that it is as it was read: of two people who press, and the queue at work,
 * each message goes once more. One whose content is no longer kept stays (EM-141), and one whose batch will go again under its key is left to it (EM-224).
 */
export async function retryFailures(ctx: AppContext, database: EmailDatabaseRow, principal: Principal, id: string, { unknown = false, confirmRecipientCount, promotesNothing }: Retry = {}): Promise<{ sending: SendingRow; retried: Retried }> {
  const seen = await findSending(ctx.db, database.id, id);
  const what = `send the failed messages of this ${wordOf(seen)} again`;
  const conflict = (sending: SendingRow) => stateConflict(sending, `have its failed messages sent again${sending.finishedAt === null ? '' : '. Follow it up'}`);
  await assertMaySend(ctx, database, principal, seen, what, promotesNothing);
  if (!RETRIED_IN.includes(seen.state)) throw conflict(seen);

  const { rows } = await ctx.db.execute<{ id: string; state: string; at: string; gone: boolean; repeats: boolean; restored: boolean }>(sql`
    select m.id, m.state, m.state_at::text as at, m.content_removed_at is not null or m.address is null as gone, ${fromBackupSql(database)} as restored,
      m.state = 'unknown' and exists (select 1 from email_send_batches b where b.id = m.batch_id and b.resolve_at is not null and b.idempotency_key is not null) as repeats
    from email_messages m where m.sending_id = ${id} and m.state in ('failed', 'unknown') order by m.place`);
  const contentRemoved = rows.filter(({ gone }) => gone).length;
  const kept = rows.filter(({ gone }) => !gone);
  const beingRepeated = kept.filter(({ repeats }) => repeats).length;
  const doubtful = kept.filter(({ state, repeats }) => state === 'unknown' && !repeats);
  const chosen = kept.filter(({ state, repeats }) => !repeats && (state === 'failed' || unknown));
  assertMayRepeat(principal, chosen.some(({ restored }) => restored));
  assertRecipientCount(confirmRecipientCount, chosen.length);

  let [queued, doubtfulQueued] = [0, 0];
  let entry: number | null = null;
  for (let from = 0; from < chosen.length; from += BATCH) {
    const batch = new Map(chosen.slice(from, from + BATCH).map((one) => [one.id, one]));
    const goesOn = await ctx.db.transaction(async (tx) => {
      // Against the switch of key sending.
      await lockEmailDatabase(tx, database.id, 'no key update');
      const [now] = await tx.select().from(emailDatabases).where(eq(emailDatabases.id, database.id));
      assertMaySendToMany(ctx, now!, principal, what, SENDINGS_PAGE);
      // Its end comes after, and waits for these, or came before.
      const [sending] = await tx.select().from(emailSendings).where(eq(emailSendings.id, id)).for('no key update');
      if (!sending || !RETRIED_IN.includes(sending.state)) {
        if (from === 0) throw conflict(sending ?? seen);
        return null;
      }
      const at = new Date();
      // Read as PostgreSQL has it, to the microsecond.
      const { rows: same } = await tx.execute<{ id: string }>(sql`select m.id from email_messages m join jsonb_to_recordset(${JSON.stringify([...batch.values()])}::jsonb) r (id text, state text, at timestamptz) on r.id = m.id and r.state = m.state::text and r.at = m.state_at order by m.id for update of m`);
      const written = await changeMessages(tx, same.map((one) => one.id), (message) => (message.contentRemovedAt !== null || message.addressRemoved ? null : again(message, at)));
      if (written.length > 0) await moveSending(tx, id, [sending.state], startedByKey(principal));
      const doubts = written.filter(({ repeatedAt }) => repeatedAt?.getTime() === at.getTime()).length;
      // One entry, of what went: a crash between two batches leaves it true.
      const details = { recipients: queued + written.length, unknown: doubtfulQueued + doubts };
      const told = entry;
      if (told !== null) await tx.update(emailActivity).set({ details }).where(eq(emailActivity.id, told));
      return { written: written.length, doubts, entry: told ?? (written.length === 0 ? null : await recordEmailActivity(tx, { databaseId: database.id, kind: 'sending_retried', principal, subjectId: id, details })) };
    });
    if (goesOn === null) break;
    queued += goesOn.written;
    doubtfulQueued += goesOn.doubts;
    entry = goesOn.entry;
  }
  releasedMore(ctx);
  nudgeSendings(ctx);
  return { sending: await findSending(ctx.db, database.id, id), retried: { queued, contentRemoved, unknown: unknown ? 0 : doubtful.length, beingRepeated } };
}
