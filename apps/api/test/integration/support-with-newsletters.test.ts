import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { EMAIL_NOTIFICATION_KINDS, SUPPORT_NOTIFICATION_KINDS } from '@inlet/shared';
import { asAdmin, withKey } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { stage, startedSending } from '../setup/sendings.js';
import { message, setupSupport, type SupportSetup } from '../setup/support.js';

/** What Customer Support (Release 13) and newsletters and campaigns (Release 11) know of one person, in one project. */

const [USER, ADDRESS] = ['user-of-ada', 'ada@example.com'];
let h: Harness;
let s: SupportSetup;
let c: Campaigns;
let campaign: string;
let conversation: string;

beforeAll(async () => {
  h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]!, INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
  installFakeProvider();
});
afterAll(() => h.close());
beforeEach(async () => {
  await h.reset();
  s = await setupSupport(h);
  c = await campaigns(h, s.projectId);
  for (const [address, userId] of [[ADDRESS, USER], ['bob@example.com', 'user-of-bob']]) await c.ok('POST', '/contacts', { address, userId, subscriptions: [{ list: c.listId, consent: 'At the counter' }] });
  campaign = (await c.write()).id;
  const { revision } = await c.read(campaign);
  const sent = await c.act(campaign, 'send', { revision, confirmRecipientCount: 2 });
  expect(sent.statusCode, sent.body).toBeLessThan(300);
  await c.leave();
  const tracked = await withKey(h.app, s.secretKey, 'POST', `${c.base}/events`, { contact: { userId: USER }, name: 'order_paid', eventId: 'order-7' });
  expect(tracked.statusCode, tracked.body).toBeLessThan(300);
  conversation = (await s.openAs({ token: await s.token(USER, { email: ADDRESS }) }, message())).conversation.id;
});

const stageAnother = async () => stage(h.ctx, await startedSending(h.ctx, c.id, { name: 'Summer', listId: c.listId }));

it('the panel beside a conversation shows the campaign the person received, and does not call deleted what is not written yet', async () => {
  const part = await asAdmin(h, 'GET', `${s.base}/conversations/${conversation}/context/email`);
  expect(part.json()).toMatchObject({ claimed: [], databases: [{ id: c.id, contact: { address: ADDRESS }, messages: [{ subject: expect.stringContaining('News for'), state: 'accepted' }] }] });

  // Drawn, and waiting for its wave: the subject is written as it leaves.
  await stageAnother();
  const [waiting] = (await asAdmin(h, 'GET', `${s.base}/conversations/${conversation}/context/email`)).json().databases[0].messages;
  expect(waiting).toMatchObject({ subject: null, state: 'pending', storeContent: true, contentRemovedAt: null });
});

it.each([['user', USER], ['address', ADDRESS]])('one erasure by %s counts and takes the custom events and the conversations, and leaves the campaign its counts', async (kind, id) => {
  const looked = (await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures/preview`, { kind, id })).json();
  const counted = Object.fromEntries(looked.databases.map((one: { type: string; counts: unknown }) => [one.type, one.counts]));
  expect(counted).toMatchObject({ email: { contacts: 1, messages: 1, customEvents: 1 }, support: { conversations: 1 } });

  const erased = await asAdmin(h, 'POST', `/v1/projects/${s.projectId}/erasures`, { kind, id, confirm: id, databases: [c.id, s.databaseId] });
  expect(erased.statusCode, erased.body).toBeLessThan(300);
  expect(Object.fromEntries(erased.json().databases.map((one: { type: string; deleted: unknown }) => [one.type, one.deleted]))).toEqual(counted);
  const { rows } = await h.ctx.db.execute(sql`select (select count(*) from email_custom_events)::int as events, (select count(*) from support_conversations)::int as conversations, (select count(*) from email_messages where sending_id = ${campaign})::int as messages`);
  expect(rows).toEqual([{ events: 0, conversations: 0, messages: 2 }]);
});

it('each type announces its own kinds, and no other', async () => {
  const settings = async (path: string) => (await asAdmin(h, 'GET', `${path}/slack-notifications`)).json();
  const [email, support] = [await settings(c.base), await settings(s.base)];
  expect([Object.keys(email.emailKinds).toSorted(), email.supportKinds]).toEqual([[...EMAIL_NOTIFICATION_KINDS].toSorted(), undefined]);
  expect([Object.keys(support.supportKinds).toSorted(), support.emailKinds]).toEqual([[...SUPPORT_NOTIFICATION_KINDS].toSorted(), undefined]);
});
