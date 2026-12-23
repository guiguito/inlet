import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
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
  ['the claim of one priority (EM-227)', 'email_messages_queue_idx', sql`select id from email_messages where state = 'queued' and email_database_id = ${D} and priority = 3 and not_before <= now() order by not_before, place limit 100 for update skip locked`],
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

  it('let a deleted database be emptied without reading the others’ rows', async () => {
    for (const table of LARGE_TABLES) {
      const text = await plan(removalBatch(table, D));
      expect(text).toMatch(/"Index Cond":"\(email_database_id = /);
      expect(text).not.toContain('"Node Type":"Sort"');
    }
  });
});
