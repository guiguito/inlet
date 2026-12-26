import { z } from 'zod';
import { EVENT_NAME_PATTERN, PARAM_KEY_PATTERN } from '../analytics-core.js';
import { sanitizeText } from '../text.js';
import { contentSchema } from './blocks.js';
import { domainToAscii } from './address.js';
import { languageSchema, tagSchema } from './contact.js';
import { CUSTOM_EVENT_NAME_PATTERN, type CustomEventParams } from './custom-events.js';
import { GUARD, type GuardMeasure } from './reputation.js';
import { segmentDefinitionSchema } from './segments.js';
import { KEY_PATTERN } from './tags.js';

/**
 * Issues and campaigns, both "sendings": their states (EM-217), what a person edits of one (EM-470,
 * EM-600 to EM-626), its waves (EM-262, EM-610 to EM-614) and its groups (EM-618, EM-626). Pure.
 */

// --- States -----------------------------------------------------------------

export const SENDING_STATES = ['draft', 'scheduled', 'held', 'sending', 'paused', 'sent', 'stopped', 'failed'] as const;
export type SendingState = (typeof SENDING_STATES)[number];

export const HELD_REASONS = ['audience_grew', 'preflight_failed', 'events_missing', 'key_sending_off', 'restored_from_backup', 'wave_held'] as const;
export type HeldReason = (typeof HELD_REASONS)[number];

/** What is kept beside the reason: the checks that failed, the number confirmed and the one there is now, or what is known of its messages. */
export type HeldDetails = { checks?: { check: string; message: string }[]; confirmed?: number; recipients?: number; accepted?: number; silent?: number; failed?: number; unknown?: number;
  /** EM-153, of one held because key sending was turned off: what it goes back to once confirmed. Its next wave was on hold; the guard had paused it; no news of its messages arrived. */
  waveHeld?: true; guard?: true; eventsMissing?: true;
  /** What it was paused by, for one held whatever it was doing (EM-153, section 11): the pause is over once somebody lets it go on, so whoever does is told of it first. Absent of one that was not paused, and of those held before this was kept. */
  paused?: { by: 'person' | 'guard'; /** When a person's would have ended by itself. */ until: string | null; /** EM-263: why the guard paused it. */ figures: GuardPause | null };
  /** Section 11, of one that a backup brought back: what a person said, from before the work it asks for until that work is done. */
  hadLeft?: boolean };

/** EM-263: why the guard paused a sending: what passed which limit, and where most of it came from. A source is named when its own share passes the limit. */
export type GuardPause = Record<GuardMeasure, { crossed: boolean; count: number; of: number; limitPercent: number }> & {
  domains: { domain: string; count: number; of: number }[];
  imports: { importId: string; count: number; of: number }[];
  /** EM-612: a person had put its next wave on hold, and it goes back to that when it is resumed. */
  waveHeld?: boolean;
};

/** EM-217's table. A change of state is conditional on the one it leaves. */
export const NEXT_SENDING_STATE: Record<SendingState, readonly SendingState[]> = {
  draft: ['scheduled', 'sending'],
  scheduled: ['draft', 'scheduled', 'sending', 'held'],
  held: ['sending', 'scheduled', 'draft', 'stopped'],
  sending: ['paused', 'held', 'sent', 'stopped', 'failed'],
  paused: ['sending', 'stopped', 'held'],
  sent: [],
  stopped: [],
  failed: ['draft'],
};

// --- Audience ---------------------------------------------------------------

/** Without what `jsonb` would refuse. */
const written = z.string().overwrite(sanitizeText);
const reference = written.min(1).max(100);
const references = z.array(reference).max(100).default([]);
const tags = z.array(tagSchema).max(100).default([]);

/** What follows the `@` of an address, as addresses are stored. */
const domains = z.array(written.refine((value) => domainToAscii(value) !== null, 'Give a domain such as example.com.').overwrite((value) => domainToAscii(value) ?? value)).max(100).default([]);

/** EM-601: who of the list, or of everyone for a service campaign. A segment saved or rules written in place, not both. */
export const audienceSchema = z.strictObject({
  segmentId: reference.optional(),
  rules: segmentDefinitionSchema.optional(),
  tags,
  exclude: z.strictObject({ lists: references, segments: references, tags, sendings: references, /** EM-263: whoever these imports subscribed, and the addresses of these domains. */ imports: references, domains }).prefault({}),
}).refine((audience) => audience.segmentId === undefined || audience.rules === undefined, { path: ['rules'], message: 'Give a saved segment or rules, not both.' });
export type Audience = z.infer<typeof audienceSchema>;

// --- Plans ------------------------------------------------------------------

const release = z.enum(['by_hand', 'by_itself']);
/** EM-612: a step may be released otherwise than the rest of its plan. */
const own = { release: release.optional() };

const waveStep = z.union([
  z.strictObject({ percent: z.int().min(1).max(100), ...own }),
  z.strictObject({ people: z.int().min(1), ...own }),
  z.strictObject({ rest: z.literal(true), ...own }),
], 'A wave is {percent: 1 to 100}, {people: 1 or more} or {rest: true}, with release "by_hand" or "by_itself" when it has its own.');
export type WaveStep = z.infer<typeof waveStep>;

/** EM-612: by hand, or by itself `everyMinutes` after the wave before was handed over. */
const releaseShape = (everyMinutes: number) => ({
  release: release.default('by_itself'),
  everyMinutes: z.int().min(1).max(10_080).default(everyMinutes),
});

/** EM-611: the sizes of the waves, ending with everyone left; or `{warmup: true}`, one wave of each day of the domain's warm-up. */
export const planSchema = z.union([
  z.strictObject({
    steps: z.array(waveStep).min(1).max(20).refine((steps) => steps.findIndex((step) => 'rest' in step) === steps.length - 1, 'A plan ends with {rest: true}, everyone left, and names it once.'),
    ...releaseShape(240),
  }),
  z.strictObject({ warmup: z.literal(true), ...releaseShape(1_440) }),
], 'Give a plan: {steps, release, everyMinutes}, or {warmup: true} to follow the warm-up of the domain.');
export type Plan = z.infer<typeof planSchema>;

const planOfSteps = (steps: WaveStep[], everyMinutes = 240): Plan => ({ steps, release: 'by_itself', everyMinutes });
const percents = (...all: number[]): Plan => planOfSteps([...all.map((percent) => ({ percent })), { rest: true }]);

/** EM-611: the plans offered, the default first. The fifth follows the warm-up: `{warmup: true}`. */
export const WAVE_PLANS: readonly Plan[] = [percents(5, 15, 30), percents(10, 25), percents(20), percents(2, 8, 20, 35)];
/** One wave of everybody. */
export const AT_ONCE: Plan = planOfSteps([{ rest: true }]);

/** EM-262: the first tenth of a sending at once, 500 people at least, then the rest 30 minutes later. Null at 2,000 or fewer. */
export function firstTenth(people: number): Plan | null {
  return people <= 2_000 ? null : planOfSteps([{ people: Math.max(500, Math.round(people / 10)) }, { rest: true }], 30);
}

/**
 * The plan a sending leaves by: its own, or at once, with the first tenth where EM-262 asks and nobody skipped it.
 * A plan whose first step is everyone left is at once too, and what it released by hand still is.
 */
export function planOf({ plan, skipFirstTenth }: Pick<SendingDraft, 'plan' | 'skipFirstTenth'>, people: number): Plan {
  if (plan && !('steps' in plan && 'rest' in plan.steps[0]!)) return plan;
  const tenth = skipFirstTenth ? null : firstTenth(people);
  if (tenth === null || plan === null) return tenth ?? plan ?? AT_ONCE;
  return { ...tenth, release: releaseOfWave(plan, 1) };
}

/**
 * EM-612: how wave `wave` of a plan, counted from 1, is released. `planSteps` drops only waves at the end, when nobody
 * remains, so a wave keeps the number of its step; one past the last step is part of everyone left.
 */
export const releaseOfWave = (plan: Plan, wave: number): 'by_hand' | 'by_itself' =>
  ('steps' in plan ? plan.steps[Math.min(wave, plan.steps.length) - 1]!.release : undefined) ?? plan.release;

/** EM-614: the people of one step when `left` of `people` remain. Rounded to the nearest person, at least one, never more than remain. */
export function waveSize(step: WaveStep, people: number, left: number): number {
  if ('rest' in step) return left;
  return Math.min(left, 'people' in step ? step.people : Math.max(1, Math.round((people * step.percent) / 100)));
}

/**
 * The people of each wave, `people` being the staged audience, holdout excepted. They sum to it and none is empty.
 * A plan that follows the warm-up needs `volumes`, the domain's daily volumes from today on; after the last day the
 * rest leaves at once.
 */
export function planSteps(plan: Plan, people: number, volumes?: readonly number[]): number[] {
  if ('warmup' in plan && volumes === undefined) throw new TypeError('A plan that follows the warm-up needs the daily volumes.');
  const steps: readonly WaveStep[] = 'warmup' in plan ? [...volumes!.map((volume) => ({ people: volume })), { rest: true }] : plan.steps;
  const waves: number[] = [];
  let left = people;
  for (const step of steps) {
    const size = waveSize(step, people, left);
    if (size > 0) waves.push(size);
    left -= size;
  }
  return waves;
}

// --- Groups -----------------------------------------------------------------

/**
 * EM-618, EM-626: how many are held out, take part in the test, and get each version. The test is a share of those
 * who can take part: of the people not held out, `canTakePart` are those whose language both versions have (EM-617),
 * all of them when it is left out. Exact counts by rounding, so a group may round to nobody.
 */
export function groupSizes(people: number, { holdoutPercent, sharePercent, splitPercent, canTakePart }: { holdoutPercent: number; sharePercent: number; splitPercent: number; canTakePart?: number }): { heldOut: number; test: number; a: number; b: number } {
  const heldOut = Math.round((people * holdoutPercent) / 100);
  const test = Math.round(((canTakePart ?? people - heldOut) * sharePercent) / 100);
  const a = Math.round((test * splitPercent) / 100);
  return { heldOut, test, a, b: test - a };
}

/** EM-151: how many may receive a sending without another confirmation: a tenth or ten people over the number confirmed, whichever is larger. */
export const mostRecipients = (confirmed: number): number => Math.floor(confirmed + Math.max(10, confirmed / 10));
export const audienceGrew = (confirmed: number, now: number): boolean => now > mostRecipients(confirmed);

/** EM-620: the bounds of the frequency cap, and what is proposed when it is switched on. */
export type FrequencyCap = { messages: number; days: number };
export const FREQUENCY_CAP = { messagesMax: 50, daysMax: 90, proposed: { messages: 2, days: 7 } } as const;

// --- A test of two versions --------------------------------------------------

/** One line of a header or of a name. */
const line = z.string().overwrite((value) => sanitizeText(value).replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, ' ').trim()).max(500);

const testShape = {
  /** EM-618: the share, of those who can take part, who do. */
  sharePercent: z.int().min(1).max(100).default(20),
  /** Of those, the share that gets A. */
  splitPercent: z.int().min(10).max(90).default(50),
  choose: z.union([
    z.literal('person'),
    z.strictObject({ by: z.enum(['goal', 'clicks']), afterHours: z.int().min(1).max(168) }),
  ], 'The winner is chosen by "person", or by {by: "goal" or "clicks", afterHours: 1 to 168}.').default('person'),
};

/** EM-617: A is the sending as written; `b` is what differs. What is still empty is for pre-flight to say. */
export const testSchema = z.discriminatedUnion('what', [
  z.strictObject({ what: z.literal('subject'), b: z.strictObject({ subjects: z.record(languageSchema, line).default({}) }).prefault({}), ...testShape }),
  z.strictObject({ what: z.literal('sender_name'), b: z.strictObject({ senderName: line.default('') }).prefault({}), ...testShape }),
  z.strictObject({ what: z.literal('content'), b: z.strictObject({ content: contentSchema.default({}) }).prefault({}), ...testShape }),
]);
export type SendingTest = z.infer<typeof testSchema>;

// --- Goals ------------------------------------------------------------------

const goalShape = (event: RegExp, key: RegExp) => ({
  event: z.string().regex(event, 'This is not the name of an event.'),
  param: z.strictObject({
    key: z.string().regex(key, 'This is not the name of a parameter.'),
    operator: z.enum(['equals', 'not_equals', 'contains', 'greater', 'less']),
    value: z.union([written.max(500), z.number(), z.boolean()]),
  }).refine(
    ({ operator, value }) => (operator === 'contains' ? typeof value === 'string' : operator === 'greater' || operator === 'less' ? typeof value === 'number' : true),
    { path: ['value'], message: 'contains takes a text; greater and less take a number.' },
  ).optional(),
  windowHours: z.int().min(1).max(2_160).default(168),
});

/** EM-624: an event of the contact, or of the linked analytics database, within a window after the message. */
export const goalSchema = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('custom'), ...goalShape(CUSTOM_EVENT_NAME_PATTERN, KEY_PATTERN) }),
  z.strictObject({ source: z.literal('analytics'), ...goalShape(EVENT_NAME_PATTERN, PARAM_KEY_PATTERN) }),
]);
export type Goal = z.infer<typeof goalSchema>;

const folded = (value: unknown): unknown => (typeof value === 'string' ? value.normalize('NFC').toLowerCase() : value);

/** Whether an event is the one a goal asks for, by its name and its parameter, compared as a segment compares (EM-062): whatever the case, a number with a number only, and one that is missing is only "not equal". */
export function reachesGoal({ event, param }: Goal, { name, params }: { name: string; params: CustomEventParams }): boolean {
  if (name !== event) return false;
  if (param === undefined) return true;
  const { operator } = param;
  const [held, value] = [folded(Object.hasOwn(params, param.key) ? params[param.key] : undefined), folded(param.value)];
  if (operator === 'equals') return held === value;
  if (operator === 'not_equals') return held !== value;
  if (operator === 'contains') return typeof held === 'string' && held.includes(value as string);
  return typeof held === 'number' && (operator === 'greater' ? held > (value as number) : held < (value as number));
}

// --- Link parameters --------------------------------------------------------

const utmValue = written.trim().min(1).max(100);

/** EM-606. `campaign` null: the sending's key. */
export const linkParamsSchema = z.strictObject({
  on: z.boolean().default(true),
  source: utmValue.default('inlet'),
  medium: utmValue.default('email'),
  campaign: utmValue.nullable().default(null),
});
export type LinkParams = z.infer<typeof linkParamsSchema>;

/** What `withLinkParams` appends for a sending of this key, or nothing when its parameters are off. */
export const utmOf = ({ on, source, medium, campaign }: LinkParams, key: string): Record<string, string> | undefined =>
  on ? { utm_source: source, utm_medium: medium, utm_campaign: campaign ?? key } : undefined;

/** A tag as written, whose quoted fallback may hold `?`, `#` or `}`. */
const TAG = /\{\{(?:"[^"]*"|[^"}]|\}(?!\}))*\}\}/g;

/**
 * EM-606: the parameters added to an `http` or `https` address, as text: nothing already there is read or encoded
 * again, so merge tags stay, and a `#fragment` stays last. An address that already has one of them, one that is
 * wholly a tag (Inlet's own links are), `mailto:` and `tel:` are left as they are.
 */
export function withLinkParams(address: string, params: Readonly<Record<string, string>>): string {
  const names = Object.keys(params);
  if (names.length === 0 || !/^https?:\/\//i.test(address)) return address;
  // Same length, so that a position in one is a position in the other.
  // An `&` written as an entity is masked too: the `#` of `&#38;` begins no fragment.
  const bare = address.replace(TAG, (tag) => '_'.repeat(tag.length)).replace(/&(?:amp|#0*38|#x0*26);/gi, (entity) => `&${'_'.repeat(entity.length - 2)};`);
  const hash = bare.indexOf('#');
  const end = hash === -1 ? address.length : hash;
  const before = bare.slice(0, end);
  // `;` ends the entity that an author's HTML has for `&`.
  if (names.some((name) => new RegExp(`[?&;]${name}=`, 'i').test(before))) return address;
  const separator = !before.includes('?') ? '?' : /(\?|&|&_+;)$/.test(before) ? '' : '&';
  const query = names.map((name) => `${name}=${encodeURIComponent(params[name]!).replace(/'/g, '%27')}`).join('&');
  return `${address.slice(0, end)}${separator}${query}${address.slice(end)}`;
}

// --- The draft --------------------------------------------------------------

const tracking = z.enum(['off', 'total', 'individual']);
const percent = (max: number) => z.number().positive().max(max).nullable();

/** Everything a person edits of a sending, without the defaults, so that a patch holds only what it was given. */
const fields = {
  name: line.pipe(z.string().max(200)),
  content: contentSchema,
  test: testSchema.nullable(),
  stream: z.enum(['marketing', 'service']),
  listId: reference.nullable(),
  senderId: reference.nullable(),
  /** In place of the sender's own name. Null: its own. */
  senderName: line.nullable(),
  brandId: reference.nullable(),
  audience: audienceSchema,
  /** Null: at once, with the first tenth where EM-262 asks. See `planOf`. */
  plan: planSchema.nullable(),
  skipFirstTenth: z.boolean(),
  /** EM-626: 0 for none. */
  holdoutPercent: z.int().min(0).max(50),
  goal: goalSchema.nullable(),
  /** Null: the database's. A sending may only be stricter. */
  tracking: z.strictObject({ clicks: tracking, opens: tracking }).nullable(),
  /** EM-260: percentages of this sending's own guard. Null: the database's. */
  guard: z.strictObject({ bouncePercent: percent(GUARD.bounces.maxPercent), complaintPercent: percent(GUARD.complaints.maxPercent) }).nullable(),
  links: linkParamsSchema,
  /** EM-620: exempt from the frequency cap. */
  capExempt: z.boolean(),
  /** An issue's: whether it has a page. */
  public: z.boolean(),
};

export const sendingDraftSchema = z.strictObject({
  name: fields.name.default(''),
  content: fields.content.default({}),
  test: fields.test.default(null),
  stream: fields.stream.default('marketing'),
  listId: fields.listId.default(null),
  senderId: fields.senderId.default(null),
  senderName: fields.senderName.default(null),
  brandId: fields.brandId.default(null),
  audience: fields.audience.prefault({}),
  plan: fields.plan.default(null),
  skipFirstTenth: fields.skipFirstTenth.default(false),
  holdoutPercent: fields.holdoutPercent.default(0),
  goal: fields.goal.default(null),
  tracking: fields.tracking.default(null),
  guard: fields.guard.default(null),
  links: fields.links.prefault({}),
  capExempt: fields.capExempt.default(false),
  public: fields.public.default(true),
});
export type SendingDraft = z.infer<typeof sendingDraftSchema>;

/**
 * What is sent of a draft, once frozen. An issue takes its list, its sender and its brand from its newsletter, and these three choices
 * (EM-451, EM-470, EM-474): they are those of the moment it was scheduled or sent. So are the names of the list, by language, of any sending that has one: its footer shows
 * them, and `{{list_name}}` is one. `language` is the default of the email database, whose name a reader of any other gets.
 */
export type SendingVersion = SendingDraft & { newsletter?: { defaultLanguage: string; frequencyCap: boolean; quietHours: boolean }; list?: { language: string; names: Record<string, string> } };

/** A change of some fields, each replaced whole: `{...draft, ...patch}`. */
export const sendingPatchSchema = z.strictObject(fields).partial();
export type SendingPatch = z.infer<typeof sendingPatchSchema>;
