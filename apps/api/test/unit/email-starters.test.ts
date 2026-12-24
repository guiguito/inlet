import { describe, expect, it } from 'vitest';
import { blocksToMarkdown, checkContent, DEFAULT_BRAND, markdownToBlocks, renderTemplate, type Edition } from '@inlet/shared/email';
import { BLOCK_REFERENCE, contentInputSchema } from '../../src/services/email/content.js';
import { listStarters, STARTERS, starterNamed } from '../../src/services/email/template-starters.js';
import { templateCompile } from '../../src/services/email/templates.js';

/** The starter templates (EM-423) and the reference of blocks (EM-410), held to the compiler that sends. */

const LANGUAGES = ['en', 'fr', 'de', 'es'] as const;
const sender = { name: 'Harbour', address: 'hello@example.com', replyTo: null, postalAddress: '1 Quay Street, Brest' };
const brand = { ...DEFAULT_BRAND, name: 'Harbour' };

const compile = (id: string, language: string) => {
  const starter = starterNamed(id, language);
  const draft = { content: starter.content, values: starter.values, tracking: { clicks: false, opens: false } };
  return { starter, result: checkContent(starter.content, { ...templateCompile(starter.purpose, draft), brand, sender, attributes: [], lists: [], defaultLanguage: language }) };
};

describe('starter templates (EM-423)', () => {
  it('are the nine of Release 10, the survey left to Release 12', () => {
    expect(STARTERS.map(({ id }) => id)).toEqual(['product-launch', 'founder-note', 'targeted-offer', 'win-back', 'weekly-digest', 'receipt', 'security-alert', 'welcome', 'bug-fixed']);
  });

  const every = STARTERS.flatMap(({ id }) => LANGUAGES.map((language) => [id, language] as const));

  it.each(every)('%s in %s passes every check without a warning', (id, language) => {
    const { result } = compile(id, language);
    expect(result.checks.filter(({ status }) => status !== 'pass')).toEqual([]);
    expect(result.sendable).toBe(true);
  });

  it.each(every)('%s in %s reads well with the example values, and with only what is required', (id, language) => {
    const { starter, result } = compile(id, language);
    const template = result.templates[language]!;
    const values = (all: boolean) => Object.fromEntries(starter.values.filter(({ required }) => all || required).map(({ key, example }) => [`value.${key}`, example]));
    const links = { unsubscribe_url: 'https://a.example/u', preferences_url: 'https://a.example/p', list_name: 'Product updates' };
    const full = renderTemplate(template, { first_name: 'Ada', ...values(true), ...links });
    const bare = renderTemplate(template, { ...values(false), ...links });
    if (!full.ok || !bare.ok) throw new Error(JSON.stringify([full, bare]));
    for (const { message } of [full, bare]) {
      // Nothing of the syntax, no space before a comma, no empty line in a paragraph, no exclamation mark (Foundations 20.6).
      expect(`${message.subject}\n${message.preheader}\n${message.text}`).not.toMatch(/\{\{|\{%|undefined| ,|!/);
      expect(message.html).not.toMatch(/<br>\s*<\/p>|<br>\s*<br>/);
      expect(message.html).toContain(`lang="${language}"`);
    }
    // Each value a starter declares is one it reads: an expected value nobody shows would mislead its backend.
    for (const { key } of starter.values) expect(template.reads).toContain(`value.${key}`);
    expect(template.withoutFallback.filter((ref) => !ref.startsWith('value.') && ref !== 'first_name')).toEqual([]);
  });

  it('have examples in the language they are written in, since previews show them', () => {
    const example = (id: string, key: string) => LANGUAGES.map((language) => starterNamed(id, language).values.find((one) => one.key === key)!.example);
    expect(example('security-alert', 'event')).toEqual(['New sign-in', 'Nouvelle connexion', 'Neue Anmeldung', 'Nuevo inicio de sesión']);
    for (const [id, key] of [['receipt', 'item'], ['receipt', 'payment_method'], ['security-alert', 'at'], ['security-alert', 'device'], ['security-alert', 'place']] as const) expect(new Set(example(id, key)).size, key).toBe(4);
    expect(starterNamed('receipt', 'ja').values).toEqual(starterNamed('receipt', 'en').values);
  });

  it('every block converts to Markdown and back identically, for every starter (newsletters, section 6)', () => {
    for (const [id, language] of every) {
      const { blocks } = starterNamed(id, language).content[language] as Extract<Edition, { format: 'blocks' }>;
      expect(blocks.some(({ type }) => type === 'broken')).toBe(false);
      expect(markdownToBlocks(blocksToMarkdown(blocks)).blocks).toEqual(blocks);
    }
  });

  it('are in the default language where they are written in it, and in English elsewhere', () => {
    expect(listStarters('fr-CA')[0]!.writtenIn).toBe('fr');
    expect(listStarters('ja')[0]!.writtenIn).toBe('en');
    expect(Object.keys(starterNamed('receipt', 'ja').content)).toEqual(['ja']);
  });
});

describe('content as a request gives it (EM-400)', () => {
  it('shows every block of the reference in both forms, each the other', () => {
    for (const { markdown, block } of BLOCK_REFERENCE) {
      expect(markdownToBlocks(markdown).blocks, markdown).toEqual([block]);
      expect(blocksToMarkdown([block])).toBe(markdown);
    }
    expect(BLOCK_REFERENCE.map(({ block }) => block.type)).toEqual(expect.arrayContaining(['heading', 'text', 'image', 'button', 'columns', 'callout', 'list', 'quote', 'code', 'divider', 'spacer', 'hero', 'condition', 'html']));
  });

  it('takes Markdown in place of blocks, keeps a line it cannot read, and bounds a body', () => {
    const read = contentInputSchema.parse({ 'fr-ca': { subject: 'Bonjour', markdown: '# Titre\n\n:::callout\nouvert' } }) as Record<string, Edition>;
    expect(read['fr-CA']).toMatchObject({ format: 'blocks', subject: 'Bonjour', blocks: [{ type: 'heading', level: 1, text: 'Titre' }, { type: 'broken', markdown: ':::callout' }, { type: 'text', text: 'ouvert' }] });
    expect(contentInputSchema.safeParse({ en: { subject: '', markdown: 'é'.repeat(300_000) } }).success).toBe(false);
    for (const wrong of [null, [], 'text', { en: null }, { en: 'text' }, { en: { markdown: 5 } }, { xx1: { markdown: 'a' } }, { en: { format: 'html', markdown: 'a' } }]) {
      expect(contentInputSchema.safeParse(wrong).success, JSON.stringify(wrong)).toBe(false);
    }
  });
});
