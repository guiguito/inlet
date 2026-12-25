import { sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailSendings, type EmailDatabaseRow } from '../../db/schema.js';
import { drawAudience } from './audience.js';
import { lockEmailDatabase } from './databases.js';
import { RESTORED } from './hold.js';
import { sendingMoved } from './sending-notices.js';
import { findSending, heldFrom, moveSending, stateConflict, type SendingRow } from './sending-states.js';
import { stageMessages } from './staging.js';
import { changeMessages } from './states.js';

/**
 * Issues and campaigns in a database restored from a backup (hub section 11, EM-217). Those that could send by themselves are held at the first start on it, in the transaction that holds
 * their email database, so before any worker looks. The release makes what they had waiting `unknown`, as all else. Then a person says of each whether it had left since the backup, which
 * nothing here can tell. It had: whoever it was for is recorded as `unknown`, and it ends. It had not: what nobody had tried goes back where it was, and it goes on.
 *
 * Both answers write a batch at a time while it is still held, and end it in one last transaction. Cut short, it is still held, and either answer may be given again.
 */

const BATCH = 500;

export const isRestored = ({ state, heldReason }: Pick<SendingRow, 'state' | 'heldReason'>): boolean => state === 'held' && heldReason === RESTORED;

/** Those held for another reason too: a person may have let them go since. */
export async function holdRestored(tx: Db, databaseId: string): Promise<void> {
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
