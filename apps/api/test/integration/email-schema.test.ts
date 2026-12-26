import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { waitingSql as waitingForAnalyticsSql } from '../../src/services/email/analytics-link.js';
import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../src/db/index.js';
import { overCapSql } from '../../src/services/email/cap.js';
import { waitingByConnectionSql, WAITING_COUNTED } from '../../src/services/email/connections.js';
import { dueLanesSql } from '../../src/services/email/delivery.js';
import { dueSendingsSql } from '../../src/services/email/sending-runner.js';
import { dueSql } from '../../src/services/email/states.js';
import { waitingSql } from '../../src/services/email/event-store.js';
import { LARGE_TABLES, recordEmailRemoval, removalBatch, runEmailRemovals } from '../../src/services/email/removals.js';
import { contentDue, messagesDue } from '../../src/services/email/retention.js';
import { emailRowCounts, fillEmailDatabase } from '../setup/email.js';
import { createHarness, type Harness } from '../setup/harness.js';

/**
 * The reads the email tables are indexed for (`src/db/schema-email.ts`). Each must come from its
 * index already in order: at 26 million messages a sort reads the whole table for one page. A
 * later piece adds its own hot reads here.
 */
const D = 'eml_1';
const newest = sql`order by created_at desc, id desc limit 50`;
const messages = (where: SQL) => sql`select id from email_messages where ${where} ${newest}`;

const claimOf = (priority: number) => dueSql({ databaseId: D, connectionId: 'ecn_1', priority, assigned: true, pausedDomains: priority === 3 ? ['a.example'] : [], heldSendings: priority === 3 ? ['cmp_1'] : [] });

/** Compared whole, through a hash index, and then sorted: an address or a provider's ID has few messages. */
const LOOKUPS: [string, string, SQL][] = [
  ['the log by address (EM-090)', 'email_messages_address_idx', messages(sql`email_database_id = ${D} and address_normalized = 'a@b.co'`)],
  ['the log by the provider’s ID, and an event’s message (EM-233)', 'email_messages_provider_idx', messages(sql`email_database_id = ${D} and provider_message_id = 'x'`)],
  ['messages answered to an address (EM-146)', 'email_messages_reply_to_idx', sql`select id from email_messages where lower(reply_to) = 'a@b.co' and reply_to is not null and email_database_id = ${D}`],
];

const READS: [string, string, SQL][] = [
  ['the log (EM-090)', 'email_messages_log_idx', messages(sql`email_database_id = ${D}`)],
  ['the log by a state that is rare or absent', 'email_messages_state_idx', messages(sql`email_database_id = ${D} and state = 'failed'`)],
  ['the log by a stream that is rare or absent', 'email_messages_stream_idx', messages(sql`email_database_id = ${D} and stream = 'service'`)],
  ['the log of one sending', 'email_messages_sending_idx', messages(sql`sending_id = 'tpl_1'`)],
  ['a contact’s messages (EM-020)', 'email_messages_contact_idx', messages(sql`contact_id = 'ctc_1'`)],
  ['contacts by creation (EM-019)', 'email_contacts_created_idx', sql`select id from email_contacts where email_database_id = ${D} ${newest}`],
  ['contacts by last message (EM-019)', 'email_contacts_last_message_idx', sql`select id from email_contacts where email_database_id = ${D} order by last_message_at desc nulls last, id desc limit 50`],
  ['the tags of a database (EM-019)', 'email_contact_tags_tag_idx', sql`select tag_normalized, min(tag), count(*) from email_contact_tags where email_database_id = ${D} group by tag_normalized order by tag_normalized limit 50`],
  ['the activity (EM-120)', 'email_activity_db_idx', sql`select id from email_activity where email_database_id = ${D} order by id desc limit 50`],
  ['suppressions (EM-056)', 'email_suppressions_created_idx', sql`select reason from email_suppressions where email_database_id = ${D} order by created_at desc limit 50`],
  ['imports (EM-017)', 'email_imports_db_idx', sql`select id from email_imports where email_database_id = ${D} order by created_at desc limit 50`],
  ['media (EM-432)', 'email_media_db_idx', sql`select id from email_media where email_database_id = ${D} order by created_at desc limit 50`],
  ['incidents (EM-104)', 'email_incidents_db_idx', sql`select id from email_incidents where email_database_id = ${D} order by opened_at desc limit 50`],
  ['deliveries of a webhook (FD-034)', 'email_webhook_deliveries_endpoint_idx', sql`select id from email_webhook_deliveries where endpoint_id = 'whk_1' order by created_at desc limit 50`],
  ['deliveries given up (FD-034)', 'email_webhook_deliveries_failed_idx', sql`select id from email_webhook_deliveries where endpoint_id = 'whk_1' and status = 'failed' order by created_at desc limit 50`],
  ['the claim of an endpoint (FD-034)', 'email_webhook_deliveries_due_idx', sql`select id from email_webhook_deliveries where endpoint_id = 'whk_1' and status = 'pending' and next_attempt_at <= now() order by next_attempt_at limit 8 for update skip locked`],
  ['what a contact opened lately (EM-064)', 'email_messages_opened_idx', sql`select 1 from email_messages where contact_id = 'ctc_1' and last_opened_at >= now() order by last_opened_at limit 1`],
  ['what a contact clicked lately (EM-064)', 'email_messages_clicked_idx', sql`select 1 from email_messages where contact_id = 'ctc_1' and last_clicked_at >= now() order by last_clicked_at limit 1`],
  ['what reached a contact who is tracked individually (EM-064)', 'email_messages_tracked_idx', sql`select 1 from email_messages where contact_id = 'ctc_1' and tracked_individually and accepted_at >= now() order by accepted_at limit 1`],
  ['imports whose files are due (EM-018)', 'email_imports_open_idx', sql`select id from email_imports where files_deleted_at is null order by created_at limit 50`],
  ['the claim of one priority (EM-227)', 'email_messages_queue_idx', sql`select id from email_messages where state = 'queued' and email_database_id = ${D} and priority = 3 and not_before <= now() order by not_before, place limit 100 for update skip locked`],
  ['the claim as the queue makes it, a domain paused (EM-227)', 'email_messages_queue_idx', claimOf(3)],
  ['whether a transactional message is due, bound to a connection or not', 'email_messages_queue_idx', claimOf(1)],
  ['leases that ended (EM-224)', 'email_messages_lease_idx', sql`select id from email_messages where state = 'sending' and lease_expires_at < now() order by lease_expires_at limit 1000`],
  ['batches in doubt (EM-224)', 'email_send_batches_open_idx', sql`select id from email_send_batches where resolve_at <= now() order by resolve_at limit 50`],
  ['provider events due (EM-232)', 'email_provider_events_due_idx', sql`select event_id from email_provider_events where processed_at is null and next_attempt_at <= now() order by next_attempt_at limit 500`],
  ['provider events a week old (EM-233)', 'email_provider_events_received_idx', sql`select event_id from email_provider_events where email_database_id = ${D} and received_at < now() - interval '7 days' order by received_at limit 5000`],
  ['content past its retention, as the pass reads it (EM-141)', 'email_messages_content_idx', contentDue(D, { contentDays: 30 })],
  ['messages past theirs (EM-140)', 'email_messages_log_idx', messagesDue(D, { messageMonths: 13 })],
  ['settled batches of a week ago', 'email_send_batches_db_idx', sql`select id from email_send_batches where email_database_id = ${D} and first_attempt_at < now() and resolve_at is null order by first_attempt_at limit 5000`],
  ['content a request asked not to keep (EM-078)', 'email_messages_secret_content_idx', sql`select id from email_messages where content_removed_at is null and not store_content and coalesce(scheduled_at, created_at) < now() - interval '24 hours' order by coalesce(scheduled_at, created_at) limit 1000`],
  ['the newest activity of a config database (RC-058)', 'config_activity_db_idx', sql`select * from config_activity where config_database_id = 'cfg_1' and id < 900 order by id desc limit 51`],
  ['the sendings of a database in some state (EM-478)', 'email_sendings_state_idx', sql`select id from email_sendings where email_database_id = ${D} and state = 'held'`],
  ['the sendings that are not over, for each look of the queue (EM-229)', 'email_sendings_open_idx', sql`select id from email_sendings where email_database_id = ${D} and finished_at is null and state <> 'draft' and state <> 'sending'`],
  ['the messages of a wave that are not released (EM-604)', 'email_messages_pending_idx', sql`select id from email_messages where email_database_id = ${D} and sending_id = 'cmp_1' and state = 'pending' and wave is null and place between 1 and 500`],
  ['the automatic messages that wait for a person (EM-153)', 'email_messages_held_idx', sql`select id from email_messages where email_database_id = ${D} and state = 'pending' and wait_reason = 'automatic_held' order by state_at, id limit 50`],
  ['the next places of an audience (EM-604)', 'email_audience_place_idx', sql`select contact_id from email_audience where sending_id = 'cmp_1' and place > 1000 order by place limit 1000`],
  ['the sendings a contact was drawn for', 'email_audience_contact_idx', sql`select sending_id from email_audience where contact_id = 'ctc_1'`],
  ['what counts toward the cap of a contact (EM-620)', 'email_messages_cap_idx', sql`select ${overCapSql({ messages: 2, days: 7 }, sql`'ctc_1'`, new Date(), sql`'msg_1'`)}`],
  ['what is still to leave of a wave (EM-612)', 'email_messages_wave_idx', sql`select 1 from email_messages where sending_id = 'cmp_1' and wave = 2 and state in ('queued', 'sending') and sending_kind in ('issue', 'campaign') limit 1`],
  ['the goals a contact reached (EM-064)', 'email_messages_goal_idx', sql`select 1 from email_messages where contact_id = 'ctc_1' and goal_reached_at is not null and goal_reached_at >= now() order by goal_reached_at limit 1`],
  ['the events of a contact (EM-631)', 'email_custom_events_contact_idx', sql`select id from email_custom_events where contact_id = 'ctc_1' order by occurred_at desc limit 50`],
  ['custom events past their months (EM-631)', 'email_custom_events_recorded_idx', sql`select id from email_custom_events where email_database_id = ${D} and recorded_at < now() order by recorded_at limit 5000`],
  ['events to copy to the linked database (EM-106)', 'email_message_events_analytics_idx', waitingForAnalyticsSql(D, new Date(0))],
  ['events to copy (EM-107)', 'email_message_events_copy_idx', sql`select id from email_message_events where not copied_to_event_store order by recorded_at limit 1000`],
];

describe('the indexes of the email tables', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());

  /**
   * Every table as if it were new, for this transaction alone. PostgreSQL plans by the figures of its last look, which outlive the rows: those that the tests
   * before left behind, and those of a vacuum that passed by a moment ago, of a table then empty. On nothing, two plans cost the same and any of them is right.
   * A table that has just been truncated is one never looked at, without a page left by rows that are gone, and held against a vacuum.
   */
  const asNew = async <T>(work: (tx: Db) => Promise<T>): Promise<T> => {
    const undone = new Error('undone');
    let found: { answer: T } | undefined;
    await h.ctx.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ all: string }>(sql`select string_agg(quote_ident(relname), ', ') as all from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')`);
      await tx.execute(sql.raw(`truncate table ${rows[0]!.all}`));
      await tx.execute(sql`delete from pg_statistic where starelid in (select oid from pg_class where relnamespace = 'public'::regnamespace)`);
      found = { answer: await work(tx) };
      throw undone;
    }).catch((error: unknown) => {
      if (error !== undone) throw error;
    });
    return found!.answer;
  };

  /** The plan PostgreSQL has when a scan of the table is not cheaper, as it is on an empty one. */
  const plan = (query: SQL) =>
    asNew(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      await tx.execute(sql`set local enable_bitmapscan = off`);
      return JSON.stringify((await tx.execute(sql`explain (format json) ${query}`)).rows[0]);
    });

  it.each(READS)('give %s in order, from %s', async (_, index, query) => {
    const text = await plan(query);
    // An index of a partitioned table is read by that of a partition, which PostgreSQL names as it likes.
    const { rows } = await h.ctx.db.execute<{ name: string }>(sql`select inhrelid::regclass::text as name from pg_inherits where inhparent = to_regclass(${index})`);
    expect([index, ...rows.map(({ name }) => name)].filter((name) => text.includes(`"Index Name":"${name}"`)), index).not.toHaveLength(0);
    expect(text).not.toContain('"Node Type":"Sort"');
  });

  it.each(LOOKUPS)('find %s through %s', async (_, index, query) => {
    const text = await asNew(async (tx) => {
      // On an empty table reading an index in order costs nothing. With rows, the hash is what is chosen.
      await tx.execute(sql`insert into email_messages (id, email_database_id, address, address_normalized, provider_message_id, recipient_domain, sending_kind, stream, sender_domain, priority, state, created_at) select 'm' || i, ${D}, 'u' || i, 'u' || i, 'p' || i, 'd', 'transactional', 'transactional', 's', 1, 'delivered', now() - i * interval '1 minute' from generate_series(1, 5000) i`);
      await tx.execute(sql`analyze email_messages`);
      const found = JSON.stringify((await tx.execute(sql`explain (format json) ${query}`)).rows[0]);
      return found;
    });
    expect(text).toContain(`"Index Name":"${index}"`);
  });

  it('find the sendings that have something to do, each second, among those that are not over', async () => {
    expect(await plan(dueSendingsSql(new Date()))).toContain('"Index Name":"email_sendings_open_idx"');
  });

  it('tell that nothing is due for a connection without a stream, without reading the queue of the others', async () => {
    const text = await asNew(async (tx) => {
      await tx.execute(sql`insert into projects (id, name) values ('prj_due', 'P')`);
      await tx.execute(sql`insert into email_databases (id, project_id, name, timezone, default_language, signing_secret, message_retention_months, content_retention_days, event_retention_days) values (${D}, 'prj_due', 'E', 'UTC', 'en', 's', 13, 30, 90)`);
      await tx.execute(sql`insert into email_connections (id, email_database_id, name, provider, state) values ('ecn_1', ${D}, 'Test', 'test', 'ready')`);
      await tx.execute(sql`insert into email_messages (id, email_database_id, address, address_normalized, recipient_domain, sending_kind, stream, sender_domain, priority, state) select 'm' || i, ${D}, 'u' || i, 'u' || i, 'd', 'campaign', 'marketing', 's', 3, 'queued' from generate_series(1, 2000) i`);
      await tx.execute(sql`analyze email_messages`);
      const plan = JSON.stringify((await tx.execute(sql`explain (analyze, format json) ${dueLanesSql()}`)).rows[0]);
      const claim = JSON.stringify((await tx.execute(sql`explain (format json) ${dueSql({ databaseId: D, connectionId: 'ecn_1', priority: 3, assigned: false, pausedDomains: [], heldSendings: [] })} limit 10`)).rows[0]);
      expect(claim).toContain('"Index Name":"email_messages_bound_idx"');
      return plan;
    });
    const scans = [...text.matchAll(/"Relation Name":"email_messages".*?"Actual Rows":([\d.]+),"Actual Loops":(\d+)/g)].map(([, rows, loops]) => Number(rows) * Number(loops));
    expect(scans.length).toBeGreaterThanOrEqual(5);
    expect(scans.reduce((sum, rows) => sum + rows, 0)).toBe(0);
    expect(text).not.toMatch(/"Rows Removed by Filter":[1-9]\d{2}/);
  });

  it('count what waits for a connection by the queue’s index, and stop (EM-203)', async () => {
    const text = await asNew(async (tx) => {
      await tx.execute(sql`insert into projects (id, name) values ('prj_wait', 'P')`);
      await tx.execute(sql`insert into email_databases (id, project_id, name, timezone, default_language, signing_secret, message_retention_months, content_retention_days, event_retention_days) values (${D}, 'prj_wait', 'E', 'UTC', 'en', 's', 13, 30, 90)`);
      await tx.execute(sql`insert into email_connections (id, email_database_id, name, provider, state) values ('ecn_1', ${D}, 'Test', 'test', 'ready')`);
      await tx.execute(sql`insert into email_senders (id, email_database_id, label, from_name, from_address, from_domain) values ('snd_1', ${D}, 'S', 'S', 's@test.inlet', 'test.inlet')`);
      await tx.execute(sql`insert into email_stream_assignments (email_database_id, stream, connection_id, default_sender_id) values (${D}, 'marketing', 'ecn_1', 'snd_1')`);
      await tx.execute(sql`insert into email_messages (id, email_database_id, address, address_normalized, recipient_domain, sending_kind, stream, sender_domain, priority, state) select 'm' || i, ${D}, 'u' || i, 'u' || i, 'd', 'campaign', 'marketing', 's', 3, case when i <= 30000 then 'delivered' else 'queued' end::inlet_email_message_state from generate_series(1, 55000) i`);
      await tx.execute(sql`analyze email_messages`);
      expect((await tx.execute(waitingByConnectionSql(D))).rows).toEqual([{ id: 'ecn_1', waiting: WAITING_COUNTED + 1 }]);
      const plan = JSON.stringify((await tx.execute(sql`explain (analyze, format json) ${waitingByConnectionSql(D)}`)).rows[0]);
      return plan;
    });
    const scans = [...text.matchAll(/"Relation Name":"email_messages".*?"Actual Rows":([\d.]+),"Actual Loops":(\d+)/g)].map(([, rows, loops]) => Number(rows) * Number(loops));
    expect(scans.reduce((sum, rows) => sum + rows, 0)).toBeLessThanOrEqual(WAITING_COUNTED + 1);
    expect(text).not.toMatch(/"Node Type":"Seq Scan"[^{}]*"Relation Name":"email_messages"/);
  });

  it('give the oldest events to copy in order, with what their messages say, once many wait (EM-107)', async () => {
    const text = await asNew(async (tx) => {
      await tx.execute(sql`insert into projects (id, name) values ('prj_copy', 'P')`);
      await tx.execute(sql`insert into email_databases (id, project_id, name, timezone, default_language, signing_secret, message_retention_months, content_retention_days, event_retention_days) values (${D}, 'prj_copy', 'E', 'UTC', 'en', 's', 13, 30, 90)`);
      await tx.execute(sql`insert into email_messages (id, email_database_id, address, address_normalized, recipient_domain, sending_kind, stream, sender_domain, priority, state) select 'm' || i, ${D}, 'u' || i, 'u' || i, 'd', 'transactional', 'transactional', 's', 1, 'delivered' from generate_series(1, 20000) i`);
      await tx.execute(sql`insert into email_message_events (email_database_id, message_id, type, recorded_at) select ${D}, 'm' || i, 'delivered', now() - i * interval '1 second' from generate_series(1, 20000) i`);
      await tx.execute(sql`analyze email_messages`);
      await tx.execute(sql`analyze email_message_events`);
      const found = JSON.stringify((await tx.execute(sql`explain (format json) ${waitingSql(1_000)}`)).rows[0]);
      return found;
    });
    expect(text).toMatch(/"Index Name":"email_message_events_\w+_recorded_at_idx"/);
    expect(text).not.toContain('"Node Type":"Sort"');
  });

  it('let a deleted database be emptied without reading the others’ rows', async () => {
    for (const table of LARGE_TABLES) {
      const text = await plan(removalBatch(table, D));
      expect(text).toMatch(/"Index Cond":"\(email_database_id = /);
      expect(text).not.toContain('"Node Type":"Sort"');
    }
  });

  it('go with their database: no row is left in any table of sendings', async () => {
    const { db } = h.ctx;
    await db.execute(sql`insert into projects (id, name) values ('prj_gone', 'P')`);
    await db.execute(sql`insert into email_databases (id, project_id, name, timezone, default_language, signing_secret, message_retention_months, content_retention_days, event_retention_days) values (${D}, 'prj_gone', 'E', 'UTC', 'en', 's', 13, 30, 90)`);
    await db.execute(sql`insert into email_lists (id, email_database_id, key, name) values ('lst_1', ${D}, 'news', 'News')`);
    await db.execute(sql`insert into email_connections (id, email_database_id, name, provider) values ('ecn_1', ${D}, 'Test', 'test')`);
    await fillEmailDatabase(db, D);
    const tables = ['email_newsletters', 'email_newsletter_slugs', 'email_sendings', 'email_waves', 'email_audience', 'email_custom_events', 'email_event_names', 'email_page_counters'];
    const rows = async () => Object.entries(await emailRowCounts(db)).filter(([name]) => tables.includes(name)).map(([, count]) => count);
    expect(await rows()).toEqual(tables.map(() => 1));
    await db.transaction(async (tx) => {
      await recordEmailRemoval(tx, sql`select ${D}`);
      await tx.execute(sql`delete from projects`);
    });
    await runEmailRemovals(h.ctx);
    expect(await rows()).toEqual(tables.map(() => 0));
  });
});
