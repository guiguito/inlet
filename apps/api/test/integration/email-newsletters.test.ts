import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailActivity, emailLists, emailNewsletters, emailSendings } from '../../src/db/schema.js';
import { findCredential } from '../../src/services/access.js';
import { newsletterAt, publicIssue, publicIssues } from '../../src/services/email/issues.js';
import { sendNow } from '../../src/services/email/sending-acts.js';
import { stageMessages } from '../../src/services/email/staging.js';
import { asAdmin, createProject, errorCode, errorDetails } from '../setup/api.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { interrupted } from '../setup/interrupted.js';
import { databaseRow, messagesOf } from '../setup/mail.js';
import { addPeople, CONTENT, draw, edition, sendingRow } from '../setup/sendings.js';

/** Newsletters, their list and their address, and their issues: on the sendings that campaigns use, and on the web (EM-460, EM-466, EM-470 to EM-478). */
describe('newsletters', () => {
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
  afterEach(() => void vi.useRealTimers());

  type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const newsletter = (more: Json = {}) => c.ok('POST', '/newsletters', { name: 'Harbour Notes', ...more });
  const issue = (of: Json, more: Json = {}) => c.ok('POST', `/newsletters/${of.id}/issues`, { name: 'Winter tides', content: CONTENT, ...more });
  const read = (id: string) => c.ok('GET', `/issues/${id}`);
  const save = (id: string, revision: number, change: Json) => c.ask('PATCH', `/issues/${id}`, { revision, ...change });
  const readers = (of: Json, n = 2, more = {}) => addPeople(h.ctx, c.id, n, { lists: [of.listId], ...more });
  const send = async (id: string, n = 2) => {
    await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: n });
    await c.leave();
    return read(id);
  };
  const refused = (answer: { statusCode: number; body: string }) => [answer.statusCode, errorCode(answer)];
  const conflict = [409, 'sending_state_conflict'];
  const row = async (id: string) => (await h.ctx.db.select().from(emailNewsletters).where(eq(emailNewsletters.id, id)))[0]!;
  const at = async (id: string, slug: string) => publicIssue(h.ctx.db, await row(id), slug);
  async function member(role: string) {
    const { token } = await c.ok('POST', '/invitations', { role });
    await h.app.inject({ method: 'POST', url: `/v1/invitations/${token}/redeem`, payload: { email: `${role}@example.com`, password: 'a-long-enough-password' } });
    const cookie = await signIn(h.app, `${role}@example.com`, 'a-long-enough-password');
    return (method: 'GET' | 'POST' | 'DELETE', path: string) => h.app.inject({ method, url: `${c.base}${path}`, headers: { cookie } });
  }

  describe('one', () => {
    it('a newsletter comes with its list, and both go together', async () => {
      const made = await newsletter({ description: 'The sea, weekly', senderId: c.senderId });
      expect(made).toMatchObject({
        id: expect.stringMatching(/^nwl_/), slug: 'harbour-notes', address: 'https://inlet.example.com/n/harbour-notes', timezone: 'UTC', defaultLanguage: 'en', languages: ['en'], embedding: 'anywhere', frequencyCap: false, quietHours: false, doubleOptIn: true, revision: 0,
        pages: { subscribe: true, archive: true, reader: true, feed: true, latestIssues: true, readerCount: false, subscribeButton: true, middleCard: true, endCard: true, shareBar: true, ownButton: false, noindex: false }, asks: { firstName: true, language: false, trackingConsent: false },
      });
      const list = () => c.ok('GET', `/lists/${made.listId}`);
      expect(await list()).toMatchObject({ name: 'Harbour Notes', description: 'The sea, weekly', senderId: c.senderId, public: true, doubleOptIn: true, newsletterId: made.id });
      // What they share is written on the newsletter alone.
      expect(refused(await c.ask('PATCH', `/lists/${made.listId}`, { name: 'Another' }))).toEqual([400, 'validation_failed']);
      await c.ok('PATCH', `/lists/${made.listId}`, { name: 'Harbour Notes', doubleOptIn: false });
      await c.ok('PATCH', `/newsletters/${made.id}`, { revision: 0, name: 'Harbour Letter' });
      expect(await list()).toMatchObject({ name: 'Harbour Letter', doubleOptIn: false });

      const alone = await c.ask('DELETE', `/lists/${made.listId}?confirm=Harbour%20Letter`);
      expect([...refused(alone), alone.json().error.message]).toEqual([409, 'list_in_use', expect.stringMatching(/"Harbour Letter"/)]);
      await readers(made, 2);
      const first = await issue(made);
      await send(first.id);
      const template = await c.ok('POST', '/templates', { name: 'Weekly', fromSendingId: first.id });
      expect(template).toMatchObject({ purpose: 'newsletter', newsletterId: made.id });
      expect(await c.ok('GET', `/newsletters/${made.id}/deletion-impact`)).toMatchObject({ name: 'Harbour Letter', readers: { subscribed: 2 }, issues: 1, reports: 1, usedBy: 0, notice: expect.stringMatching(/404/) });
      expect((await c.ok('GET', '/deletion-impact')).newsletters).toBe(1);
      const remove = (name: string) => c.ask('DELETE', `/newsletters/${made.id}?confirm=${encodeURIComponent(name)}`);
      expect(refused(await remove('Harbour'))).toEqual([400, 'confirmation_mismatch']);
      expect((await (await member('creator'))('DELETE', `/newsletters/${made.id}?confirm=Harbour%20Letter`)).statusCode).toBe(403);
      expect((await remove('Harbour Letter')).statusCode).toBe(200);
      expect((await c.ask('GET', `/lists/${made.listId}`)).statusCode).toBe(404);
      expect((await c.ask('GET', `/issues/${first.id}`)).statusCode).toBe(404);
      expect(await newsletterAt(h.ctx.db, 'harbour-notes')).toBeNull();
      expect((await c.ok('GET', `/templates/${template.id}`)).newsletterId).toBeNull();
      expect((await messagesOf(h.ctx, c.id)).map(({ state }) => state)).toEqual(['accepted', 'accepted']);
      expect((await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.kind, 'newsletter_deleted')))[0]).toMatchObject({ subjectId: made.id, details: { name: 'Harbour Letter', subscribed: 2, issues: 1 } });
    });

    it('is not deleted while one of its issues, or a campaign to its list, is under way', async () => {
      const made = await newsletter();
      await readers(made);
      const { id } = await issue(made);
      const remove = () => c.ask('DELETE', `/newsletters/${made.id}?confirm=Harbour%20Notes`);
      await c.ok('PUT', `/sendings/${id}/schedule`, { local: '2030-01-01T09:00', confirmRecipientCount: 2 });
      expect(refused(await remove())).toEqual([409, 'list_in_use']);
      await c.ok('DELETE', `/sendings/${id}/schedule`);
      const campaign = await c.write({ listId: made.listId });
      await c.ok('PUT', `/sendings/${campaign.id}/schedule`, { local: '2030-01-01T09:00', confirmRecipientCount: 2 });
      expect((await c.ok('GET', `/newsletters/${made.id}/deletion-impact`)).usedBy).toBe(1);
      expect(refused(await remove())).toEqual([409, 'list_in_use']);
      await c.ok('DELETE', `/sendings/${campaign.id}/schedule`);
      // Stopped, its last messages are still to be canceled.
      await h.ctx.db.update(emailSendings).set({ state: 'stopped' }).where(eq(emailSendings.id, id));
      expect(refused(await remove())).toEqual([409, 'list_in_use']);
      await c.leave();
      expect((await remove()).statusCode).toBe(200);
    });

    it('a changed address redirects until another newsletter takes it', async () => {
      const made = await newsletter();
      const moved = await c.ok('PATCH', `/newsletters/${made.id}`, { revision: 0, slug: 'tides' });
      expect(moved).toMatchObject({ slug: 'tides', formerSlugs: ['harbour-notes'], revision: 1 });
      const found = async (slug: string) => {
        const one = await newsletterAt(h.ctx.db, slug);
        return one && [one.newsletter.id, one.moved];
      };
      expect([await found('tides'), await found('harbour-notes'), await found('nowhere')]).toEqual([[made.id, false], [made.id, true], null]);
      // One of another email database, since addresses are of the deployment. A former address is not proposed, and is given to who asks for it.
      const other = `/v1/projects/${await createProject(h, 'Other')}/email-databases`;
      const there = `/v1/email-databases/${(await asAdmin(h, 'POST', other, { name: 'Other' })).json().id}/newsletters`;
      expect((await asAdmin(h, 'GET', `${there}/free-slug?name=Harbour%20Notes`)).json()).toEqual({ slug: 'harbour-notes-2' });
      expect(refused(await asAdmin(h, 'POST', there, { name: 'x', slug: 'tides' }))).toEqual([409, 'name_conflict']);
      const taker = (await asAdmin(h, 'POST', there, { name: 'x', slug: 'harbour-notes' })).json();
      expect([await found('harbour-notes'), (await c.ok('GET', `/newsletters/${made.id}`)).formerSlugs]).toEqual([[taker.id, false], []]);
      // Its own former one is taken back.
      await c.ok('PATCH', `/newsletters/${made.id}`, { revision: 1, slug: 'waves' });
      expect(await c.ok('PATCH', `/newsletters/${made.id}`, { revision: 2, slug: 'tides' })).toMatchObject({ slug: 'tides', formerSlugs: ['waves'] });
      expect((await c.ask('PATCH', `/newsletters/${made.id}`, { revision: 3, slug: 'Not an address' })).statusCode).toBe(400);
    });

    it('two created at once never have one address', async () => {
      const all = await Promise.all(Array.from({ length: 6 }, () => newsletter()));
      expect(all.map(({ slug }) => slug).toSorted()).toEqual(['harbour-notes', ...[2, 3, 4, 5, 6].map((n) => `harbour-notes-${n}`)]);
      expect((await newsletter({ name: '冬の潮' })).slug).toBe('newsletter');
      // Nor in several email databases, which nothing else keeps one after the other.
      const bases = [];
      for (const name of ['One', 'Two', 'Three', 'Four']) bases.push((await asAdmin(h, 'POST', `/v1/projects/${c.projectId}/email-databases`, { name })).json().id as string);
      const elsewhere = await Promise.all(bases.map((id) => asAdmin(h, 'POST', `/v1/email-databases/${id}/newsletters`, { name: 'Tide' })));
      expect(elsewhere.map((answer) => answer.json().slug).toSorted()).toEqual(['tide', 'tide-2', 'tide-3', 'tide-4']);
    });

    it('is saved by its revision, a switch at a time, and refuses what does not exist', async () => {
      const made = await newsletter();
      const patch = (revision: number, change: Json) => c.ask('PATCH', `/newsletters/${made.id}`, { revision, ...change });
      const saved = (await patch(0, { pages: { archive: false }, asks: { language: true }, languages: ['fr', 'pt-br'], words: { fr: { headline: 'Le port', ownButton: { label: 'Le site', url: 'https://example.com' } } } })).json();
      expect(saved).toMatchObject({ pages: { archive: false, reader: true, readerCount: false }, asks: { firstName: true, language: true }, languages: ['en', 'fr', 'pt-BR'], words: { fr: { headline: 'Le port' } } });
      expect((await patch(1, { pages: { feed: false } })).json().pages).toMatchObject({ archive: false, feed: false, reader: true });
      expect(refused(await patch(1, { name: 'Late' }))).toEqual([409, 'stale_revision']);
      for (const wrong of [{ senderId: 'snd_x' }, { brandId: 'brd_x' }, { timezone: 'Mars/Base' }, { defaultLanguage: 'xx-nowhere' }, { embedding: 'listed' }, { words: { fr: { ownButton: { label: 'x', url: 'javascript:alert(1)' } } } }, { pages: { unknown: true } }]) expect((await patch(2, wrong)).statusCode, JSON.stringify(wrong)).toBe(400);
      expect((await patch(2, { embedding: 'listed', embedOrigins: ['https://shop.example.com'] })).statusCode).toBe(200);
    });

    it('a key switches its cap and its quiet hours on, and never off (EM-474)', async () => {
      const made = await newsletter();
      const byKey = (revision: number, change: Json) => c.byKey('PATCH', `/newsletters/${made.id}`, { revision, ...change });
      expect((await byKey(0, { frequencyCap: true, quietHours: true })).statusCode).toBe(200);
      for (const change of [{ frequencyCap: false }, { quietHours: false }, { name: 'Other', frequencyCap: true, quietHours: false }]) expect(refused(await byKey(1, change))).toEqual([403, 'insufficient_scope']);
      expect((await byKey(1, { description: 'The sea', quietHours: true })).json()).toMatchObject({ name: 'Harbour Notes', frequencyCap: true, quietHours: true, revision: 2 });
      expect(await c.ok('PATCH', `/newsletters/${made.id}`, { revision: 2, frequencyCap: false, quietHours: false })).toMatchObject({ frequencyCap: false, quietHours: false });
      expect((await byKey(3, { frequencyCap: false })).statusCode).toBe(200);
    });

    it('is refused past the most a deployment allows, and no list is left behind', async () => {
      const { limits } = h.ctx.env;
      const most = limits.emailNewslettersMax;
      limits.emailNewslettersMax = 1;
      try {
        await newsletter();
        expect(refused(await c.ask('POST', '/newsletters', { name: 'Two' }))).toEqual([409, 'email_limit_reached']);
      } finally {
        limits.emailNewslettersMax = most;
      }
      expect(await h.ctx.db.$count(emailLists, eq(emailLists.emailDatabaseId, c.id))).toBe(2);
    });
  });

  describe('the address of an issue', () => {
    it('two issues of one title, and one with no Latin letter, have addresses of their own', async () => {
      const made = await newsletter();
      const slugs = [];
      for (const name of ['Winter tides', 'Winter tides', '冬の潮', '春の潮', 'L’été à Œrø']) slugs.push((await issue(made, { name })).issue.slug);
      expect(slugs).toEqual(['winter-tides', 'winter-tides-2', 'issue', 'issue-2', 'l-ete-a-oero']);
      // At once, and in another newsletter, where all are free.
      const more = await Promise.all([1, 2, 3].map(() => issue(made)));
      expect(more.map((one) => one.issue.slug).toSorted()).toEqual(['winter-tides-3', 'winter-tides-4', 'winter-tides-5']);
      expect((await issue(await newsletter({ name: 'Other' }))).issue.slug).toBe('winter-tides');
      const long = 'a'.repeat(80);
      const [one, two] = [await issue(made, { name: long }), await issue(made, { name: long })];
      expect([one.issue.slug.length, two.issue.slug]).toEqual([64, `${'a'.repeat(62)}-2`]);
      expect(refused(await c.ask('POST', `/newsletters/${made.id}/issues`, { name: 'x', slug: 'issue' }))).toEqual([409, 'name_conflict']);
    });

    it('a reserved word is no address of an issue', async () => {
      const made = await newsletter();
      expect((await issue(made, { name: 'Embed' })).issue.slug).toBe('embed-issue');
      const { id } = await issue(made);
      for (const slug of ['embed', 'subscribe', 'feed.xml', 'sitemap.xml', 'image', 'icon', 'seen', 'Capital', '-x', '']) expect((await save(id, 0, { slug })).statusCode, slug).toBe(400);
      expect((await save(id, 0, { slug: 'the-tides' })).json().issue).toMatchObject({ slug: 'the-tides', address: 'https://inlet.example.com/n/harbour-notes/the-tides' });
    });

    it('a copy has one of its own, a follow-up none, and a public one keeps it', async () => {
      const made = await newsletter();
      await readers(made);
      const { id } = await issue(made);
      const copy = await c.ok('POST', `/issues/${id}/duplicate`);
      expect(copy).toMatchObject({ kind: 'issue', state: 'draft', name: 'Winter tides (copy)', issue: { slug: 'winter-tides-copy', newsletterId: made.id, onWeb: false } });
      await send(id);
      expect(refused(await save(id, 0, { slug: 'other' }))).toEqual(conflict);
      await readers(made, 1, { prefix: 'late' });
      const following = (await c.act(id, 'follow-up', { what: 'joined_since' })).json();
      expect(following).toMatchObject({ kind: 'issue', issue: { slug: null, public: false, address: null }, draft: { listId: made.listId } });
      for (const change of [{ public: true }, { slug: 'late' }]) expect(refused(await save(following.id, 0, change))).toEqual(conflict);
      expect(refused(await c.ask('POST', `/issues/${following.id}/publish-web`, { revision: 0 }))).toEqual(conflict);
      expect((await c.ok('POST', `/issues/${following.id}/duplicate`)).issue.slug).toBeNull();
      expect((await send(following.id, 1)).state).toBe('sent');
      expect((await publicIssues(h.ctx.db, await row(made.id), { limit: 10 })).map((one) => one.id)).toEqual([id]);
    });
  });

  describe('sent as a campaign is', () => {
    it('9:00 in Paris, in winter and in summer, whoever scheduled it from wherever, and a change of the newsletter’s timezone moves nothing already scheduled', async () => {
      const made = await newsletter({ timezone: 'Europe/Paris' });
      await readers(made);
      const [winter, summer, given] = [await issue(made), await issue(made), await issue(made)];
      const schedule = (id: string, body: Json) => c.ask('PUT', `/sendings/${id}/schedule`, { confirmRecipientCount: 2, ...body });
      expect((await schedule(winter.id, { local: '2030-01-15T09:00' })).json().schedule).toMatchObject({ at: '2030-01-15T08:00:00.000Z', timezone: 'Europe/Paris' });
      expect((await schedule(summer.id, { local: '2030-07-15T09:00' })).json().schedule).toMatchObject({ at: '2030-07-15T07:00:00.000Z' });
      const wrong = await schedule(given.id, { local: '2030-07-15T09:00', timezone: 'America/New_York' });
      expect([...refused(wrong), errorDetails(wrong)[0]!.path]).toEqual([400, 'validation_failed', 'timezone']);
      expect((await schedule(given.id, { local: '2030-07-15T09:00', timezone: 'europe/paris' })).statusCode).toBe(200);
      await c.ok('PATCH', `/newsletters/${made.id}`, { revision: 0, timezone: 'Asia/Tokyo' });
      expect(await read(winter.id)).toMatchObject({ updateAvailable: false, schedule: { at: '2030-01-15T08:00:00.000Z', local: '2030-01-15T09:00', timezone: 'Europe/Paris' }, issue: { timezone: 'Asia/Tokyo' } });
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2030-01-15T07:59:30Z') });
      await c.leave();
      expect(fake.accepted).toHaveLength(0);
      vi.setSystemTime(Date.parse('2030-01-15T08:00:01Z'));
      await c.leave();
      expect([fake.accepted.length, (await sendingRow(h.ctx, summer.id)).state]).toEqual([2, 'scheduled']);
    });

    it('a merge tag in the subject arrives filled', async () => {
      const made = await newsletter();
      await readers(made, 1, { firstName: 'Zoé' });
      const { id } = await issue(made, { content: { en: edition('{{first_name | "Hello"}}, the tides of {{list_name}}', 'x') } });
      await send(id, 1);
      expect(fake.accepted[0]).toMatchObject({ subject: 'Zoé, the tides of Harbour Notes' });
    });

    it('`fr-CA` readers get the French edition and footer', async () => {
      // French is the default of the newsletter in an email database whose own is English.
      const made = await newsletter({ defaultLanguage: 'fr', languages: ['en'] });
      await readers(made, 1, { language: 'fr-CA', prefix: 'ca' });
      await readers(made, 1, { language: 'de', prefix: 'de' });
      await readers(made, 1, { language: 'en-GB', prefix: 'en' });
      const written = await issue(made, { content: undefined });
      expect(Object.keys(written.draft.content)).toEqual(['fr']);
      const { id } = await issue(made, { content: { fr: edition('Les marées', 'Bonjour'), en: edition('The tides', 'Hello') } });
      const checked = await c.ok('POST', `/sendings/${id}/preflight`, {});
      expect(checked.audience.languages.map(({ language, edition: read }: Json) => [language, read]).toSorted()).toEqual([['de', 'fr'], ['en-GB', 'en'], ['fr-CA', 'fr']]);
      await send(id, 3);
      const got = Object.fromEntries(fake.accepted.map((message) => [message.to.address.slice(0, 2), message]));
      expect([got.ca!.subject, got.de!.subject, got.en!.subject]).toEqual(['Les marées', 'Les marées', 'The tides']);
      expect([got.ca!.text, got.en!.text].map((text) => /désabonner|désinscri/i.test(text!))).toEqual([true, false]);
      const [page] = await publicIssues(h.ctx.db, await row(made.id), { limit: 1 });
      expect(Object.keys(page!.content).toSorted()).toEqual(['en', 'fr']);
      // A test goes in the default language too.
      await c.act(id, 'test', { to: ['admin@inlet.test'] });
      await c.leave();
      expect(fake.accepted.at(-1)!.subject).toBe('[Test] Les marées');
    });

    it('two people edit one issue: the second is refused and nothing is lost', async () => {
      const made = await newsletter();
      const { id } = await issue(made);
      expect((await save(id, 0, { name: 'Spring tides' })).json()).toMatchObject({ name: 'Spring tides', revision: 1, issue: { slug: 'winter-tides' } });
      expect(refused(await save(id, 0, { content: { en: edition('Other', 'x') } }))).toEqual([409, 'stale_revision']);
      expect((await read(id)).draft).toMatchObject({ name: 'Spring tides', content: { en: { subject: CONTENT.en.subject } } });
      // What its newsletter gives is not written on it.
      for (const field of ['listId', 'senderId', 'brandId', 'stream', 'senderName']) expect((await save(id, 1, { [field]: field === 'stream' ? 'marketing' : 'x' })).statusCode, field).toBe(400);
    });

    it('takes the sender, the brand and the choices of its newsletter when it is scheduled, and says when they change', async () => {
      const made = await newsletter({ senderId: c.senderId });
      await readers(made);
      const { id } = await issue(made);
      expect((await read(id)).draft).toMatchObject({ stream: 'marketing', listId: made.listId, senderId: c.senderId, brandId: null });
      const scheduled = await c.ok('PUT', `/sendings/${id}/schedule`, { local: '2030-01-15T09:00', confirmRecipientCount: 2 });
      expect(scheduled).toMatchObject({ changesNotInVersion: false, updateAvailable: false });
      const brand = await c.ok('POST', '/brands', { name: 'Night', footerText: { en: 'By night' } });
      const change = async (revision: number, patch: Json) => {
        await c.ok('PATCH', `/newsletters/${made.id}`, { revision, ...patch });
        const now = await read(id);
        return [now.updateAvailable, now.changesNotInVersion];
      };
      expect(await change(0, { frequencyCap: true })).toEqual([true, false]);
      expect(await change(1, { frequencyCap: false })).toEqual([false, false]);
      expect(await change(2, { brandId: brand.id, quietHours: true, frequencyCap: true })).toEqual([true, false]);
      expect((await sendingRow(h.ctx, id)).version).toMatchObject({ brandId: null, listId: made.listId, newsletter: { frequencyCap: false, quietHours: false } });
      // Typed beside the version, it leaves without what the newsletter became, and what was typed becomes a draft that takes it.
      await save(id, 0, { name: 'Changed' });
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2030-01-15T09:00:01Z') });
      await c.leave();
      vi.useRealTimers();
      expect(fake.accepted[0]!.html).not.toContain('By night');
      expect((await messagesOf(h.ctx, c.id)).map(({ countsTowardCap }) => countsTowardCap)).toEqual([false, false]);
      const { issues } = await c.ok('GET', `/newsletters/${made.id}/issues?state=draft`);
      expect(issues).toMatchObject([{ name: 'Changed (changes)', issue: { slug: 'changed-changes' } }]);
      expect((await sendingRow(h.ctx, issues[0].id)).draft).toMatchObject({ listId: null, senderId: null, brandId: null });
      expect((await read(issues[0].id)).draft).toMatchObject({ listId: made.listId, brandId: brand.id });
      // EM-472: where it went, until somebody deletes it.
      expect((await read(id)).changes).toEqual({ id: issues[0].id, name: 'Changed (changes)' });
      const sent = await sendingRow(h.ctx, id);
      expect([sent.draft.listId, sent.name, (await read(id)).changesNotInVersion]).toEqual([null, 'Winter tides', false]);
      // The next one takes them up.
      await send(issues[0].id);
      expect(fake.accepted.at(-1)!.html).toContain('By night');
      expect((await messagesOf(h.ctx, c.id)).filter(({ sendingId }) => sendingId === issues[0].id).map(({ countsTowardCap }) => countsTowardCap)).toEqual([true, true]);
      await h.ctx.db.execute(sql`update email_sendings set changes_id = 'iss_deleted' where id = ${id}`);
      expect((await read(id)).changes).toBeNull();
    });

    it('leaves under the name its list had when it was scheduled, and says that there is another', async () => {
      const made = await newsletter();
      await readers(made);
      const content = { en: edition('News of {{list_name}}', 'x') };
      const { id } = await issue(made, { content });
      const campaign = await c.write({ listId: made.listId, content });
      for (const one of [id, campaign.id]) await c.ok('PUT', `/sendings/${one}/schedule`, { local: '2030-01-15T09:00', timezone: 'UTC', confirmRecipientCount: 2 });
      expect([(await read(id)).updateAvailable, (await c.read(campaign.id)).updateAvailable]).toEqual([false, false]);
      await c.ok('PATCH', `/newsletters/${made.id}`, { revision: 0, name: 'Storm Letter' });
      expect([await read(id), await c.read(campaign.id)]).toMatchObject([{ updateAvailable: true, changesNotInVersion: false }, { updateAvailable: true, changesNotInVersion: false }]);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2030-01-15T09:00:01Z') });
      await c.leave();
      vi.useRealTimers();
      expect(fake.accepted.map(({ subject }) => subject)).toEqual(Array(4).fill('News of Harbour Notes'));
      for (const { html, text } of fake.accepted) expect([html!.includes('Harbour Notes'), html!.includes('Storm'), text!.includes('Storm')]).toEqual([true, false, false]);
      const later = await issue(made, { content });
      await send(later.id);
      expect(fake.accepted.at(-1)!.subject).toBe('News of Storm Letter');
    });

    it('a rename between two batches of its messages gives them one name, a campaign’s in each language', async () => {
      await addPeople(h.ctx, c.id, 1_100, { lists: [c.listId], language: 'fr' });
      await c.ok('PATCH', `/lists/${c.listId}`, { translations: { fr: { name: 'Nouvelles' } } });
      const { id } = await c.write({ content: { en: edition('News', 'x'), fr: edition('De {{list_name}}', 'x') } });
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 1_100 });
      await draw(h.ctx, id);
      const met = interrupted(h.ctx, 2, () => c.ok('PATCH', `/lists/${c.listId}`, { name: 'Other', translations: { fr: { name: 'Autre' } } }));
      await stageMessages(met.ctx, id);
      expect(met.count()).toBeGreaterThan(1);
      expect([...new Set((await messagesOf(h.ctx, c.id)).map(({ values }) => values!['list_name']))]).toEqual(['Nouvelles']);
    });

    it('is not sent with what nobody looked at: a newsletter changed while its people are counted', async () => {
      const made = await newsletter({ senderId: c.senderId });
      await readers(made);
      const { id } = await issue(made);
      await c.ok('PATCH', '', { keySending: true });
      const byKey = { kind: 'credential' as const, credential: (await findCredential(h.ctx.db, c.secret))! };
      // The count is its first transaction, and what it decides the second.
      const met = interrupted(h.ctx, 2, () => c.ok('PATCH', `/newsletters/${made.id}`, { revision: 0, senderId: null }));
      await expect(sendNow(met.ctx, await databaseRow(h.ctx, c.id), byKey, id, { confirmRecipientCount: 2 })).rejects.toMatchObject({ code: 'sending_state_conflict' });
      expect((await sendingRow(h.ctx, id)).state).toBe('draft');
    });

    it('is listed with what each did, by title and state (EM-478)', async () => {
      const made = await newsletter();
      await readers(made);
      const { id } = await issue(made);
      await issue(made, { name: 'Spring' });
      await issue(await newsletter({ name: 'Other' }), { name: 'Elsewhere' });
      await send(id);
      await c.heard(id);
      const list = async (query = '') => (await c.ok('GET', `/newsletters/${made.id}/issues${query}`)).issues;
      expect(await list()).toMatchObject([{ name: 'Spring', state: 'draft', figures: null }, { name: 'Winter tides', state: 'sent', issue: { onWeb: true }, figures: { recipients: 2, delivered: 2, clicks: 0, unsubscribed: 0 } }]);
      expect((await list('?search=spr')).map(({ name }: Json) => name)).toEqual(['Spring']);
      expect((await list('?state=sent')).map(({ name }: Json) => name)).toEqual(['Winter tides']);
      expect((await c.ok('GET', '/campaigns')).campaigns).toEqual([]);
      expect((await c.ask('GET', `/campaigns/${id}`)).statusCode).toBe(404);
      expect((await c.ask('GET', `/newsletters/nwl_none/issues`)).statusCode).toBe(404);
    });
  });

  describe('on the web', () => {
    it('an issue is published on the web without being sent', async () => {
      const made = await newsletter();
      await readers(made);
      const { id } = await issue(made);
      expect(await at(made.id, 'winter-tides')).toBeNull();
      // By a key too, since no message leaves.
      const published = await c.byKey('POST', `/issues/${id}/publish-web`, { revision: 0 });
      expect(published.json()).toMatchObject({ state: 'draft', revision: 1, issue: { onWeb: true, publishedAt: expect.any(String), correctedAt: null } });
      expect(await at(made.id, 'winter-tides')).toMatchObject({ id, title: 'Winter tides', content: CONTENT, publishedAt: expect.any(Date), correctedAt: null });
      expect(refused(await c.ask('POST', `/issues/${id}/publish-web`, { revision: 1 }))).toEqual(conflict);
      expect(refused(await save(id, 1, { slug: 'other' }))).toEqual(conflict);
      await c.leave();
      expect(await messagesOf(h.ctx, c.id)).toEqual([]);
      // What is typed since is not on the page, until it is sent.
      await save(id, 1, { name: 'Spring tides', content: { en: edition('Spring', 'Warmer') } });
      expect((await at(made.id, 'winter-tides'))!.title).toBe('Winter tides');
      const { issue: sent } = await send(id);
      expect(sent.onWeb).toBe(true);
      expect(await at(made.id, 'winter-tides')).toMatchObject({ title: 'Spring tides', content: { en: { subject: 'Spring' } }, publishedAt: new Date(published.json().issue.publishedAt) });
    });

    it('is refused for a content that cannot be shown, for an old revision, and for a private one', async () => {
      const made = await newsletter();
      const publish = (id: string, revision = 0) => c.ask('POST', `/issues/${id}/publish-web`, { revision });
      expect(refused(await publish((await issue(made, { content: undefined })).id))).toEqual([400, 'content_invalid']);
      expect(refused(await publish((await issue(made, { content: { en: edition('Open', '{% if tag == "vip" %} x') } })).id))).toEqual([400, 'content_invalid']);
      const hidden = await issue(made, { public: false });
      expect(refused(await publish(hidden.id, 3))).toEqual([409, 'stale_revision']);
      expect(refused(await publish(hidden.id))).toEqual(conflict);
      await save(hidden.id, 0, { public: true });
      expect((await publish(hidden.id, 1)).statusCode).toBe(200);
    });

    it('has a page from its first message on, unless it is private, and only while the archive is on (EM-466)', async () => {
      const made = await newsletter();
      await readers(made, 4);
      const { id } = await issue(made, { plan: { steps: [{ people: 1 }, { rest: true }], release: 'by_hand' } });
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 4 });
      await c.leave();
      expect(await at(made.id, 'winter-tides')).toBeNull();
      await c.ok('POST', `/sendings/${id}/release`, { people: 1, wave: 1, confirmRecipientCount: 1 });
      await c.leave();
      expect((await read(id)).state).toBe('sending');
      expect(await at(made.id, 'winter-tides')).toMatchObject({ id });
      // Private, it is gone at once, whatever its state, and nothing else of it changes.
      expect((await save(id, 0, { public: false })).json()).toMatchObject({ changesNotInVersion: false, issue: { public: false, onWeb: false } });
      expect(await at(made.id, 'winter-tides')).toBeNull();
      await c.act(id, 'stop');
      await c.leave();
      expect((await save(id, 1, { public: true })).json()).toMatchObject({ state: 'stopped', changesNotInVersion: false });
      expect(await at(made.id, 'winter-tides')).toMatchObject({ id });
      expect(refused(await save(id, 2, { name: 'x' }))).toEqual(conflict);
      await c.ok('PATCH', `/newsletters/${made.id}`, { revision: 0, pages: { archive: false } });
      expect([await at(made.id, 'winter-tides'), await publicIssues(h.ctx.db, await row(made.id), { limit: 10 })]).toEqual([null, []]);
    });

    it('made private while it is scheduled, it leaves and has no page', async () => {
      const made = await newsletter();
      await readers(made);
      const { id } = await issue(made);
      await c.ok('PUT', `/sendings/${id}/schedule`, { local: '2030-01-15T09:00', confirmRecipientCount: 2 });
      expect((await save(id, 0, { public: false })).json()).toMatchObject({ state: 'scheduled', changesNotInVersion: false });
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2030-01-15T09:00:01Z') });
      await c.leave();
      vi.useRealTimers();
      expect(await read(id)).toMatchObject({ state: 'sent', issue: { public: false, onWeb: false } });
      expect(await at(made.id, 'winter-tides')).toBeNull();
    });

    it('a correction changes the page, not what was sent, and says when', async () => {
      const made = await newsletter();
      await readers(made);
      const { id } = await issue(made);
      const correct = (revision: number, body: Json) => c.ask('PATCH', `/issues/${id}/web-page`, { revision, ...body });
      expect(refused(await correct(0, { title: 'x' }))).toEqual(conflict);
      await send(id);
      const before = await sendingRow(h.ctx, id);
      const corrected = await correct(0, { content: { en: edition('Winter', 'High water at 7:40, not 7:04') } });
      expect(corrected.json()).toMatchObject({ state: 'sent', revision: 1, changesNotInVersion: false, issue: { correctedAt: expect.any(String) } });
      expect(await at(made.id, 'winter-tides')).toMatchObject({ title: 'Winter tides', content: { en: { subject: 'Winter' } }, correctedAt: expect.any(Date) });
      const after = await sendingRow(h.ctx, id);
      expect([after.version, after.contentVersionId, after.draft]).toEqual([before.version, before.contentVersionId, before.draft]);
      const [message] = await messagesOf(h.ctx, c.id);
      expect(JSON.stringify(await c.ok('GET', `/messages/${message!.id}/content`))).toContain('Hello Ada');
      // The second of two people, a broken text, and the same again.
      expect(refused(await correct(0, { title: 'Late' }))).toEqual([409, 'stale_revision']);
      expect(refused(await correct(1, { content: { en: edition('x', '{% if %}') } }))).toEqual([400, 'content_invalid']);
      expect((await correct(1, { title: 'Winter tides' })).json().revision).toBe(1);
      expect((await correct(1, { title: 'Winter tides, corrected' })).statusCode).toBe(200);
      expect(await at(made.id, 'winter-tides')).toMatchObject({ title: 'Winter tides, corrected', content: { en: { subject: 'Winter' } } });
    });

    it('a correction made once it has started begins with what is sent, not with what was published before', async () => {
      const made = await newsletter();
      await readers(made);
      const { id } = await issue(made);
      await c.ok('POST', `/issues/${id}/publish-web`, { revision: 0 });
      await save(id, 1, { name: 'Spring tides', content: { en: edition('Spring', 'Warmer') } });
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 2 });
      await c.ok('PATCH', `/issues/${id}/web-page`, { revision: 2, title: 'Spring tides, corrected' });
      const page = { title: 'Spring tides, corrected', content: { en: { subject: 'Spring' } } };
      expect(await at(made.id, 'winter-tides')).toMatchObject(page);
      await c.leave();
      expect(await at(made.id, 'winter-tides')).toMatchObject(page);
    });

    it('a title corrected once its sending ended before anything left keeps the text that the page shows', async () => {
      const made = await newsletter();
      await readers(made);
      const { id } = await issue(made);
      await c.ok('POST', `/issues/${id}/publish-web`, { revision: 0 });
      await save(id, 1, { name: 'Spring tides', content: { en: edition('Spring', 'Warmer') } });
      await c.ok('POST', `/sendings/${id}/send`, { confirmRecipientCount: 2 });
      await c.ok('POST', `/sendings/${id}/stop`, {});
      await c.leave();
      expect([fake.accepted.length, (await read(id)).state]).toEqual([0, 'stopped']);
      expect(await at(made.id, 'winter-tides')).toMatchObject({ title: 'Winter tides', content: CONTENT });
      expect(await c.ok('GET', `/issues/${id}/web-page`)).toMatchObject({ title: 'Winter tides', content: { en: { subject: CONTENT.en.subject } } });
      await c.ok('PATCH', `/issues/${id}/web-page`, { revision: 2, title: 'Winter tides, corrected' });
      expect(await at(made.id, 'winter-tides')).toMatchObject({ title: 'Winter tides, corrected', content: CONTENT });
    });

    it('its address stays once readers may hold it, private or deleted, and no other issue takes it', async () => {
      const made = await newsletter();
      await readers(made);
      const [sent, published] = [await issue(made), await issue(made, { name: 'Web only' })];
      await send(sent.id);
      await c.ok('POST', `/issues/${published.id}/publish-web`, { revision: 0 });
      await save(sent.id, 0, { public: false });
      await save(published.id, 1, { public: false });
      expect(refused(await save(sent.id, 1, { slug: 'other' }))).toEqual(conflict);
      expect(refused(await save(published.id, 2, { slug: 'other' }))).toEqual(conflict);
      await c.ok('DELETE', `/issues/${sent.id}`);
      expect(refused(await save(sent.id, 1, { slug: 'other' }))).toEqual(conflict);
      for (const slug of ['winter-tides', 'web-only']) expect(refused(await c.ask('POST', `/newsletters/${made.id}/issues`, { name: 'x', slug }))).toEqual([409, 'name_conflict']);
      // One that was private all along and went nowhere may still change.
      const quiet = await issue(made, { name: 'Quiet', public: false });
      expect((await save(quiet.id, 0, { slug: 'silent' })).json().issue.slug).toBe('silent');
    });

    it('its page shows the version that won, and A until there is one', async () => {
      const made = await newsletter();
      await readers(made, 4);
      const { id } = await issue(made, { content: { en: edition('A', 'x') }, test: { what: 'subject', b: { subjects: { en: 'B' } }, sharePercent: 50 } });
      await send(id, 4);
      const subject = async () => (await at(made.id, 'winter-tides'))!.content.en!.subject;
      expect(await subject()).toBe('A');
      expect((await c.act(id, 'choose-variant', { winner: 'b' })).statusCode).toBe(200);
      expect(await subject()).toBe('B');
    });

    it('the archive holds the newest first, a page at a time', async () => {
      const made = await newsletter();
      for (const name of ['One', 'Two', 'Three']) await c.ok('POST', `/issues/${(await issue(made, { name })).id}/publish-web`, { revision: 0 });
      await issue(made, { name: 'Draft' });
      const titles = async (limit: number, offset = 0) => (await publicIssues(h.ctx.db, await row(made.id), { limit, offset })).map(({ title }) => title);
      expect([await titles(10), await titles(2), await titles(2, 2)]).toEqual([['Three', 'Two', 'One'], ['Three', 'Two'], ['One']]);
    });

    it('a sent issue deleted leaves the archive and keeps its report', async () => {
      const made = await newsletter();
      await readers(made);
      const { id } = await issue(made);
      await send(id);
      const creator = await member('creator');
      expect((await creator('DELETE', `/issues/${id}`)).json()).toEqual({ deleted: false, followUps: 0 });
      // The same request again deletes no more, not even an Admin's.
      expect(await c.ok('DELETE', `/issues/${id}`)).toEqual({ deleted: false, followUps: 0 });
      expect(await at(made.id, 'winter-tides')).toBeNull();
      expect(await read(id)).toMatchObject({ state: 'sent', issue: { onWeb: false, removedAt: expect.any(String) }, waves: [{ figures: { accepted: 2 } }] });
      const list = async (query = '') => (await c.ok('GET', `/newsletters/${made.id}/issues${query}`)).issues.map((one: Json) => one.id);
      expect([await list(), await list('?archived=true')]).toEqual([[], [id]]);
      // Its address is not given to another: links lead there.
      expect((await issue(made)).issue.slug).toBe('winter-tides-2');
      expect((await creator('DELETE', `/issues/${id}?report=true`)).statusCode).toBe(403);
      expect(await c.ok('DELETE', `/issues/${id}?report=true`)).toMatchObject({ deleted: true });
      expect((await c.ask('GET', `/issues/${id}`)).statusCode).toBe(404);
      // One that nobody received goes whole, its page with it.
      const draft = await issue(made, { name: 'Draft' });
      await c.ok('POST', `/issues/${draft.id}/publish-web`, { revision: 0 });
      expect((await creator('DELETE', `/issues/${draft.id}`)).json()).toEqual({ deleted: true, followUps: 0 });
      expect(await at(made.id, 'draft')).toBeNull();
    });

    it('says of each whether anything left, by which it is deleted whole or keeps its report', async () => {
      const made = await newsletter();
      await readers(made);
      const { id } = await issue(made);
      expect((await read(id)).nothingLeft).toBe(true);
      await send(id);
      expect((await read(id)).nothingLeft).toBe(false);
      // As if its provider had refused every message.
      await h.ctx.db.execute(sql`update email_sendings set state = 'failed' where id = ${id}`);
      await h.ctx.db.execute(sql`update email_messages set state = 'failed', accepted_at = null, delivered_at = null where sending_id = ${id}`);
      await h.ctx.db.execute(sql`delete from email_recipients where sending_id = ${id}`);
      expect((await read(id)).nothingLeft).toBe(true);
      expect((await (await member('creator'))('DELETE', `/issues/${id}`)).json()).toEqual({ deleted: true, followUps: 0 });
    });

    it('a file shown by an issue says where it is used', async () => {
      const made = await newsletter();
      const key = 'k'.repeat(43);
      await h.ctx.db.execute(sql`insert into email_media (id, email_database_id, public_key, storage_key, filename, media_type, bytes, width, height, alternative_text, scan_status) values ('med_1', ${c.id}, ${key}, 's', 'a.png', 'image/png', 1, 1, 1, '', 'clean')`);
      const { id } = await issue(made, { content: { en: { ...edition('A', 'x'), blocks: [{ type: 'image', src: `https://inlet.example.com/m/${key}`, alt: 'x' }] } } });
      await c.ok('POST', `/issues/${id}/publish-web`, { revision: 0 });
      expect((await c.ok('GET', '/media/med_1')).usedIn).toMatchObject([{ kind: 'issue', id, where: 'draft' }, { kind: 'issue', id, where: 'web page' }]);
    });
  });
});
