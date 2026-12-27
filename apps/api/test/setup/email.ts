import { sql } from 'drizzle-orm';
import type { Db } from '../../src/db/index.js';

/**
 * One row in every table of an email database, so that a test of its deletion, retention or
 * erasure starts from a full one. `suffix` keeps two databases' IDs apart. The database itself,
 * its list, connection, sender and streams are what creating it made.
 */
export async function fillEmailDatabase(db: Db, id: string, suffix = 'a') {
  const at = (prefix: string) => `${prefix}_${suffix}`;
  const filled = await fillRelease10(db, id, suffix);
  const statements = [
    sql`insert into email_newsletters (id, email_database_id, list_id, name, slug, timezone, default_language) select ${at('nwl')}, ${id}, id, 'Harbour Notes', ${at('harbour-notes')}, 'Europe/Paris', 'en' from email_lists where email_database_id = ${id}`,
    sql`insert into email_newsletter_slugs (slug, newsletter_id) values (${at('harbour')}, ${at('nwl')})`,
    sql`insert into email_sendings (id, email_database_id, kind, name, draft, newsletter_id, slug) values (${at('iss')}, ${id}, 'issue', 'Winter tides', '{}', ${at('nwl')}, 'winter-tides')`,
    sql`insert into email_waves (sending_id, number, from_place, to_place, people) values (${at('iss')}, 1, 1, 1, 1)`,
    sql`insert into email_audience (sending_id, contact_id, place) values (${at('iss')}, ${filled.contactId}, 1)`,
    sql`insert into email_custom_events (email_database_id, event_id, contact_id, name, occurred_at) values (${id}, 'order-1', ${filled.contactId}, 'order_placed', now())`,
    sql`insert into email_event_names (email_database_id, name) values (${id}, 'order_placed')`,
    sql`insert into email_welcomed (contact_id, list_id) select contact_id, list_id from email_subscriptions where contact_id = ${filled.contactId}`,
    sql`insert into email_page_counters (newsletter_id, language, placement, day, views) values (${at('nwl')}, 'en', 'page', current_date, 1)`,
    sql`insert into email_analytics_refusals (email_database_id, code, events, last_at) values (${id}, 'event_too_old', 1, now())`,
    sql`insert into email_receiving_domains (id, email_database_id, connection_id, name) select ${at('rcd')}, ${id}, id, ${`${suffix}.help.example.com`} from email_connections where email_database_id = ${id} limit 1`,
    // One message to two of its addresses: two rows, and one original.
    ...['help', 'billing'].map((local) => sql`insert into email_inbound_mail (id, email_database_id, connection_id, provider_message_id, recipient, notice, storage_key, state, received_at) select ${at(`inm_${local}`)}, ${id}, id, ${at('em')}, ${`${local}@${suffix}.help.example.com`}, '{"from": "ada@example.com"}', ${`email/${id}/original.eml`}, 'fetched', now() from email_connections where email_database_id = ${id} limit 1`),
  ];
  for (const statement of statements) await db.execute(statement);
  return { ...filled, storageKeys: [...filled.storageKeys, `email/${id}/original.eml`] };
}

/** The same in the tables of Release 10, by the columns it knew, for a test of the upgrade from it. */
export async function fillRelease10(db: Db, id: string, suffix = 'a'): Promise<{ contactId: string; messageId: string; storageKeys: string[] }> {
  const at = (prefix: string) => `${prefix}_${suffix}`;
  const [contactId, messageId, day] = [at('ctc'), at('msg'), sql`current_date`];
  const one = async (query: ReturnType<typeof sql>) => (await db.execute<{ id: string }>(query)).rows[0]!.id;
  const list = await one(sql`select id from email_lists where email_database_id = ${id}`);
  const connection = await one(sql`select id from email_connections where email_database_id = ${id}`);
  const storageKeys = [`email/${id}/logo.png`, `email/${id}/receipt.pdf`, `email/${id}/import.csv`];
  const statements = [
    sql`insert into email_contacts (id, email_database_id, address, address_normalized, address_hash, former_address_hashes, user_id, source) values (${contactId}, ${id}, 'Ada@example.com', 'ada@example.com', 'hash-ada', '{hash-old}', 'user-1', 'user')`,
    sql`insert into email_contact_tags (contact_id, tag_normalized, tag, email_database_id) values (${contactId}, 'beta', 'Beta', ${id})`,
    sql`insert into email_attribute_keys (email_database_id, key, observed_types) values (${id}, 'plan', '{string}')`,
    sql`insert into email_subscriptions (contact_id, list_id, state, source) values (${contactId}, ${list}, 'subscribed', 'user')`,
    sql`insert into email_list_daily (list_id, day, subscribed) values (${list}, ${day}, 1)`,
    sql`insert into email_consent_records (contact_id, list_id, state, source) values (${contactId}, ${list}, 'subscribed', 'user')`,
    sql`insert into email_confirmations (contact_id, list_id, secret_hash, expires_at, source) values (${contactId}, ${list}, ${at('secret')}, now(), 'public_page')`,
    sql`insert into email_suppressions (email_database_id, address_normalized, reason, address, address_hash, source) values (${id}, 'bob@example.com', 'manual', 'bob@example.com', 'hash-bob', 'user')`,
    sql`insert into email_opt_outs (email_database_id, address_hash, subject, source) values (${id}, 'hash-bob', 'manual', 'user')`,
    sql`insert into email_imports (id, email_database_id, kind, file_key, bytes, actor_user_id) values (${at('imp')}, ${id}, 'contacts', ${storageKeys[2]}, 10, 'usr_1')`,
    sql`insert into email_import_problems (import_id, line, position, refused, code, message) values (${at('imp')}, 2, 0, true, 'invalid_email_address', 'That is not an address.')`,
    sql`insert into email_segments (id, email_database_id, name, definition) values (${at('seg')}, ${id}, 'Pro', '{}')`,
    sql`insert into email_media (id, email_database_id, public_key, storage_key, filename, media_type, bytes, width, height) values (${at('med')}, ${id}, ${at('key')}, ${storageKeys[0]}, 'logo.png', 'image/png', 10, 1, 1)`,
    sql`insert into email_brands (id, email_database_id, name, logo_media_id, light, dark) values (${at('brd')}, ${id}, 'Harbour', ${at('med')}, '{}', '{}')`,
    sql`update email_senders set brand_id = ${at('brd')} where email_database_id = ${id}`,
    sql`insert into email_templates (id, email_database_id, key, name, purpose, draft) values (${at('tpl')}, ${id}, 'receipt', 'Receipt', 'transactional', '{}')`,
    sql`insert into email_content_versions (id, email_database_id, sending_kind, hash, renderer_version, default_language, compiled, sender) values (${at('ecv')}, ${id}, 'transactional', 'h', 1, 'en', '{}', '{}')`,
    sql`insert into email_template_versions (template_id, number, content, content_version_id, draft_revision, author_user_id) values (${at('tpl')}, 1, '{}', ${at('ecv')}, 1, 'usr_1')`,
    sql`insert into email_links (id, content_version_id, language, position, url, tracked) values (${at('lnk')}, ${at('ecv')}, 'en', 0, 'https://example.com', true)`,
    sql`insert into email_domains (id, email_database_id, connection_id, name) values (${at('edm')}, ${id}, ${connection}, 'mail.example.com')`,
    sql`insert into email_warmups (id, email_database_id, domain_id, first_volume, target_volume, volumes, day_date) values (${at('wup')}, ${id}, ${at('edm')}, 50, 100, '{50,100}', ${day})`,
    sql`insert into email_incidents (id, email_database_id, kind) values (${at('inc')}, ${id}, 'domain')`,
    sql`insert into email_messages (id, email_database_id, contact_id, address, address_normalized, recipient_domain, sending_kind, sending_id, stream, sender_domain, priority, state) values (${messageId}, ${id}, ${contactId}, 'Ada@example.com', 'ada@example.com', 'example.com', 'transactional', ${at('tpl')}, 'transactional', 'test.inlet', 1, 'delivered')`,
    sql`insert into email_attachments (id, email_database_id, message_id, position, filename, content_type, bytes, storage_key) values (${at('att')}, ${id}, ${messageId}, 0, 'receipt.pdf', 'application/pdf', 10, ${storageKeys[1]})`,
    sql`insert into email_idempotency_keys (email_database_id, key, request_hash, message_id, answer, expires_at) values (${id}, 'order-1', 'h', ${messageId}, '{}', now())`,
    sql`insert into email_send_batches (id, email_database_id, connection_id, message_ids, request, request_hash) values (${at('ebt')}, ${id}, ${connection}, ${`{${messageId}}`}, '{}', 'h')`,
    sql`insert into email_message_events (email_database_id, message_id, type) values (${id}, ${messageId}, 'delivered')`,
    sql`insert into email_provider_events (connection_id, email_database_id, event_id, payload) values (${connection}, ${id}, 'evt-1', '{}')`,
    sql`insert into email_counters (email_database_id, dimension, day, stream, sending_kind, accepted) values (${id}, 'total', ${day}, 'transactional', 'transactional', 1)`,
    sql`insert into email_recipients (contact_id, sending_id, sending_kind) values (${contactId}, 'cmp_1', 'campaign')`,
    sql`insert into email_key_reach (email_database_id, day, purpose, credential_id, address_hash) values (${id}, ${day}, 'message', 'cred_1', 'hash-ada')`,
    sql`insert into email_confirmations_sent (email_database_id, address_hash, sent_at) values (${id}, 'hash-gone', now())`,
    sql`insert into email_activity (email_database_id, kind) values (${id}, 'retention_changed')`,
    sql`insert into email_webhook_endpoints (id, email_database_id, name, url, events, secret_encrypted, secret_hint) values (${at('whk')}, ${id}, 'CRM', 'https://crm.example.com', '{*}', 'v1.x.y.z', '…')`,
    sql`insert into email_webhook_deliveries (id, endpoint_id, event, occurred_at, data) values (${at('whd')}, ${at('whk')}, 'message.delivered', now(), '{}')`,
  ];
  for (const statement of statements) await db.execute(statement);
  return { contactId, messageId, storageKeys };
}

/** How many rows each email table holds, partitions counted under their parent. */
export async function emailRowCounts(db: Db): Promise<Record<string, number>> {
  const tables = await db.execute<{ name: string }>(sql`
    select relname as name from pg_class
    where relkind in ('r', 'p') and not relispartition and relnamespace = 'public'::regnamespace and relname like 'email\\_%'`);
  const counts: Record<string, number> = {};
  for (const { name } of tables.rows) counts[name] = Number((await db.execute<{ n: string }>(sql`select count(*) as n from ${sql.identifier(name)}`)).rows[0]!.n);
  return counts;
}

type Answer = { statusCode: number; body: string; json: () => any };
type Call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown) => Promise<Answer>;

/** What tests of an email database do all the time, through `call`, which adds the database's path. */
export function emailPeople(call: Call) {
  const ok = async (response: Promise<Answer>) => {
    const answer = await response;
    if (answer.statusCode >= 300) throw new Error(`${answer.statusCode}: ${answer.body}`);
    return answer.json();
  };
  return {
    upsert: (contact: Record<string, unknown>) => ok(call('POST', '/contacts', contact)),
    batch: (contacts: Record<string, unknown>[]) => ok(call('POST', '/contacts/batch', { contacts })),
    find: (who: Record<string, unknown>) => ok(call('POST', '/contacts/find', who)),
    search: (filter: Record<string, unknown> = {}) => ok(call('POST', '/contacts/search', filter)),
    list: (list: Record<string, unknown>) => ok(call('POST', '/lists', list)),
    lists: async () => (await ok(call('GET', '/lists'))).lists,
    subscribe: (listId: string, change: Record<string, unknown>) => ok(call('POST', `/lists/${listId}/subscriptions`, change)),
    suppressions: (filter: Record<string, unknown> = {}) => ok(call('POST', '/suppressions/search', filter)),
    activity: async () => (await ok(call('GET', '/activity'))).activity,
  };
}
