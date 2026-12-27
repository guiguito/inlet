import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailContacts, emailContactTags, emailDatabases, type EmailDatabaseRow } from '../../src/db/schema.js';
import { contactsWritten } from '../../src/services/email/contacts-transaction.js';
import { addressHash } from '../../src/services/email/suppressions.js';
import { emailPeople } from '../setup/email.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';

/** One change to many contacts (Email PRD EM-022, EM-024, 7.2). */
describe('email bulk actions', () => {
  let h: Harness;
  let projectId: string;
  let database: EmailDatabaseRow;
  let news: { id: string };
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${database.id}${path}`, body);
  const people = emailPeople(call as never);
  const bulk = async (body: Record<string, unknown>) => {
    const answer = await call('POST', '/contacts/bulk', body);
    if (answer.statusCode !== 200) throw new Error(`${answer.statusCode}: ${answer.body}`);
    return answer.json();
  };
  /** States the number, repeats it, and follows the cursor to the end. */
  const run = async (body: Record<string, unknown>) => {
    const { contacts } = await bulk(body);
    let answer = await bulk({ ...body, confirmContactCount: contacts });
    let requests = 1;
    for (; answer.nextCursor !== null; requests += 1) answer = await bulk({ ...body, confirmContactCount: contacts, cursor: answer.nextCursor });
    return { ...answer, requests };
  };
  const fill = async (n: number, tag = 'old') => {
    const rows = Array.from({ length: n }, (_, i) => ({ id: `${tag}_${String(i + 1).padStart(5, '0')}`, address: `${tag}${i + 1}@example.com` }));
    await h.ctx.db.insert(emailContacts).values(rows.map(({ id, address }) => ({ id, emailDatabaseId: database.id, address, addressNormalized: address, addressHash: addressHash(database, { key: address }), source: 'user' as const, createdAt: new Date(Date.now() - 3_600_000) })));
    await h.ctx.db.insert(emailContactTags).values(rows.map(({ id }) => ({ contactId: id, tag, tagNormalized: tag, emailDatabaseId: database.id })));
  };

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    projectId = await createProject(h, 'Shop');
    const { id } = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json();
    [database] = (await h.ctx.db.select().from(emailDatabases).where(eq(emailDatabases.id, id))) as [EmailDatabaseRow];
    news = await people.list({ name: 'News', doubleOptIn: true });
  });

  it('states the exact number first, changes nothing without it, and refuses another (EM-022)', async () => {
    await fill(3);
    const body = { filter: { tag: 'old' }, action: { do: 'add_tags', tags: ['New', 'new'] } };
    expect(await bulk(body)).toEqual({ contacts: 3, recipients: null, started: false, changed: 0, unchanged: 0, refused: 0, refusals: [], automaticMessagesHeld: 0, nextCursor: null });
    expect((await people.search({ tag: 'new' })).total).toBe(0);
    const refused = await call('POST', '/contacts/bulk', { ...body, confirmContactCount: 2 });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatchObject({ code: 'recipient_count_mismatch', details: [{ path: 'confirmContactCount', message: '3' }] });
    expect((await people.search({ tag: 'new' })).total).toBe(0);
    expect(await bulk({ ...body, confirmContactCount: 3 })).toMatchObject({ started: true, changed: 3, unchanged: 0, refused: 0, nextCursor: null });
    expect((await people.search({ tag: 'NEW' })).contacts[0].tags).toEqual(['New', 'old']);
    expect(await run(body)).toMatchObject({ changed: 0, unchanged: 3 });
    expect(await run({ filter: {}, action: { do: 'remove_tags', tags: ['old'] } })).toMatchObject({ contacts: 3, changed: 3 });
    expect((await people.activity()).filter((entry: { kind: string }) => entry.kind === 'contacts_bulk').map((entry: { details: unknown }) => entry.details)[2]).toEqual({ action: 'add_tags', contacts: 3, changed: 3, unchanged: 0, refused: 0, finished: true });
    expect(JSON.stringify(await people.activity())).not.toContain('@');
  });

  it('goes through all of them in batches, though what it changes leaves the filter, and can go on after a stop', async () => {
    await fill(1_203);
    const body = { filter: { tag: 'old' }, action: { do: 'remove_tags', tags: ['old'] }, confirmContactCount: 1_203 };
    const first = await bulk(body);
    expect(first).toMatchObject({ changed: 500 });
    // Left there, the run says so.
    expect((await people.activity())[0].details).toMatchObject({ contacts: 1_203, changed: 500, finished: false });
    // Created meanwhile: the number confirmed did not hold it.
    await people.upsert({ address: 'late@example.com', tags: { add: ['old'] } });
    const second = await bulk({ ...body, cursor: first.nextCursor });
    expect(second).toMatchObject({ changed: 1_000, nextCursor: expect.any(String) });
    // An answer that was lost and is asked again harms nothing: it goes on with those that are left.
    expect(await bulk({ ...body, cursor: first.nextCursor })).toMatchObject({ changed: 1_203, unchanged: 0, nextCursor: null });
    expect(await bulk({ ...body, cursor: second.nextCursor })).toMatchObject({ changed: 1_203, nextCursor: null });
    expect((await people.activity())[0].details).toMatchObject({ contacts: 1_203, changed: 1_203, finished: true });
    expect((await people.search({ tag: 'old' })).contacts.map((contact: { address: string }) => contact.address)).toEqual(['late@example.com']);
    // A cursor belongs to its request.
    for (const other of [{ ...body, action: { do: 'delete' } }, { ...body, filter: {} }, { ...body, confirmContactCount: 9 }]) expect(errorCode(await call('POST', '/contacts/bulk', { ...other, cursor: first.nextCursor }))).toBe('validation_failed');
  });

  it('never deletes more than was confirmed, however often a cursor is sent back', async () => {
    await fill(1_200);
    const body = { filter: { tag: 'old' }, action: { do: 'delete' }, confirmContactCount: 1_200 };
    const first = await bulk(body);
    // These were contacts already, and begin to match while it runs.
    await fill(900, 'new');
    await h.ctx.db.execute(sql`update email_contact_tags set tag = 'old', tag_normalized = 'old'`);
    for (let i = 0; i < 5; i += 1) await bulk({ ...body, cursor: first.nextCursor });
    expect((await people.search()).total).toBe(900);
    expect((await people.activity())[0].details).toMatchObject({ changed: 1_200, finished: true });
    // Nor does an old one begin again.
    expect(await bulk({ ...body, cursor: first.nextCursor })).toMatchObject({ changed: 1_200, nextCursor: null });
    expect((await people.search()).total).toBe(900);
  });

  it('goes on for who confirmed it and with what they confirmed, not after a change of the segment or the list', async () => {
    await fill(600);
    await fill(600, 'vip');
    const tagged = (tag: string) => ({ groups: [{ rules: [{ field: 'tag', operator: 'equals', value: tag }] }] });
    const segment = (await call('POST', '/segments', { name: 'S', definition: tagged('old') })).json();
    const body = { filter: { segment: segment.id }, action: { do: 'delete' }, confirmContactCount: 600 };
    const { nextCursor } = await bulk(body);
    const key = (await createCredential(h, projectId, 'secret')).secret;
    expect(errorCode(await withKey(h.app, key, 'POST', `/v1/email-databases/${database.id}/contacts/bulk`, { ...body, cursor: nextCursor }))).toBe('validation_failed');
    await call('PATCH', `/segments/${segment.id}`, { definition: tagged('vip') });
    expect(errorCode(await call('POST', '/contacts/bulk', { ...body, cursor: nextCursor }))).toBe('validation_failed');
    expect((await people.search({ tag: 'vip' })).total).toBe(600);
    // A new name is no change of whom it selects.
    await call('PATCH', `/segments/${segment.id}`, { name: 'Old', definition: tagged('old') });
    expect(await bulk({ ...body, cursor: nextCursor })).toMatchObject({ changed: 600, nextCursor: null });

    const tag = { filter: { tag: 'vip' }, action: { do: 'unsubscribe', list: 'news' }, confirmContactCount: 600 };
    const begun = await bulk(tag);
    await call('DELETE', `/lists/${news.id}?confirm=News`);
    await people.list({ name: 'News', doubleOptIn: false });
    expect(errorCode(await call('POST', '/contacts/bulk', { ...tag, cursor: begun.nextCursor }))).toBe('validation_failed');
  });

  it('says how far it went when a batch breaks off', async () => {
    await fill(5);
    await h.ctx.db.execute(sql`create function bulk_breaks() returns trigger language plpgsql as 'begin if new.contact_id = ''old_00004'' then raise exception ''broken''; end if; return new; end'`);
    await h.ctx.db.execute(sql`create trigger bulk_breaks before insert on email_contact_tags for each row execute function bulk_breaks()`);
    try {
      expect((await call('POST', '/contacts/bulk', { filter: {}, action: { do: 'add_tags', tags: ['x'] }, confirmContactCount: 5 })).statusCode).toBe(500);
    } finally {
      await h.ctx.db.execute(sql`drop trigger bulk_breaks on email_contact_tags`);
      await h.ctx.db.execute(sql`drop function bulk_breaks()`);
    }
    expect((await people.activity())[0].details).toMatchObject({ contacts: 5, changed: 3, finished: false });
  });

  it('subscribes with a stated consent, and never who left or is suppressed (EM-024, EM-032)', async () => {
    await fill(3);
    await people.upsert({ address: 'old2@example.com', subscriptions: [{ list: 'news', consent: 'Form' }] });
    await people.upsert({ address: 'old2@example.com', subscriptions: [{ list: 'news', state: 'unsubscribed' }] });
    await call('POST', '/suppressions', { address: 'old3@example.com' });
    const selection = { contactIds: ['old_00001', 'old_00002', 'old_00003', 'ctc_gone'] };
    expect(errorCode(await call('POST', '/contacts/bulk', { ...selection, action: { do: 'subscribe', list: 'news' } }))).toBe('validation_failed');
    const done = await run({ ...selection, action: { do: 'subscribe', list: 'news', consent: 'Paper form, 2026' } });
    expect(done).toMatchObject({ contacts: 3, changed: 1, refused: 2, refusals: [{ contactId: 'old_00002', code: 'contact_unsubscribed' }, { contactId: 'old_00003', code: 'recipient_suppressed' }] });
    expect((await people.find({ contactId: 'old_00001' }))).toMatchObject({ subscriptions: [{ listKey: 'news', state: 'subscribed', source: 'bulk' }], consent: [{ state: 'subscribed', source: 'bulk', placement: 'Paper form, 2026' }] });
    // A correction can be undone; what is recorded as the person's own act cannot.
    expect(await run({ ...selection, action: { do: 'take_off', list: news.id } })).toMatchObject({ changed: 1, unchanged: 2 });
    expect(await run({ contactIds: ['old_00001'], action: { do: 'subscribe', list: 'news', consent: 'Again' } })).toMatchObject({ changed: 1 });
    expect(await run({ contactIds: ['old_00001'], action: { do: 'unsubscribe', list: 'news' } })).toMatchObject({ changed: 1 });
    expect(await run({ contactIds: ['old_00001'], action: { do: 'subscribe', list: 'news', consent: 'Again' } })).toMatchObject({ refused: 1 });
    expect((await h.ctx.db.execute(sql`select 1 from email_messages`)).rows).toEqual([]);
  });

  it('counts whom it would ask to confirm at once after thousands of contacts were written in batches', { timeout: 60_000 }, async () => {
    // As on a table nobody has gathered statistics of yet: autovacuum takes a minute, and without them this count was stopped after 20 seconds.
    for (let batch = 0; batch < 3; batch += 1) {
      const contacts = Array.from({ length: 1_000 }, (_, i) => ({ address: `p${batch}-${i}@example.com`, tags: { add: ['new'] }, subscriptions: [{ list: 'news', consent: 'Form' }] }));
      expect((await call('POST', '/contacts/batch', { contacts })).json().counts).toMatchObject({ created: 1_000 });
    }
    await people.list({ name: 'More', doubleOptIn: true });
    const began = Date.now();
    for (const [list, recipients] of [['news', 0], ['more', 3_000]]) expect(await bulk({ filter: { tag: 'new' }, action: { do: 'subscribe', list }, sendConfirmations: true })).toMatchObject({ contacts: 3_000, recipients });
    expect(Date.now() - began).toBeLessThan(5_000);
  });

  it('changes no answer when the statistics cannot be renewed: what was asked for is written', async () => {
    const warned: string[] = [];
    const lost = { db: { execute: () => Promise.reject(new Error('Connection terminated unexpectedly')) }, log: { warn: (_: unknown, words: string) => warned.push(words) } };
    await expect(contactsWritten(lost as never, 100_000)).resolves.toBeUndefined();
    expect(warned).toHaveLength(1);
  });

  it('acts on a segment, and leaves asking for confirmations for later', async () => {
    await fill(2);
    await fill(1, 'vip');
    const segment = (await call('POST', '/segments', { name: 'VIP', definition: { groups: [{ rules: [{ field: 'tag', operator: 'equals', value: 'vip' }] }] } })).json();
    expect(errorCode(await call('POST', '/contacts/bulk', { filter: { segment: segment.id }, action: { do: 'add_tags', tags: ['x'] }, sendConfirmations: true }))).toBe('validation_failed');
    expect(await run({ filter: { segment: segment.id }, action: { do: 'add_tags', tags: ['x'] } })).toMatchObject({ contacts: 1, changed: 1 });
    expect((await people.search({ tag: 'x' })).total).toBe(1);
  });

  it.each([
    [{ action: { do: 'delete' } }],
    [{ contactIds: ['a'], filter: {}, action: { do: 'delete' } }],
    [{ filter: { tga: 'old' }, action: { do: 'delete' } }],
    [{ filter: { subscription: 'subscribed' }, action: { do: 'delete' } }],
    [{ filter: {}, action: { do: 'add_tags', tags: [] } }],
    [{ filter: {}, action: { do: 'drop' } }],
  ])('refuses %j', async (body) => {
    await fill(2);
    expect(errorCode(await call('POST', '/contacts/bulk', { ...body, confirmContactCount: 2 }))).toBe('validation_failed');
    expect((await people.search()).total).toBe(2);
  });

  it('deletes for an Admin or a key only, and what was left is remembered (EM-021, 7.2)', async () => {
    await fill(3);
    await people.upsert({ address: 'old1@example.com', subscriptions: [{ list: 'news', state: 'unsubscribed' }] });
    const invitation = await asAdmin(h, 'POST', `/v1/email-databases/${database.id}/invitations`, { role: 'creator' });
    await h.app.inject({ method: 'POST', url: `/v1/invitations/${invitation.json().token}/redeem`, payload: { email: 'c@example.com', password: 'a-long-enough-password' } });
    const cookie = await signIn(h.app, 'c@example.com', 'a-long-enough-password');
    const url = `/v1/email-databases/${database.id}/contacts/bulk`;
    const body = { filter: {}, action: { do: 'delete' }, confirmContactCount: 3 };
    expect((await h.app.inject({ method: 'POST', url, headers: { cookie }, payload: body })).statusCode).toBe(403);
    expect((await h.app.inject({ method: 'POST', url, headers: { cookie }, payload: { ...body, action: { do: 'add_tags', tags: ['x'] } } })).statusCode).toBe(200);
    const key = (await createCredential(h, projectId, 'secret')).secret;
    expect((await withKey(h.app, key, 'POST', url, body)).json()).toMatchObject({ changed: 3, nextCursor: null });
    expect((await people.search()).total).toBe(0);
    expect((await people.upsert({ address: 'old1@example.com' })).contact.subscriptions).toMatchObject([{ listKey: 'news', state: 'unsubscribed' }]);
  });
});
