import { CRASH_LIMITS, computeFingerprint, effectiveFingerprintParts, normalizeCrashMessage, type CrashEnvelopeLike } from '@inlet/shared/crash-core';
import { ANALYTICS_LIMITS, PLACEHOLDER_USER_IDS, isPlaceholderUserId, validateEvent } from '@inlet/shared/analytics-core';
import { validateAnswers, type AnswersInput, type FormDefinition } from '@inlet/shared/feedback-core';
import { normalizeUuid, sha256Hex, truncateText } from '@inlet/shared/text';
import { redactPatterns } from '../src/crash/redaction.js';

/**
 * What both SDKs must answer alike (Godot SDK GD-100): cases, and what the TypeScript code makes of each. The files in
 * packages/godot/tests/examples are written from this, and the tests of the Godot SDK read them. Text with a U+0000 or half a surrogate
 * pair is not among them: a string of Godot cannot hold them.
 */
export type Example = { name: string; in: unknown; out: unknown };
const each = <T>(cases: Record<string, T>, answer: (value: T) => unknown): Example[] => Object.entries(cases).map(([name, value]) => ({ name, in: value, out: answer(value) }));

const UUID = '0193F2A4-7C1E-7ABC-8DEF-0123456789AB';
const EMOJI = '😀';

const text = (): Example[] => [
  ...each({ short: ['abc', 5], exact: ['abcde', 5], long: ['abcdef', 5], 'a pair at the cut': [`abcd${EMOJI}`, 5], 'a pair that fits': [`abc${EMOJI}`, 5], 'pairs count two': [EMOJI.repeat(4), 6], accents: ['éèêëē', 3], none: ['', 3] }, ([value, max]) => truncateText(value as string, max as number)).map((one) => ({ ...one, name: `truncate: ${one.name}` })),
  ...each({ dashed: UUID, bare: UUID.replaceAll('-', ''), lower: UUID.toLowerCase(), short: UUID.slice(1), wrong: UUID.replace('A', 'G'), empty: '', spaced: ` ${UUID}` }, (value) => normalizeUuid(value) ?? '').map((one) => ({ ...one, name: `uuid: ${one.name}` })),
  ...each(Object.fromEntries([...PLACEHOLDER_USER_IDS, ' Null ', 'GUEST', '', '   ', '00000000-0000-0000-0000-000000000000', '0'.repeat(32), 'user_1', '00', 'nobody', '\u00a0none\u00a0'].map((id) => [JSON.stringify(id), id])), isPlaceholderUserId).map((one) => ({ ...one, name: `placeholder: ${one.name}` })),
  ...each({ empty: '', ascii: 'abc', long: 'a'.repeat(200), wide: `é${EMOJI}中` }, (value) => sha256Hex(new TextEncoder().encode(value))).map((one) => ({ ...one, name: `sha256: ${one.name}` })),
];

const MESSAGES = [
  'plain words', 'user "Alice Smith" not found', "key 'speed' and `tick`", 'an escaped "a \\" b" quote', "don't stop, it isn't over", 'GET https://a.example/x?y=1 failed', 'HTTPS://A.example/x', 'res://player.gd is missing', 'user://save/1.dat',
  'mail alice.b+c@mail.example.org bounced', 'at 2026-12-29T10:11:12.345Z', 'at 2026-12-29 10:11', 'at 2026-12-29T10:11:12+01:00', UUID, UUID.toLowerCase(), 'from 192.168.1.20', '1.2.3.4.5', '/home/alice/a.txt gone', 'open /a', 'C:\\Users\\alice\\b.txt gone', '\\\\share\\x y', 'a/b/c', '(/tmp/x)', '=/tmp/x:3',
  'at 0xDEADBEEF', '0x12', 'deadbeef00', 'deadbeef', 'decade', 'abc1234567', '12345678', 'retry 3 of 10', '-5 and 5.5 and v2', 'a-5', '3px 4 px', '<n> stays', 'x3 y 4', '1e5', '1,000', '  many \t spaces\n here ', 'été 3 à "Zoé"', 'é5 5é', 'é@example.org', 'алиса 12 @example.org', `${EMOJI} 7 ${EMOJI}7`, '中文 12 文字', '', 'a "open', "'", '99.', '.5', '5.', '1.2.3', 'id=42', 'id:42', '#42', '٣ 3',
  'x\u00a0y 3\u2003z',
  '\u0001 bell \u0007', '\u000b\ttabs\u001f',
  "Invalid access to property or key 'speed' on a base object of type 'Nil'.", 'Node not found: "Player/Weapon" (relative to "/root/Main").', 'token AbCdEfGhIjKlMnOpQrStUvWx12 leaked', 'token_with_24_characters__ x', "('/a/b') and </a/b>", '2026/09/22 and 3/4', '/a', '/a/b c/d', 'file:///a/b', 'x@y', 'x@y.z',
];

const frame = (fn: string | undefined, file: string | undefined, inApp = true, line = 3) => ({ ...(fn === undefined ? {} : { function: fn }), ...(file === undefined ? {} : { file }), line, inApp });
const exception = (message: string, frames: ReturnType<typeof frame>[], more: object = {}): CrashEnvelopeLike => ({ kind: 'exception', exception: { type: 'ScriptError', message, handled: true, frames }, ...more });
const fingerprint = async (): Promise<Example[]> => {
  const envelopes: Record<string, CrashEnvelopeLike> = {
    'one frame': exception('Nope 3', [frame('_ready', 'res://main.gd')]),
    'the line does not count': exception('Nope 4', [frame('_ready', 'res://main.gd', true, 99)]),
    'the folder does not count': exception('Nope 4', [frame('_ready', 'res://a/b/main.gd')]),
    'what is not of the game does not count': exception('Nope', [frame('x', '<external>', false), frame('_ready', 'res://main.gd')]),
    'five frames': exception('Nope', Array.from({ length: 8 }, (_, i) => frame(`f${i}`, `res://f${i}.gd`))),
    'no function, no file': exception('Nope', [frame(undefined, undefined)]),
    'no frame': exception('<redacted>', []),
    accents: exception('Zoé "a" 😀', [frame('été', 'res://é😀.gd')]),
    'a fingerprint of its own': exception('Nope', [], { fingerprint: ['door', '1'] }),
    'and the default in it': exception('Nope', [frame('a', 'res://a.gd')], { fingerprint: ['door', ' {{ default }} '] }),
    'an unclean end': { kind: 'unclean-exit', exit: { reason: 'unclean-exit', lastUptimeMs: 5 } },
    'an exit with a name': { kind: 'child-exit', exit: { reason: 'crashed', signal: 'SIGSEGV', name: 'x' } },
    native: { kind: 'native', native: { process: 'main', fault: 'SIGABRT', module: 'libx' } },
  };
  return [
    ...MESSAGES.map((message) => ({ name: `message: ${message}`, in: message, out: normalizeCrashMessage(message) })),
    ...(await Promise.all(Object.entries(envelopes).map(async ([name, envelope]) => ({ name: `fingerprint: ${name}`, in: envelope, out: { parts: effectiveFingerprintParts(envelope), hash: await computeFingerprint(effectiveFingerprintParts(envelope)) } })))),
    { name: 'limits', in: 'crash', out: CRASH_LIMITS },
  ];
};

const patterns = (): Example[] => MESSAGES.map((message) => ({ name: message, in: message, out: redactPatterns(message) }));

const base = { eventId: UUID, timestamp: '2026-12-29T10:00:00.000Z', name: 'level_done', installationId: UUID, app: { version: '1.0.0' }, platform: 'windows', sdk: { name: 'inlet-godot', version: '0.1.0' } };
const L = ANALYTICS_LIMITS;
const many = (n: number, value: unknown) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, value]));
const events = (): Example[] => [
  ...each<object>({
    plain: base,
    'every field': { ...base, category: 'game', userId: 'user_1', sessionId: UUID, attribution: 'ad', experiments: { exp: 'b' }, params: { a: 1, b: 1.5, c: true, d: 'x' }, app: { version: '1', build: '2', id: 'org.x' }, os: { name: 'Windows', version: '10' }, runtime: { name: 'godot', version: '4.8.0' }, locale: 'fr-CA', ephemeral: true },
    ...Object.fromEntries(['a', 'A1_.:-z', 'a'.repeat(64), 'a'.repeat(65), '1a', '', 'a b', 'é', 'a/b'].map((name) => [`name ${name}`, { ...base, name }])),
    ...Object.fromEntries(['a', '_a.b', 'a'.repeat(40), 'a'.repeat(41), '1a', '', 'a-b', 'constructor', 'prototype'].map((key) => [`param key ${key}`, { ...base, params: { [key]: 1 } }])),
    ...Object.fromEntries(['a', '1.a-b_c', 'a'.repeat(41), '', 'a b', 'constructor'].map((key) => [`experiment key ${key}`, { ...base, experiments: { [key]: 'a' } }])),
    'params at the most': { ...base, params: many(L.paramsMax, 1) },
    'one param too many': { ...base, params: many(L.paramsMax + 1, 1) },
    'experiments at the most': { ...base, experiments: many(L.experimentsMax, 'a') },
    'one experiment too many': { ...base, experiments: many(L.experimentsMax + 1, 'a') },
    'a param cut': { ...base, params: { a: 'x'.repeat(L.paramValueMaxLength + 1) } },
    'a param cut at a pair': { ...base, params: { a: `${'x'.repeat(L.paramValueMaxLength - 1)}${EMOJI}` } },
    'a param at the most': { ...base, params: { a: 'x'.repeat(L.paramValueMaxLength) } },
    'a param that is null': { ...base, params: { a: null } },
    'a param that is a list': { ...base, params: { a: [1] } },
    'a param that is an object': { ...base, params: { a: {} } },
    'an empty param': { ...base, params: { a: '' } },
    'no param': { ...base, params: {} },
    'a category cut': { ...base, category: 'c'.repeat(L.categoryMaxLength + 1) },
    'an empty category': { ...base, category: '' },
    'an attribution cut': { ...base, attribution: 'c'.repeat(L.attributionMaxLength + 1) },
    'a variant too long': { ...base, experiments: { a: 'v'.repeat(L.experimentVariantMaxLength + 1) } },
    'a placeholder': { ...base, userId: 'null' },
    'only a placeholder': { ...base, installationId: undefined, userId: 'guest' },
    'only a user': { ...base, installationId: undefined, userId: 'user_1' },
    'a user ID at the most': { ...base, userId: 'u'.repeat(L.userIdMaxLength) },
    'a user ID too long': { ...base, userId: 'u'.repeat(L.userIdMaxLength + 1) },
    'a version too long': { ...base, app: { version: 'v'.repeat(L.appVersionMaxLength + 1) } },
    'no version': { ...base, app: { version: '' } },
    'a locale that is none': { ...base, locale: 'fr_CA' },
    'too large': { ...base, params: Object.fromEntries(Array.from({ length: L.paramsMax }, (_, i) => [`k${i}`, '中'.repeat(L.paramValueMaxLength)])) },
  }, (event) => {
    const { message: _message, ...answer } = validateEvent(JSON.parse(JSON.stringify(event))) as { message?: string };
    return answer;
  }),
  { name: 'limits', in: 'analytics', out: L },
];

const question = (more: object) => ({ id: 'q', label: 'Q', required: false, ...more });
const single = question({ type: 'choice', optionKind: 'text', selection: 'single', orientation: 'vertical', options: [{ id: 'o1', label: 'A' }, { id: 'o2', label: 'B' }] });
const several = { ...single, selection: 'multi' };
const words = question({ type: 'text', multiline: false, maxLength: 5 });
const lines = { ...words, multiline: true };
const mail = question({ type: 'email' });
const shots = question({ type: 'screenshot', maxCount: 2 });
const GIVEN: [string, object, unknown][] = [
  ...[undefined, { optionId: 'o1' }, { optionId: 'o9' }, { optionId: '' }, { optionIds: ['o1'] }, { optionIds: ['o1', 'o2'] }, { optionIds: [] }, { value: 'o1' }].flatMap((a): [string, object, unknown][] => [['single', single, a], ['several', several, a]]),
  ['several, twice the same', several, { optionIds: ['o1', 'o1'] }],
  ...['', '   ', 'abc', ' ab ', 'abcde', 'abcdef', `abc${EMOJI}`, `abcd${EMOJI}`, 'a\nb', '\n'].flatMap((value): [string, object, unknown][] => [['text', words, { value }], ['lines', lines, { value }]]),
  ['text, another shape', words, { optionId: 'o1' }],
  ...['', ' a@b.co ', 'a@b.co', 'a@b', 'a b@c.de', 'a@@b.co', 'a@b..co', 'é@b.co', 'a@b.co.', `${'a'.repeat(249)}@b.co`, `${'a'.repeat(250)}@b.co`, 'A@B.CO'].map((value): [string, object, unknown] => ['email', mail, { value }]),
  ...[[], ['att_1'], ['att_1', 'att_2'], ['att_1', 'att_2', 'att_3'], ['att_1', 'att_1']].map((attachmentIds): [string, object, unknown] => ['screenshot', shots, { attachmentIds }]),
];
const answers = (): Example[] => GIVEN.flatMap(([name, asked, answer]) => [false, true].map((required) => {
  const definition = { pages: [{ id: 'p', elements: [{ ...asked, required }] }] };
  const input = answer === undefined ? {} : { q: answer };
  const result = validateAnswers(definition as unknown as FormDefinition, input as AnswersInput);
  return { name: `${name}, ${required ? 'required' : 'optional'}: ${JSON.stringify(answer)}`, in: { definition, answers: input }, out: result.ok ? { ok: true, answers: result.answers } : { ok: false, codes: result.details.map(({ code }) => code) } };
}));

export const examples = async (): Promise<Record<string, Example[]>> => ({ text: text(), fingerprint: await fingerprint(), patterns: patterns(), events: events(), answers: [...answers(), { name: 'another question', in: { definition: { pages: [] }, answers: { x: { value: 'a' } } }, out: { ok: false, codes: (validateAnswers({ pages: [] }, { x: { value: 'a' } }) as { details: { code: string }[] }).details.map(({ code }) => code) } }] });
