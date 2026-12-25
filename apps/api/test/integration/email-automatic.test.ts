import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { desc, eq, sql } from 'drizzle-orm';
import { emailActivity, emailIncidents, emailMessages, emailSendings, notificationDeliveries } from '../../src/db/schema.js';
import { buildEmailSlackMessage } from '../../src/services/email-slack-message.js';
import { dropOldHeld } from '../../src/services/email/automatic.js';
import { runImports } from '../../src/services/email/imports.js';
import { forgetReach } from '../../src/services/email/key-ceilings.js';
import { forgetSendRates } from '../../src/services/email/messages.js';
import { createCredential, errorCode, withKey } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { countersAndTruth, deliver } from '../setup/mail.js';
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
    expect(list.messages[0]).toMatchObject({ kind: 'welcome', listId: c.listId, causedBy: { kind: 'key' }, to: expect.stringContaining('customer'), dropsAt: expect.any(String) });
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
    expect(await c.ok('GET', '/held')).toMatchObject({ people: 1, recipients: 1 });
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

  it('what nobody released in seven days is dropped, and said', async () => {
    await singleOptIn();
    await limits(1, 5);
    for (const address of addresses('customer', 3)) await signs(address);
    await h.ctx.db.execute(sql`update email_messages set state_at = now() - interval '7 days 1 minute' where address = 'customer1@example.com'`);
    await dropOldHeld(h.ctx);
    expect((await welcomes()).map(({ state, stateReason }) => [state, stateReason])).toEqual([['queued', null], ['canceled', 'held_too_long'], ['pending', null]]);
    const [entry] = await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.kind, 'automatic_dropped'));
    expect(entry).toMatchObject({ actorUserId: null, details: { messages: 1, days: 7 } });
    expect((await h.ctx.db.select().from(emailIncidents))[0]!.closedAt).toBeNull();
    // Its contact deleted, the last one is gone, and with it the notice.
    const { messages } = await c.ok('GET', '/held');
    await c.ok('DELETE', `/contacts/${messages[0].contactId}`);
    await dropOldHeld(h.ctx);
    expect((await h.ctx.db.select().from(emailIncidents))[0]!.closedAt).not.toBeNull();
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
    for (const act of ['confirm', 'release', 'resume']) expect(errorCode(await c.byKey('POST', `/sendings/${running}/${act}`, act === 'release' ? { people: 1, wave: 2 } : { confirmRecipientCount: 10 })), act).toBe('key_sending_disabled');
    await c.ok('PATCH', '', { keySending: true });
    expect(errorCode(await c.byKey('POST', `/sendings/${running}/confirm`, { confirmRecipientCount: 10 }))).toBe('insufficient_scope');
    expect(errorCode(await c.byKey('PUT', `/sendings/${scheduled}/schedule`, monday))).toBe('insufficient_scope');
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
    const [waiting, guarded] = [await start('waiting'), await start('guarded')];
    await c.leave();
    await c.ok('POST', `/sendings/${waiting}/hold`);
    await h.ctx.db.execute(sql`update email_sendings set state = 'paused', paused_by = 'guard', paused_figures = '{}' where id = ${guarded}`);
    await c.ok('PATCH', '', { keySending: false });
    expect((await row(waiting)).heldDetails).toEqual({ waveHeld: true });
    expect((await row(guarded)).heldDetails).toEqual({ guard: true });
    await c.ok('POST', `/sendings/${waiting}/confirm`, { confirmRecipientCount: 6 });
    expect(await row(waiting)).toMatchObject({ state: 'held', heldReason: 'wave_held', startedByCredentialId: null });
    await c.ok('POST', `/sendings/${guarded}/confirm`, { confirmRecipientCount: 6 });
    const after = await row(guarded);
    expect([after.state, after.guardSince !== null]).toEqual(['sending', true]);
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
