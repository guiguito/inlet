import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asAdmin, errorCode } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { fakeEvents } from '../setup/mail-events.js';
import { messagesOf } from '../setup/mail.js';
import { press } from '../setup/public.js';
import { addPeople, CONTENT, edition } from '../setup/sendings.js';
import { drainSendings } from '../../src/services/email/sending-runner.js';

/** What the tasks of Release 11 built and no test of theirs asserted: found by reading each criterion against its evidence (docs/plans/email-release-11-acceptance.md). */
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('Release 11, what was left to prove', () => {
  let h: Harness;
  let c: Campaigns;
  let fake: FakeProvider;
  const provider = fakeEvents(() => h, () => c.connectionId);

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    c = await campaigns(h);
  });

  const to = () => fake.accepted.map(({ to: { address } }) => address).toSorted();
  const letter = async (readers: number, more: Json = {}) => {
    const made = await c.ok('POST', '/newsletters', { name: 'Harbour Notes' });
    await addPeople(h.ctx, c.id, readers, { lists: [made.listId], ...more });
    return made;
  };
  const issue = async (of: Json, name: string, more: Json = {}) => (await c.ok('POST', `/newsletters/${of.id}/issues`, { name, content: CONTENT, ...more })).id as string;
  const send = (id: string, confirmRecipientCount: number) => c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount });
  /** The address of the header that a mail client posts to. */
  const oneClick = (address: string) => /<https:\/\/[^/]+(\/[^>]+)>/.exec(fake.accepted.find((one) => one.to.address === address)!.headers.find(({ name }) => name === 'List-Unsubscribe')!.value)![1]!;

  it('one click on the last issue, once the next is staged, leaves its message skipped (hub section 12)', async () => {
    const made = await letter(2);
    await send(await issue(made, 'First'), 2);
    await c.leave();
    const next = await issue(made, 'Second');
    await send(next, 2);
    await drainSendings(h.ctx);
    expect((await messagesOf(h.ctx, c.id)).filter(({ sendingId }) => sendingId === next).map(({ state }) => state)).toEqual(['queued', 'queued']);
    expect((await press(h.app, oneClick('p1@example.com'), { 'List-Unsubscribe': 'One-Click' })).statusCode).toBe(200);
    fake.accepted.length = 0;
    await c.leave();
    expect(to()).toEqual(['p2@example.com']);
    expect((await messagesOf(h.ctx, c.id)).filter(({ sendingId }) => sendingId === next).map(({ address, state, stateReason }) => [address, state, stateReason]).toSorted()).toEqual([['p1@example.com', 'skipped', 'not_subscribed'], ['p2@example.com', 'accepted', null]]);
  });

  it('who leaves the list, or everything, between two waves receives nothing in the next (campaigns section 6)', async () => {
    const people = await addPeople(h.ctx, c.id, 6, { lists: [c.listId] });
    const { id } = await c.write({ plan: { steps: [{ people: 2 }, { rest: true }], release: 'by_hand', everyMinutes: 240 } });
    await send(id, 6);
    await drainSendings(h.ctx);
    await c.ok('POST', `/sendings/${id}/release`, { people: 2, wave: 1, confirmRecipientCount: 2 });
    await c.leave();
    const waiting = people.map((contactId, i) => ({ contactId, address: `p${i + 1}@example.com` })).filter(({ address }) => !to().includes(address));
    expect(waiting).toHaveLength(4);
    const [one, two, ...others] = waiting;
    await c.ok('POST', `/lists/${c.listId}/subscriptions`, { contactId: one!.contactId, state: 'unsubscribed' });
    await c.ok('POST', '/suppressions', { address: two!.address, reason: 'unsubscribed_all' });
    fake.accepted.length = 0;
    await c.ok('POST', `/sendings/${id}/release`, { percent: 100, wave: 2, confirmRecipientCount: 4 });
    await c.leave();
    expect(to()).toEqual(others.map(({ address }) => address).toSorted());
    expect((await c.read(id)).state).toBe('sent');
  });

  it('a receipt that bounces for good stops the next issue to that address, and one that bounces for a while does not (hub section 12)', async () => {
    const made = await letter(3);
    for (const address of ['p1@example.com', 'p2@example.com']) await c.ok('POST', '/messages', { to: address, content: { en: { format: 'text', subject: 'Receipt', preheader: '', text: 'Paid.' } } });
    await c.leave();
    const receipt = (address: string) => fake.accepted.find((one) => one.to.address === address)!.reference;
    await provider.happens(provider.event('bounced', receipt('p1@example.com'), { bounceClass: 'hard' }), provider.event('bounced', receipt('p2@example.com'), { bounceClass: 'soft' }));
    fake.accepted.length = 0;
    const id = await issue(made, 'Winter tides');
    expect((await c.ok('POST', `/sendings/${id}/preflight`, {})).audience).toMatchObject({ recipients: 2, leftOut: { suppressed: 1 } });
    await send(id, 2);
    await c.leave();
    expect(to()).toEqual(['p2@example.com', 'p3@example.com']);
  });

  it('a condition on a tag chooses what each reads, in an issue and in a campaign (newsletters section 6, EM-414)', async () => {
    const made = await letter(1, { tags: ['vip'] });
    await addPeople(h.ctx, c.id, 1, { prefix: 'q', lists: [made.listId, c.listId] });
    await addPeople(h.ctx, c.id, 1, { prefix: 'v', lists: [c.listId], tags: ['VIP'] });
    const content = { en: edition('News', '{% if tag == "vip" %}\nFOR VIP\n{% else %}\nFOR ALL\n{% endif %}') };
    await send(await issue(made, 'Winter tides', { content }), 2);
    await send((await c.write({ content })).id, 2);
    await c.leave();
    expect(fake.accepted.map(({ to: { address }, text }) => [address, /FOR \w+/.exec(text!)![0]]).toSorted()).toEqual([['p1@example.com', 'FOR VIP'], ['q1@example.com', 'FOR ALL'], ['q1@example.com', 'FOR ALL'], ['v1@example.com', 'FOR VIP']]);
  });

  it('another colour of the brand changes the page of an issue and not what was sent (newsletters section 6, EM-453)', async () => {
    const brand = await c.ok('POST', '/brands', { name: 'Harbour' });
    const made = await letter(1);
    await c.ok('PATCH', `/newsletters/${made.id}`, { revision: made.revision, brandId: brand.id });
    const id = await issue(made, 'Winter tides', { content: { en: edition('Winter tides', '[CTA: Read it -> https://example.com/a]') } });
    await send(id, 1);
    await c.leave();
    const [message] = await messagesOf(h.ctx, c.id);
    const kept = async () => (await c.ok('GET', `/messages/${message!.id}/content`)).content.html as string;
    const draftOf = async () => (await c.ok('POST', `/newsletters/${made.id}/preview`, { what: 'reader', issueId: id })).html as string;
    const [before, page] = [await kept(), await draftOf()];
    await c.ok('PATCH', `/brands/${brand.id}`, { light: { ...brand.light, accent: '#0055aa' } });
    expect(await kept()).toBe(before);
    expect(before.toLowerCase()).not.toContain('#0055aa');
    expect(await draftOf()).not.toBe(page);
  });

  it('a sender that a scheduled or a running sending uses is not deleted (EM-245)', async () => {
    await addPeople(h.ctx, c.id, 1, { lists: [c.listId] });
    const sender = await c.ok('POST', '/senders', { label: 'News', fromName: 'News', fromAddress: 'news@mail.example.com', postalAddress: '1 Quay' });
    const { id } = await c.write({ senderId: sender.id });
    await c.ok('PUT', `/sendings/${id}/schedule`, { local: '2031-03-04T09:00', timezone: 'UTC', confirmRecipientCount: 1 });
    const remove = () => c.ask('DELETE', `/senders/${sender.id}`);
    const refused = await remove();
    expect([refused.statusCode, errorCode(refused)]).toEqual([409, 'sending_state_conflict']);
    expect(refused.json().error.message).toContain('Spring');
    await c.ok('DELETE', `/sendings/${id}/schedule`);
    // Begun, and nobody drawn yet: no message says it.
    await send(id, 1);
    expect(errorCode(await remove())).toBe('sending_state_conflict');
    await c.leave();
    expect((await c.read(id)).state).toBe('sent');
    expect((await remove()).statusCode).toBeLessThan(300);
    expect((await asAdmin(h, 'GET', `${c.base}/senders/${sender.id}`)).statusCode).toBe(404);
  });
});
