import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { normalizeAddress } from '@inlet/shared/email';
import { emailConsentRecords, emailContacts, emailDatabases, emailListDaily, emailLists, emailMessages, emailOptOuts, emailSenders, emailSubscriptions, emailSuppressions, type EmailContactRow, type EmailDatabaseRow, type EmailListRow } from '../../src/db/schema.js';
import type { Proof } from '../../src/services/email/consent.js';
import { contactUpsertSchema, writeContact } from '../../src/services/email/contacts.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { leaveByLink, leaveEverything, personJoins, personLeaves, subscribe, subscriptionListeners, type SubscriptionChange } from '../../src/services/email/subscriptions.js';
import { addressHash, readRefusal, refusalsFor, refusalSql, suppressAddress, type Recipient } from '../../src/services/email/suppressions.js';
import { emailPeople } from '../setup/email.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';

/**
 * Lists, subscriptions, consent, suppressions and opt-outs (Email PRD EM-030 to EM-037, EM-043,
 * EM-050 to EM-057, EM-251), with the criteria of section 12 "Contacts and consent" and
 * "Suppression" that need no public page. What a person does on such a page is called here as the
 * page will call it.
 */
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const PERSON: Proof = { source: 'public_page', actor: { userId: null, credentialId: null }, placement: 'preferences', pageAddress: 'https://mail.example/e/p/secret?x=1' };

describe('consent', () => {
  let h: Harness;
  let key: string;
  let database: EmailDatabaseRow;
  let updates: EmailListRow;
  const at = (path: string) => `/v1/email-databases/${database.id}${path}`;
  const call = (method: Method, path: string, body?: unknown) => asAdmin(h, method, at(path), body);
  const people = emailPeople(call);

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    const projectId = await createProject(h, 'Shop');
    key = (await createCredential(h, projectId, 'secret')).secret;
    const { id } = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json();
    [database] = (await h.ctx.db.select().from(emailDatabases).where(eq(emailDatabases.id, id))) as [EmailDatabaseRow];
    [updates] = (await h.ctx.db.select().from(emailLists)) as [EmailListRow];
  });
  afterEach(() => {
    subscriptionListeners.length = 0;
  });

  const code = async (response: Promise<{ statusCode: number; body: string }>) => errorCode((await response) as never);
  const list = async (name: string, more: Record<string, unknown> = {}) => (await h.ctx.db.select().from(emailLists).where(eq(emailLists.id, (await people.list({ name, doubleOptIn: false, ...more })).id)))[0]!;
  const contactRow = async (address: string) => (await h.ctx.db.select().from(emailContacts).where(eq(emailContacts.addressNormalized, address)))[0]!;
  /** An act of the person, on their locked row, as a public page does it. */
  const act = <T>(contact: EmailContactRow, work: (tx: Parameters<typeof personJoins>[0], contact: EmailContactRow) => Promise<T>) =>
    contactTransaction(h.ctx, async (tx) => {
      const [row] = await tx.select().from(emailContacts).where(eq(emailContacts.id, contact.id)).for('update');
      return work(tx, row!);
    });
  const joins = (contact: EmailContactRow, to: EmailListRow) => act(contact, (tx, row) => personJoins(tx, { database, contact: row, list: to, proof: PERSON }));
  const leaves = (contact: EmailContactRow, from: EmailListRow) => act(contact, (tx, row) => personLeaves(tx, { database, contact: row, list: from, proof: PERSON }));
  const leavesAll = (contact: EmailContactRow) => act(contact, async (tx, row) => (await leaveEverything(tx, database, row, PERSON)).ended);
  const hashOf = (address: string) => addressHash(database, normalizeAddress(address)!);
  const states = async (address: string) => Object.fromEntries((await people.find({ address })).subscriptions.map((row: { listKey: string; state: string }) => [row.listKey, row.state]));
  const suppress = (address: string, reason: 'hard_bounce' | 'complaint' | 'manual', more: Partial<Parameters<typeof suppressAddress>[2]> = {}) =>
    contactTransaction(h.ctx, (tx) => suppressAddress(tx, database, { address: normalizeAddress(address)!, reason, source: reason === 'hard_bounce' ? 'bounce' : reason === 'complaint' ? 'complaint' : 'user', ...more }));
  const receives = async (address: string, to: Partial<Recipient> = {}) => {
    const contact = await contactRow(address);
    const [refusal] = await refusalsFor(h.ctx.db, database, [{ contactId: contact?.id ?? null, addressNormalized: address, stream: 'marketing', critical: false, listId: updates.id, ...to }]);
    return refusal === null ? 'yes' : refusal!.reason === 'suppressed' ? refusal!.suppression : refusal!.reason;
  };

  describe('lists (EM-030, EM-036, EM-037)', () => {
    it('creates one with its words in each language, a key made from its name, private with double opt-in', async () => {
      const [sender] = await h.ctx.db.select().from(emailSenders);
      const created = await call('POST', '/lists', { name: 'Café & Récits', translations: { 'pt-br': { name: 'Histórias' } }, senderId: sender!.id, alsoSubscribeTo: ['product-updates'] });
      expect(created.statusCode, created.body).toBe(201);
      expect(created.json()).toMatchObject({ id: expect.stringMatching(/^lst_/), key: 'cafe-recits', name: 'Café & Récits', description: '', translations: { 'pt-BR': { name: 'Histórias', description: '' } }, senderId: sender!.id, public: false, doubleOptIn: true, alsoSubscribeTo: [updates.id], counts: { subscribed: 0, pending: 0, unsubscribed: 0 } });
      expect((await people.list({ name: 'Cafe recits' })).key).toBe('cafe-recits-2');
      expect((await people.list({ name: '日本' })).key).toBe('list');
      expect((await people.lists()).map((row: { key: string }) => row.key)).toEqual(['product-updates', 'cafe-recits', 'cafe-recits-2', 'list']);
    });

    it.each([
      [{ name: 'x', key: 'product-updates' }, 'name_conflict'],
      [{ name: 'x', key: 'Not a key' }, 'validation_failed'],
      [{ name: ' ' }, 'validation_failed'],
      [{ name: 'x', senderId: 'snd_nope' }, 'validation_failed'],
      [{ name: 'x', alsoSubscribeTo: ['nope'] }, 'validation_failed'],
      [{ name: 'x', translations: { en: { name: 'y' } } }, 'validation_failed'],
      [{ name: 'x', translations: { nope_: { name: 'y' } } }, 'validation_failed'],
    ])('refuses %j', async (body, expected) => {
      expect(await code(call('POST', '/lists', body))).toBe(expected);
    });

    it('keeps words that PostgreSQL would refuse, without what it refuses', async () => {
      expect(await people.list({ name: 'News', translations: { fr: { name: 'Nou\u0000velles \ud800' } } })).toMatchObject({ translations: { fr: { name: 'Nouvelles \ufffd' } } });
    });

    it('stops at the lists a database may hold, two at once included (EM-007)', async () => {
      const { emailListsMax } = h.ctx.env.limits;
      h.ctx.env.limits.emailListsMax = 2;
      try {
        const both = await Promise.all([call('POST', '/lists', { name: 'a' }), call('POST', '/lists', { name: 'b' })]);
        expect(both.map((response) => response.statusCode).sort()).toEqual([201, 409]);
        expect(both.map((response) => response.body).join()).toContain('email_limit_reached');
      } finally {
        h.ctx.env.limits.emailListsMax = emailListsMax;
      }
    });

    it('changes what is sent, and refuses itself among the lists it brings', async () => {
      expect((await call('PATCH', `/lists/${updates.id}`, { public: false, description: 'News of the harbour' })).json()).toMatchObject({ name: 'Product updates', public: false, description: 'News of the harbour', key: 'product-updates' });
      expect(await code(call('PATCH', `/lists/${updates.id}`, { alsoSubscribeTo: [updates.id] }))).toBe('validation_failed');
      expect(await code(call('PATCH', `/lists/${updates.id}`, {}))).toBe('validation_failed');
    });

    it('deletes one by its exact name, with its subscriptions and what named it, and not while a sending uses it', async () => {
      const beta = await list('Beta', { alsoSubscribeTo: ['product-updates'] });
      await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'product-updates', consent: 'Checkout' }] });
      expect(await code(call('DELETE', `/lists/${updates.id}?confirm=product%20updates`))).toBe('confirmation_mismatch');
      const id = 'msg_staged';
      await h.ctx.db.insert(emailMessages).values({ id, emailDatabaseId: database.id, address: 'ada@example.com', addressNormalized: 'ada@example.com', recipientDomain: 'example.com', sendingKind: 'campaign', sendingId: 'cmp_1', stream: 'marketing', listId: updates.id, senderDomain: 'test.inlet', priority: 3, state: 'pending' });
      expect((await call('GET', `/lists/${updates.id}`)).json()).toMatchObject({ usedBy: 1, counts: { subscribed: 1 } });
      expect(await code(call('DELETE', `/lists/${updates.id}?confirm=Product%20updates`))).toBe('list_in_use');
      await h.ctx.db.update(emailMessages).set({ state: 'canceled' }).where(eq(emailMessages.id, id));
      expect((await call('DELETE', `/lists/${updates.id}?confirm=Product%20updates`)).statusCode).toBe(200);
      expect((await call('GET', `/lists/${beta.id}`)).json().alsoSubscribeTo).toEqual([]);
      const contact = await people.find({ address: 'ada@example.com' });
      expect(contact.subscriptions).toEqual([]);
      // The proof outlives the list, and a link sent under it still answers.
      expect(contact.consent).toHaveLength(1);
      const row = await contactRow('ada@example.com');
      await contactTransaction(h.ctx, (tx) => leaveByLink(tx, database, { contactId: row.id, addressHash: row.addressHash, listId: updates.id }, PERSON));
      expect((await people.activity())[0]).toMatchObject({ kind: 'list_deleted', subjectId: updates.id, details: { name: 'Product updates', subscribed: 1 } });
    });
  });

  describe('subscribing by request (EM-031 to EM-034)', () => {
    it('awaits a confirmation on a double opt-in list, unless the request says where consent was confirmed', async () => {
      const pending = await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'product-updates' }] });
      expect(pending.subscriptions).toEqual([{ listId: updates.id, listKey: 'product-updates', state: 'pending' }]);
      expect(await receives('ada@example.com')).toBe('not_subscribed');
      const confirmed = await people.subscribe(updates.id, { address: 'ADA@example.com', consent: 'Ticked at checkout, address confirmed by link' });
      expect(confirmed).toMatchObject({ state: 'subscribed' });
      expect(await receives('ada@example.com')).toBe('yes');
      const { consent } = await people.find({ address: 'ada@example.com' });
      expect(consent.map((record: { state: string; placement: string | null }) => [record.state, record.placement])).toEqual([['subscribed', 'Ticked at checkout, address confirmed by link'], ['pending', null]]);
      // Said again, nothing changes and nothing is recorded.
      await people.subscribe(updates.id, { address: 'ada@example.com' });
      expect((await people.find({ address: 'ada@example.com' })).consent).toHaveLength(2);
      const single = await list('Single');
      expect((await people.subscribe(single.id, { address: 'ada@example.com' })).state).toBe('subscribed');
      expect(await code(call('POST', `/lists/${single.id}/subscriptions`, { address: 'nobody@example.com' }))).toBe('not_found');
      expect(await code(call('POST', `/lists/${single.id}/subscriptions`, { address: 'a@example.com', userId: 'u' }))).toBe('validation_failed');
    });

    it('an upsert, a batch and a key each fail to resubscribe a person who left; the person can', async () => {
      const news = await list('News');
      await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'news' }] });
      const ada = await contactRow('ada@example.com');
      await leaves(ada, news);
      const refused = await call('POST', '/contacts', { address: 'ada@example.com', firstName: 'Changed', subscriptions: [{ list: 'news', consent: 'We are sure' }] });
      expect(errorCode(refused)).toBe('contact_unsubscribed');
      // A single request is all or nothing.
      expect((await people.find({ address: 'ada@example.com' })).firstName).toBeNull();
      const batch = await people.batch([{ address: 'ada@example.com', firstName: 'Ada', subscriptions: [{ list: 'news', consent: 'Old tool' }, { list: 'nope' }] }]);
      expect(batch.results[0]).toMatchObject({ outcome: 'updated', subscriptions: [{ listKey: 'news', state: 'unsubscribed', error: { code: 'contact_unsubscribed' } }, { state: null, error: { code: 'not_found' } }] });
      expect((await people.find({ address: 'ada@example.com' })).firstName).toBe('Ada');
      expect(errorCode(await withKey(h.app, key, 'POST', at(`/lists/${news.id}/subscriptions`), { address: 'ada@example.com', consent: 'x' }))).toBe('contact_unsubscribed');
      // Asking them again changes nothing until they confirm.
      expect((await people.subscribe(news.id, { address: 'ada@example.com', askAgain: true })).state).toBe('unsubscribed');
      expect(await receives('ada@example.com', { listId: news.id })).toBe('not_subscribed');
      await joins(ada, news);
      expect(await receives('ada@example.com', { listId: news.id })).toBe('yes');
      expect((await people.subscribe(news.id, { address: 'ada@example.com', state: 'removed' })).state).toBeNull();
      expect((await people.subscribe(news.id, { address: 'ada@example.com' })).state).toBe('subscribed');
    });

    it('a batch puts nobody on a double opt-in list without a stated consent, and writes the contact all the same', async () => {
      const { results } = await people.batch([
        { address: 'a@example.com', subscriptions: [{ list: 'product-updates' }] },
        { address: 'b@example.com', subscriptions: [{ list: 'product-updates', consent: 'Old newsletter, confirmed in 2024' }] },
      ]);
      expect(results.map((item: { outcome: string }) => item.outcome)).toEqual(['created', 'created']);
      expect(results[0].subscriptions[0]).toMatchObject({ state: null, error: { code: 'validation_failed' } });
      expect(results[1].subscriptions[0].state).toBe('subscribed');
      expect(await states('a@example.com')).toEqual({});
    });

    it('tells a person who left from one the team took off, who can be put back', async () => {
      const news = await list('News');
      await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'news' }] });
      expect((await people.subscribe(news.id, { address: 'ada@example.com', state: 'removed' })).state).toBeNull();
      expect(await h.ctx.db.select().from(emailOptOuts)).toEqual([]);
      await people.subscribe(news.id, { address: 'ada@example.com' });
      expect((await people.subscribe(news.id, { address: 'ada@example.com', state: 'unsubscribed' })).state).toBe('unsubscribed');
      // Taking off someone who left hides nothing: they have left.
      expect((await people.subscribe(news.id, { address: 'ada@example.com', state: 'removed' })).state).toBe('unsubscribed');
      const { consent } = await people.find({ address: 'ada@example.com' });
      expect(consent.map((record: { state: string }) => record.state)).toEqual(['unsubscribed', 'subscribed', 'removed', 'subscribed']);
      const [day] = await h.ctx.db.select().from(emailListDaily).where(eq(emailListDaily.listId, news.id));
      expect(day).toMatchObject({ subscribed: 2, removed: 1, unsubscribed: 1 });
    });

    it('records the wording, the page without its query, and never who asked over the network', async () => {
      await people.upsert({ address: 'ada@example.com' });
      const ada = await contactRow('ada@example.com');
      const requestedAt = new Date('2026-12-01T10:00:00Z');
      await act(ada, (tx, contact) => personJoins(tx, { database, contact, list: updates, proof: { ...PERSON, wording: 'Send me news', wordingVersion: '3', language: 'fr', requestedAt } }));
      const [record] = await h.ctx.db.select().from(emailConsentRecords);
      expect(record).toMatchObject({ state: 'subscribed', source: 'public_page', placement: 'preferences', wording: 'Send me news', wordingVersion: '3', language: 'fr', pageAddress: 'https://mail.example/e/p/secret', requestedAt, actorUserId: null, actorCredentialId: null });
      expect(Object.keys(record!).filter((column) => /ip|agent|network/i.test(column))).toEqual([]);
    });

    it('tells the listeners once per change, with the key that caused it and whether many were written', async () => {
      const seen: SubscriptionChange[] = [];
      subscriptionListeners.push(async (_tx, change) => void seen.push(change));
      const beta = await list('Beta');
      const news = await list('News', { alsoSubscribeTo: [beta.id] });
      await withKey(h.app, key, 'POST', at('/contacts'), { address: 'ada@example.com', subscriptions: [{ list: 'news' }] });
      await withKey(h.app, key, 'POST', at('/contacts'), { address: 'ada@example.com', subscriptions: [{ list: 'news' }] });
      await people.batch([{ address: 'bob@example.com', subscriptions: [{ list: 'beta' }] }]);
      expect(seen.map((change) => [change.contact.address, change.list.key, change.from, change.to, change.viaListId, change.many, change.proof.actor.credentialId !== null])).toEqual([
        ['ada@example.com', 'news', null, 'subscribed', null, false, true],
        ['ada@example.com', 'beta', null, 'subscribed', news.id, false, true],
        ['bob@example.com', 'beta', null, 'subscribed', null, true, false],
      ]);
    });
  });

  describe('"Also subscribe to" (EM-036)', () => {
    it('joins the lists named when the subscription is confirmed, not those the person left, and no further ones', async () => {
      const third = await list('Third');
      const second = await list('Second', { alsoSubscribeTo: [third.id] });
      const left = await list('Left');
      await call('PATCH', `/lists/${updates.id}`, { alsoSubscribeTo: [second.id, left.id] });
      [updates] = (await h.ctx.db.select().from(emailLists).where(eq(emailLists.id, updates.id))) as [EmailListRow];
      await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'left' }, { list: 'product-updates' }] });
      const ada = await contactRow('ada@example.com');
      await leaves(ada, left);
      expect(await states('ada@example.com')).toEqual({ left: 'unsubscribed', 'product-updates': 'pending' });
      await joins(ada, updates);
      expect(await states('ada@example.com')).toEqual({ left: 'unsubscribed', 'product-updates': 'subscribed', second: 'subscribed' });
      const { consent } = await people.find({ address: 'ada@example.com' });
      expect(consent[0]).toMatchObject({ listId: second.id, viaListId: updates.id, state: 'subscribed' });
      await leaves(ada, updates);
      expect(await states('ada@example.com')).toMatchObject({ second: 'subscribed' });
    });

    it('does not confirm a double opt-in list through one that asks nothing', async () => {
      await list('Open', { alsoSubscribeTo: ['product-updates'] });
      await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'open' }] });
      expect(await states('ada@example.com')).toEqual({ open: 'subscribed', 'product-updates': 'pending' });
      await people.batch([{ address: 'bob@example.com', subscriptions: [{ list: 'open' }] }, { address: 'cy@example.com', subscriptions: [{ list: 'open', consent: 'Confirmed in the old tool' }] }]);
      expect(await states('bob@example.com')).toEqual({ open: 'subscribed' });
      expect(await states('cy@example.com')).toEqual({ open: 'subscribed', 'product-updates': 'subscribed' });
    });
  });

  describe('leaving (EM-042, EM-043, EM-057)', () => {
    it('a person who left one list, is deleted, written again and subscribed by a key is not subscribed; their old unsubscribe link still works', async () => {
      const news = await list('News');
      const beta = await list('Beta');
      await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'news' }, { list: 'beta' }] });
      const first = await contactRow('ada@example.com');
      await leaves(first, news);
      await call('DELETE', `/contacts/${first.id}`);
      expect((await people.batch([{ address: 'Ada@Example.com', subscriptions: [{ list: 'news', consent: 'Import' }] }])).results[0]).toMatchObject({ outcome: 'created', subscriptions: [{ state: 'unsubscribed', error: { code: 'contact_unsubscribed' } }] });
      expect(errorCode(await withKey(h.app, key, 'POST', at(`/lists/${news.id}/subscriptions`), { address: 'ada@example.com' }))).toBe('contact_unsubscribed');
      expect(await states('ada@example.com')).toEqual({ news: 'unsubscribed' });
      await people.subscribe(beta.id, { address: 'ada@example.com' });
      const found = await contactTransaction(h.ctx, (tx) => leaveByLink(tx, database, { contactId: first.id, addressHash: first.addressHash, listId: beta.id }, { ...PERSON, source: 'mail_client' }));
      expect(found).toMatchObject({ contacts: [{ address: 'Ada@example.com' }], left: true });
      expect(await states('ada@example.com')).toEqual({ news: 'unsubscribed', beta: 'unsubscribed' });
    });

    it('remembers a link followed when nobody holds the address, and acts on one whose address has changed', async () => {
      const news = await list('News');
      await contactTransaction(h.ctx, (tx) => leaveByLink(tx, database, { contactId: 'ctc_gone', addressHash: hashOf('gone@example.com'), listId: news.id }, PERSON));
      expect((await people.batch([{ address: 'gone@example.com', subscriptions: [{ list: 'news' }] }])).results[0].subscriptions[0].error.code).toBe('contact_unsubscribed');
      const { contact } = await people.upsert({ address: 'old@example.com', subscriptions: [{ list: 'news' }] });
      await call('PATCH', `/contacts/${contact.id}`, { address: 'new@example.com' });
      expect(await states('new@example.com')).toEqual({ news: 'subscribed' });
      await contactTransaction(h.ctx, (tx) => leaveByLink(tx, database, { contactId: 'ctc_other', addressHash: hashOf('old@example.com'), listId: null }, PERSON));
      expect(await states('new@example.com')).toEqual({ news: 'unsubscribed' });
      expect((await people.find({ address: 'new@example.com' })).suppression).toBe('unsubscribed_all');
    });

    it('leaves alone the person who had an address before the one who has it now', async () => {
      const news = await list('News');
      const { contact: first } = await people.upsert({ address: 'shared@example.com', subscriptions: [{ list: 'news' }] });
      const old = await contactRow('shared@example.com');
      await call('PATCH', `/contacts/${first.id}`, { address: 'first@example.com' });
      const { contact: second } = await people.upsert({ address: 'shared@example.com', subscriptions: [{ list: 'news' }] });
      await contactTransaction(h.ctx, (tx) => leaveByLink(tx, database, { contactId: second.id, addressHash: old.addressHash, listId: null }, PERSON));
      await suppress('shared@example.com', 'complaint');
      expect(await people.find({ address: 'first@example.com' })).toMatchObject({ suppression: null, subscriptions: [{ state: 'subscribed' }] });
      expect((await people.find({ address: 'shared@example.com' })).suppression).toBe('complaint');
      // A link the first received at that address acts on both: it is theirs by its ID.
      await contactTransaction(h.ctx, (tx) => leaveByLink(tx, database, { contactId: first.id, addressHash: old.addressHash, listId: news.id }, PERSON));
      expect(await states('first@example.com')).toEqual({ news: 'unsubscribed' });
    });

    it('after leaving everything and rejoining one list, a person receives that list alone', async () => {
      const beta = await list('Beta');
      const extra = await list('Extra');
      const news = await list('News', { alsoSubscribeTo: [beta.id, extra.id] });
      await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'beta' }, { list: 'product-updates', consent: 'x' }] });
      const ada = await contactRow('ada@example.com');
      expect((await leavesAll(ada)).sort()).toEqual([beta.id, updates.id].sort());
      expect(await receives('ada@example.com', { stream: 'service' })).toBe('unsubscribed_all');
      expect(await receives('ada@example.com', { stream: 'transactional' })).toBe('yes');
      // A list they never were on is closed to a key as well.
      expect(await code(call('POST', `/lists/${news.id}/subscriptions`, { address: 'ada@example.com', consent: 'x' }))).toBe('contact_unsubscribed');
      expect((await people.subscribe(news.id, { address: 'ada@example.com', askAgain: true })).state).toBe('pending');
      expect(await receives('ada@example.com', { listId: news.id })).toBe('unsubscribed_all');
      await joins(ada, news);
      expect(await states('ada@example.com')).toEqual({ beta: 'unsubscribed', news: 'subscribed', 'product-updates': 'unsubscribed' });
      expect([await receives('ada@example.com', { listId: news.id }), await receives('ada@example.com', { listId: beta.id }), await receives('ada@example.com', { listId: extra.id })]).toEqual(['yes', 'not_subscribed', 'not_subscribed']);
      expect((await people.find({ address: 'ada@example.com' })).suppression).toBeNull();
    });

    it('typing the address of a person who left into a form with single opt-in subscribes nobody', async () => {
      const news = await list('News');
      await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'news' }] });
      const ada = await contactRow('ada@example.com');
      await leaves(ada, news);
      const state = await act(ada, (tx, contact) => subscribe(tx, { database, contact, list: news, proof: PERSON, askAgain: true }));
      expect([state, await receives('ada@example.com', { listId: news.id })]).toEqual(['unsubscribed', 'not_subscribed']);
    });

    it('a manual record that a person left everything ends their subscriptions, and only they return', async () => {
      await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'product-updates', consent: 'x' }] });
      expect((await call('POST', '/suppressions', { address: 'ada@example.com', reason: 'unsubscribed_all', note: 'Wrote to support' })).json()).toEqual({ added: true, inForce: 'unsubscribed_all' });
      expect(await states('ada@example.com')).toEqual({ 'product-updates': 'unsubscribed' });
      expect((await people.find({ address: 'ada@example.com' })).suppressions).toEqual([expect.objectContaining({ reason: 'unsubscribed_all', note: 'Wrote to support', source: 'user' })]);
      expect(await code(call('POST', '/suppressions/remove', { address: 'ada@example.com', reason: 'unsubscribed_all', confirm: 'ada@example.com' }))).toBe('contact_unsubscribed');
    });

    it('that record at an address the person had before ends their subscriptions too, so rejoining one list brings no other back', async () => {
      const news = await list('News');
      const beta = await list('Beta');
      const { contact } = await people.upsert({ address: 'old@example.com', subscriptions: [{ list: 'news' }, { list: 'beta' }] });
      await call('PATCH', `/contacts/${contact.id}`, { address: 'new@example.com' });
      expect((await call('POST', '/suppressions', { address: 'old@example.com', reason: 'unsubscribed_all' })).json()).toEqual({ added: true, inForce: 'unsubscribed_all' });
      expect(await states('new@example.com')).toEqual({ news: 'unsubscribed', beta: 'unsubscribed' });
      await joins(await contactRow('new@example.com'), news);
      expect([await receives('new@example.com', { listId: news.id }), await receives('new@example.com', { listId: beta.id })]).toEqual(['yes', 'not_subscribed']);
    });

    it('undoing an unsubscribe gives back that list and joins no other (EM-040, EM-044)', async () => {
      const news = await list('News');
      await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'news' }] });
      const ada = await contactRow('ada@example.com');
      // Added since: it concerns new subscribers alone.
      await list('Partners');
      await call('PATCH', `/lists/${news.id}`, { alsoSubscribeTo: ['partners'] });
      await leaves(ada, news);
      const [now] = await h.ctx.db.select().from(emailLists).where(eq(emailLists.id, news.id));
      await act(ada, (tx, contact) => personJoins(tx, { database, contact, list: now!, proof: PERSON, alone: true }));
      expect(await states('ada@example.com')).toEqual({ news: 'subscribed' });
    });
  });

  describe('changing address (EM-023)', () => {
    it('does not escape a complaint, a manual suppression or an opt-out, and escapes a hard bounce', async () => {
      const news = await list('News');
      const { contact } = await people.upsert({ address: 'old@example.com', subscriptions: [{ list: 'news' }] });
      await leaves(await contactRow('old@example.com'), news);
      await suppress('old@example.com', 'complaint');
      await suppress('old@example.com', 'manual', { note: 'Asked by phone' });
      await suppress('old@example.com', 'hard_bounce');
      await call('PATCH', `/contacts/${contact.id}`, { address: 'new@example.com' });
      const moved = await people.find({ address: 'new@example.com' });
      expect(moved.suppressions.map((row: { reason: string; note: string | null }) => [row.reason, row.note])).toEqual([['complaint', null], ['manual', 'Asked by phone']]);
      expect(await receives('new@example.com', { stream: 'transactional' })).toBe('complaint');
      expect(await code(call('POST', `/lists/${news.id}/subscriptions`, { address: 'new@example.com', askAgain: true }))).toBe('recipient_suppressed');
      // The old address keeps its own.
      expect((await people.suppressions({ search: 'old@' })).total).toBe(3);
      // A complaint that arrives later, for a message sent to the old address, follows too.
      const { contact: bob } = await people.upsert({ address: 'bob@example.com' });
      await call('PATCH', `/contacts/${bob.id}`, { address: 'bob@new.example' });
      await suppress('bob@example.com', 'hard_bounce');
      expect(await receives('bob@new.example', { stream: 'transactional' })).toBe('yes');
      await suppress('bob@example.com', 'complaint');
      expect(await receives('bob@new.example', { stream: 'transactional' })).toBe('complaint');
    });

    it('returns double opt-in lists to pending and moves the others, and takes back what the new address had left', async () => {
      const news = await list('News');
      const beta = await list('Beta');
      await people.upsert({ address: 'new@example.com', subscriptions: [{ list: 'beta' }] });
      const before = await contactRow('new@example.com');
      await leaves(before, beta);
      await call('DELETE', `/contacts/${before.id}`);
      const { contact } = await people.upsert({ address: 'old@example.com', subscriptions: [{ list: 'product-updates', consent: 'x' }, { list: 'news' }, { list: 'beta' }] });
      await h.ctx.db.execute(sql`insert into email_confirmations (contact_id, list_id, secret_hash, expires_at, source) values (${contact.id}, ${news.id}, 's', now() + interval '1 day', 'user')`);
      await call('PATCH', `/contacts/${contact.id}`, { address: 'new@example.com' });
      expect(await states('new@example.com')).toEqual({ 'product-updates': 'pending', news: 'subscribed', beta: 'unsubscribed' });
      // A link sent to the old address confirms nothing for the new one.
      expect((await h.ctx.db.execute(sql`select 1 from email_confirmations where secret_hash = 's'`)).rows).toEqual([]);
      // It is asked by a message of its own.
      expect((await h.ctx.db.select().from(emailMessages)).map(({ address, sendingKind, listId }) => [address, sendingKind, listId])).toEqual([['new@example.com', 'confirmation', updates.id]]);
    });

    it('puts back in force a suppression the new address had been relieved of', async () => {
      await suppress('new@example.com', 'manual', { messageId: 'msg_1' });
      await call('POST', '/suppressions/remove', { address: 'new@example.com', reason: 'manual' });
      const { contact } = await people.upsert({ address: 'old@example.com' });
      await suppress('old@example.com', 'manual', { messageId: 'msg_2' });
      await call('PATCH', `/contacts/${contact.id}`, { address: 'new@example.com' });
      expect((await people.find({ address: 'new@example.com' })).suppression).toBe('manual');
      // With what is known of the new one, and nothing left of the one that was lifted.
      expect((await h.ctx.db.select().from(emailSuppressions).where(eq(emailSuppressions.addressNormalized, 'new@example.com')))[0]).toMatchObject({ messageId: 'msg_2', liftedAt: null, liftedByUserId: null });
    });
  });

  describe('suppressions (EM-050 to EM-057)', () => {
    it('stops what the table of EM-051 says, the strongest reason first', async () => {
      const table = { hard_bounce: ['hard_bounce', 'hard_bounce', 'hard_bounce', 'hard_bounce'], complaint: ['complaint', 'complaint', 'complaint', 'yes'], manual: ['manual', 'manual', 'manual', 'yes'], unsubscribed_all: ['unsubscribed_all', 'unsubscribed_all', 'yes', 'yes'] };
      for (const [reason, expected] of Object.entries(table)) {
        const address = `${reason}@example.com`;
        await people.upsert({ address, subscriptions: [{ list: 'product-updates', consent: 'x' }] });
        if (reason === 'unsubscribed_all') await leavesAll(await contactRow(address));
        else await suppress(address, reason as 'manual');
        const answers = [];
        for (const to of [{}, { stream: 'service' }, { stream: 'transactional' }, { stream: 'transactional', critical: true }] as Partial<Recipient>[]) answers.push(await receives(address, to));
        expect(answers, reason).toEqual(expected);
      }
      await suppress('manual@example.com', 'complaint');
      expect(await receives('manual@example.com')).toBe('complaint');
      // Critical means something for a transactional message only.
      expect(await receives('manual@example.com', { stream: 'service', critical: true })).toBe('complaint');
    });

    it('a hard bounce of a transactional message stops the next newsletter, whoever the address is', async () => {
      await suppress('stranger@example.com', 'hard_bounce', { messageId: 'msg_1', connectionId: 'ecn_1' });
      expect(await receives('stranger@example.com', { stream: 'transactional' })).toBe('hard_bounce');
      const answer = await people.batch([{ address: 'stranger@example.com', subscriptions: [{ list: 'product-updates', consent: 'x' }] }]);
      expect(answer.results[0].subscriptions[0].error.code).toBe('recipient_suppressed');
      expect((await people.find({ address: 'stranger@example.com' })).suppressions[0]).toMatchObject({ reason: 'hard_bounce', source: 'bounce' });
    });

    it('answers for many at once as for one, in SQL as in a list of messages', async () => {
      const addresses = ['ok', 'left', 'paused', 'bounced', 'never'].map((name) => `${name}@example.com`);
      for (const address of addresses) await people.upsert({ address, ...(address.startsWith('never') ? {} : { subscriptions: [{ list: 'product-updates', consent: 'x' }] }) });
      await leaves(await contactRow('left@example.com'), updates);
      await h.ctx.db.update(emailContacts).set({ marketingPausedUntil: new Date(Date.now() + 60_000) }).where(eq(emailContacts.addressNormalized, 'paused@example.com'));
      await suppress('bounced@example.com', 'hard_bounce');
      const contacts = await Promise.all(addresses.map(contactRow));
      const recipients: Recipient[] = [
        ...contacts.map((contact) => ({ contactId: contact.id, addressNormalized: contact.addressNormalized, stream: 'marketing' as const, critical: false, listId: updates.id })),
        { contactId: 'ctc_gone', addressNormalized: 'gone@example.com', stream: 'marketing', critical: false, listId: updates.id },
        { contactId: null, addressNormalized: 'stranger@example.com', stream: 'transactional', critical: false, listId: null },
        { contactId: null, addressNormalized: null, stream: 'transactional', critical: true, listId: null },
        { contactId: contacts[2]!.id, addressNormalized: null, stream: 'service', critical: false, listId: null },
      ];
      const expected = [null, { reason: 'not_subscribed' }, { reason: 'marketing_paused' }, { reason: 'suppressed', suppression: 'hard_bounce' }, { reason: 'not_subscribed' }];
      expect(await refusalsFor(h.ctx.db, database, recipients)).toEqual([...expected, { reason: 'contact_deleted' }, null, { reason: 'contact_deleted' }, null]);
      const all = await h.ctx.db.execute<{ address: string; refusal: string | null }>(sql`
        select c.address, ${refusalSql({ databaseId: database.id, addressHash: sql`c.address_hash`, contactId: sql`c.id`, pausedUntil: sql`c.marketing_paused_until`, stream: sql`'marketing'`, critical: sql`false`, listId: sql`${updates.id}` })} as refusal
        from email_contacts c where c.email_database_id = ${database.id}`);
      expect(new Map(all.rows.map((row) => [row.address, readRefusal(row.refusal)]))).toEqual(new Map(addresses.map((address, index) => [address, expected[index]])));
      expect(await refusalsFor(h.ctx.db, database, [])).toEqual([]);
    });

    it('lifts one reason at a time, by an Admin, and a bounce or a complaint with the address repeated', async () => {
      await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'product-updates', consent: 'x' }] });
      await suppress('ada@example.com', 'complaint');
      await call('POST', '/suppressions', { address: 'ada@example.com', note: 'By hand' });
      expect((await call('POST', '/suppressions', { address: 'Ada@example.com' })).json()).toEqual({ added: false, inForce: 'complaint' });
      const page = await people.suppressions();
      expect(page.total).toBe(2);
      expect(page.suppressions.map((row: { reason: string; inForce: boolean; note: string | null }) => [row.reason, row.inForce, row.note]).sort()).toEqual([['complaint', true, null], ['manual', false, 'By hand']]);
      expect(await code(call('POST', '/suppressions/remove', { address: 'ada@example.com', reason: 'complaint' }))).toBe('confirmation_mismatch');
      expect(await code(call('POST', '/suppressions/remove', { address: 'ada@example.com', reason: 'complaint', confirm: 'bob@example.com' }))).toBe('confirmation_mismatch');
      expect((await call('POST', '/suppressions/remove', { address: 'ada@example.com', reason: 'complaint', confirm: 'ADA@example.com' })).json()).toEqual({ inForce: 'manual', removedAtProvider: [] });
      expect((await call('POST', '/suppressions/remove', { address: 'ada@example.com', reason: 'manual' })).json()).toEqual({ inForce: null, removedAtProvider: [] });
      expect(await code(call('POST', '/suppressions/remove', { address: 'ada@example.com', reason: 'manual' }))).toBe('not_found');
      // It changed no subscription, and nothing stops the address any more.
      expect(await receives('ada@example.com')).toBe('yes');
      const activity = await people.activity();
      expect(activity.map((entry: { kind: string; details: object }) => [entry.kind, entry.details])).toEqual([['suppression_lifted', { reason: 'manual' }], ['suppression_lifted', { reason: 'complaint' }]]);
      expect(JSON.stringify(activity)).not.toContain('ada@');
    });

    it('does not bring back a lifted entry from a provider’s older list, and does from a newer one (EM-236)', async () => {
      await suppress('ada@example.com', 'hard_bounce');
      await call('POST', '/suppressions/remove', { address: 'ada@example.com', reason: 'hard_bounce', confirm: 'ada@example.com' });
      expect(await suppress('ada@example.com', 'hard_bounce', { source: 'provider', enteredAt: new Date(Date.now() - 60_000) })).toBe(false);
      expect((await people.suppressions()).total).toBe(0);
      expect(await suppress('ada@example.com', 'hard_bounce', { source: 'provider', enteredAt: new Date(Date.now() + 60_000) })).toBe(true);
      expect((await people.suppressions()).suppressions).toEqual([expect.objectContaining({ reason: 'hard_bounce', source: 'provider' })]);
    });

    it('does not bring it back either on the address the contact has since taken', async () => {
      const { contact } = await people.upsert({ address: 'old@example.com' });
      await suppress('old@example.com', 'complaint');
      const lift = (address: string) => call('POST', '/suppressions/remove', { address, reason: 'complaint', confirm: address });
      const daily = () => suppress('old@example.com', 'complaint', { source: 'provider', enteredAt: new Date(Date.now() - 60_000) });
      // Lifted before the change, then after it: the provider's list still holds the old address.
      await lift('old@example.com');
      await call('PATCH', `/contacts/${contact.id}`, { address: 'new@example.com' });
      expect(await daily()).toBe(false);
      expect(await receives('new@example.com', { stream: 'transactional' })).toBe('yes');
      await suppress('old@example.com', 'complaint');
      expect(await receives('new@example.com', { stream: 'transactional' })).toBe('complaint');
      await lift('new@example.com');
      await call('PATCH', `/contacts/${contact.id}`, { address: 'third@example.com' });
      expect(await daily()).toBe(false);
      expect(await receives('third@example.com', { stream: 'transactional' })).toBe('yes');
    });

    it('shows again what stops an address when a reason once over comes back without a contact', async () => {
      const news = await list('News');
      await people.upsert({ address: 'ada@example.com' });
      const ada = await contactRow('ada@example.com');
      await leavesAll(ada);
      await joins(ada, news);
      await call('DELETE', `/contacts/${ada.id}`);
      await contactTransaction(h.ctx, (tx) => leaveByLink(tx, database, { contactId: ada.id, addressHash: ada.addressHash, listId: null }, PERSON));
      await people.upsert({ address: 'ada@example.com' });
      expect(await receives('ada@example.com', { stream: 'service' })).toBe('unsubscribed_all');
      expect(await people.find({ address: 'ada@example.com' })).toMatchObject({ suppression: 'unsubscribed_all', suppressions: [{ reason: 'unsubscribed_all', source: 'public_page' }] });
    });

    it('keeps the hash alone of an address known by nothing else, takes it back with the contact, and can lift it (EM-057)', async () => {
      // What an erasure leaves.
      await h.ctx.db.insert(emailOptOuts).values([{ emailDatabaseId: database.id, addressHash: hashOf('erased@example.com'), subject: updates.id, source: 'public_page' }]);
      expect(await suppress('erased@example.com', 'complaint')).toBe(true);
      expect(await h.ctx.db.select().from(emailSuppressions)).toEqual([]);
      expect(await receives('erased@example.com', { stream: 'transactional' })).toBe('complaint');
      await people.upsert({ address: 'erased@example.com' });
      expect(await people.find({ address: 'erased@example.com' })).toMatchObject({ suppression: 'complaint', subscriptions: [{ listKey: 'product-updates', state: 'unsubscribed' }] });
      const other = { address: 'other@example.com', reason: 'hard_bounce', confirm: 'other@example.com' };
      await h.ctx.db.insert(emailOptOuts).values({ emailDatabaseId: database.id, addressHash: hashOf('other@example.com'), subject: 'hard_bounce', source: 'bounce' });
      expect((await call('POST', '/suppressions/remove', other)).json()).toEqual({ inForce: null, removedAtProvider: [] });
      expect(await receives('other@example.com', { stream: 'transactional' })).toBe('yes');
    });

    it('pages and filters them', async () => {
      for (let i = 0; i < 5; i += 1) await suppress(`p${i}@example.com`, 'manual');
      await suppress('p0@example.com', 'hard_bounce');
      await h.ctx.db.execute(sql`update email_suppressions set created_at = '2026-01-01T00:00:00.123456Z'`);
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await people.suppressions({ limit: 2, ...(cursor ? { cursor } : {}) });
        expect(page.total).toBe(6);
        seen.push(...page.suppressions.map((row: { address: string; reason: string }) => `${row.address} ${row.reason}`));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(new Set(seen).size).toBe(6);
      expect((await people.suppressions({ reason: 'hard_bounce', search: 'P0@' })).total).toBe(1);
      expect(await code(call('POST', '/suppressions/search', { cursor: Buffer.from('["2026-01-01 00:00:00+00","a","nope"]').toString('base64url') }))).toBe('validation_failed');
    });
  });

  it('records the choice about individual tracking with its proof, and only the person undoes a refusal (EM-251)', async () => {
    expect(await code(call('POST', '/contacts', { address: 'ada@example.com', tracking: { choice: 'granted' } }))).toBe('validation_failed');
    const { contact } = await people.upsert({ address: 'ada@example.com', tracking: { choice: 'granted', consent: 'Account settings' } });
    expect(contact).toMatchObject({ trackingChoice: 'granted', consent: [{ listId: null, state: 'granted', placement: 'Account settings', source: 'user' }] });
    expect((await people.upsert({ address: 'ada@example.com', tracking: { choice: 'refused' } })).contact.trackingChoice).toBe('refused');
    expect(await code(call('PATCH', `/contacts/${contact.id}`, { tracking: { choice: 'granted', consent: 'We think so' } }))).toBe('contact_unsubscribed');
    expect((await people.find({ address: 'ada@example.com' })).consent.map((record: { state: string }) => record.state)).toEqual(['refused', 'granted']);
  });

  describe('races', () => {
    /** Subscribed exactly when no opt-out says otherwise: the invariant every order must leave. */
    const consistent = async (address: string, to: EmailListRow) => {
      const contact = await contactRow(address);
      const [row] = await h.ctx.db.select().from(emailSubscriptions).where(and(eq(emailSubscriptions.contactId, contact.id), eq(emailSubscriptions.listId, to.id)));
      const [optOut] = await h.ctx.db.select().from(emailOptOuts).where(and(eq(emailOptOuts.addressHash, contact.addressHash), eq(emailOptOuts.subject, to.id)));
      return { state: row?.state, optOut: optOut !== undefined };
    };

    /** Runs `first`, and `second` while it has written and not yet committed. */
    const during = async (first: (tx: Parameters<typeof personJoins>[0]) => Promise<unknown>, second: () => Promise<unknown>) => {
      let written!: () => void;
      const wrote = new Promise<void>((resolve) => (written = resolve));
      const running = contactTransaction(h.ctx, async (tx) => {
        await first(tx);
        written();
        await new Promise((resolve) => setTimeout(resolve, 150));
      });
      await wrote;
      await Promise.all([running, second()]);
    };
    const link = (tx: Parameters<typeof personJoins>[0], address: string, from: EmailListRow) => leaveByLink(tx, database, { contactId: 'ctc_before', addressHash: hashOf(address), listId: from.id }, PERSON);
    const written = (tx: Parameters<typeof personJoins>[0], address: string, more: object) => writeContact(tx, h.ctx, database, contactUpsertSchema.parse({ address, ...more }), { proof: PERSON, many: true });

    it.each([['known', true], ['new', false]])('an unsubscribe and a subscribe of a %s contact end unsubscribed, whichever began first', async (_, known) => {
      const news = await list('News');
      const subscribes = { subscriptions: [{ list: 'news' }] };
      for (const address of ['a@example.com', 'b@example.com', 'c@example.com']) if (known) await people.upsert({ address });
      await during((tx) => link(tx, 'a@example.com', news), () => people.batch([{ address: 'a@example.com', ...subscribes }]));
      await during((tx) => written(tx, 'b@example.com', subscribes), () => contactTransaction(h.ctx, (tx) => link(tx, 'b@example.com', news)));
      await Promise.all([people.batch([{ address: 'c@example.com', ...subscribes }]), contactTransaction(h.ctx, (tx) => link(tx, 'c@example.com', news))]);
      for (const address of ['a@example.com', 'b@example.com', 'c@example.com']) expect(await consistent(address, news), address).toEqual({ state: 'unsubscribed', optOut: true });
      if (!known) return;
      // Named by its ID, a contact is held by its row alone.
      const { contact } = await people.upsert({ address: 'd@example.com' });
      await during((tx) => link(tx, 'd@example.com', news), () => call('POST', `/lists/${news.id}/subscriptions`, { contactId: contact.id }));
      expect(await consistent('d@example.com', news)).toEqual({ state: 'unsubscribed', optOut: true });
    });

    it('a complaint and an address change: the complaint follows the contact, whichever began first', async () => {
      const [one, two] = [(await people.upsert({ address: 'a@example.com' })).contact, (await people.upsert({ address: 'b@example.com' })).contact];
      const complain = (address: string) => (tx: Parameters<typeof personJoins>[0]) => suppressAddress(tx, database, { address: normalizeAddress(address)!, reason: 'complaint', source: 'complaint' });
      await during(complain('a@example.com'), () => call('PATCH', `/contacts/${one.id}`, { address: 'a@new.example' }));
      await Promise.all([call('PATCH', `/contacts/${two.id}`, { address: 'b@new.example' }), contactTransaction(h.ctx, complain('b@example.com'))]);
      for (const address of ['a@new.example', 'b@new.example']) expect(await receives(address, { stream: 'transactional' }), address).toBe('complaint');
    });

    it('a complaint for a former address while the present one is lifted: what stops it is what people read', async () => {
      const { contact } = await people.upsert({ address: 'old@example.com' });
      await suppress('old@example.com', 'complaint');
      await call('PATCH', `/contacts/${contact.id}`, { address: 'new@example.com' });
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      // Holds the lift between its last write and its end.
      const held = h.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`lock table email_activity in share row exclusive mode`);
        await wait(300);
      });
      await wait(50);
      const lifted = call('POST', '/suppressions/remove', { address: 'new@example.com', reason: 'complaint', confirm: 'new@example.com' });
      await wait(100);
      await Promise.all([held, lifted, suppress('old@example.com', 'complaint')]);
      expect([await receives('new@example.com', { stream: 'transactional' }), (await people.find({ address: 'new@example.com' })).suppression]).toEqual(['complaint', 'complaint']);
    });

    it('an address moved to while it is suppressed or left takes that back', async () => {
      const news = await list('News');
      const { contact } = await people.upsert({ address: 'old@example.com', subscriptions: [{ list: 'news' }] });
      await during((tx) => link(tx, 'new@example.com', news), () => call('PATCH', `/contacts/${contact.id}`, { address: 'new@example.com' }));
      expect(await consistent('new@example.com', news)).toEqual({ state: 'unsubscribed', optOut: true });
    });

    it('sign-ups at once to the same lists named in opposite orders wait for nobody, and are all counted', async () => {
      const lists = [await list('One'), await list('Two')];
      const started = Date.now();
      const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => call('POST', '/contacts', { address: `s${i}@example.com`, subscriptions: (i % 2 ? lists : lists.toReversed()).map(({ id }) => ({ list: id })) })));
      expect(answers.map((answer) => answer.statusCode)).toEqual(answers.map(() => 201));
      // PostgreSQL finds a deadlock after a second, one at a time: this took 40 seconds when they waited for each other.
      expect(Date.now() - started).toBeLessThan(5_000);
      for (const { id } of lists) expect((await h.ctx.db.select().from(emailListDaily).where(eq(emailListDaily.listId, id)))[0]).toMatchObject({ subscribed: 12 });
    });

    it('a subscription racing the deletion of its list answers one or the other, never an error', async () => {
      for (let round = 0; round < 5; round += 1) {
        const gone = await list(`Gone ${round}`);
        const [subscribed, deleted] = await Promise.all([call('POST', '/contacts', { address: `d${round}@example.com`, subscriptions: [{ list: gone.id }] }), call('DELETE', `/lists/${gone.id}?confirm=Gone%20${round}`)]);
        expect([201, 404]).toContain(subscribed.statusCode);
        expect(deleted.statusCode).toBe(200);
      }
    });
  });
});
