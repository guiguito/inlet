import { z } from 'zod';
import { isRfc3339 } from '../analytics-core.js';
import { sanitizeText } from '../text.js';
import { domainToAscii, normalizeAddress } from './address.js';
import { attributeKeySchema, languageSchema, tagSchema, timezoneSchema } from './contact.js';
import { customEventNameSchema } from './custom-events.js';

/**
 * What a segment is made of (EM-060 to EM-064): rules joined by all or any, in groups joined by all or
 * any. Every object is strict and every value is checked, so that a misspelt word is refused and never
 * read as a rule that holds for everyone (EM-063). What only a database knows (its lists, attributes,
 * sendings, retention) is checked by the server.
 */

export const SEGMENT_LIMITS = { groups: 5, rules: 10, values: 100, valueLength: 500, days: 3_650, times: 1_000 } as const;

const CONTACT_SOURCES = ['user', 'key', 'import', 'bulk', 'public_page'] as const;
const SUBSCRIPTION_STATES = ['pending', 'subscribed', 'unsubscribed'] as const;

/** An RFC 3339 instant, or a day, which begins at midnight UTC: what a condition in a content takes too. */
export const instantOrDay = (text: string): Date | null => {
  const full = isRfc3339(text) ? text : `${text}T00:00:00Z`;
  return isRfc3339(full) ? new Date(full) : null;
};

const written = z.string().max(SEGMENT_LIMITS.valueLength, `At most ${SEGMENT_LIMITS.valueLength} characters.`).overwrite(sanitizeText).refine((value) => value.trim() !== '', 'Give a value. For a field that is empty, use exists or not_exists.');
/** What a name is compared with: written as `contactNameSchema` stores one, so that a space or a line break pasted with it is no difference. */
const namePart = written.overwrite((value) => value.replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, ' '));
const wholeName = namePart.overwrite((value) => value.trim());
/** That of an attribute, stored as it was given: a space at its ends would make `not_equals` hold for everyone. */
const wholeText = written.refine((value) => value === value.trim(), 'Remove the space before or after this value. To find one, use contains.');
const instant = z.string('Give an RFC 3339 time or a day.').refine((value) => instantOrDay(value) !== null, 'Give an RFC 3339 time such as 2026-12-24T09:00:00Z, or a day such as 2026-12-24.');
const days = z.int('Say within how many days: a whole number.').min(1, 'At least 1 day.').max(SEGMENT_LIMITS.days, `At most ${SEGMENT_LIMITS.days} days.`);
const reference = z.string().min(1).max(100);

const equality = { equals: z.enum(['equals', 'not_equals']), oneOf: z.literal('one_of') };
const several = <T extends z.ZodType>(value: T) => z.array(value).min(1, 'Give at least one value.').max(SEGMENT_LIMITS.values, `At most ${SEGMENT_LIMITS.values} values.`);

/** The rules of a field: its operators, each with the values it takes. `more` is what names the field further: a key, a list. */
const values = <F extends string, V extends z.ZodType, M extends z.ZodRawShape>(field: F, value: V, more: M) =>
  [z.strictObject({ field: z.literal(field), ...more, operator: equality.equals, value }), z.strictObject({ field: z.literal(field), ...more, operator: equality.oneOf, value: several(value) })] as const;
/** `value`: what the field can hold. The negation is trimmed, which can only leave more people out. */
const parts = <F extends string, M extends z.ZodRawShape>(field: F, more: M, value: z.ZodString = written) =>
  [
    z.strictObject({ field: z.literal(field), ...more, operator: z.enum(['contains', 'starts_with', 'ends_with']), value }),
    z.strictObject({ field: z.literal(field), ...more, operator: z.literal('not_contains'), value: z.string().trim().pipe(value) }),
  ] as const;
const presence = <F extends string, M extends z.ZodRawShape>(field: F, more: M) => z.strictObject({ field: z.literal(field), ...more, operator: z.enum(['exists', 'not_exists']) });
const times = <F extends string, M extends z.ZodRawShape>(field: F, more: M) =>
  [z.strictObject({ field: z.literal(field), ...more, operator: z.enum(['before', 'after']), value: instant }), z.strictObject({ field: z.literal(field), ...more, operator: z.enum(['within_last', 'more_than_ago']), days })] as const;

const OPERATORS = 'This field does not have that operator. See the operators of each field in docs/EMAIL.md, Segments.';
const operators = { error: (issue: { code?: string | undefined }) => (issue.code === 'invalid_union' ? OPERATORS : undefined) };
/** The value a comparison of the whole text is made with. A negation of one that cannot exist would hold for everyone, so it is refused. */
const text = <F extends string, V extends z.ZodType>(field: F, value: V, part?: z.ZodString) => z.discriminatedUnion('operator', [...values(field, value, {}), ...parts(field, {}, part), presence(field, {})], operators);
/** A part that the field can never hold is a mistake too: "@acme.com" is in no domain, and "does not contain" it would hold for everyone. */
const partOf = (pattern: RegExp, message: string) => written.refine((value) => pattern.test(value), message);

const wholeAddress = z.string().refine((value) => normalizeAddress(value) !== null, 'Give a whole address, or use contains.').overwrite((value) => normalizeAddress(value)?.key ?? value);
const wholeDomain = z.string().refine((value) => domainToAscii(value) !== null, 'Give a domain such as example.com, or use ends_with.').overwrite((value) => domainToAscii(value) ?? value);
const attribute = { key: attributeKeySchema };
const list = { list: reference };
const scope = { list: reference.optional(), sending: reference.optional() };

export const SEGMENT_FIELDS = ['address', 'addressDomain', 'firstName', 'lastName', 'company', 'language', 'timezone', 'source', 'tag', 'attribute', 'list', 'userId', 'createdAt', 'subscribedAt', 'trackingChoice', 'engagement', 'event'] as const;

export const segmentRuleSchema = z.discriminatedUnion(
  'field',
  [
    text('address', wholeAddress, partOf(/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~@-]+$/, 'No address holds this. It has no space, comma or accent; write a domain with accents in its ASCII form, xn--….')),
    text('addressDomain', wholeDomain, partOf(/^[A-Za-z0-9.-]+$/, 'No domain holds this. It has letters, digits, . and -, and no @; write one with accents in its ASCII form, xn--….')),
    text('firstName', wholeName, namePart),
    text('lastName', wholeName, namePart),
    text('company', wholeName, namePart),
    text('language', languageSchema, partOf(/^[A-Za-z0-9-]+$/, 'A language holds letters, digits and -, such as fr-CA.')),
    text('timezone', timezoneSchema, partOf(/^[A-Za-z0-9_+/-]+$/, 'A timezone holds no space, such as America/New_York.')),
    z.discriminatedUnion('operator', [...values('source', z.enum(CONTACT_SOURCES), {})], operators),
    z.discriminatedUnion('operator', [...values('tag', tagSchema, {}), presence('tag', {})], operators),
    z.discriminatedUnion(
      'operator',
      [
        ...values('attribute', z.union([wholeText, z.number(), z.boolean()], 'Give a text, a number, true or false.'), attribute),
        ...parts('attribute', attribute),
        z.strictObject({ field: z.literal('attribute'), ...attribute, operator: z.enum(['greater', 'greater_or_equal', 'less', 'less_or_equal']), value: z.number('Compare with a number.') }),
        ...times('attribute', attribute),
        presence('attribute', attribute),
      ],
      operators,
    ),
    z.discriminatedUnion('operator', [...values('list', z.enum(SUBSCRIPTION_STATES), list), presence('list', list)], operators),
    presence('userId', {}),
    z.discriminatedUnion('operator', [...times('createdAt', {})], operators),
    z.discriminatedUnion('operator', [...times('subscribedAt', list)], operators),
    z.discriminatedUnion('operator', [...values('trackingChoice', z.enum(['unknown', 'granted', 'refused']), {})], operators),
    z.discriminatedUnion(
      'operator',
      [
        z.strictObject({ field: z.literal('engagement'), operator: z.enum(['received', 'not_received']), days: days.optional(), ...scope }),
        // Read from messages, which retention deletes: "ever" would be a promise about what is gone (EM-064).
        z.strictObject({ field: z.literal('engagement'), operator: z.enum(['clicked', 'not_clicked', 'opened', 'not_opened', 'reached_goal']), days, ...scope }),
      ],
      operators,
    ),
    // EM-631, with days as engagement has them: events are deleted with time.
    z.strictObject({ field: z.literal('event'), name: customEventNameSchema, operator: z.enum(['performed', 'not_performed']), days, times: z.int().min(1, 'At least once.').max(SEGMENT_LIMITS.times, `At most ${SEGMENT_LIMITS.times.toLocaleString('en-US')} times.`).default(1) }),
  ],
  { error: (issue) => (issue.code === 'invalid_union' ? `This is not a field of a segment. The fields are ${SEGMENT_FIELDS.join(', ')}.` : undefined) },
);

const match = z.enum(['all', 'any']).default('all');
const group = z.strictObject({
  match,
  rules: z.array(segmentRuleSchema).min(1, 'A group needs a rule. Without one it would hold for everyone.').max(SEGMENT_LIMITS.rules, `At most ${SEGMENT_LIMITS.rules} rules in a group.`),
});
export const segmentDefinitionSchema = z.strictObject({
  match,
  groups: z.array(group).min(1, 'A segment needs a rule. Without one it would select everyone.').max(SEGMENT_LIMITS.groups, `At most ${SEGMENT_LIMITS.groups} groups.`),
});

export type SegmentRule = z.infer<typeof segmentRuleSchema>;
export type SegmentDefinition = z.infer<typeof segmentDefinitionSchema>;
export type SegmentProblem = { path: string; message: string };

/** EM-063: the definition in its canonical form, or each mistake with its place, such as `groups.0.rules.1.value`. */
export function readSegment(input: unknown): { ok: true; definition: SegmentDefinition } | { ok: false; problems: SegmentProblem[] } {
  const read = segmentDefinitionSchema.safeParse(input);
  if (read.success) return { ok: true, definition: read.data };
  return { ok: false, problems: read.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })) };
}

/** For whoever writes one without the editor: the API document and MCP. */
export const SEGMENT_REFERENCE = `\`{match: "all"|"any", groups: [{match: "all"|"any", rules: [rule]}]}\`: 1 to 5 groups of 1 to 10 rules. A rule is \`{field, operator, value}\`:
- address, addressDomain, firstName, lastName, company, language, timezone: equals, not_equals, contains, not_contains, starts_with, ends_with, one_of (value: an array), exists, not_exists (no value). Whatever the case.
- attribute, with \`key\`: the same, and with a number greater, greater_or_equal, less, less_or_equal; with a time before, after (value: RFC 3339 or a day), within_last, more_than_ago (\`days\` in place of value). "3" and 3 are different values.
- tag: equals (carries it), not_equals, one_of, exists, not_exists.
- list, with \`list\` (ID or key): equals, not_equals, one_of with pending, subscribed or unsubscribed; exists, not_exists.
- subscribedAt, with \`list\`, and createdAt: before, after, within_last, more_than_ago.
- source: equals, not_equals, one_of with user, key, import, bulk or public_page. trackingChoice: the same with unknown, granted or refused. userId: exists, not_exists.
- engagement, about marketing messages: received, not_received, with optional \`days\`; clicked, not_clicked, opened, not_opened, reached_goal, with \`days\`. Optional \`list\` and \`sending\` narrow it. Opens and clicks are known only of people who accepted individual tracking.
- event, what your backend reported, with its \`name\` and \`days\`: performed, not_performed. \`times\`: so many times at least, 1 when left out; not_performed is fewer.
A missing value makes a rule false, except not_equals, not_contains and not_exists.`;
