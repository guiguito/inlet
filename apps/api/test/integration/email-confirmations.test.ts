import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { emailActivity, emailConfirmations, emailConsentRecords, emailContacts, emailLists, emailMessages, emailSenders, emailSubscriptions, type EmailDatabaseRow, type EmailListRow } from '../../src/db/schema.js';
import { sha256 } from '../../src/lib/crypto.js';
import type { Proof } from '../../src/services/email/consent.js';
import { contactUpsertSchema, writeContact } from '../../src/services/email/contacts.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { forgetOldReach, forgetReach } from '../../src/services/email/key-ceilings.js';
import { forgetSendRates } from '../../src/services/email/messages.js';
import { runImports } from '../../src/services/email/imports.js';
import { confirmSecret } from '../../src/services/email/public-tokens.js';
import { leaveEverything, personLeaves } from '../../src/services/email/subscriptions.js';
import { forgetUnconfirmed } from '../../src/services/email/subscriptions-confirmation.js';
import { addressHash } from '../../src/services/email/suppressions.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { emailPeople } from '../setup/email.js';
import { BATCHES_WITH_KEYS, installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { batchesOf, connectFake, databaseRow, deliver, messagesOf } from '../setup/mail.js';
import { fill, press, visit } from '../setup/public.js';

/**
 * Confirmations (Email PRD EM-024, EM-032, EM-033, EM-035, EM-079, EM-150, EM-151, EM-464): who is asked, by what
 * message, how often, and what a press does.
 */
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const DAY = 86_400_000;
const PERSON: Proof = { source: 'public_page', actor: { userId: null, credentialId: null }, placement: 'form' };

describe('email confirmations', () => {
  let h: Harness;
  let id: string;
  let key: string;
  let database: EmailDatabaseRow;
  let updates: EmailListRow;
  let fake: FakeProvider;
  const at = (path: string) => `/v1/email-databases/${id}${path}`;
  const call = (method: Method, path: string, body?: unknown) => asAdmin(h, method, at(path), body);
  const asKey = (method: Method, path: string, body?: unknown) => withKey(h.app, key, method, at(path), body);
  const people = emailPeople(call);

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]!, INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    forgetReach();
    forgetSendRates();
    fake = installFakeProvider();
    const projectId = await createProject(h, 'Shop');
    key = (await createCredential(h, projectId, 'secret')).secret;
    id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json().id;
    database = await databaseRow(h.ctx, id);
    [updates] = (await h.ctx.db.select().from(emailLists)) as [EmailListRow];
  });

  const joins = (address: string, more: Record<string, unknown> = {}) => call('POST', '/contacts', { address, subscriptions: [{ list: 'product-updates' }], ...more });
  const contactRow = async (address: string) => (await h.ctx.db.select().from(emailContacts).where(eq(emailContacts.addressNormalized, address)))[0]!;
  const stateOf = async (address: string, list = updates) => (await h.ctx.db.select().from(emailSubscriptions).where(and(eq(emailSubscriptions.contactId, (await contactRow(address)).id), eq(emailSubscriptions.listId, list.id))))[0]?.state ?? null;
  const confirmations = async () => (await messagesOf(h.ctx, id)).filter(({ sendingKind }) => sendingKind === 'confirmation');
  const linkIn = (text: string) => /https:\/\/[^\s"]+(\/e\/c\/[\w-]+)/.exec(text)![1]!;
  /** What a subscribe form will do (Release 11). */
  const form = (address: string) => contactTransaction(h.ctx, (tx) => writeContact(tx, h.ctx, database, contactUpsertSchema.parse({ address, subscriptions: [{ list: 'product-updates', askAgain: true }] }), { proof: PERSON, many: false }));
  const leaves = async (address: string) => {
    const contact = await contactRow(address);
    await contactTransaction(h.ctx, (tx) => personLeaves(tx, { database, contact, list: updates, proof: PERSON }));
  };
  /** Moves what is recorded of confirmations into the past. */
  const later = (ms: number) => h.ctx.db.execute(sql`update email_messages set created_at = created_at - make_interval(secs => ${ms / 1000}), first_attempt_at = first_attempt_at - make_interval(secs => ${ms / 1000})`);

  it('a question that has not left goes when the team records that they left, the list or everything', async () => {
    await connectFake(h.ctx, id);
    await joins('ada@example.com');
    await joins('bob@example.com');
    await joins('cleo@example.com');
    expect((await call('POST', '/contacts', { address: 'ada@example.com', subscriptions: [{ list: 'product-updates', state: 'unsubscribed' }] })).statusCode).toBeLessThan(300);
    const bob = await contactRow('bob@example.com');
    await contactTransaction(h.ctx, (tx) => leaveEverything(tx, database, bob, PERSON));
    await deliver(h.ctx);
    expect(fake.accepted.map(({ to }) => to.address)).toEqual(['cleo@example.com']);
    expect((await confirmations()).map(({ state, stateReason }) => [state, stateReason]).toSorted()).toEqual([['accepted', null], ['canceled', 'not_subscribed'], ['canceled', 'not_subscribed']]);
    // Asked to come back, which leaves them unsubscribed meanwhile, and recorded once more.
    await joins('ada@example.com', { subscriptions: [{ list: 'product-updates', askAgain: true }] });
    expect((await confirmations()).filter(({ state }) => state === 'queued')).toHaveLength(1);
    await call('POST', '/contacts', { address: 'ada@example.com', subscriptions: [{ list: 'product-updates', state: 'unsubscribed' }] });
    await deliver(h.ctx);
    expect(fake.accepted).toHaveLength(1);
  });

  it('asks a person by a message whose link confirms on a press, once, and opening it changes nothing (EM-035)', async () => {
    await connectFake(h.ctx, id);
    expect((await joins('Ada@example.com', { firstName: 'Ada', language: 'fr-CA' })).json().subscriptions).toMatchObject([{ state: 'pending' }]);
    await deliver(h.ctx);
    const [sent] = fake.accepted;
    expect(sent).toMatchObject({ to: { address: 'Ada@example.com' }, subject: 'Confirmez votre abonnement à Product updates', headers: [] });
    const link = linkIn(sent!.text);
    expect(sent!.html).toContain(link);
    expect(linkIn(sent!.html!)).toBe(link);

    // A program that opens every link of a message.
    for (const method of ['GET', 'HEAD', 'GET'] as const) expect((await visit(h.app, link, {}, method)).statusCode).toBe(200);
    expect(await stateOf('ada@example.com')).toBe('pending');

    const page = await visit(h.app, link);
    expect(page.body).toContain('<html lang="fr" dir="ltr">');
    const done = await press(h.app, link, fill(page.body, 'confirm'));
    expect(done.statusCode).toBe(200);
    expect(done.body).toContain('Votre abonnement est confirmé');
    expect(await stateOf('ada@example.com')).toBe('subscribed');
    const [record] = await h.ctx.db.select().from(emailConsentRecords).where(eq(emailConsentRecords.state, 'subscribed'));
    expect(record).toMatchObject({ source: 'user', actorUserId: null, actorCredentialId: null, requestedAt: expect.any(Date), language: 'fr', pageAddress: 'https://inlet.example.com/e/c', wording: expect.stringContaining('Product updates') });

    // Pressed twice, it says the same. Once they have left, it brings nobody back.
    expect((await press(h.app, link, { act: 'confirm' })).statusCode).toBe(200);
    await leaves('ada@example.com');
    const used = await press(h.app, link, { act: 'confirm' });
    expect([used.statusCode, await stateOf('ada@example.com')]).toEqual([410, 'unsubscribed']);
    expect((await press(h.app, link, { act: 'again' })).statusCode).toBe(410);
    expect(await confirmations()).toHaveLength(1);
  });

  it('keeps no secret, and what the log, the API and an export answer cannot confirm (EM-092)', async () => {
    await joins('ada@example.com');
    await deliver(h.ctx);
    const [message] = await confirmations();
    const secret = confirmSecret(database, message!.id);
    const stored = await h.ctx.db.execute(sql`select (select json_agg(m) from email_messages m)::text || (select json_agg(c) from email_confirmations c)::text || (select json_agg(b) from email_send_batches b)::text || (select json_agg(e) from email_message_events e)::text as everything`);
    expect(stored.rows[0]!.everything).not.toContain(secret);
    expect((await h.ctx.db.select().from(emailConfirmations))[0]!.secretHash).toBe(sha256(secret));
    const content = (await call('GET', `/messages/${message!.id}/content`)).body;
    expect(content).toContain('https://preview.invalid/confirm');
    for (const answer of [content, (await call('GET', `/messages/${message!.id}`)).body, (await call('GET', `/export/messages?sending=${updates.id}&format=json`)).body]) expect(answer).not.toMatch(/\/e\/c\/[\w-]/);
  });

  it('leaves from the address of the transactional stream, in the name and brand of the list (EM-033)', async () => {
    const { connectionId } = await connectFake(h.ctx, id, { streams: ['transactional'], domain: 'mail.example.com' });
    const brand = (await call('POST', '/brands', { name: 'Tides', light: { accent: '#0F766E', background: '#F4F4F5', surface: '#FFFFFF', text: '#18181B' } })).json();
    await h.ctx.db.execute(sql`insert into email_domains (id, email_database_id, connection_id, name, state) values ('edm_news', ${id}, ${connectionId}, 'news.example.com', 'verified')`);
    await h.ctx.db.execute(sql`insert into email_senders (id, email_database_id, label, from_name, from_address, from_domain, reply_to, postal_address, brand_id) values ('snd_news', ${id}, 'News', 'The Tides', 'tides@news.example.com', 'news.example.com', 'hello@news.example.com', '2 Sea Road', ${brand.id})`);
    // While the marketing stream has the sample sender alone, its name is not used.
    await joins('first@example.com');
    await call('PATCH', `/lists/${updates.id}`, { senderId: 'snd_news', translations: { fr: { name: 'Nouveautés' } } });
    await joins('ada@example.com', { language: 'fr' });
    await deliver(h.ctx);
    expect(fake.accepted.find(({ to }) => to.address === 'first@example.com')!.from).toEqual({ name: 'Harbour', address: 'hello@mail.example.com' });
    const sent = fake.accepted.find(({ to }) => to.address === 'ada@example.com')!;
    expect(sent).toMatchObject({ from: { name: 'The Tides', address: 'hello@mail.example.com' }, replyTo: 'hello@news.example.com', subject: 'Confirmez votre abonnement à Nouveautés' });
    expect(sent.html).toContain('Tides');
    expect(sent.html).toContain('2 Sea Road');
    expect(sent.html).toContain('#0F766E');
    expect((await visit(h.app, linkIn(sent.text))).body).toContain('--accent:#0F766E');
  });

  it('gives a link its seven days from when the message leaves, and offers another once they are over', async () => {
    await connectFake(h.ctx, id);
    await joins('ada@example.com');
    await h.ctx.db.update(emailConfirmations).set({ expiresAt: new Date(Date.now() - DAY) });
    await deliver(h.ctx);
    expect((await h.ctx.db.select().from(emailConfirmations))[0]!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6.9 * DAY);

    const link = linkIn(fake.accepted[0]!.text);
    await h.ctx.db.update(emailConfirmations).set({ expiresAt: new Date(Date.now() - 1_000) });
    const expired = await visit(h.app, link);
    expect(expired.statusCode).toBe(410);
    expect((await press(h.app, link, { act: 'confirm' })).statusCode).toBe(410);
    expect(await stateOf('ada@example.com')).toBe('pending');

    // Within the hour nothing is sent, and the page does not tell.
    const first = await press(h.app, link, fill(expired.body, 'again'));
    expect(await confirmations()).toHaveLength(1);
    await later(3_700_000);
    const second = await press(h.app, link, { act: 'again' });
    expect(second.body).toBe(first.body);
    await deliver(h.ctx);
    expect(fake.accepted).toHaveLength(2);
    expect((await press(h.app, linkIn(fake.accepted[1]!.text), { act: 'confirm' })).statusCode).toBe(200);
    expect(await stateOf('ada@example.com')).toBe('subscribed');
  });

  it('sends an address one confirmation an hour and three a day, whoever asks and whatever the list, and answers the same (EM-035)', async () => {
    const other = await people.list({ name: 'Other' });
    const first = (await joins('ada@example.com')).json();
    expect((await joins('ada@example.com')).json().subscriptions).toEqual(first.subscriptions);
    await people.subscribe(other.id, { address: 'ada@example.com' });
    await form('ada@example.com');
    expect(await confirmations()).toHaveLength(1);
    // It still waits after hours: another would arrive with it.
    await later(5 * 3_600_000);
    await form('ada@example.com');
    expect(await confirmations()).toHaveLength(1);
    await deliver(h.ctx);
    for (let hour = 2; hour <= 6; hour += 1) {
      await later(3_700_000);
      await form('ada@example.com');
      await deliver(h.ctx);
    }
    expect(await confirmations()).toHaveLength(3);
    await later(DAY);
    await form('ada@example.com');
    expect(await confirmations()).toHaveLength(4);
  });

  it('keeps the limits of an address whose contact was deleted and made again, however it is written, by its hash alone and for a day (EM-035, EM-057)', async () => {
    const remove = async (address: string) => call('DELETE', `/contacts/${(await contactRow(address)).id}`);
    // One that had not left does not count: it never arrives.
    await joins('ada@example.com');
    await remove('ada@example.com');
    for (const address of ['Ada@Example.com', 'ADA@example.com', 'ada@EXAMPLE.com']) {
      await joins(address);
      await deliver(h.ctx);
      await remove('ada@example.com');
    }
    const left = async () => (await confirmations()).filter(({ firstAttemptAt }) => firstAttemptAt !== null).length;
    expect(await left()).toBe(1);
    const ago = (ms: number) => Promise.all([later(ms), h.ctx.db.execute(sql`update email_confirmations_sent set sent_at = sent_at - make_interval(secs => ${ms / 1000})`)]);
    for (let hour = 2; hour <= 6; hour += 1) {
      await ago(3_700_000);
      await joins('ada@example.com');
      await deliver(h.ctx);
      await remove('ada@example.com');
    }
    expect(await left()).toBe(3);
    // Nor by way of another person's address, which it was and is no more.
    await joins('eve@example.com', { subscriptions: [] });
    await call('PATCH', `/contacts/${(await contactRow('eve@example.com')).id}`, { address: 'ada@example.com' });
    await joins('ada@example.com');
    expect(await confirmations().then((all) => all.filter(({ state }) => state === 'queued'))).toEqual([]);
    expect((await call('POST', '/contacts/batch', { contacts: [{ address: 'ada@example.com', subscriptions: [{ list: 'product-updates' }] }], sendConfirmations: true, confirmRecipientCount: 0 })).statusCode).toBe(200);

    // What is kept is the hash, and it goes after a day.
    const everything = await h.ctx.db.execute<{ kept: string }>(sql`select (select json_agg(l) from email_confirmations_sent l)::text as kept`);
    expect(everything.rows[0]!.kept).not.toMatch(/ada|example/i);
    expect(everything.rows[0]!.kept).toContain(addressHash(database, { key: 'ada@example.com' }));
    await ago(DAY);
    await forgetOldReach(h.ctx.db);
    expect((await h.ctx.db.execute(sql`select 1 from email_confirmations_sent`)).rows).toEqual([]);
    await joins('ada@example.com');
    expect((await confirmations()).filter(({ state }) => state === 'queued')).toHaveLength(1);
  });

  it('asks a person who left to come back once in 30 days for a team or a key, and joins that list alone (EM-032, EM-043)', async () => {
    await connectFake(h.ctx, id);
    await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: 'product-updates', consent: 'x' }] });
    await leaves('ada@example.com');
    const ask = () => call('POST', `/lists/${updates.id}/subscriptions`, { address: 'ada@example.com', askAgain: true });
    expect((await ask()).json().state).toBe('unsubscribed');
    await later(2 * 3_600_000);
    const refused = await ask();
    expect([refused.statusCode, errorCode(refused as never)]).toEqual([409, 'contact_unsubscribed']);
    expect(await confirmations()).toHaveLength(1);
    // The person themselves, on a form, is asked again.
    await deliver(h.ctx);
    await later(2 * 3_600_000);
    await form('ada@example.com');
    expect(await confirmations()).toHaveLength(2);
    await deliver(h.ctx);
    expect((await press(h.app, linkIn(fake.accepted.at(-1)!.text), { act: 'confirm' })).statusCode).toBe(200);
    expect(await stateOf('ada@example.com')).toBe('subscribed');
  });

  it('confirms nobody the team has taken off since, nor through a link to a former address', async () => {
    await connectFake(h.ctx, id);
    await joins('ada@example.com');
    await joins('bob@example.com');
    await deliver(h.ctx);
    await people.subscribe(updates.id, { address: 'ada@example.com', state: 'removed' });
    await call('PATCH', `/contacts/${(await contactRow('bob@example.com')).id}`, { address: 'bob@new.example' });
    const link = (address: string) => linkIn(fake.accepted.find(({ to }) => to.address === address)!.text);
    expect((await press(h.app, link('ada@example.com'), { act: 'confirm' })).statusCode).toBe(410);
    expect((await press(h.app, link('bob@example.com'), { act: 'confirm' })).statusCode).toBe(404);
    expect([await stateOf('ada@example.com'), await stateOf('bob@new.example')]).toEqual([null, 'pending']);
  });

  it('a link that was used opens nothing of the contact once their address has changed (EM-040, EM-042)', async () => {
    await connectFake(h.ctx, id);
    await joins('old@example.com', { firstName: 'Ada' });
    await deliver(h.ctx);
    const old = linkIn(fake.accepted[0]!.text);
    const confirmed = await press(h.app, old, { act: 'confirm' });
    expect(confirmed.body).toContain('/e/p/');
    await call('PATCH', `/contacts/${(await contactRow('old@example.com')).id}`, { address: 'new@example.com' });
    await deliver(h.ctx);
    await press(h.app, linkIn(fake.accepted[1]!.text), { act: 'confirm' });
    expect(await stateOf('new@example.com')).toBe('subscribed');
    // Whoever reads the old mailbox now has no way from it to the preferences of the new address.
    for (const page of [await visit(h.app, old), await press(h.app, old, { act: 'confirm' }), await press(h.app, old, { act: 'again' })]) expect([page.statusCode, page.body.includes('/e/p/')]).toEqual([404, false]);
  });

  it('names the lists it joins and no other, on its pages and in the proof (EM-036, EM-043)', async () => {
    await connectFake(h.ctx, id);
    const tides = await people.list({ name: 'Tides' });
    const boats = await people.list({ name: 'Boats' });
    await call('PATCH', `/lists/${updates.id}`, { alsoSubscribeTo: [tides.id, boats.id] });
    // They left one of the two.
    await people.upsert({ address: 'ada@example.com', subscriptions: [{ list: tides.id, consent: 'x' }] });
    const ada = await contactRow('ada@example.com');
    await contactTransaction(h.ctx, (tx) => personLeaves(tx, { database, contact: ada, list: tides, proof: PERSON }));
    await joins('ada@example.com');
    // And the other left everything, to come back to one list.
    await people.upsert({ address: 'bob@example.com', subscriptions: [{ list: 'product-updates', consent: 'x' }] });
    const bob = await contactRow('bob@example.com');
    await contactTransaction(h.ctx, (tx) => leaveEverything(tx, database, bob, PERSON));
    await call('POST', `/lists/${updates.id}/subscriptions`, { address: 'bob@example.com', askAgain: true });
    await deliver(h.ctx);
    for (const [address, named, joined] of [['ada@example.com', ['Product updates', 'Boats'], ['subscribed', 'unsubscribed', 'subscribed']], ['bob@example.com', ['Product updates'], ['subscribed', 'unsubscribed', 'unsubscribed']]] as const) {
      const link = linkIn(fake.accepted.find(({ to }) => to.address === address)!.text);
      const bdi = named.length > 1 ? named.join(' and ') : named[0]!;
      expect((await visit(h.app, link)).body).toContain(`<bdi>${bdi}</bdi>`);
      expect((await press(h.app, link, { act: 'confirm' })).body).toContain(`<bdi>${bdi}</bdi>`);
      expect((await visit(h.app, link)).body).toContain(`<bdi>${bdi}</bdi>`);
      expect([await stateOf(address), await stateOf(address, tides), await stateOf(address, boats)]).toEqual(joined);
      const [proof] = await h.ctx.db.select().from(emailConsentRecords).where(and(eq(emailConsentRecords.contactId, (await contactRow(address)).id), eq(emailConsentRecords.listId, updates.id))).orderBy(sql`id desc`).limit(1);
      expect(proof!.wording).toBe(`Press Confirm to receive ${bdi}.`);
    }
  });

  it('asks nothing for an address that is suppressed since, and writes nothing in the log, however often the button is pressed', async () => {
    await connectFake(h.ctx, id);
    await joins('ada@example.com');
    await deliver(h.ctx);
    const link = linkIn(fake.accepted[0]!.text);
    await h.ctx.db.update(emailConfirmations).set({ expiresAt: new Date(Date.now() - 1_000) });
    await call('POST', '/suppressions', { address: 'ada@example.com' });
    await later(2 * 3_600_000);
    for (let time = 0; time < 3; time += 1) expect((await press(h.app, link, { act: 'again' })).statusCode).toBe(200);
    expect(await confirmations()).toHaveLength(1);
  });

  it('repeats a confirmation nobody answered with the same bytes', async () => {
    await connectFake(h.ctx, id, { capabilities: { ...fake.use(BATCHES_WITH_KEYS).capabilities } });
    fake.answer = (given) => {
      fake.accept(given);
      return { outcomes: given.messages.map(() => ({ outcome: 'unknown', diagnostic: 'timeout' })) };
    };
    await joins('ada@example.com');
    await deliver(h.ctx);
    fake.answer = () => undefined;
    await h.ctx.db.execute(sql`update email_send_batches set resolve_at = now()`);
    await deliver(h.ctx);
    expect(fake.calls.length).toBeGreaterThan(1);
    expect(fake.accepted).toHaveLength(1);
    expect((await confirmations())[0]).toMatchObject({ state: 'accepted' });
    expect((await batchesOf(h.ctx, id))).toHaveLength(1);
  });

  describe('its words (EM-464, EM-454, EM-453)', () => {
    const path = () => `/lists/${updates.id}/confirmation`;
    const own = { en: { subject: 'One more step for {{list_name}}', markdown: 'Hello {{first_name | "there"}}\n\n[CTA: Yes -> {{confirm_url}}]' } };

    it('begins with Inlet’s in 18 languages, is edited as a draft, and sent once published', async () => {
      await connectFake(h.ctx, id);
      const before = (await call('GET', path())).json();
      expect(before).toMatchObject({ ownWords: false, revision: 0, sendable: true, publishedAt: null, hasUnpublishedChanges: false, updateAvailable: false });
      expect(Object.keys(before.content)).toHaveLength(18);
      const saved = await call('PUT', path(), { revision: 0, content: own });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json()).toMatchObject({ ownWords: true, revision: 1, hasUnpublishedChanges: true, sendable: true });
      expect(errorCode((await call('PUT', path(), { revision: 0, content: own })) as never)).toBe('stale_revision');
      await joins('before@example.com');
      const published = await call('POST', `${path()}/publish`, { revision: 1 });
      expect(published.json()).toMatchObject({ hasUnpublishedChanges: false, updateAvailable: false, publishedAt: expect.any(String) });
      await joins('after@example.com', { firstName: 'Zoé', language: 'fr' });
      await deliver(h.ctx);
      expect(Object.fromEntries(fake.accepted.map(({ to, subject }) => [to.address, subject]))).toEqual({ 'before@example.com': 'Confirm your subscription to Product updates', 'after@example.com': 'One more step for Product updates' });
      expect(fake.accepted.find(({ to }) => to.address === 'after@example.com')!.text).toContain('Hello Zoé');

      await h.ctx.db.update(emailSenders).set({ fromName: 'New name' }).where(eq(emailSenders.sample, false));
      expect((await call('GET', path())).json()).toMatchObject({ updateAvailable: true });
      expect((await people.activity()).map(({ kind }: { kind: string }) => kind)).toContain('confirmation_published');

      // Back to Inlet's own, which is a change to publish as any other.
      expect((await call('PUT', path(), { revision: 1, content: null })).json()).toMatchObject({ ownWords: false, hasUnpublishedChanges: true });
      await call('POST', `${path()}/publish`, { revision: 2 });
      await joins('last@example.com');
      await deliver(h.ctx);
      expect(fake.accepted.at(-1)!.subject).toBe('Confirm your subscription to Product updates');
    });

    it('is kept without its link and cannot be published', async () => {
      const saved = (await call('PUT', path(), { revision: 0, content: { en: { subject: 'Hello', markdown: 'No link' } } })).json();
      expect(saved).toMatchObject({ sendable: false, checks: expect.arrayContaining([expect.objectContaining({ check: 'links', status: 'failure' })]) });
      const refused = await call('POST', `${path()}/publish`, { revision: 1 });
      expect([refused.statusCode, errorCode(refused as never)]).toEqual([400, 'content_invalid']);
    });

    it('is edited by a key, and published by one with key sending alone (EM-150)', async () => {
      expect((await asKey('PUT', path(), { revision: 0, content: own })).statusCode).toBe(200);
      const refused = await asKey('POST', `${path()}/publish`, { revision: 1 });
      expect([refused.statusCode, errorCode(refused)]).toEqual([403, 'key_sending_disabled']);
      expect(refused.body).toContain(`https://inlet.example.com/email-databases/${id}?tab=people&panel=lists&open=${updates.id}`);
      expect((await h.ctx.db.select().from(emailLists))[0]!.confirmationVersionId).toBeNull();
      await call('PATCH', '', { keySending: true });
      expect((await asKey('POST', `${path()}/publish`, { revision: 1 })).statusCode).toBe(200);
      expect((await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.kind, 'confirmation_published')))[0]).toMatchObject({ actorCredentialId: expect.any(String), subjectId: updates.id });
    });

    it('leaves from the address the stream has now, whatever it was when published', async () => {
      await call('PUT', path(), { revision: 0, content: own });
      await call('POST', `${path()}/publish`, { revision: 1 });
      await connectFake(h.ctx, id);
      await joins('ada@example.com');
      await deliver(h.ctx);
      expect(fake.accepted[0]!.from.address).toBe('hello@mail.example.com');
      expect(fake.accepted[0]!.subject).toBe('One more step for Product updates');
    });
  });

  describe('asked for by many at once (EM-024, EM-150, EM-151)', () => {
    const items = (n: number) => Array.from({ length: n }, (_, i) => ({ address: `p${i}@example.com`, subscriptions: [{ list: 'product-updates' }] }));

    it('a batch says how many people it would write to, and asks each once the number is repeated', async () => {
      await people.upsert({ address: 'p0@example.com', subscriptions: [{ list: 'product-updates', consent: 'x' }] });
      await people.upsert({ address: 'p1@example.com', subscriptions: [{ list: 'product-updates', consent: 'x' }] });
      await leaves('p1@example.com');
      await call('POST', '/suppressions', { address: 'p2@example.com' });
      const contacts = [...items(6), { address: 'P5@Example.com', subscriptions: [{ list: 'product-updates' }] }, { address: 'nope' }];
      for (const confirmRecipientCount of [undefined, 7]) {
        const refused = await call('POST', '/contacts/batch', { contacts, sendConfirmations: true, ...(confirmRecipientCount ? { confirmRecipientCount } : {}) });
        expect([refused.statusCode, refused.json().error]).toEqual([409, expect.objectContaining({ code: 'recipient_count_mismatch', details: [{ path: 'confirmRecipientCount', code: 'recipient_count_mismatch', message: '3' }] })]);
      }
      expect((await people.search()).total).toBe(2);
      const done = await call('POST', '/contacts/batch', { contacts, sendConfirmations: true, confirmRecipientCount: 3 });
      expect(done.json().counts).toEqual({ created: 4, updated: 0, unchanged: 3, refused: 1 });
      expect((await confirmations()).map(({ address }) => address).sort()).toEqual(['p3@example.com', 'p4@example.com', 'p5@example.com']);
      expect(done.json().results[1].subscriptions[0].error.code).toBe('contact_unsubscribed');
      // Without the word, a batch sends nothing (EM-024).
      expect((await call('POST', '/contacts/batch', { contacts: [{ address: 'q@example.com', subscriptions: [{ list: 'product-updates' }] }] })).json().results[0].subscriptions[0].error.code).toBe('validation_failed');
    });

    it('a bulk action asks for both numbers, and a list with single opt-in is asked for too', async () => {
      const single = await people.list({ name: 'Single', doubleOptIn: false });
      for (const { address } of items(3)) await people.upsert({ address });
      const body = { filter: {}, action: { do: 'subscribe', list: single.id }, sendConfirmations: true };
      expect(errorCode((await call('POST', '/contacts/bulk', { ...body, sendConfirmations: undefined })) as never)).toBe('validation_failed');
      expect(errorCode((await call('POST', '/contacts/bulk', { ...body, action: { ...body.action, consent: 'x' } })) as never)).toBe('validation_failed');
      const first = (await call('POST', '/contacts/bulk', body)).json();
      expect(first).toMatchObject({ contacts: 3, recipients: 3, started: false });
      expect(errorCode((await call('POST', '/contacts/bulk', { ...body, confirmContactCount: 3 })) as never)).toBe('recipient_count_mismatch');
      expect(await confirmations()).toHaveLength(0);
      expect((await call('POST', '/contacts/bulk', { ...body, confirmContactCount: 3, confirmRecipientCount: 3 })).json()).toMatchObject({ changed: 3, nextCursor: null });
      expect((await confirmations()).map(({ listId }) => listId)).toEqual([single.id, single.id, single.id]);
      expect(await stateOf('p0@example.com', single)).toBe('pending');
    });

    it('an import asks those it subscribes, and nobody the file says has left', async () => {
      await people.upsert({ address: 'a@example.com', subscriptions: [{ list: 'product-updates', consent: 'x' }] });
      const csv = ['email,status', 'a@example.com,subscribed', 'b@example.com,subscribed', 'B@example.com,subscribed', 'c@example.com,unsubscribed', 'd@example.com,complaint', 'nope,subscribed'].join('\n');
      const start = async (more: Record<string, unknown>) => {
        const uploaded = (await call('POST', '/imports', { csv })).json();
        return { importId: uploaded.id as string, answer: await call('POST', `/imports/${uploaded.id}/start`, { list: 'product-updates', ...more }) };
      };
      expect(errorCode((await start({})).answer as never)).toBe('validation_failed');
      const refused = (await start({ sendConfirmations: true })).answer;
      expect([refused.statusCode, refused.json().error?.details]).toEqual([409, [{ path: 'confirmRecipientCount', code: 'recipient_count_mismatch', message: '1' }]]);
      const { answer } = await start({ sendConfirmations: true, confirmRecipientCount: 1 });
      expect(answer.statusCode, answer.body).toBe(202);
      await runImports(h.ctx);
      expect((await confirmations()).map(({ address }) => address)).toEqual(['b@example.com']);
      expect([await stateOf('a@example.com'), await stateOf('b@example.com'), await stateOf('c@example.com')]).toEqual(['subscribed', 'pending', 'unsubscribed']);
    });

    it('is refused to a key until an Admin turns key sending on, by each of the three ways', async () => {
      const uploaded = (await asKey('POST', '/imports', { csv: 'email\na@example.com' })).json();
      await people.upsert({ address: 'p@example.com' });
      const tries = () => Promise.all([
        asKey('POST', '/contacts/batch', { contacts: items(1), sendConfirmations: true, confirmRecipientCount: 1 }),
        asKey('POST', '/contacts/bulk', { filter: {}, action: { do: 'subscribe', list: updates.id }, sendConfirmations: true, confirmContactCount: 1, confirmRecipientCount: 1 }),
        asKey('POST', `/imports/${uploaded.id}/start`, { list: 'product-updates', sendConfirmations: true, confirmRecipientCount: 1 }),
      ]);
      expect((await tries()).map((answer) => errorCode(answer))).toEqual(Array(3).fill('key_sending_disabled'));
      expect(await confirmations()).toHaveLength(0);
      await call('PATCH', '', { keySending: true });
      expect((await tries()).map(({ statusCode }) => statusCode)).toEqual([200, 200, 202]);
    });
  });

  it('counts the confirmations of a key toward its ceiling, with key sending off, and past it writes nothing (EM-079, EM-153)', async () => {
    await call('PATCH', '', { keyLimits: { addressesPerDay: 150 } });
    for (let i = 0; i < 150; i += 1) expect((await asKey('POST', '/contacts', { address: `c${i}@example.com`, subscriptions: [{ list: 'product-updates' }] })).statusCode).toBe(201);
    expect(await confirmations()).toHaveLength(150);
    const past = await asKey('POST', '/contacts', { address: 'past@example.com', subscriptions: [{ list: 'product-updates' }] });
    expect([past.statusCode, errorCode(past)]).toEqual([429, 'rate_limit_exceeded']);
    expect(await contactRow('past@example.com')).toBeUndefined();
    // A person's own request is not the key's.
    await form('past@example.com');
    expect(await confirmations()).toHaveLength(151);
  });

  it('lets a key with key sending off write to no more addresses than its ceiling, by every way there is to ask (EM-150, EM-079)', async () => {
    await call('PATCH', '', { keyLimits: { addressesPerDay: 12 } });
    const other = await people.list({ name: 'Other' });
    await call('PATCH', `/lists/${updates.id}`, { alsoSubscribeTo: [other.id] });
    // Whom it may ask to come back, and whose address it may change.
    for (let i = 0; i < 5; i += 1) {
      await people.upsert({ address: `gone${i}@example.com`, userId: `gone-${i}`, subscriptions: [{ list: 'product-updates', consent: 'x' }] });
      await leaves(`gone${i}@example.com`);
      await people.upsert({ address: `moves${i}@example.com`, userId: `moves-${i}`, subscriptions: [{ list: 'product-updates', consent: 'x' }] });
    }
    const subscriptions = [{ list: 'product-updates' }];
    const csv = (await asKey('POST', '/imports', { csv: 'email\nfile0@example.com\nfile1@example.com' })).json().id as string;
    const bulk = { filter: {}, action: { do: 'subscribe', list: other.id }, sendConfirmations: true };
    const refusals = new Set<string>();
    const statuses = new Set<number>();
    const tries = async (n: number) => [
      await asKey('POST', '/contacts', { address: `new${n}@example.com`, subscriptions }),
      await asKey('POST', `/lists/${updates.id}/subscriptions`, { address: `gone${n}@example.com`, askAgain: true }),
      await asKey('POST', '/contacts', { address: `gone${n}@example.com`, subscriptions: [{ list: other.id, askAgain: true }] }),
      await asKey('PATCH', `/contacts/${(await contactRow(`moves${n}@example.com`))?.id ?? 'ctc_none'}`, { address: `moved${n}@example.com` }),
      await asKey('POST', '/contacts', { userId: `gone-${n}`, address: `again${n}@example.com`, changeAddress: true, subscriptions: [{ list: 'product-updates', askAgain: true }] }),
      await asKey('POST', '/contacts/batch', { contacts: Array.from({ length: 30 }, (_, i) => ({ address: `batch${n}x${i}@example.com`, subscriptions: [{ list: 'product-updates', askAgain: true }] })) }),
      await asKey('POST', '/contacts/batch', { contacts: [{ address: `batch${n}@example.com`, subscriptions }], sendConfirmations: true, confirmRecipientCount: 1 }),
      await asKey('POST', '/contacts/bulk', { ...bulk, ...(({ contacts, recipients }) => ({ confirmContactCount: contacts, confirmRecipientCount: recipients }))((await asKey('POST', '/contacts/bulk', bulk)).json()) }),
      await asKey('POST', `/imports/${csv}/start`, { list: 'product-updates', sendConfirmations: true, confirmRecipientCount: 2 }),
      await asKey('PATCH', '', { keySending: true }),
      await asKey('PATCH', '', { keyLimits: { addressesPerDay: 10_000 } }),
    ];
    for (let n = 0; n < 5; n += 1) for (const answer of await tries(n)) {
      statuses.add(answer.statusCode);
      if (answer.statusCode === 403) refusals.add(errorCode(answer));
    }
    await runImports(h.ctx);
    expect([[...statuses].filter((status) => status >= 500), [...statuses].filter((status) => status === 429), [...refusals].sort()]).toEqual([[], [429], ['insufficient_scope', 'key_sending_disabled']]);
    const asked = new Set((await confirmations()).filter(({ state }) => state !== 'skipped').map(({ address }) => address));
    expect(asked.size).toBeGreaterThan(0);
    expect(asked.size).toBeLessThanOrEqual(12);
    expect([...asked].filter((address) => /batch|file/.test(address!))).toEqual([]);
    expect(await databaseRow(h.ctx, id)).toMatchObject({ keySending: false, keyAddressesPerDay: 12 });
  });

  it('forgets a subscription nobody confirmed in 30 days, and a contact a form created with nothing else (EM-035)', async () => {
    for (const address of ['form@example.com', 'tagged@example.com', 'fresh@example.com']) await form(address);
    await joins('team@example.com');
    await people.upsert({ address: 'tagged@example.com', tags: { add: ['vip'] } });
    await h.ctx.db.execute(sql`update email_subscriptions set since = now() - interval '31 days' where contact_id <> ${(await contactRow('fresh@example.com')).id}`);
    expect(await forgetUnconfirmed(h.ctx)).toBe(3);
    expect((await h.ctx.db.select().from(emailContacts)).map(({ address }) => address).sort()).toEqual(['fresh@example.com', 'tagged@example.com', 'team@example.com']);
    expect((await h.ctx.db.select().from(emailSubscriptions))).toHaveLength(1);
    // What still waited to ask them does not leave.
    expect((await confirmations()).filter(({ state }) => state === 'queued').map(({ address }) => address)).toEqual(['fresh@example.com']);
    expect(await forgetUnconfirmed(h.ctx)).toBe(0);
  });

  it('sends nothing to a suppressed address, and leaves the state as it was', async () => {
    await call('POST', '/suppressions', { address: 'ada@example.com' });
    expect(errorCode((await joins('ada@example.com')) as never)).toBe('recipient_suppressed');
    expect(await h.ctx.db.select().from(emailMessages)).toHaveLength(0);
  });
});
