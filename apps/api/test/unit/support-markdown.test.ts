import { parseReply, replyText, type ReplyInline } from '@inlet/shared/support-markdown';
import { describe, expect, it } from 'vitest';

const text = (value: string): ReplyInline => ({ type: 'text', text: value });
const paragraph = (...children: ReplyInline[]) => ({ type: 'paragraph', children });

describe('the Markdown of a reply (SU-081)', () => {
  it('reads bold and links', () => {
    expect(parseReply('Hi **Ana**, see [this](https://a.example).')).toEqual([
      paragraph(
        text('Hi '),
        { type: 'bold', children: [text('Ana')] },
        text(', see '),
        { type: 'link', href: 'https://a.example', children: [text('this')] },
        text('.'),
      ),
    ]);
  });

  it('reads italic, both marks at once, code and escapes', () => {
    expect(parseReply('*a* _b_ ***c*** `**d**` \\*e\\*')).toEqual([
      paragraph(
        { type: 'italic', children: [text('a')] },
        text(' '),
        { type: 'italic', children: [text('b')] },
        text(' '),
        { type: 'bold', children: [{ type: 'italic', children: [text('c')] }] },
        text(' '),
        { type: 'code', text: '**d**' },
        text(' *e*'),
      ),
    ]);
  });

  it('keeps as text what is not a mark', () => {
    for (const source of ['<b>x</b> {{name}} {% if %}', '2 * 3 * 4', 'snake_case_name', '**open', '[1] and [2]', '# title', '`', '****', '2. second', '```see the logs, please'])
      expect(parseReply(source)).toEqual([paragraph(text(source))]);
  });

  it('reads lists, quotes and fenced code', () => {
    expect(parseReply('1. one\n\n2. two\n   still two\n\n> said\n> again\n```js\n**a**\n\nb\n```')).toEqual([
      { type: 'list', ordered: true, items: [[text('one')], [text('two\nstill two')]] },
      { type: 'quote', children: [text('said\nagain')] },
      { type: 'code', text: '**a**\n\nb' },
    ]);
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    '\u0001javascript:alert(1)',
    'javascript&colon;alert(1)',
    'data:text/html,x',
    'vbscript:x',
    'file:///etc/passwd',
    '//evil.example',
    '/path',
    'https:relative',
  ])('makes no link of %j', (address) => {
    expect(JSON.stringify(parseReply(`[x](${address})`))).not.toContain('"link"');
  });

  it('links http, https and mailto, with brackets in the address', () => {
    for (const href of ['HTTP://a.example', 'https://en.wikipedia.org/wiki/A_(b)', 'mailto:a@b.example'])
      expect(parseReply(`[x](${href})`)).toEqual([paragraph({ type: 'link', href, children: [text('x')] })]);
  });

  it('nests four deep at most, and no link in a link', () => {
    const depth = (nodes: ReplyInline[]): number => Math.max(0, ...nodes.map((n) => ('children' in n ? 1 + depth(n.children) : 0)));
    const [block] = parseReply('[a **b *c __d _e_ d__ c* b** a](https://a.example)');
    expect(block?.type === 'paragraph' && depth(block.children)).toBe(4);
    const nested = JSON.stringify(parseReply('[a [b](https://b.example) c](https://a.example)'));
    expect(nested.match(/"link"/g)).toHaveLength(1);
  });

  it.each(['1. Open settings\n2026. was a good year', '1. one\n\n2026. A good year', '1. yes\n5. no', '1. yes\n1. no', '1. yes\n02. no'])(
    'keeps the numbers typed in %j',
    (source) => expect(replyText(source).replace('\n\n', '\n')).toBe(source.replace('\n\n', '\n')),
  );

  it('opens a fence with a word only when another closes it', () => {
    expect(replyText('```Thanks')).toBe('```Thanks');
    expect(replyText('```sudo\nreboot')).toBe('```sudo\nreboot');
    expect(replyText('````sh\nls\n```')).toContain('````sh');
    expect(parseReply('```sh\nls\n```')).toEqual([{ type: 'code', text: 'ls' }]);
    // Without a word there is nothing to lose, and it runs to the end.
    expect(parseReply('```\nls')).toEqual([{ type: 'code', text: 'ls' }]);
  });

  it('keeps a run of backticks whole', () => {
    for (const source of ['a `` b', 'a ``` b', '``a``', '`a``', 'a ``b` c'])
      expect(parseReply(source)).toEqual([paragraph(text(source))]);
  });

  it('loses no letter or digit, whatever the marks around them', () => {
    const atoms = ['*', '_', '`', '[', ']', '(', ')', '>', '-', ' ', '1. ', '2. ', '```', '\n', 'a', 'b', 'Z', '1', '7'];
    let seed = 1;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const kept = (value: string) => value.replace(/[^\p{L}\p{N}]/gu, '');
    for (let k = 0; k < 5_000; k++) {
      const source = Array.from({ length: 1 + random(30) }, () => atoms[random(atoms.length)]).join('');
      const lines = source.split('\n');
      // The one thing that may go: the language of a fence that is closed.
      const expected = kept(
        lines
          .map((line, i) => {
            const opener = /^ {0,3}(`{3,})[ \t]*(?:[\w+#.-]+[ \t]*)?$/.exec(line)?.[1];
            const closed = opener && lines.slice(i + 1).some((l) => /^`+$/.test(l.trim()) && l.trim().length >= opener.length);
            return closed ? '' : line;
          })
          .join('\n'),
      );
      let at = 0;
      for (const c of kept(replyText(source))) if (c === expected[at]) at++;
      expect(expected.slice(at), JSON.stringify(source)).toBe('');
    }
  });

  it('gives a plain-text form', () => {
    expect(replyText('[x](javascript:alert(1))')).toBe('[x](javascript:alert(1))');
    expect(replyText('- one\n- two\n\n> said\n\n```\na < b\n```')).toBe('- one\n- two\n\n> said\n\na < b');
    expect(replyText('1. **a**\n2. b')).toBe('1. a\n2. b');
    expect(replyText('[the page](https://a.example)')).toBe('the page (https://a.example)');
    expect(replyText('[https://a.example](https://a.example) [a@b.example](mailto:a@b.example)')).toBe('https://a.example a@b.example');
  });

  it.each(['*', '**', '***', '_', '`', '[', ']', '(', '>', '- ', '\\', '\n', ' ', '*_', '**a', 'a*', '_a ', '`*', '[*', '[]', '[](', '[a](', '[a](((', '](', '**[_', '```\n', '```a\n', '````a\n```\n', '1. a\n', '- a\n\n'])(
    // About 30 ms on a laptop, and ten times that on a slow CI machine that counts coverage. What this guards against grows with the square of the text.
    'reads 20,000 characters of %j without its time running away',
    (unit) => {
      const source = unit.repeat(Math.ceil(20_000 / unit.length)).slice(0, 20_000);
      const start = performance.now();
      replyText(source);
      // 1,006 ms were seen on a slow machine of CI; one that runs away takes minutes.
      expect(performance.now() - start).toBeLessThan(5_000);
    },
  );
});
