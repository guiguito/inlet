import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailActivity, emailMessages, emailSendings } from '../../src/db/schema.js';
import { asAdmin, errorCode, errorDetails } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { deliver, messagesOf } from '../setup/mail.js';
import { addPeople, CONTENT, edition, sendingRow } from '../setup/sendings.js';

/** What a person writes of a campaign, who may do what with one, and its pre-flight (EM-600 to EM-606, EM-422, EM-440, EM-442, EM-150, EM-602). */
describe('campaigns', () => {
  let h: Harness;
  let c: Campaigns;
  let fake: FakeProvider;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    fake = installFakeProvider();
    c = await campaigns(h);
  });
  const failing = (answer: { checks: { check: string; status: string; findings: { message: string }[] }[] }) => answer.checks.filter(({ status }) => status === 'failure').map(({ check }) => check);
  async function member(role: string) {
    const { token } = await c.ok('POST', '/invitations', { role });
    await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, payload: { email: `${role}@example.com`, password: 'a-long-enough-password' } });
    const cookie = await signIn(h.app, `${role}@example.com`, 'a-long-enough-password');
    return (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, payload?: object) => h.app.inject({ method, url: `${c.base}${path}`, headers: { cookie }, ...(payload ? { payload } : {}) });
  }

  describe('the draft', () => {
    it('is saved by its revision, and a second person on an older one is refused and loses nothing', async () => {
      const made = await c.write();
      expect(made).toMatchObject({ id: expect.stringMatching(/^cmp_/), kind: 'campaign', state: 'draft', name: 'Spring', key: 'spring', revision: 0, draft: { stream: 'marketing', listId: c.listId, holdoutPercent: 0 }, changesNotInVersion: false });
      expect((await c.write()).key).toBe('spring-2');
      expect((await c.write({ name: '冬の潮' })).key).toBe('campaign');
      const saved = await c.ok('PATCH', `/campaigns/${made.id}`, { revision: 0, name: 'Summer' });
      expect(saved).toMatchObject({ name: 'Summer', key: 'spring', revision: 1, draft: { name: 'Summer' } });
      const late = await c.ask('PATCH', `/campaigns/${made.id}`, { revision: 0, name: 'Autumn' });
      expect([late.statusCode, errorCode(late)]).toEqual([409, 'stale_revision']);
      // The last save sent again, its answer lost.
      expect(await c.ok('PATCH', `/campaigns/${made.id}`, { revision: 0, name: 'Summer' })).toMatchObject({ revision: 1 });
      expect((await c.read(made.id)).name).toBe('Summer');
    });

    it('names its lists by their ID, and rules as they were understood', async () => {
      const [{ key }] = (await c.ok('GET', '/lists')).lists;
      const rules = { groups: [{ rules: [{ field: 'list', operator: 'equals', list: key, value: 'subscribed' }] }] };
      const made = await c.write({ listId: key, audience: { rules, exclude: { lists: [key] } } });
      expect(made.draft).toMatchObject({ listId: c.listId, audience: { rules: { match: 'all', groups: [{ rules: [{ list: c.listId }] }] }, exclude: { lists: [c.listId] } } });
      const gone = await c.ask('PATCH', `/campaigns/${made.id}`, { revision: 0, audience: { exclude: { lists: ['nowhere'] } } });
      expect([errorCode(gone), errorDetails(gone)]).toMatchObject(['not_found', [{ path: 'audience.exclude.lists.0' }]]);
      const wrong = await c.ask('PATCH', `/campaigns/${made.id}`, { revision: 0, audience: { rules: { groups: [{ rules: [{ field: 'shoeSize' }] }] } } });
      expect(wrong.statusCode).toBe(400);
    });

    it('is written in Markdown too, in both versions of a test', async () => {
      const markdown = (text: string) => ({ en: { subject: text, preheader: 'p', markdown: `# ${text}` } });
      const made = await c.write({ content: markdown('A'), test: { what: 'content', b: { content: markdown('B') } } });
      expect(made.draft.content.en.blocks).toEqual([{ type: 'heading', level: 1, text: 'A' }]);
      expect(made.draft.test.b.content.en.blocks).toEqual([{ type: 'heading', level: 1, text: 'B' }]);
      const as = await c.ok('GET', `/campaigns/${made.id}?body=markdown`);
      expect([as.draft.content.en.markdown.trim(), as.draft.test.b.content.en.markdown.trim()]).toEqual(['# A', '# B']);
    });

    it('begins with the content of a template, and a template with that of a campaign (EM-422)', async () => {
      const template = await c.ok('POST', '/templates', { name: 'Monthly', purpose: 'campaign', content: { en: edition('Monthly', 'What is new') } });
      const made = await c.write({ content: undefined, templateId: template.id });
      expect(made.draft.content.en.subject).toBe('Monthly');
      await c.ok('PATCH', `/templates/${template.id}`, { revision: 0, content: { en: edition('Weekly', 'x') } });
      expect((await c.read(made.id)).draft.content.en.subject).toBe('Monthly');
      const back = await c.ok('POST', '/templates', { name: 'Again', fromSendingId: made.id });
      expect(back).toMatchObject({ purpose: 'campaign', content: { en: { subject: 'Monthly' } } });
      const receipt = await c.ok('POST', '/templates', { name: 'Receipt', purpose: 'transactional', content: { en: edition('Order', '{{value.order}}') }, values: [{ key: 'order', example: 'A7' }] });
      expect((await c.ask('POST', '/campaigns', { name: 'x', templateId: receipt.id })).statusCode).toBe(400);
    });

    it('is counted as it is built, saved or not (EM-601)', async () => {
      await addPeople(h.ctx, c.id, 3, { lists: [c.listId], tags: ['vip'] });
      await addPeople(h.ctx, c.id, 2, { prefix: 'q', lists: [c.listId] });
      const made = await c.write();
      expect(await c.ok('POST', `/campaigns/${made.id}/audience`, {})).toMatchObject({ recipients: 5, matched: 5, languages: [{ language: 'en', people: 5, edition: 'en' }], contacts: expect.any(Array) });
      const narrowed = await c.ok('POST', `/campaigns/${made.id}/audience`, { audience: { tags: ['VIP'] } });
      expect([narrowed.recipients, narrowed.contacts.length]).toEqual([3, 3]);
      expect((await c.read(made.id)).revision).toBe(0);
    });

    it('is duplicated from any state, archived once over, and deleted while nothing has left (EM-605)', async () => {
      await addPeople(h.ctx, c.id, 2, { lists: [c.listId] });
      const made = await c.write({ holdoutPercent: 0, audience: { tags: [] } });
      expect((await c.ask('POST', `/campaigns/${made.id}/archive`, {})).statusCode).toBe(409);
      await c.ok('POST', `/sendings/${made.id}/send`, { confirmRecipientCount: 2 });
      await c.leave();
      expect((await c.read(made.id)).state).toBe('sent');
      const copy = await c.ok('POST', `/campaigns/${made.id}/duplicate`);
      expect(copy).toMatchObject({ state: 'draft', name: 'Spring (copy)', key: 'spring-copy', revision: 0, startedAt: null, audience: null, waves: [], draft: { content: made.draft.content } });
      const creator = await member('creator');
      expect((await creator('DELETE', `/campaigns/${made.id}`)).statusCode).toBe(403);
      expect((await creator('DELETE', `/campaigns/${copy.id}`)).statusCode).toBe(200);
      expect((await c.ok('POST', `/campaigns/${made.id}/archive`, {})).archivedAt).not.toBeNull();
      expect((await c.ok('GET', '/campaigns')).campaigns).toEqual([]);
      expect((await c.ok('GET', '/campaigns?archived=true')).campaigns).toMatchObject([{ id: made.id, state: 'sent' }]);
      expect((await c.ok('POST', `/campaigns/${made.id}/archive`, { archived: false })).archivedAt).toBeNull();
      expect((await c.ask('DELETE', `/campaigns/${made.id}`)).statusCode).toBe(200);
      // What was sent stays in the log.
      expect((await messagesOf(h.ctx, c.id)).map(({ state }) => state)).toEqual(['accepted', 'accepted']);
      expect((await c.ask('GET', `/campaigns/${made.id}`)).statusCode).toBe(404);
    });

    it('is listed newest first, by state, list and words, a page at a time', async () => {
      const ids = [];
      for (const name of ['One', 'Two', 'Three%']) ids.push((await c.write({ name })).id);
      const names = async (query: string) => (await c.ok('GET', `/campaigns${query}`)).campaigns.map(({ name }: { name: string }) => name);
      expect(await names('')).toEqual(['Three%', 'Two', 'One']);
      expect(await names('?search=%25')).toEqual(['Three%']);
      expect(await names('?state=sent')).toEqual([]);
      expect(await names(`?listId=${c.listId}&state=draft`)).toHaveLength(3);
      const first = await c.ok('GET', '/campaigns?limit=2');
      expect(await names(`?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`)).toEqual(['One']);
      expect(first.campaigns[0]).not.toHaveProperty('draft');
    });
  });

  describe('pre-flight and tests (EM-440, EM-442)', () => {
    it('says of the audience that it is empty, that a list is gone, who is left out, and who has nothing for a tag', async () => {
      const made = await c.write({ content: { en: edition('News', 'Hello {{first_name}}') } });
      const empty = await c.ok('POST', `/sendings/${made.id}/preflight`, {});
      expect([empty.sendable, failing(empty), empty.audience.recipients]).toEqual([false, ['audience'], 0]);
      await addPeople(h.ctx, c.id, 2, { lists: [c.listId], firstName: null });
      await addPeople(h.ctx, c.id, 2, { prefix: 'q', lists: [c.listId] });
      await c.ok('POST', '/suppressions', { address: 'q1@example.com' });
      const some = await c.ok('POST', `/sendings/${made.id}/preflight`, {});
      expect([some.sendable, some.audience.recipients, some.recipients]).toEqual([true, 3, 3]);
      const said = (check: string) => some.checks.find((one: { check: string }) => one.check === check).findings.map(({ message }: { message: string }) => message).join(' ');
      expect(said('audience')).toMatch(/1 person is suppressed/);
      expect(said('tags')).toMatch(/2 people have nothing for \{\{first_name\}\}/);
      const list = await c.ok('POST', '/lists', { name: 'Soon gone' });
      const other = await c.write({ listId: list.id });
      await c.ok('DELETE', `/lists/${list.id}?confirm=Soon%20gone`);
      const gone = await c.ok('POST', `/sendings/${other.id}/preflight`, {});
      expect([gone.sendable, failing(gone), gone.audience]).toEqual([false, ['audience'], null]);
      expect((await c.act(other.id, 'send', { confirmRecipientCount: 0 })).json().error).toMatchObject({ code: 'preflight_failed', details: [{ path: 'audience' }] });
    });

    it('answers a sender or a brand that is gone as a failure, and not as an error', async () => {
      await addPeople(h.ctx, c.id, 1, { lists: [c.listId] });
      const made = await c.write({ senderId: 'snd_gone' });
      const answer = await c.ok('POST', `/sendings/${made.id}/preflight`, {});
      expect([answer.sendable, failing(answer)]).toEqual([false, ['sender']]);
    });

    it('sends a test of either version, with the name, the parameters and the values a reader gets', async () => {
      const [ada] = await addPeople(h.ctx, c.id, 1, { firstName: 'Ada' });
      const made = await c.write({ content: { en: edition('For {{first_name}}', '[Shop](https://shop.example/a) {{list_name}}') }, test: { what: 'sender_name', b: { senderName: 'Ada of Harbour' } } });
      const sent = await c.ask('POST', `/sendings/${made.id}/test`, { to: ['me@example.com'], variant: 'b', contactId: ada });
      expect(sent.statusCode, sent.body).toBe(202);
      await deliver(h.ctx);
      expect(fake.accepted).toMatchObject([{ subject: '[Test] For Ada', from: { name: 'Ada of Harbour' }, text: expect.stringContaining('https://shop.example/a?utm_source=inlet&utm_medium=email&utm_campaign=spring') }]);
      expect(fake.accepted[0]!.text).toContain('Product updates');
      expect((await c.read(made.id)).state).toBe('draft');
      expect((await c.byKey('POST', `/sendings/${made.id}/test`, { to: ['me@example.com'] })).statusCode).toBe(403);
      const alone = await c.write();
      expect((await c.act(alone.id, 'test', { to: ['me@example.com'], variant: 'b' })).statusCode).toBe(400);
    });
  });

  describe('who may (EM-150, EM-602)', () => {
    it('with key sending off a key cannot send, schedule, move, update, resume or confirm', async () => {
      await addPeople(h.ctx, c.id, 2, { lists: [c.listId] });
      const count = { confirmRecipientCount: 2 };
      const soon = { ...count, local: '2030-01-01T09:00', timezone: 'UTC' };
      const made = await c.write();
      const refused = async (method: 'POST' | 'PUT' | 'PATCH', path: string, body: object) => {
        const answer = await c.byKey(method, path, body);
        expect([answer.statusCode, errorCode(answer)], `${method} ${path}`).toEqual([403, 'key_sending_disabled']);
      };
      expect((await c.byKey('PATCH', `/campaigns/${made.id}`, { revision: 0, name: 'By a key' })).statusCode).toBe(200);
      await refused('POST', `/sendings/${made.id}/send`, count);
      await refused('PUT', `/sendings/${made.id}/schedule`, soon);
      await c.ok('PUT', `/sendings/${made.id}/schedule`, soon);
      await refused('PUT', `/sendings/${made.id}/schedule`, { ...soon, local: '2030-01-02T09:00' });
      await refused('POST', `/sendings/${made.id}/update-scheduled`, count);
      // What it edits is kept beside, for a person.
      expect((await c.byKey('PATCH', `/campaigns/${made.id}`, { revision: 1, name: 'Beside' })).json()).toMatchObject({ changesNotInVersion: true, state: 'scheduled' });
      expect((await c.byKey('DELETE', `/sendings/${made.id}/schedule`)).json()).toMatchObject({ state: 'draft', name: 'Beside' });
      await h.ctx.db.update(emailSendings).set({ state: 'held', heldReason: 'audience_grew', heldAt: new Date(), version: (await sendingRow(h.ctx, made.id)).draft }).where(eq(emailSendings.id, made.id));
      await refused('POST', `/sendings/${made.id}/confirm`, count);
      await h.ctx.db.update(emailSendings).set({ state: 'draft', version: null }).where(eq(emailSendings.id, made.id));
      await c.ok('POST', `/sendings/${made.id}/send`, count);
      await refused('POST', `/sendings/${made.id}/pause`, { until: new Date(Date.now() + 60_000).toISOString() });
      expect((await c.byKey('POST', `/sendings/${made.id}/pause`, {})).json()).toMatchObject({ state: 'paused' });
      await refused('POST', `/sendings/${made.id}/resume`, {});
      const { revision } = await c.read(made.id);
      await refused('PATCH', `/campaigns/${made.id}`, { revision, plan: { steps: [{ rest: true }] } });
      await refused('PATCH', `/campaigns/${made.id}`, { revision, pausedUntil: new Date(Date.now() + 60_000).toISOString() });
      expect((await c.byKey('POST', `/sendings/${made.id}/stop`, {})).json()).toMatchObject({ state: 'stopped' });
      // On, it may.
      await c.ok('PATCH', '', { keySending: true });
      const other = await c.write();
      expect((await c.byKey('POST', `/sendings/${other.id}/send`, count)).json()).toMatchObject({ state: 'sending', startedBy: { kind: 'key' } });
    });

    it('a service campaign is refused to a Creator, and to a key even with key sending on', async () => {
      await addPeople(h.ctx, c.id, 2);
      await c.ok('PATCH', '', { keySending: true });
      const made = await c.write({ stream: 'service', listId: null, content: { en: edition('Terms', 'New terms') } });
      const send = { confirmRecipientCount: 2, promotesNothing: true };
      const creator = await member('creator');
      const byCreator = await creator('POST', `/sendings/${made.id}/send`, send);
      expect([byCreator.statusCode, errorCode(byCreator)]).toEqual([403, 'forbidden']);
      const byKey = await c.byKey('POST', `/sendings/${made.id}/send`, send);
      expect([byKey.statusCode, errorCode(byKey)]).toEqual([403, 'insufficient_scope']);
      const unsaid = await c.act(made.id, 'send', { confirmRecipientCount: 2 });
      expect([unsaid.statusCode, errorDetails(unsaid)]).toMatchObject([400, [{ path: 'promotesNothing' }]]);
      expect((await c.act(made.id, 'send', send)).json()).toMatchObject({ state: 'sending' });
      await c.leave();
      expect(fake.accepted).toHaveLength(2);
      expect((await h.ctx.db.select().from(emailMessages)).map(({ stream, listId }) => [stream, listId])).toEqual([['service', null], ['service', null]]);
    });

    it('the guard of one that has started is made stricter by a key, and loosened by an Admin alone (7.2)', async () => {
      await addPeople(h.ctx, c.id, 1, { lists: [c.listId] });
      const made = await c.write({ guard: { bouncePercent: 1, complaintPercent: null } });
      await c.ok('POST', `/sendings/${made.id}/send`, { confirmRecipientCount: 1 });
      const creator = await member('creator');
      const path = `/campaigns/${made.id}`;
      expect((await c.byKey('PATCH', path, { revision: 0, guard: { bouncePercent: 0.5, complaintPercent: null } })).statusCode).toBe(200);
      const looser = { revision: 1, guard: null };
      expect([errorCode(await c.byKey('PATCH', path, looser)), errorCode(await creator('PATCH', path, looser))]).toEqual(['insufficient_scope', 'forbidden']);
      expect((await c.ask('PATCH', path, looser)).statusCode).toBe(200);
    });

    it('what is not there yet is refused by its name, and never ignored', async () => {
      await addPeople(h.ctx, c.id, 10, { lists: [c.listId] });
      const steps = (percent: number) => ({ steps: [{ percent }, { rest: true }] });
      for (const [path, more] of [['plan', { plan: steps(20) }], ['plan', { plan: { warmup: true } }], ['test', { test: { what: 'subject', b: { subjects: { en: 'Other' } } } }], ['goal', { goal: { source: 'custom', event: 'bought' } }]] as const) {
        const made = await c.write(more);
        const answer = await c.act(made.id, 'send', { confirmRecipientCount: 10 });
        expect([answer.statusCode, errorDetails(answer)], path).toMatchObject([400, [{ path }]]);
        expect((await c.read(made.id)).state).toBe('draft');
      }
      // One wave of everybody is what there is.
      const whole = await c.write({ plan: { steps: [{ rest: true }] } });
      expect((await c.act(whole.id, 'send', { confirmRecipientCount: 10 })).statusCode).toBe(200);
    });
  });

  it('a database is not deleted while a sending goes on, until it is paused or stopped (EM-005)', async () => {
    await addPeople(h.ctx, c.id, 2, { lists: [c.listId] });
    const made = await c.write();
    await c.ok('POST', `/sendings/${made.id}/send`, { confirmRecipientCount: 2 });
    expect((await c.ok('GET', '/deletion-impact')).sendingsInProgress).toBe(1);
    const refused = await c.ask('DELETE', '');
    expect(errorCode(refused)).toBe('email_sending_in_progress');
    await c.ok('POST', `/sendings/${made.id}/pause`, {});
    expect((await asAdmin(h, 'DELETE', c.base)).statusCode).toBe(200);
    await c.leave();
    expect(fake.accepted).toHaveLength(0);
  });

  it('writes in the activity what each did, without an address or a word of the content', async () => {
    await addPeople(h.ctx, c.id, 2, { lists: [c.listId] });
    const made = await c.write();
    const count = { confirmRecipientCount: 2 };
    await c.ok('PUT', `/sendings/${made.id}/schedule`, { ...count, local: '2030-01-01T09:00', timezone: 'Europe/Paris' });
    await c.ok('POST', `/sendings/${made.id}/update-scheduled`, count);
    await c.ok('DELETE', `/sendings/${made.id}/schedule`);
    await c.ok('POST', `/sendings/${made.id}/send`, count);
    await c.ok('POST', `/sendings/${made.id}/pause`, {});
    await c.ok('POST', `/sendings/${made.id}/resume`, {});
    await c.leave();
    const entries = await h.ctx.db.select().from(emailActivity).where(sql`kind like 'sending%' or kind = 'wave_released'`).orderBy(emailActivity.id);
    expect(entries.map(({ kind }) => kind)).toEqual(['sending_scheduled', 'sending_updated', 'sending_unscheduled', 'sending_sent', 'sending_paused', 'sending_resumed', 'wave_released', 'sending_finished']);
    expect(entries.every(({ subjectId }) => subjectId === made.id)).toBe(true);
    expect(JSON.stringify(entries)).not.toMatch(/@example|News for/);
    expect(CONTENT.en.subject).toContain('News for');
  });
});
