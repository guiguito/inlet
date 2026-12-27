import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { WORDS_LANGUAGES, wordsFor } from '@inlet/shared/email';
import { emailConsentRecords, emailContacts, emailLists, emailMessageEvents, emailMessages, emailOptOuts, emailSubscriptions, type EmailDatabaseRow, type EmailListRow } from '../../src/db/schema.js';
import { linkPath, writeLinkToken } from '../../src/services/email/public-tokens.js';
import { addressHash } from '../../src/services/email/suppressions.js';
import { asAdmin, createProject, errorCode } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { emailPeople } from '../setup/email.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, countersAndTruth, databaseRow, deliver, marketingVersion, messagesOf, stageBulk } from '../setup/mail.js';
import { fill, linkOf, press, visit } from '../setup/public.js';

/**
 * The unsubscribe page and the preference centre (Email PRD EM-040 to EM-046, 7.1), with the criteria of section
 * 12 "Contacts and consent" and "Deployment" that name them, and what somebody hostile may try.
 */
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const ONE_CLICK = 'List-Unsubscribe=One-Click';

describe('public email pages', () => {
  let h: Harness;
  let projectId: string;
  let id: string;
  let database: EmailDatabaseRow;
  let updates: EmailListRow;
  let fake: FakeProvider;
  const lines: string[] = [];
  const call = (method: Method, path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const people = emailPeople(call);

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]!, INLET_PUBLIC_URL: 'https://inlet.example.com' }, { log: pino({ level: 'info' }, { write: (line: string) => void lines.push(line) }) });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    lines.length = 0;
    projectId = await createProject(h, 'Shop');
    id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json().id;
    database = await databaseRow(h.ctx, id);
    [updates] = (await h.ctx.db.select().from(emailLists)) as [EmailListRow];
  });

  const on = (address: string, lists: string[] = ['product-updates'], more: Record<string, unknown> = {}) => people.upsert({ address, subscriptions: lists.map((list) => ({ list, consent: 'x' })), ...more });
  const list = async (name: string, more: Record<string, unknown> = {}): Promise<EmailListRow> => (await h.ctx.db.select().from(emailLists).where(eq(emailLists.id, (await people.list({ name, ...more })).id)))[0]!;
  const row = async (address: string) => (await h.ctx.db.select().from(emailContacts).where(eq(emailContacts.addressNormalized, address)))[0]!;
  const states = async (address: string): Promise<Record<string, string>> => Object.fromEntries((await h.ctx.db.select({ key: emailLists.key, state: emailSubscriptions.state }).from(emailSubscriptions).innerJoin(emailLists, eq(emailLists.id, emailSubscriptions.listId)).where(eq(emailSubscriptions.contactId, (await row(address)).id))).map(({ key, state }) => [key, state]));
  const unsubscribeLink = (address: string, more = {}) => linkOf(h.ctx, database, 'unsubscribe', address, { listId: updates.id, ...more });
  const preferencesLink = (address: string, more = {}) => linkOf(h.ctx, database, 'preferences', address, { listId: updates.id, ...more });
  const oneClick = (url: string, body = ONE_CLICK, headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' }) => h.app.inject({ method: 'POST', url, headers, payload: body });
  const figure = async (name: string) => Number((await h.ctx.db.execute<{ n: string }>(sql`select coalesce(sum(${sql.identifier(name)}), 0) as n from email_counters where email_database_id = ${id} and dimension = 'total'`)).rows[0]!.n);
  /** `n` marketing messages, delivered to the fake provider: their real links. */
  const campaign = async (n: number) => {
    const { senderId, domain } = await connectFake(h.ctx, id);
    await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), n);
    await deliver(h.ctx);
    return fake.accepted.map((sent) => ({ address: sent.to.address, reference: sent.reference, text: sent.text, link: new URL(sent.headers.find(({ name }) => name === 'List-Unsubscribe')!.value.slice(1, -1)).pathname }));
  };

  describe('unsubscribing (EM-041, EM-042, EM-044, EM-045)', () => {
    it('one click leaves the list at once: both encodings, no cookie, no redirect, harmless when repeated', async () => {
      const boundary = 'x-boundary';
      const multipart = `--${boundary}\r\ncontent-disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--${boundary}--\r\n`;
      const bodies: [string, Record<string, string>][] = [[ONE_CLICK, { 'content-type': 'application/x-www-form-urlencoded' }], [multipart, { 'content-type': `multipart/form-data; boundary=${boundary}` }], ['', {}], ['--broken', { 'content-type': 'multipart/form-data' }], ['{}', { 'content-type': 'application/json' }],
        [ONE_CLICK, {}], [ONE_CLICK, { 'content-type': '' }], [ONE_CLICK, { 'content-type': 'form' }], [ONE_CLICK, { 'content-type': 'a/b/c' }], [ONE_CLICK, { 'content-type': 'application/x-www-form-urlencoded; charset="' }]];
      for (const [index, [body, headers]] of bodies.entries()) {
        const address = `p${index}@example.com`;
        await on(address);
        const link = await unsubscribeLink(address);
        for (let again = 0; again < 3; again += 1) {
          const answer = await oneClick(link, body, headers);
          expect([answer.statusCode, answer.headers['set-cookie'], answer.headers.location]).toEqual([200, undefined, undefined]);
        }
        expect(await states(address)).toEqual({ 'product-updates': 'unsubscribed' });
        const records = await h.ctx.db.select().from(emailConsentRecords).where(and(eq(emailConsentRecords.contactId, (await row(address)).id), eq(emailConsentRecords.state, 'unsubscribed')));
        expect(records).toMatchObject([{ source: 'mail_client', pageAddress: 'https://inlet.example.com/e/u' }]);
      }
    });

    it('a program that opens every link of a message changes nothing', async () => {
      const [message] = await campaign(1);
      const links = [...message!.text.matchAll(/https:\/\/inlet\.example\.com(\/e\/[^\s)]+)/g)].map(([, path]) => path!);
      expect(links.length).toBeGreaterThanOrEqual(2);
      for (const link of [...links, message!.link]) for (const method of ['GET', 'HEAD'] as const) expect((await visit(h.app, link, {}, method)).statusCode).toBe(200);
      expect(await states(message!.address)).toEqual({ 'product-updates': 'subscribed' });
      expect(await figure('unsubscribed')).toBe(0);
    });

    it('counts for the sending whose message carried the link, once, with its reason, and no longer when undone', async () => {
      const [first, second] = await campaign(2);
      await oneClick(first!.link);
      await oneClick(first!.link);
      expect(await figure('unsubscribed')).toBe(1);
      const page = await press(h.app, second!.link, fill((await visit(h.app, second!.link)).body, 'leave'));
      expect(page.body).toContain('You are unsubscribed.');
      expect(await figure('unsubscribed')).toBe(2);
      await press(h.app, second!.link, { act: 'reason', reason: 'too_many' });
      const thanked = await press(h.app, second!.link, { act: 'reason', reason: 'not_relevant' });
      expect(thanked.body).toContain('Your answer is saved.');
      expect([await figure('unsubscribed_too_many'), await figure('unsubscribed_not_relevant')]).toEqual([0, 1]);
      expect((await h.ctx.db.select().from(emailConsentRecords).where(eq(emailConsentRecords.reason, 'not_relevant')))).toMatchObject([{ messageId: second!.reference, state: 'unsubscribed', placement: 'unsubscribe' }]);
      const undone = await press(h.app, second!.link, fill(page.body, 'undo'));
      expect(undone.body).toMatch(/You are subscribed to <bdi>Product updates<\/bdi> again\./);
      expect(await states(second!.address)).toEqual({ 'product-updates': 'subscribed' });
      expect([await figure('unsubscribed'), await figure('unsubscribed_not_relevant')]).toEqual([1, 0]);
      expect(await h.ctx.db.select().from(emailMessageEvents).where(eq(emailMessageEvents.type, 'unsubscribed'))).toHaveLength(1);
      const { counted, truth } = await countersAndTruth(h.ctx, id);
      expect(counted).toEqual(truth);
    });

    it('works after the message, the contact, its address or the list has gone (EM-042, EM-037)', async () => {
      const sent = await campaign(4);
      const [retention, deleted, moved, listless] = sent as [typeof sent[0], typeof sent[0], typeof sent[0], typeof sent[0]];
      await h.ctx.db.delete(emailMessages).where(eq(emailMessages.id, retention.reference));
      await oneClick(retention.link);
      expect(await states(retention.address)).toEqual({ 'product-updates': 'unsubscribed' });
      await press(h.app, retention.link, { act: 'reason', reason: 'other' });
      await press(h.app, retention.link, { act: 'reason', reason: 'never_signed_up' });
      expect([await figure('unsubscribed'), await figure('unsubscribed_other'), await figure('unsubscribed_never_signed_up')]).toEqual([1, 0, 1]);
      await press(h.app, retention.link, { act: 'undo' });
      expect([await figure('unsubscribed'), await figure('unsubscribed_never_signed_up'), await states(retention.address)]).toEqual([0, 0, { 'product-updates': 'subscribed' }]);

      await call('DELETE', `/contacts/${(await row(deleted.address)).id}`);
      expect((await oneClick(deleted.link)).statusCode).toBe(200);
      expect((await people.batch([{ address: deleted.address, subscriptions: [{ list: 'product-updates', consent: 'x' }] }])).results[0].subscriptions[0].error.code).toBe('contact_unsubscribed');

      await call('PATCH', `/contacts/${(await row(moved.address)).id}`, { address: 'moved@new.example' });
      await people.subscribe(updates.id, { address: 'moved@new.example', consent: 'x' });
      const page = await oneClick(moved.link);
      expect(await states('moved@new.example')).toEqual({ 'product-updates': 'unsubscribed' });
      // Whoever reads the old mailbox now sees nothing of the contact, and brings nobody back: no undo is offered, and
      // one that is posted all the same says what is true and leaves the figures alone.
      const counted = await figure('unsubscribed');
      const again = await press(h.app, moved.link, { act: 'undo' });
      for (const { body } of [page, again]) expect([body.includes('new.example'), body.includes('value="undo"'), body.includes('You are unsubscribed.')]).toEqual([false, false, true]);
      expect([await states('moved@new.example'), await figure('unsubscribed')]).toEqual([{ 'product-updates': 'unsubscribed' }, counted]);

      await h.ctx.db.execute(sql`update email_sendings set state = 'sent', finished_at = now()`);
      await call('DELETE', `/lists/${updates.id}?confirm=Product%20updates`);
      for (const answer of [await visit(h.app, listless.link), await oneClick(listless.link)]) expect([answer.statusCode, answer.body.includes('You are unsubscribed.'), answer.body.includes('value="undo"')]).toEqual([200, true, false]);
    });

    it('an unsubscribe between staging and sending leaves the message skipped', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId), 2);
      const [first] = await messagesOf(h.ctx, id);
      await oneClick(await unsubscribeLink(first!.address!));
      await deliver(h.ctx);
      expect((await messagesOf(h.ctx, id)).map(({ state, stateReason }) => [state, stateReason])).toEqual([['skipped', 'not_subscribed'], ['accepted', null]]);
    });

    it('does not let an undo join a private list the team had taken the person off', async () => {
      const beta = await list('Beta');
      await on('ada@example.com', ['beta']);
      const link = await unsubscribeLink('ada@example.com', { listId: beta.id });
      await people.subscribe(beta.id, { address: 'ada@example.com', state: 'removed' });
      const page = await oneClick(link);
      expect(page.body).not.toContain('value="undo"');
      await press(h.app, link, { act: 'undo' });
      expect(await states('ada@example.com')).toEqual({ beta: 'unsubscribed' });
    });

    it('shows the page of a test and changes nothing (EM-442)', async () => {
      await on('ada@example.com');
      for (const purpose of ['unsubscribe', 'preferences', 'confirm'] as const) {
        const link = await linkOf(h.ctx, database, purpose, 'ada@example.com', { test: true });
        const act = { unsubscribe: 'leave', preferences: 'leave', confirm: 'confirm' }[purpose];
        const page = await visit(h.app, link);
        expect(page.statusCode).toBe(200);
        expect((await press(h.app, link, fill(page.body, act))).statusCode).toBe(200);
        for (const other of ['undo', 'reason', 'save']) await press(h.app, link, { act: other, reason: 'other', first_name: 'Eve', 'was.first_name': '' });
      }
      expect([await states('ada@example.com'), (await row('ada@example.com')).firstName, await h.ctx.db.select().from(emailOptOuts)]).toEqual([{ 'product-updates': 'subscribed' }, null, []]);
    });
  });

  describe('the preference centre (EM-040, EM-043)', () => {
    const save = async (link: string, changes: Parameters<typeof fill>[2]) => press(h.app, link, fill((await visit(h.app, link)).body, 'save', changes));

    it('shows the public lists and the private ones they are on, and saves what was touched alone', async () => {
      const news = await list('News', { public: true, description: 'Once a month', translations: { fr: { name: 'Nouvelles', description: 'Une fois par mois' } } });
      const beta = await list('Beta');
      await list('Secret');
      await on('ada@example.com', ['product-updates', 'beta'], { language: 'fr' });
      const link = await preferencesLink('ada@example.com');
      const page = (await visit(h.app, link)).body;
      expect(page).toContain('ada@example.com');
      expect(page).toContain('Nouvelles');
      expect(page).toContain('Une fois par mois');
      expect(page).toContain('Beta');
      expect(page).not.toContain('Secret');
      expect(page).toContain(wordsFor('fr').words.preferencesPage.leaveOnly);

      const before = await h.ctx.db.select().from(emailConsentRecords);
      const saved = await save(link, { first_name: '  Zoé <b> ' });
      expect(saved.body).toContain(wordsFor('fr').words.preferencesPage.saved);
      expect(await row('ada@example.com')).toMatchObject({ firstName: 'Zoé <b>', language: 'fr', trackingChoice: 'unknown', marketingPausedUntil: null });
      expect(await states('ada@example.com')).toEqual({ 'product-updates': 'subscribed', beta: 'subscribed' });
      expect(await h.ctx.db.select().from(emailConsentRecords)).toHaveLength(before.length);

      await save(link, { [`list.${news.id}`]: '1', [`list.${beta.id}`]: null });
      expect(await states('ada@example.com')).toEqual({ 'product-updates': 'subscribed', news: 'subscribed', beta: 'unsubscribed' });
      // A private list is left for good here.
      expect((await visit(h.app, link)).body).not.toContain('Beta');
      await press(h.app, link, { act: 'save', [`was.list.${beta.id}`]: '0', [`list.${beta.id}`]: '1' });
      expect(await states('ada@example.com')).toMatchObject({ beta: 'unsubscribed' });

      await save(link, { language: 'ar' });
      const arabic = (await visit(h.app, link)).body;
      expect(arabic).toContain('<html lang="ar" dir="rtl">');
      await save(link, { pause: '30' });
      const until = (await row('ada@example.com')).marketingPausedUntil!.getTime();
      expect(Math.round((until - Date.now()) / 86_400_000)).toBe(30);
      await save(link, {});
      expect((await row('ada@example.com')).marketingPausedUntil!.getTime()).toBe(until);
      await save(link, { pause: 'none' });
      expect((await row('ada@example.com')).marketingPausedUntil).toBeNull();
    });

    it('a page opened before undoes nothing done since', async () => {
      const news = await list('News', { public: true });
      await on('ada@example.com');
      const link = await preferencesLink('ada@example.com');
      const old = (await visit(h.app, link)).body;
      await save(link, { [`list.${news.id}`]: '1', first_name: 'Ada' });
      await press(h.app, link, fill(old, 'save', { pause: '90' }));
      expect(await states('ada@example.com')).toEqual({ 'product-updates': 'subscribed', news: 'subscribed' });
      expect((await row('ada@example.com')).firstName).toBe('Ada');
    });

    it('records the choice about tracking with the words shown, and lets the person change it either way (EM-251, EM-034)', async () => {
      await on('ada@example.com', ['product-updates'], { language: 'de', tracking: { choice: 'refused' } });
      const link = await preferencesLink('ada@example.com');
      await save(link, { tracking: 'granted' });
      await save(link, { tracking: 'refused' });
      const records = await h.ctx.db.select().from(emailConsentRecords).where(sql`${emailConsentRecords.state} in ('granted', 'refused')`).orderBy(emailConsentRecords.id);
      expect(records.map(({ state }) => state)).toEqual(['refused', 'granted', 'refused']);
      expect(records[1]).toMatchObject({ source: 'public_page', placement: 'preferences', language: 'de', wordingVersion: 'inlet-1', pageAddress: 'https://inlet.example.com/e/p' });
      expect(records[1]!.wording).toMatch(/^Darf .*\?$|erlauben|Erlauben/);
    });

    it('leaves everything and says why; after rejoining one list, a person receives that list alone', async () => {
      const news = await list('News', { public: true });
      await on('ada@example.com', ['product-updates', 'news']);
      const link = await preferencesLink('ada@example.com');
      const left = await press(h.app, link, fill((await visit(h.app, link)).body, 'leave'));
      expect(left.body).toContain('You will receive no more newsletters or announcements.');
      expect(await states('ada@example.com')).toEqual({ 'product-updates': 'unsubscribed', news: 'unsubscribed' });
      expect((await people.find({ address: 'ada@example.com' })).suppression).toBe('unsubscribed_all');
      await save(link, { [`list.${news.id}`]: '1' });
      expect(await states('ada@example.com')).toEqual({ 'product-updates': 'unsubscribed', news: 'subscribed' });
      expect((await people.find({ address: 'ada@example.com' })).suppression).toBeNull();
    });

    it('undoes leaving everything in one press, with every list it ended', async () => {
      await list('News', { public: true });
      await list('Beta');
      await on('ada@example.com', ['product-updates', 'beta']);
      const link = await preferencesLink('ada@example.com');
      const left = await press(h.app, link, { act: 'leave' });
      const thanked = await press(h.app, link, fill(left.body, 'reason', { reason: 'other' }));
      await press(h.app, link, fill(thanked.body, 'undo'));
      expect(await states('ada@example.com')).toEqual({ 'product-updates': 'subscribed', beta: 'subscribed' });
      expect((await people.find({ address: 'ada@example.com' })).suppression).toBeNull();
    });

    it('leaving everything counts, and is undone, for a person who was on no list (EM-044, EM-045)', async () => {
      const { senderId, domain } = await connectFake(h.ctx, id);
      await stageBulk(h.ctx, id, domain, await marketingVersion(h.ctx, id, senderId, 'service'), 1, { stream: 'service' });
      await h.ctx.db.delete(emailSubscriptions);
      await deliver(h.ctx);
      const link = /https:\/\/[^\s"]+(\/e\/p\/[\w.-]+)/.exec(fake.accepted[0]!.text)![1]!;
      const left = await press(h.app, link, { act: 'leave' });
      await press(h.app, link, { act: 'leave' });
      expect([await figure('unsubscribed'), (await h.ctx.db.select().from(emailOptOuts)).map(({ subject }) => subject)]).toEqual([1, ['unsubscribed_all']]);
      const thanked = await press(h.app, link, fill(left.body, 'reason', { reason: 'too_many' }));
      expect(await figure('unsubscribed_too_many')).toBe(1);
      const undone = await press(h.app, link, fill(thanked.body, 'undo'));
      expect(undone.body).toContain('Your preferences are saved.');
      expect([await figure('unsubscribed'), await figure('unsubscribed_too_many'), await h.ctx.db.select().from(emailOptOuts), (await people.find({ address: 'p1@example.com' })).suppression]).toEqual([0, 0, [], null]);
    });

    it('selects the language messages come in for a contact who has none of their own', async () => {
      await call('PATCH', '', { defaultLanguage: 'fr' });
      await on('ada@example.com');
      const link = await preferencesLink('ada@example.com');
      const page = (await visit(h.app, link)).body;
      expect(fill(page, 'save').language).toBe('fr');
      await press(h.app, link, fill(page, 'save', { first_name: 'Ada' }));
      expect((await row('ada@example.com')).language).toBeNull();
      await save(link, { language: 'en' });
      expect((await row('ada@example.com')).language).toBe('en');
    });

    it('shows nothing of a contact to whoever has the address they left, and lets it leave', async () => {
      await on('old@example.com', ['product-updates'], { firstName: 'Ada' });
      const link = await preferencesLink('old@example.com');
      await call('PATCH', `/contacts/${(await row('old@example.com')).id}`, { address: 'new@example.com' });
      await people.subscribe(updates.id, { address: 'new@example.com', consent: 'x' });
      const page = (await visit(h.app, link)).body;
      for (const secret of ['Ada', 'new@example.com', 'Product updates']) expect(page).not.toContain(secret);
      await press(h.app, link, { act: 'save', first_name: 'Eve', 'was.first_name': '', tracking: 'granted' });
      expect(await row('new@example.com')).toMatchObject({ firstName: 'Ada', trackingChoice: 'unknown' });
      await press(h.app, link, { act: 'leave' });
      expect((await states('new@example.com'))['product-updates']).toBe('unsubscribed');
    });

    it('refuses what the page could not have sent, and changes nothing', async () => {
      await on('ada@example.com');
      const link = await preferencesLink('ada@example.com');
      for (const fields of [{ act: 'save', first_name: 'x'.repeat(5_000) }, { act: 'save', language: 'xx' }, { act: 'nonsense' }]) expect((await press(h.app, link, { ...fields, [`was.list.${updates.id}`]: '1' })).statusCode).toBe(400);
      expect(await states('ada@example.com')).toEqual({ 'product-updates': 'subscribed' });
    });
  });

  it.each(WORDS_LANGUAGES)('every page is whole in %s, with its direction', async (language) => {
    await on('ada@example.com', ['product-updates'], { language });
    const dir = language === 'ar' ? 'rtl' : 'ltr';
    const link = await unsubscribeLink('ada@example.com');
    for (const page of [await visit(h.app, link), await visit(h.app, await preferencesLink('ada@example.com')), await press(h.app, link, { act: 'leave' })]) {
      expect(page.body).toContain(`<html lang="${language}" dir="${dir}">`);
      expect(page.body).not.toMatch(/\{\w+\}|undefined|\[object/);
    }
  });

  describe('against somebody hostile (EM-046, section 11)', () => {
    it('sends each page and redirect with what keeps its token to itself', async () => {
      await on('ada@example.com');
      const pages = [await visit(h.app, await unsubscribeLink('ada@example.com')), await visit(h.app, await preferencesLink('ada@example.com')), await visit(h.app, '/e/u/nonsense'), await visit(h.app, '/e/c/nonsense')];
      for (const { headers, body } of pages) {
        expect(headers).toMatchObject({ 'cache-control': expect.stringContaining('no-store'), 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' });
        expect(headers['content-security-policy']).toMatch(/^default-src 'none'; style-src 'sha256-[\w+/=]+'; img-src data: [^;]*; form-action 'self'; base-uri 'none'; frame-ancestors 'none'$/);
        expect(headers['set-cookie']).toBeUndefined();
        expect(body).toContain('<meta name="robots" content="noindex,nofollow">');
        // No script, and nothing loaded from anywhere.
        expect(body).not.toMatch(/<script|<iframe|<link rel="stylesheet"|\son\w+=|style="|@import|url\(/i);
      }
    });

    it('takes no token for another purpose, of another database, altered, or cut', async () => {
      await on('ada@example.com');
      const otherId = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Other' })).json().id;
      const other = await databaseRow(h.ctx, otherId);
      const contact = await row('ada@example.com');
      const subject = { contactId: contact.id, addressHash: contact.addressHash, listId: updates.id, sendingId: null, messageId: null, test: false };
      const good = writeLinkToken(database, 'unsubscribe', subject);
      const [payload, signature] = good.split('.') as [string, string];
      const altered = Buffer.from(JSON.stringify([id, contact.id, contact.addressHash, null, null, null, 0])).toString('base64url');
      const bad = [
        `/e/p/${good}`, `/e/c/${good}`, `/e/l/${good}`, `/e/o/${good}`, linkPath('unsubscribe', writeLinkToken(database, 'preferences', subject)),
        `/e/u/${writeLinkToken({ id, signingSecret: other.signingSecret }, 'unsubscribe', subject)}`, `/e/u/${writeLinkToken({ id: otherId, signingSecret: database.signingSecret }, 'unsubscribe', subject)}`,
        `/e/u/${altered}.${signature}`, `/e/u/${payload}.`, `/e/u/${payload}`, `/e/u/${payload}.${signature}.x`, `/e/u/${payload}.${signature.slice(0, -2)}`,
        `/e/u/${Buffer.from('["\\u0000",null,"x",null,null,null,0]').toString('base64url')}.x`, `/e/u/${Buffer.from('{"0":1}').toString('base64url')}.x`,
        '/e/l/lnk_unknown', '/e/l/https:%2F%2Fevil.example', '/e/o/lnk_x.msg_1.sig', '/e/c/%00', `/e/w/${good}`,
        // What a mail program glued to it, and what nobody ever wrote.
        ...['u', 'p', 'c', 'w', 'l', 'o'].flatMap((page) => [`/e/${page}/${good}${'x'.repeat(200)}`, `/e/${page}/${'a.'.repeat(2_000)}`]),
      ];
      for (const url of bad) {
        const page = await visit(h.app, url);
        expect([page.statusCode, page.headers['referrer-policy'], (await oneClick(url)).statusCode], url).toEqual([404, 'no-referrer', 404]);
      }
      expect(await states('ada@example.com')).toEqual({ 'product-updates': 'subscribed' });
      // The other database's own token acts there alone.
      const elsewhere = `/e/u/${writeLinkToken(other, 'unsubscribe', { ...subject, addressHash: addressHash(other, { key: 'ada@example.com' }) })}`;
      expect((await oneClick(elsewhere)).statusCode).toBe(200);
      expect(await states('ada@example.com')).toEqual({ 'product-updates': 'subscribed' });
    });

    it('writes names, lists and brands as text, whatever they hold', async () => {
      const evil = '"><script>alert(1)</script><img src=x onerror=alert(1)>{list}{{first_name}}';
      await call('PATCH', `/lists/${updates.id}`, { name: evil.slice(0, 200), description: evil });
      const brand = (await call('POST', '/brands', { name: `</title></style>${evil}`.slice(0, 120) })).json();
      await h.ctx.db.execute(sql`update email_senders set brand_id = ${brand.id}, from_name = ${evil}`);
      await on('ada@example.com', ['product-updates'], { firstName: evil.slice(0, 100) });
      const link = await preferencesLink('ada@example.com');
      const unsubscribe = await unsubscribeLink('ada@example.com');
      const pages = [await visit(h.app, link), await visit(h.app, unsubscribe), await press(h.app, unsubscribe, { act: 'leave' }), await press(h.app, link, { act: 'reason', reason: 'other', ended: evil }), await visit(h.app, '/e/u/x', { 'accept-language': evil })];
      for (const { body } of pages) {
        expect(body).not.toMatch(/<script|<img src=x/i);
        expect(body.match(/<style>/g)).toHaveLength(1);
      }
      expect(pages[0]!.body).toContain('&lt;script&gt;');
      expect(fill(pages[0]!.body, 'save').first_name).toBe(evil.slice(0, 100));
    });

    it('puts nothing a request or a team wrote in a header', async () => {
      await on('ada@example.com');
      const answer = await visit(h.app, `${await unsubscribeLink('ada@example.com')}%0d%0aset-cookie:%20a=b`, { 'accept-language': 'fr-CA;q=1, "><script>' });
      expect([answer.statusCode, answer.headers['set-cookie'], answer.headers['content-language']]).toEqual([404, undefined, 'fr']);
    });

    it('acts for whoever holds the link and for nobody else: a session of Inlet, another site and a guess change nothing', async () => {
      await on('ada@example.com');
      const contact = await row('ada@example.com');
      const link = await preferencesLink('ada@example.com');
      // A form on another site can post, but it has no token, and a cookie stands for none.
      for (const guess of [contact.id, `${contact.id}.${contact.addressHash}`, id, '']) expect((await press(h.app, `/e/p/${guess}`, { act: 'leave' }, { cookie: h.cookie, origin: 'https://evil.example' })).statusCode).toBe(404);
      expect(await states('ada@example.com')).toEqual({ 'product-updates': 'subscribed' });
      const answer = await press(h.app, link, { act: 'nothing' }, { origin: 'https://evil.example' });
      expect(answer.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('answers the same for an address that is a contact and one that never was', async () => {
      await on('ada@example.com');
      const [known, unknown] = [await visit(h.app, await unsubscribeLink('ada@example.com')), await visit(h.app, await unsubscribeLink('nobody@example.com'))];
      expect(unknown.body).toBe(known.body);
    });

    it('stops with its email database, at once (EM-004)', async () => {
      await on('ada@example.com');
      const link = await unsubscribeLink('ada@example.com');
      await call('DELETE', '?confirm=Harbour');
      expect([(await visit(h.app, link)).statusCode, (await oneClick(link)).statusCode]).toEqual([404, 404]);
    });

    it('logs the pattern of the route, and no token, address or agent', async () => {
      await on('ada@example.com');
      const link = await unsubscribeLink('ada@example.com');
      lines.length = 0;
      await visit(h.app, link, { 'user-agent': 'A reader', 'x-forwarded-for': '203.0.113.9' });
      await oneClick(link);
      await visit(h.app, `${link}x`);
      await visit(h.app, await preferencesLink('ada@example.com'));
      const [version] = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_senders where email_database_id = ${id}`)).rows;
      await marketingVersion(h.ctx, id, version!.id, 'service', '[a](https://shop.example/a)');
      const tracked = (await h.ctx.db.execute<{ id: string }>(sql`select id from email_links where email_links.tracked`)).rows[0]!.id;
      const about = { 'user-agent': 'A reader', 'x-forwarded-for': '203.0.113.9', referer: 'https://mail.example/ada', cookie: 'a=cookie' };
      for (const [path, status] of [[`/e/l/${tracked}`, 302], [`/e/l/${tracked}.msg_1.forged`, 404], ['/e/o/lnk_none', 404], ['/e/c/a-secret-of-a-confirmation', 404]] as const) expect((await visit(h.app, path, about)).statusCode).toBe(status);
      // And when something breaks, with the values of the query that failed.
      await h.ctx.db.execute(sql`alter table email_opt_outs rename to email_opt_outs_away`);
      try {
        for (const answer of [await visit(h.app, link, about), await press(h.app, link, { act: 'leave' }, about), await press(h.app, await preferencesLink('ada@example.com'), { act: 'leave' }, about)]) expect([answer.statusCode, answer.body.includes('Your request could not be completed.')]).toEqual([500, true]);
      } finally {
        await h.ctx.db.execute(sql`alter table email_opt_outs_away rename to email_opt_outs`);
      }
      const log = lines.join('\n');
      for (const pattern of ['/e/u/:token', '/e/l/:token', '/e/c/:token', 'a public email page failed']) expect(log).toContain(pattern);
      for (const secret of [link.slice(5), link.slice(5, 40), 'A reader', '203.0.113.9', '127.0.0.1', 'ada@example.com', 'mail.example', 'a=cookie', tracked, 'forged', 'a-secret-of', (await row('ada@example.com')).addressHash]) expect(log, secret).not.toContain(secret);
    });
  });

  it('is not in the OpenAPI document, and leaves the errors of the API as they were', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/openapi.json' })).body).not.toContain('"/e/');
    expect(errorCode((await call('GET', '/lists/lst_nope')) as never)).toBe('not_found');
  });
});

describe('the limits of the public email pages (7.1)', () => {
  const setup = async (proxies: string) => {
    const h = await createHarness({ INLET_DISABLE_RATE_LIMITS: 'false', INLET_TRUSTED_PROXIES: proxies });
    const projectId = await createProject(h, 'Shop');
    const id = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json().id as string;
    const database = await databaseRow(h.ctx, id);
    const [updates] = await h.ctx.db.select().from(emailLists);
    return { h, id, database, updates: updates! };
  };

  it('a thousand one-click unsubscribes a minute from one address all succeed', async () => {
    const { h, id, database, updates } = await setup('true');
    try {
      const contacts = Array.from({ length: 1_200 }, (_, i) => ({ id: `ctc_l${i}`, key: `l${i}@example.com`, hash: addressHash(database, { key: `l${i}@example.com` }) }));
      await h.ctx.db.execute(sql`insert into email_contacts (id, email_database_id, address, address_normalized, address_hash, source) select id, ${id}, key, key, hash, 'import' from jsonb_to_recordset(${JSON.stringify(contacts)}::jsonb) r (id text, key text, hash text)`);
      await h.ctx.db.execute(sql`insert into email_subscriptions (contact_id, list_id, state, source) select id, ${updates.id}, 'subscribed', 'import' from email_contacts`);
      const began = Date.now();
      const statuses: number[] = [];
      for (let at = 0; at < contacts.length; at += 50) {
        statuses.push(...(await Promise.all(contacts.slice(at, at + 50).map(async ({ id: contactId, hash }) => {
          const url = `/e/u/${writeLinkToken(database, 'unsubscribe', { contactId, addressHash: hash, listId: updates.id, sendingId: null, messageId: null, test: false })}`;
          return (await h.app.inject({ method: 'POST', url, headers: { 'x-forwarded-for': '198.51.100.7', 'content-type': 'application/x-www-form-urlencoded' }, payload: ONE_CLICK })).statusCode;
        }))));
      }
      expect(new Set(statuses)).toEqual(new Set([200]));
      expect(Date.now() - began).toBeLessThan(60_000);
      expect(await h.ctx.db.$count(emailSubscriptions, eq(emailSubscriptions.state, 'unsubscribed'))).toBe(1_200);
    } finally {
      await h.close();
    }
  });

  it.each([['true', true], ['false', false]])('with trusted proxies %s, limits the other pages for each address: %s', async (proxies, limited) => {
    const { h, database, updates } = await setup(proxies);
    try {
      const url = await linkOf(h.ctx, database, 'preferences', 'ada@example.com', { listId: updates.id });
      const from = (address: string) => visit(h.app, url, { 'x-forwarded-for': address });
      const statuses: number[] = [];
      for (let i = 0; i < 70; i += 1) statuses.push((await from('198.51.100.7')).statusCode);
      expect(statuses.filter((status) => status === 429).length).toBe(limited ? 10 : 0);
      if (!limited) return;
      const refused = await from('198.51.100.7');
      expect([refused.headers['retry-after'], refused.body.includes('Too many requests.')]).toEqual([expect.stringMatching(/^\d+$/), true]);
      expect((await from('198.51.100.8')).statusCode).toBe(200);
      // Leaving is never refused for it.
      const leave = await linkOf(h.ctx, database, 'unsubscribe', 'ada@example.com', { listId: updates.id });
      const pressed = async (act: string) => (await press(h.app, leave, { act, reason: 'other' }, { 'x-forwarded-for': '198.51.100.7' })).statusCode;
      // Nor is showing the page that carries the button (hub 7.1).
      expect((await visit(h.app, leave, { 'x-forwarded-for': '198.51.100.7' })).statusCode).toBe(200);
      expect([await pressed('leave'), await pressed('undo'), await pressed('reason'), await pressed('leave')]).toEqual([200, 429, 429, 200]);
    } finally {
      await h.close();
    }
  });

  it('refuses nobody who leaves from the preference centre, everything or one list, and keeps its limit for the rest of the form', async () => {
    const { h, id, database, updates } = await setup('true');
    try {
      const people = emailPeople((method, path, body) => asAdmin(h, method as Method, `/v1/email-databases/${id}${path}`, body));
      const other = (await people.list({ name: 'Offers', public: true })).id;
      await people.upsert({ address: 'ada@example.com', firstName: 'A', subscriptions: [{ list: 'product-updates', consent: 'x' }] });
      const url = await linkOf(h.ctx, database, 'preferences', 'ada@example.com', { listId: updates.id });
      const from = { 'x-forwarded-for': '198.51.100.7' };
      const now = async () => {
        const [contact] = await h.ctx.db.select().from(emailContacts);
        return { name: contact!.firstName, tracking: contact!.trackingChoice, lists: Object.fromEntries((await h.ctx.db.select().from(emailSubscriptions)).map(({ listId, state }) => [listId === updates.id ? 'updates' : 'other', state])) };
      };
      const shown = (await visit(h.app, url, from)).body;
      while ((await visit(h.app, url, from)).statusCode !== 429);

      // One list and nothing else: as if there were no limit.
      const alone = fill(shown, 'save', { [`list.${updates.id}`]: null });
      const left = await press(h.app, url, alone, from);
      expect([left.statusCode, left.body.includes('Your preferences are saved.')]).toEqual([200, true]);
      expect(await now()).toMatchObject({ name: 'A', lists: { updates: 'unsubscribed' } });

      // Among other changes: it is left, the others wait, and the page shows which.
      await h.ctx.db.update(emailSubscriptions).set({ state: 'subscribed' });
      const mixed = await press(h.app, url, { ...alone, [`list.${other}`]: '1', first_name: 'Ada', tracking: 'granted', pause: '30' }, from);
      expect([mixed.statusCode, mixed.headers['retry-after']]).toEqual([429, expect.stringMatching(/^\d+$/)]);
      expect(mixed.body).toContain('role="alert">Too many requests. Wait a minute, then try again.');
      expect(mixed.body).toContain('name="first_name" value="A"');
      expect(await now()).toEqual({ name: 'A', tracking: 'unknown', lists: { updates: 'unsubscribed' } });

      // What leaves nothing is refused as before, a name, a refusal, an undo and an act that is none.
      for (const fields of [{ ...fill(shown, 'save'), first_name: 'Ada' }, { ...fill(shown, 'save'), tracking: 'refused' }, fill(shown, 'save'), { act: 'undo', ended: updates.id }, { act: 'reason', reason: 'other' }, { act: 'other' }]) {
        expect((await press(h.app, url, fields, from)).statusCode, JSON.stringify(fields)).toBe(429);
      }
      expect(await now()).toEqual({ name: 'A', tracking: 'unknown', lists: { updates: 'unsubscribed' } });

      // Everything, more often than the ceiling of the platform allows an address in a minute.
      await h.ctx.db.update(emailSubscriptions).set({ state: 'subscribed' });
      const statuses = new Set<number>();
      for (let n = 0; n < 1_050; n += 50) for (const answer of await Promise.all(Array.from({ length: 50 }, () => press(h.app, url, { act: 'leave' }, from)))) statuses.add(answer.statusCode);
      expect(statuses).toEqual(new Set([200]));
      expect((await now()).lists).toEqual({ updates: 'unsubscribed' });
      expect(await h.ctx.db.$count(emailOptOuts, eq(emailOptOuts.subject, 'unsubscribed_all'))).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('one link gives back ten times an hour, whatever the proxy; leaving is never refused, and repeated writes no record', async () => {
    const { h, id, database, updates } = await setup('false');
    try {
      const people = emailPeople((method, path, body) => asAdmin(h, method as Method, `/v1/email-databases/${id}${path}`, body));
      for (const address of ['ada@example.com', 'bea@example.com']) await people.upsert({ address, subscriptions: [{ list: 'product-updates', consent: 'x' }] });
      const [ada] = await h.ctx.db.select().from(emailContacts).where(eq(emailContacts.addressNormalized, 'ada@example.com'));
      const records = () => h.ctx.db.$count(emailConsentRecords, eq(emailConsentRecords.contactId, ada!.id));
      const state = async () => (await h.ctx.db.select().from(emailSubscriptions).where(eq(emailSubscriptions.contactId, ada!.id)))[0]!.state;
      const links = (address: string, more = {}) => Promise.all((['unsubscribe', 'preferences'] as const).map((purpose) => linkOf(h.ctx, database, purpose, address, { listId: updates.id, messageId: 'msg_1', ...more }))) as Promise<[string, string]>;
      const [leaving, preferences] = await links('ada@example.com');

      for (let n = 0; n < 10; n += 1) {
        expect((await press(h.app, leaving, { act: 'leave' })).statusCode).toBe(200);
        // The two links of a message are one: an undo, and the list ticked again.
        const back = n % 2 === 0 ? await press(h.app, leaving, { act: 'undo' }) : await press(h.app, preferences, fill((await visit(h.app, preferences)).body, 'save', { [`list.${updates.id}`]: '1' }));
        expect([back.statusCode, await state()]).toEqual([200, 'subscribed']);
      }
      const before = await records();
      for (let n = 0; n < 3; n += 1) expect((await press(h.app, leaving, { act: 'leave' })).statusCode).toBe(200);
      for (let n = 0; n < 3; n += 1) expect((await press(h.app, preferences, { act: 'leave' })).statusCode).toBe(200);
      expect([await state(), await records()]).toEqual(['unsubscribed', before + 1]);

      const refused = await press(h.app, leaving, { act: 'undo' });
      expect([refused.statusCode, refused.body.includes('Too many requests.')]).toEqual([429, true]);
      const seconds = Number(refused.headers['retry-after']);
      expect(seconds).toBeGreaterThan(3_000);
      // The true wait, in their language.
      expect(refused.body).toContain(`Wait ${Math.ceil(seconds / 60)} minutes, then try again.`);
      await h.ctx.db.update(emailContacts).set({ language: 'fr' }).where(eq(emailContacts.id, ada!.id));
      expect((await press(h.app, leaving, { act: 'undo' })).body).toMatch(/Patientez \d+ minutes, puis réessayez\./);
      await h.ctx.db.update(emailContacts).set({ language: null }).where(eq(emailContacts.id, ada!.id));
      expect((await press(h.app, preferences, { act: 'undo', ended: updates.id })).statusCode).toBe(429);
      // What the form refuses, and what it says of the person, is saved; what it agrees to is not.
      const mixed = fill((await visit(h.app, preferences)).body, 'save', { [`list.${updates.id}`]: '1', tracking: 'granted', first_name: 'Ada' });
      const part = await press(h.app, preferences, mixed);
      expect([part.statusCode, part.headers['retry-after']]).toEqual([429, expect.stringMatching(/^3\d{3}$/)]);
      // The page shows what was saved of it.
      expect(part.body).toMatch(/role="alert">Too many requests\. Wait \d+ minutes, then try again\./);
      expect(part.body).toContain('name="first_name" value="Ada"');
      expect(part.body).not.toContain('Your preferences are saved.');
      expect([await state(), await records()]).toEqual(['unsubscribed', before + 1]);
      expect((await h.ctx.db.select().from(emailContacts).where(eq(emailContacts.id, ada!.id)))[0]).toMatchObject({ firstName: 'Ada', trackingChoice: ada!.trackingChoice });
      expect((await press(h.app, preferences, fill((await visit(h.app, preferences)).body, 'save', { tracking: 'refused' }))).statusCode).toBe(200);

      // Neither another message of theirs nor another person is refused for it.
      for (const [link] of [await links('ada@example.com', { messageId: 'msg_2' }), await links('bea@example.com')]) {
        await press(h.app, link!, { act: 'leave' });
        expect((await press(h.app, link!, { act: 'undo' })).statusCode).toBe(200);
      }

      // An hour later it may again, whatever the time of day became.
      const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 3_600_000);
      expect((await press(h.app, leaving, { act: 'undo' })).statusCode).toBe(200);
      clock.mockRestore();
    } finally {
      await h.close();
    }
  });

  it('limits what is not ours, whatever the proxy, and refuses no valid link for it', async () => {
    const { h, database, updates } = await setup('false');
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 70; i += 1) statuses.push((await visit(h.app, `/e/${['u', 'p', 'c', 'l', 'o'][i % 5]}/guess${i}`)).statusCode);
      expect([statuses.filter((status) => status === 404).length, statuses.filter((status) => status === 429).length]).toEqual([60, 10]);
      expect((await visit(h.app, await linkOf(h.ctx, database, 'unsubscribe', 'ada@example.com', { listId: updates.id }))).statusCode).toBe(200);
    } finally {
      await h.close();
    }
  });
});
