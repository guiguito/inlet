import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { segmentDefinitionSchema, sendingDraftSchema } from '@inlet/shared/email';
import { emailContacts, emailImports, emailMessages, emailOptOuts, emailSegments, emailSendings, erasures } from '../../src/db/schema.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { resolveDueBatches } from '../../src/services/email/doubtful.js';
import { eraseEvents, EventStoreCopy, forgetErased } from '../../src/services/email/event-store.js';
import { runImports } from '../../src/services/email/imports.js';
import { storeNotices } from '../../src/services/email/inbound/mail.js';
import { resendMessage } from '../../src/services/email/messages.js';
import { suppressAddress } from '../../src/services/email/suppressions.js';
import { sendTest } from '../../src/services/email/test-messages.js';
import { trackedLink } from '../../src/services/email/tracked-links.js';
import { flushTracking } from '../../src/services/email/tracking.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';
import { campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { BATCHES_WITH_KEYS, every, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { findPerson } from '../setup/find-person.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { fakeEvents } from '../setup/mail-events.js';
import { connectFake, databaseRow, deliver, marketingVersion, messagesOf, stageBulk } from '../setup/mail.js';
import { linkOf, press } from '../setup/public.js';
import { mailFrom, noticeOf, receivingDomain } from '../setup/mailroom.js';
import { addPeople } from '../setup/sendings.js';

/** The project's erasure in email databases (Email PRD EM-145, EM-146, Foundations FD-033, the criterion of hub section 12). */
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const TEXT = { en: { format: 'text', subject: 'Order for {{value.who}}', preheader: '', text: 'Dear {{value.who}}, it left.' } };
const BROWSER = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0' };

describe('erasing a person from email databases', () => {
  let h: Harness;
  let projectId: string;
  let id: string;
  let fake: FakeProvider;
  let connectionId: string;
  let senderId: string;
  const { event, post, happens } = fakeEvents(() => h, () => connectionId);

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_PUBLIC_URL: 'https://inlet.example.com', INLET_WEBHOOK_ORIGINS: 'https://hooks.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    projectId = await createProject(h, 'Shop');
    id = await create('Harbour');
    ({ connectionId, senderId } = await connectFake(h.ctx, id));
  });

  const create = async (name: string): Promise<string> => (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name })).json().id;
  const call = (method: Method, path: string, body?: unknown, headers = {}) => h.app.inject({ method, url: `/v1/email-databases/${id}${path}`, headers: { cookie: h.cookie, ...headers }, ...(body === undefined ? {} : { payload: body as never }) });
  const ok = async (method: Method, path: string, body?: unknown, headers = {}) => {
    const answer = await call(method, path, body, headers);
    if (answer.statusCode >= 300) throw new Error(`${method} ${path} ${answer.statusCode}: ${answer.body}`);
    return answer.json();
  };
  const preview = async (kind: string, value: string) => {
    const answer = await asAdmin(h, 'POST', `/v1/projects/${projectId}/erasures/preview`, { kind, id: value });
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json();
  };
  const erase = async (kind: string, value: string, databases = [id]) => {
    const answer = await asAdmin(h, 'POST', `/v1/projects/${projectId}/erasures`, { kind, id: value, confirm: value, databases });
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json();
  };
  const send = (to: string, more: Record<string, unknown> = {}, headers = {}) => ok('POST', '/messages', { to, content: TEXT, values: { who: to }, ...more }, headers);
  const counters = async () => JSON.stringify((await h.ctx.db.execute(sql`select * from email_counters where email_database_id = ${id} order by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11`)).rows);

  it('leaves nothing of an address, its user ID and its contact ID anywhere, but the keyed hash of what they left', async () => {
    const [list] = (await ok('GET', '/lists')).lists;
    const old = 'ada.byron@example.com';
    const now = 'Ada.Lovelace@example.com';
    const user = 'user-of-ada-77';
    const name = 'Augusta-Ada';
    const label = `customer ${now}`;
    await ok('POST', '/webhooks', { name: 'CRM', url: 'https://hooks.example.com/crm', events: ['*'], filters: { listIds: [], streams: [], labels: [label, 'vip'] } });
    await ok('PATCH', '', { tracking: { clicks: 'individual', opens: 'individual' } });
    // Written to before she was a contact, then under her former address.
    await send(old, { labels: ['vip'] });
    const { contact } = await ok('POST', '/contacts', { address: old, userId: user, firstName: name, tags: { add: ['vip'] }, subscriptions: [{ list: list.id, state: 'subscribed', consent: 'Asked by phone' }] });
    await send(old, { name: 'Ada L.', attachments: [{ filename: 'invoice.txt', contentType: 'text/plain', content: Buffer.from(`Invoice of ${now}`).toString('base64') }] }, { 'idempotency-key': `welcome-${old}` });
    await deliver(h.ctx);
    await ok('PATCH', `/contacts/${contact.id}`, { address: now });
    const sent = await send(now, { labels: [label, 'vip'] }, { 'idempotency-key': `receipt-${user}` });
    await send(now, {}, { 'idempotency-key': `order/${encodeURIComponent(now)}/1` });
    await send(now, {}, { 'idempotency-key': `m-${Buffer.from(now.toLowerCase()).toString('base64')}` });
    // What somebody pasted as an example, in a draft and in a version, and a test that shows a colleague what she would read.
    const template = await ok('POST', '/templates', { key: 'receipt', name: 'Receipt', purpose: 'transactional', content: TEXT, values: [{ key: 'who', type: 'string', required: true, example: `<${now}>` }] });
    await ok('POST', `/templates/${template.id}/publish`, { revision: template.revision });
    await ok('POST', '/tests', { to: ['colleague@example.com'], contactId: contact.id, content: { en: { format: 'text', subject: 'Hello {{first_name}}', preheader: '', text: 'Dear {{first_name}}, it left.' } } });
    // A message to the team that she can be answered from, and one that waits.
    await send('support@example.com', { values: { who: 'the team' }, replyTo: now });
    await send(now, { sendAt: new Date(Date.now() + 86_400_000).toISOString() });
    await deliver(h.ctx);
    await stageBulk(h.ctx, id, 'mail.example.com', await marketingVersion(h.ctx, id, senderId, 'marketing', '[Look](https://shop.example/one)'), 2, { prefix: 'other' });
    await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted' where id = ${contact.id}`);
    // The address she moved to was asked to confirm; as if she had.
    await h.ctx.db.execute(sql`update email_subscriptions set state = 'subscribed' where contact_id = ${contact.id}`);
    await h.ctx.db.execute(sql`update email_messages set contact_id = ${contact.id}, address = ${now}, address_normalized = ${now.toLowerCase()} where sending_id = 'cmp_1' and place = 1`);
    await deliver(h.ctx);
    const mine = fake.accepted.find(({ to, html }) => to.address === now && html?.includes('/e/l/'))!;
    await h.app.inject({ method: 'GET', url: new URL(/href="([^"]*\/e\/l\/[^"]*)"/.exec(mine.html!)![1]!).pathname, headers: BROWSER });
    await flushTracking(h.ctx);
    await happens(event('bounced', sent.id, { bounceClass: 'soft', diagnostic: `452 4.2.2 <${now}> is full`, recipient: now }), event('delivered', mine.reference, { recipient: now }));
    // What no message has, or can have: an event of another application, one Inlet does not understand, one that will never match.
    await post([{ id: 'stray', type: 'delivered', recipient: now, providerMessageId: 'never-seen' }, { id: 'odd', type: 'informational', recipient: now }]);
    await press(h.app, await linkOf(h.ctx, await databaseRow(h.ctx, id), 'unsubscribe', now, { listId: list.id }), { act: 'leave' });
    await ok('POST', '/suppressions', { address: now, note: `${now} asked twice` });
    await ok('POST', '/suppressions', { address: 'bob@example.com', note: `Husband of ${now.toUpperCase()}, user='${now}', https://crm.example/?q=${encodeURIComponent(old)}` });
    const finished = await ok('POST', '/imports?kind=contacts', { csv: `email,name\nZoe@example.com,Zoe\n${old},Ada\n`, filename: `${now}.csv` });
    await ok('POST', `/imports/${finished.id}/start`, {});
    await runImports(h.ctx);
    const waiting = await ok('POST', '/imports?kind=contacts', { csv: `name,ref\nAda,${user}\n` });
    const others = await ok('POST', '/imports?kind=contacts', { csv: 'email\nzoe@example.com\n' });
    const segment = await ok('POST', '/segments', { name: 'A few', definition: { groups: [{ match: 'any', rules: [{ field: 'address', operator: 'one_of', value: [now, 'zoe@example.com'] }, { field: 'address', operator: 'equals', value: now }] }] } });
    await h.ctx.db.execute(sql`insert into email_incidents (id, email_database_id, kind, figures) values ('inc_x', ${id}, 'connection', ${JSON.stringify({ message: `Refused: ${now} is not verified` })}::jsonb)`);
    await h.ctx.db.execute(sql`insert into email_activity (email_database_id, kind, subject_id, details) values (${id}, 'contacts_bulk', ${contact.id}, ${JSON.stringify({ filter: now })}::jsonb)`);
    await ok('POST', '/events', { contact: { contactId: contact.id }, name: 'order_paid', eventId: `order-of-${user}`, params: { receipt_to: now } });
    await h.ctx.db.execute(sql`insert into email_audience (sending_id, contact_id, place, held_out) values ('cmp_1', ${contact.id}, 1, true)`);
    // What she wrote to the team: one that waits, one whose original is here and that was dealt with, and one of somebody else about her.
    await receivingDomain(h.ctx, id, connectionId);
    const wrote = { from: `Ada <${now}>`, returnPath: now, subject: 'My order' };
    await storeNotices(h.ctx, { id: connectionId, emailDatabaseId: id }, [noticeOf('waits', ['hello@help.example.com'], wrote), noticeOf('taken', ['hello@help.example.com'], { ...wrote, returnPath: '' }), noticeOf('other', ['hello@help.example.com'], { subject: `Order of ${now}` })]);
    await h.ctx.storage.putBound(`email/${id}/inbound/taken.eml`, mailFrom(now), 'message/rfc822');
    await h.ctx.db.execute(sql`update email_inbound_mail set state = 'done', storage_key = ${`email/${id}/inbound/taken.eml`}, outcome = 'entry', forgotten_at = now(), problem = ${`Refused ${now}`} where provider_message_id = 'taken'`);
    await h.ctx.db.execute(sql`update email_inbound_mail set problem = ${`Refused ${now}`} where provider_message_id = 'other'`);
    await new EventStoreCopy(h.ctx).tick();

    const needles = [old, now, encodeURIComponent(now), Buffer.from(now.toLowerCase()).toString('base64').replace(/=+$/, ''), user, contact.id, name];
    // The import of the former address made her a contact again: two people, one of whom has it now.
    const before = await findPerson(h, needles);
    const tables = new Set(before.map((row) => row.split(':')[0]));
    for (const table of ['email_contacts', 'email_messages', 'email_provider_events', 'email_webhook_deliveries', 'email_suppressions', 'email_consent_records', 'email_imports', 'email_idempotency_keys', 'email_segments', 'email_incidents', 'email_activity', 'email_message_events', 'email_custom_events', 'email_audience', 'email_counters', 'email_templates', 'email_template_versions', 'email_webhook_endpoints', 'email_inbound_mail', 'object', 'event store']) {
      expect([...tables]).toContain(table);
    }
    const figures = await counters();

    const looked = await preview('address', now.toUpperCase());
    expect(looked).toMatchObject({ kind: 'address', id: 'ADA.LOVELACE@example.com', userIds: [user], notice: expect.stringContaining('email and support databases only'), limits: expect.stringContaining('mail provider') });
    const [counted] = looked.databases;
    expect(counted).toMatchObject({ type: 'email', id, name: 'Harbour', status: 'counted' });
    const answer = await erase('address', now);
    expect(answer.databases).toEqual([{ type: 'email', id, name: 'Harbour', status: 'erased', deleted: counted.counts }]);
    expect(counted.counts).toMatchObject({ contacts: 1, suppressions: 1, importFiles: 1, receivedMail: 2 });
    await erase('address', old);
    await runPurgeBatch(h.ctx);

    // The event store hides them at once and drops them, then the record of the erasure that alone knew the ID.
    const later = Date.now() + 60 * 86_400_000;
    for (let n = 0; n < 40 && (await h.ctx.db.execute(sql`select 1 from email_pending_erasures`)).rows.length > 0; n += 1) {
      await eraseEvents(h.ctx, h.ctx.eventStore!, later);
      await forgetErased(h.ctx, h.ctx.eventStore!, later);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await findPerson(h, needles)).toEqual([]);
    expect((await h.ctx.db.execute(sql`select provider_message_id as id, state, notice ->> 'subject' as subject from email_inbound_mail order by 1`)).rows).toEqual([{ id: 'other', state: 'stored', subject: 'Order of [erased]' }, { id: 'taken', state: 'done', subject: null }, { id: 'waits', state: 'done', subject: null }]);
    // Who a sending was for is still so many, and one of them is nobody.
    expect((await h.ctx.db.execute(sql`select contact_id as who, place, held_out from email_audience`)).rows).toEqual([{ who: expect.stringMatching(/^gone_[0-9a-f-]{36}$/), place: 1, held_out: true }]);

    // Nothing moved but the message that waited, which is now skipped.
    const total = (text: string, name: string) => (JSON.parse(text) as Record<string, unknown>[]).filter((row) => row.dimension === 'total').reduce((sum, row) => sum + Number(row[name]), 0);
    const after = await counters();
    for (const name of ['recipients', 'accepted', 'delivered', 'clicks', 'bounced_soft', 'unsubscribed']) expect([name, total(after, name)]).toEqual([name, total(figures, name)]);
    expect(total(after, 'skipped_contact_deleted')).toBe(1);
    // Each label still counts what it counted.
    const byLabel = (text: string) => (JSON.parse(text) as Record<string, unknown>[]).filter((row) => row.dimension === 'label').map(({ value, recipients, accepted }) => [value === 'vip' ? value : 'hers', recipients, accepted]).sort();
    expect(byLabel(after)).toEqual(byLabel(figures));
    const { labels } = (await ok('GET', '/labels')) as { labels: { label: string; messages: number }[] };
    expect(labels.toSorted((a, b) => b.messages - a.messages)).toEqual([{ label: 'vip', messages: 2 }, { label: expect.stringMatching(/^customer \[erased-[0-9a-f]{8}\]$/), messages: 1 }]);
    expect((await ok('GET', '/webhooks')).webhooks[0].filters.labels).toEqual([labels.find((one) => one.label !== 'vip')!.label, 'vip']);
    expect((await ok('GET', `/templates/${template.id}`)).values).toMatchObject([{ key: 'who', example: '<[erased]>' }]);
    // What is of others stays.
    expect((await ok('POST', '/suppressions/search', {})).suppressions).toMatchObject([{ address: 'bob@example.com', note: "Husband of [erased], user='[erased]', https://crm.example/?q=[erased]" }]);
    const [kept] = await h.ctx.db.select().from(emailSegments).where(eq(emailSegments.id, segment.id));
    expect(segmentDefinitionSchema.parse(kept!.definition).groups[0]!.rules).toEqual([{ field: 'address', operator: 'one_of', value: ['zoe@example.com'] }, { field: 'address', operator: 'not_exists' }]);
    const files = await h.ctx.db.select().from(emailImports);
    expect(files.map(({ id: one, fileKey }) => [one, fileKey !== null]).sort()).toEqual([[finished.id, false], [waiting.id, false], [others.id, true]].sort());
    expect((await messagesOf(h.ctx, id)).filter(({ addressRemoved }) => addressRemoved).every(({ values, subject, contactId, diagnostic, recipientName }) => values === null && subject === null && contactId === null && diagnostic === null && recipientName === null)).toBe(true);

    // EM-057: the hash of what she left holds, for an import and for a key.
    const back = await ok('POST', '/imports?kind=contacts', { csv: `email\n${now}\n` });
    await ok('POST', `/imports/${back.id}/start`, { list: list.id, consent: 'A fair' });
    await runImports(h.ctx);
    expect((await ok('POST', '/contacts/find', { address: now })).subscriptions).toMatchObject([{ state: 'unsubscribed' }]);
    expect(errorCode(await call('POST', '/messages', { to: now, content: TEXT, values: { who: 'x' } }))).toBe('recipient_suppressed');

    // The record says who, when and how many, and not whom (AN-185).
    const records = await h.ctx.db.select().from(erasures).orderBy(erasures.id);
    expect(records.map(({ kind, counts }) => [kind, counts])[0]).toEqual(['address', { [id]: counted.counts }]);
    expect((await ok('GET', '/activity')).activity).toContainEqual(expect.objectContaining({ kind: 'contact_deleted', details: { contacts: 1, erased: true } }));
  }, 60_000);

  it('an erased person is in no new table, and an import cannot subscribe them again', async () => {
    const [ada, user] = ['Ada.Lovelace@example.com', 'user-of-ada-77'];
    const c = await campaigns(h);
    id = c.id;
    projectId = c.projectId;
    const [contact] = await addPeople(h.ctx, id, 1, { prefix: 'other', lists: [c.listId] });
    const { contact: hers } = await ok('POST', '/contacts', { address: ada, userId: user, subscriptions: [{ list: c.listId, state: 'subscribed', consent: 'Asked by phone' }] });
    const PAID = { source: 'custom', event: 'order_paid', param: { key: 'receipt_to', operator: 'equals', value: ada } };
    const rules = { groups: [{ rules: [{ field: 'address', operator: 'not_equals', value: ada }] }] };
    /** Every setting that may name her: a rule, the value of a goal, a name; in what is written, in the version, and in what was kept once it was over. */
    const written = { name: `For ${ada}`, audience: { rules }, goal: PAID, holdoutPercent: 0 };
    // Its deliveries name the sending: one that arrived, and one that waits.
    await ok('POST', '/webhooks', { name: 'CRM', url: 'https://hooks.example.com/crm', events: ['sending.finished', 'sending.paused', 'sending.held', 'sending.failed'] });
    const { id: open } = await c.write({ ...written, audience: { tags: [] } });
    await c.ok('POST', `/sendings/${open}/send`, { confirmRecipientCount: 2 });
    await c.leave();
    const { id: waiting } = await c.write(written);
    await c.ok('PUT', `/sendings/${waiting}/schedule`, { local: '2090-01-01T09:00', confirmRecipientCount: 1 });
    const { id: held } = await c.write({ ...written, holdoutPercent: 50, audience: { tags: [] } });
    await c.ok('POST', `/sendings/${held}/send`, { confirmRecipientCount: 1 });
    await c.leave();
    await h.ctx.db.execute(sql`update email_sendings set goal_figures = '{"reached": 0}' where id = ${held}`);
    for (const event of ['order_paid', 'order_seen', 'order_lost']) await ok('POST', '/events', { contact: { userId: user }, name: event, eventId: `${event}-of-${user}`, params: { receipt_to: ada } });
    await h.ctx.db.execute(sql`update email_webhook_deliveries set response_text = ${`Got For ${ada}`}`);
    const needles = [ada, user, hers.id];
    const tables = () => findPerson(h, needles).then((rows) => [...new Set(rows.map((row) => row.split(':')[0]!))]);
    expect(await tables()).toEqual(expect.arrayContaining(['email_sendings', 'email_audience', 'email_custom_events', 'email_recipients', 'email_webhook_deliveries']));
    const before = await counters();

    const looked = (await preview('address', ada)).databases[0].counts;
    expect(looked).toMatchObject({ contacts: 1, customEvents: 3 });
    expect((await erase('address', ada)).databases[0].deleted).toEqual(looked);
    await runPurgeBatch(h.ctx);
    expect((await tables()).filter((table) => table !== 'email_pending_erasures')).toEqual([]);
    expect(await counters()).toBe(before);
    expect((await h.ctx.db.execute<{ name: string }>(sql`select distinct data ->> 'name' as name from email_webhook_deliveries`)).rows).toEqual([{ name: 'For [erased]' }]);
    // The rule holds for whom it held, and never for more; the goal is one that nobody reaches any more.
    const [row] = (await h.ctx.db.select().from(emailSendings).where(eq(emailSendings.id, waiting)));
    expect(row).toMatchObject({ name: 'For [erased]', draft: { audience: { rules: { groups: [{ rules: [{ field: 'address', operator: 'exists' }] }] } }, goal: { param: { value: '[erased]' } } } });
    const { newsletter: _, list: __, ...version } = row!.version!;
    expect(version).toEqual(row!.draft);
    expect(await c.read(waiting)).toMatchObject({ state: 'scheduled', changesNotInVersion: false });
    expect(sendingDraftSchema.safeParse(row!.draft).error).toBeUndefined();
    // Nor does an export of its people name her.
    for (const what of ['people', 'messages']) expect((await call('GET', `/export/${what}?sending=${open}`)).body).not.toMatch(/lovelace|user-of-ada/i);

    // She had left the list: her address comes back with an import, and not on the list.
    await ok('POST', '/contacts', { address: 'bea@example.com', subscriptions: [{ list: c.listId, state: 'unsubscribed' }] });
    await erase('address', 'bea@example.com');
    const back = await ok('POST', '/imports?kind=contacts', { csv: 'email\nbea@example.com\n' });
    await ok('POST', `/imports/${back.id}/start`, { list: c.listId, consent: 'A fair' });
    await runImports(h.ctx);
    expect((await ok('POST', '/contacts/find', { address: 'bea@example.com' })).subscriptions).toMatchObject([{ state: 'unsubscribed' }]);
    expect(contact).toBeDefined();
  }, 30_000);

  it('takes an address out of the key of a campaign and the web address of an issue, which were made of the name', async () => {
    const ada = 'ada.o-neil@example.com';
    const c = await campaigns(h);
    id = c.id;
    projectId = c.projectId;
    await addPeople(h.ctx, id, 1, { lists: [c.listId] });
    await ok('POST', '/contacts', { address: ada });
    await ok('POST', '/webhooks', { name: 'CRM', url: 'https://hooks.example.com/crm', events: ['sending.finished'] });
    const sent = await c.write({ name: `Offer for ${ada}`, content: { en: { format: 'text', subject: 'Hello', preheader: '', text: 'See [the shop](https://shop.example/a?b=1). {{unsubscribe_url}}' } } });
    const second = await c.write({ name: `Offer for ${ada}` });
    // Cut at the end of the longest key, in the middle of the address.
    const cut = await c.write({ name: `A long name of a campaign that is written for ${ada}` });
    const other = await c.write({ name: `Offer for x${ada}` });
    // As long, and ending in the same word as the address begins with.
    const word = await c.write({ name: 'A long name of a campaign that is written to ada-o-neil' });
    expect(word.key).toMatch(/^.{55,}$/);
    const renamed = await c.write({ name: `Only ${ada}` });
    await c.ok('PATCH', `/campaigns/${renamed.id}`, { revision: renamed.revision, name: 'Another name' });
    const n = await c.ok('POST', '/newsletters', { name: 'Notes', timezone: 'Europe/Paris' });
    const issue = await c.ok('POST', `/newsletters/${n.id}/issues`, { name: `Dear ${ada}` });
    expect([sent.key, second.key, cut.key, renamed.key, issue.issue.slug]).toEqual(['offer-for-ada-o-neil-example-com', 'offer-for-ada-o-neil-example-com-2', 'a-long-name-of-a-campaign-that-is-written-for-ada-o-neil', 'only-ada-o-neil-example-com', 'dear-ada-o-neil-example-com']);
    await c.ok('POST', `/sendings/${sent.id}/send`, { confirmRecipientCount: 1 });
    await c.leave();
    await erase('address', ada);
    const keys = async (one: { id: string }) => (await h.ctx.db.select({ key: emailSendings.key, slug: emailSendings.slug }).from(emailSendings).where(eq(emailSendings.id, one.id)))[0];
    expect(await Promise.all([sent, second, cut, renamed, issue, other].map(keys))).toEqual([
      { key: 'offer-for-erased', slug: null }, { key: 'offer-for-erased-2', slug: null }, { key: 'a-long-name-of-a-campaign-that-is-written-for-erased', slug: null }, { key: 'only-erased', slug: null }, { key: null, slug: 'dear-erased' }, { key: other.key, slug: null },
    ]);
    expect(await keys(word)).toEqual({ key: word.key, slug: null });
    expect(await findPerson(h, ['ada-o-neil-e'])).toEqual([expect.stringContaining('email_sendings')]);
    const { rows } = await h.ctx.db.execute<{ key: string }>(sql`select distinct data ->> 'key' as key from email_webhook_deliveries`);
    expect(rows).toEqual([{ key: 'offer-for-erased' }]);
    expect((await h.ctx.db.execute(sql`select distinct link_params ->> 'utm_campaign' as utm from email_content_versions where sending_id = ${sent.id}`)).rows).toEqual([{ utm: 'offer-for-erased' }]);
    expect((await h.ctx.db.execute(sql`select count(*)::int as n from email_links where url like '%utm_campaign=offer-for-erased'`)).rows).toEqual([{ n: 1 }]);
  });

  it('a campaign under way sends, and its links lead, without the address from then on', async () => {
    const ada = 'ada1@example.com';
    const c = await campaigns(h);
    id = c.id;
    projectId = c.projectId;
    await addPeople(h.ctx, id, 4, { lists: [c.listId] });
    const text = { en: { format: 'text', subject: 'Hello', preheader: '', text: 'See [the shop](https://shop.example/a). {{unsubscribe_url}}' } };
    const start = async (more: object) => {
      const { id: one } = await c.write({ name: `Offer for ${ada}`, content: text, plan: { steps: [{ people: 2 }, { rest: true }], release: 'by_hand' }, ...more });
      await c.ok('POST', `/sendings/${one}/send`, { confirmRecipientCount: 4 });
      await c.leave();
      await c.ok('POST', `/sendings/${one}/release`, { people: 2, wave: 1, confirmRecipientCount: 2 }).catch(() => undefined);
      await c.leave();
      return one as string;
    };
    const plain = await start({ tracking: { clicks: 'off', opens: 'off' } });
    const tracked = await start({});
    const link = (await h.ctx.db.execute<{ id: string }>(sql`select l.id from email_links l join email_content_versions v on v.id = l.content_version_id where v.sending_id = ${tracked} and l.tracked`)).rows[0]!.id;
    const leads = async () => (await trackedLink(h.ctx, link))!.url;
    const sent = () => fake.accepted.map((message) => /utm_campaign=([a-z0-9-]+)/.exec(JSON.stringify(message))?.[1]).filter(Boolean);
    expect([sent(), await leads()]).toEqual([['offer-for-ada1-example-com', 'offer-for-ada1-example-com'], expect.stringMatching(/utm_campaign=offer-for-ada1-example-com-2$/)]);
    fake.accepted.length = 0;
    await erase('address', ada);
    expect(await leads()).toMatch(/utm_campaign=offer-for-erased-2$/);
    await c.ok('POST', `/sendings/${plain}/release`, { people: 2, wave: 2, confirmRecipientCount: 2 });
    await c.leave();
    expect(sent()).toEqual(['offer-for-erased', 'offer-for-erased']);
  });

  it('holds the issues and campaigns it changes, and the connections, before any message, as the queue does', async () => {
    const c = await campaigns(h);
    id = c.id;
    projectId = c.projectId;
    await addPeople(h.ctx, id, 2, { lists: [c.listId] });
    const { id: campaign } = await c.write({ goal: { source: 'custom', event: 'order_paid', param: { key: 'to', operator: 'equals', value: 'p1@example.com' } } });
    await c.ok('POST', `/sendings/${campaign}/send`, { confirmRecipientCount: 2 });
    await c.leave();
    await h.ctx.db.execute(sql`update email_connections set suppressions_problem = 'p2@example.com could not be read' where id = ${c.connectionId}`);
    for (const [table, row, address] of [['email_sendings', campaign, 'p1@example.com'], ['email_connections', c.connectionId, 'p2@example.com']] as const) {
      const queue = await h.handle.pool.connect();
      await queue.query('begin');
      await queue.query(`select 1 from ${table} where id = $1 for no key update`, [row]);
      const erased = erase('address', address);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await queue.query('select 1 from email_messages where sending_id = $1 for update nowait', [campaign]);
      await queue.query('commit');
      queue.release();
      await erased;
    }
    expect(await findPerson(h, ['p1@example.com', 'p2@example.com'])).toEqual([]);
  });

  it('takes the messages of an address that never was a contact, and finds the contact of a user ID (EM-145)', async () => {
    await send('walkin@example.com');
    await send('Walkin@example.com');
    await ok('POST', '/suppressions', { address: 'bob@example.com', note: 'Not xwalkin@example.com, walkin@example.com.au or a+walkin@example.com, but walkin@example.com.' });
    await deliver(h.ctx);
    const looked = await preview('address', 'walkin@example.com');
    expect(looked).toMatchObject({ userIds: [], databases: [{ counts: { contacts: 0, messages: 2, suppressions: 0, webhookDeliveries: 0, importFiles: 0, customEvents: 0 } }] });
    expect((await erase('address', 'walkin@example.com')).databases[0].deleted).toMatchObject({ contacts: 0, messages: 2 });
    expect((await ok('POST', '/suppressions/search', {})).suppressions[0].note).toBe('Not xwalkin@example.com, walkin@example.com.au or a+walkin@example.com, but [erased].');
    expect((await findPerson(h, ['walkin@example.com'])).filter((row) => !row.startsWith('email_suppressions'))).toEqual([]);
    expect((await preview('address', 'walkin@example.com')).databases[0].counts.messages).toBe(0);

    await ok('POST', '/contacts', { address: 'ada@example.com', userId: 'user-1' });
    await ok('POST', '/contacts', { address: 'bob@example.com', userId: 'user-12' });
    const other = await create('Lighthouse');
    await asAdmin(h, 'POST', `/v1/email-databases/${other}/contacts`, { address: 'ada@elsewhere.example', userId: 'user-1' });
    const byUser = await preview('user', 'user-1');
    expect(byUser.databases.map(({ name, counts }: { name: string; counts: { contacts: number } }) => [name, counts.contacts])).toEqual([['Harbour', 1], ['Lighthouse', 1]]);
    // Only where it was selected.
    await erase('user', 'user-1', [id]);
    expect((await h.ctx.db.select({ address: emailContacts.address }).from(emailContacts).orderBy(emailContacts.address)).map(({ address }) => address)).toEqual(['ada@elsewhere.example', 'bob@example.com']);
  });

  it('erases the contact who had the address before, and leaves a former address to whoever has it now (EM-023)', async () => {
    const { contact: a } = await ok('POST', '/contacts', { address: 'shared@example.com', firstName: 'A' });
    await send('shared@example.com');
    await ok('PATCH', `/contacts/${a.id}`, { address: 'a@example.com' });
    expect((await preview('address', 'shared@example.com')).databases[0]).toMatchObject({ counts: { contacts: 1, messages: 1 }, note: expect.stringContaining('another one now') });
    const { contact: b } = await ok('POST', '/contacts', { address: 'shared@example.com', firstName: 'B' });
    await send('shared@example.com');
    const looked = (await preview('address', 'a@example.com')).databases[0];
    expect(looked.note).toBeUndefined();
    await erase('address', 'a@example.com');
    const rows = await h.ctx.db.select().from(emailContacts);
    expect(rows.map((row) => row.id)).toEqual([b.id]);
    expect((await messagesOf(h.ctx, id)).map(({ contactId }) => contactId)).toEqual([null, b.id]);
  });

  it('does not know an installation, needs the exact address repeated, and an Admin of the email database', async () => {
    const byInstallation = await preview('installation', '3f1c1a52-8f3f-4e5e-9c0e-5c1c1c1c1c1c');
    expect(byInstallation.databases).toEqual([]);
    const refused = async (body: Record<string, unknown>, status: number, code: string) => {
      const answer = await asAdmin(h, 'POST', `/v1/projects/${projectId}/erasures`, { kind: 'address', id: 'ada@example.com', confirm: 'ada@example.com', databases: [id], ...body });
      expect([answer.statusCode, errorCode(answer)]).toEqual([status, code]);
      expect(answer.body).not.toMatch(/ada@example\.co\b(?!m)|zz@/);
    };
    await refused({ confirm: 'ada@example.co' }, 400, 'confirmation_mismatch');
    await refused({ id: 'zz@', confirm: 'zz@' }, 400, 'invalid_email_address');
    await refused({ kind: 'installation', id: '3f1c1a52-8f3f-4e5e-9c0e-5c1c1c1c1c1c', confirm: '3f1c1a52-8f3f-4e5e-9c0e-5c1c1c1c1c1c' }, 403, 'forbidden');
    const key = (await createCredential(h, projectId, 'secret')).secret;
    const byKey = await withKey(h.app, key, 'POST', `/v1/projects/${projectId}/erasures`, { kind: 'address', id: 'nobody@example.com', confirm: 'nobody@example.com', databases: [id] });
    expect([byKey.statusCode, byKey.json().databases[0].deleted.contacts]).toEqual([200, 0]);

    // The Admin of one email database, who is no member of the project, erases there and nowhere else.
    const other = await create('Lighthouse');
    const { token } = (await asAdmin(h, 'POST', `/v1/email-databases/${id}/invitations`, { role: 'admin' })).json();
    const signUp = await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, payload: { email: 'eve@inlet.test', password: 'a-long-password-1' } });
    expect(signUp.statusCode, signUp.body).toBeLessThan(300);
    const cookie = await signIn(h.app, 'eve@inlet.test', 'a-long-password-1');
    const asEve = (path: string, body: object) => h.app.inject({ method: 'POST', url: `/v1/projects/${projectId}/erasures${path}`, headers: { cookie }, payload: body });
    expect((await asEve('/preview', { kind: 'address', id: 'ada@example.com' })).json().databases.map((one: { id: string }) => one.id)).toEqual([id]);
    expect((await asEve('', { kind: 'address', id: 'ada@example.com', confirm: 'ada@example.com', databases: [other] })).statusCode).toBe(403);
  });

  it('a bounce told in the same second is remembered as a hash, and never as an address (EM-057)', async () => {
    const { id: message } = await send('gone@example.com');
    await deliver(h.ctx);
    await post([event('bounced', message, { bounceClass: 'hard', diagnostic: '550 5.1.1 <gone@example.com> unknown', recipient: 'gone@example.com' })]);
    await erase('address', 'gone@example.com');
    expect(await findPerson(h, ['gone@example.com'])).toEqual([]);
    expect((await h.ctx.db.select().from(emailOptOuts)).map(({ subject }) => subject)).toEqual(['hard_bounce']);
    // And afterwards.
    await happens(event('complained', message, { diagnostic: 'gone@example.com pressed spam', recipient: 'gone@example.com' }));
    await contactTransaction(h.ctx, async (tx) => suppressAddress(tx, await databaseRow(h.ctx, id), { address: { address: 'gone@example.com', key: 'gone@example.com' }, reason: 'complaint', source: 'provider', enteredAt: new Date() }));
    expect(await findPerson(h, ['gone@example.com'])).toEqual([]);
  });

  /** The application, whose nth transaction from now on waits for `act`. */
  const beforeTransaction = (nth: number, act: () => Promise<unknown>): typeof h.ctx => {
    let n = 0;
    const db = Object.create(h.ctx.db) as typeof h.ctx.db;
    db.transaction = (async (...args: Parameters<typeof db.transaction>) => {
      if ((n += 1) === nth) await act();
      return h.ctx.db.transaction(...args);
    }) as typeof db.transaction;
    return { ...h.ctx, db };
  };
  const person = { kind: 'user', userId: 'usr_1' } as never;

  it('writes nothing again of somebody erased between the reading and the writing: a message sent again, a test that shows them (EM-146)', async () => {
    const secret = 'Augusta-Ada';
    for (const known of [false, true]) {
      if (known) await ok('POST', '/contacts', { address: 'ada@example.com' });
      const { id: first } = await send('ada@example.com', { values: { who: secret } });
      await deliver(h.ctx);
      const again = resendMessage(beforeTransaction(1, () => erase('address', 'ada@example.com')), await databaseRow(h.ctx, id), person, first, null);
      await expect(again).rejects.toMatchObject({ code: 'sending_state_conflict' });
      expect(await findPerson(h, [secret, 'ada@example.com'])).toEqual([]);
    }
    const { contact } = await ok('POST', '/contacts', { address: 'ada@example.com', firstName: secret });
    const shown = sendTest(beforeTransaction(1, () => erase('address', 'ada@example.com')), await databaseRow(h.ctx, id), person, { to: ['colleague@example.com'], contactId: contact.id, content: { en: { ...TEXT.en, text: 'Dear {{first_name}}', subject: 'x' } } as never });
    await expect(shown).rejects.toMatchObject({ code: 'contact_conflict' });
    expect(await findPerson(h, [secret])).toEqual([]);
    // Deleted and not erased, its test goes as well: an erasure could no longer find it (EM-021).
    const { contact: bob } = await ok('POST', '/contacts', { address: 'bob@example.com', firstName: secret });
    await ok('POST', '/tests', { to: ['colleague@example.com'], contactId: bob.id, content: { en: { ...TEXT.en, text: 'Dear {{first_name}}', subject: 'x' } } });
    await ok('DELETE', `/contacts/${bob.id}`);
    expect(await findPerson(h, [secret])).toEqual([]);
    await deliver(h.ctx);
    expect(fake.accepted.filter(({ to }) => to.address === 'colleague@example.com')).toEqual([]);
  });

  it('leaves the rules of a segment holding for whom they held, and never for more (EM-063)', async () => {
    const people = async (segment: string) => ((await ok('POST', '/contacts/search', { segment })).contacts as { address: string }[]).map(({ address }) => address).sort();
    const segments: Record<string, string> = {};
    const seed = async (rules: [string, unknown][], match = 'all') => {
      for (const [operator, value] of rules) segments[operator] = (await ok('POST', '/segments', { name: `${operator} ada@example.com`, definition: { groups: [{ match, rules: [{ field: 'address', operator, value }] }] } })).id;
    };
    for (const address of ['ada@example.com', 'bob@example.com']) await ok('POST', '/contacts', { address });
    await seed([['equals', 'ada@example.com'], ['one_of', ['ada@example.com', 'bob@example.com']], ['not_equals', 'ada@example.com'], ['not_contains', 'ada@example.com'], ['contains', 'ada@example.com']]);
    await erase('address', 'ada@example.com');
    const held = async () => Object.fromEntries(await Promise.all(Object.entries(segments).map(async ([operator, segment]) => [operator, await people(segment)])));
    expect(await held()).toEqual({ equals: [], one_of: ['bob@example.com'], not_equals: ['bob@example.com'], not_contains: ['bob@example.com'], contains: [] });

    // Another contact whose address holds this one was left out too, and stays out.
    for (const address of ['ada@example.com', 'dada@example.com', "o'ada@example.com"]) await ok('POST', '/contacts', { address });
    await seed([['equals', "o'ada@example.com"], ['not_equals', 'ada@example.com'], ['not_contains', 'ada@example.com']]);
    expect(await people(segments.not_contains!)).toEqual(['bob@example.com']);
    await erase('address', 'ada@example.com');
    expect(await held()).toMatchObject({ equals: ["o'ada@example.com"], not_equals: ['bob@example.com', 'dada@example.com', "o'ada@example.com"], not_contains: [] });
  });

  it('does not repeat a batch that holds the person, erased before it is looked at or once it was made again (EM-224)', async () => {
    fake.use(BATCHES_WITH_KEYS);
    await h.ctx.db.execute(sql`update email_connections set capabilities = ${JSON.stringify(fake.capabilities)}::jsonb where id = ${connectionId}`);
    const due = () => h.ctx.db.execute(sql`update email_send_batches set resolve_at = now() where resolve_at is not null`);
    for (const [name, when] of [['nobody', null], ['before', 'before'], ['between', 'between']] as const) {
      const [ada, bob] = [`ada-${name}@example.com`, `bob-${name}@example.com`];
      fake.answer = ({ messages }) => every(messages, { outcome: 'unknown', diagnostic: 'no answer' });
      await send(ada);
      await send(bob);
      await deliver(h.ctx);
      expect(fake.calls.at(-1)!.messages).toHaveLength(2);
      await due();
      if (when === 'before') await erase('address', ada);
      const repeated: string[][] = [];
      // The first transaction takes the batch, the second begins its repeat once it has been rendered.
      await resolveDueBatches(beforeTransaction(2, async () => (when === 'between' ? erase('address', ada) : undefined)), (batch) => void repeated.push(batch.messages.map(({ to }) => to.address)), () => false);
      await due();
      await resolveDueBatches(h.ctx, (batch) => void repeated.push(batch.messages.map(({ to }) => to.address)), () => false);
      expect([name, repeated]).toEqual([name, when === null ? [[ada, bob]] : []]);
    }
  });

  it('races sends, events, clicks and an import, and nothing of the person is left', async () => {
    await ok('PATCH', '', { tracking: { clicks: 'individual', opens: 'off' } });
    const [list] = (await ok('GET', '/lists')).lists;
    for (let round = 0; round < 6; round += 1) {
      const address = `racer${round}@example.com`;
      const user = `racing-user-${round}`;
      const { contact } = await ok('POST', '/contacts', { address, userId: user, firstName: `Racer${round}`, subscriptions: [{ list: list.id, state: 'subscribed', consent: 'x' }] });
      await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted' where id = ${contact.id}`);
      const ids: string[] = [];
      for (let k = 0; k < 5; k += 1) ids.push((await send(address, k === 0 ? { content: { en: { ...TEXT.en, text: 'Hello {{first_name}}' } } } : {})).id);
      await deliver(h.ctx);
      for (let k = 0; k < 5; k += 1) await send(address);
      const file = await ok('POST', '/imports?kind=contacts', { csv: `email,user id\n${Array.from({ length: 30 }, (_, k) => (k === 15 ? `${address},${user}` : `i${round}-${k}@example.com,`)).join('\n')}\n` });
      await ok('POST', `/imports/${file.id}/start`, { columns: [{ column: 0, to: 'address' }, { column: 1, to: 'userId' }] });
      const late: number[] = [];
      const [erased] = await Promise.all([
        erase('user', user).then((answer) => (late.push(Date.now()), answer)),
        deliver(h.ctx),
        runImports(h.ctx),
        happens(...ids.map((one, k) => event(k % 2 ? 'bounced' : 'delivered', one, { recipient: address, diagnostic: `about ${address}`, ...(k % 2 ? { bounceClass: 'hard' as const } : {}) }))),
        flushTracking(h.ctx),
        // By a caller that had read the contact before it went, for whom the message is written again without its name.
        ...Array.from({ length: 3 }, () => call('POST', '/messages', { to: `racer${round}@example.com`, content: { en: { ...TEXT.en, subject: 'Hi', text: 'Hello {{first_name | "you"}}' } } })),
      ]);
      expect(erased.databases[0].deleted.contacts).toBe(1);
      await deliver(h.ctx);
      await happens();
      await runImports(h.ctx);
      await runPurgeBatch(h.ctx);
      // A message asked for after the erasure is another request: it names the address, and nothing that the contact held.
      const left = await findPerson(h, [user, contact.id, `Racer${round}"`]);
      expect(left.filter((row) => !row.startsWith('email_pending_erasures'))).toEqual([]);
      const named = await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.addressNormalized, address));
      expect(named.every(({ contactId, id: one }) => contactId === null && !ids.includes(one))).toBe(true);
      expect(await h.ctx.db.select().from(emailContacts).where(eq(emailContacts.addressNormalized, address))).toEqual([]);
      await erase('address', address);
      await runPurgeBatch(h.ctx);
      const rest = await findPerson(h, [address]);
      expect(rest).toEqual([]);
    }
  }, 60_000);
});
