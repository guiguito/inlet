import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { emailActivity, emailBrands, emailContentVersions, emailDatabases, emailLinks, emailLists, emailMessages, emailSenders, emailTemplates, emailTemplateVersions, storagePurgeQueue } from '../../src/db/schema.js';
import { freezeContent, variantsOf, type FreezeInput } from '../../src/services/email/content.js';
import { preflight } from '../../src/services/email/preflight.js';
import { linkPath, withoutLinkTokens, writeLinkToken } from '../../src/services/email/public-tokens.js';
import { canonicalJson, sha256 } from '../../src/lib/crypto.js';
import { apiError } from '../../src/lib/errors.js';
import { runPurgeBatch } from '../../src/services/purge.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { connectFake, databaseRow, deliver, messagesOf, stageBulk } from '../setup/mail.js';
import { visit } from '../setup/public.js';
import { createHarness, signIn, type Harness } from '../setup/harness.js';
import { jpeg, oversizedBytes, png } from '../setup/images.js';

/**
 * Templates, brands, media and previews (Email Content and Newsletters 3.1 to 3.5, section 6; the
 * matrix of Email PRD 7.2; EM-092), through the real API, PostgreSQL and object storage.
 */

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
type Answer = { statusCode: number; body: string; json: () => any };
type Call = (method: Method, path: string, body?: unknown) => Promise<Answer>;

function form(file: Buffer, filename = 'photo.png', fields: Record<string, string> = {}) {
  const boundary = '----inlet-test';
  const parts = [
    ...Object.entries(fields).map(([name, value]) => Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)),
    Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${filename}"\r\ncontent-type: text/html\r\n\r\n`), file, Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

describe('email content', () => {
  let h: Harness;
  let projectId: string;
  let id: string;
  let call: Call;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]! });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    projectId = await createProject(h, 'Shop');
    id = await database();
    call = on(id);
  });

  const database = async (body: Record<string, unknown> = {}) => (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour', ...body })).json().id as string;
  const on = (databaseId: string): Call => (method, path, body) => asAdmin(h, method, `/v1/email-databases/${databaseId}${path}`, body);
  const ok = async (answer: Promise<Answer>, status = 200) => {
    const response = await answer;
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  };
  const refused = async (answer: Promise<Answer>, status: number, code: string) => {
    const response = await answer;
    expect([response.statusCode, errorCode(response as never)], response.body).toEqual([status, code]);
    return response.json().error as { message: string; details?: { path?: string; line?: number; code: string; message: string }[] };
  };
  const upload = (file: Buffer, filename?: string, fields?: Record<string, string>, databaseId = id, headers: Record<string, string> = { cookie: h.cookie }) => {
    const { payload, headers: type } = form(file, filename, fields);
    return h.app.inject({ method: 'POST', url: `/v1/email-databases/${databaseId}/media`, headers: { ...headers, ...type }, payload });
  };
  const transactional = (body: string, more: Record<string, unknown> = {}) => ({
    name: 'Order', purpose: 'transactional', content: { en: { subject: 'Order {{value.order}}', preheader: 'On its way', markdown: body } }, values: [{ key: 'order', example: 'A-1' }], ...more,
  });
  /** Long enough for a request to reach the lock that a test holds. */
  const pause = () => new Promise((resolve) => setTimeout(resolve, 300));
  /** A member of this database, signed in. */
  async function member(role: 'creator' | 'viewer'): Promise<Call> {
    const invitation = await ok(call('POST', '/invitations', { role }), 201);
    const email = `${role}@example.com`;
    await h.app.inject({ method: 'POST', url: `/v1/invitations/${invitation.token}/redeem`, payload: { email, password: 'a-long-enough-password' } });
    const cookie = await signIn(h.app, email, 'a-long-enough-password');
    return (method, path, body) => h.app.inject({ method, url: `/v1/email-databases/${id}${path}`, headers: { cookie }, ...(body === undefined ? {} : { payload: body as object }) });
  }

  describe('templates', () => {
    it('begins as a draft with a key made from its name, in blocks or in Markdown as asked (EM-400, EM-420)', async () => {
      const created = await ok(call('POST', '/templates', transactional('Hello {{first_name | "there"}}, order **{{value.order}}** left.')), 201);
      expect(created).toMatchObject({
        id: expect.stringMatching(/^tpl_/), key: 'order', name: 'Order', purpose: 'transactional', languages: ['en'], revision: 0, publishedVersion: null, hasUnpublishedChanges: true,
        lastUsedAt: null, sendable: true, updateAvailable: false, tracking: { clicks: false, opens: false }, values: [{ key: 'order', type: 'string', required: true, example: 'A-1' }],
        content: { en: { format: 'blocks', blocks: [{ type: 'text' }] } }, updatedBy: { kind: 'user' },
      });
      const second = await ok(call('POST', '/templates?body=markdown', transactional('Again')), 201);
      expect([second.key, second.content.en.markdown, second.content.en.blocks]).toEqual(['order-2', 'Again', undefined]);
      expect((await ok(call('GET', '/templates/order-2'))).id).toBe(second.id);
      const { templates, starters } = await ok(call('GET', '/templates'));
      expect(templates.map((one: { key: string }) => one.key)).toEqual(expect.arrayContaining(['order', 'order-2']));
      expect(templates[0]).not.toHaveProperty('content');
      expect(starters).toHaveLength(9);
      await refused(call('POST', '/templates', transactional('x', { key: 'order' })), 409, 'name_conflict');
      await refused(call('POST', '/templates', { purpose: 'campaign' }), 400, 'validation_failed');
      for (const wrong of [{ key: 'tpl_x' }, { key: 'A b' }, { values: [{ key: 'a', type: 'number', example: 'x' }] }, { values: [{ key: 'a', example: 'x' }, { key: 'a', example: 'y' }] }, { purpose: 'campaign' }]) {
        await refused(call('POST', '/templates', transactional('x', wrong)), 400, 'validation_failed');
      }
    });

    it('adds a starter when it is chosen, in the default language of the database (EM-423)', async () => {
      const french = on(await database({ name: 'Le Port', defaultLanguage: 'fr-CA' }));
      expect((await ok(french('GET', '/templates'))).templates).toEqual([]);
      for (const { id: starter } of (await ok(french('GET', '/templates'))).starters) {
        const created = await ok(french('POST', '/templates', { starter }), 201);
        expect([created.key, created.languages, created.sendable]).toEqual([starter, ['fr-CA'], true]);
        expect((await ok(french('POST', `/templates/${created.id}/publish`, { revision: 0 }))).version).toBe(1);
      }
      const preview = await ok(french('POST', '/content/render', { templateId: 'receipt', values: { total: '12 €' } }));
      expect(preview.subject).toBe('Votre reçu pour la commande A-1042');
      expect(preview.text).toContain('12 €');
      await refused(french('POST', '/templates', { starter: 'survey' }), 400, 'validation_failed');
    });

    it('keeps a draft that has problems and names each place, and refuses to publish it (EM-407)', async () => {
      const content = { en: { subject: 'Hi {{frist_name}}', preheader: 'x', markdown: 'Fine\n\n{% if tag == "vip" %}\n\nNever closed' }, fr: { subject: 'Oui', preheader: 'x', markdown: '[ici](example.com)' } };
      const saved = await ok(call('POST', '/templates?body=markdown', { name: 'Broken', purpose: 'campaign', content }), 201);
      expect(saved.sendable).toBe(false);
      expect(saved.content.en.markdown).toContain('{% if tag == "vip" %}');
      const findings = saved.checks.flatMap((check: { findings: object[] }) => check.findings);
      expect(findings).toEqual(expect.arrayContaining([
        expect.objectContaining({ language: 'en', path: 'subject', line: 1, column: 6 }),
        expect.objectContaining({ language: 'fr', status: 'failure' }),
      ]));
      const error = await refused(call('POST', `/templates/${saved.id}/publish`, { revision: 0 }), 400, 'content_invalid');
      expect(error.details!.map((one) => one.path)).toEqual(expect.arrayContaining(['en.subject', 'fr.blocks.0.text']));
      expect(error.details!.find((one) => one.path === 'en.subject')).toMatchObject({ line: 1, column: 6, code: 'tags', message: expect.any(String) });
      expect((await ok(call('GET', `/templates/${saved.id}`))).publishedVersion).toBeNull();
    });

    it('two people editing one draft: the second save on an old revision is refused and nothing is lost (EM-405, section 6)', async () => {
      const { id: template } = await ok(call('POST', '/templates', transactional('First')), 201);
      const save = (revision: number, markdown: string) => call('PATCH', `/templates/${template}?body=markdown`, { revision, content: { en: { subject: 'S', preheader: 'p', markdown } } });
      const answers = await Promise.all([save(0, 'From Ada'), save(0, 'From Bob')]);
      expect(answers.map((one) => one.statusCode).sort()).toEqual([200, 409]);
      const winner = answers.find((one) => one.statusCode === 200)!.json();
      expect(errorCode(answers.find((one) => one.statusCode === 409) as never)).toBe('stale_revision');
      const kept = await ok(call('GET', `/templates/${template}?body=markdown`));
      expect([kept.revision, kept.content.en.markdown]).toEqual([1, winner.content.en.markdown]);
      // The same save again, its first answer lost: nothing to refuse, nothing to change.
      expect((await ok(save(0, winner.content.en.markdown))).revision).toBe(1);
      // A field left out stays.
      const renamed = await ok(call('PATCH', `/templates/${template}?body=markdown`, { revision: 1, name: 'Shipped', key: 'shipped' }));
      expect([renamed.revision, renamed.content.en.markdown, renamed.key]).toEqual([2, winner.content.en.markdown, 'shipped']);
      await refused(call('PATCH', `/templates/${template}`, { revision: 2, values: [] , tracking: { clicks: 5 } }), 400, 'validation_failed');
    });

    it('never hands the new revision to somebody who has not seen what it holds (EM-405)', async () => {
      const { id: template } = await ok(call('POST', '/templates', transactional('First')), 201);
      const creator = await member('creator');
      await ok(creator('PATCH', `/templates/${template}`, { revision: 0, content: transactional('From Bob').content }));
      // Nothing to change in what this asks for, but its next save, on the revision answered, would erase Bob's text.
      await refused(call('PATCH', `/templates/${template}`, { revision: 0, name: 'Order' }), 409, 'stale_revision');
      expect((await ok(creator('PATCH', `/templates/${template}`, { revision: 0, content: transactional('From Bob').content }))).revision).toBe(1);
      expect((await ok(call('PATCH', `/templates/${template}`, { revision: 1, name: 'Order' }))).revision).toBe(1);
    });

    it('stores a name as one line without what PostgreSQL refuses, and answers 400 to it elsewhere', async () => {
      const created = await ok(call('POST', '/templates', transactional('x', { name: 'Or\u0000der\n of  tea', description: 'For\u0000 the shop\nand its \uD800' })), 201);
      expect([created.name, created.description, created.key]).toEqual(['Order of tea', 'For the shop\nand its \uFFFD', 'order-of-tea']);
      expect((await ok(call('PATCH', `/templates/${created.id}`, { revision: 0, name: 'T\u0000ea' }))).name).toBe('Tea');
      const content = { en: { subject: 's', markdown: 'x' } };
      for (const [method, path, body] of [
        ['GET', '/templates/%00'], ['GET', '/media/%00'], ['GET', '/brands/%00'], ['GET', '/media?q=%00'], ['POST', '/content/render', { content, contactId: '\u0000' }],
        ['POST', '/content/render', { templateId: '\u0000' }], ['POST', '/content/check', { content, senderId: '\u0000' }], ['POST', '/brands', { name: 'B', logoMediaId: '\u0000' }],
      ] as [Method, string, unknown?][]) await refused(call(method, path, body), 400, 'validation_failed');
    });

    it('gives each of several people at once a version, a key or a refusal, and never two of one (EM-420, EM-421)', async () => {
      const { id: template } = await ok(call('POST', '/templates', transactional('x')), 201);
      const publications = await Promise.all(Array.from({ length: 6 }, () => ok(call('POST', `/templates/${template}/publish`, { revision: 0 }))));
      expect([publications.filter((one) => one.created).length, new Set(publications.map((one) => one.version)).size]).toEqual([1, 1]);
      const created = await Promise.all(Array.from({ length: 6 }, () => ok(call('POST', '/templates', transactional('x')), 201)));
      expect(new Set(created.map((one) => one.key)).size).toBe(6);
      const renamed = await Promise.all([call('PATCH', `/templates/${template}`, { revision: 0, key: 'taken' }), call('PATCH', `/templates/${created[0].id}`, { revision: 0, key: 'taken' }), call('POST', '/templates', transactional('x', { key: 'taken' }))]);
      expect(renamed.map((one) => one.statusCode).filter((status) => status !== 409)).toHaveLength(1);
      // A save and a publication of the same revision: whichever is first, the version holds what was read at it.
      const [saved, published] = await Promise.all([call('PATCH', `/templates/${created[1].id}`, { revision: 0, content: transactional('Later').content }), call('POST', `/templates/${created[1].id}/publish`, { revision: 0 })]);
      expect(saved.statusCode).toBe(200);
      if (published.statusCode === 200) expect((await ok(call('GET', `/templates/${created[1].id}/versions/1?body=markdown`))).content.en.markdown).toBe('x');
      else expect(errorCode(published as never)).toBe('stale_revision');
    });

    it('is published, or refused, whole when its email database is deleted meanwhile', async () => {
      const { id: template } = await ok(call('POST', '/templates', transactional('x')), 201);
      let publication!: Promise<Answer>;
      let deletion!: Promise<Answer>;
      await h.ctx.db.transaction(async (tx) => {
        // Holds the publication after it has locked its template, and before it writes its content version.
        await tx.execute(sql`lock table email_content_versions in exclusive mode`);
        publication = call('POST', `/templates/${template}/publish`, { revision: 0 });
        await pause();
        deletion = call('DELETE', '');
        await pause();
      });
      expect([(await publication).statusCode, (await deletion).statusCode]).toEqual([200, 200]);
    });

    it('says when a hand-written plain text is older than its body (EM-416)', async () => {
      const { id: template } = await ok(call('POST', '/templates', { name: 'Note', purpose: 'campaign', content: { en: { subject: 'S', preheader: 'p', markdown: 'One', plainText: 'By hand' } } }), 201);
      const changed = await ok(call('PATCH', `/templates/${template}`, { revision: 0, content: { en: { subject: 'S', preheader: 'p', markdown: 'Two', plainText: 'By hand' } } }));
      expect(changed.checks.find((one: { check: string }) => one.check === 'plain_text').status).toBe('warning');
    });

    it('publishes immutable versions that an edit in progress never reaches, and reads, compares, previews and restores each (EM-421)', async () => {
      const { id: template } = await ok(call('POST', '/templates', transactional('Version one')), 201);
      const first = await ok(call('POST', `/templates/${template}/publish`, { revision: 0 }));
      expect([first.version, first.created, first.template.publishedVersion, first.template.hasUnpublishedChanges]).toEqual([1, true, 1, false]);
      expect((await ok(call('POST', `/templates/${template}/publish`, { revision: 0 }))).created).toBe(false);

      await ok(call('PATCH', `/templates/${template}`, { revision: 0, content: transactional('Version two').content }));
      expect(await ok(call('GET', `/templates/${template}`))).toMatchObject({ publishedVersion: 1, hasUnpublishedChanges: true });
      expect((await ok(call('GET', '/templates'))).templates[0].hasUnpublishedChanges).toBe(true);
      const shown = async (version?: number) => (await ok(call('POST', '/content/render', { templateId: template, ...(version ? { version } : {}) }))).text;
      expect([(await shown(1)).includes('Version one'), (await shown()).includes('Version two')]).toEqual([true, true]);
      await refused(call('POST', `/templates/${template}/publish`, { revision: 0 }), 409, 'stale_revision');
      expect((await ok(call('POST', `/templates/${template}/publish`, { revision: 1 }))).version).toBe(2);

      expect((await ok(call('GET', `/templates/${template}/compare?from=1&to=2`))).changes).toEqual([{ path: 'en.body', before: 'Version one', after: 'Version two' }]);
      expect((await ok(call('GET', `/templates/${template}/compare?from=2`))).changes).toEqual([]);
      expect((await ok(call('GET', `/templates/${template}/versions/1?body=markdown`))).content.en.markdown).toBe('Version one');

      // The draft had nothing of its own, so it follows; the next time it has, and is kept.
      const restored = await ok(call('POST', `/templates/${template}/versions/1/restore`));
      expect([restored.version, restored.template.hasUnpublishedChanges, restored.template.revision]).toEqual([3, false, 2]);
      await ok(call('PATCH', `/templates/${template}`, { revision: 2, content: transactional('In progress').content }));
      const again = await ok(call('POST', `/templates/${template}/versions/2/restore?body=markdown`));
      expect([again.version, again.template.hasUnpublishedChanges, again.template.content.en.markdown]).toEqual([4, true, 'In progress']);
      const { versions } = await ok(call('GET', `/templates/${template}/versions`));
      expect(versions.map((one: { number: number; restoredFrom: number; published: boolean }) => [one.number, one.restoredFrom, one.published])).toEqual([[4, 2, true], [3, 1, false], [2, null, false], [1, null, false]]);
      await refused(call('GET', `/templates/${template}/versions/9`), 404, 'not_found');
    });

    it('gives a transactional template its own tracking and refuses it to the others (EM-250)', async () => {
      const { id: template } = await ok(call('POST', '/templates', transactional('[Shop](https://example.com)', { tracking: { clicks: true } })), 201);
      await ok(call('POST', `/templates/${template}/publish`, { revision: 0 }));
      const [frozen] = await h.ctx.db.select().from(emailContentVersions);
      expect([frozen!.trackClicks, frozen!.trackOpens, frozen!.sendingKind, frozen!.sendingId]).toEqual(['total', 'off', 'transactional', template]);
      await refused(call('POST', '/templates', { name: 'C', purpose: 'campaign', tracking: { clicks: true } }), 400, 'validation_failed');
    });

    it('asks for the key of a transactional template before deleting it, and says when it was used (EM-424)', async () => {
      const { id: template } = await ok(call('POST', '/templates', transactional('x')), 201);
      await ok(call('POST', `/templates/${template}/publish`, { revision: 0 }));
      await h.ctx.db.update(emailTemplates).set({ lastUsedAt: new Date() }).where(eq(emailTemplates.id, template));
      const error = await refused(call('DELETE', `/templates/${template}`), 400, 'confirmation_mismatch');
      expect(error.message).toContain(new Date().toISOString().slice(0, 10));
      expect(error.message).toContain('"order"');
      await refused(call('DELETE', `/templates/${template}?confirm=Order`), 400, 'confirmation_mismatch');
      await ok(call('DELETE', `/templates/${template}?confirm=order`));
      await refused(call('GET', `/templates/${template}`), 404, 'not_found');
      expect(await h.ctx.db.select().from(emailTemplateVersions)).toEqual([]);
      // What waits to leave is still rendered from its content version.
      expect(await h.ctx.db.select().from(emailContentVersions)).toHaveLength(1);
      const { id: campaign } = await ok(call('POST', '/templates', { name: 'C', purpose: 'campaign' }), 201);
      await ok(call('DELETE', `/templates/${campaign}`));
    });
  });

  describe('what is frozen (EM-453)', () => {
    it('changing the brand changes every edition of a draft and nothing published, until the update is taken', async () => {
      const brand = await ok(call('POST', '/brands', { name: 'Harbour' }), 201);
      await h.ctx.db.update(emailSenders).set({ brandId: brand.id }).where(eq(emailSenders.emailDatabaseId, id));
      const markdown = '[CTA: Go -> https://example.com]';
      const { id: template } = await ok(call('POST', '/templates', { name: 'T', purpose: 'transactional', content: { en: { subject: 'S', preheader: 'p', markdown }, fr: { subject: 'S', preheader: 'p', markdown } } }), 201);
      await ok(call('POST', `/templates/${template}/publish`, { revision: 0 }));
      expect((await ok(call('GET', `/templates/${template}`))).updateAvailable).toBe(false);

      await ok(call('PATCH', `/brands/${brand.id}`, { light: { accent: '#C2410C', background: '#FFFFFF', surface: '#FFFFFF', text: '#111111' } }));
      const html = async (language: string, version?: number) => (await ok(call('POST', '/content/render', { templateId: template, language, ...(version ? { version } : {}) }))).html as string;
      expect([(await html('en')).includes('#C2410C'), (await html('fr')).includes('#C2410C')]).toEqual([true, true]);
      expect([(await html('en', 1)).includes('#C2410C'), (await html('fr', 1)).includes('#C2410C')]).toEqual([false, false]);
      expect(await ok(call('GET', `/templates/${template}`))).toMatchObject({ updateAvailable: true, hasUnpublishedChanges: false, publishedVersion: 1 });

      const update = await ok(call('POST', `/templates/${template}/versions/1/restore`));
      expect([update.version, update.template.updateAvailable]).toEqual([2, false]);
      expect(await html('fr', 2)).toContain('#C2410C');
      expect(await html('fr', 1)).not.toContain('#C2410C');

      await h.ctx.db.update(emailSenders).set({ fromName: 'The Harbour team' }).where(eq(emailSenders.emailDatabaseId, id));
      expect((await ok(call('GET', `/templates/${template}`))).updateAvailable).toBe(true);
    });

    it('is published with the default look when the brand of its sender is deleted at that instant', async () => {
      const brand = await ok(call('POST', '/brands', { name: 'Gone', light: { accent: '#C2410C', background: '#FFFFFF', surface: '#FFFFFF', text: '#111111' } }), 201);
      await h.ctx.db.update(emailSenders).set({ brandId: brand.id }).where(eq(emailSenders.emailDatabaseId, id));
      const { id: template } = await ok(call('POST', '/templates', transactional('[CTA: Go -> https://example.com]')), 201);
      let publication!: Promise<Answer>;
      await h.ctx.db.transaction(async (tx) => {
        // The publication has read the sender, and waits for its brand.
        await tx.execute(sql`lock table email_brands in access exclusive mode`);
        publication = call('POST', `/templates/${template}/publish`, { revision: 0 });
        await pause();
        await tx.delete(emailBrands).where(eq(emailBrands.id, brand.id));
      });
      expect((await ok(publication)).version).toBe(1);
      const { html } = await ok(call('POST', '/content/render', { templateId: template, version: 1 }));
      expect([html.includes('Harbour'), html.includes('Gone'), html.includes('#C2410C')]).toEqual([true, false, false]);
      await refused(call('POST', '/content/render', { templateId: template, brandId: brand.id }), 404, 'not_found');
    });

    it('stores a content once with its links, for a template as for a list’s confirmation, and never one that cannot be sent', async () => {
      const [email] = await h.ctx.db.select().from(emailDatabases).where(eq(emailDatabases.id, id));
      const input = {
        kind: 'confirmation' as const, sendingKind: 'confirmation' as const, sendingId: 'lst_1',
        content: { en: { format: 'blocks' as const, subject: 'Confirm {{list_name}}', preheader: 'p', blocks: [{ type: 'button' as const, label: 'Confirm', href: '{{confirm_url}}' }, { type: 'text' as const, text: '[Site](https://example.com) [No](https://example.com/b){untracked}' }] } },
      };
      const first = await h.ctx.db.transaction((tx) => freezeContent(h.ctx, tx, email!, input));
      const [second, third] = await Promise.all([1, 2].map(() => h.ctx.db.transaction((tx) => freezeContent(h.ctx, tx, email!, input))));
      expect([second, third]).toEqual([first, first]);
      expect(await h.ctx.db.transaction((tx) => freezeContent(h.ctx, tx, email!, { ...input, sendingId: 'lst_2' }))).not.toBe(first);
      const links = await h.ctx.db.select().from(emailLinks).where(eq(emailLinks.contentVersionId, first)).orderBy(emailLinks.position);
      expect(links.map((one) => [one.language, one.position, one.url, one.tracked])).toEqual([['en', 0, '{{confirm_url}}', false], ['en', 1, 'https://example.com', true], ['en', 2, 'https://example.com/b', false]]);
      const [frozen] = await h.ctx.db.select().from(emailContentVersions).where(eq(emailContentVersions.id, first));
      expect(frozen!.valuesRead).toEqual(['confirm_url', 'list_name']);
      const without = { ...input, content: { en: { ...input.content.en, blocks: [{ type: 'text' as const, text: 'No link' }] } } };
      await expect(h.ctx.db.transaction((tx) => freezeContent(h.ctx, tx, email!, without))).rejects.toMatchObject({ code: 'content_invalid' });
    });
  });

  describe('a sending, in one version or two (EM-617, EM-606, EM-250, EM-469)', () => {
    const edition = (subject: string, text = `${subject} [Shop](https://shop.example/a)`) => ({ format: 'blocks' as const, subject, preheader: 'p', blocks: [{ type: 'text' as const, text }] });
    const base = { kind: 'marketing' as const, sendingKind: 'campaign' as const, sendingId: 'cmp_1' };
    const test = { sharePercent: 20, splitPercent: 50, choose: 'person' as const };
    const linkParams = { utm_source: 'inlet', utm_medium: 'email', utm_campaign: 'spring' };
    const freeze = async (input: Partial<FreezeInput> & Pick<FreezeInput, 'content'>) => freezeContent(h.ctx, h.ctx.db, await databaseRow(h.ctx, id), { ...base, ...input });
    const frozen = async (version: string) => (await h.ctx.db.select().from(emailContentVersions).where(eq(emailContentVersions.id, version)))[0]!;
    let turn = 0;

    /** Sends one message for each, and answers them as they left. */
    async function send(version: string, people: { variant?: string; language?: string }[], agreed = false) {
      turn += 1;
      fake.accepted.length = 0;
      const { domain } = connected;
      const { listId } = await stageBulk(h.ctx, id, domain, version, people.length, { prefix: `t${turn}x`, sendingId: `cmp_${turn}`, state: 'pending' });
      if (agreed) await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted'`);
      const rows = (await messagesOf(h.ctx, id)).filter((row) => row.sendingId === `cmp_${turn}`);
      for (const [index, row] of rows.entries()) await h.ctx.db.update(emailMessages).set({ variant: people[index]!.variant ?? null, language: people[index]!.language ?? 'en', state: 'queued' }).where(eq(emailMessages.id, row.id));
      await deliver(h.ctx);
      return { listId, messages: rows.map((row) => fake.accepted.find(({ reference }) => reference === row.id)!) };
    }
    let fake: FakeProvider;
    let connected: Awaited<ReturnType<typeof connectFake>>;
    beforeEach(async () => {
      fake = installFakeProvider();
      connected = await connectFake(h.ctx, id);
    });

    it('freezes two versions with their links, and renders each message from its own', async () => {
      const content = { en: edition('First'), fr: edition('Premier') };
      const other = { en: edition('Second', 'Second [Two](https://shop.example/b) [Shop](https://shop.example/a)') };
      const version = await freeze({ content, variants: variantsOf(content, { what: 'content', b: { content: other }, ...test }) });
      const row = await frozen(version);
      expect([Object.keys(row.compiled).sort(), Object.keys(row.compiled['a']!).sort(), Object.keys(row.compiled['b']!), row.senderNames]).toEqual([['a', 'b'], ['en', 'fr'], ['en'], null]);
      const links = (await h.ctx.db.select().from(emailLinks).where(eq(emailLinks.contentVersionId, version))).filter(({ tracked }) => tracked);
      expect(links.map((one) => `${one.variant} ${one.language} ${one.url}`).sort()).toEqual(['a en https://shop.example/a', 'a fr https://shop.example/a', 'b en https://shop.example/a', 'b en https://shop.example/b']);
      expect(await freeze({ content, variants: { b: other } })).toBe(version);
      expect(await freeze({ content, variants: { b: { en: edition('Third') } } })).not.toBe(version);
      const { messages: [a, b] } = await send(version, [{ variant: 'a' }, { variant: 'b' }]);
      expect([a!.subject, b!.subject]).toEqual(['First', 'Second']);
      const ids = (text: string) => [...text.matchAll(/\/e\/l\/(\w+)/g)].map(([, one]) => one);
      const of = (variant: string) => links.filter((one) => one.variant === variant && one.language === 'en').sort((x, y) => x.position - y.position).map((one) => one.id);
      expect([ids(a!.text), ids(b!.text)]).toEqual([of('a'), of('b')]);
    });

    it('a language only A has is rendered from A', async () => {
      const content = { en: edition('First'), fr: edition('Premier') };
      const version = await freeze({ content, variants: variantsOf(content, { what: 'subject', b: { subjects: { en: 'Second', fr: '' } }, ...test }) });
      const { messages } = await send(version, [{ variant: 'b', language: 'fr-CA' }, { variant: 'b', language: 'de' }, { variant: 'a', language: 'fr' }]);
      expect(messages.map((one) => one.subject)).toEqual(['Premier', 'Second', 'Premier']);
      const [french] = (await h.ctx.db.select().from(emailLinks).where(eq(emailLinks.contentVersionId, version))).filter((one) => one.language === 'fr' && one.tracked);
      expect(messages[0]!.text).toContain(`/e/l/${french!.id}`);
    });

    it('a sender name of its own on version B', async () => {
      const content = { en: edition('News', 'From {{sender_name}}') };
      const version = await freeze({ content, variants: variantsOf(content, { what: 'sender_name', b: { senderName: 'Ada of Harbour' }, ...test }) });
      expect((await frozen(version)).senderNames).toEqual({ b: 'Ada of Harbour' });
      const { messages: [a, b] } = await send(version, [{ variant: 'a' }, { variant: 'b' }]);
      expect([a!.from.name, b!.from.name]).toEqual(['Harbour', 'Ada of Harbour']);
      expect(b!.from.address).toBe(a!.from.address);
      expect([a!.text.includes('From Harbour'), b!.text.includes('From Ada of Harbour')]).toEqual([true, true]);
      await expect(freeze({ content, variants: { b: content, senderNameB: '' } })).rejects.toMatchObject({ code: 'content_invalid', details: [{ path: 'b.en.senderName' }] });
      await expect(freeze({ content, variants: { b: {} } })).rejects.toMatchObject({ code: 'content_invalid' });
    });

    it('a sending may be stricter than its database, never looser', async () => {
      const content = { en: edition('News') };
      const settings = (clicks: 'off' | 'total' | 'individual', opens = clicks) => h.ctx.db.update(emailDatabases).set({ trackClicks: clicks, trackOpens: opens }).where(eq(emailDatabases.id, id));
      const tracked = async (strictest: FreezeInput['strictest']) => {
        const { messages: [message] } = await send(await freeze({ content, strictest }), [{}]);
        return [/\/e\/l\//.test(message!.html!), /\/e\/o\//.test(message!.html!)];
      };
      await settings('total');
      expect(await tracked({ clicks: 'off', opens: 'off' })).toEqual([false, false]);
      expect(await tracked({ clicks: 'total', opens: 'off' })).toEqual([true, false]);
      expect(await tracked(undefined)).toEqual([true, true]);
      await settings('off');
      expect(await tracked({ clicks: 'total', opens: 'total' })).toEqual([false, false]);
      expect(await tracked({ clicks: 'individual', opens: 'individual' })).toEqual([false, false]);
      // Somebody who agreed to be tracked one by one, in a sending that counts in total: the address names no message.
      await settings('individual');
      const named = async (strictest: FreezeInput['strictest']) => {
        const { messages: [message] } = await send(await freeze({ content, strictest }), [{}], true);
        return [/\/e\/[lo]\/lnk_/.test(message!.html!), /\/e\/[lo]\/[\w.-]*msg_/.test(message!.html!)];
      };
      expect(await named({ clicks: 'total', opens: 'total' })).toEqual([true, false]);
      expect(await named(undefined)).toEqual([true, true]);
    });

    it('adds the parameters of the sending to what a tracked link leads to, and freezes them (EM-606)', async () => {
      const version = await freeze({ content: { en: edition('News') }, linkParams });
      expect((await frozen(version)).linkParams).toEqual(linkParams);
      const { messages: [message] } = await send(version, [{}]);
      const [link] = /\/e\/l\/\w+/.exec(message!.text)!;
      expect((await visit(h.app, link)).headers.location).toBe('https://shop.example/a?utm_source=inlet&utm_medium=email&utm_campaign=spring');
    });

    it('what Release 10 froze keeps its content version', async () => {
      const content = { en: edition('News') };
      const version = await freeze({ content });
      const { hash, compiled, sender, rendererVersion, senderNames, linkParams: params } = await frozen(version);
      // The formula of Release 10, written out: it is on servers that hold messages.
      expect(hash).toBe(sha256(canonicalJson({ sendingKind: 'campaign', sendingId: 'cmp_1', renderer: 1, defaultLanguage: 'en', compiled: compiled[''], sender, tracking: null })));
      expect([rendererVersion, senderNames, params]).toEqual([1, null, null]);
      expect(await freeze({ content, strictest: { clicks: 'individual', opens: 'individual' }, variants: variantsOf(content, null), linkParams: undefined })).toBe(version);
      const others = await Promise.all([freeze({ content, strictest: { clicks: 'total', opens: 'individual' } }), freeze({ content, linkParams }), freeze({ content, variants: { b: content } }), freeze({ content, variants: { b: content, senderNameB: 'B' } })]);
      expect(new Set([version, ...others]).size).toBe(5);
    });

    it('view in browser shows no name, no condition and no link of the reader’s', async () => {
      const text = 'Hello {{first_name | "you"}} of {{list_name}}{% if first_name %} KNOWN{% else %} ANYBODY{% endif %} [Shop](https://shop.example/a) [Read on the web]({{web_version_url}}) [Leave]({{unsubscribe_url}})';
      const content = { en: edition('For {{first_name | "you"}}', text), fr: edition('Pour vous', text) };
      const version = await freeze({ content, variants: { b: { en: edition('Second', text) } } });
      const { listId, messages: [a, b, other] } = await send(version, [{ variant: 'a', language: 'fr' }, { variant: 'b' }, { variant: 'b' }]);
      expect(b!.text).toContain('KNOWN');
      const pathOf = (message: { text: string }) => /\/e\/w\/[\w.-]+/.exec(message.text)![0];
      // The same for everybody who received this edition, so that it names nobody when it is passed on.
      expect([pathOf(b!) === pathOf(other!), pathOf(a!) === pathOf(b!)]).toEqual([true, false]);

      const events = async () => (await h.ctx.db.execute(sql`select 1 from email_message_events where type in ('clicked', 'opened')`)).rows.length;
      const page = await visit(h.app, pathOf(b!));
      expect(page.statusCode, page.body).toBe(200);
      for (const one of ['Second', 'Hello you of Product updates ANYBODY', 'href="https://shop.example/a"', '1 Quay Street']) expect(page.body).toContain(one);
      expect(page.body).not.toMatch(/KNOWN|P\d|@example\.com|\/e\/|Leave|Read on the web|Unsubscribe|<script|<form/);
      expect((await visit(h.app, pathOf(a!))).body).toContain('<title>Pour vous</title>');
      expect(await events()).toBe(0);

      expect(page.headers).toMatchObject({ 'cache-control': expect.stringContaining('no-store'), 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'content-language': 'en' });
      expect(page.headers['set-cookie']).toBeUndefined();
      const policy = String(page.headers['content-security-policy']).split('; ');
      expect(policy).toEqual(expect.arrayContaining(["default-src 'none'", "form-action 'none'", "frame-ancestors 'none'", 'sandbox allow-popups allow-popups-to-escape-sandbox']));
      expect(policy.join()).not.toMatch(/script|allow-same-origin|allow-forms/);

      // No token of another purpose opens it, nor it another page.
      const database = await databaseRow(h.ctx, id);
      const token = pathOf(b!).slice('/e/w/'.length);
      const leaving = writeLinkToken(database, 'unsubscribe', { contactId: null, addressHash: 'x', listId, sendingId: null, messageId: null, test: false });
      for (const url of [`/e/w/${leaving}`, `/e/w/${token}x`, '/e/w/nonsense', `/e/u/${token}`, `/e/p/${token}`, linkPath('confirm', token)]) expect((await visit(h.app, url)).statusCode, url).toBe(404);

      // Retention deletes the message, and the page stays; a deleted list has no name any more.
      await h.ctx.db.delete(emailMessages).where(eq(emailMessages.emailDatabaseId, id));
      await h.ctx.db.delete(emailLists).where(eq(emailLists.id, listId));
      const later = await visit(h.app, pathOf(b!));
      expect([later.statusCode, later.body.includes('Hello you of  ANYBODY')]).toEqual([200, true]);
    });

    it('shows a test from its own content, a text as a page of the brand, and 410 once the content is gone', async () => {
      const text = 'Hi {{first_name | "you"}} <b> of {{list_name}}\n{{web_version_url}}';
      const queued = await call('POST', '/tests', { to: ['ada@example.com'], kind: 'marketing', content: { en: { format: 'text', subject: 'A <b> test', preheader: '', text } }, contact: { firstName: 'Ada' } });
      expect(queued.statusCode, queued.body).toBeLessThan(300);
      fake.accepted.length = 0;
      await deliver(h.ctx);
      const [message] = fake.accepted;
      const url = /\/e\/w\/[\w.-]+/.exec(message!.text)![0];
      const page = await visit(h.app, url);
      expect([page.statusCode, page.headers['x-robots-tag']]).toEqual([200, 'noindex, nofollow']);
      for (const one of ['<h1>A &lt;b&gt; test</h1>', 'Hi you &lt;b&gt; of Product updates', '<html lang="en"']) expect(page.body).toContain(one);
      expect(page.body).not.toMatch(/Ada|ada@|\/e\//);
      await h.ctx.db.delete(emailMessages).where(eq(emailMessages.emailDatabaseId, id));
      const gone = await visit(h.app, url);
      expect([gone.statusCode, gone.headers['x-robots-tag'], gone.body.includes('This page does not exist.')]).toEqual([410, 'noindex, nofollow', true]);
    });

    it('pre-flight reads both versions, and names the language that takes no part in the test with its readers', async () => {
      const content = { en: edition('First'), fr: edition('Premier') };
      const database = await databaseRow(h.ctx, id);
      const run = (b: FreezeInput['content']) => preflight(h.ctx, database, { kind: 'marketing', content, variants: { b }, readers: { en: 30, 'fr-CA': 12 }, linkParams });
      const of = async (b: FreezeInput['content'], check: string) => (await run(b)).checks.find((one) => one.check === check)!;
      expect(await of({ en: edition('Second') }, 'languages')).toEqual({ check: 'languages', status: 'warning', findings: [{ status: 'warning', language: 'fr', message: 'Version B is not written in fr: 12 people receive version A and take no part in the test.' }] });
      expect(await of({ en: edition('Second', '{{attr.none}}') }, 'tags')).toMatchObject({ status: 'failure', findings: [{ variant: 'b', language: 'en', path: 'blocks.0.text' }] });
    });

    it('leaves the token of the page out of what a provider says', () => {
      expect(withoutLinkTokens('see https://x.example/e/w/abc.def-g, refused')).toBe('see https://x.example/e/w/…, refused');
    });
  });

  describe('checks, previews and conversion', () => {
    const marketing = { subject: '{{first_name}}, news', preheader: 'p', markdown: 'Hello {{first_name}} of {{company | "nowhere"}}\n\n[Read on the web]({{web_version_url}})\n\n[CTA: Leave -> {{unsubscribe_url}}]' };

    it('shows HTML, text and the source of a message, with a sample contact, typed fields and a chosen contact (EM-441)', async () => {
      const render = (more: Record<string, unknown> = {}) => ok(call('POST', '/content/render', { kind: 'marketing', content: { en: marketing, fr: { ...marketing, subject: 'Bonjour {{first_name}}' } }, ...more }));
      const sample = await render();
      expect(sample).toMatchObject({ language: 'en', direction: 'ltr', subject: 'Ada, news', emptyValues: [], from: { name: 'Harbour' } });
      expect(sample.html).toContain('Hello Ada of Analytical Engines');
      expect(sample.text).toContain('Hello Ada of Analytical Engines');
      expect(await render({ contact: { language: 'fr-CA' } })).toMatchObject({ language: 'fr', subject: 'Bonjour', emptyValues: ['first_name'] });
      expect((await render({ contact: { language: 'fr-CA' }, language: 'en' })).language).toBe('en');

      await h.ctx.db.execute(sql`insert into email_contacts (id, email_database_id, address, address_normalized, address_hash, first_name, language, attributes, source) values ('ctc_1', ${id}, 'bea@example.com', 'bea@example.com', 'x', 'Béa', 'fr', '{"plan":"pro"}', 'user')`);
      await h.ctx.db.execute(sql`insert into email_attribute_keys (email_database_id, key, observed_types) values (${id}, 'plan', '{string}')`);
      await h.ctx.db.execute(sql`insert into email_contact_tags (contact_id, tag_normalized, tag, email_database_id) values ('ctc_1', 'vip', 'VIP', ${id})`);
      const chosen = await render({ contactId: 'ctc_1', content: { en: { ...marketing, markdown: '{% if tag == "vip" and attr.plan == "pro" %}For {{email}}{% else %}Others{% endif %}' } } });
      expect(chosen.text).toContain('For bea@example.com');
      // A contact of another database is nobody here.
      const other = on(await database({ name: 'Other' }));
      await refused(other('POST', '/content/render', { content: { en: marketing }, kind: 'marketing', contactId: 'ctc_1' }), 404, 'not_found');
    });

    it('holds no working link of a recipient, however it is asked for one (EM-092)', async () => {
      const content = { en: { subject: 's', preheader: 'p', markdown: '[CTA: Confirm -> {{confirm_url}}]\n\n{{value.confirm_url}}' } };
      const confirmation = await ok(call('POST', '/content/render', { kind: 'confirmation', content: { en: { ...content.en, markdown: '[CTA: Confirm -> {{confirm_url}}]' } } }));
      const news = await ok(call('POST', '/content/render', { kind: 'marketing', content: { en: marketing } }));
      for (const { html, text } of [confirmation, news]) {
        expect(`${html}${text}`).toContain('https://preview.invalid/');
        expect(`${html}${text}`).not.toContain('/e/');
      }
      expect(news.html).toContain('https://preview.invalid/unsubscribe');
      expect(news.html).toContain('https://preview.invalid/preferences');
      // Nothing typed takes the place of one.
      const typed = await call('POST', '/content/render', { kind: 'confirmation', content: { en: { ...content.en, markdown: '[CTA: Confirm -> {{confirm_url}}]' } }, values: { confirm_url: 'https://evil.example' }, contact: { attributes: { confirm_url: 'https://evil.example' } } });
      expect(typed.body).not.toContain('evil.example');
    });

    it('inserts a hostile value as the characters it is, and refuses an address that is not https (section 6)', async () => {
      const render = (firstName: string, reset = 'https://example.com/reset?t=1') =>
        call('POST', '/content/render', { content: { en: { subject: 'Hi {{first_name}}', preheader: 'p', markdown: '{{first_name}} [x](https://example.com/?a=1&n={{first_name}}&b=2)\n\n[CTA: Reset -> {{value.reset_url}}]' } }, contact: { firstName }, values: { reset_url: reset } });
      const { html, text, subject } = await ok(render('<img src=x onerror=alert(1)>'));
      expect(html).not.toContain('<img src=x');
      expect(text).toContain('<img src=x onerror=alert(1)>');
      expect(html).toContain('https://example.com/?a=1&amp;n=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E&amp;b=2');
      expect(subject).toBe('Hi <img src=x onerror=alert(1)>');
      expect((await ok(render('{{attr.plan}}'))).text).toContain('{{attr.plan}}');
      expect((await ok(render('Ada\r\nBcc: eve@example.com'))).subject).toBe('Hi Ada Bcc: eve@example.com');
      for (const address of ['javascript:alert(1)', 'http://example.com']) {
        const error = await refused(render('Ada', address), 400, 'content_invalid');
        expect(error.details![0]!.path).toBe('value.reset_url');
      }
    });

    it('bounds what a preview can cost', async () => {
      const markdown = '{{value.a}}'.repeat(40_000);
      const error = await refused(call('POST', '/content/render', { content: { en: { subject: 's', preheader: 'p', markdown } }, values: { a: 'x'.repeat(10_000) } }), 400, 'content_invalid');
      expect(error.message).toContain('cannot be rendered');
      const big = { en: { format: 'text', subject: 's', preheader: '', text: 'x'.repeat(5_000_000) } };
      expect((await call('POST', '/content/check', { content: big })).statusCode).toBe(413);
      expect((await call('POST', '/content/convert', { markdown: 'x'.repeat(600_000) })).statusCode).toBe(400);
    });

    it('checks against the attributes and the lists of this database, and stores nothing', async () => {
      const check = (markdown: string, more = {}) => ok(call('POST', '/content/check', { content: { en: { subject: 's', preheader: 'p', markdown } }, ...more }));
      expect((await check('{{attr.plan}}')).sendable).toBe(false);
      await h.ctx.db.execute(sql`insert into email_attribute_keys (email_database_id, key) values (${id}, 'plan')`);
      expect((await check('{{attr.plan}} {% if list == "product-updates" %}x{% endif %}')).sendable).toBe(true);
      expect((await check('{% if list == "nothing" %}x{% endif %}')).sendable).toBe(false);
      expect((await check('{{value.a}}', { values: ['b'] })).sendable).toBe(false);
      expect((await ok(call('GET', '/templates'))).templates).toEqual([]);
      await refused(call('POST', '/content/check', { content: { en: marketing }, senderId: 'snd_none' }), 404, 'not_found');
      await refused(call('POST', '/content/check', { content: { en: marketing }, brandId: 'brd_none' }), 404, 'not_found');
    });

    it('converts both ways and describes itself, with the attributes of the database (EM-400, EM-410)', async () => {
      const { blocks, problems } = await ok(call('POST', '/content/convert', { markdown: '# Hi\n\n:::callout\nopen' }));
      expect(problems).toHaveLength(1);
      expect((await ok(call('POST', '/content/convert', { blocks }))).markdown).toBe('# Hi\n\n:::callout\n\nopen');
      await refused(call('POST', '/content/convert', {}), 400, 'validation_failed');
      await h.ctx.db.execute(sql`insert into email_attribute_keys (email_database_id, key, observed_types) values (${id}, 'plan', '{string}')`);
      const reference = await ok(call('GET', '/content/reference'));
      expect(reference.tags.map((one: { tag: string }) => one.tag)).toEqual(expect.arrayContaining(['{{first_name}}', '{{unsubscribe_url}}', '{{value.key}}', '{{attr.plan}}']));
      expect(reference.lists).toEqual([{ key: 'product-updates', name: 'Product updates' }]);
    });
  });

  describe('brands (EM-425)', () => {
    it('shows a brand that is not saved, with a file of the library, and a confirmation with the name and the sender of its list', async () => {
      const file = (await upload(await png(80, 40), 'logo.png', { alternativeText: 'A wave' })).json();
      const words = { en: { subject: 'For {{list_name}}', preheader: 'p', markdown: '[CTA: Go -> https://example.com]' } };
      const brand = { name: 'Not saved', logoMediaId: file.id, light: { accent: '#AA0055', background: '#FFFFFF', surface: '#FFFFFF', text: '#111111' }, footerText: { en: 'By the sea' } };
      const { html } = await ok(call('POST', '/content/render', { kind: 'marketing', brand, content: words }));
      for (const part of ['#AA0055', file.url, 'A wave', 'By the sea']) expect(html).toContain(part);
      expect((await ok(call('GET', '/brands'))).brands).toEqual([]);
      const other = await database({ name: 'Other' });
      expect((await refused(on(other)('POST', '/content/render', { kind: 'marketing', brand, content: words }), 400, 'validation_failed')).details![0]!.path).toBe('logoMediaId');
      await refused(call('POST', '/content/render', { brand, brandId: 'brd_1', content: words }), 400, 'validation_failed');
      await refused(call('POST', '/content/render', { brand: { ...brand, name: '' }, content: words }), 400, 'validation_failed');

      const [{ id: streamSender }] = (await ok(call('GET', '/senders'))).senders;
      // Of a domain that no connection here has verified: only its name shows.
      const sender = { id: 'snd_news' };
      await h.ctx.db.insert(emailSenders).values({ ...sender, emailDatabaseId: id, label: 'News', fromName: 'The news', fromAddress: 'news@news.example', fromDomain: 'news.example' });
      const list = await ok(call('POST', '/lists', { name: 'Weekly', translations: { fr: { name: 'Hebdo', description: '' } }, senderId: sender.id }), 201);
      const confirm = { en: { subject: 'For {{list_name}}', preheader: 'p', markdown: '[CTA: Go -> {{confirm_url}}]' } };
      const shown = await ok(call('POST', '/content/render', { kind: 'confirmation', listId: list.id, content: { ...confirm, fr: confirm.en }, language: 'fr' }));
      expect(shown).toMatchObject({ subject: 'For Hebdo', from: { name: 'The news' } });
      // Its address is that of the stream it leaves by (EM-033).
      expect(shown.from.address).toBe((await ok(call('GET', '/senders'))).senders.find((one: { id: string }) => one.id === streamSender).fromAddress);
      await refused(call('POST', '/content/render', { kind: 'confirmation', listId: 'lst_none', content: confirm }), 404, 'not_found');
      await refused(call('POST', '/content/render', { listId: list.id, content: words }), 400, 'validation_failed');
    });

    it('shows every field in a message', async () => {
      const logo = (await upload(await png(300, 80), 'logo.png', { alternativeText: 'The harbour' })).json();
      const light = { accent: '#C2410C', background: '#FFF7ED', surface: '#FFFFFE', text: '#111112' };
      const dark = { accent: '#FDBA74', background: '#0A0A0B', surface: '#1C1C1D', text: '#FAFAFB' };
      const brand = await ok(call('POST', '/brands', {
        name: 'Harbour', logoMediaId: logo.id, iconMediaId: logo.id, light, dark, typeface: 'mono', headerAlign: 'center', cornerRadius: 'round',
        links: [{ kind: 'website', url: 'https://harbour.example/' }, { kind: 'github', url: 'https://github.com/harbour' }], footerText: { en: 'Made by the sea', 'fr-ca': 'Fait au bord de la mer' }, sentWithInlet: true,
      }), 201);
      expect(brand).toMatchObject({ logo: { url: logo.url, alt: 'The harbour' }, icon: logo.url, footerText: { 'fr-CA': 'Fait au bord de la mer' }, usedBySenders: [] });
      const { html } = await ok(call('POST', '/content/render', { kind: 'marketing', brandId: brand.id, content: { en: { subject: 's', preheader: 'p', markdown: '[CTA: Go -> https://example.com]' } } }));
      for (const seen of [logo.url, 'The harbour', ...Object.values(light), ...Object.values(dark), 'SF Mono', 'text-align:center', 'border-radius:16px', 'https://harbour.example/', 'https://github.com/harbour', 'Made by the sea', 'Sent with Inlet']) expect(html, seen).toContain(seen);

      const changed = await ok(call('PATCH', `/brands/${brand.id}`, { logoMediaId: null, sentWithInlet: false }));
      expect([changed.logo, changed.icon, changed.light, changed.sentWithInlet]).toEqual([null, logo.url, light, false]);
      await refused(call('PATCH', `/brands/${brand.id}`, { light: { ...light, accent: 'red;} body{' } }), 400, 'validation_failed');
      await refused(call('PATCH', `/brands/${brand.id}`, { links: [{ kind: 'website', url: 'javascript:alert(1)' }] }), 400, 'validation_failed');
      const foreign = (await upload(await png(), 'a.png', {}, await database({ name: 'Other' }))).json();
      await refused(call('PATCH', `/brands/${brand.id}`, { logoMediaId: foreign.id }), 400, 'validation_failed');

      await h.ctx.db.update(emailSenders).set({ brandId: brand.id }).where(eq(emailSenders.emailDatabaseId, id));
      expect((await ok(call('GET', `/brands/${brand.id}`))).usedBySenders).toHaveLength(1);
      await ok(call('DELETE', `/brands/${brand.id}`));
      expect((await ok(call('GET', '/brands'))).brands).toEqual([]);
      await ok(call('POST', '/content/render', { content: { en: { subject: 's', preheader: 'p', markdown: 'x' } } }));
    });
  });

  describe('media (EM-430 to EM-433)', () => {
    const get = (url: string, method: 'GET' | 'HEAD' = 'GET', headers: Record<string, string> = {}) => h.app.inject({ method, url: new URL(url).pathname, headers });

    it('serves a file at an address nobody can guess, without a credential, cached for long and never executable', async () => {
      const created = await upload(await jpeg(1_600, 400), '../../<b>été</b>.php', { alternativeText: ' Dawn \n over the harbour ' });
      expect(created.statusCode, created.body).toBe(201);
      const file = created.json();
      expect(file).toMatchObject({ id: expect.stringMatching(/^med_/), mediaType: 'image/jpeg', width: 1_200, height: 300, alternativeText: 'Dawn over the harbour' });
      expect(file.url).toMatch(/^http:\/\/inlet\.test\/m\/[\w-]{43}$/);
      expect(created.body).not.toContain('storageKey');

      const served = await get(file.url);
      expect(served.statusCode).toBe(200);
      expect(served.headers).toMatchObject({
        'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=31536000, immutable', 'content-security-policy': "default-src 'none'; sandbox", 'content-length': String(file.bytes),
      });
      expect(served.headers['set-cookie']).toBeUndefined();
      expect((await sharp(served.rawPayload).metadata()).width).toBe(1_200);
      const head = await get(file.url, 'HEAD');
      expect([head.statusCode, head.headers['content-type'], head.rawPayload.length]).toEqual([200, 'image/jpeg', 0]);

      for (const path of [`/m/${file.id}`, `/m/${'A'.repeat(43)}`, '/m/', '/m/%00', `/m/${encodeURIComponent('../../etc/passwd')}`, `${new URL(file.url).pathname}x`, `/m/${encodeURIComponent("' or 1=1 --")}`]) {
        const missing = await h.app.inject({ method: 'GET', url: path });
        expect([path, missing.statusCode]).toEqual([path, 404]);
        expect(missing.headers['cache-control'] ?? 'no-store').toBe('no-store');
      }
    });

    it('serves an SVG as the PNG it was drawn to, and nothing a script could live in', async () => {
      const hostile = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" onload="alert(1)"><script>alert(1)</script><rect width="40" height="40" fill="blue"/></svg>');
      const file = (await upload(hostile, 'logo.svg')).json();
      expect(file.mediaType).toBe('image/png');
      const served = await get(file.url);
      expect(served.headers['content-type']).toBe('image/png');
      expect(served.rawPayload.includes('script')).toBe(false);
      const page = await upload(Buffer.from('<!doctype html><script>alert(1)</script>'), 'a.png');
      expect(errorCode(page as never)).toBe('unsupported_image_format');
      // Whatever a row came to say, no other type is served.
      await h.ctx.db.execute(sql`update email_media set media_type = 'image/svg+xml'`);
      expect((await get(file.url)).statusCode).toBe(404);
    });

    it('is not limited per address, since the proxies of mail companies fetch for everyone', async () => {
      const limited = await createHarness({ INLET_DISABLE_RATE_LIMITS: 'false' });
      try {
        const project = await createProject(limited, 'P');
        const databaseId = (await asAdmin(limited, 'POST', `/v1/projects/${project}/email-databases`, { name: 'H' })).json().id;
        const { payload, headers } = form(await png(4, 4));
        const file = (await limited.app.inject({ method: 'POST', url: `/v1/email-databases/${databaseId}/media`, headers: { cookie: limited.cookie, ...headers }, payload })).json();
        const statuses = new Set<number>();
        for (let i = 0; i < 1_050; i += 1) statuses.add((await limited.app.inject({ method: 'HEAD', url: new URL(file.url).pathname })).statusCode);
        expect([...statuses]).toEqual([200]);
      } finally {
        await limited.close();
      }
    });

    it('refuses what is no file, too large a one, and stores nothing of it', async () => {
      expect(errorCode((await upload(await oversizedBytes(), 'big.jpg')) as never)).toBe('file_too_large');
      await refused(call('POST', '/media', { file: 'x' }), 415, 'unsupported_media_type');
      expect((await ok(call('GET', '/media'))).media).toEqual([]);
      expect((await upload(await png(), 'a.png', { alternativeText: 'x'.repeat(501) })).statusCode).toBe(400);
    });

    it('is scanned as it came, before anything decodes it, and an infected one is not stored', async () => {
      const source = await png(8, 8);
      const scan = vi.spyOn(h.ctx.scanner, 'scan').mockRejectedValueOnce(apiError('malware_detected', 'That file is infected.'));
      try {
        const infected = await upload(source);
        expect([errorCode(infected as never), (scan.mock.calls[0]![0] as Buffer).equals(source)]).toEqual(['malware_detected', true]);
        expect((await ok(call('GET', '/media'))).media).toEqual([]);
        await upload(Buffer.from('no image'));
        expect(scan).toHaveBeenCalledTimes(2);
      } finally {
        scan.mockRestore();
      }
    });

    it('answers a malformed form as the mistake it is, not as a failure of the server', async () => {
      const part = (name: string) => `--x\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\n\r\nabc`;
      const send = (type: string, payload: string) => h.app.inject({ method: 'POST', url: `/v1/email-databases/${id}/media`, headers: { cookie: h.cookie, 'content-type': type }, payload });
      for (const [type, payload] of [
        ['multipart/form-data; boundary=x', `${part('a.png')}\r\n${part('b.png')}\r\n--x--\r\n`], ['multipart/form-data; boundary=x', part('a.png')],
        ['multipart/form-data', 'x'], ['multipart/form-data; boundary=x', 'nothing of a form'], ['multipart/form-data; boundary=x', ''],
      ] as const) await refused(send(type, payload), 400, 'validation_failed');
    });

    it('can be deleted by its name, however long the name was', async () => {
      const file = (await upload(await png(8, 8), `${'a'.repeat(199)} b.png`)).json();
      expect(file.filename).toBe('a'.repeat(199));
      expect((await upload(await png(8, 8), `${'a'.repeat(199)}\u{1F600}\u{1F600}.png`)).json().filename).toBe(`${'a'.repeat(199)}\u{1F600}`);
      const { id: template } = await ok(call('POST', '/templates', transactional(`![x](${file.url})`)), 201);
      await ok(call('POST', `/templates/${template}/publish`, { revision: 0 }));
      // The messages went with their retention (EM-140). The counters of what they were sent for stay (EM-103).
      await h.ctx.db.execute(sql`insert into email_counters (email_database_id, sending_id, dimension, day, stream, sending_kind, accepted) values (${id}, ${template}, 'total', current_date, 'transactional', 'transactional', 1)`);
      expect((await ok(call('GET', `/media/${file.id}`))).sent).toBe(true);
      await refused(call('DELETE', `/media/${file.id}`), 400, 'confirmation_mismatch');
      await ok(call('DELETE', `/media/${file.id}?confirm=${encodeURIComponent(file.filename)}`));
    });

    it('lists, searches and pages through everything, and edits the name and the alternative text (EM-432)', async () => {
      const file = await png(8, 8);
      for (const name of ['harbour_1.png', 'harbour-2.png', 'boat.png']) await upload(file, name, { alternativeText: name === 'boat.png' ? 'A Harbour boat' : '' });
      const names = async (query: string) => (await ok(call('GET', `/media${query}`))).media.map((one: { filename: string }) => one.filename);
      expect(await names('')).toEqual(['boat.png', 'harbour-2.png', 'harbour_1.png']);
      expect(await names('?q=harbour')).toHaveLength(3);
      expect(await names('?q=harbour_')).toEqual(['harbour_1.png']);
      const seen: string[] = [];
      for (let cursor: string | null = ''; cursor !== null;) {
        const page: { media: { filename: string }[]; nextCursor: string | null } = await ok(call('GET', `/media?limit=1${cursor && `&cursor=${cursor}`}`));
        seen.push(...page.media.map((one) => one.filename));
        cursor = page.nextCursor;
      }
      expect(seen).toEqual(['boat.png', 'harbour-2.png', 'harbour_1.png']);
      const cursor = (text: string) => `/media?cursor=${Buffer.from(text).toString('base64url')}`;
      for (const wrong of ['/media?cursor=nonsense', cursor('2026-02-31T00:00:00.000000Z med_a'), cursor('["2026-02-31 00:00:00+00","med_a"]'), cursor('["2026-02-01 00:00:00+00"]')]) await refused(call('GET', wrong), 400, 'validation_failed');
      const [first] = (await ok(call('GET', '/media'))).media;
      expect(await ok(call('PATCH', `/media/${first.id}`, { alternativeText: 'A boat', filename: 'ship.png' }))).toMatchObject({ alternativeText: 'A boat', filename: 'ship.png', url: first.url });
    });

    it('says where a file is used, never enlarges it, and warns before it leaves messages already sent', async () => {
      const file = (await upload(await png(120, 60), 'boat.png')).json();
      const unused = (await upload(await png(120, 60), 'other.png')).json();
      const markdown = `![A boat](${file.url})`;
      const { id: template } = await ok(call('POST', '/templates', transactional(markdown)), 201);
      await ok(call('POST', `/templates/${template}/publish`, { revision: 0 }));
      const brand = await ok(call('POST', '/brands', { name: 'Harbour', logoMediaId: file.id }), 201);
      await h.ctx.db.execute(sql`update email_lists set confirmation_draft = ${JSON.stringify({ en: { format: 'text', text: file.url } })}::jsonb where email_database_id = ${id}`);
      const { html } = await ok(call('POST', '/content/render', { templateId: template }));
      expect(html).toContain('width="120"');

      const used = await ok(call('GET', `/media/${file.id}`));
      expect(used.usedIn.map((one: { kind: string; name: string; where: string }) => `${one.kind} ${one.name}: ${one.where}`)).toEqual(['template Order: draft', 'template Order: published version 1', 'list Product updates: confirmation message', 'brand Harbour: logo']);
      expect([used.sent, used.warning]).toEqual([false, null]);
      expect(await ok(call('GET', `/media/${unused.id}`))).toMatchObject({ usedIn: [], sent: false });

      await h.ctx.db.execute(sql`insert into email_messages (id, email_database_id, address, address_normalized, recipient_domain, sending_kind, sending_id, stream, sender_domain, priority, state) values ('msg_1', ${id}, 'a@example.com', 'a@example.com', 'example.com', 'transactional', ${template}, 'transactional', 'test.inlet', 1, 'delivered')`);
      expect((await ok(call('GET', `/media/${file.id}`))).warning).toContain('disappear');
      const error = await refused(call('DELETE', `/media/${file.id}`), 400, 'confirmation_mismatch');
      expect(error.message).toContain('"boat.png"');
      expect((await get(file.url)).statusCode).toBe(200);

      const [key] = (await h.ctx.db.execute<{ storage_key: string }>(sql`select storage_key from email_media where id = ${file.id}`)).rows;
      await ok(call('DELETE', `/media/${file.id}?confirm=boat.png`));
      expect((await get(file.url)).statusCode).toBe(404);
      expect((await h.ctx.db.select().from(storagePurgeQueue)).map((one) => one.storageKey)).toEqual([key!.storage_key]);
      expect(await h.ctx.storage.get(key!.storage_key)).not.toBeNull();
      await runPurgeBatch(h.ctx);
      expect(await h.ctx.storage.get(key!.storage_key)).toBeNull();
      expect((await ok(call('GET', `/brands/${brand.id}`))).logo).toBeNull();
      await ok(call('DELETE', `/media/${unused.id}`));
    });

    it('leaves no file behind when the email database is deleted meanwhile', async () => {
      const uploads = Promise.all(Array.from({ length: 6 }, async () => upload(await png(400, 400))));
      await new Promise((resolve) => setTimeout(resolve, 60));
      await ok(call('DELETE', ''));
      const answers = await uploads;
      expect(answers.every((one) => [201, 404].includes(one.statusCode)), answers.map((one) => one.body).join()).toBe(true);
      const kept = answers.filter((one) => one.statusCode === 201).length;
      expect(await h.ctx.db.select().from(storagePurgeQueue)).toHaveLength(kept);
    });
  });

  it('is worked by an agent over MCP: a starter, an edit, a check, a preview, a publication (EM-154)', async () => {
    const { secret } = await createCredential(h, projectId, 'secret');
    const tool = async (name: string, args: Record<string, unknown>) => {
      const response = await h.app.inject({
        method: 'POST', url: '/v1/mcp', headers: { authorization: `Bearer ${secret}`, accept: 'application/json, text/event-stream' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { emailDatabaseId: id, ...args } } },
      });
      const { result } = response.json();
      return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
    };
    const { starters } = await tool('list_email_templates', {});
    const template = await tool('save_email_template', { starter: starters.find((one: { name: string }) => one.name === 'Receipt').id });
    const { en } = template.content;
    const saved = await tool('save_email_template', { templateId: 'receipt', revision: template.revision, content: { en: { ...en, markdown: `${en.markdown}\n\nThank you, {{first_name | "friend"}}.` } } });
    expect(await tool('save_email_template', { templateId: 'receipt', revision: template.revision, content: { en: { ...en, markdown: 'Mine' } } })).toContain('stale_revision');
    expect((await tool('check_email_content', { content: saved.content })).sendable).toBe(true);
    expect((await tool('render_email_preview', { templateId: 'receipt', contact: {}, includeHtml: false })).text).toContain('Thank you, friend.');
    expect((await tool('publish_email_template', { templateId: 'receipt', revision: saved.revision })).version).toBe(1);
    expect(await tool('delete_email_template', { templateId: 'receipt', confirm: 'Receipt' })).toContain('confirmation_mismatch');
    expect(await tool('delete_email_template', { templateId: 'receipt', confirm: 'receipt' })).toEqual({ deleted: true });
  });

  it('follows the matrix: a Viewer reads and previews, a Creator and a key write, a publishable key does nothing (7.2)', async () => {
    const { id: template } = await ok(call('POST', '/templates', transactional('x')), 201);
    const file = (await upload(await png(8, 8))).json();
    const brand = await ok(call('POST', '/brands', { name: 'B' }), 201);
    await ok(call('POST', `/templates/${template}/publish`, { revision: 0 }));
    const content = { en: { subject: 's', preheader: 'p', markdown: 'x' } };
    const reads: [Method, string, unknown?][] = [
      ['GET', '/templates'], ['GET', `/templates/${template}`], ['GET', `/templates/${template}/versions`], ['GET', `/templates/${template}/versions/1`], ['GET', `/templates/${template}/compare?from=1`],
      ['GET', '/brands'], ['GET', `/brands/${brand.id}`], ['GET', '/media'], ['GET', `/media/${file.id}`], ['GET', '/content/reference'],
      ['POST', '/content/check', { content }], ['POST', '/content/render', { content }], ['POST', '/content/convert', { markdown: 'x' }],
    ];
    const writes: [Method, string, unknown?][] = [
      ['POST', '/templates', { name: 'N', purpose: 'campaign' }], ['PATCH', `/templates/${template}`, { revision: 0, name: 'Order' }], ['POST', `/templates/${template}/publish`, { revision: 0 }], ['POST', `/templates/${template}/versions/1/restore`],
      ['POST', '/brands', { name: 'N' }], ['PATCH', `/brands/${brand.id}`, { name: 'N' }], ['PATCH', `/media/${file.id}`, { alternativeText: 'x' }],
      ['DELETE', `/media/${file.id}`], ['DELETE', `/brands/${brand.id}`], ['DELETE', `/templates/${template}?confirm=order`],
    ];
    const viewer = await member('viewer');
    const creator = await member('creator');
    const { secret: publishable } = await createCredential(h, projectId, 'publishable');
    const { secret } = await createCredential(h, projectId, 'secret');
    const byKey = (key: string): Call => (method, path, body) => withKey(h.app, key, method, `/v1/email-databases/${id}${path}`, body);
    const status = async (who: Call, [method, path, body]: [Method, string, unknown?]) => [method, path, (await who(method, path, body)).statusCode];
    for (const one of reads) {
      expect(await status(viewer, one)).toEqual([one[0], one[1], 200]);
      expect(await status(byKey(secret), one)).toEqual([one[0], one[1], 200]);
    }
    for (const one of [...reads, ...writes]) {
      expect(await status(byKey(publishable), one)).toEqual([one[0], one[1], 403]);
      expect((await h.app.inject({ method: one[0], url: `/v1/email-databases/${id}${one[1]}`, ...(one[2] ? { payload: one[2] as object } : {}) })).statusCode).toBe(401);
    }
    for (const one of writes) expect(await status(viewer, one)).toEqual([one[0], one[1], 403]);
    expect((await upload(await png(8, 8), 'a.png', {}, id, { authorization: `Bearer ${publishable}` })).statusCode).toBe(403);
    expect((await upload(await png(8, 8), 'a.png', {}, id, { authorization: `Bearer ${secret}` })).statusCode).toBe(201);
    // Another project's key and another database reach nothing of this one.
    const { secret: stranger } = await createCredential(h, await createProject(h, 'Elsewhere'), 'secret');
    expect((await byKey(stranger)('GET', `/templates/${template}`)).statusCode).toBe(404);
    const other = on(await database({ name: 'Other' }));
    for (const path of [`/templates/${template}`, `/templates/order`, `/media/${file.id}`, `/brands/${brand.id}`]) expect((await other('GET', path)).statusCode).toBe(404);
    expect((await other('DELETE', `/media/${file.id}`)).statusCode).toBe(404);
    for (const one of writes) expect((await status(creator, one))[2], one[1]).toBeLessThan(300);
    expect(await h.ctx.db.select().from(emailActivity).where(eq(emailActivity.kind, 'template_published'))).toEqual([]);
  }, 30_000);
});
