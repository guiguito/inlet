import { describe, expect, it } from 'vitest';
import { blocksSchema, blocksToMarkdown, contentSchema, editionSchema, markdownToBlocks, stampPlainText, plainTextIsOlder, type Block } from '@inlet/shared/email';
import { z } from 'zod';
import { edition } from './email-fixtures.js';

/** Mulberry32: a thousand bodies that are the same on every run. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number) => Math.floor(next() * max);
  return { int, pick: <T>(from: readonly T[]): T => from[int(from.length)]!, chance: (share: number) => next() < share };
}

// Everything Markdown could mistake for something else, beside ordinary words.
const PIECES = [
  'hello', 'Größe', '日本語', '🙂', ' ', '  ', '\n', '\n\n', '\\', '\\\\', '#', '# ', '## x', '---', '- a', '* b', '1. c', '10.', '> q', '>', '```', '````js', '`x`', '**b**', '*i*', '~~s~~',
  ':::', ':::callout', ':::html', '{{', ':::spacer 12', '+++', '[CTA: a -> b]', '[CTA:', ' -> ', '->', ']', '[', '(', ')', '[l](https://a.example/x_(y))', '![i](https://a.example/i.png)', '<!-- -->', '{untracked}',
  '{{first_name}}', '{{first_name | "a ] ) > b"}}', '{% if tag == "vip" %}', '{% endif %}', '{% else %}', '<b>', '&amp;', '"', "'", '|', '\t',
];

/** Lines that open, split and close, which random words seldom put in an order that matters. */
const STRUCTURE = ['x', '- a', ':::columns', ':::callout', ':::hero', ':::html', '+++', ':::', '  :::', '```', '{% if tag %}', '{% else %}', '{% endif %}'];

function generate(seed: number): unknown[] {
  const { int, pick, chance } = random(seed);
  const words = (max = 6) => Array.from({ length: int(max + 1) }, () => pick(PIECES)).join('');
  const address = () => (chance(0.5) ? pick(['https://a.example/?a=1&b={{email}}&c[]=3', '{{value.url}}', 'https://en.example/wiki/Foo_(bar)', 'mailto:a@b.example?subject=x y']) : words(4));
  const button = () => ({ label: words(3), href: address(), ...(chance(0.3) ? { untracked: chance(0.5) } : {}) });
  const image = () => ({ src: address(), alt: words(3) });
  const blocks = (depth: number): unknown[] => Array.from({ length: int(5) }, () => block(depth));
  const block = (depth: number): unknown => {
    const kind = pick(['heading', 'text', 'text', 'image', 'button', 'list', 'list', 'quote', 'code', 'divider', 'spacer', 'hero', 'html', ...(depth < 4 ? ['columns', 'callout', 'condition'] : [])]);
    switch (kind) {
      case 'heading': return { type: kind, level: 1 + int(3), text: words() };
      case 'text': case 'quote': return { type: kind, text: words(10) };
      case 'image': return { type: kind, ...image(), ...(chance(0.4) ? { href: address(), untracked: chance(0.5) } : {}) };
      case 'button': return { type: kind, ...button() };
      case 'list': return { type: kind, ordered: chance(0.5), items: Array.from({ length: 1 + int(4) }, () => ({ text: words(4), ...(chance(0.4) ? { items: { ordered: chance(0.5), items: Array.from({ length: 1 + int(3) }, () => words(3)) } } : {}) })) };
      case 'code': return { type: kind, code: words(8), ...(chance(0.3) ? { language: pick(['js', 'c++', 'shell-session']) } : {}) };
      case 'spacer': return { type: kind, height: 4 + int(197) };
      case 'hero': return { type: kind, title: words(3), text: words(6), ...(chance(0.5) ? { image: image() } : {}), ...(chance(0.5) ? { button: button() } : {}) };
      case 'html': return { type: kind, html: words(8) };
      case 'columns': return { type: kind, left: blocks(depth + 1), right: blocks(depth + 1) };
      case 'callout': return { type: kind, blocks: blocks(depth + 1) };
      case 'condition': return {
        type: kind,
        branches: Array.from({ length: 1 + int(3) }, () => ({ if: pick(['tag == "vip"', 'attr.plan == "a %} b"', 'not first_name', 'nonsense ==']), blocks: blocks(depth + 1) })),
        ...(chance(0.5) ? { else: blocks(depth + 1) } : {}),
      };
      default: return { type: kind };
    }
  };
  return Array.from({ length: 1 + int(8) }, () => block(0));
}

describe('EM-400: blocks and Markdown', () => {
  it('converts a thousand generated bodies to Markdown and back without a difference', () => {
    const kinds = new Set<string>();
    for (let seed = 1; seed <= 1_000; seed += 1) {
      const blocks = blocksSchema.parse(generate(seed));
      blocks.forEach((block) => kinds.add(block.type));
      const markdown = blocksToMarkdown(blocks);
      const back = markdownToBlocks(markdown);
      expect(back.problems, `seed ${seed}\n${markdown}`).toEqual([]);
      expect(back.blocks, `seed ${seed}\n${markdown}`).toEqual(blocks);
      // What reading gives is canonical: storing it changes nothing.
      expect(blocksSchema.parse(back.blocks)).toEqual(back.blocks);
    }
    expect(kinds.size).toBe(14);
  });

  it('reads what it wrote as it read it first, for two thousand typed texts', () => {
    for (let seed = 1; seed <= 2_000; seed += 1) {
      const { int, pick, chance } = random(seed);
      const typed = Array.from({ length: 1 + int(9) }, () => (chance(0.7) ? pick(STRUCTURE) : pick(PIECES) + pick(PIECES))).join('\n');
      const first = markdownToBlocks(typed);
      expect(blocksSchema.parse(first.blocks), `seed ${seed}\n${typed}`).toEqual(first.blocks);
      const again = markdownToBlocks(blocksToMarkdown(first.blocks));
      expect(again.blocks, `seed ${seed}\n${typed}`).toEqual(first.blocks);
      expect(again.problems.length, `seed ${seed}\n${typed}`).toBe(first.problems.length);
    }
  });

  it('reads the forms of Appendix A', () => {
    const markdown = [
      '# Winter tides', '', 'A paragraph with **bold**,', 'on two lines.', '', '![A boat](https://a.example/boat.png)', '', '[![A boat](https://a.example/boat.png)](https://a.example)', '',
      '[CTA: Read on -> https://a.example/?a=1&b[]=2]', '', ':::columns', 'Left', '+++', 'Right', ':::', '', ':::callout', 'Note', ':::', '',
      '- one', '  - nested', '- two', '', '1. first', '2. second', '', '> quoted', '> twice', '', '```js', 'let a = 1;', '```', '', '---', '', ':::spacer 24', '',
      ':::hero', '![](https://a.example/h.png)', '', '# Title', '', 'Text', '', '[CTA: Go -> https://a.example]', ':::', '',
      '{% if tag == "vip" %}', 'Yes', '{% elif attr.plan == "pro" %}', 'Maybe', '{% else %}', 'No', '{% endif %}', '', ':::html', '<p>x</p>', ':::',
    ].join('\n');
    const { blocks, problems } = markdownToBlocks(markdown);
    expect(problems).toEqual([]);
    expect(blocks).toEqual([
      { type: 'heading', level: 1, text: 'Winter tides' },
      { type: 'text', text: 'A paragraph with **bold**,\non two lines.' },
      { type: 'image', src: 'https://a.example/boat.png', alt: 'A boat' },
      { type: 'image', src: 'https://a.example/boat.png', alt: 'A boat', href: 'https://a.example' },
      { type: 'button', label: 'Read on', href: 'https://a.example/?a=1&b[]=2' },
      { type: 'columns', left: [{ type: 'text', text: 'Left' }], right: [{ type: 'text', text: 'Right' }] },
      { type: 'callout', blocks: [{ type: 'text', text: 'Note' }] },
      { type: 'list', ordered: false, items: [{ text: 'one', items: { ordered: false, items: ['nested'] } }, { text: 'two' }] },
      { type: 'list', ordered: true, items: [{ text: 'first' }, { text: 'second' }] },
      { type: 'quote', text: 'quoted\ntwice' },
      { type: 'code', code: 'let a = 1;', language: 'js' },
      { type: 'divider' },
      { type: 'spacer', height: 24 },
      { type: 'hero', image: { src: 'https://a.example/h.png', alt: '' }, title: 'Title', text: 'Text', button: { label: 'Go', href: 'https://a.example' } },
      { type: 'condition', branches: [{ if: 'tag == "vip"', blocks: [{ type: 'text', text: 'Yes' }] }, { if: 'attr.plan == "pro"', blocks: [{ type: 'text', text: 'Maybe' }] }], else: [{ type: 'text', text: 'No' }] },
      { type: 'html', html: '<p>x</p>' },
    ]);
    expect(markdownToBlocks(blocksToMarkdown(blocks)).blocks).toEqual(blocks);
  });

  it.each<[string, Block[]]>([
    ['a text that looks like blocks', [{ type: 'text', text: '# not a heading\n- not a list\n\n---\n:::\n{% endif %}\n\\# escaped twice' }]],
    ['two lists of one kind', [{ type: 'list', ordered: true, items: [{ text: 'a' }] }, { type: 'list', ordered: true, items: [{ text: 'b' }] }]],
    ['an empty text between others', [{ type: 'text', text: '' }, { type: 'text', text: 'x' }]],
    ['code holding a fence', [{ type: 'code', code: '```\n````\nx' }]],
    ['HTML holding a fence', [{ type: 'html', html: ':::\n\\:::\n<p></p>' }]],
    ['a label holding an arrow', [{ type: 'button', label: 'a -> b \\-\\> c', href: 'https://a.example/]' }]],
    ['an address between angles', [{ type: 'image', src: 'https://a.example/a b)\\>', alt: 'x]y\\' }]],
    ['an address left inside a tag, beside one with a tag', [{ type: 'image', src: 'https://a.example/{{em', alt: '', href: 'https://a.example/{{email}}' }]],
    ['HTML holding an indented fence', [{ type: 'html', html: '  :::\n\\  :::\nx' }]],
    ['do not track', [{ type: 'button', label: 'a', href: 'https://a.example', untracked: true }, { type: 'image', src: 's', alt: '', href: 'h', untracked: true }]],
  ])('keeps %s', (_, blocks) => {
    expect(markdownToBlocks(blocksToMarkdown(blocks))).toEqual({ blocks, problems: [] });
  });

  it('keeps ordered items together across blank lines, as people paste them', () => {
    expect(markdownToBlocks('1. a\n\n2. b').blocks).toEqual([{ type: 'list', ordered: true, items: [{ text: 'a' }, { text: 'b' }] }]);
  });

  it.each([
    [':::callout\ntext', 1, 'unknown_block'],
    ['a\n\n:::', 3, 'unknown_block'],
    [':::frame\nx\n:::', 1, 'unknown_block'],
    ['{% if tag == "a" %}\nx', 1, 'condition_unclosed'],
    ['{% if tag == "a" %}\n:::callout\n{% endif %}\n:::', 2, 'unknown_block'],
    ['x\n\n{% endif %}', 3, 'condition_unexpected'],
    ['```\ncode', 1, 'unknown_block'],
    ['[CTA: no address]', 1, 'unknown_block'],
    [':::hero\n- a list\n:::', 1, 'unknown_block'],
  ])('keeps and reports a broken structure: %j', (markdown, line, code) => {
    const { blocks, problems } = markdownToBlocks(markdown);
    expect(problems[0]).toMatchObject({ line, code });
    // Nothing typed is lost, and writing it again gives the same problems.
    const again = blocksToMarkdown(blocks);
    for (const typed of markdown.split('\n').filter(Boolean)) expect(again).toContain(typed);
    expect(markdownToBlocks(again).blocks).toEqual(blocks);
    expect(blocks.some((block) => block.type === 'broken' || block.type === 'condition')).toBe(true);
  });

  it.each([':::columns\n{% if tag %}\nx\n:::', ':::columns\n{% if tag %}\n+++\nx\n:::'])('writes a broken line inside columns so that it reads the same again: %j', (markdown) => {
    const first = markdownToBlocks(markdown);
    expect(first.problems).toEqual([expect.objectContaining({ line: 2, code: 'condition_unclosed' })]);
    expect(first.blocks[0]).toMatchObject({ type: 'columns', left: expect.arrayContaining([{ type: 'broken', markdown: '{% if tag %}' }]) });
    expect(markdownToBlocks(blocksToMarkdown(first.blocks)).blocks).toEqual(first.blocks);
  });

  it('reads an indented end of an HTML block, as it does that of any other', () => {
    expect(markdownToBlocks(':::html\n<p>x</p>\n  :::')).toEqual({ blocks: [{ type: 'html', html: '<p>x</p>' }], problems: [] });
  });

  it('reads a hostile body in time proportional to its length', () => {
    const started = performance.now();
    for (const unit of ['```a\n', `![](${'{{'.repeat(1_998)}\n`, ':::callout\n', '{% if a %}\n', ':::html\n', '```\n', ':::\n', '[CTA: \n', '![', '- a\n', '\\']) markdownToBlocks(unit.repeat(Math.floor(200_000 / unit.length)));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

it('converts as many blocks, items and fences as a body holds', () => {
  const texts = 170_000;
  expect(markdownToBlocks(`:::hero\n- x\n${'a\n\n'.repeat(texts)}:::`).blocks).toHaveLength(texts + 3);
  expect(blocksToMarkdown([{ type: 'code', code: '```\n'.repeat(130_000) }])).toMatch(/^````\n/);
});

describe('the schema', () => {
  it('refuses nesting that would exhaust the stack', () => {
    const deep = `${'[{"type":"callout","blocks":'.repeat(20_000)}[]${'}]'.repeat(20_000)}`;
    expect(blocksSchema.safeParse(JSON.parse(deep)).success).toBe(false);
  });

  it('bounds a body at 512 KiB (EM-409)', () => {
    expect(editionSchema.safeParse({ format: 'text', text: 'é'.repeat(262_144) }).success).toBe(true);
    expect(editionSchema.safeParse({ format: 'text', text: 'é'.repeat(262_145) }).success).toBe(false);
  });

  it('keeps languages in canonical form, and one format for all', () => {
    const one = { format: 'text', subject: 'a', text: 'b' };
    expect(Object.keys(contentSchema.parse({ 'fr-ca': one, en: one }))).toEqual(['fr-CA', 'en']);
    expect(contentSchema.safeParse({ xx: one }).success).toBe(false);
    // One would silently replace the other.
    expect(contentSchema.safeParse({ 'fr-ca': one, 'fr-CA': one }).success).toBe(false);
    expect(contentSchema.safeParse({ en: one, fr: { format: 'html', html: 'x' } }).success).toBe(false);
  });

  it('describes itself as a JSON Schema, which the API and MCP publish', () => {
    expect(JSON.stringify(z.toJSONSchema(contentSchema, { io: 'input' }))).toContain('columns');
    expect(JSON.stringify(z.toJSONSchema(editionSchema, { io: 'output' }))).toContain('columns');
  });

  it('knows that the body changed after its plain part was written (EM-416)', () => {
    const first = stampPlainText(edition({ blocks: [{ type: 'text', text: 'a' }], plainText: 'by hand' }));
    expect(plainTextIsOlder(first)).toBe(false);
    const second = stampPlainText(edition({ blocks: [{ type: 'text', text: 'b' }], plainText: 'by hand' }), first);
    expect(plainTextIsOlder(second)).toBe(true);
    expect(plainTextIsOlder(stampPlainText(edition({ blocks: [{ type: 'text', text: 'b' }], plainText: 'again' }), second))).toBe(false);
  });
});
