import { sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailSendings, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { drawAudience } from './audience.js';
import { lockEmailDatabase } from './databases.js';
import { RESTORED } from './hold.js';
import { sendingMoved } from './sending-notices.js';
import { findSending, heldFrom, moveSending, stateConflict, wordOf, type SendingRow } from './sending-states.js';
import { stageMessages } from './staging.js';
import { changeMessages } from './states.js';

/**
 * Issues and campaigns in a database restored from a backup (hub section 11, EM-217). Those that could send by themselves are held at the first start on it, in the transaction that holds
 * their email database, so before any worker looks. The release makes what they had waiting `unknown`, as all else. Then a person says of each whether it had left since the backup, which
 * nothing here can tell. It had: whoever it was for is recorded as `unknown`, and it ends. It had not: what nobody had tried goes back where it was, and it goes on.
 *
 * The answer is written first (`takeAnswer`), and from then on the other one is refused. Its work goes a batch at a time while it is still held, and one last transaction ends it. Cut short, it
 * is still held, and whoever gives the same answer again finishes it, two people at once too.
 */

const BATCH = 500;

export const isRestored = ({ state, heldReason }: Pick<SendingRow, 'state' | 'heldReason'>): boolean => state === 'held' && heldReason === RESTORED;

/**
 * The first answer stands: of two people who say the opposite, the second is told so. One that had left began at its time, and before this server started on the backup: with the answer, since a
 * follow-up asks when (EM-218), also of one that is stopped before the work is done.
 */
export async function takeAnswer(ctx: AppContext, { holdSince }: Pick<EmailDatabaseRow, 'holdSince'>, sending: SendingRow, hadLeft: boolean): Promise<void> {
  const startedAt = sending.startedAt ?? new Date(Math.min(Date.now(), holdSince?.getTime() ?? Infinity, sending.scheduledAt?.getTime() ?? Infinity));
  const taken = await moveSending(ctx.db, sending.id, ['held'], { heldDetails: { ...sending.heldDetails, hadLeft }, ...(hadLeft ? { startedAt } : {}) }, sql`${emailSendings.heldReason} = ${RESTORED} and coalesce((${emailSendings.heldDetails} ->> 'hadLeft')::boolean, ${hadLeft}) = ${hadLeft}`);
  if (taken) return;
  const now = await findSending(ctx.db, sending.emailDatabaseId, sending.id);
  assertSameAnswer(now, hadLeft);
  throw stateConflict(now, 'be confirmed');
}
export function assertSameAnswer(sending: SendingRow, hadLeft: boolean): void {
  const said = sending.heldDetails?.hadLeft;
  if (said !== undefined && said !== hadLeft) throw apiError('sending_state_conflict', `Somebody has already said that this ${wordOf(sending)} had ${said ? '' : 'not '}left. Repeat that answer to finish what it began, or stop it.`, [{ path: 'hadLeft', code: 'sending_state_conflict', message: `The answer was ${said}.` }]);
}

/** Those held for another reason too: a person may have let them go since. An answer that the backup holds was about the one before, and goes with the start it wrote, which no other is as early as. */
export async function holdRestored(tx: Db, databaseId: string): Promise<void> {
  await tx.execute(sql`update email_sendings set held_details = held_details - 'hadLeft', started_at = case when started_at <= scheduled_at then null else started_at end where email_database_id = ${databaseId} and held_reason = ${RESTORED} and held_details ? 'hadLeft'`);
  const sendings = await tx.select().from(emailSendings).where(sql`${emailSendings.emailDatabaseId} = ${databaseId} and ${emailSendings.state} in ('scheduled', 'sending', 'paused', 'held') and ${emailSendings.heldReason} is distinct from ${RESTORED}`).orderBy(emailSendings.id).for('no key update');
  for (const sending of sendings) {
    const details = heldFrom(sending);
    const held = await moveSending(tx, sending.id, [sending.state], { state: 'held', heldReason: RESTORED, heldAt: new Date(), heldDetails: details });
    await sendingMoved(tx, held!, { kind: 'sending_held', principal: null, details: { reason: RESTORED, ...details } });
  }
}

/**
 * Of a message `m` that the release made unknown: nobody had handed it to a provider when the backup was taken, so whether it left is what the person answers. One that had been may have
 * arrived whatever they say, and stays in doubt; so does one that cannot be sent any more.
 */
export const untriedSql: SQL = sql`(m.state = 'unknown' and m.state_reason = 'restored_from_backup' and m.batch_id is null and m.repeated_at is null and not m.address_removed and m.content_removed_at is null)`;

/** The messages of a sending that `which` selects, a few hundred at a time in transactions of their own, while it is held. */
async function eachBatch(ctx: AppContext, { id, emailDatabaseId }: SendingRow, which: SQL, write: (tx: Db, ids: string[]) => Promise<unknown>): Promise<void> {
  const { rows } = await ctx.db.execute<{ id: string }>(sql`select m.id from email_messages m where m.sending_id = ${id} and m.sending_kind in ('issue', 'campaign') and ${which} order by m.id`);
  for (let from = 0; from < rows.length; from += BATCH) {
    const ids = rows.slice(from, from + BATCH).map((row) => row.id);
    await ctx.db.transaction(async (tx) => {
      await lockEmailDatabase(tx, emailDatabaseId);
      await tx.execute(sql`select 1 from email_contacts where id in (select contact_id from email_messages where id = any(${sql.param(ids)}::text[])) order by id for key share`);
      const now = await findSending(tx, emailDatabaseId, id, true);
      if (!isRestored(now)) throw stateConflict(now, 'be confirmed');
      await write(tx, ids);
    });
  }
}

/** It had not left: back in the queue what a wave had released, and the others to wait for theirs. To the address their contact has now (EM-023). */
export const putBack = (ctx: AppContext, sending: SendingRow): Promise<void> =>
  eachBatch(ctx, sending, untriedSql, async (tx, ids) => {
    const { rows } = await tx.execute<{ id: string; address: string; key: string }>(sql`select m.id, c.address, c.address_normalized as key from email_messages m join email_contacts c on c.id = m.contact_id where m.id = any(${sql.param(ids)}::text[]) and ${untriedSql}`);
    const to = new Map(rows.map((row) => [row.id, row]));
    await changeMessages(tx, [...to.keys()], ({ id, state, stateReason, batchId, addressRemoved, wave }) => {
      if (state !== 'unknown' || stateReason !== RESTORED || batchId !== null || addressRemoved) return null;
      const { address, key } = to.get(id)!;
      return { state: wave === null ? 'pending' : 'queued', address, addressNormalized: key, recipientDomain: key.split('@').at(-1)! };
    });
  });

/** It had left: everybody it was for is drawn, if nobody was yet, and has a message, `unknown`. Nobody can tell who was on the list that day: it is who would receive it now. */
export async function recordAsLeft(ctx: AppContext, sending: SendingRow): Promise<void> {
  const { id, emailDatabaseId } = sending;
  if (sending.audienceSize === null) await ctx.db.transaction((tx) => drawAudience(ctx, tx, sending, new Date()));
  await stageMessages(ctx, id, () => false, RESTORED);
  // Without a release, when the hold was taken away from the settings, they wait still.
  await eachBatch(ctx, await findSending(ctx.db, emailDatabaseId, id), sql`m.state in ('pending', 'queued')`, (tx, ids) =>
    changeMessages(tx, ids, ({ state }) => (state === 'pending' || state === 'queued' ? { state: 'unknown', stateReason: RESTORED, leaseExpiresAt: null, waitReason: null } : null)));
}

/**
 * Whether a message `m` was there when the backup was taken. Whatever became of it here, it may have left there, so only a person sends it again (EM-226, EM-218). By the restore, and not by its
 * reason, which the next claim takes away.
 */
export const fromBackupSql = ({ holdSince }: Pick<EmailDatabaseRow, 'holdSince'>): SQL<boolean> =>
  sql<boolean>`(m.state_reason is not distinct from ${RESTORED} or coalesce(m.created_at <= ${holdSince?.toISOString() ?? null}::timestamptz, false))`;

/**
 * Whether somebody has said of a sending that had begun when the backup was taken if it had left, or null for one that began since. From the activity, since what was said of a hold goes with it.
 */
export async function answeredSinceBackup(db: Db, { holdSince }: Pick<EmailDatabaseRow, 'holdSince'>, { id, emailDatabaseId, startedAt }: SendingRow): Promise<boolean | null> {
  if (holdSince === null || startedAt === null || startedAt > holdSince) return null;
  const { rows } = await db.execute(sql`select 1 from email_activity where email_database_id = ${emailDatabaseId} and kind = 'sending_confirmed' and subject_id = ${id} and created_at >= ${holdSince.toISOString()}::timestamptz and details ->> 'reason' = ${RESTORED} limit 1`);
  return rows.length > 0;
}
