import type { AttributeType, SegmentDefinition, SegmentRule } from '@inlet/shared/email';
import { SOURCE_WORDS, STATE_WORDS, TRACKING_WORDS } from './parts';

/**
 * A segment as it is edited (EM-060 to EM-064): every value is text until it is read back, so that a field
 * can be half typed. `readSegment` and the server say what is wrong with it; nothing here decides that.
 */

export type Operator = SegmentRule['operator'];
export type FieldName = SegmentRule['field'];

export type RuleForm = {
  id: number;
  field: FieldName;
  operator: Operator;
  /** Of an attribute: its name, and the type its values are compared as. Of an event: its name. */
  key: string;
  type: AttributeType;
  /** The list a rule is about, or that narrows an engagement rule. */
  list: string;
  /** The issue or the campaign that narrows an engagement rule, in place of a list. */
  sending: string;
  /** One value; for `one_of`, one a line; of an event, how many times. */
  text: string;
  days: string;
  /** Written through the API in a way these fields cannot show, such as texts and numbers mixed: kept as it is. */
  fixed?: SegmentRule;
  touched: boolean;
  /** Added by a press: the keyboard goes to it. */
  added?: boolean;
};
export type GroupForm = { id: number; match: 'all' | 'any'; rules: RuleForm[] };
export type SegmentForm = { match: 'all' | 'any'; groups: GroupForm[] };

const EQUALITY: Operator[] = ['equals', 'not_equals', 'one_of'];
const PRESENCE: Operator[] = ['exists', 'not_exists'];
const TEXT: Operator[] = [...EQUALITY, 'contains', 'not_contains', 'starts_with', 'ends_with', ...PRESENCE];
const TIME: Operator[] = ['within_last', 'more_than_ago', 'before', 'after'];

type Kind = 'text' | 'choice' | 'time' | 'presence' | 'engagement' | 'event';
type Described = { label: string; group: string; kind: Kind; operators: Operator[]; options?: [string, string][] };

export const FIELDS: Record<FieldName, Described> = {
  address: { label: 'Address', group: 'Who they are', kind: 'text', operators: TEXT },
  addressDomain: { label: 'Domain of the address', group: 'Who they are', kind: 'text', operators: TEXT },
  firstName: { label: 'First name', group: 'Who they are', kind: 'text', operators: TEXT },
  lastName: { label: 'Last name', group: 'Who they are', kind: 'text', operators: TEXT },
  company: { label: 'Company', group: 'Who they are', kind: 'text', operators: TEXT },
  language: { label: 'Language', group: 'Who they are', kind: 'text', operators: TEXT },
  timezone: { label: 'Timezone', group: 'Who they are', kind: 'text', operators: TEXT },
  userId: { label: 'User ID', group: 'Who they are', kind: 'presence', operators: PRESENCE },
  attribute: { label: 'Attribute', group: 'What you know of them', kind: 'text', operators: TEXT },
  tag: { label: 'Tag', group: 'What you know of them', kind: 'text', operators: [...EQUALITY, ...PRESENCE] },
  source: { label: 'How they were added', group: 'What you know of them', kind: 'choice', operators: EQUALITY, options: (['user', 'key', 'import', 'bulk', 'public_page'] as const).map((source) => [source, SOURCE_WORDS[source]]) },
  createdAt: { label: 'Added', group: 'What you know of them', kind: 'time', operators: TIME },
  list: { label: 'List', group: 'What they agreed to', kind: 'choice', operators: [...EQUALITY, ...PRESENCE], options: (['subscribed', 'pending', 'unsubscribed'] as const).map((state) => [state, STATE_WORDS[state].toLowerCase()]) },
  subscribedAt: { label: 'Joined a list', group: 'What they agreed to', kind: 'time', operators: TIME },
  trackingChoice: { label: 'Individual tracking', group: 'What they agreed to', kind: 'choice', operators: EQUALITY, options: (['granted', 'refused', 'unknown'] as const).map((choice) => [choice, TRACKING_WORDS[choice].toLowerCase()]) },
  engagement: { label: 'Marketing messages', group: 'What they did', kind: 'engagement', operators: ['received', 'not_received', 'clicked', 'not_clicked', 'opened', 'not_opened', 'reached_goal'] },
  event: { label: 'What your app reported', group: 'What they did', kind: 'event', operators: ['performed', 'not_performed'] },
};
export const FIELD_GROUPS = [...new Set(Object.values(FIELDS).map((field) => field.group))];

const OPERATOR_WORDS: Record<Operator, string> = {
  equals: 'is',
  not_equals: 'is not',
  one_of: 'is one of',
  contains: 'contains',
  not_contains: 'does not contain',
  starts_with: 'starts with',
  ends_with: 'ends with',
  exists: 'is known',
  not_exists: 'is not known',
  greater: 'is more than',
  greater_or_equal: 'is at least',
  less: 'is less than',
  less_or_equal: 'is at most',
  before: 'before',
  after: 'on or after',
  within_last: 'in the last',
  more_than_ago: 'more than',
  received: 'received one',
  not_received: 'received none',
  clicked: 'clicked',
  not_clicked: 'did not click',
  opened: 'opened',
  not_opened: 'did not open',
  reached_goal: 'reached a goal',
  performed: 'did',
  not_performed: 'did not do',
};
/** The same operator reads otherwise beside a tag or a list. */
export function operatorWords(rule: Pick<RuleForm, 'field' | 'operator'>): string {
  const special: Partial<Record<FieldName, Partial<Record<Operator, string>>>> = {
    tag: { equals: 'has', not_equals: 'does not have', one_of: 'has one of', exists: 'has any', not_exists: 'has none' },
    list: { equals: 'they are', not_equals: 'they are not', one_of: 'they are one of', exists: 'they are on it, in any state', not_exists: 'they have no state on it' },
  };
  return special[rule.field]?.[rule.operator] ?? OPERATOR_WORDS[rule.operator];
}

/** The check answers a program too, "use exists or not_exists": a person reads the conditions as this page names them. */
export const inPageWords = (message: string) => 
  message.replace(/\buse (exists or not_exists|ends_with|contains)\b/g, (_, operators: string) => `use ${operators.split(' or ').map((one) => `“${OPERATOR_WORDS[one as Operator]}”`).join(' or ')}`);

const BY_TYPE: Record<AttributeType, Operator[]> = {
  string: TEXT,
  number: [...EQUALITY, 'greater', 'greater_or_equal', 'less', 'less_or_equal', ...PRESENCE],
  boolean: ['equals', 'not_equals', ...PRESENCE],
  instant: [...TIME, ...PRESENCE],
};
export function operatorsOf(rule: Pick<RuleForm, 'field' | 'type' | 'operator'>): Operator[] {
  const operators = rule.field === 'attribute' ? BY_TYPE[rule.type] : FIELDS[rule.field].operators;
  // One an API wrote, such as a goal, stays named.
  return operators.includes(rule.operator) ? operators : [...operators, rule.operator];
}

export const isPresence = (operator: Operator) => PRESENCE.includes(operator);
export const isDays = (operator: Operator) => operator === 'within_last' || operator === 'more_than_ago';
/** Known only within a time, since messages and events are deleted. */
export const isTimed = (operator: Operator) => isTracked(operator) || operator === 'reached_goal';
export const isTracked = (operator: Operator) => ['clicked', 'not_clicked', 'opened', 'not_opened'].includes(operator);
export const lines = (text: string) => [...new Set(text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];

let ids = 0;
export const nextId = () => (ids += 1);

export function newRule(field: FieldName = 'attribute'): RuleForm {
  const type: AttributeType = 'string';
  const described = FIELDS[field];
  const operator = described.operators[0]!;
  return { id: nextId(), field, type, operator, key: '', list: '', sending: '', text: firstValue(described, operator), days: described.kind === 'time' || described.kind === 'event' ? '30' : '', touched: false };
}
export const newGroup = (): GroupForm => ({ id: nextId(), match: 'all', rules: [newRule()] });

const firstValue = (field: Described, operator: Operator) => (field.kind === 'choice' && !isPresence(operator) ? field.options![0]![0] : field.kind === 'event' ? '1' : '');

/** Another operator: a value that still means something is kept. */
export function withOperator(rule: RuleForm, operator: Operator): RuleForm {
  const kind = (one: Operator) => (isPresence(one) ? 'none' : isDays(one) ? 'days' : one === 'one_of' ? 'many' : one === 'before' || one === 'after' ? 'time' : 'one');
  const [from, to] = [kind(rule.operator), kind(operator)];
  const text = from === to || (from === 'one' && to === 'many') ? rule.text : from === 'many' && to === 'one' ? (lines(rule.text)[0] ?? '') : rule.type === 'boolean' && rule.field === 'attribute' ? 'true' : firstValue(FIELDS[rule.field], operator);
  return { ...rule, operator, text, days: rule.days || (isDays(operator) || isTimed(operator) ? '30' : ''), touched: true };
}

export function withType(rule: RuleForm, type: AttributeType): RuleForm {
  const operator = BY_TYPE[type].includes(rule.operator) ? rule.operator : BY_TYPE[type][0]!;
  return { ...rule, type, operator, text: type === rule.type ? rule.text : type === 'boolean' ? 'true' : '', days: rule.days || (isDays(operator) ? '30' : '') };
}

// --- Between the form and the definition ------------------------------------

function typed(type: AttributeType, text: string): string | number | boolean {
  if (type === 'boolean') return text === 'true';
  // What is no number is left as it is typed, for the check to name.
  if (type === 'number' && text.trim() !== '' && Number.isFinite(Number(text))) return Number(text);
  return text;
}

/** The rule as the API takes it. What is not filled in is left for the check to name. */
export function ruleOf(rule: RuleForm): Record<string, unknown> {
  if (rule.fixed) return rule.fixed;
  const { field, operator, list, text } = rule;
  const days = { days: rule.days.trim() === '' ? undefined : Number(rule.days) };
  const base = { field, ...(field === 'attribute' ? { key: rule.key } : {}), ...(field === 'list' || field === 'subscribedAt' || (field === 'engagement' && list) ? { list } : {}), ...(field === 'engagement' && rule.sending ? { sending: rule.sending } : {}), operator };
  if (field === 'event') return { ...base, name: rule.key.trim(), ...days, times: text.trim() === '' ? undefined : Number(text) };
  if (field === 'engagement') return { ...base, ...(isTimed(operator) || days.days !== undefined ? days : {}) };
  if (isPresence(operator)) return base;
  if (isDays(operator)) return { ...base, ...days };
  const read = (value: string) => (field === 'attribute' && operator !== 'before' && operator !== 'after' ? typed(rule.type, value) : value);
  return { ...base, value: operator === 'one_of' ? lines(text).map(read) : read(text) };
}

function formOf(rule: SegmentRule): RuleForm {
  const value: unknown = 'value' in rule ? rule.value : undefined;
  const sample = Array.isArray(value) ? (value[0] as unknown) : value;
  const { operator, field } = rule;
  const type: AttributeType =
    typeof sample === 'number' ? 'number' : typeof sample === 'boolean' ? 'boolean' : field === 'attribute' && TIME.includes(operator) ? 'instant' : 'string';
  const form: RuleForm = {
    id: nextId(),
    field,
    operator,
    key: 'key' in rule ? rule.key : 'name' in rule ? rule.name : '',
    type,
    list: 'list' in rule && rule.list !== undefined ? rule.list : '',
    sending: 'sending' in rule && rule.sending !== undefined ? rule.sending : '',
    text: 'times' in rule ? String(rule.times) : Array.isArray(value) ? value.map(String).join('\n') : value === undefined ? '' : String(value),
    days: 'days' in rule && rule.days !== undefined ? String(rule.days) : '',
    touched: true,
  };
  // The page narrows by one of the two.
  return same(ruleOf(form), rule) && !(form.list && form.sending) ? form : { ...form, fixed: rule };
}

const sorted = (value: object) => JSON.stringify(Object.entries(value).filter(([, one]) => one !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)));
const same = (a: object, b: object) => sorted(a) === sorted(b);

export const definitionOf = (form: SegmentForm) => ({ match: form.match, groups: form.groups.map((group) => ({ match: group.match, rules: group.rules.map(ruleOf) })) });
export const formOfDefinition = (definition: SegmentDefinition): SegmentForm => ({ match: definition.match, groups: definition.groups.map((group) => ({ id: nextId(), match: group.match, rules: group.rules.map(formOf) })) });

/** A rule in words, for the list of segments. */
export function describeRule(rule: SegmentRule, listName: (id: string) => string): string {
  const { field, operator } = rule;
  const options = new Map(FIELDS[field].options);
  const all = 'value' in rule ? (Array.isArray(rule.value) ? rule.value : [rule.value]).map((one) => options.get(String(one)) ?? String(one)) : [];
  const values = all.length > 3 ? `${all.slice(0, 3).join(', ')} or ${all.length - 3} other${all.length === 4 ? '' : 's'}` : all.join(' or ');
  const list = 'list' in rule && rule.list !== undefined ? listName(rule.list) : '';
  const days = 'days' in rule && rule.days !== undefined ? rule.days : undefined;
  const when = days === undefined ? '' : ` ${operator === 'more_than_ago' ? `more than ${days} days ago` : `in the last ${days} days`}`;
  if (field === 'engagement') {
    const did = operator === 'received' ? 'received a marketing message' : operator === 'not_received' ? 'received no marketing message' : operatorWords(rule);
    return `${did}${list && ` of ${list}`}${'sending' in rule && rule.sending ? ` of one ${rule.sending.startsWith('iss_') ? 'issue' : 'campaign'}` : ''}${when}`;
  }
  if (field === 'event') return `${operatorWords(rule)} ${rule.name}${rule.times > 1 ? ` ${rule.times} times` : ''}${when}`;
  if (field === 'list') return operator === 'exists' ? `on ${list}, in any state` : operator === 'not_exists' ? `not on ${list}` : `${operator === 'not_equals' ? 'not ' : ''}${values} on ${list}`;
  const name = field === 'attribute' ? rule.key : field === 'subscribedAt' ? `joined ${list}` : FIELDS[field].label.toLowerCase().replace(/ id$/, ' ID');
  return days === undefined ? [name, operatorWords(rule), values].filter(Boolean).join(' ') : `${name}${when}`;
}
