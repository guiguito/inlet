import { CRASH_LIMITS, computeFingerprint, effectiveFingerprintParts, normalizeCrashMessage, type CrashEnvelopeLike } from '@inlet/shared/crash-core';
import { ANALYTICS_LIMITS, PLACEHOLDER_USER_IDS, isPlaceholderUserId, validateEvent } from '@inlet/shared/analytics-core';
import { validateAnswers, type AnswersInput, type FormDefinition } from '@inlet/shared/feedback-core';
import { parseReply, type ReplyInline } from '@inlet/shared/support-markdown';
import { normalizeUuid, sanitizeText, sha256Hex, truncateText } from '@inlet/shared/text';
import { ConfigReader, type StoredAnswer } from '../src/config/client.js';
import { redactPatterns } from '../src/crash/redaction.js';
import { godotAnalyticsSnippet, godotConfigSnippet, godotCrashSnippet, godotFeedbackSnippet, godotSupportSnippets } from '../../../apps/web/src/lib/godot-snippets.js';
import { dartDefaults, flutterAnalyticsSnippet, flutterConfigSnippet, flutterCrashSnippet, flutterFeedbackSnippet, flutterSupportSnippet } from '../../../apps/web/src/lib/flutter-snippets.js';

/**
 * What both SDKs must answer alike (Godot SDK GD-100): cases, and what the TypeScript code makes of each. The files in
 * packages/godot/tests/examples are written from this, and the tests of the Godot and Flutter SDKs read them. Text with a U+0000 or half
 * a surrogate pair is in `halves` alone: a string of Godot cannot hold them.
 */
export type Example = { name: string; in: unknown; out: unknown };
const each = <T>(cases: Record<string, T>, answer: (value: T) => unknown): Example[] => Object.entries(cases).map(([name, value]) => ({ name, in: value, out: answer(value) }));

const UUID = '0193F2A4-7C1E-7ABC-8DEF-0123456789AB';
const EMOJI = '😀';

const text = (): Example[] => [
  ...each({ short: ['abc', 5], exact: ['abcde', 5], long: ['abcdef', 5], 'a pair at the cut': [`abcd${EMOJI}`, 5], 'a pair that fits': [`abc${EMOJI}`, 5], 'pairs count two': [EMOJI.repeat(4), 6], accents: ['éèêëē', 3], none: ['', 3] }, ([value, max]) => truncateText(value as string, max as number)).map((one) => ({ ...one, name: `truncate: ${one.name}` })),
  ...each({ dashed: UUID, bare: UUID.replaceAll('-', ''), lower: UUID.toLowerCase(), short: UUID.slice(1), wrong: UUID.replace('A', 'G'), empty: '', spaced: ` ${UUID}` }, (value) => normalizeUuid(value) ?? '').map((one) => ({ ...one, name: `uuid: ${one.name}` })),
  ...each(Object.fromEntries([...PLACEHOLDER_USER_IDS, ' Null ', 'GUEST', '', '   ', '00000000-0000-0000-0000-000000000000', '0'.repeat(32), 'user_1', '00', 'nobody', '\u00a0none\u00a0', 'n\u0130l', 'guest\u0130', '\ufeffnull', '\u0085none', 'none\u0085', 'un\u212anown', 'N\u0131L'].map((id) => [JSON.stringify(id), id])), isPlaceholderUserId).map((one) => ({ ...one, name: `placeholder: ${one.name}` })),
  // A whole number is written without decimals, whatever it was read from (Flutter SDK FL-100).
  ...['3.0', '3', '-0.0', '0.1', '5.5', '-2.50', '1048576.0', '123456789.0'].map((number) => ({ name: `number: ${number}`, in: number, out: JSON.stringify(JSON.parse(number)) })),
  ...each({ empty: '', ascii: 'abc', long: 'a'.repeat(200), wide: `é${EMOJI}中` }, (value) => sha256Hex(new TextEncoder().encode(value))).map((one) => ({ ...one, name: `sha256: ${one.name}` })),
];

/**
 * Texts that a string of Dart can hold and one of Godot cannot (Flutter SDK FL-100), and one that Godot's lower case takes for a
 * placeholder, which the Godot SDK lets be: in a file that its suite does not read.
 */
const halves = (): Example[] => [
  ...each({ 'a first half at the end': ['ab\ud83d', 3], 'a first half at the cut': ['ab\ud83dc', 3], 'a second half at the cut': ['ab\ude00c', 3], 'halves the wrong way round': ['\ude00\ud83d', 1], 'U+0000': ['a\u0000b', 2] }, ([value, max]) => truncateText(value as string, max as number)).map((one) => ({ ...one, name: `truncate: ${one.name}` })),
  ...each({ none: 'abc', pair: `a${EMOJI}b`, 'U+0000': '\u0000a\u0000', 'first half': 'a\ud83db', 'second half': 'a\ude00b', 'the wrong way round': '\ude00\ud83d', 'a half before a pair': `\ud83d${EMOJI}`, 'a half after a pair': `${EMOJI}\ude00`, 'halves with U+0000 between': '\ud83d\u0000\ude00' }, sanitizeText).map((one) => ({ ...one, name: `sanitize: ${one.name}` })),
  ...each({ half: '\ud83dnone', 'the capital that JavaScript makes two letters of': 'n\u0130l' }, isPlaceholderUserId).map((one) => ({ ...one, name: `placeholder: ${one.name}` })),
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

/** The Markdown of a reply, as the BBCode that `InletText.to_bbcode` writes of its nodes (GD-084). */
const escaped = (value: string) => value.replace(/[[\]]/g, (c) => (c === '[' ? '[lb]' : '[rb]'));
const encoded = (href: string) => href.replace(/[[\]"'\\]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const inline = (nodes: ReplyInline[]): string => nodes.map((node) => {
  if ('text' in node) return node.type === 'code' ? `[code]${escaped(node.text)}[/code]` : escaped(node.text);
  if (node.type === 'link') return `[url=${encoded(node.href)}]${inline(node.children)}[/url]`;
  return node.type === 'bold' ? `[b]${inline(node.children)}[/b]` : `[i]${inline(node.children)}[/i]`;
}).join('');
const bbcode = (markdown: string): string => parseReply(markdown).map((block) => {
  if (block.type === 'code') return `[code]${escaped(block.text)}[/code]`;
  if (block.type === 'list') return `[indent]${block.items.map((item, i) => `${block.ordered ? `${i + 1}.` : '•'} ${inline(item).replaceAll('\n', '\n  ')}`).join('\n')}[/indent]`;
  return block.type === 'quote' ? `[indent]${inline(block.children)}[/indent]` : inline(block.children);
}).join('\n\n');
const REPLIES = [
  '', 'plain', 'Hi **Ana**, see [this](https://a.example).', '*a* _b_ ***c*** `**d**` \\*e\\*', '<b>x</b> {{name}} {% if %}', '2 * 3 * 4', 'snake_case_name', '**open', '[1] and [2]', '# title', '`', '****', '2. second', '```see the logs, please',
  '1. one\n\n2. two\n   still two\n\n> said\n> again\n```js\n**a**\n\nb\n```', '- a\r\n- b\rc', 'a\n\n\nb', '1. a\n1) b\n2) c\n- d', '```\n[img]x[/img]', '````\n```\n````', '```a\nb', '`[b]`', '``a``', 'a ``b` c',
  '[img]https://a.example/x.png[/img]', '[url=javascript:alert(1)]x[/url]', '[[b]](https://a.example)', '[lb]', '\\[b\\]', '[a](https://a.example/[img]x)', '[a](https://a.example/"\'\\)', '![a](https://a.example)', '[a [b](https://b.example) c](https://a.example)',
  ...['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', '\u0001javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'res://a.gd', 'user://a', '//evil.example', '/path', 'https:relative', 'https://', 'HTTP://a.example', 'https://en.wikipedia.org/wiki/A_(b)', 'mailto:a@b.example', 'https://u:p@a.example:80/x?y#z', 'https://a.example:x', 'https://a b', `https://a.example/${'x'.repeat(2_030)}`, `https://a.example/${'x'.repeat(2_031)}`].map((address) => `[x](${address})`),
  '[a **b *c __d _e_ d__ c* b** a](https://a.example)', '\u00a0- a\u00a0', '_é_ é_a_ 中_a_ 😀_a_', '***a** b*', '***a* b**', '*a**b*', '**a*b**',
];
const markdown = (): Example[] => {
  const atoms = ['*', '**', '_', '`', '[', ']', '(', ')', '](https://a.example)', '](mailto:a@b.co)', '>', '-', ' ', '1. ', '2. ', '```', '\n', '\\', 'a', 'é', '7', '\t', '[url=x]', '[/b]'];
  let seed = 1;
  const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  const made = Array.from({ length: 1_500 }, () => Array.from({ length: 1 + random(24) }, () => atoms[random(atoms.length)]).join(''));
  return [...REPLIES, ...made].map((source, i) => ({ name: `reply ${i}`, in: source, out: bbcode(source) }));
};

/** What the interface shows for Godot (GD-093), with the key and IDs filled in as a page does: test_readme.gd runs them. */
const snippets = (): Example[] => {
  const at = (databaseId: string) => ({ baseUrl: 'https://inlet.example.com', publishableKey: 'ipk_x', databaseId });
  return [
    godotCrashSnippet(at('cdb_123456789012')), godotAnalyticsSnippet(at('adb_123456789012')), godotConfigSnippet(at('cfg_123456789012')),
    godotFeedbackSnippet(at('fdb_123456789012')), ...godotSupportSnippets({ ...at('sup_123456789012'), signIn: true }),
  ].map(({ code }, index) => ({ name: `snippet ${index}`, in: code, out: null }));
};

/** What the interface shows for Flutter (FL-093), and defaults as a Dart map (FL-071) with the values they must give: the SDK's tests run them. */
const DEFAULTS = {
  quotes: 'say "hi", it\'s here', dollar: 'from $5 to ${price}', backslash: 'C:\\new\\t', lines: 'one\ntwo\r\nthree\tfour', control: 'a\u0000b\u007f\u0085', hidden: '\u202eabc\u2066\ufeff\u2028', unicode: 'é 中 😀 👩\u200d👩\u200d👧', half: 'a\ud800b', empty: '',
  whole: 240, decimal: 5.5, negative: -3, 'negative decimal': -0.25, huge: 1e20, huger: 1e21, tiny: 1.5e-7, safe: 9007199254740991, yes: true, no: false,
  nested: { list: [1, 'two', null, [], {}], 'a $key\'': { deep: [{ deeper: -1.5 }] } }, nothing: {}, none: [],
};
const flutterSnippets = (): Example[] => {
  const at = (databaseId: string) => ({ baseUrl: 'https://inlet.example.com', publishableKey: 'ipk_x', databaseId });
  return [
    ...[
      flutterCrashSnippet(at('cdb_123456789012')), flutterAnalyticsSnippet(at('adb_123456789012')), flutterConfigSnippet(at('cfg_123456789012')),
      flutterFeedbackSnippet(at('fdb_123456789012')), flutterSupportSnippet({ ...at('sup_123456789012'), signIn: false }), flutterSupportSnippet({ ...at('sup_123456789012'), signIn: true }),
    ].map(({ code }, index) => ({ name: `snippet ${index}`, in: code, out: null })),
    { name: 'defaults', in: dartDefaults(DEFAULTS), out: DEFAULTS },
  ];
};

/** RC-112, GD-062: what each read gives for a remote value and an in-app default of each type. A null default or remote is none. */
const CONFIG_VALUES: unknown[] = [undefined, true, false, 0, 5, 5.5, -3, '', 'a', '5', 'true', [], [1], {}, { a: 1 }];
const config = (): Example[] => CONFIG_VALUES.flatMap((standing) => [null, ...CONFIG_VALUES].map((remote) => {
  const defaults = standing === undefined ? {} : { key: standing as never };
  const values = remote === undefined ? {} : { key: remote as never };
  const answer: StoredAnswer = { version: 1, values, experiments: {}, live: [], etag: 'e', fetchedAt: 0, app: { version: '1' }, userId: null };
  const reader = () => new ConfigReader(defaults, answer);
  const { value, source } = reader().getDetails('key' as never) as { value: unknown; source: string };
  return {
    name: `default ${JSON.stringify(standing) ?? 'none'}, remote ${JSON.stringify(remote) ?? 'none'}`,
    in: { defaults, values },
    out: { value: value ?? null, source, bool: reader().getBoolean('key', false), number: reader().getNumber('key', 0), string: reader().getString('key', ''), json: reader().getJson('key', null) },
  };
}));

export const examples = async (): Promise<Record<string, Example[]>> => ({ text: text(), halves: halves(), markdown: markdown(), fingerprint: await fingerprint(), patterns: patterns(), events: events(), config: config(), snippets: snippets(), 'flutter-snippets': flutterSnippets(), answers: [...answers(), { name: 'another question', in: { definition: { pages: [] }, answers: { x: { value: 'a' } } }, out: { ok: false, codes: (validateAnswers({ pages: [] }, { x: { value: 'a' } }) as { details: { code: string }[] }).details.map(({ code }) => code) } }] });
