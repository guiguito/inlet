import type { DbHandle } from '../../src/db/index.js';

/** What a database is and holds, to compare one that was upgraded with a new one. */

/** Everything a schema is, one line each, whatever the order of the columns of a table. */
export async function catalog(of: DbHandle): Promise<string[]> {
  const { rows } = await of.pool.query<{ line: string }>(`
    with mine as (select c.* from pg_class c where c.relnamespace = 'public'::regnamespace)
    select concat_ws(' ', 'relation', relname, relkind, relpersistence, relreplident, relrowsecurity, relispartition, reloptions::text, pg_get_partkeydef(oid), pg_get_expr(relpartbound, oid), case when relkind in ('v', 'm') then pg_get_viewdef(oid) end) as line from mine
    union all select concat_ws(' ', 'column', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), 'not null', a.attnotnull, 'identity', a.attidentity, 'generated', a.attgenerated, 'storage', a.attstorage, 'collation', a.attcollation, 'default', pg_get_expr(d.adbin, d.adrelid))
      from mine c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and c.relkind in ('r', 'p') left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
    union all select concat_ws(' ', 'constraint', conrelid::regclass, conname, 'valid', convalidated, pg_get_constraintdef(oid)) from pg_constraint where connamespace = 'public'::regnamespace
    union all select concat_ws(' ', 'index', pg_get_indexdef(i.indexrelid), 'valid', i.indisvalid, i.indisready, 'unique', i.indisunique, i.indisprimary) from pg_index i join mine c on c.oid = i.indexrelid
    union all select concat_ws(' ', 'enum', t.typname, string_agg(e.enumlabel, ',' order by e.enumsortorder)) from pg_type t join pg_enum e on e.enumtypid = t.oid where t.typnamespace = 'public'::regnamespace group by t.typname
    union all select concat_ws(' ', 'sequence', sequencename, data_type, start_value, min_value, max_value, increment_by, cycle, cache_size) from pg_sequences where schemaname = 'public'
    union all select concat_ws(' ', 'trigger', pg_get_triggerdef(t.oid), 'enabled', t.tgenabled) from pg_trigger t join mine c on c.oid = t.tgrelid where not t.tgisinternal
    union all select concat_ws(' ', 'routine', case when prokind in ('f', 'p') then pg_get_functiondef(oid) else oid::regprocedure::text end) from pg_proc where pronamespace = 'public'::regnamespace
    union all select concat_ws(' ', 'policy', tablename, policyname, permissive, roles, cmd, qual, with_check) from pg_policies where schemaname = 'public'
    order by 1`);
  return rows.map((row) => row.line);
}

/** The columns that 0004 (the email channel of Support), 0005 (its figures) and 0006 (Experiments) add to a table there was: by table, since others have some of these names. */
const ADDED_C: Record<string, string[]> = {
  email_connections: ['mail_read_at'],
  notification_deliveries: ['experiment_activity_id'],
  support_attachments: ['content_id'],
  support_databases: ['email_database_id', 'email_sender_id', 'receiving_domain_id', 'email_delay_minutes', 'acknowledges', 'acknowledgements', 'common_signature', 'channel_problem', 'channel_problem_since', 'released_hold_label', 'hold_label', 'hold_since', 'hold_last_activity_at', 'hold_labels_in', 'reply_target_hours', 'ratings'],
  support_conversations: ['late_told_for'],
  support_entries: ['verdict', 'sender_address', 'mail_fault', 'automatic', 'folded_reason', 'folded_text', 'cc', 'html_key', 'inbound_id', 'email_message_id', 'left_out', 'signature'],
  support_members: ['signature'],
  support_participants: ['reply_hash', 'added_by', 'added_at', 'removed_at', 'merged_from'],
};

/** Every row of these tables, without the columns named and those of `ADDED_C`, which are those the upgrade adds. */
export async function contents(of: DbHandle, tables: string[], added: string[]): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of tables) {
    const { rows } = await of.pool.query<{ row: unknown }>(`select to_jsonb(t) - $1::text[] as row from "${table}" t order by t::text`, [[...added, ...(ADDED_C[table] ?? [])]]);
    out[table] = rows.map((one) => one.row);
  }
  return out;
}

export const tablesOf = async (of: DbHandle) => (await of.pool.query<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public' order by 1")).rows.map((row) => row.name);
export const recorded = async (of: DbHandle) => (await of.pool.query<{ hash: string }>('select hash from drizzle.inlet_migrations order by id')).rows.map((row) => row.hash);
