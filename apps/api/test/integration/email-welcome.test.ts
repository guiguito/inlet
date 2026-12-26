import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { emailActivity, emailContacts, emailLists, emailMessages, emailSubscriptions, type EmailDatabaseRow } from '../../src/db/schema.js';
import type { Proof } from '../../src/services/email/consent.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { runImports } from '../../src/services/email/imports.js';
import { forgetReach } from '../../src/services/email/key-ceilings.js';
import { forgetSendRates } from '../../src/services/email/messages.js';
import { runEmailRetention } from '../../src/services/email/retention.js';
import { personJoins, personLeaves } from '../../src/services/email/subscriptions.js';
import { errorCode } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { countersAndTruth, databaseRow, deliver } from '../setup/mail.js';
import { press } from '../setup/public.js';

/** Welcome messages (Email Newsletters EM-465, EM-453, EM-454; Email EM-024, EM-036, EM-150, EM-151). */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const PERSON: Proof = { source: 'public_page', actor: { userId: null, credentialId: null }, placement: 'form' };
const WORDS = { en: { subject: 'Hello from {{list_name}}', preheader: '', markdown: 'Hi {{first_name | "there"}}, read [the first one](https://example.com/one).' } };

describe('email welcome messages', () => {
  let h: Harness;
  let c: Campaigns;
  let fake: FakeProvider;
  let database: EmailDatabaseRow;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]!, INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    forgetReach();
    forgetSendRates();
    fake = installFakeProvider();
    c = await campaigns(h);
    await c.ok('PATCH', `/lists/${c.listId}`, { welcomeOn: true });
    database = await databaseRow(h.ctx, c.id);
  });

  const welcomes = async (address?: string) => (await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.sendingKind, 'welcome'))).filter((one) => address === undefined || one.addressNormalized === address);
  const contactRow = async (address: string) => (await h.ctx.db.select().from(emailContacts).where(eq(emailContacts.addressNormalized, address)))[0]!;
  const listRow = async (id = c.listId) => (await h.ctx.db.select().from(emailLists).where(eq(emailLists.id, id)))[0]!;
  const joins = (address: string, more: Json = {}, list = c.listId) => c.ok('POST', '/contacts', { address, ...more, subscriptions: [{ list, consent: 'At the counter' }] });
  const person = async (address: string, act: 'joins' | 'leaves', list = c.listId) => {
    const [contact, row] = [await contactRow(address), await listRow(list)];
    await contactTransaction(h.ctx, (tx) => (act === 'joins' ? personJoins : personLeaves)(tx, { database, contact, list: row, proof: PERSON }) as Promise<unknown>);
  };
  const confirmLink = (address: string) => /https:\/\/[^\s"]+(\/e\/c\/[\w-]+)/.exec(fake.accepted.filter(({ to }) => to.address === address).at(-1)!.text)![1]!;
  const single = async (more: Json = {}) => (await c.ok('POST', '/lists', { name: 'Tides', doubleOptIn: false, ...more })).id as string;

  it('a welcome is sent once, when they confirm, and again never, even after leaving and returning', async () => {
    await c.ok('POST', '/contacts', { address: 'ada@example.com', firstName: 'Ada', language: 'fr', subscriptions: [{ list: c.listId }] });
    await deliver(h.ctx);
    expect(await welcomes()).toEqual([]);
    expect((await press(h.app, confirmLink('ada@example.com'), { act: 'confirm' })).statusCode).toBe(200);
    await deliver(h.ctx);
    const [sent] = fake.accepted.slice(1);
    expect(sent).toMatchObject({ to: { address: 'ada@example.com' }, subject: 'Votre abonnement à Product updates est actif' });
    // Marketing of its list: it can be left in one press, and shows who writes.
    expect(sent!.headers.map(({ name }) => name)).toEqual(expect.arrayContaining(['List-Unsubscribe', 'List-Unsubscribe-Post']));
    expect(sent!.html).toContain('1 Quay Street');
    expect(await welcomes()).toMatchObject([{ stream: 'marketing', listId: c.listId, sendingId: c.listId, state: 'accepted', countsTowardCap: false, causedByCredentialId: null }]);

    await person('ada@example.com', 'leaves');
    // Whatever retention has deleted since.
    await h.ctx.db.execute(sql`update email_messages set created_at = now() - interval '5 years', last_attempt_at = now() - interval '5 years', state_at = now() - interval '5 years'`);
    await h.ctx.db.execute(sql`update email_send_batches set resolve_at = null, outcome = 'answered'`);
    await runEmailRetention(h.ctx);
    expect(await welcomes()).toEqual([]);
    await person('ada@example.com', 'joins');
    await c.ok('POST', `/lists/${c.listId}/subscriptions`, { address: 'ada@example.com', state: 'removed' });
    await joins('ada@example.com');
    expect(await welcomes()).toEqual([]);

    // Deleted and added again, it is another person.
    await c.ok('DELETE', `/contacts/${(await contactRow('ada@example.com')).id}`);
    await joins('ada@example.com');
    expect(await welcomes('ada@example.com')).toHaveLength(1);
    const { counted, truth } = await countersAndTruth(h.ctx, c.id);
    // Those retention took are still counted.
    expect(Object.keys(counted).length).toBeGreaterThanOrEqual(Object.keys(truth).length);
  });

  it('is off until somebody switches it on, and an address that changes is no newcomer', async () => {
    const list = await single();
    expect((await c.ok('GET', `/lists/${list}`)).welcomeOn).toBe(false);
    await joins('ada@example.com', {}, list);
    expect(await welcomes()).toEqual([]);
    // They were on the list before it had a welcome message; confirming another address is not joining.
    await joins('bob@example.com', {}, list);
    await c.ok('PATCH', `/lists/${list}`, { doubleOptIn: true, welcomeOn: true });
    await c.ok('PATCH', `/contacts/${(await contactRow('bob@example.com')).id}`, { address: 'bob@new.example' });
    await deliver(h.ctx);
    expect((await press(h.app, confirmLink('bob@new.example'), { act: 'confirm' })).statusCode).toBe(200);
    expect(await welcomes()).toEqual([]);
    // Who left before it was on, and comes back by themselves, never had one.
    await person('ada@example.com', 'leaves', list);
    await person('ada@example.com', 'joins', list);
    expect(await welcomes()).toHaveLength(1);
    const kinds = (await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.kind, 'welcome_switched'))).map(({ details }) => details);
    expect(kinds).toContainEqual({ name: 'Tides', on: true });
  });

  it('an import and a batch send none unless a person asks, with the number', async () => {
    const consent = 'At the counter';
    const people = (from: string, n: number) => Array.from({ length: n }, (_, i) => ({ address: `${from}${i}@example.com`, subscriptions: [{ list: c.listId, consent }] }));
    await c.ok('POST', '/contacts/batch', { contacts: people('silent', 3) });
    await c.ok('POST', '/contacts/batch', { contacts: [{ address: 'later1@example.com' }, { address: 'later2@example.com' }] });
    const start = async (address: string, body: Json) => {
      const { id } = await c.ok('POST', '/imports', { csv: `email\n${address}` });
      return c.ask('POST', `/imports/${id}/start`, { list: c.listId, consent, ...body });
    };
    expect((await start('quiet@example.com', {})).statusCode).toBeLessThan(300);
    await runImports(h.ctx);
    expect(await welcomes()).toEqual([]);

    // One who left, one who is on it already, one twice, and two new ones: two people.
    await person('silent0@example.com', 'leaves');
    const contacts = [...people('silent', 2), ...people('loud', 2), people('loud', 1)[0]!];
    const refused = await c.ask('POST', '/contacts/batch', { contacts, sendWelcome: true, confirmRecipientCount: 5 });
    expect([errorCode(refused), refused.json().error.details[0].message]).toEqual(['recipient_count_mismatch', '2']);
    expect(await h.ctx.db.$count(emailContacts, sql`address like 'loud%'`)).toBe(0);
    expect((await c.ask('POST', '/contacts/batch', { contacts, sendWelcome: true, confirmRecipientCount: 2 })).statusCode).toBe(200);
    expect((await welcomes()).map((one) => one.address).toSorted()).toEqual(['loud0@example.com', 'loud1@example.com']);

    const bulk = { filter: { search: 'later' }, action: { do: 'subscribe', list: c.listId, consent }, sendWelcome: true };
    expect(await c.ok('POST', '/contacts/bulk', bulk)).toMatchObject({ contacts: 2, recipients: 2, started: false });
    expect(errorCode(await c.ask('POST', '/contacts/bulk', { ...bulk, confirmContactCount: 2 }))).toBe('recipient_count_mismatch');
    await c.ok('POST', '/contacts/bulk', { ...bulk, confirmContactCount: 2, confirmRecipientCount: 2 });
    expect(await welcomes('later2@example.com')).toHaveLength(1);

    expect(errorCode(await start('file@example.com', { sendWelcome: true }))).toBe('recipient_count_mismatch');
    expect((await start('file@example.com', { sendWelcome: true, confirmRecipientCount: 1 })).statusCode).toBeLessThan(300);
    await runImports(h.ctx);
    expect(await welcomes('file@example.com')).toHaveLength(1);
    // Asked to confirm, they are welcomed once they have.
    expect(errorCode(await c.ask('POST', '/contacts/bulk', { ...bulk, action: { do: 'subscribe', list: c.listId }, sendConfirmations: true }))).toBe('validation_failed');

    // Never for a key, while key sending is off.
    for (const [path, body] of [['/contacts/batch', { contacts: people('key', 1), sendWelcome: true, confirmRecipientCount: 1 }], ['/contacts/bulk', { ...bulk, filter: { search: 'quiet' }, confirmContactCount: 1, confirmRecipientCount: 0 }]] as const) {
      expect(errorCode(await c.byKey('POST', path, body))).toBe('key_sending_disabled');
    }
    await c.ok('PATCH', '', { keySending: true });
    expect((await c.byKey('POST', '/contacts/batch', { contacts: people('key', 1), sendWelcome: true, confirmRecipientCount: 1 })).statusCode).toBe(200);
    expect(await welcomes('key0@example.com')).toMatchObject([{ state: 'queued' }]);
  });

  it('each list a person joins sends its own, those it brings included, and the number counts people (EM-036)', async () => {
    const tides = await single({ welcomeOn: undefined });
    const boats = await single({ name: 'Boats' });
    for (const list of [tides, boats]) await c.ok('PATCH', `/lists/${list}`, { welcomeOn: true });
    await c.ok('PATCH', `/lists/${c.listId}`, { alsoSubscribeTo: [tides, boats] });
    await joins('ada@example.com');
    expect((await welcomes('ada@example.com')).map(({ listId }) => listId).toSorted()).toEqual([c.listId, tides, boats].toSorted());
    // Welcomed to one already, bob is still one person for the two others.
    await joins('bob@example.com', {}, tides);
    const body = { contacts: ['bob', 'cy'].map((name) => ({ address: `${name}@example.com`, subscriptions: [{ list: c.listId, consent: 'x' }] })), sendWelcome: true };
    expect((await c.ask('POST', '/contacts/batch', { ...body, confirmRecipientCount: 9 })).json().error.details[0].message).toBe('2');
    await c.ok('POST', '/contacts/batch', { ...body, confirmRecipientCount: 2 });
    expect([await welcomes('bob@example.com'), await welcomes('cy@example.com')].map((all) => all.length)).toEqual([3, 3]);
  });

  it('is edited, checked and published as the confirmation message is, in the words of Inlet until then', async () => {
    const at = `/lists/${c.listId}/welcome`;
    const first = await c.ok('GET', at);
    expect(first).toMatchObject({ on: true, ownWords: false, sendable: true, revision: 0, publishedAt: null, hasUnpublishedChanges: false });
    expect(Object.keys(first.content)).toHaveLength(18);
    const saved = await c.ok('PUT', at, { revision: 0, content: WORDS });
    expect(saved).toMatchObject({ ownWords: true, sendable: true, revision: 1, hasUnpublishedChanges: true });
    expect(errorCode(await c.ask('PUT', at, { revision: 0, content: WORDS }))).toBe('stale_revision');
    // Not published: nobody receives it.
    await joins('ada@example.com');
    expect(await c.ok('POST', `${at}/publish`, { revision: 1 })).toMatchObject({ hasUnpublishedChanges: false, publishedAt: expect.any(String), updateAvailable: false });
    await joins('bob@example.com', { firstName: 'Bob' });
    await deliver(h.ctx);
    expect(fake.accepted.map(({ subject }) => subject)).toEqual(['You are now subscribed to Product updates', 'Hello from Product updates']);
    expect(fake.accepted[1]!.text).toContain('Hi Bob');
    expect(await c.ok('GET', `/lists/${c.listId}/confirmation`)).toMatchObject({ revision: 0, ownWords: false });
    expect(await h.ctx.db.$count(emailActivity, eq(emailActivity.kind, 'welcome_published'))).toBe(1);

    // A sender without a postal address cannot write marketing: it is said when it is switched on.
    await h.ctx.db.execute(sql`update email_senders set postal_address = null`);
    await c.ok('PUT', at, { revision: 1, content: null });
    expect(errorCode(await c.ask('POST', `${at}/publish`, { revision: 2 }))).toBe('content_invalid');
    const unsigned = await c.ok('GET', at);
    expect([unsigned.sendable, JSON.stringify(unsigned.checks).includes('no postal address')]).toEqual([false, true]);
    const other = await single();
    expect(errorCode(await c.ask('PATCH', `/lists/${other}`, { welcomeOn: true }))).toBe('content_invalid');
    // One that cannot be made keeps nobody from joining.
    await h.ctx.db.execute(sql`update email_lists set welcome_on = true where id = ${other}`);
    await joins('cy@example.com', {}, other);
    expect((await h.ctx.db.select().from(emailSubscriptions).where(and(eq(emailSubscriptions.listId, other)))).map(({ state }) => state)).toEqual(['subscribed']);
    expect(await welcomes('cy@example.com')).toEqual([]);
  });

  it('a file its words show is in use', async () => {
    await c.ok('PUT', `/lists/${c.listId}/welcome`, { revision: 0, content: { en: { subject: 'x', preheader: '', markdown: '![x](https://inlet.example.com/m/abcdefghijklmnopqrstuvwxyzabcdefghijklmnopq)' } } });
    await h.ctx.db.execute(sql`insert into email_media (id, email_database_id, public_key, storage_key, filename, media_type, bytes, width, height) values ('emd_1', ${c.id}, 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopq', 'x', 'a.png', 'image/png', 1, 1, 1)`);
    expect((await c.ok('GET', '/media/emd_1')).usedIn).toMatchObject([{ kind: 'list', id: c.listId }]);
  });

  it('a key writes a draft, and neither publishes it nor switches it on while key sending is off', async () => {
    const list = await single();
    const at = `/lists/${list}/welcome`;
    expect((await c.byKey('PUT', at, { revision: 0, content: WORDS })).statusCode).toBe(200);
    for (const [method, path, body] of [['POST', `${at}/publish`, { revision: 1 }], ['PATCH', `/lists/${list}`, { welcomeOn: true }]] as const) {
      const answer = await c.byKey(method, path, body);
      expect([errorCode(answer), answer.statusCode]).toEqual(['key_sending_disabled', 403]);
    }
    expect((await c.byKey('PATCH', `/lists/${c.listId}`, { welcomeOn: false })).statusCode).toBe(200);
    await c.ok('PATCH', '', { keySending: true });
    expect((await c.byKey('POST', `${at}/publish`, { revision: 1 })).statusCode).toBe(200);
    expect((await c.byKey('PATCH', `/lists/${list}`, { welcomeOn: true })).statusCode).toBe(200);
  });

  it('waits for the morning, counts for nothing toward the cap, and is not sent to who has left by then', async () => {
    await c.ok('PATCH', '/limits', { frequencyCap: { messages: 1, days: 7 } });
    for (const name of ['ada', 'bob']) await joins(`${name}@example.com`, { timezone: 'UTC' });
    const now = new Date();
    const clock = (minutes: number) => `${String(Math.floor((((now.getUTCHours() * 60 + now.getUTCMinutes() + minutes) % 1_440) + 1_440) % 1_440 / 60)).padStart(2, '0')}:00`;
    await c.ok('PATCH', '/limits', { quietHours: { from: clock(-60), to: clock(180) } });
    await deliver(h.ctx);
    expect(fake.accepted).toEqual([]);
    expect((await welcomes()).map(({ state, waitReason }) => [state, waitReason])).toEqual([['queued', 'quiet_hours'], ['queued', 'quiet_hours']]);
    await person('bob@example.com', 'leaves');
    await c.ok('PATCH', '/limits', { quietHours: null });
    await h.ctx.db.execute(sql`update email_messages set not_before = now()`);
    await deliver(h.ctx);
    expect(fake.accepted.map(({ to }) => to.address)).toEqual(['ada@example.com']);
    expect(await welcomes('bob@example.com')).toMatchObject([{ state: 'skipped', stateReason: 'not_subscribed' }]);
  });
});
