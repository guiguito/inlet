import { WORDS_LANGUAGES, wordsFor } from '@inlet/shared/email';
import { replyHtml, replyText } from '@inlet/shared/support-markdown';
import { describe, expect, it } from 'vitest';
import { bodyOf, introduction, openingSubject, subjectOf, threadHeaders } from '../../src/services/support/support-mail.js';

/** What an email of a conversation says (SU-066, SU-081). */

describe('a reply as HTML (SU-081)', () => {
  it('writes every node, and nothing that was typed as HTML', () => {
    expect(replyHtml('Hi **Ana** & _co_,\nsee [this <b>](https://a.example/?a=1&b="2) `<i>`\n\n1. one\n2. two\n\n- x\n\n> said\n> again\n\n```\n<b>\n  a\n```')).toBe(
      '<p>Hi <strong>Ana</strong> &amp; <em>co</em>,<br>see <a href="https://a.example/?a=1&amp;b=&quot;2">this &lt;b&gt;</a> <code>&lt;i&gt;</code></p>' +
        '<ol><li>one</li><li>two</li></ol><ul><li>x</li></ul><blockquote>said<br>again</blockquote><pre>&lt;b&gt;\n  a</pre>',
    );
  });

  it('gives the braces of the content language no meaning', () => {
    const markdown = 'Hi {{name}}, {% if x %}a{% endif %} \\{{y}}';
    const { html, text } = bodyOf(null, [markdown]);
    expect(html).toContain('Hi {{name}}, {% if x %}a{% endif %} {{y}}');
    expect(text).toBe(replyText(markdown));
  });
});

describe('an email of a conversation (SU-066)', () => {
  it('holds the line of the first one, then the replies in their order, and no more', () => {
    const { html, text } = bodyOf('This is about <you>.', ['One', '**Two**']);
    expect(text).toBe('This is about <you>.\n\nOne\n\nTwo');
    expect(html.replace(/^.*<body[^>]*>|<\/body>.*$/gs, '')).toBe('<p dir="auto">This is about &lt;you&gt;.</p><div dir="auto"><p>One</p></div><div dir="auto"><p><strong>Two</strong></p></div>');
    expect(html).not.toMatch(/<img|unsubscribe|https?:/);
  });

  it('answers the subject of who wrote by email, and never shows words typed elsewhere until they have', () => {
    const typed = { subject: 'Cheap pills', publicName: 'Harbour', language: null, continues: null };
    expect(subjectOf({ ...typed, source: 'email', answered: false, wrote: true })).toBe('Re: Cheap pills');
    for (const source of ['app', 'submission', 'backend'] as const) {
      expect(subjectOf({ ...typed, source, answered: false, wrote: true })).toBe('Your message to Harbour');
      expect(subjectOf({ ...typed, source, answered: true, wrote: true })).toBe('Re: Cheap pills');
    }
    // Its words may be of the one it goes on from.
    expect(subjectOf({ ...typed, source: 'email', continues: 'cnv_1', answered: false, wrote: true })).toBe('Your message to Harbour');
    expect(subjectOf({ ...typed, source: 'email', continues: 'cnv_1', answered: true, wrote: true })).toBe('Re: Cheap pills');
    // Who has not written has none.
    expect(subjectOf({ ...typed, source: 'app', answered: false, wrote: false })).toBe('A message from Harbour');
    expect(subjectOf({ ...typed, source: 'team', answered: false, wrote: false })).toBe('Cheap pills');
    // The team wrote it.
    expect(subjectOf({ ...typed, source: 'team', answered: false, wrote: true })).toBe('Cheap pills');
    expect(subjectOf({ ...typed, source: 'team', answered: true, wrote: true })).toBe('Re: Cheap pills');
    expect(subjectOf({ ...typed, subject: 'RE: Pills', source: 'email', answered: true, wrote: true })).toBe('RE: Pills');
    expect(subjectOf({ ...typed, publicName: '{name} $& Co', source: 'app', answered: false, wrote: true })).toBe('Your message to {name} $& Co');
  });

  it('says the subject and the line in every language', () => {
    const said = WORDS_LANGUAGES.map((language) => [subjectOf({ source: 'app', continues: null, subject: 'x', publicName: 'Harbour', language, answered: false, wrote: true }), introduction(language, 'Harbour', true), introduction(language, 'Harbour', false), openingSubject(language, 'Harbour')]);
    expect(new Set(said.map(([subject]) => subject)).size).toBe(WORDS_LANGUAGES.length);
    expect(new Set(said.map(([, line]) => line)).size).toBe(WORDS_LANGUAGES.length);
    for (const at of [2, 3]) expect(new Set(said.map((words) => words[at])).size).toBe(WORDS_LANGUAGES.length);
    for (const one of said) for (const words of one) expect(words).toContain('Harbour');
    expect(Object.keys(wordsFor('fr').words.supportMessage)).toEqual(['subject', 'introduction', 'openingSubject', 'opening']);
    expect(introduction('fr-CA', 'Harbour', true)).toBe(introduction('fr', 'Harbour', true));
    expect(introduction('xx', 'Harbour', true)).toBe(introduction('en', 'Harbour', true));
  });

  it('asks at the foot, under the signature, whether it was solved', () => {
    const { html, text } = bodyOf(null, ['Done', 'Ana'], { question: 'Solved <now>?', link: 'Answer', address: 'https://x.example/s/r/a.b.c' });
    expect(text).toBe('Done\n\nAna\n\nSolved <now>?\nAnswer: https://x.example/s/r/a.b.c');
    expect(html).toContain('Solved &lt;now&gt;?<br><a href="https://x.example/s/r/a.b.c">Answer</a></p></body>');
  });

  it('names the messages it follows, the last one twice, in what a provider takes for a header', () => {
    expect(threadHeaders([])).toEqual([]);
    expect(threadHeaders(['<a@x>', '<b@x>'])).toEqual([{ name: 'In-Reply-To', value: '<b@x>' }, { name: 'References', value: '<a@x> <b@x>' }]);
    // What a stranger wrote is one word between brackets, or is left out.
    expect(threadHeaders(['<a@x>', '<b\r\nBcc: c@x>', '<é@x>', '<a b@x>', 'c@x', `<${'z'.repeat(990)}@x>`])).toEqual([{ name: 'In-Reply-To', value: '<a@x>' }, { name: 'References', value: '<a@x>' }]);
    const many = threadHeaders(Array.from({ length: 200 }, (_, i) => `<message-${i}@mail.example.org>`));
    expect(many[1]!.value.length).toBeLessThanOrEqual(980);
    expect(many[1]!.value).toMatch(/^<message-0@mail.example.org> .* <message-199@mail.example.org>$/);
  });
});
