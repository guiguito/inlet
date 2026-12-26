import { describe, expect, it } from 'vitest';
import { checkContent, checkVariants, confirmationContent, stampPlainText, type Content, type ContentCheckName, type ContentCheckOptions } from '@inlet/shared/email';
import { brand, edition, sender } from './email-fixtures.js';

const options = (over: Partial<ContentCheckOptions> = {}): ContentCheckOptions => ({ kind: 'marketing', defaultLanguage: 'en', brand, sender, ...over });
const check = (content: Content, over: Partial<ContentCheckOptions> = {}) => checkContent(content, options(over));
const row = (content: Content, name: ContentCheckName, over: Partial<ContentCheckOptions> = {}) => check(content, over).checks.find((one) => one.check === name)!;
const words = 'A paragraph long enough to outweigh what stands beside it. '.repeat(8);
const good = (over: Record<string, unknown> = {}) => edition({ subject: 'Winter tides', preheader: 'Issue 14', blocks: [{ type: 'text', text: words }], ...over });

describe('EM-440: the content rows', () => {
  it('pass when there is nothing to say', () => {
    const result = check({ en: good() });
    expect(result.checks.map((one) => [one.check, one.status])).toEqual(['subject', 'body', 'tags', 'unsubscribe', 'links', 'size', 'images', 'plain_text', 'languages', 'words'].map((name) => [name, 'pass']));
    expect(result.sendable).toBe(true);
    expect(result.templates['en']!.language).toBe('en');
  });

  it.each<[string, ContentCheckName, 'warning' | 'failure', Record<string, unknown>, Partial<ContentCheckOptions>?]>([
    ['no subject', 'subject', 'failure', { subject: '' }],
    ['no preheader', 'subject', 'warning', { preheader: '' }],
    ['a long subject', 'subject', 'warning', { subject: 'a'.repeat(91) }],
    ['capitals', 'subject', 'warning', { subject: 'WINTER TIDES' }],
    ['no block', 'body', 'failure', { blocks: [] }],
    ['a body of layout alone', 'body', 'failure', { blocks: [{ type: 'spacer', height: 20 }, { type: 'text', text: ' ' }] }],
    ['a broken block', 'body', 'failure', { blocks: [{ type: 'broken', markdown: ':::x' }] }],
    ['an unknown tag', 'tags', 'failure', { subject: '{{nope}}' }],
    ['an unclosed condition', 'tags', 'failure', { blocks: [{ type: 'text', text: '{% if tag == "vip" %}x' }] }],
    ['a link without a scheme', 'links', 'failure', { blocks: [{ type: 'text', text: `${words}[x](example.com)` }] }],
    ['a link to this machine', 'links', 'failure', { blocks: [{ type: 'text', text: `${words}[x](http://localhost:3000/a)` }] }],
    ['a private address', 'links', 'failure', { blocks: [{ type: 'text', text: `${words}[x](https://192.168.1.4)` }] }],
    ['a plain HTTP link', 'links', 'warning', { blocks: [{ type: 'text', text: `${words}[x](http://a.example)` }] }],
    ['a shortener', 'links', 'warning', { blocks: [{ type: 'text', text: `${words}[x](https://bit.ly/x)` }] }],
    ['95 KB', 'size', 'warning', { blocks: [{ type: 'text', text: 'word '.repeat(19_000) }] }],
    ['1 MB', 'size', 'failure', { blocks: [{ type: 'text', text: '&'.repeat(300_000) }] }],
    ['no alternative text', 'images', 'warning', { blocks: [{ type: 'text', text: words.repeat(4) }, { type: 'image', src: 'https://a.example/i.png', alt: '' }] }],
    ['mostly images', 'images', 'warning', { blocks: [{ type: 'text', text: 'Hi' }, { type: 'image', src: 'https://a.example/i.png', alt: 'Boat' }] }],
    ['an image over HTTP', 'images', 'warning', { blocks: [{ type: 'text', text: words.repeat(4) }, { type: 'image', src: 'http://a.example/i.png', alt: 'Boat' }] }],
    ['no plain text', 'plain_text', 'failure', { blocks: [{ type: 'image', src: 'https://a.example/i.png', alt: '' }] }],
    ['distrusted words', 'words', 'warning', { blocks: [{ type: 'text', text: `${words}Act now` }] }],
    ['repeated punctuation', 'words', 'warning', { subject: 'Sale!!' }],
  ])('say so for %s', (_, name, status, over, more) => {
    const found = row({ en: good(over) }, name, more);
    expect(found.status).toBe(status);
    expect(found.findings[0]).toMatchObject({ status, language: 'en' });
    expect(found.findings[0]!.message).toMatch(/\.$/);
  });

  it('counts the longest subject a reader can receive, not every branch of it', () => {
    const subject = (words: number) => `{% if tag == "vip" %}${'word '.repeat(words)}{% else %}${'word '.repeat(10)}{% endif %}`;
    expect(row({ en: good({ subject: subject(12) }) }, 'subject').status).toBe('pass');
    expect(row({ en: good({ subject: subject(20) }) }, 'subject').findings[0]!.message).toContain('100 characters');
  });

  it.each(['http://localhost./x', 'http://0x7f.1/', 'https://[::ffff:127.0.0.1]/', 'https://user@LOCALHOST/', 'http://2130706433'])('sees this machine behind %s', (href) => {
    expect(row({ en: good({ blocks: [{ type: 'text', text: words }, { type: 'button', label: 'x', href }] }) }, 'links').status).toBe('failure');
  });

  it('takes an image of an HTML document for the size it says', () => {
    const html = (size: string) => ({ en: edition({ format: 'html', preheader: '', subject: 'x', html: `<p>${words}</p><img src="https://a.example/i.png" alt="Boat" ${size}>` }) });
    expect(row(html('width="24" height="24"'), 'images', { kind: 'transactional' }).status).toBe('pass');
    expect(row(html('width="100" height="auto"'), 'images', { kind: 'transactional' }).status).toBe('pass');
    expect(row(html('width="100%"'), 'images', { kind: 'transactional' }).status).toBe('warning');
    expect(row(html(''), 'images', { kind: 'transactional' }).status).toBe('warning');
  });

  it('tells a hand-written part that is older than the body (EM-416)', () => {
    const first = stampPlainText(good({ plainText: 'By hand' }));
    expect(row({ en: first }, 'plain_text').status).toBe('pass');
    expect(row({ en: stampPlainText(good({ plainText: 'By hand', blocks: [{ type: 'text', text: `${words}New` }] }), first) }, 'plain_text').status).toBe('warning');
  });

  it('asks an HTML document for its links, where every reader sees them (EM-402)', () => {
    const html = (source: string) => ({ en: edition({ format: 'html', preheader: '', subject: 'x', html: `<p>Hello</p>${source}` }) });
    const ok = '<a href="{{unsubscribe_url}}">Leave</a> {{postal_address}}';
    expect(row(html(ok), 'unsubscribe').status).toBe('pass');
    expect(row(html(ok.replace('unsubscribe', 'preferences')), 'unsubscribe').status).toBe('pass');
    expect(row(html(''), 'unsubscribe').findings).toHaveLength(2);
    expect(row(html(`{% if tag %}${ok}{% endif %}`), 'unsubscribe').status).toBe('failure');
    expect(row(html(`{% if tag %}${ok}{% else %}${ok}{% endif %}`), 'unsubscribe').status).toBe('pass');
    expect(row(html(`<div style="display:none">${ok}</div>`), 'unsubscribe').status).toBe('failure');
    expect(row(html('<a href="{{preferences_url}}">Choose</a>'), 'unsubscribe', { kind: 'service' }).status).toBe('pass');
    expect(row(html(''), 'unsubscribe', { kind: 'service' }).status).toBe('failure');
    expect(row(html(''), 'unsubscribe', { kind: 'transactional' }).status).toBe('pass');
  });

  it('asks a confirmation for its link, in both parts (EM-464)', () => {
    expect(row({ en: good() }, 'links', { kind: 'confirmation' }).status).toBe('failure');
    const button = { type: 'button', label: 'Confirm', href: '{{confirm_url}}' };
    expect(row({ en: good({ blocks: [button] }) }, 'links', { kind: 'confirmation' }).status).toBe('pass');
    expect(row({ en: good({ blocks: [button], plainText: 'Confirm in your browser' }) }, 'links', { kind: 'confirmation' }).status).toBe('failure');
  });

  it('says who receives the default language (EM-451, EM-452)', () => {
    const content = { en: good(), fr: good(), de: good({ subject: '' }) };
    const found = row(content, 'languages', { readers: { en: 10, 'fr-CA': 5, de: 3, ja: 1, no: 0 } });
    expect(found.findings.map((one) => one.message)).toEqual([
      'The de edition has no subject, so it is not sent. Its readers receive the en one.',
      '3 people read de, which has no complete edition: they receive the en one.',
      '1 person reads ja, which has no complete edition: they receive the en one.',
    ]);
    expect(check(content).sendable).toBe(true);
    expect(Object.keys(check(content).templates)).toEqual(['en', 'fr']);
    expect(row({ fr: good() }, 'languages').status).toBe('failure');
  });

  it('checks every edition, and says which', () => {
    expect(row({ en: good(), fr: good({ blocks: [{ type: 'text', text: '{{nope}}' }] }) }, 'tags').findings).toEqual([expect.objectContaining({ language: 'fr', path: 'blocks.0.text', line: 1, column: 3 })]);
  });

  it("finds nothing wrong with Inlet's own confirmation message, in any language", () => {
    const result = check(confirmationContent(), { kind: 'confirmation' });
    expect(result.checks.flatMap((one) => one.findings).filter((one) => !one.message.startsWith('There is no preheader'))).toEqual([]);
    expect(Object.keys(result.templates)).toHaveLength(18);
  });
});

describe('EM-617: the two versions of a test', () => {
  const variants = (a: Content, b: Content, over: Partial<ContentCheckOptions> = {}, senderNameB?: string) => checkVariants(a, { b, senderNameB }, options(over));
  const found = (result: ReturnType<typeof variants>) => result.checks.flatMap(({ check: name, findings }) => findings.map((one) => [name, one.status, one.variant ?? '', one.language, one.message]));

  it('names a language that one of them lacks, with its readers, who receive the other', () => {
    const result = variants({ en: good(), fr: good() }, { en: good(), de: good(), es: good({ subject: '' }) }, { readers: { en: 40, 'fr-CA': 2, fr: 10, de: 1, it: 3 } });
    expect(found(result)).toEqual([
      ['languages', 'warning', '', 'it', '3 people read it, which has no complete edition: they receive the en one.'],
      ['languages', 'warning', '', 'fr', 'Version B is not written in fr: 12 people receive version A and take no part in the test.'],
      ['languages', 'warning', '', 'de', 'Version A is not written in de: 1 person receives version B and takes no part in the test.'],
      ['languages', 'warning', 'b', 'es', 'The es edition has no subject, so it is not sent. Its readers receive the en one.'],
    ]);
    expect([result.sendable, Object.keys(result.templates.a), Object.keys(result.templates.b)]).toEqual([true, ['en', 'fr'], ['en', 'de']]);
    // Without an audience nobody is counted, and B alone may lack the default language.
    expect(found(variants({ en: good(), fr: good() }, { fr: good() }))).toEqual([['languages', 'warning', '', 'en', 'Version B is not written in en: its readers receive version A and take no part in the test.']]);
    expect(variants({ fr: good() }, { en: good(), fr: good() }).sendable).toBe(false);
  });

  it('refuses a version B that is not written, that nobody could be compared on, or without the name it is about', () => {
    expect(found(variants({ en: good() }, {})).filter(([, status]) => status === 'failure')).toEqual([['languages', 'failure', 'b', 'en', 'Version B is not written. Write what differs from version A, in one language at least.']]);
    expect(variants({ en: good() }, { fr: good() }).sendable).toBe(false);
    expect(found(variants({ en: good() }, { en: good() }, {}, ' '))).toEqual([['subject', 'failure', 'b', 'en', 'Version B has no sender name. Write the one to compare.']]);
  });

  it('says once what is wrong with both, and of B what is wrong with B', () => {
    const bad = good({ preheader: '' });
    expect(found(variants({ en: bad }, { en: { ...bad, subject: 'WINTER TIDES' } })).map(([name, , variant, , message]) => [name, variant, (message as string).slice(0, 22)])).toEqual([['subject', '', 'There is no preheader:'], ['subject', 'b', 'The subject is all cap']]);
  });
});
