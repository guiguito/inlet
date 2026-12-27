import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { describe, expect, it } from 'vitest';
import { contrastRatio } from '@inlet/shared';
import { alreadySubscribedEdition, compileContent, editionSchema, markdownToBlocks, renderArticle, renderForWeb, renderTemplate, RENDERER_VERSION, type Block, type TemplateValues } from '@inlet/shared/email';
import { articleOf } from '../../../../packages/shared/src/email/web.js';
import { brand, compile, context, edition, LINKS, problems, render, sender, text } from './email-fixtures.js';

/** Every element of a message as a browser sees it. */
function elements(html: string): Tree.Element[] {
  const out: Tree.Element[] = [];
  const walk = (node: Tree.ParentNode) => node.childNodes.forEach((child) => { if ('tagName' in child) { out.push(child); walk(child); } });
  walk(parse(html));
  return out;
}
const attr = (element: Tree.Element, name: string) => element.attrs.find((one) => one.name === name)?.value;
const hrefs = (html: string) => elements(html).filter((one) => one.tagName === 'a').map((one) => attr(one, 'href'));
const textOf = (node: Tree.Node): string => ('value' in node ? node.value : 'childNodes' in node ? node.childNodes.map(textOf).join('') : '');

const HOSTILE = {
  markup: '<img src=x onerror=alert(1)>',
  tag: '{{attr.plan}}',
  header: 'Ada\r\nBcc: victim@example.com',
  quote: '" onmouseover="alert(1)',
  markdown: '**bold** [x](https://evil.example)',
};

describe('EM-411: a value lands as the characters it is', () => {
  const everywhere = edition({
    subject: 'Hello {{first_name}}',
    preheader: 'For {{first_name}}',
    blocks: [
      { type: 'text', text: 'Dear {{first_name}}, [open](https://a.example/?n={{first_name}}&k=1)' },
      { type: 'image', src: 'https://a.example/{{first_name}}.png', alt: 'Portrait of {{first_name}}' },
      { type: 'button', label: 'Go, {{first_name}}', href: 'https://a.example/{{first_name}}' },
      { type: 'code', code: '{{first_name}}' },
      { type: 'html', html: '<p title="{{first_name}}">{{first_name}}</p>' },
    ],
  });
  const plainElements = elements(render(everywhere, { first_name: 'Ada', 'attr.plan': 'pro' }).html!).length;

  it.each(Object.entries(HOSTILE))('a first name of %s, in HTML, text, subject and link', (_, value) => {
    const message = render(everywhere, { first_name: value, 'attr.plan': 'pro' });
    const all = elements(message.html!);
    // No element and no attribute came from the value.
    expect(all).toHaveLength(plainElements);
    expect(all.flatMap((one) => one.attrs).filter((one) => one.name.startsWith('on'))).toEqual([]);
    expect(textOf(all.find((one) => one.tagName === 'p')!)).toBe(`Dear ${value.replace(/\r\n/g, '\n')}, open`);
    expect(attr(all.find((one) => one.tagName === 'p' && attr(one, 'title') !== undefined)!, 'title')).toBe(value.replace(/\r\n/g, '\n'));
    // In plain text it is itself, and in a link one component of the address.
    expect(message.text).toContain(`Dear ${value}, open`);
    const [link] = hrefs(message.html!);
    expect(new URL(link!).searchParams.get('n')).toBe(value);
    expect(new URL(link!).searchParams.get('k')).toBe('1');
    expect(message.text).toContain(link!);
    // A subject is one line, whatever the value holds.
    expect(message.subject).toBe(`Hello ${value.replace(/[\r\n]+/g, ' ')}`);
    expect(message.preheader).not.toMatch(/[\r\n]/);
    expect(JSON.stringify(message)).not.toContain('Hello pro');
  });

  it('keeps a subject on one line, whoever wrote what is in it', () => {
    const list = 'Tides\r\nBcc: x@evil.example\u0085\u001b';
    expect(render(alreadySubscribedEdition('en', list), {}, { kind: 'service' }).subject).toBe('You are already subscribed to Tides Bcc: x@evil.example');
    expect(render(edition({ subject: 'a\u000bb {{first_name | "c\u0085d"}}' })).subject).toBe('a b c d');
  });

  it('does not read a value again, in a fallback either', () => {
    expect(render(text('{{first_name | "{{email}} {% if tag %}"}}'), { email: 'a@b.example' }).text).toContain('{{email}} {% if tag %}');
  });
});

describe('EM-408: addresses', () => {
  const button = edition({ blocks: [{ type: 'button', label: 'Reset', href: '{{value.reset_url}}' }] });

  it('opens the intended address with three parameters, one a merge tag', () => {
    const [link] = hrefs(render(text('[x](https://a.example/p?a=1&email={{email}}&tags[]=b%20c)'), { email: 'a+b&c@d.example' }).html!);
    expect(link).toBe('https://a.example/p?a=1&email=a%2Bb%26c%40d.example&tags[]=b%20c');
  });

  it('takes a whole https address as a value', () => {
    const message = render(button, { 'value.reset_url': 'https://a.example/r?t=1&u=2' });
    expect(hrefs(message.html!)[0]).toBe('https://a.example/r?t=1&u=2');
    expect(message.text).toContain('Reset: https://a.example/r?t=1&u=2');
  });

  it.each(['javascript:alert(1)', 'http://a.example/r', '', 'java\nscript:alert(1)', 'https://', '//a.example', 'https://a.example/ x', 'data:text/html,x'])('refuses %j in a transactional message', (value) => {
    const result = renderTemplate(compile(button), { 'value.reset_url': value });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems).toEqual([expect.objectContaining({ code: 'address_refused', path: 'value.reset_url' })]);
  });

  it('leaves the link out as text in any other message', () => {
    const value = edition({ blocks: [{ type: 'text', text: 'See [the page]({{attr.page}}).' }] });
    const message = render(value, { 'attr.page': 'javascript:alert(1)' }, { kind: 'marketing' });
    const anchor = elements(message.html!).find((one) => textOf(one) === 'the page' && one.tagName === 'a')!;
    expect(attr(anchor, 'href')).toBeUndefined();
    expect(message.html).not.toContain('javascript');
    expect(message.text).toContain('See the page.');
  });

  it('never sends a message without the links its stream requires', () => {
    const result = renderTemplate(compile(text('x'), { kind: 'marketing' }), { list_name: 'Weekly', preferences_url: 'https://a.example' });
    expect(result).toMatchObject({ ok: false, problems: [{ code: 'address_missing', path: 'unsubscribe_url' }] });
  });

  it.each([
    ['www.example.com', 'link_scheme'], ['javascript:alert(1)', 'link_scheme'], ['ftp://a.example', 'link_scheme'], ['https://', 'link_scheme'],
    // A browser reads this \ as /, and an encoded one as a part of the name before the @.
    ['https://a.example\\@evil.example', 'link_scheme'],
    ['https://{{attr.host}}/x', 'link_tag'], ['https://a.example{{attr.host}}', 'link_tag'], ['{{value.base}}/x', 'link_tag'], ['https://a.example/?u={{preferences_url}}', 'tag_not_available'], ['', 'link_scheme'],
  ])('refuses the address %j', (href, code) => {
    expect(problems(edition({ blocks: [{ type: 'button', label: 'x', href }] }))).toEqual([expect.objectContaining({ code, path: expect.stringMatching(/^blocks\.0\.href$/) })]);
  });

  it('keeps an international name, and encodes what an address cannot hold', () => {
    const [link] = hrefs(render(text('[x](<https://münchen.example/straße?q=a b"c>)')).html!);
    expect(link).toBe('https://xn--mnchen-3ya.example/stra%C3%9Fe?q=a%20b%22c');
  });

  it('writes to a mailbox and calls a number', () => {
    const message = render(text('[w](mailto:{{email}}?subject={{first_name}}) [c](tel:{{attr.phone}})'), { email: 'a@b.example', first_name: 'A&cc=x', 'attr.phone': '+33 1;x' });
    expect(hrefs(message.html!)).toEqual(['mailto:a@b.example?subject=A%26cc%3Dx', 'tel:+33%201%3Bx']);
  });
});

describe('EM-252: links a sending can track', () => {
  const body = edition({
    blocks: [
      { type: 'text', text: '[one](https://a.example/1) [mail](mailto:a@b.example) [me](https://a.example/?e={{email}}) [quiet](https://a.example/q){untracked}' },
      { type: 'button', label: 'Two', href: 'https://a.example/2' },
      { type: 'button', label: 'Leave', href: '{{unsubscribe_url}}' },
    ],
  });

  it('knows each by its position, and which may be replaced', () => {
    expect(compile(body, { kind: 'marketing' }).links).toEqual([
      { address: 'https://a.example/1', trackable: true }, { address: 'mailto:a@b.example', trackable: false }, { address: 'https://a.example/?e={{email}}', trackable: false },
      { address: 'https://a.example/q', trackable: false }, { address: 'https://a.example/2', trackable: true }, { address: '{{unsubscribe_url}}', trackable: false },
    ]);
  });

  it('names the address that the link has when it is not replaced, whatever the author typed', () => {
    for (const [typed, held] of [['https://a.example/50%', 'https://a.example/50%25'], ['https://a.example/x\\y', 'https://a.example/x%5Cy'], ['https://a.example/\\{{x}}', 'https://a.example/%7B%7Bx%7D%7D'], ['https://a.example/thrée?q=%C3%A9', 'https://a.example/thr%C3%A9e?q=%C3%A9']] as const) {
      const template = compile(edition({ blocks: [{ type: 'button', label: 'Go', href: typed }] }), { kind: 'marketing' });
      const result = renderTemplate(template, LINKS);
      if (!result.ok) throw new Error('refused');
      expect([hrefs(result.message.html!)[0], template.links[0]!.address], typed).toEqual([held, held]);
    }
  });

  it('replaces those, in both parts, and never the others', () => {
    const trackedLinks = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [index, `https://go.example/c/${index}?a=1&b=2`]));
    const result = renderTemplate(compile(body, { kind: 'marketing' }), { ...LINKS, email: 'a@b.example' }, { trackedLinks });
    if (!result.ok) throw new Error('refused');
    const links = hrefs(result.message.html!);
    expect(links.slice(0, 6)).toEqual([
      'https://go.example/c/0?a=1&b=2', 'mailto:a@b.example', 'https://a.example/?e=a%40b.example', 'https://a.example/q', 'https://go.example/c/4?a=1&b=2', LINKS.unsubscribe_url,
    ]);
    expect(links.slice(6)).toEqual([LINKS.unsubscribe_url, LINKS.preferences_url]);
    expect(result.message.text).toContain('one (https://go.example/c/0?a=1&b=2)');
    expect(result.message.text).not.toContain('go.example/c/5');
  });
});

describe('the compiled template', () => {
  it('is JSON, says what it reads, and carries the version of the renderer', () => {
    const template = compile(edition({
      subject: '{{first_name}}', preheader: '{{company | "you"}}',
      blocks: [{ type: 'condition', branches: [{ if: 'tag == "vip" and attr.plan != "free"', blocks: [{ type: 'text', text: '{{value.order}} {{sender_name}}' }] }] }],
    }));
    expect(template.renderer).toBe(RENDERER_VERSION);
    expect(template.reads).toEqual(['attr.plan', 'company', 'first_name', 'tag', 'value.order']);
    expect(template.withoutFallback).toEqual(['first_name', 'value.order']);
  });

  it('is the same for the same content', () => {
    const value = edition({ blocks: [{ type: 'text', text: '[a](https://a.example) {{first_name}}' }] });
    expect(compile(value)).toEqual(compile(value));
  });

  it('keeps the sender it was compiled with (EM-453)', () => {
    const values: TemplateValues = { sender_name: 'Mallory', postal_address: 'Elsewhere' };
    expect(render(text('{{sender_name}}, {{postal_address}}'), values).text).toContain(`${sender.name}, ${sender.postalAddress}`);
  });
});

describe('text of blocks', () => {
  const body = (value: string, values: TemplateValues = {}) => /<p style="margin:0 0 16px">([^]*?)<\/p>/.exec(render(text(value), values).html!)![1]!.replace(/ (?:style|class)="[^"]*"/g, '');

  it.each([
    ['**a** *b* ~~c~~ `d`', '<strong>a</strong> <em>b</em> <del>c</del> <code>d</code>'],
    ['***a***', '<strong><em>a</em></strong>'],
    ['**a *b* c**', '<strong>a <em>b</em> c</strong>'],
    ['2 * 3 * 4, a ** b', '2 * 3 * 4, a ** b'],
    ['**open', '**open'],
    ['*a **b* c**', '<em>a **b</em> c**'],
    ['\\*a\\* \\[x](y)', '*a* [x](y)'],
    ['`**a** <b>`', '<code>**a** &lt;b&gt;</code>'],
    ['a\nb', 'a<br>\nb'],
    ['[**a** b](https://a.example)', '<a href="https://a.example"><strong>a</strong> b</a>'],
    ['**[a](https://a.example/x_(y))**', '<strong><a href="https://a.example/x_(y)">a</a></strong>'],
    ['<script>x</script>', '&lt;script&gt;x&lt;/script&gt;'],
    ['snake_case_name', 'snake_case_name'],
    ['\\{{first_name}}', '{{first_name}}'],
    ['**{% if first_name %}{{first_name}}{% else %}x{% endif %}**', '<strong>x</strong>'],
    ['{% if first_name %}**a{% else %}b{% endif %}** c', 'b** c'],
  ])('%j', (written, html) => {
    expect(body(written)).toBe(html);
  });

  it('reports a link that is not one', () => {
    expect(problems(text('ab [x](https://a.example "title")'))).toEqual([expect.objectContaining({ code: 'link_syntax', path: 'blocks.0.text', line: 1, column: 4 })]);
  });
});

describe('EM-416: plain text', () => {
  it('reads as the message does', () => {
    const blocks: Block[] = [
      { type: 'heading', level: 1, text: 'Title' },
      { type: 'text', text: 'Hello **you**, https://a.example and [https://a.example](https://a.example).' },
      { type: 'image', src: 'https://a.example/i.png', alt: 'A boat', href: 'https://a.example/boat' },
      { type: 'button', label: 'Go', href: 'https://a.example/go' },
      { type: 'list', ordered: true, items: [{ text: 'one', items: { ordered: false, items: ['in'] } }, { text: 'two' }] },
      { type: 'quote', text: 'a\nb' }, { type: 'divider' }, { type: 'spacer', height: 10 },
      { type: 'html', html: '<table><tr><td>Total</td><td><a href="https://a.example/t">12 &euro;</a></td></tr></table>' },
    ];
    expect(render(edition({ blocks })).text).toBe([
      '# Title', '', 'Hello you, https://a.example and https://a.example.', '', 'A boat (https://a.example/boat)', '', 'Go: https://a.example/go', '',
      '1. one', '   - in', '2. two', '', '> a', '> b', '', '----------', '', 'Total 12 € (https://a.example/t)', '',
      '-- ', `${sender.name}\n${sender.postalAddress}`, '',
    ].join('\n'));
  });

  it('leaves no gap where a condition hides blocks', () => {
    const value = edition({ blocks: [{ type: 'text', text: 'a' }, { type: 'condition', branches: [{ if: 'tag == "x"', blocks: [{ type: 'text', text: 'b' }] }] }, { type: 'text', text: 'c' }] });
    expect(render(value, {}).text).toContain('a\n\nc\n\n');
    expect(render(value, { tag: ['X'] }).text).toContain('a\n\nb\n\nc\n\n');
  });

  it('sends a hand-written part as it is, with the footer its stream requires', () => {
    const value = edition({ blocks: [{ type: 'text', text: 'body' }], plainText: 'Mine,  {{first_name}}\n\n\nEnd' });
    const message = render(value, { first_name: 'Ada' }, { kind: 'marketing' });
    expect(message.text).toContain('Mine,  Ada\n\n\nEnd\n\n-- \n');
    expect(message.text).toContain(`Unsubscribe: ${LINKS.unsubscribe_url}`);
  });

  it('is all there is in the text format, where addresses are links too', () => {
    const value = edition({ format: 'text', text: 'Hi {{first_name}}. Open https://a.example/?e={{email}}&x=1. (https://a.example/b)' });
    const template = compile(value, { kind: 'marketing' });
    expect(template.html).toBeNull();
    expect(template.links).toEqual([{ address: 'https://a.example/?e={{email}}&x=1', trackable: false }, { address: 'https://a.example/b', trackable: true }]);
    expect(render(value, { first_name: 'A', email: 'a&b@c.example' }, { kind: 'marketing' }).text).toContain('Hi A. Open https://a.example/?e=a%26b%40c.example&x=1. (https://a.example/b)');
  });
});

describe('EM-404, Email PRD section 11: layout', () => {
  const full = edition({
    subject: 'A & B', preheader: 'Before',
    blocks: [
      { type: 'heading', level: 2, text: 'H' }, { type: 'image', src: 'https://a.example/i.png', alt: 'I' }, { type: 'button', label: 'Go', href: 'https://a.example' },
      { type: 'columns', left: [{ type: 'text', text: 'l' }], right: [{ type: 'callout', blocks: [{ type: 'text', text: 'r [k](https://a.example)' }] }] },
      { type: 'list', ordered: false, items: [{ text: 'i' }] }, { type: 'quote', text: 'q' }, { type: 'code', code: 'c' }, { type: 'divider' },
      { type: 'hero', title: 'T', text: 'x', image: { src: 'https://a.example/h.png', alt: 'H' }, button: { label: 'B', href: 'https://a.example' } },
    ],
  });

  it('declares its language and direction, its title, and marks layout tables', () => {
    for (const [language, dir] of [['fr-CA', 'ltr'], ['ar', 'rtl'], ['he', 'rtl']] as const) {
      const all = elements(render(full, {}, { language, kind: 'marketing' }).html!);
      const html = all.find((one) => one.tagName === 'html')!;
      expect([attr(html, 'lang'), attr(html, 'dir')]).toEqual([language, dir]);
      expect(textOf(all.find((one) => one.tagName === 'title')!)).toBe('A & B');
      expect(all.filter((one) => one.tagName === 'table' && attr(one, 'role') !== 'presentation')).toEqual([]);
      expect(all.filter((one) => one.tagName === 'img' && attr(one, 'alt') === undefined)).toEqual([]);
    }
  });

  it('is well-formed: every element it opens, it closes', () => {
    const html = render(full, {}, { kind: 'marketing' }).html!.replace(/<!--[^]*?-->/g, '');
    const stack: string[] = [];
    for (const [, close, name] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)\b[^>]*>/g)) {
      if (['meta', 'img', 'br', 'hr'].includes(name!)) continue;
      if (!close) stack.push(name!);
      else expect(stack.pop()).toBe(name);
    }
    expect(stack).toEqual([]);
  });

  it('carries a hidden preheader, dark styles, and a width Outlook reads', () => {
    const { html } = render(full);
    expect(html).toMatch(/<div style="display:none[^>]*>Before/);
    expect(html).toContain('@media (prefers-color-scheme:dark)');
    expect(html).toContain('max-width:600px');
    expect(html).toMatch(/\[if mso\]><table role="presentation" width="600"/);
  });

  it('breaks a word wider than the message, such as an address written out, in place of widening the message', () => {
    const { html } = render(full, {}, { kind: 'marketing' });
    // A table grows with what cannot be broken, past the width of a phone. The rule is inherited from the two cells that hold every text.
    expect(html!.match(/<td class="i-(?:sf i-pd|mu)"[^>]*;word-break:break-word">/g)).toHaveLength(2);
  });

  it('keeps every text legible, whatever the brand', () => {
    for (const accent of ['#FFFF00', '#C2410C', '#777777', '#000000', '#FFFFFF']) {
      for (const surface of ['#FFFFFF', '#000000', '#808080']) {
        const colors = { accent, background: surface, surface, text: '#7F7F7F' };
        const { html } = render(full, {}, { kind: 'marketing', brand: { ...brand, light: colors, dark: colors } });
        const styles = elements(html!).map((one) => ({ one, style: attr(one, 'style') ?? '' }));
        const walk = (node: Tree.Element, on: string, color: string): void => {
          const style = attr(node, 'style') ?? '';
          const background = /background-color:(#\w{6})/.exec(style)?.[1] ?? on;
          const own = /(?:^|;)color:(#\w{6})/.exec(style)?.[1] ?? color;
          if (node.childNodes.some((child) => 'value' in child && child.value.trim() !== '') && !style.includes('display:none')) expect(contrastRatio(own, background), `${accent} on ${surface}: ${node.tagName} ${own} on ${background}`).toBeGreaterThanOrEqual(4.5);
          node.childNodes.forEach((child) => { if ('tagName' in child) walk(child, background, own); });
        };
        walk(styles.find(({ one }) => one.tagName === 'body')!.one, surface, '#000000');
      }
    }
  });

  it('gives columns the whole width of a phone, one under the other', () => {
    const { html } = render(full);
    expect(html).toMatch(/@media \(max-width:480px\)\{[^@]*\.i-co\{max-width:100%!important\}/);
    expect(elements(html!).filter((one) => attr(one, 'class') === 'i-co')).toHaveLength(2);
  });

  it('never enlarges an image it knows the size of', () => {
    const { html } = render(full, {}, { images: { 'https://a.example/i.png': { width: 200, height: 100 } } });
    expect(html).toContain('alt="I" width="200"');
    expect(html).toContain('alt="H" width="536"');
  });
});

describe('the footer', () => {
  const footed = (kind: 'transactional' | 'service' | 'marketing' | 'confirmation', over = {}) => render(text('x'), {}, { kind, ...over });

  it('is as each stream requires (EM-040, EM-077)', () => {
    const marketing = footed('marketing');
    expect(hrefs(marketing.html!)).toEqual([LINKS.unsubscribe_url, LINKS.preferences_url]);
    expect(marketing.text).toContain('because you subscribed to Weekly.');
    expect(hrefs(footed('service').html!)).toEqual([LINKS.preferences_url]);
    for (const kind of ['transactional', 'confirmation'] as const) {
      const message = footed(kind, { brand: { ...brand, footerText: { en: 'Buy more' }, links: [{ kind: 'x', url: 'https://x.example' }] } });
      expect(hrefs(message.html!)).toEqual([]);
      expect(message.text).not.toMatch(/unsubscribe|preferences|Buy more/i);
      expect(message.text).toContain(sender.name);
    }
  });

  it('shows the brand, in the language of the edition', () => {
    const message = footed('marketing', { language: 'fr-CA', brand: { ...brand, sentWithInlet: true, footerText: { fr: 'Le port <b>' }, links: [{ kind: 'website', url: 'https://harbour.example' }, { kind: 'github', url: 'https://github.example' }] } });
    expect(message.text).toContain('Le port <b>');
    expect(message.html).toContain('Le port &lt;b&gt;');
    expect(message.text).toContain('Site web: https://harbour.example');
    expect(message.text).toContain('Se désabonner');
    expect(message.text).toContain('Envoyé avec Inlet');
  });
});

describe('EM-407: problems', () => {
  it('stops at a hundred, however many there are', () => {
    const started = performance.now();
    expect(problems(text('{{nope}} '.repeat(50_000)))).toHaveLength(100);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('refuses compiled HTML over 1 MB (EM-409)', () => {
    expect(problems(text('&'.repeat(300_000)))).toEqual([expect.objectContaining({ code: 'html_too_large' })]);
  });

  it.each(['*', '**a', '[', '[a](', '`', '~~', '\\', '[a]', '![', '*a* ', '[a](https://a.example) ', '{{first_name}} '])('compiles a body of %j in time proportional to its length', (unit) => {
    const started = performance.now();
    compileContent(text(unit.repeat(Math.floor(200_000 / unit.length))), context());
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('reads an address, a fence and a subject made of what they may end with', () => {
    const started = performance.now();
    compile(edition({ format: 'text', text: `https://a.example/${'.'.repeat(200_000)}x` }));
    markdownToBlocks(`\`\`\`${' '.repeat(200_000)}x y\n- ${' '.repeat(200_000)}\u2028x\u2028`);
    expect(editionSchema.safeParse({ format: 'text', subject: `a${' '.repeat(200_000)}b`, text: '' }).success).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('compiles or refuses a list of as many items as a body holds, and never breaks on it', () => {
    const item = { type: 'list', ordered: false, items: Array.from({ length: 43_000 }, () => ({ text: '' })) };
    const nested = { type: 'list', ordered: true, items: [{ text: '', items: { ordered: false, items: Array.from({ length: 170_000 }, () => '') } }] };
    for (const list of [item, nested]) expect(problems(edition({ blocks: [list] }))).toEqual([expect.objectContaining({ code: 'html_too_large' })]);
  });

  it('says where a block cannot stand', () => {
    const columns = { type: 'columns', left: [{ type: 'columns', left: [], right: [] }], right: [{ type: 'broken', markdown: ':::x' }] };
    expect(problems(edition({ blocks: [columns] }))).toEqual([
      expect.objectContaining({ code: 'block_place', path: 'blocks.0.left.0' }), expect.objectContaining({ code: 'unknown_block', path: 'blocks.0.right.0' }),
    ]);
  });
});

describe('what values may add to a message', () => {
  it.each([
    ['a text', '{{value.a}}', 'x'.repeat(10_000)],
    ['a part of an address, nine times longer once encoded', '[l](https://a.example/{{value.a}})', '\u20AC'.repeat(1_200)],
    ['a whole address', '[l]({{value.a}})', `https://a.example/${'x'.repeat(10_000)}`],
  ])('is bounded for %s repeated thousands of times', (_, source, value) => {
    const template = compile(edition({ subject: 's', blocks: [{ type: 'text', text: `${source} `.repeat(4_000) }] }));
    const result = renderTemplate(template, { 'value.a': value });
    expect(result).toMatchObject({ ok: false, problems: [{ code: 'html_too_large', path: 'value.a' }] });
    expect(renderTemplate(template, { 'value.a': 'https://a.example/' }).ok).toBe(true);
  });
});

describe('speed', () => {
  it('renders well over 300 messages a second on one core', () => {
    const template = compile(edition({
      subject: 'Hello {{first_name}}',
      blocks: Array.from({ length: 20 }, (_, index) => [
        { type: 'text', text: `Paragraph ${index} for {{first_name | "you"}} of {{company}}, **at length**. [Read](https://a.example/${index}?e={{email}}) ${'word '.repeat(60)}` },
        { type: 'condition', branches: [{ if: 'attr.plan in ["pro", "team"] and tag == "vip"', blocks: [{ type: 'button', label: 'Go', href: `https://a.example/${index}` }] }] },
      ]).flat(),
    }), { kind: 'marketing' });
    const count = 2_000;
    const started = performance.now();
    let bytes = 0;
    for (let index = 0; index < count; index += 1) {
      const result = renderTemplate(template, { ...LINKS, first_name: `Ada ${index}`, company: 'A & B', email: `a${index}@b.example`, 'attr.plan': 'pro', tag: ['vip'] }, { trackedLinks: { 1: 'https://go.example/c/1' } });
      if (result.ok) bytes += result.message.html!.length;
    }
    const rate = Math.round(count / ((performance.now() - started) / 1_000));
    console.log(`email rendering: ${rate} messages/s of ${Math.round(bytes / count / 1_000)} KB on one core`);
    expect(rate).toBeGreaterThan(1_000);
  });
});

describe('EM-606: parameters of links', () => {
  const linkParams = { utm_source: 'inlet', utm_medium: 'email', utm_campaign: 'spring' };
  const UTM = 'utm_source=inlet&utm_medium=email&utm_campaign=spring';
  const utm = UTM.replaceAll('&', '&amp;');

  it('link parameters in HTML, text and Markdown links, not in `{untracked}` ones', () => {
    const { blocks } = markdownToBlocks('[a](https://a.example/?x=1#top) [b](https://a.example/b){untracked} [c](https://a.example/{{first_name}}?n={{first_name | "you?#"}}#z) [d](https://a.example/?utm_source=own) [e](mailto:a@a.example) [f]({{unsubscribe_url}})\n\n[CTA: Go -> https://a.example/go]\n\n:::html\n<a href="https://a.example/raw?x=1&amp;y=2">r</a> <a data-untracked href="https://a.example/quiet">q</a>\n:::');
    const value = edition({ blocks });
    const { html, text } = render(value, { first_name: 'Ada' }, { kind: 'marketing', linkParams });
    for (const [address, params] of [
      [`https://a.example/?x=1&${UTM}#top`, true], ['https://a.example/b', false], [`https://a.example/Ada?n=Ada&${UTM}#z`, true], ['https://a.example/?utm_source=own', false],
      [`https://a.example/go?${UTM}`, true], [`https://a.example/raw?x=1&y=2&${UTM}`, true], ['https://a.example/quiet', false],
    ] as const) {
      expect(hrefs(html!), address).toContain(address);
      expect(text, address).toContain(address);
      expect(address.includes(UTM)).toBe(params);
    }
    expect(hrefs(html!)).toEqual(expect.arrayContaining(['mailto:a@a.example', LINKS.unsubscribe_url]));
    // A tracked address leads where the message would have.
    expect(compile(value, { kind: 'marketing', linkParams }).links.filter((one) => one.trackable).map((one) => one.address)).toEqual([
      `https://a.example/?x=1&${UTM}#top`, 'https://a.example/?utm_source=own', `https://a.example/go?${UTM}`, `https://a.example/raw?x=1&y=2&${UTM}`,
    ]);
  });

  it('in the html and text formats, and in a plain part written by hand', () => {
    const value = edition({ format: 'html', html: `<a href='https://a.example/it"s?x=1&y=2'>a</a> <img src="https://a.example/i.png" alt=""> <a href="https://a.example/it's#z">b</a>`, plainText: 'See https://a.example/p.' });
    const { html, text } = render(value, {}, { linkParams });
    expect(hrefs(html!)).toEqual([`https://a.example/it"s?x=1&y=2&${UTM}`, `https://a.example/it's?${UTM}#z`]);
    expect(html).toContain('src="https://a.example/i.png"');
    expect(html).toContain(utm);
    expect(text).toBe(`See https://a.example/p?${UTM}.`);
    expect(render(edition({ format: 'text', text: '(https://a.example/{{first_name}})' }), { first_name: 'A' }, { linkParams }).text).toContain(`(https://a.example/A?${UTM})`);
  });

  it('changes nothing without them', () => {
    expect(compile(text('[a](https://a.example)'), { linkParams: undefined })).toEqual(compile(text('[a](https://a.example)')));
  });
});

describe('EM-469: a message as a page', () => {
  const web = (value: Parameters<typeof compile>[0], listName?: string, over = {}) => {
    const result = renderForWeb(compile(value, { kind: 'marketing', ...over }), listName);
    if (!result.ok) throw new Error(JSON.stringify(result.problems));
    return result.message;
  };

  it('view in browser shows no name, no condition and no link of the reader’s', () => {
    const { blocks } = markdownToBlocks([
      'Hello {{first_name | "you"}}{{last_name}} of {{list_name}}, from {{sender_name}}.',
      '{% if tag == "vip" %}For VIP{% else %}For all{% endif %} {% if attr.plan != "pro" %}Upgrade{% endif %} {% if not list == "beta" %}Join{% else %}Joined{% endif %} {% if attr.a %}A{% elif sender_name == "Harbour Notes" %}Ours{% endif %}',
      'Read [**on** the web]({{web_version_url}}) or [the site](https://a.example) and [mine]({{attr.url}}). {{preferences_url}}',
      '[CTA: Leave -> {{unsubscribe_url}}]',
    ].join('\n\n'));
    const { subject, preheader, html, text } = web(edition({ subject: '{{first_name}} news', preheader: 'For {{email}}', blocks }), 'Weekly');
    expect([subject, preheader]).toEqual(['news', 'For']);
    const shown = textOf(parse(html!));
    for (const part of [shown, text]) {
      for (const one of ['Hello you of Weekly, from Harbour Notes.', 'For all', 'Joined', 'Ours', 'the site', 'mine', '1 Quay Street']) expect(part).toContain(one);
      for (const one of ['For VIP', 'Upgrade', 'Join ', 'You receive this email', 'Unsubscribe', 'Email preferences']) expect(part).not.toContain(one);
      expect(part).not.toMatch(/[\uFDD0\uFDD1]/);
    }
    expect(shown).not.toMatch(/on the web|Leave/);
    expect(hrefs(html!).filter((one) => one !== undefined)).toEqual(['https://a.example']);
    expect(html).toMatch(/<\/body>\n<\/html>\n$/);
  });

  it('keeps the rest of a document of the team’s own, however its links are written', () => {
    const { html, text } = web(edition({ format: 'html', html: '<body><p>1 <A class="x>y" HREF=\'{{unsubscribe_url}}\' title=t>gone <b>too</b></A > 2 <a href="https://a.example">kept</a> <map><area href="{{preferences_url}}" alt=""></map> 3 <a href="{{web_version_url}}">never closed {{postal_address}}</p></body>' }));
    expect(html).toMatch(/^<body><p>1  2 <a {2,}href="https:\/\/a\.example">kept<\/a> <map><area {2,}alt=""><\/map> 3 <a {2,}>never closed 1 Quay Street/);
    expect(html).toMatch(/<\/p><\/body>$/);
    expect(`${html}${text}`).not.toMatch(/[\uFDD0\uFDD1]/);
  });

  it('keeps a picture that stands in a link of one recipient, without the link', () => {
    const { html } = web(edition({ format: 'html', html: '<p><a href="{{web_version_url}}">See <b>it</b> <img src="https://a.example/hero.png" alt="The \'quay\'"> here</a> after</p>' }));
    expect(html!.replace(/ {2,}/g, ' ')).toBe('<p><img src="https://a.example/hero.png" alt="The \'quay\'"> after</p>');
    const block = web(edition({ blocks: markdownToBlocks('[CTA: Leave -> {{unsubscribe_url}}]').blocks.concat({ type: 'image', src: 'https://a.example/b.png', alt: 'Boats', href: '{{web_version_url}}' }) }));
    expect(elements(block.html!).filter((one) => one.tagName === 'img').map((one) => attr(one, 'src'))).toEqual(['https://a.example/b.png']);
    expect(hrefs(block.html!).filter(Boolean)).toEqual([]);
    expect(block.text).toContain('Boats');
  });

  it('takes no anchor for one that stands inside an attribute, a style, a title or a comment', () => {
    const kept = [
      '<img alt="<a x" src="https://a.example/1.png">', '<p title="</a>">one</p>', '<!-- <a href="https://a.example"> </a> -->', '<b title=\'a > "</a>"\'>two</b>',
    ];
    const { html } = web(edition({ format: 'html', html: `<title><a></title><style>a{content:"</a>"}</style>${kept.join('')}<a title="</a>" href="{{unsubscribe_url}}">gone <i title="</a>">too</i></a>${kept.join('')}` }));
    expect(html!.replace(/ {2,}/g, ' ')).toBe(`<title>&lt;a></title><style>a{content:"</a>"}</style>${kept.join('')}${kept.join('')}`);
  });

  it('in the text format, without the lines of the footer that are for its reader', () => {
    const { html, text } = web(edition({ format: 'text', text: 'Hello {{first_name | "you"}}' }), 'Weekly');
    expect(html).toBeNull();
    expect(text).toBe('Hello you\n\n-- \nHarbour Notes\n1 Quay Street\n56000 Vannes\n');
  });

  it.each(['[a]({{web_version_url}}) ', '{{unsubscribe_url}} {{list_name}} ', '[{{web_version_url}}](https://a.example)'])('takes time proportional to the length of a body of "%s"', (one) => {
    const template = compile(text(one.repeat(8_000)), { kind: 'marketing' });
    const before = performance.now();
    expect(renderForWeb(template, 'Weekly').ok).toBe(true);
    expect(performance.now() - before).toBeLessThan(1_000);
  });
});

describe('EM-468, EM-469: an issue as an article', () => {
  const article = (value: Parameters<typeof compile>[0]) => {
    const compiled = compileContent(edition(value), context({ kind: 'marketing' }));
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.problems));
    return renderArticle(compiled, 'Weekly');
  };

  it('is the body alone: no layout, no footer, no second title, and nothing of one reader', () => {
    const { blocks } = markdownToBlocks('# Tides\n\nHello {{first_name | "you"}}. {% if tag == "vip" %}For VIP{% else %}For all{% endif %}\n\n[CTA: Leave -> {{unsubscribe_url}}]\n\n[CTA: Read -> https://a.example/{{first_name}}]');
    const { subject, description, html, text } = article({ subject: '{{first_name}} news', preheader: 'The {{company}} sea', blocks });
    expect([subject, description]).toEqual(['news', 'The  sea']);
    expect(html).toMatch(/^<h2 style="[^"]+">Tides<\/h2>\n<p/);
    expect(html).toContain('href="https://a.example/"');
    for (const part of [html, text]) {
      expect(part).toContain('Hello you. For all');
      expect(part).not.toMatch(/Leave|VIP|Harbour Notes|Quay Street|<!|\{|[\uFDD0\uFDD1]/);
    }
  });

  it('of a document of the team’s own keeps the words, the pictures and the links, and nothing that would lay out the page', () => {
    const { html } = article({ format: 'html', html: `<!doctype html><html><head><title>T</title><style>body{display:none}</style></head><body style="background:#000">
<div style="display:none">Preheader</div><!--[if mso]><p>Outlook</p><![endif]--><table class="x" id="reader"><tr><td style="position:fixed" width="600"><h1>Tides &amp; &lt;boats&gt;</h1><p>One<p dir="rtl">Two</td></tr></table>
<img src="https://a.example/p.gif" width="1" height="1" alt=""><img src="https://a.example/&quot;q.png" alt="A &quot;b&quot;" width="300"></section><a href="{{unsubscribe_url}}" href="javascript:alert(1)">Leave</a><a href="https://a.example/?a=1&amp;b=2" class="b">Go</a>` });
    expect(html.replace(/\n/g, '')).toBe('<table><tr><td><h2>Tides &amp; &lt;boats&gt;</h2><p>One</p><p dir="rtl">Two</p></td></tr></table><img src="https://a.example/&quot;q.png" alt="A &quot;b&quot;" width="300"><a href="https://a.example/?a=1&amp;b=2">Go</a>');
  });

  const HIDE = 'style="display:none"';
  const words = (body: string, doctype = '<!doctype html>') => article({ format: 'html', html: `${doctype}${body}` }).text;

  it.each([
    ['a paragraph by the next one', `<p ${HIDE}>pre<p>Visible one</p><p>Visible two</p>`],
    ['a paragraph by a block', `<p ${HIDE}>pre<div>Visible one</div><p>Visible two</p>`],
    ['a paragraph by a heading, a list and a rule', `<p ${HIDE}>pre<h2>Visible</h2>one<p ${HIDE}>pre<ul><li>Visible</ul><p ${HIDE}>pre<hr>two`],
    ['a paragraph by a table, where there is a doctype', `<p ${HIDE}>pre<table><tr><td>Visible one Visible two</table>`],
    ['a paragraph by the end of its parent', `<div><p ${HIDE}>pre</div>Visible one Visible two`],
    ['a cell by the next one', `<table><tr><td ${HIDE}>pre<td>Visible one<th ${HIDE}>pre<td>Visible two</table>`],
    ['a cell by the next row and by the end of its table', `<table><tr><td ${HIDE}>pre<tr><td>Visible one<tr><td ${HIDE}>pre</table>Visible two`],
    ['a row by the next one and by the next part', `<table><tbody><tr ${HIDE}><td>pre<tr><td>Visible one<tr ${HIDE}><td>pre<tfoot><tr><td>Visible two</table>`],
    ['an item by the next one and by the end of its list', `<ul><li ${HIDE}>pre<li>Visible one<li ${HIDE}>pre</ul>Visible two`],
    ['a term by its description', `<dl><dt ${HIDE}>pre<dd>Visible one</dl>Visible two`],
    ['a span by the end of its paragraph', `<p><span ${HIDE}>pre</p><p>Visible one Visible two</p>`],
    ['a bold word by its own end, across a paragraph', `<b ${HIDE}><p>pre</b>Visible one</p>Visible two`],
    ['a head by the first element of the body', '<html><head><title>pre</title><p>Visible one Visible two</p></html>'],
    ['what stands in a cell by the end of the cell', `<table><tr><td><b ${HIDE}>pre</td><td>Visible one</td></tr></table>Visible two`],
  ])('ends what is hidden where HTML does: %s', (_, body) => {
    expect(words(body)).toMatch(/^Visible one Visible two$/);
  });

  it.each([
    ['the same element inside', `<div ${HIDE}>pre<div>SECRET</div>SECRET</div>`],
    ['a paragraph inside', `<div ${HIDE}><p>pre<p>SECRET</p>SECRET</div>`],
    ['a list inside an item', `<ul><li ${HIDE}>pre<ul><li>SECRET<li>SECRET</ul>SECRET</li></ul>`],
    ['a table inside a cell', `<table><tr><td ${HIDE}>pre<table><tr><td>SECRET<td>SECRET<tr><td>SECRET</table>SECRET</td></tr></table>`],
    ['hidden in hidden', `<div ${HIDE}><p ${HIDE}>pre<p>SECRET</div>`],
    ['the end of a paragraph outside a cell', `<p><table><tr><td ${HIDE}>pre</p>SECRET</td></tr></table>`],
    ['the end of an item outside a list', `<ul><li>x<ul ${HIDE}><p>pre</p></li>SECRET</ul></ul>`.replace('x', '')],
    ['the end of a bold word around it', `<b><div ${HIDE}>pre</b>SECRET</div>`],
    ['the end of a span around it', `<span><div ${HIDE}>pre</span>SECRET</div></span>`],
    ['a bold word that goes on in the next paragraph', `<p><b ${HIDE}>pre</p><p>SECRET</b></p>`],
    ['a paragraph around a table, without a doctype', `<p ${HIDE}>pre<table><tr><td>SECRET</table>SECRET</p>`],
    ['a bold word in a hidden one, across an item', `<ul><li><b ${HIDE}>pre<b></li></b><li>SECRET</b></ul>`],
    ['what a row ends, and an end tag of it after', `<table><tr><td>${''}</td></tr><div ${HIDE}><tr><td><span ${HIDE}>pre</div>SECRET</span></td></tr></table>`],
    ['a link in a paragraph, and a heading in a hidden one', `<p ${HIDE}><a><h2 ${HIDE}>pre<h2>SECRET</h2></h2></a>`],
    ['the attribute that hides', '<div hidden>SECRET</div>'],
    ['elements deeper than anybody writes', `<div ${HIDE}>${'<div>'.repeat(5_000)}${'</div>'.repeat(4_999)}SECRET</div></div>`],
  ])('shows nothing hidden because of it: %s', (_, body) => {
    const { html, text } = article({ format: 'html', html: `${body.includes('<p style="display:none">pre<table>') ? '' : '<!doctype html>'}${body}<p>After</p>` });
    expect(`${html}${text}`).not.toMatch(/SECRET|pre/);
    if (!body.includes('<div><div>')) expect(text).toBe('After');
  });

  it('hides whatever a browser hides, in twenty thousand documents that leave tags out', () => {
    const TAGS = ['p', 'div', 'span', 'b', 'a', 'ul', 'li', 'table', 'tr', 'td', 'th', 'tbody', 'caption', 'colgroup', 'col', 'h2', 'center', 'blockquote', 'dl', 'dt', 'dd'];
    let seed = 7;
    // Mulberry32. The products of a plain one pass what a number holds, and it soon repeats itself.
    const random = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * n);
    };
    const documents = new Set<string>();
    let [shownByBoth, shownByBrowser] = [0, 0];
    for (let run = 0; run < 20_000; run += 1) {
      let words = 0;
      const body = Array.from({ length: 4 + random(30) }, () => {
        const tag = TAGS[random(TAGS.length)]!;
        return [`<${tag}>`, `<${tag} ${HIDE}>`, `</${tag}>`, `w${(words += 1)}. `, `w${(words += 1)}. `][random(5)]!;
      }).join('');
      const html = `${random(2) ? '<!doctype html>' : ''}${body}`;
      documents.add(html);
      const visible = (node: Tree.Node): string => ('tagName' in node && attr(node, 'style') !== undefined ? '' : 'value' in node ? node.value : 'childNodes' in node ? node.childNodes.map(visible).join('') : '');
      const browser = new Set(visible(parse(html)).match(/w\d+/g));
      const own = articleOf(html, false).text.match(/w\d+/g) ?? [];
      expect(own.filter((word) => !browser.has(word)), html).toEqual([]);
      shownByBrowser += browser.size;
      shownByBoth += own.length;
    }
    expect(documents.size).toBeGreaterThan(19_500);
    // What it leaves out beside is of documents that nobody writes.
    expect(shownByBoth / shownByBrowser).toBeGreaterThan(0.9);
  });

  it('leaves out a picture that is there to be counted, whichever way it is made small', () => {
    const pixel = (more: string) => `<img src="https://count.example/p" alt="" ${more}>`;
    const small = ['width="1"', 'style="width:1px;height:1px"', 'style="border:0; HEIGHT : 0 !important"', 'style="max-width:1px"', 'style="width:0.5px"'].map(pixel);
    const kept = ['style="width:100%"', 'style="width:10px;height:12px"', 'style="border-width:1px"', 'style="line-height:1px;width:1.5em"'].map(pixel);
    expect(article({ format: 'html', html: [...small, ...kept].join('') }).html.match(/<img/g)).toHaveLength(kept.length);
  });

  it('has a middle between two blocks, never under a heading, when it is long enough', () => {
    const paragraph = 'word '.repeat(60).trim();
    expect(article({ blocks: [{ type: 'text', text: 'Short.' }, { type: 'text', text: 'Too.' }] }).middle).toBeNull();
    const { html, middle } = article({ blocks: [{ type: 'text', text: paragraph }, { type: 'text', text: paragraph }, { type: 'heading', level: 2, text: 'Then' }, { type: 'text', text: paragraph }, { type: 'text', text: paragraph }] });
    expect(html.slice(middle!)).toMatch(/^\s*<h2/);
    // Rather where a section begins than between a paragraph and its list.
    const listed = article({ blocks: [{ type: 'text', text: paragraph }, { type: 'text', text: paragraph }, { type: 'list', ordered: false, items: [{ text: paragraph }] }, { type: 'heading', level: 2, text: 'Then' }, { type: 'text', text: paragraph }] });
    expect(listed.html.slice(listed.middle!)).toMatch(/^\s*<h2/);
  });

  it('of plain text is its paragraphs, escaped', () => {
    expect(article({ format: 'text', text: 'Hello {{first_name | "you"}} <b>\n\nBye & bye' }).html).toBe('<p class="text">Hello you &lt;b&gt;</p>\n<p class="text">Bye &amp; bye</p>');
  });

  it('takes time proportional to its length, however deep or broken', () => {
    for (const one of ['<div>', '<b>', '</p>', '<div></p>', '<a href="{{unsubscribe_url}}">', '<p>']) {
      const compiled = compileContent(edition({ format: 'html', html: one.repeat(Math.min(100_000, Math.floor(500_000 / one.length))) }), context({ kind: 'marketing' }));
      if (!compiled.ok) throw new Error('refused');
      const before = performance.now();
      renderArticle(compiled);
      expect(performance.now() - before, one).toBeLessThan(1_500);
    }
    // Hidden words that go on, without end.
    const goingOn = `<p><b ${HIDE}>`.replace(HIDE, 'hidden').repeat(18_000);
    for (const [name, html] of [['end tags of nothing', `${goingOn}${'</u>'.repeat(60_000)}`], ['cells', `${goingOn}<table>${'<tr><td>x</td>'.repeat(15_000)}`], ['cells that hold them', `${`<table><tr><td>${'<p><b hidden>'.repeat(100)}`.repeat(300)}${'</td>'.repeat(60_000)}`]] as const) {
      const before = performance.now();
      expect(articleOf(html, false).text, name).toBe('');
      expect(performance.now() - before, name).toBeLessThan(1_500);
    }
  });
});
