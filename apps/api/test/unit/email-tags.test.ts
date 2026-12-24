import { describe, expect, it } from 'vitest';
import { MESSAGE_KINDS, type MessageKind, type TemplateValues } from '@inlet/shared/email';
import { compile, edition, problems, render, text } from './email-fixtures.js';

const codes = (value: string, over = {}) => problems(text(value), over).map((one) => one.code);

describe('EM-410: merge tags', () => {
  const allowed: Record<string, readonly MessageKind[]> = {
    first_name: MESSAGE_KINDS, 'attr.plan': MESSAGE_KINDS, sender_name: MESSAGE_KINDS, postal_address: MESSAGE_KINDS,
    'value.order': ['transactional'], list_name: ['marketing', 'confirmation'], unsubscribe_url: ['marketing'], preferences_url: ['marketing', 'service'], confirm_url: ['confirmation'], web_version_url: ['marketing'],
  };
  it.each(Object.entries(allowed))('%s has a meaning in its kinds of message only', (tag, kinds) => {
    for (const kind of MESSAGE_KINDS) expect(codes(`{{${tag}}}`, { kind }), kind).toEqual(kinds.includes(kind) ? [] : ['tag_not_available']);
  });

  it('takes values in a flow template, and only the declared ones in a transactional template', () => {
    expect(codes('{{value.order}}', { kind: 'marketing', values: 'any' })).toEqual([]);
    expect(codes('{{value.order}} {{value.odrer}}', { values: ['order'] })).toEqual(['unknown_tag']);
  });

  it('knows the attributes of the database when it is told them', () => {
    expect(codes('{{attr.plan}} {{attr.plna}}', { attributes: ['plan'] })).toEqual(['unknown_attribute']);
  });

  it.each([
    ['{{first_name}}', 'Ada'], ['{{ first_name }}', 'Ada'], ["{{first_name|'x'}}", 'Ada'],
    ['{{company | "there"}}', 'there'], ["{{company | 'it\\'s }} | fine'}}", "it's }} | fine"], ['{{company}}', ''], ['{{attr.count}}', '3'], ['{{attr.beta}}', 'false'],
  ])('%s gives %j', (written, expected) => {
    expect(render(text(`[${written.replace(/[[\]]/g, '')}`), { first_name: 'Ada', 'attr.count': 3, 'attr.beta': false }).text).toMatch(new RegExp(`^\\[${expected.replace(/[|{}.*+?^$()\\]/g, '\\$&')}\\n`));
  });

  it.each([
    ['{{first_name', 'tag_syntax'], ['{{}}', 'tag_syntax'], ['{{first_name | there}}', 'tag_syntax'], ['{{first_name | “there”}}', 'tag_syntax'], ['{{first_name "x"}}', 'tag_syntax'],
    ['{{nope}}', 'unknown_tag'], ['{{attr.}}', 'unknown_tag'], ['{{attr.a.b}}', 'unknown_tag'], ['{{constructor}}', 'unknown_tag'], ['{{attr.1a}}', 'unknown_tag'],
  ])('refuses %s', (written, code) => {
    expect(codes(written)).toEqual([code]);
  });

  it('gives the place of a problem, in the edition and in its text', () => {
    expect(problems(edition({ subject: 'Hi {{nmae}}', blocks: [{ type: 'divider' }, { type: 'text', text: 'one\ntwo {{ nope }}' }] }))).toEqual([
      expect.objectContaining({ path: 'blocks.1.text', line: 2, column: 8 }), expect.objectContaining({ path: 'subject', line: 1, column: 6 }),
    ]);
  });
});

describe('EM-413, EM-414: conditions', () => {
  const values: TemplateValues = {
    first_name: 'Ada', company: '', 'attr.plan': 'Pro', 'attr.count': 5, 'attr.digits': '5', 'attr.beta': false, 'attr.on': true, 'attr.zero': 0, 'attr.since': '2026-06-01T00:00:00Z',
    tag: ['VIP', 'early bird'], list: ['weekly'],
  };
  const holds = (test: string) => render(text(`{% if ${test} %}yes{% else %}no{% endif %}`), values).text.startsWith('yes');

  it.each<[string, boolean]>([
    ['tag == "vip"', true], ['tag == "nobody"', false], ['tag != "vip"', false], ['tag in ["x", "Early Bird"]', true], ['tag contains "vip"', true], ['tag contains "vi"', false], ['tag', true],
    ['list == "weekly"', true], ['list != "weekly"', false],
    ['attr.plan == "pro"', true], ['attr.plan != "free"', true], ['attr.missing != "free"', true], ['attr.missing == "free"', false], ['attr.plan contains "R"', true], ['attr.plan not contains "x"', true], ['attr.plan not in ["free"]', true],
    ['attr.count == 5', true], ['attr.count >= 5', true], ['attr.count < 5', false], ['attr.count > -1.5', true],
    // Numbers only with numbers.
    ['attr.digits == 5', false], ['attr.digits > 1', false], ['attr.count == "5"', false],
    ['attr.since > "2026-01-01"', true], ['attr.since < "2026-01-01"', false], ['attr.plan > "2026-01-01"', false],
    ['attr.on == true', true], ['attr.beta == false', true], ['attr.beta', false], ['attr.on', true], ['attr.zero', true], ['company', false], ['first_name', true],
    ['not company', true], ['company or first_name', true], ['company and first_name', false], ['first_name or company and company', true], ['(first_name or company) and company', false], ['not (company or not first_name)', true],
  ])('%s is %s', (test, expected) => {
    expect(holds(test)).toBe(expected);
  });

  it('chooses the first branch that holds, as blocks, spans, subjects and HTML', () => {
    const branches = '{% if attr.plan == "free" %}a{% elif attr.count > 3 %}b{% elif tag %}c{% else %}d{% endif %}';
    const value = edition({
      subject: branches,
      blocks: [{ type: 'text', text: branches }, { type: 'html', html: `<p>${branches}</p>` }, {
        type: 'condition', branches: [{ if: 'attr.plan == "free"', blocks: [] }, { if: 'attr.count > 3', blocks: [{ type: 'text', text: 'block b' }] }], else: [{ type: 'text', text: 'block d' }],
      }],
    });
    const message = render(value, values);
    expect(message.subject).toBe('b');
    expect(message.text).toMatch(/^b\n\nb\n\nblock b\n/);
  });

  it.each([
    ['{% if tag == "vip" %}x', 'condition_unclosed'], ['x{% endif %}', 'condition_unexpected'], ['{% else %}', 'condition_unexpected'], ['{% if tag %}{% else %}{% elif tag %}{% endif %}', 'condition_unexpected'],
    ['{% if %}{% endif %}', 'condition_syntax'], ['{% if tag = "vip" %}{% endif %}', 'condition_syntax'], ['{% if tag == vip %}{% endif %}', 'condition_syntax'], ['{% if tag > "a" %}{% endif %}', 'condition_syntax'],
    ['{% if attr.a > "b" %}{% endif %}', 'condition_syntax'], ['{% if attr.a > "2026-13-45" %}{% endif %}', 'condition_syntax'], ['{% if attr.a > "2026-02-30" %}{% endif %}', 'condition_syntax'], ['{% if (tag %}{% endif %}', 'condition_syntax'], ['{% if tag tag %}{% endif %}', 'condition_syntax'], ['{% if attr.a in "b" %}{% endif %}', 'condition_syntax'],
    ['{% for x %}', 'condition_syntax'], ['{% if tag', 'condition_syntax'], ['{% if plan == "a" %}{% endif %}', 'unknown_tag'], ['{% if tag == "x %}{% endif %}', 'condition_syntax'],
  ])('refuses %s', (written, code) => {
    expect(codes(written)[0]).toBe(code);
  });

  it('refuses a link as a test, and a list nobody has', () => {
    expect(codes('{% if preferences_url %}{% endif %}', { kind: 'service' })).toEqual(['condition_syntax']);
    expect(codes('{% if list == "wekly" %}{% endif %}', { lists: ['weekly'] })).toEqual(['unknown_list']);
  });

  it('nests eight deep, blocks and spans together, and no more', () => {
    const nest = (blocks: number, spans: number) => {
      let inner: unknown[] = [{ type: 'text', text: `${'{% if tag %}'.repeat(spans)}deep${'{% endif %}'.repeat(spans)}` }];
      for (let index = 0; index < blocks; index += 1) inner = [{ type: 'condition', branches: [{ if: 'tag', blocks: inner }] }];
      return edition({ blocks: inner });
    };
    expect(problems(nest(4, 4))).toEqual([]);
    expect(render(nest(8, 0), values).text).toContain('deep');
    expect(problems(nest(4, 5)).map((one) => one.code)).toEqual(['nesting_too_deep']);
    expect(problems(nest(9, 0)).map((one) => one.code)).toEqual(['nesting_too_deep']);
  });

  it('gives the place of a wrong test in a block', () => {
    expect(problems(edition({ blocks: [{ type: 'condition', branches: [{ if: 'tag', blocks: [] }, { if: 'tag == ', blocks: [] }] }] }))).toEqual([
      expect.objectContaining({ code: 'condition_syntax', path: 'blocks.0.branches.1.if', line: 1 }),
    ]);
  });

  it('survives a test made to exhaust it', () => {
    expect(codes(`{% if ${'('.repeat(1_900)} %}{% endif %}`)).toContain('condition_syntax');
    expect(compile(text(`{% if ${'not '.repeat(400)}tag %}a{% endif %}`)).text.length).toBeGreaterThan(0);
  });
});
