import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { dueLanesSql } from '../../src/services/email/delivery.js';
import { dueSql } from '../../src/services/email/states.js';
import { LARGE_TABLES, removalBatch } from '../../src/services/email/removals.js';
import { createHarness, type Harness } from '../setup/harness.js';

/**
 * The reads the email tables are indexed for (`src/db/schema-email.ts`). Each must come from its
 * index already in order: at 26 million messages a sort reads the whole table for one page. A
 * later piece adds its own hot reads here.
 */
const D = 'eml_1';
const newest = sql`order by created_at desc, id desc limit 50`;
const messages = (where: SQL) => sql`select id from email_messages where ${where} ${newest}`;

const claimOf = (priority: number) => dueSql({ databaseId: D, connectionId: 'ecn_1', priority, assigned: true, pausedDomains: priority === 3 ? ['a.example'] : [] });

/** Compared whole, through a hash index, and then sorted: an address or a provider's ID has few messages. */
const LOOKUPS: [string, string, SQL][] = [
  ['the log by address (EM-090)', 'email_messages_address_idx', messages(sql`email_database_id = ${D} and address_normalized = 'a@b.co'`)],
  ['the log by the provider’s ID, and an event’s message (EM-233)', 'email_messages_provider_idx', messages(sql`email_database_id = ${D} and provider_message_id = 'x'`)],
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
  ['content past its retention (EM-141)', 'email_messages_content_idx', sql`select id from email_messages where email_database_id = ${D} and content_removed_at is null and state not in ('pending', 'queued', 'sending') and coalesce(last_attempt_at, state_at) < now() order by coalesce(last_attempt_at, state_at) limit 1000`],
  ['content a request asked not to keep (EM-078)', 'email_messages_secret_content_idx', sql`select id from email_messages where content_removed_at is null and not store_content and coalesce(scheduled_at, created_at) < now() - interval '24 hours' order by coalesce(scheduled_at, created_at) limit 1000`],
  ['events to copy (EM-107)', 'email_message_events_default_recorded_at_idx', sql`select id from email_message_events where not copied_to_event_store order by recorded_at limit 1000`],
];

describe('the indexes of the email tables', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());

  /** The plan PostgreSQL has when a scan of the table is not cheaper, as it is on an empty one. */
  const plan = (query: SQL) =>
    h.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      await tx.execute(sql`set local enable_bitmapscan = off`);
      return JSON.stringify((await tx.execute(sql`explain (format json) ${query}`)).rows[0]);
    });

  it.each(READS)('give %s in order, from %s', async (_, index, query) => {
    const text = await plan(query);
    expect(text).toContain(`"Index Name":"${index}"`);
    expect(text).not.toContain('"Node Type":"Sort"');
  });

  it.each(LOOKUPS)('find %s through %s', async (_, index, query) => {
    const text = await h.ctx.db.transaction(async (tx) => {
      // On an empty table reading an index in order costs nothing. With rows, the hash is what is chosen.
      await tx.execute(sql`insert into email_messages (id, email_database_id, address, address_normalized, provider_message_id, recipient_domain, sending_kind, stream, sender_domain, priority, state, created_at) select 'm' || i, ${D}, 'u' || i, 'u' || i, 'p' || i, 'd', 'transactional', 'transactional', 's', 1, 'delivered', now() - i * interval '1 minute' from generate_series(1, 5000) i`);
      await tx.execute(sql`analyze email_messages`);
      const found = JSON.stringify((await tx.execute(sql`explain (format json) ${query}`)).rows[0]);
      await tx.execute(sql`delete from email_messages`);
      return found;
    });
    expect(text).toContain(`"Index Name":"${index}"`);
  });

  it('tell that nothing is due for a connection without a stream, without reading the queue of the others', async () => {
    const text = await h.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`insert into projects (id, name) values ('prj_due', 'P')`);
      await tx.execute(sql`insert into email_databases (id, project_id, name, timezone, default_language, signing_secret, message_retention_months, content_retention_days, event_retention_days) values (${D}, 'prj_due', 'E', 'UTC', 'en', 's', 13, 30, 90)`);
      await tx.execute(sql`insert into email_connections (id, email_database_id, name, provider, state) values ('ecn_1', ${D}, 'Test', 'test', 'ready')`);
      await tx.execute(sql`insert into email_messages (id, email_database_id, address, address_normalized, recipient_domain, sending_kind, stream, sender_domain, priority, state) select 'm' || i, ${D}, 'u' || i, 'u' || i, 'd', 'campaign', 'marketing', 's', 3, 'queued' from generate_series(1, 2000) i`);
      await tx.execute(sql`analyze email_messages`);
      const plan = JSON.stringify((await tx.execute(sql`explain (analyze, format json) ${dueLanesSql()}`)).rows[0]);
      const claim = JSON.stringify((await tx.execute(sql`explain (format json) ${dueSql({ databaseId: D, connectionId: 'ecn_1', priority: 3, assigned: false, pausedDomains: [] })} limit 10`)).rows[0]);
      expect(claim).toContain('"Index Name":"email_messages_bound_idx"');
      await tx.execute(sql`delete from email_messages`);
      await tx.execute(sql`delete from projects`);
      return plan;
    });
    const scans = [...text.matchAll(/"Relation Name":"email_messages".*?"Actual Rows":([\d.]+),"Actual Loops":(\d+)/g)].map(([, rows, loops]) => Number(rows) * Number(loops));
    expect(scans.length).toBeGreaterThanOrEqual(5);
    expect(scans.reduce((sum, rows) => sum + rows, 0)).toBe(0);
    expect(text).not.toMatch(/"Rows Removed by Filter":[1-9]\d{2}/);
  });

  it('let a deleted database be emptied without reading the others’ rows', async () => {
    for (const table of LARGE_TABLES) {
      const text = await plan(removalBatch(table, D));
      expect(text).toMatch(/"Index Cond":"\(email_database_id = /);
      expect(text).not.toContain('"Node Type":"Sort"');
    }
  });
});
