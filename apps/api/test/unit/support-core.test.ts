import { clientState, nextState, savedReplyGaps, subjectFrom, type SupportCause, type SupportState } from '@inlet/shared/support-core';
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
