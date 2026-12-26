import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { markdownToBlocks, WORDS_LANGUAGES, wordsFor } from '@inlet/shared/email';
import { emailNewsletters } from '../../src/db/schema.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { visit } from '../setup/public.js';
import { addPeople, edition } from '../setup/sendings.js';

/** What the settings of a newsletter show of words that are not saved yet (EM-486), and the page that a second correction begins with (EM-472). */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const long = `Hello {{first_name | "you"}}. ${'The tide was high and the boats came home late. '.repeat(20)}\n\n${'Nobody was hurt and the harbour is open again. '.repeat(20)}`;
const blocks = (subject: string) => ({ format: 'blocks', subject, preheader: '', blocks: markdownToBlocks(long).blocks });

describe('the previews of a newsletter', () => {
  let h: Harness;
  let c: Campaigns;
  let n: Json;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]!, INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    installFakeProvider();
    c = await campaigns(h);
    n = await c.ok('POST', '/newsletters', { name: 'Harbour Notes', description: 'The sea, weekly.', languages: ['fr', 'ar'] });
  });
  const preview = (body: Json) => c.ok('POST', `/newsletters/${n.id}/preview`, body);

  it('shows each page with what is typed, saves nothing and counts nobody', async () => {
    await c.ok('POST', `/newsletters/${n.id}/issues`, { name: 'Winter tides', content: { en: blocks('Winter tides') } });
    const words = { en: { headline: 'Read the harbour', formButton: 'Come aboard', middleCard: { title: 'Halfway there' }, endCard: { title: 'More tides' } } };
    const page = await preview({ what: 'subscribe', words, asks: { trackingConsent: true } });
    expect(page).toMatchObject({ language: 'en', sample: false, message: null });
    expect(page.html).toContain('Read the harbour');
    expect(page.html).toContain('Come aboard');
    expect(page.html).toContain('type="checkbox"');
    expect(page.html).not.toContain('<script');
    // The embed has neither the header nor the issues.
    const embed = await preview({ what: 'embed', words });
    expect(embed.html).toContain('Come aboard');
    expect(embed.html).not.toContain('<header>');
    const reader = await preview({ what: 'reader', words });
    expect(reader).toMatchObject({ sample: false, issue: { name: 'Winter tides' } });
    for (const said of ['Winter tides', 'The tide was high', 'Hello you', 'Halfway there', 'More tides']) expect(reader.html, said).toContain(said);
    expect(reader.html).not.toMatch(/\{\{|<script/);
    expect((await preview({ what: 'reader', words, pages: { endCard: false } })).html).not.toContain('More tides');
    const message = await preview({ what: 'message', name: 'Harbour Letters' });
    expect(message.message).toMatchObject({ subject: 'Winter tides', from: { address: expect.any(String) } });
    expect(message.html).toContain('The tide was high');
    const [row] = await h.ctx.db.select().from(emailNewsletters).where(eq(emailNewsletters.id, n.id));
    expect(row).toMatchObject({ name: 'Harbour Notes', words: {}, revision: 0 });
  });

  it('shows what the page itself shows once it is saved', async () => {
    const words = { fr: { headline: 'Lisez le port' } };
    const { html } = await preview({ what: 'subscribe', language: 'fr', words });
    await c.ok('PATCH', `/newsletters/${n.id}`, { revision: 0, words });
    const page = (await visit(h.app, '/n/harbour-notes?language=fr')).body;
    const main = (text: string) => /<main>[\s\S]*<\/main>/.exec(text)![0].replace(/value="[0-9a-f]{16}"/, '');
    expect(main(html)).toBe(main(page));
  });

  it('each of the 18 languages, with a sample until an issue has that edition, and Arabic from right to left', async () => {
    await c.ok('PATCH', `/newsletters/${n.id}`, { revision: 0, languages: [...WORDS_LANGUAGES] });
    await c.ok('POST', `/newsletters/${n.id}/issues`, { name: 'Winter tides', content: { en: blocks('Winter tides') } });
    for (const language of WORDS_LANGUAGES) {
      for (const what of ['subscribe', 'embed', 'reader', 'message']) {
        const shown = await preview({ what, language });
        expect([shown.language, shown.sample], `${what} ${language}`).toEqual([language, (what === 'reader' || what === 'message') && language !== 'en']);
        expect(shown.html, `${what} ${language}`).toMatch(new RegExp(`<html[^>]*dir="${language === 'ar' ? 'rtl' : 'ltr'}"`));
      }
      expect((await preview({ what: 'subscribe', language })).html).toContain(wordsFor(language).words.subscribePage.button);
      // The card in the middle too: the sample is long enough for one.
      expect((await preview({ what: 'reader', language })).html.match(/class="card"/g), language).toHaveLength(2);
    }
  });

  it('shows the page of an issue with a correction that nobody published', async () => {
    const one = await c.ok('POST', `/newsletters/${n.id}/issues`, { name: 'Winter tides', content: { en: edition('Winter tides', 'As it was.') } });
    await c.ok('POST', `/issues/${one.id}/publish-web`, { revision: 0 });
    const correction = { title: 'Tides of winter', content: { en: edition('Winter tides', 'As it should be.') } };
    const { html } = await preview({ what: 'reader', issueId: one.id, correction });
    for (const said of ['Tides of winter', 'As it should be.', 'Corrected']) expect(html, said).toContain(said);
    expect(html).not.toContain('As it was.');
    expect((await visit(h.app, '/n/harbour-notes/winter-tides')).body).toContain('As it was.');
    expect((await c.ask('POST', `/newsletters/${n.id}/preview`, { what: 'reader', issueId: one.id, correction: { title: 'x', content: {} } })).statusCode).toBe(400);
    const broken = await c.ask('POST', `/newsletters/${n.id}/preview`, { what: 'reader', issueId: one.id, correction: { title: 'x', content: { en: edition('Winter tides', '{{#if first_name}}Hello') } } });
    expect([broken.statusCode, broken.json().error]).toMatchObject([400, { code: 'content_invalid', details: [{ path: expect.stringMatching(/^en\.blocks\.0/), message: expect.stringMatching(/./) }] }]);
    // Of the page of one issue alone: elsewhere it would be left out without a word.
    for (const elsewhere of [{ what: 'reader' }, { what: 'message', issueId: one.id }, { what: 'subscribe', issueId: one.id }]) expect((await c.ask('POST', `/newsletters/${n.id}/preview`, { ...elsewhere, correction })).statusCode, elsewhere.what).toBe(400);
  });

  it('shows one issue as it is written, and refuses what is not of this newsletter', async () => {
    const one = await c.ok('POST', `/newsletters/${n.id}/issues`, { name: 'Draft', public: false, content: { en: edition('Draft', 'Not sent yet.') } });
    await c.ok('POST', `/newsletters/${n.id}/issues`, { name: 'Newer', content: { en: edition('Newer', 'x') } });
    expect((await preview({ what: 'reader', issueId: one.id })).html).toContain('Not sent yet.');
    const other = await c.ok('POST', '/newsletters', { name: 'Other' });
    const theirs = await c.ok('POST', `/newsletters/${other.id}/issues`, { name: 'Theirs' });
    expect((await c.ask('POST', `/newsletters/${n.id}/preview`, { what: 'reader', issueId: theirs.id })).statusCode).toBe(404);
    expect((await c.ask('POST', `/newsletters/${n.id}/preview`, { what: 'subscribe', brandId: 'brd_nothing' })).statusCode).toBe(400);
  });

  it('the page of an issue is read as it is shown, for the next correction to begin with', async () => {
    await addPeople(h.ctx, c.id, 1, { lists: [n.listId] });
    const made = await c.ok('POST', `/newsletters/${n.id}/issues`, { name: 'Winter tides', content: { en: edition('Winter', 'High water at 7:04') } });
    const page = () => c.ok('GET', `/issues/${made.id}/web-page`);
    expect((await c.ask('GET', `/issues/${made.id}/web-page`)).statusCode).toBe(409);
    await c.ok('POST', `/sendings/${made.id}/send`, { confirmRecipientCount: 1 });
    await c.leave();
    const before = await page();
    expect(before).toMatchObject({ title: 'Winter tides', correctedAt: null, content: { en: { blocks: [{ text: 'High water at 7:04' }] } } });
    await c.ok('PATCH', `/issues/${made.id}/web-page`, { revision: before.revision, content: { en: edition('Winter', 'High water at 7:40') } });
    expect(await page()).toMatchObject({ title: 'Winter tides', revision: before.revision + 1, correctedAt: expect.any(String), content: { en: { blocks: [{ text: 'High water at 7:40' }] } } });
  });
});
