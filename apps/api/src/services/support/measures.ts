import { sql, type SQL } from 'drizzle-orm';
import type { SupportState } from '@inlet/shared/support-core';
import type { AppContext } from '../../context.js';
import { isAnyOf } from '../../db/any.js';
import type { Db } from '../../db/index.js';
import { supportMeasures } from '../../db/schema.js';
import { countsSql } from './timeline.js';

/**
 * What a report counts of each conversation (SU-120 to SU-123): one small row, a measure, that a worker keeps up to date and that outlives
 * the conversation. It is made anew each time from what stands in the timeline, and never by whoever changes a state. So a reply that was
 * taken back leaves no trace here either: its activities went with it (`removeReply`).
 *
 * What is to be measured is known by `updated_at`, which every write to a conversation moves (`updateConversation`): it is compared with
 * the one that was measured, and with no clock. A pass that comes late, stopped, or did not know of measures, loses nothing.
 */

const m = supportMeasures;

/** Neither filtered (SU-063) nor merged into another (SU-017). */
const held = sql`c.filtered_reason is null and c.merged_into is null`;

// --- One conversation as a value -----------------------------------------------------------------------

/** The changes of state that stand in the timeline, in order. */
export type Change = readonly [at: number, from: SupportState, to: SupportState];
export type Course = { solved: number[]; reopened: number[] };

/**
 * When it was solved, and when it was opened again after: in turn. A reopening after a solution that was taken back is none, and a
 * solution that follows another without a reopening between takes its place: the one that was between was taken back, or two conversations were
 * merged (SU-121 asks for the last time). Merged, what the one went through while the other was solved is no reopening of it: it did not leave `solved`.
 *
 * ponytail: a reply that opened it, a message within its ten seconds, the reply taken back, and solved once more: that message says it came from what the reply
 * had made, and its reopening is not counted. `takeBack` could correct what it says, if that ever matters.
 *
 * `row`: one thing the timeline does not hold. A reply that opened it was taken back, after something else that would have opened it as
 * well (`reached` of undo.ts): the activity went with the reply, and the conversation is open since `stateSince` all the same.
 */
export function courseOf(changes: readonly Change[], row: { state: SupportState; stateSince: number; timesReopened: number }): Course {
  const solved: number[] = [];
  const reopened: number[] = [];
  let isSolved = false;
  for (const [at, from, to] of changes) {
    if (to === 'solved') {
      if (isSolved) solved.pop();
      solved.push(at);
      isSolved = true;
    } else if (isSolved && from === 'solved') {
      reopened.push(at);
      isSolved = false;
    }
  }
  // More than the row counts is a merge: the one that was solved is now in one that never was.
  if (isSolved && row.state !== 'solved' && row.timesReopened > reopened.length) reopened.push(row.stateSince);
  return { solved, reopened };
}

const QUARTER_MS = 900_000;
/** No time zone has its midnight within a quarter of an hour, so the day of what is kept is that of the time itself for any reader. */
const quarter = (at: number) => new Date(Math.floor(at / QUARTER_MS) * QUARTER_MS).toISOString();
/** In seconds, to the minute. Null too for what ended before it began: solved before the person had written. */
const wait = (from: number | null, to: number | null | undefined) => (from === null || to === null || to === undefined || to < from ? null : Math.round((to - from) / 60_000) * 60);

// --- Writing them ----------------------------------------------------------------------------------------

type Read = {
  id: string; database_id: string; updated_at: string; source: string; state: SupportState; state_since: number; times_reopened: number; app_version: string | null; assignee_id: string | null;
  opened: number | null; by_team: boolean; asked: number | null; replied: number | null; changes: Change[] | null; tag_ids: string[]; yes: number[] | null; no: number[] | null;
};

const ms = (at: SQL) => sql`(extract(epoch from ${at}) * 1000)::float8`;

/**
 * Measures these conversations, whose rows the caller holds against any write. One that counts nowhere has no measure: filtered, merged,
 * or with nothing said in it, as one that the team opened and whose only reply was taken back.
 */
async function measure(tx: Db, ids: readonly string[]): Promise<void> {
  const rated = (answer: 'yes' | 'no') => sql`(select json_agg(${ms(sql`r.solution`)} order by r.solution) from support_ratings r where r.conversation_id = c.id and r.answer = ${answer})`;
  // SU-121: the first message of somebody who takes part, then the first reply that left after it. An acknowledgement is no entry.
  const { rows } = await tx.execute<Read>(sql`
    select c.id, c.support_database_id as database_id, c.updated_at::text as updated_at, c.source, c.state, ${ms(sql`c.state_since`)} as state_since, c.times_reopened, c.app_version, c.assignee_id,
           ${ms(sql`began.created_at`)} as opened, coalesce(began.kind = 'reply', false) as by_team, ${ms(sql`asked.created_at`)} as asked,
           (select ${ms(sql`min(e.released_at)`)} from support_entries e where e.conversation_id = c.id and e.kind = 'reply' and e.released_at >= asked.created_at) as replied,
           (select json_agg(json_build_array(${ms(sql`e.created_at`)}, e.details ->> 'from', e.details ->> 'to') order by e.position) from support_entries e where e.conversation_id = c.id and e.activity_kind = 'state_changed') as changes,
           array(select t.tag_id from support_conversation_tags t where t.conversation_id = c.id order by t.tag_id) as tag_ids,
           ${rated('yes')} as yes, ${rated('no')} as no
      from support_conversations c
      left join lateral (select e.kind, e.created_at from support_entries e where e.conversation_id = c.id and e.kind in ('message', 'reply') order by e.position limit 1) began on true
      left join lateral (select e.created_at from support_entries e where e.conversation_id = c.id and e.kind = 'message' and ${countsSql('e')} order by e.position limit 1) asked on true
     where c.id = any(${sql.param([...ids])}::text[]) and ${held}
     order by c.id`);
  const measures = rows.flatMap((row) => {
    if (row.opened === null) return [];
    const { solved, reopened } = courseOf(row.changes ?? [], { state: row.state, stateSince: row.state_since, timesReopened: row.times_reopened });
    return [{
      conversation_id: row.id,
      support_database_id: row.database_id,
      opened_at: quarter(row.opened),
      solved_at: solved.map(quarter),
      reopened_at: reopened.map(quarter),
      first_reply_seconds: row.by_team ? null : wait(row.asked, row.replied),
      solution_seconds: row.by_team ? null : wait(row.asked, solved.at(-1)),
      by_team: row.by_team,
      // SU-010: where it began, as the inbox has it.
      channel: row.source === 'email' ? 'email' : 'app',
      tag_ids: row.tag_ids,
      app_version: row.app_version,
      assignee_id: row.assignee_id,
      rated_yes_at: (row.yes ?? []).map(quarter),
      rated_no_at: (row.no ?? []).map(quarter),
      // As PostgreSQL wrote it: a Date has no microseconds, and it would never be the same again.
      measured_at: row.updated_at,
    }];
  });
  const kept = new Set(measures.map(({ conversation_id }) => conversation_id));
  await tx.execute(sql`delete from support_measures where conversation_id = any(${sql.param(ids.filter((id) => !kept.has(id)))}::text[])`);
  if (measures.length === 0) return;
  await tx.execute(sql`
    insert into support_measures select * from jsonb_populate_recordset(null::support_measures, ${JSON.stringify(measures)}::jsonb)
    on conflict (conversation_id) do update set (opened_at, solved_at, reopened_at, first_reply_seconds, solution_seconds, by_team, channel, tag_ids, app_version, assignee_id, rated_yes_at, rated_no_at, measured_at)
      = (excluded.opened_at, excluded.solved_at, excluded.reopened_at, excluded.first_reply_seconds, excluded.solution_seconds, excluded.by_team, excluded.channel, excluded.tag_ids, excluded.app_version, excluded.assignee_id, excluded.rated_yes_at, excluded.rated_no_at, excluded.measured_at)`);
}

/**
 * SU-123: before these conversations are deleted, under their locks (`purgeWhole`). Each is measured as it is now, since the last pass may
 * have been before its last change, and its measure is let go of: nothing in it leads back.
 */
export async function leaveMeasures(tx: Db, ids: readonly string[]): Promise<void> {
  // An erasure may take twenty thousand.
  for (let at = 0; at < ids.length; at += 1_000) await measure(tx, ids.slice(at, at + 1_000));
  await tx.update(m).set({ conversationId: null, measuredAt: null }).where(isAnyOf(m.conversationId, [...ids]));
}

/** Of one transaction, for which whoever writes to one of these conversations waits: some milliseconds. */
const BATCH = 100;
const PAGE = 5_000;

/**
 * Measures what has changed since it was measured, and answers how many. With `since`, of what was written after that time, by an index: the
 * worker asks so every 30 seconds. Without it, whatever there is: when it starts, and every hour, for what a longer transaction or
 * another version wrote.
 *
 * **It waits for nobody with something in hand.** The database, then the conversations, `for key share` and passing over those that somebody holds:
 * the next pass has them. While it holds one, nobody changes or deletes it, so a deletion either finds the measure or leaves
 * one of its own, and never both. The advisory lock is taken first, and by this alone.
 */
export async function measureChanged(ctx: AppContext, since?: Date): Promise<number> {
  let done = 0;
  for (let after = ''; ; ) {
    const { rows } = await ctx.db.execute<{ id: string; database_id: string }>(sql`
      select c.id, c.support_database_id as database_id from support_conversations c left join support_measures m on m.conversation_id = c.id
       where c.id > ${after} ${since ? sql`and c.updated_at > ${since.toISOString()}::timestamptz` : sql``}
         and case when ${held} then m.measured_at is distinct from c.updated_at else m.conversation_id is not null end
       order by c.id limit ${PAGE}`);
    const by = new Map<string, string[]>();
    for (const { id, database_id } of rows) by.set(database_id, [...(by.get(database_id) ?? []), id]);
    for (const [databaseId, ids] of by) {
      for (let at = 0; at < ids.length; at += BATCH) done += await measureBatch(ctx, databaseId, ids.slice(at, at + BATCH));
    }
    if (rows.length < PAGE) break;
    after = rows.at(-1)!.id;
  }
  // Of those the version before deleted, whose foreign key took the ID alone.
  if (!since) await ctx.db.execute(sql`update support_measures set measured_at = null where conversation_id is null and measured_at is not null`);
  return done;
}

async function measureBatch(ctx: AppContext, databaseId: string, ids: string[]): Promise<number> {
  try {
    return await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('inlet.support.measures', 0))`);
      if ((await tx.execute(sql`select id from support_databases where id = ${databaseId} for key share skip locked`)).rows.length === 0) return 0;
      const { rows } = await tx.execute<{ id: string }>(sql`select id from support_conversations where id = any(${sql.param(ids)}::text[]) order by id for key share skip locked`);
      if (rows.length > 0) await measure(tx, rows.map(({ id }) => id));
      return rows.length;
    });
  } catch (error) {
    ctx.log.error({ err: error, databaseId }, 'conversations could not be measured');
    return 0;
  }
}
