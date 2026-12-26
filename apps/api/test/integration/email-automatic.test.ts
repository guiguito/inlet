import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { desc, eq, sql } from 'drizzle-orm';
import { emailActivity, emailIncidents, emailMessages, emailSendings, notificationDeliveries } from '../../src/db/schema.js';
import { buildEmailSlackMessage } from '../../src/services/email-slack-message.js';
import { closeHeldNotices } from '../../src/services/email/automatic.js';
import { updateEmailDatabase } from '../../src/services/email/databases.js';
import { runImports } from '../../src/services/email/imports.js';
import { atTheEnd, contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { contactUpsertSchema, upsertContacts, writeContact } from '../../src/services/email/contacts.js';
import type { Proof } from '../../src/services/email/consent.js';
import { bulkEdit, bulkSchema } from '../../src/services/email/bulk.js';
import { forgetReach } from '../../src/services/email/key-ceilings.js';
import { forgetSendRates } from '../../src/services/email/messages.js';
import { runEmailRetention } from '../../src/services/email/retention.js';
import { forgetSecretContent } from '../../src/services/email/secret-content.js';
import { forgetUnconfirmed } from '../../src/services/email/subscriptions-confirmation.js';
import { createCredential, errorCode, withKey } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { countersAndTruth, databaseRow, deliver } from '../setup/mail.js';
import { interrupted } from '../setup/interrupted.js';
import { addPeople } from '../setup/sendings.js';
import { press } from '../setup/public.js';

/** What a key may cause while key sending is off (Email EM-150, EM-153, EM-032; Delivery EM-217). */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('automatic messages a key causes', () => {
  let h: Harness;
  let c: Campaigns;
  let fake: FakeProvider;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]!, INLET_PUBLIC_URL: 'https://inlet.example.com', INLET_SLACK_WEBHOOK_ORIGINS: 'https://hooks.slack.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    forgetReach();
    forgetSendRates();
    fake = installFakeProvider();
    c = await campaigns(h);
    await c.ok('PATCH', `/lists/${c.listId}`, { welcomeOn: true });
  });

  const welcomes = async () => h.ctx.db.select().from(emailMessages).where(eq(emailMessages.sendingKind, 'welcome')).orderBy(emailMessages.createdAt);
  const held = async () => (await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.waitReason, 'automatic_held'))).length;
  const addresses = (from: string, n: number) => Array.from({ length: n }, (_, i) => `${from}${i}@example.com`);
  const inTurns = async (all: string[], work: (address: string) => Promise<unknown>) => {
    for (let i = 0; i < all.length; i += 20) await Promise.all(all.slice(i, i + 20).map(work));
  };
  const signs = async (address: string, more: Json = {}, secret = c.secret) => {
    const answer = await withKey(h.app, secret, 'POST', `${c.base}/contacts`, { address, subscriptions: [{ list: c.listId }], ...more });
    expect(answer.statusCode, answer.body).toBeLessThan(300);
    return answer.json() as Json;
  };
  const singleOptIn = () => c.ok('PATCH', `/lists/${c.listId}`, { doubleOptIn: false });
  const limits = (hour: number, day: number) => c.ok('PATCH', '', { keyLimits: { automaticPerHour: hour, automaticPerDay: day } });
  const row = async (id: string) => (await h.ctx.db.select().from(emailSendings).where(eq(emailSendings.id, id)))[0]!;
  const readers = (n: number, from = 'reader') => c.ok('POST', '/contacts/batch', { contacts: addresses(from, n).map((address) => ({ address, subscriptions: [{ list: c.listId, consent: 'x' }] })) });

  it('150 customers signed up by a key in an hour each get their confirmation, and after confirming their welcome, with key sending off', { timeout: 60_000 }, async () => {
    const customers = addresses('customer', 150);
    await inTurns(customers, async (address) => expect((await signs(address)).automaticMessagesHeld).toBe(0));
    await deliver(h.ctx);
    expect(new Set(fake.accepted.map(({ to }) => to.address)).size).toBe(150);
    const links = fake.accepted.map(({ text }) => /https:\/\/[^\s"]+(\/e\/c\/[\w-]+)/.exec(text)![1]!);
    fake.accepted.length = 0;
    await inTurns(links, async (link) => expect((await press(h.app, link, { act: 'confirm' })).statusCode).toBe(200));
    await deliver(h.ctx);
    expect(new Set(fake.accepted.map(({ to }) => to.address))).toEqual(new Set(customers));
    expect(await held()).toBe(0);
  });

  it('with single opt-in the 101st welcome in an hour waits for a person, who releases or drops it', { timeout: 60_000 }, async () => {
    await singleOptIn();
    await c.ok('PATCH', '/slack-notifications', { webhookUrl: 'https://hooks.slack.com/services/T0/B0/x', enabled: true });
    // All at the same instant, twenty at a time.
    const answers: Json[] = [];
    await inTurns(addresses('customer', 104), async (address) => void answers.push(await signs(address)));
    expect(answers.filter(({ automaticMessagesHeld }) => automaticMessagesHeld === 1)).toHaveLength(4);
    expect(answers.every(({ subscriptions }) => subscriptions[0].state === 'subscribed')).toBe(true);
    expect(await held()).toBe(4);
    await deliver(h.ctx);
    expect(fake.accepted).toHaveLength(100);
    // Told once.
    expect(await h.ctx.db.select().from(emailIncidents)).toMatchObject([{ kind: 'automatic_held', closedAt: null }]);
    expect((await h.ctx.db.select().from(notificationDeliveries)).map(({ kind }) => kind)).toEqual(['email_automatic_held']);
    const [incident] = await h.ctx.db.select().from(emailIncidents);
    const said = JSON.stringify(buildEmailSlackMessage('email_automatic_held', { databaseName: 'Harbour', databaseUrl: 'https://inlet.example.com/x', incident: incident!, resolution: false, keyLabel: null, endedBy: null, settings: { messageTitle: null, channel: null, username: null, iconEmoji: null } }));
    expect(said).toContain('100 people an hour and 500 a day');
    expect(said).not.toContain('@');
    expect((await c.ok('GET', '/overview')).attention).toMatchObject([{ about: 'automatic_held' }]);

    const { messages } = await c.ok('POST', '/messages/search', { state: 'pending' });
    expect(messages).toHaveLength(4);
    expect(messages[0].waitingFor).toEqual({ reason: 'person', until: null });
    const list = await c.ok('GET', '/held');
    expect(list).toMatchObject({ people: 4, recipients: 4, nextCursor: null });
    expect(list.messages[0]).toMatchObject({ kind: 'welcome', listId: c.listId, causedBy: { kind: 'key' }, to: expect.stringContaining('customer') });
    const [first, second, third, last] = list.messages as Json[];

    // Neither route is a key's.
    for (const act of ['release', 'drop']) expect(errorCode(await c.byKey('POST', `/held/${act}`, { all: true, confirmRecipientCount: 4 }))).toBe('insufficient_scope');
    expect(errorCode(await c.byKey('POST', `/messages/${first!.id}/cancel`))).toBe('sending_state_conflict');

    // One by one, each with the number.
    expect(errorCode(await c.ask('POST', '/held/release', { messageIds: [first!.id] }))).toBe('recipient_count_mismatch');
    expect(await c.ok('POST', '/held/release', { messageIds: [first!.id], confirmRecipientCount: 1 })).toMatchObject({ released: 1, skipped: 0 });
    expect(await c.ok('POST', '/held/drop', { messageIds: [second!.id], confirmRecipientCount: 1 })).toMatchObject({ dropped: 1 });
    // The last one left meanwhile, so the rest is one person.
    await c.ok('POST', `/lists/${c.listId}/subscriptions`, { contactId: last!.contactId, state: 'unsubscribed' });
    expect(errorCode(await c.ask('POST', '/held/release', { all: true, confirmRecipientCount: 2 }))).toBe('recipient_count_mismatch');
    expect(await c.ok('POST', '/held/release', { all: true, confirmRecipientCount: 1 })).toMatchObject({ released: 1, skipped: 1 });
    // Twice does nothing more.
    expect(await c.ok('POST', '/held/release', { all: true, confirmRecipientCount: 0 })).toMatchObject({ released: 0, skipped: 0 });
    fake.accepted.length = 0;
    await deliver(h.ctx);
    expect(fake.accepted.map(({ to }) => to.address).toSorted()).toEqual([first!.to, third!.to].toSorted());
    const states = new Map((await welcomes()).map((one) => [one.id, [one.state, one.stateReason]]));
    expect([states.get(second!.id), states.get(last!.id)]).toEqual([['canceled', 'dropped'], ['skipped', 'not_subscribed']]);
    // Nothing waits any more, and nobody is told of that.
    expect((await h.ctx.db.select().from(emailIncidents))[0]!.closedAt).not.toBeNull();
    expect(await h.ctx.db.$count(notificationDeliveries)).toBe(1);
    expect((await h.ctx.db.select().from(emailActivity).orderBy(desc(emailActivity.id))).filter(({ kind }) => kind.startsWith('automatic_')).map(({ kind, details }) => [kind, details])).toEqual([
      ['automatic_released', { messages: 1, skipped: 1 }], ['automatic_dropped', { messages: 1 }], ['automatic_released', { messages: 1, skipped: 0 }],
    ]);
    // Dropped, it is not made again.
    await c.ok('POST', `/lists/${c.listId}/subscriptions`, { contactId: second!.contactId, state: 'removed' });
    await signs(second!.to);
    expect(await welcomes()).toHaveLength(104);
    const { counted, truth } = await countersAndTruth(h.ctx, c.id);
    expect(counted).toEqual(truth);
  });

  it('counts people, over all the keys and in the day, once for a call and what it starts; what a person does is never held', async () => {
    await singleOptIn();
    await limits(2, 3);
    const boats = (await c.ok('POST', '/lists', { name: 'Boats', doubleOptIn: false })).id as string;
    await c.ok('PATCH', `/lists/${boats}`, { welcomeOn: true });
    const both = { subscriptions: [{ list: c.listId }, { list: boats }] };
    const other = (await createCredential(h, c.projectId, 'secret')).secret;
    expect((await signs('ada@example.com', both)).automaticMessagesHeld).toBe(0);
    // Again for the same person, within the hour: they count already.
    const more = (await c.ok('POST', '/lists', { name: 'More', doubleOptIn: false })).id as string;
    await c.ok('PATCH', `/lists/${more}`, { welcomeOn: true });
    expect((await c.byKey('POST', `/lists/${more}/subscriptions`, { address: 'ada@example.com' })).json()).toMatchObject({ state: 'subscribed', automaticMessagesHeld: 0 });
    expect((await signs('bob@example.com', both, other)).automaticMessagesHeld).toBe(0);
    expect((await signs('cy@example.com', both, other)).automaticMessagesHeld).toBe(2);
    expect(await c.ok('GET', '/held')).toMatchObject({ people: 1, recipients: 1, wouldHold: null });
    // Of one list, in the numbers too.
    expect(await c.ok('GET', `/held?listId=${boats}`)).toMatchObject({ messages: [{ listId: boats }], people: 1, recipients: 1 });
    expect(await c.ok('GET', `/held?listId=${more}`)).toMatchObject({ messages: [], people: 0, recipients: 0 });
    // A signed-in person's own.
    expect((await c.ok('POST', '/contacts', { address: 'dee@example.com', ...both })).automaticMessagesHeld).toBe(0);
    // An hour later there is room for one more in the day, and then for none.
    await h.ctx.db.execute(sql`update email_key_reach set reached_at = reached_at - interval '61 minutes'`);
    expect((await signs('eve@example.com')).automaticMessagesHeld).toBe(0);
    expect((await signs('fay@example.com')).automaticMessagesHeld).toBe(1);
    // Ada is one of the three of the day already.
    const last = (await c.ok('POST', '/lists', { name: 'Last', doubleOptIn: false })).id as string;
    await c.ok('PATCH', `/lists/${last}`, { welcomeOn: true });
    expect((await c.byKey('POST', '/contacts', { address: 'ada@example.com', subscriptions: [{ list: last }] })).json().automaticMessagesHeld).toBe(0);
    // With key sending on nothing is held.
    await c.ok('PATCH', '', { keySending: true });
    expect((await signs('gus@example.com')).automaticMessagesHeld).toBe(0);
  });

  it('a person asked by a key to come back counts too (EM-032)', async () => {
    await limits(1, 5);
    await readers(3);
    for (const address of addresses('reader', 3)) await c.ok('POST', `/lists/${c.listId}/subscriptions`, { address, state: 'unsubscribed' });
    const held: number[] = [];
    for (const address of addresses('reader', 3)) held.push((await c.byKey('POST', `/lists/${c.listId}/subscriptions`, { address, askAgain: true })).json().automaticMessagesHeld);
    expect(held).toEqual([0, 1, 1]);
    await deliver(h.ctx);
    expect(fake.accepted).toHaveLength(1);
    await c.ok('POST', '/held/release', { all: true, confirmRecipientCount: 2 });
    await deliver(h.ctx);
    expect(fake.accepted).toHaveLength(3);
    // The link of one that waited is good.
    const link = /https:\/\/[^\s"]+(\/e\/c\/[\w-]+)/.exec(fake.accepted[2]!.text)![1]!;
    expect((await press(h.app, link, { act: 'confirm' })).statusCode).toBe(200);
  });

  const ago = (interval: string) => h.ctx.db.execute(sql`update email_messages set created_at = created_at - ${interval}::interval, state_at = state_at - ${interval}::interval, first_attempt_at = first_attempt_at - ${interval}::interval`);
  const linkOfLast = () => /https:\/\/[^\s"]+(\/e\/c\/[\w-]+)/.exec(fake.accepted.at(-1)!.text)![1]!;
  const NOBODY: Proof = { source: 'public_page', actor: { userId: null, credentialId: null }, placement: 'form' };
  /** What the subscribe form does. */
  const form = async (address: string) => {
    const database = await databaseRow(h.ctx, c.id);
    await contactTransaction(h.ctx, (tx) => writeContact(tx, h.ctx, database, contactUpsertSchema.parse({ address, subscriptions: [{ list: c.listId, askAgain: true }] }), { proof: NOBODY, many: false }));
  };
  const askAgain = (address: string, by: typeof c.byKey = c.byKey) => by('POST', `/lists/${c.listId}/subscriptions`, { address, askAgain: true });
  const confirmations = async (address: string) => (await h.ctx.db.select().from(emailMessages).where(sql`sending_kind = 'confirmation' and address = ${address}`).orderBy(emailMessages.createdAt)).map(({ state, stateReason }) => [state, stateReason]);
  /** `n` people who left, all but the first asked by a key beyond its limit. */
  const gone = async (n: number) => {
    await limits(1, 5);
    await readers(n);
    for (const address of addresses('reader', n)) await c.ok('POST', `/lists/${c.listId}/subscriptions`, { address, state: 'unsubscribed' });
    for (const address of addresses('reader', n)) expect((await askAgain(address)).statusCode).toBe(200);
    await deliver(h.ctx);
    fake.accepted.length = 0;
  };

  it('a question a key asked and that waits does not silence the person themselves, and gives way to theirs (EM-035)', async () => {
    await gone(2);
    const address = 'reader1@example.com';
    expect(await confirmations(address)).toEqual([['pending', null]]);
    // Asked again by the key, there is still one, and the call says that it waits.
    expect((await askAgain(address)).json().automaticMessagesHeld).toBe(1);
    expect(await confirmations(address)).toEqual([['pending', null]]);
    await form(address);
    expect(await confirmations(address)).toEqual([['canceled', 'asked_again'], ['queued', null]]);
    await deliver(h.ctx);
    expect((await press(h.app, linkOfLast(), { act: 'confirm' })).statusCode).toBe(200);
    await closeHeldNotices(h.ctx);
    expect((await h.ctx.db.select().from(emailIncidents))[0]!.closedAt).not.toBeNull();
  });

  it('the 30 days of EM-032 begin when it is released: after a drop the team can ask', async () => {
    await gone(3);
    const { messages } = await c.ok('GET', '/held');
    const of = (address: string) => (messages as Json[]).find(({ to }) => to === address)!.id as string;
    await c.ok('POST', '/held/drop', { messageIds: [of('reader1@example.com')], confirmRecipientCount: 1 });
    expect((await askAgain('reader1@example.com', c.ask)).statusCode).toBe(200);
    expect(await confirmations('reader1@example.com')).toEqual([['canceled', 'dropped'], ['queued', null]]);
    await c.ok('POST', '/held/release', { messageIds: [of('reader2@example.com')], confirmRecipientCount: 1 });
    await deliver(h.ctx);
    await ago('2 hours');
    expect(errorCode(await askAgain('reader2@example.com', c.ask))).toBe('contact_unsubscribed');
  });

  it('a question nobody waits for any more is not released, nor counted', async () => {
    await gone(5);
    // One is taken off, one came back by their preferences, and the list of another is deleted.
    const other = (await c.ok('POST', '/lists', { name: 'Other' })).id as string;
    await c.ok('POST', '/contacts', { address: 'lost@example.com', subscriptions: [{ list: other, consent: 'x' }] });
    await c.ok('POST', `/lists/${other}/subscriptions`, { address: 'lost@example.com', state: 'unsubscribed' });
    expect((await c.byKey('POST', `/lists/${other}/subscriptions`, { address: 'lost@example.com', askAgain: true })).json().automaticMessagesHeld).toBe(1);
    await c.ok('DELETE', `/lists/${other}?confirm=Other`);
    await h.ctx.db.execute(sql`update email_subscriptions set state = 'subscribed' where contact_id = (select id from email_contacts where address = 'reader1@example.com')`);
    await h.ctx.db.execute(sql`delete from email_subscriptions where contact_id = (select id from email_contacts where address = 'reader2@example.com')`);
    await c.ok('DELETE', `/contacts/${(await c.ok('POST', '/contacts/find', { address: 'reader3@example.com' })).id}`);
    expect(await c.ok('GET', '/held')).toMatchObject({ people: 4, recipients: 1 });
    expect(await c.ok('POST', '/held/release', { all: true, confirmRecipientCount: 1 })).toEqual({ released: 1, skipped: 3 });
    await deliver(h.ctx);
    expect(fake.accepted.map(({ to }) => to.address)).toEqual(['reader4@example.com']);
    expect(await confirmations('lost@example.com')).toEqual([['canceled', 'not_waiting']]);
  });

  it('waits for a person as long as it takes, whatever cleans up, and its link then works for seven days (EM-035, EM-153)', async () => {
    await singleOptIn();
    await limits(1, 5);
    for (const address of addresses('customer', 3)) await signs(address);
    // Left everything and never on this list: what waits for them is a `pending` subscription.
    const other = (await c.ok('POST', '/lists', { name: 'Other' })).id as string;
    await c.ok('POST', '/contacts', { address: 'lost@example.com' });
    await c.ok('POST', '/suppressions', { address: 'lost@example.com', reason: 'unsubscribed_all' });
    expect((await c.byKey('POST', `/lists/${other}/subscriptions`, { address: 'lost@example.com', askAgain: true })).json()).toMatchObject({ state: 'pending', automaticMessagesHeld: 1 });
    await ago('3 years');
    await h.ctx.db.execute(sql`update email_subscriptions set since = since - interval '3 years'`);
    await h.ctx.db.execute(sql`update email_confirmations set expires_at = expires_at - interval '3 years'`);
    const clean = async () => {
      await runEmailRetention(h.ctx);
      await forgetSecretContent(h.ctx);
      await forgetUnconfirmed(h.ctx);
      await closeHeldNotices(h.ctx);
    };
    await clean();
    expect(await c.ok('GET', '/held')).toMatchObject({ people: 3, recipients: 3 });
    expect((await h.ctx.db.select().from(emailIncidents))[0]!.closedAt).toBeNull();
    // Deleted or erased, somebody's goes with them.
    const { messages } = await c.ok('GET', '/held');
    const [first] = (messages as Json[]).filter(({ kind }) => kind === 'welcome');
    await c.ok('DELETE', `/contacts/${first!.contactId}`);
    expect(await c.ok('GET', '/held')).toMatchObject({ people: 2 });
    await deliver(h.ctx);
    fake.accepted.length = 0;
    await c.ok('POST', '/held/release', { messageIds: [(messages as Json[]).find(({ kind }) => kind === 'confirmation')!.id], confirmRecipientCount: 1 });
    await clean();
    await deliver(h.ctx);
    await clean();
    expect((await press(h.app, linkOfLast(), { act: 'confirm' })).statusCode).toBe(200);
    expect((await c.ok('POST', '/contacts/find', { address: 'lost@example.com' })).subscriptions).toMatchObject([{ listId: other, state: 'subscribed' }]);
    // Its contact deleted, the last one is gone, and with it the notice.
    await c.ok('DELETE', `/contacts/${(await c.ok('GET', '/held')).messages[0].contactId}`);
    await closeHeldNotices(h.ctx);
    expect((await h.ctx.db.select().from(emailIncidents))[0]!.closedAt).not.toBeNull();
  });

  it('what a key makes leave of a sending a person began is held too: another plan, the end of a pause, failures sent again', async () => {
    await readers(10);
    await c.ok('PATCH', '', { keySending: true });
    const plan = { steps: [{ people: 4, release: 'by_itself' }, { rest: true }], release: 'by_hand' };
    const acts: Record<string, (id: string) => Promise<{ statusCode: number; body: string }>> = {
      plan: async (id) => c.byKey('PATCH', `/campaigns/${id}`, { revision: (await c.read(id)).revision, plan: { ...plan, release: 'by_itself', everyMinutes: 600 } }),
      'pause with an end': (id) => c.byKey('POST', `/sendings/${id}/pause`, { until: '2031-01-01T00:00:00Z' }),
      'end of a pause': async (id) => {
        await c.act(id, 'pause');
        return c.byKey('PATCH', `/campaigns/${id}`, { revision: (await c.read(id)).revision, pausedUntil: '2031-01-01T00:00:00Z' });
      },
      failures: async (id) => {
        await h.ctx.db.execute(sql`update email_messages set state = 'failed', state_reason = 'rejected', accepted_at = null where sending_id = ${id} and state = 'accepted'`);
        return c.byKey('POST', `/sendings/${id}/retry-failures`, { confirmRecipientCount: 4 });
      },
      'a pause alone': (id) => c.byKey('POST', `/sendings/${id}/pause`, {}),
      'the guard alone': async (id) => c.byKey('PATCH', `/campaigns/${id}`, { revision: (await c.read(id)).revision, guard: { bouncePercent: 1, complaintPercent: 0.05 } }),
      nothing: async () => c.byKey('GET', ''),
    };
    const ids: Record<string, string> = {};
    for (const [name, work] of Object.entries(acts)) {
      const { id } = await c.write({ name, plan });
      ids[name] = id;
      expect((await c.act(id, 'send', { confirmRecipientCount: 10 })).statusCode).toBe(200);
      await c.leave();
      const answer = await work(id);
      expect(answer.statusCode, `${name} ${answer.body}`).toBe(200);
    }
    // Said beforehand to whoever is about to turn the switch, and named afterwards.
    const names = (rows: Json[]) => rows.map(({ name }) => name).toSorted();
    const expected = ['end of a pause', 'failures', 'pause with an end', 'plan'];
    const before = await c.ok('GET', '/held?wouldHold=true');
    expect([names(before.wouldHold.sendings), before.wouldHold.messages, before.sendings]).toEqual([expected, 0, []]);
    await c.ok('PATCH', '', { keySending: false });
    const after = await c.ok('GET', '/held?wouldHold=true');
    expect([names(after.sendings), after.wouldHold]).toEqual([expected, { sendings: [], messages: 0 }]);
    // The activity names each.
    expect(names((await c.ok('GET', '/activity')).activity.filter(({ kind }: Json) => kind === 'sending_held').map(({ sendingName }: Json) => ({ name: sendingName })))).toEqual(expected);
    const states = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([name, id]) => [name, (await row(id)).heldReason ?? (await row(id)).state])));
    expect(states).toEqual({ plan: 'key_sending_off', 'pause with an end': 'key_sending_off', 'end of a pause': 'key_sending_off', failures: 'key_sending_off', 'a pause alone': 'paused', 'the guard alone': 'sending', nothing: 'sending' });
  });

  it('what is left of a sending a key began is held whoever adjusted it since: a person who sent failures again, ended a pause or changed its plan did not take it over', async () => {
    await readers(10);
    await c.ok('PATCH', '', { keySending: true });
    const plan = { steps: [{ people: 4, release: 'by_itself' }, { rest: true }], release: 'by_hand' };
    const revision = async (id: string) => (await c.read(id)).revision as number;
    const acts: Record<string, (id: string) => Promise<{ statusCode: number; body: string }>> = {
      plan: async (id) => c.ask('PATCH', `/campaigns/${id}`, { revision: await revision(id), plan: { ...plan, release: 'by_itself', everyMinutes: 600 } }),
      'pause with an end': (id) => c.act(id, 'pause', { until: '2031-01-01T00:00:00Z' }),
      'end of a pause': async (id) => {
        await c.act(id, 'pause');
        return c.ask('PATCH', `/campaigns/${id}`, { revision: await revision(id), pausedUntil: '2031-01-01T00:00:00Z' });
      },
      failures: async (id) => {
        await h.ctx.db.execute(sql`update email_messages set state = 'failed', state_reason = 'rejected', accepted_at = null where sending_id = ${id} and state = 'accepted'`);
        return c.act(id, 'retry-failures', { confirmRecipientCount: 4 });
      },
    };
    const ids: string[] = [];
    for (const [name, work] of Object.entries(acts)) {
      const { id } = await c.write({ name, plan });
      ids.push(id);
      expect((await c.byKey('POST', `/sendings/${id}/send`, { confirmRecipientCount: 10 })).statusCode).toBe(200);
      await c.leave();
      const answer = await work(id);
      expect(answer.statusCode, `${name} ${answer.body}`).toBe(200);
    }
    // The other way round, the end of a person's pause that a key sends back as it was, with something else, is nothing of its own.
    const { id: hers } = await c.write({ name: 'hers', plan });
    await c.act(hers, 'send', { confirmRecipientCount: 10 });
    await c.leave();
    await c.act(hers, 'pause', { until: '2031-01-01T00:00:00Z' });
    expect((await c.byKey('PATCH', `/campaigns/${hers}`, { revision: await revision(hers), pausedUntil: '2031-01-01T00:00:00Z', guard: { bouncePercent: 1, complaintPercent: 0.05 } })).statusCode).toBe(200);
    await c.ok('PATCH', '', { keySending: false });
    expect(await Promise.all(ids.map(async (id) => (await row(id)).heldReason))).toEqual(ids.map(() => 'key_sending_off'));
    expect(await row(hers)).toMatchObject({ state: 'paused', startedByCredentialId: null });
  });

  it('a second question to the same person, about another list, is not said to wait', async () => {
    await gone(2);
    const address = 'reader1@example.com';
    const other = (await c.ok('POST', '/lists', { name: 'Other' })).id as string;
    await c.ok('POST', '/contacts', { address, subscriptions: [{ list: other, consent: 'x' }] });
    await c.ok('POST', `/lists/${other}/subscriptions`, { address, state: 'unsubscribed' });
    expect((await c.byKey('POST', `/lists/${other}/subscriptions`, { address, askAgain: true })).json()).toMatchObject({ state: 'unsubscribed', automaticMessagesHeld: 0 });
    expect((await askAgain(address)).json().automaticMessagesHeld).toBe(1);
    expect((await c.ok('GET', '/held')).messages).toMatchObject([{ to: address, listId: c.listId }]);
  });

  it('dropping waits for whoever holds the person, and the switch runs again after a deadlock', async () => {
    await gone(2);
    const { messages } = await c.ok('GET', '/held');
    let dropped = false;
    let drop!: Promise<unknown>;
    await h.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from email_contacts where id = ${messages[0].contactId} for update`);
      drop = c.ok('POST', '/held/drop', { all: true, confirmRecipientCount: 1 }).then(() => (dropped = true));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(dropped).toBe(false);
    });
    await drop;

    await c.ok('PATCH', '', { keySending: true });
    const { ctx } = interrupted(h.ctx, 1, () => Promise.reject(Object.assign(new Error('deadlock detected'), { cause: { code: '40P01' } })));
    const { rows } = await h.ctx.db.execute<{ id: string; email: string }>(sql`select id, email from users limit 1`);
    expect(await updateEmailDatabase(ctx, c.id, { kind: 'user', userId: rows[0]!.id, email: rows[0]!.email }, { keySending: false })).toMatchObject({ keySending: false });
    expect(await h.ctx.db.$count(emailActivity, sql`kind = 'key_sending_changed' and details ->> 'keySending' = 'false'`)).toBe(1);
  });

  it('a call that a key made as the switch was turned holds its message, and those that are let go wait for no other', async () => {
    await singleOptIn();
    await c.ok('PATCH', '', { keySending: true });
    const database = await databaseRow(h.ctx, c.id);
    const [{ id: credentialId } = { id: '' }] = (await h.ctx.db.execute<{ id: string }>(sql`select id from project_credentials where type = 'secret' limit 1`)).rows;
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    /** A call that has written its message and has not committed. */
    const late = (address: string, list = c.listId) => {
      let written = () => {};
      const reached = new Promise<void>((resolve) => (written = resolve));
      const done = contactTransaction(h.ctx, async (tx) => {
        await writeContact(tx, h.ctx, database, contactUpsertSchema.parse({ address, subscriptions: [{ list }] }), { proof: { source: 'key', actor: { userId: null, credentialId } }, many: false });
        atTheEnd(tx, async () => {
          written();
          await gate;
        });
      });
      return { reached, done };
    };
    const boats = (await c.ok('POST', '/lists', { name: 'Boats', doubleOptIn: false })).id as string;
    await c.ok('PATCH', `/lists/${boats}`, { welcomeOn: true });
    // Of two lists, since those of one share its counters.
    const calls = [late('ada@example.com'), late('bob@example.com', boats)];
    // Neither waits for the other.
    await Promise.all(calls.map(({ reached }) => reached));
    let switched = false;
    const off = c.ok('PATCH', '', { keySending: false }).then(() => (switched = true));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const early = switched;
    open();
    await Promise.all([off, ...calls.map(({ done }) => done)]);
    expect(early).toBe(false);
    expect((await welcomes()).map(({ state }) => state)).toEqual(['pending', 'pending']);
  });

  it('a batch and a bulk action that go on once it is off say how many of their messages wait', async () => {
    await c.ok('PATCH', '', { keySending: true });
    const batch = { contacts: addresses('key', 2).map((address) => ({ address, subscriptions: [{ list: c.listId, consent: 'x' }] })), sendWelcome: true, confirmRecipientCount: 2 };
    // Turned off once its number was accepted.
    const off = await databaseRow(h.ctx, c.id);
    await c.ok('PATCH', '', { keySending: false });
    const [{ id: credentialId } = { id: '' }] = (await h.ctx.db.execute<{ id: string }>(sql`select id from project_credentials where type = 'secret' limit 1`)).rows;
    const principal = { kind: 'credential', credential: { id: credentialId, projectId: c.projectId, type: 'secret' } } as never;
    expect(await upsertContacts(h.ctx, off, principal, batch.contacts, batch)).toMatchObject({ counts: { created: 2 }, automaticMessagesHeld: 2 });
    await c.ok('POST', '/contacts/batch', { contacts: addresses('late', 2).map((address) => ({ address })) });
    const bulk = bulkSchema.parse({ filter: { search: 'late' }, action: { do: 'subscribe', list: c.listId, consent: 'x' }, sendWelcome: true, confirmContactCount: 2, confirmRecipientCount: 2 });
    expect(await bulkEdit(h.ctx, off, principal, bulk)).toMatchObject({ changed: 2, automaticMessagesHeld: 2 });
    expect((await c.ok('POST', '/contacts/batch', { contacts: [{ address: 'mine@example.com' }] })).automaticMessagesHeld).toBe(0);
  });

  it('turning key sending off holds what a key started, the wave on its way included, and nothing a person did', async () => {
    await readers(10);
    await c.ok('PATCH', '', { keySending: true });
    const plan = { steps: [{ people: 4, release: 'by_itself' }, { rest: true }], release: 'by_hand' };
    const write = (name: string, more: Json = {}) => c.write({ name, ...more });
    const byKey = async (id: string, act: string, body: Json = {}, method: 'POST' | 'PUT' = 'POST') => {
      const answer = await c.byKey(method, `/sendings/${id}/${act}`, body);
      expect(answer.statusCode, answer.body).toBe(200);
      return id;
    };
    const monday = { local: '2031-01-06T09:00', timezone: 'UTC', confirmRecipientCount: 10 };
    const running = await byKey((await write('running', { plan })).id, 'send', { confirmRecipientCount: 10 });
    const paused = await byKey((await write('paused', { plan })).id, 'send', { confirmRecipientCount: 10 });
    const scheduled = await byKey((await write('scheduled')).id, 'schedule', monday, 'PUT');
    const taken = await byKey((await write('taken')).id, 'schedule', monday, 'PUT');
    await c.ok('POST', `/sendings/${taken}/update-scheduled`, { confirmRecipientCount: 10 });
    const own = (await write('own')).id as string;
    await c.ok('PUT', `/sendings/${own}/schedule`, monday);
    const over = await byKey((await write('over', { audience: { rules: { groups: [{ rules: [{ field: 'address', operator: 'equals', value: 'reader0@example.com' }] }] } } })).id, 'send', { confirmRecipientCount: 1 });
    // Released, and nothing has been attempted: the wave of `running` waits in the queue.
    const { drainSendings } = await import('../../src/services/email/sending-runner.js');
    await drainSendings(h.ctx);
    await byKey(paused, 'pause', { until: '2031-01-01T00:00:00Z' });
    await h.ctx.db.execute(sql`update email_messages set not_before = now() + interval '1 hour' where sending_id = ${running}`);
    await deliver(h.ctx);
    await h.ctx.db.execute(sql`update email_messages set not_before = now() where sending_id = ${running}`);
    expect((await row(over)).state).toBe('sending');
    fake.accepted.length = 0;

    // A key may turn it off, and that holds all the same.
    expect((await c.byKey('PATCH', '', { keySending: false })).statusCode).toBe(200);
    const states = async () => Object.fromEntries(await Promise.all([running, paused, scheduled, taken, own, over].map(async (id) => { const { name, state, heldReason } = await row(id); return [name, [state, heldReason]]; })));
    expect(await states()).toEqual({ running: ['held', 'key_sending_off'], paused: ['held', 'key_sending_off'], scheduled: ['held', 'key_sending_off'], taken: ['scheduled', null], own: ['scheduled', null], over: ['sending', null] });
    await c.leave();
    expect(fake.accepted).toEqual([]);
    expect((await row(over)).state).toBe('sent');
    expect((await c.ok('GET', `/campaigns/${running}`)).held).toMatchObject({ reason: 'key_sending_off' });

    // Only a person ends it, even once key sending is on again.
    expect(errorCode(await c.byKey('DELETE', `/sendings/${scheduled}/schedule`))).toBe('insufficient_scope');
    for (const act of ['confirm', 'release', 'resume']) expect(errorCode(await c.byKey('POST', `/sendings/${running}/${act}`, act === 'release' ? { people: 1, wave: 2 } : { confirmRecipientCount: 10 })), act).toBe('key_sending_disabled');
    await c.ok('PATCH', '', { keySending: true });
    expect(errorCode(await c.byKey('POST', `/sendings/${running}/confirm`, { confirmRecipientCount: 10 }))).toBe('insufficient_scope');
    expect(errorCode(await c.byKey('PUT', `/sendings/${scheduled}/schedule`, monday))).toBe('insufficient_scope');
    expect(errorCode(await c.byKey('DELETE', `/sendings/${scheduled}/schedule`))).toBe('insufficient_scope');
    await c.ok('POST', `/sendings/${running}/confirm`, { confirmRecipientCount: 10 });
    await c.leave();
    expect(fake.accepted).toHaveLength(4);
    // Held before its time, it goes back to it.
    await c.ok('POST', `/sendings/${scheduled}/confirm`, { confirmRecipientCount: 10 });
    expect(await row(scheduled)).toMatchObject({ state: 'scheduled', scheduledAt: new Date('2031-01-06T09:00:00Z'), startedByCredentialId: null });
    // They are the person's now.
    await c.ok('PATCH', '', { keySending: false });
    expect([(await row(running)).state, (await row(scheduled)).state]).toEqual(['sending', 'scheduled']);
  });

  it('turning it off gives a hold on the next wave and a pause of the guard back to whoever confirms', async () => {
    await readers(10);
    await c.ok('PATCH', '', { keySending: true });
    const plan = { steps: [{ people: 4 }, { rest: true }], release: 'by_itself', everyMinutes: 1 };
    const start = async (name: string) => {
      const { id } = await c.write({ name, plan });
      expect((await c.byKey('POST', `/sendings/${id}/send`, { confirmRecipientCount: 10 })).statusCode).toBe(200);
      return id as string;
    };
    const [waiting, guarded, silent] = [await start('waiting'), await start('guarded'), await start('silent')];
    await c.leave();
    await c.ok('POST', `/sendings/${waiting}/hold`);
    await h.ctx.db.execute(sql`update email_sendings set state = 'paused', paused_by = 'guard', paused_figures = '{}' where id = ${guarded}`);
    await h.ctx.db.execute(sql`update email_sendings set state = 'held', held_reason = 'events_missing', held_at = now(), held_details = '{"accepted": 4, "silent": 4}', guard_since = null where id = ${silent}`);
    await c.ok('PATCH', '', { keySending: false });
    expect((await row(silent)).heldDetails).toEqual({ accepted: 4, silent: 4, eventsMissing: true });
    await c.ok('POST', `/sendings/${silent}/confirm`, { confirmRecipientCount: 6 });
    expect((await row(silent)).guardSince).not.toBeNull();
    expect((await row(waiting)).heldDetails).toEqual({ waveHeld: true });
    expect((await row(guarded)).heldDetails).toEqual({ guard: true, paused: { by: 'guard', until: null, figures: {} } });
    await c.ok('POST', `/sendings/${waiting}/confirm`, { confirmRecipientCount: 6 });
    expect(await row(waiting)).toMatchObject({ state: 'held', heldReason: 'wave_held', startedByCredentialId: null });
    await c.ok('POST', `/sendings/${guarded}/confirm`, { confirmRecipientCount: 6 });
    const after = await row(guarded);
    expect([after.state, after.guardSince !== null]).toEqual(['sending', true]);
  });

  it('turning it off says that one was paused, by whom, until when and why; confirmed, it leaves at once all the same', async () => {
    await readers(10);
    await c.ok('PATCH', '', { keySending: true });
    const until = '2031-01-01T00:00:00.000Z';
    const measured = (crossed: boolean) => ({ crossed, count: 12, of: 200, limitPercent: 2 });
    const figures = { bounces: measured(true), complaints: measured(false), domains: [{ domain: 'old.example', count: 12, of: 20 }], imports: [] };
    const start = async (name: string) => {
      const { id } = await c.write({ name });
      expect((await c.byKey('POST', `/sendings/${id}/send`, { confirmRecipientCount: 10 })).statusCode).toBe(200);
      const { drainSendings } = await import('../../src/services/email/sending-runner.js');
      await drainSendings(h.ctx);
      return id as string;
    };
    const [wrong, ends, guarded, before, going] = [await start('wrong'), await start('ends'), await start('guarded'), await start('before'), await start('going')];
    for (const id of [wrong, before]) await c.ok('POST', `/sendings/${id}/pause`, {});
    await c.ok('POST', `/sendings/${ends}/pause`, { until });
    await h.ctx.db.update(emailSendings).set({ state: 'paused', pausedBy: 'guard', pausedFigures: figures }).where(eq(emailSendings.id, guarded));
    await c.ok('PATCH', '', { keySending: false });
    // One held before this was kept, of which nothing is said.
    await h.ctx.db.execute(sql`update email_sendings set held_details = '{}' where id = ${before}`);
    const details = async (id: string) => (await c.ok('GET', `/campaigns/${id}`)).held.details;
    expect(await Promise.all([wrong, ends, guarded, before, going].map(details))).toEqual([
      { paused: { by: 'person', until: null, figures: null } }, { paused: { by: 'person', until, figures: null } }, { guard: true, paused: { by: 'guard', until: null, figures } }, {}, {},
    ]);
    fake.accepted.length = 0;
    await c.ok('POST', `/sendings/${wrong}/confirm`, { confirmRecipientCount: 10 });
    expect(await row(wrong)).toMatchObject({ state: 'sending', heldDetails: null, pausedBy: null });
    await c.leave();
    expect(fake.accepted).toHaveLength(10);
  });

  it('turned off while the runner finds a reason to hold one whose next wave is on hold, that stays the reason, which only a person ends', async () => {
    await readers(3);
    await c.ok('PATCH', '', { keySending: true });
    const { id } = await c.write({ name: 'Grown' });
    expect((await c.byKey('POST', `/sendings/${id}/send`, { confirmRecipientCount: 3 })).statusCode).toBe(200);
    expect((await c.byKey('POST', `/sendings/${id}/hold`)).statusCode).toBe(200);
    await addPeople(h.ctx, c.id, 20, { prefix: 'more', lists: [c.listId] });
    const { drainSendings } = await import('../../src/services/email/sending-runner.js');
    // Drawn, and refused for its number; then it would be held for that.
    const { ctx, count } = interrupted(h.ctx, 2, () => c.ok('PATCH', '', { keySending: false }));
    await drainSendings(ctx);
    expect(count()).toBeGreaterThanOrEqual(2);
    expect(await row(id)).toMatchObject({ state: 'held', heldReason: 'key_sending_off', heldDetails: { waveHeld: true } });
    await c.ok('PATCH', '', { keySending: true });
    expect(errorCode(await c.byKey('POST', `/sendings/${id}/confirm`, { confirmRecipientCount: 23 }))).toBe('insufficient_scope');
  });

  it('turning it off holds the welcomes a key asked for that have not left, and what its import still asks for', async () => {
    await c.ok('PATCH', '', { keySending: true });
    const people = (from: string, n: number) => addresses(from, n).map((address) => ({ address, subscriptions: [{ list: c.listId, consent: 'x' }] }));
    expect((await c.byKey('POST', '/contacts/batch', { contacts: people('key', 3), sendWelcome: true, confirmRecipientCount: 3 })).statusCode).toBe(200);
    await c.ok('POST', '/contacts/batch', { contacts: people('mine', 2), sendWelcome: true, confirmRecipientCount: 2 });
    const upload = async (from: string) => (await c.byKey('POST', '/imports', { csv: `email\n${addresses(from, 2).join('\n')}` })).json().id as string;
    const [files, asks] = [await upload('file'), await upload('asked')];
    expect((await c.byKey('POST', `/imports/${files}/start`, { list: c.listId, consent: 'x', sendWelcome: true, confirmRecipientCount: 2 })).statusCode).toBeLessThan(300);
    expect((await c.byKey('POST', `/imports/${asks}/start`, { list: c.listId, sendConfirmations: true, confirmRecipientCount: 2 })).statusCode).toBeLessThan(300);
    await c.ok('PATCH', '', { keySending: false });
    await runImports(h.ctx);
    await deliver(h.ctx);
    expect(fake.accepted.map(({ to }) => to.address).toSorted()).toEqual(addresses('mine', 2));
    expect(await c.ok('GET', '/held')).toMatchObject({ people: 7, recipients: 7 });
    await c.ok('POST', '/held/release', { all: true, confirmRecipientCount: 7 });
    await deliver(h.ctx);
    expect(fake.accepted).toHaveLength(9);
    const { counted, truth } = await countersAndTruth(h.ctx, c.id);
    expect(counted).toEqual(truth);
  });
});
