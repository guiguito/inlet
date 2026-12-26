import { clientState, fillSavedReply, nextState, savedReplyGaps, subjectFrom, unreadableFallbacks, type SupportCause, type SupportState } from '@inlet/shared/support-core';
import { parseReply } from '@inlet/shared/support-markdown';
import { describe, expect, it } from 'vitest';

/**
 * SU-012 as data: what each cause makes of `new`, `open`, `waiting` and `solved`, in that order. Where the
 * PRD's condition is the caller's to check (30 days, what changed since), this is the case where it holds.
 */
const TABLE: Record<SupportCause, [SupportState, SupportState, SupportState, SupportState]> = {
  person_message: ['new', 'open', 'open', 'open'],
  reply: ['waiting', 'waiting', 'waiting', 'waiting'],
  reply_and_solve: ['solved', 'solved', 'solved', 'solved'],
  reply_and_open: ['open', 'open', 'open', 'open'],
  delivery_failed: ['new', 'open', 'open', 'open'],
  assigned: ['open', 'open', 'waiting', 'solved'],
  set_open: ['open', 'open', 'open', 'open'],
  set_waiting: ['waiting', 'waiting', 'waiting', 'waiting'],
  set_solved: ['solved', 'solved', 'solved', 'solved'],
  snooze_ended: ['new', 'open', 'open', 'solved'],
  group_regressed: ['new', 'open', 'open', 'open'],
  auto_solved: ['new', 'open', 'solved', 'solved'],
  rated_no: ['new', 'open', 'waiting', 'open'],
  restored: ['new', 'new', 'new', 'new'],
  merged_for_team: ['open', 'open', 'open', 'open'],
};

const STATES = ['new', 'open', 'waiting', 'solved'] as const;
const CELLS = Object.entries(TABLE).flatMap(([cause, row]) => STATES.map((from, i) => [cause as SupportCause, from, row[i]!] as const));

describe('the states of a conversation (SU-011, SU-012)', () => {
  it('decides all sixty cells', () => expect(CELLS).toHaveLength(60));
  it.each(CELLS)('%s on a %s conversation gives %s', (cause, from, to) => expect(nextState(from, cause)).toBe(to));

  it('tells the person open, answered or solved (SU-039)', () => {
    expect(STATES.map(clientState)).toEqual(['open', 'open', 'answered', 'solved']);
  });
});

describe('the subject of a conversation (SU-010)', () => {
  it('is the first line, cut at 80 characters by code point', () => {
    expect(subjectFrom('👍'.repeat(100))).toBe('👍'.repeat(80));
    expect(subjectFrom('Hi\nthere')).toBe('Hi');
    expect(subjectFrom('Hi\r\nthere')).toBe('Hi');
    expect(subjectFrom('\n  Hello ')).toBe('Hello');
  });
});

describe('the gaps of a saved reply (SU-086)', () => {
  it('finds the four names, with a fallback or without, and no other braces', () => {
    expect(savedReplyGaps('Hi {{name}}, {{ agent | "us" }} on {{number}} v{{appVersion|""}}, {{name}} again')).toEqual(['name', 'agent', 'number', 'appVersion']);
    expect(savedReplyGaps('{{ other }} {name} {{names}} {{first_name}} {{name.x}} {{Name}} {{name')).toEqual([]);
  });
});

describe('filling a saved reply (SU-086)', () => {
  const nothing = { name: null, agent: '', number: 7, appVersion: null };
  const all = { name: 'Zoé', agent: 'Ana', number: 1042, appVersion: '2.1' };

  it('uses the value, else its fallback, else leaves a gap', () => {
    expect(fillSavedReply('Hi {{name | "there"}}, v{{appVersion}}', nothing)).toEqual({ text: 'Hi there, v{{appVersion}}', gaps: ['appVersion'] });
    expect(fillSavedReply('Hi {{name | "there"}}, {{ agent }} on {{number}}, v{{appVersion}}', all)).toEqual({ text: 'Hi Zoé, Ana on 1042, v2.1', gaps: [] });
    expect(fillSavedReply('{{name}}{{agent}}', { ...nothing, name: '  ' })).toEqual({ text: '{{name}}{{agent}}', gaps: ['name', 'agent'] });
    expect(fillSavedReply('a{{name | ""}}b', nothing)).toEqual({ text: 'ab', gaps: [] });
  });

  it('never fills what a value or a fallback holds, and shows it as a gap', () => {
    expect(fillSavedReply('Hi {{name}}', { ...all, name: '{{agent}} $& $1' })).toEqual({ text: 'Hi {{agent}} $& $1', gaps: ['agent'] });
    expect(fillSavedReply('{{name | "{{agent}}"}}', { ...all, name: null })).toEqual({ text: '{{agent}}', gaps: ['agent'] });
  });

  it('reads a fallback as Email does: straight quotes of either kind, and a backslash before a quote or a backslash', () => {
    const fallback = (written: string) => fillSavedReply(`{{name|${written}}}`, nothing).text;
    expect(fallback(String.raw`"say \"hi\""`)).toBe('say "hi"');
    expect(fallback(String.raw`'it\'s'`)).toBe("it's");
    expect(fallback(String.raw`"c:\\d \n"`)).toBe(String.raw`c:\d \n`);
    expect(fallback(' "a } b | c" ')).toBe('a } b | c');
  });

  it('keeps a fallback it cannot read as it was typed, and names it', () => {
    for (const text of ['{{name | there}}', '{{name | “there”}}', '{{name | "there}}', '{{name | "a" b}}', '{{name|}}', '{{name | {friend}}}', '{{name | {{friend}}}}', '{{name | }friend}}', '{{name | "a" }', '{{name | there']) {
      expect(fillSavedReply(text, nothing), text).toEqual({ text, gaps: ['name'] });
      expect(unreadableFallbacks(text), text).toEqual(['name']);
    }
    expect(unreadableFallbacks('{{name | "there"}} {{agent}} {{other | x}}')).toEqual([]);
  });

  it('drops from a value what would make Markdown, and leaves the author’s own', () => {
    const named = (name: string, text = '{{name}}, hello') => fillSavedReply(text, { ...all, name }).text;
    expect(named('[x](https://a.co)')).toBe('x(https://a.co), hello');
    for (const [name, left] of [['**Zoé** _B_ `c`', 'Zoé B c'], ['> Zoé', 'Zoé'], ['- + * > Zoé', 'Zoé'], ['1. Zoé', '1 Zoé'], ['2) Zoé', '2 Zoé'], ['a\nb\n\n- c', 'a b - c'], ['Zoé\\', 'Zoé'], ['```', '{{name}}'], ['O’Neil-Smith Jr. (3.0)', 'O’Neil-Smith Jr. (3.0)']] as const) {
      expect(named(name), name).toBe(`${left}, hello`);
      expect(parseReply(named(name)), name).toMatchObject([{ type: 'paragraph', children: [{ type: 'text' }] }]);
      expect(parseReply(named(name))).toHaveLength(1);
    }
    // Nothing is left of it: the fallback, as for one who gave no name.
    expect(named('***', '{{name | "**there**"}}')).toBe('**there**');
    expect(named('Zoé', '[{{name}}](https://a.co) **{{agent}}**')).toBe('[Zoé](https://a.co) **Ana**');
  });

  it('reads a long text without going back over it', () => {
    const begun = performance.now();
    for (const piece of ['{{name|"', '{{name|', '{{ ', '{{name|"a" ', "{{name|'\\'", ' ']) {
      const text = `{{name|${piece.repeat(20_000 / piece.length)}`;
      fillSavedReply(text, nothing);
      unreadableFallbacks(text);
    }
    expect(performance.now() - begun).toBeLessThan(500);
  });
});
