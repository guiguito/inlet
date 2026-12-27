import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { emailContacts, emailContactTags, emailCustomEvents, emailDatabases, emailMessages, emailRecipients, emailSubscriptions, type EmailDatabaseRow } from '../../src/db/schema.js';
import { boundedRead, checkSegment, segmentSql } from '../../src/services/email/segment-sql.js';
import { segmentUseCounters } from '../../src/services/email/segments.js';
import { emailPeople } from '../setup/email.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';

/**
 * Segments (Email PRD EM-060 to EM-064, EM-067, EM-068, EM-019). The SQL is compared with `holds`, a
 * second reading of the PRD that shares no code with it, on random contacts and random definitions.
 *
 * `INLET_SEGMENT_DEFINITIONS=5000 INLET_SEGMENT_SEED=7` compares more of them, or one run again.
 */
const DEFINITIONS = Number(process.env['INLET_SEGMENT_DEFINITIONS'] ?? 1_000);
const SEED = Number(process.env['INLET_SEGMENT_SEED'] ?? 1);
const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const DAY = 86_400_000;

type Message = { sending: string; list: string | null; kind: string; stream: string; test: boolean; tracked: boolean; state: string; accepted: number; opened: number | null; clicked: number | null; goal: number | null };
type Person = {
  id: string; address: string; domain: string; firstName: string | null; lastName: string | null; company: string | null; language: string | null; timezone: string | null; source: string; userId: string | null; tracking: string; created: number;
  attributes: Record<string, string | number | boolean>; tags: string[]; subs: Record<string, { state: string; since: number }>;
  received: { sending: string; list: string | null; kind: string; at: number }[]; messages: Message[];
  events: { name: string; at: number }[];
};

// --- The PRD, read a second time ---------------------------------------------

const same = (a: string, b: string) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
const low = (a: string) => a.normalize('NFC').toLowerCase();
/** Values that have a canonical form are compared in it. */
const canonical = (one: string) => (one === 'fr_ca' ? 'fr-CA' : one.replace(/m(ü|u\u0308)nchen/i, 'xn--mnchen-3ya'));
function onText(value: string | null, operator: string, raw: any): boolean {
  const given = typeof raw === 'string' ? canonical(raw) : Array.isArray(raw) ? raw.map(canonical) : raw;
  if (value === null) return ['not_exists', 'not_equals', 'not_contains'].includes(operator);
  if (operator === 'exists') return true;
  if (operator === 'not_exists') return false;
  if (operator === 'one_of') return given.some((one: string) => same(value, one));
  if (operator === 'equals' || operator === 'not_equals') return same(value, given) === (operator === 'equals');
  if (operator === 'starts_with') return low(value).startsWith(low(given));
  if (operator === 'ends_with') return low(value).endsWith(low(given));
  return low(value).includes(low(given)) === (operator === 'contains');
}
function onTime(value: number | null, rule: any): boolean {
  if (value === null) return false;
  const given = rule.value === undefined ? 0 : Date.parse(rule.value.length === 10 ? `${rule.value}T00:00:00Z` : rule.value);
  if (rule.operator === 'before') return value < given;
  if (rule.operator === 'after') return value > given;
  const edge = NOW - rule.days * DAY;
  return rule.operator === 'within_last' ? value >= edge && value <= NOW : value < edge;
}
const readTime = (value: unknown): number | null => (typeof value === 'string' && /^\d{4}-\d\d-\d\d(T\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d))?$/.test(value) && new Date(`${value.slice(0, 10)}T00:00:00Z`).toJSON()?.startsWith(value.slice(0, 10)) ? Date.parse(value.length === 10 ? `${value}T00:00:00Z` : value) : null);
function onAttribute(value: string | number | boolean | undefined, rule: any): boolean {
  const { operator, value: given } = rule;
  const equal = (one: unknown) => (typeof value === 'string' && typeof one === 'string' ? same(value, one) : value === one);
  switch (operator) {
    case 'exists': return value !== undefined;
    case 'not_exists': return value === undefined;
    case 'equals': return equal(given);
    case 'not_equals': return !equal(given);
    case 'one_of': return given.some(equal);
    case 'greater': return typeof value === 'number' && value > given;
    case 'greater_or_equal': return typeof value === 'number' && value >= given;
    case 'less': return typeof value === 'number' && value < given;
    case 'less_or_equal': return typeof value === 'number' && value <= given;
    case 'contains': case 'not_contains': case 'starts_with': case 'ends_with': return onText(typeof value === 'string' ? value : null, operator, given);
    default: return onTime(readTime(value), rule);
  }
}
function onSet(held: string[], operator: string, given: any): boolean {
  if (operator === 'exists') return held.length > 0;
  if (operator === 'not_exists') return held.length === 0;
  const wanted = operator === 'one_of' ? given : [given];
  return held.some((one) => wanted.some((other: string) => same(one, other))) === (operator !== 'not_equals');
}
function onEngagement(person: Person, rule: any): boolean {
  const since = rule.days === undefined ? -Infinity : NOW - rule.days * DAY;
  const inScope = (one: { sending: string; list: string | null; kind: string }) => ['issue', 'campaign', 'flow'].includes(one.kind) && (rule.sending !== undefined || one.list !== null) && (rule.list === undefined || one.list === rule.list) && (rule.sending === undefined || one.sending === rule.sending);
  const got = person.received.some((one) => inScope(one) && one.at >= since);
  if (rule.operator === 'received') return got;
  if (rule.operator === 'not_received') return !got;
  const messages = person.messages.filter((one) => inScope(one) && (rule.sending !== undefined || one.stream === 'marketing') && !one.test);
  if (rule.operator === 'reached_goal') return messages.some((one) => one.goal !== null && one.goal >= since);
  if (person.tracking !== 'granted') return false;
  const known = messages.filter((one) => one.tracked);
  const kind = rule.operator.endsWith('opened') ? 'opened' : 'clicked';
  const did = known.some((one) => one[kind] !== null && one[kind]! >= since);
  if (!rule.operator.startsWith('not_')) return did;
  return !did && known.some((one) => ['accepted', 'delivered'].includes(one.state) && one.accepted >= since);
}
function ruleHolds(person: Person, rule: any): boolean {
  switch (rule.field) {
    case 'address': return onText(person.address, rule.operator, rule.value);
    case 'addressDomain': return onText(person.domain, rule.operator, rule.value);
    case 'firstName': case 'lastName': case 'company': case 'language': case 'timezone': return onText(person[rule.field as 'company'], rule.operator, rule.value);
    case 'userId': return (person.userId !== null) === (rule.operator === 'exists');
    case 'source': return onSet([person.source], rule.operator, rule.value);
    case 'trackingChoice': return onSet([person.tracking], rule.operator, rule.value);
    case 'tag': return onSet(person.tags, rule.operator, rule.value);
    case 'attribute': return onAttribute(Object.hasOwn(person.attributes, rule.key) ? person.attributes[rule.key] : undefined, rule);
    case 'list': return onSet(person.subs[rule.list] ? [person.subs[rule.list]!.state] : [], rule.operator, rule.value);
    case 'createdAt': return onTime(person.created, rule);
    case 'subscribedAt': return onTime(person.subs[rule.list]?.state === 'subscribed' ? person.subs[rule.list]!.since : null, rule);
    case 'event': return (person.events.filter((one) => one.name === rule.name && one.at >= NOW - rule.days * DAY).length >= (rule.times ?? 1)) === (rule.operator === 'performed');
    default: return onEngagement(person, rule);
  }
}
const holds = (person: Person, definition: any): boolean => {
  const join = (how: string, all: boolean[]) => (how === 'any' ? all.some(Boolean) : all.every(Boolean));
  return join(definition.match, definition.groups.map((group: any) => join(group.match, group.rules.map((rule: any) => ruleHolds(person, rule)))));
};

// --- Random people and definitions -------------------------------------------

let state = SEED >>> 0;
const random = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const chance = (p: number) => random() < p;
const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
const some = <T>(from: readonly T[], p: number): T[] => from.filter(() => chance(p));

const NAMES = ['Ada', 'ADA', 'ada lovelace', 'Élodie', 'e\u0301lodie', '100%', 'a_b', 'back\\slash', "O'Hara", 'x'];
const PIECES = ['a', 'AD', '%', '_', '\\', 'é', "'", 'love', ' ', '100%'].filter((one) => one.trim());
const LANGUAGES = ['fr', 'fr-CA', 'en', 'pt-BR'];
const ZONES = ['Europe/Paris', 'America/New_York'];
const DOMAINS = ['example.com', 'mail.example.com', 'xn--mnchen-3ya.example'];
const TAGS = ['Beta', 'VIP', 'à voir'];
const KEYS = ['plan', 'seats', 'since', 'on'];
const VALUES: (string | number | boolean)[] = ['pro', 'PRO', 'Free', '3', 3, 3.5, -1, 0, 1e21, true, false, 'true', '', '2026-12-20T00:00:00Z', '2026-12-20T09:30:00.250+02:00', '2026-12-20', '2026-02-30', '2026-02-30T00:00:00Z', 'yesterday', 'now', '2025-01-01', '2027-01-01T00:00:00Z'];
const SENDINGS = ['iss_1', 'cmp_1', 'flw_1', 'cmp_service'];
const EVENTS = ['order_paid', 'visited'];
const WINDOWS = [1, 7, 30, 90, 200];
/** Never on the edge of a window, where the milliseconds of both would have to agree. */
const past = (most: number) => NOW - Math.floor(random() * most * DAY) - 1_000;

function person(i: number, lists: string[]): Person {
  const domain = pick(DOMAINS);
  const messages: Message[] = Array.from({ length: chance(0.6) ? Math.floor(random() * 4) : 0 }, () => {
    const sending = pick(SENDINGS);
    const accepted = past(300);
    const reaction = () => (chance(0.4) ? Math.min(NOW - 1, accepted + Math.floor(random() * 5 * DAY)) : null);
    const [opened, clicked] = [reaction(), reaction()];
    return {
      sending, list: sending === 'cmp_service' ? null : pick(lists), kind: sending === 'iss_1' ? 'issue' : sending === 'flw_1' ? 'flow' : 'campaign', stream: sending === 'cmp_service' ? 'service' : 'marketing', test: chance(0.1), tracked: chance(0.7), state: pick(['accepted', 'delivered', 'delivered', 'bounced', 'unknown']), accepted, opened, clicked, goal: reaction(),
    };
  });
  return {
    id: `ctc_${String(i).padStart(4, '0')}`, address: `p${i}@${domain}`, domain, firstName: chance(0.7) ? pick(NAMES) : null, lastName: chance(0.5) ? pick(NAMES) : null, company: chance(0.4) ? pick(NAMES) : null, language: chance(0.6) ? pick(LANGUAGES) : null, timezone: chance(0.5) ? pick(ZONES) : null, source: pick(['user', 'key', 'import']), userId: chance(0.5) ? `u${i}` : null, tracking: pick(['unknown', 'granted', 'granted', 'refused']), created: past(400),
    attributes: Object.fromEntries(some(KEYS, 0.6).map((key) => [key, pick(VALUES)])), tags: some(TAGS, 0.3), subs: Object.fromEntries(some(lists, 0.6).map((list) => [list, { state: pick(['pending', 'subscribed', 'subscribed', 'unsubscribed']), since: past(400) }])),
    // Recipients outlive messages (EM-142), so some have no message any more.
    received: [...new Map([...messages.filter((one) => !one.test).map((one) => ({ sending: one.sending, list: one.list, kind: one.kind, at: one.accepted })), ...(chance(0.3) ? [{ sending: 'iss_1', list: lists[0]!, kind: 'issue', at: past(900) }] : [])].map((one) => [one.sending, one])).values()],
    messages,
    events: Array.from({ length: chance(0.5) ? Math.floor(random() * 6) : 0 }, () => ({ name: pick(EVENTS), at: past(300) })),
  };
}

/** Some addresses that exist, once people do. */
let known: string[] = [];

function rule(lists: string[]): Record<string, unknown> {
  const time = () => (chance(0.5) ? { operator: pick(['before', 'after']), value: pick(['2026-12-20', '2026-11-01T10:00:00Z', '2026-12-20T09:30:00+02:00', '2027-06-01']) } : { operator: pick(['within_last', 'more_than_ago']), days: pick(WINDOWS) });
  const set = (from: readonly unknown[]) => (chance(0.3) ? { operator: 'one_of', value: [pick(from), pick(from)] } : { operator: pick(['equals', 'not_equals']), value: pick(from) });
  const presence = () => ({ operator: pick(['exists', 'not_exists']) });
  const parts = (of: readonly string[] = PIECES) => ({ operator: pick(['contains', 'not_contains', 'starts_with', 'ends_with']), value: pick(of) });
  const text = (from: readonly unknown[], of?: readonly string[]) => pick([() => set(from), presence, () => parts(of)])();
  const field = pick(['address', 'addressDomain', 'firstName', 'lastName', 'company', 'language', 'timezone', 'source', 'tag', 'attribute', 'attribute', 'attribute', 'list', 'userId', 'createdAt', 'subscribedAt', 'trackingChoice', 'engagement', 'engagement', 'engagement', 'event', 'event']);
  switch (field) {
    case 'address': return { field, ...text([...known.map((one) => one.toUpperCase()), 'P3@münchen.example'], ['p1', 'P2', 'p11', '@MAIL', '.example', 'le.com', '_']) };
    case 'addressDomain': return { field, ...text([...DOMAINS, 'München.example'], ['mail', 'EXAMPLE', '.com', '-']) };
    case 'language': return { field, ...text([...LANGUAGES, 'fr_ca'], ['fr', 'ca', '-']) };
    case 'timezone': return { field, ...text(ZONES, ['europe', 'York', '/', '_']) };
    case 'source': return { field, ...set(['user', 'key', 'import']) };
    case 'trackingChoice': return { field, ...set(['unknown', 'granted', 'refused']) };
    case 'userId': return { field, ...presence() };
    case 'tag': return { field, ...(chance(0.3) ? presence() : set([...TAGS, 'BETA', 'nobody'])) };
    case 'list': return { field, list: pick(lists), ...(chance(0.3) ? presence() : set(['pending', 'subscribed', 'unsubscribed'])) };
    case 'createdAt': return { field, ...time() };
    case 'subscribedAt': return { field, list: pick(lists), ...time() };
    case 'attribute': return { field, key: pick(KEYS), ...pick([() => set(VALUES.filter((value) => value !== '')), presence, () => parts(['p', 'RO', '2026', 'Z', 'e', '%']), time, () => ({ operator: pick(['greater', 'greater_or_equal', 'less', 'less_or_equal']), value: pick([3, 0, 3.5, -2, 1e21]) })])() };
    case 'engagement': {
      const scope = pick([() => ({}), () => ({ list: pick(lists) }), () => ({ sending: pick(SENDINGS) })])();
      if (chance(0.3)) return { field, operator: pick(['received', 'not_received']), ...(chance(0.5) ? { days: pick(WINDOWS) } : {}), ...scope };
      return { field, operator: pick(['clicked', 'not_clicked', 'opened', 'not_opened', 'reached_goal']), days: pick(WINDOWS), ...scope };
    }
    case 'event': return { field, name: pick(EVENTS), operator: pick(['performed', 'not_performed']), days: pick(WINDOWS), ...(chance(0.5) ? { times: pick([1, 2, 3]) } : {}) };
    default: return { field, ...text(NAMES) };
  }
}
const definition = (lists: string[]) => ({ match: pick(['all', 'any']), groups: Array.from({ length: 1 + Math.floor(random() * 3) }, () => ({ match: pick(['all', 'any']), rules: Array.from({ length: 1 + Math.floor(random() * 3) }, () => rule(lists)) })) });

describe('email segments', () => {
  let h: Harness;
  let projectId: string;
  let database: EmailDatabaseRow;
  let lists: { id: string; key: string }[];
  let people: Person[];
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${database.id}${path}`, body);
  const api = () => emailPeople(call as never);
  const one = (rule: unknown) => ({ groups: [{ rules: [rule] }] });
  const problemsOf = (response: { statusCode: number; json: () => any }) => {
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('segment_invalid');
    return response.json().error.details.map((detail: { path: string }) => detail.path);
  };

  beforeAll(async () => {
    h = await createHarness();
    h.ctx.now = () => NOW;
    projectId = await createProject(h, 'Shop');
    const { id } = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: 'Harbour' })).json();
    [database] = (await h.ctx.db.select().from(emailDatabases).where(eq(emailDatabases.id, id))) as [EmailDatabaseRow];
    await api().list({ name: 'Beta', doubleOptIn: false });
    lists = await api().lists();
    const ids = lists.map((list) => list.id);
    people = Array.from({ length: 250 }, (_, i) => person(i, ids));
    known = people.slice(0, 8).map((p) => p.address);
    const db = h.ctx.db;
    await db.insert(emailContacts).values(
      people.map((p) => ({ id: p.id, emailDatabaseId: id, address: p.address.toUpperCase().replace(/@.*/, `@${p.domain}`), addressNormalized: p.address, addressHash: p.id, firstName: p.firstName, lastName: p.lastName, company: p.company, language: p.language, timezone: p.timezone, source: p.source as 'user', userId: p.userId, trackingChoice: p.tracking as 'granted', attributes: p.attributes, createdAt: new Date(p.created) })),
    );
    await db.insert(emailContactTags).values(people.flatMap((p) => p.tags.map((tag) => ({ contactId: p.id, tag, tagNormalized: tag.normalize('NFC').toLowerCase(), emailDatabaseId: id }))));
    await db.insert(emailSubscriptions).values(people.flatMap((p) => Object.entries(p.subs).map(([listId, sub]) => ({ contactId: p.id, listId, state: sub.state as 'pending', since: new Date(sub.since), source: 'user' as const }))));
    await db.insert(emailRecipients).values(people.flatMap((p) => p.received.map((r) => ({ contactId: p.id, sendingId: r.sending, sendingKind: r.kind as 'issue', listId: r.list, receivedAt: new Date(r.at) }))));
    await db.insert(emailCustomEvents).values(people.flatMap((p) => p.events.map((one, i) => ({ emailDatabaseId: id, eventId: `${p.id} ${i}`, contactId: p.id, name: one.name, occurredAt: new Date(one.at) }))));
    await db.execute(sql`insert into email_event_names (email_database_id, name) values (${id}, 'order_paid'), (${id}, 'visited')`);
    await db.execute(sql`insert into email_attribute_keys (email_database_id, key, observed_types) select ${id}, unnest(array['plan', 'seats', 'since', 'on']), array['string', 'number', 'boolean', 'instant'] union all values (${id}, 'size', array['number']), (${id}, 'renewal', array['instant'])`);
    // What has been sent: a rule may name nothing else. Flows have a table of their own with Release 12.
    await db.execute(sql`insert into email_sendings (id, email_database_id, kind, name, state, draft, audience_size) select unnest(${sql.param(SENDINGS)}::text[]), ${id}, 'campaign', 'Sent', 'sent', '{}', 250`);
    // One message a sending and person: the queue allows no second (9.1).
    for (const p of people) p.messages = [...new Map(p.messages.map((m) => [m.sending, m])).values()];
    const at = (time: number | null) => (time === null ? null : new Date(time));
    const messages = people.flatMap((p) => p.messages.map((m, n) => ({ m, id: `msg_${p.id}_${n}`, p })));
    await db.insert(emailMessages).values(
      messages.map(({ m, id: messageId, p }) => ({ id: messageId, emailDatabaseId: id, contactId: p.id, address: p.address, addressNormalized: p.address, recipientDomain: p.domain, sendingKind: m.kind as 'issue', sendingId: m.sending, enrolmentId: messageId, step: 's', stream: m.stream as 'marketing', listId: m.list, senderDomain: 'test.inlet', priority: 3, state: m.state as 'accepted', onTestConnection: m.test, trackedIndividually: m.tracked, acceptedAt: at(m.accepted), lastOpenedAt: at(m.opened), lastClickedAt: at(m.clicked), goalReachedAt: at(m.goal) })),
    );
  });
  afterAll(() => h.close());

  const selected = async (input: unknown) => {
    const checked = await checkSegment(h.ctx.db, h.ctx.env.limits, database, input);
    const rows = await h.ctx.db.select({ id: emailContacts.id }).from(emailContacts).where(and(eq(emailContacts.emailDatabaseId, database.id), segmentSql(checked, { databaseId: database.id, now: new Date(NOW) }))).orderBy(emailContacts.id);
    return { checked, ids: rows.map((row) => row.id) };
  };

  it('select what the PRD says, on random contacts and definitions (EM-061, EM-062, EM-064)', async () => {
    const ids = lists.map((list) => list.id);
    const covered = new Map<string, Set<boolean>>();
    for (let i = 0; i < DEFINITIONS; i += 1) {
      const input = definition(ids);
      const { ids: found } = await selected(input);
      expect(found, `definition ${i} of seed ${SEED}: ${JSON.stringify(input)}`).toEqual(people.filter((p) => holds(p, input)).map((p) => p.id));
      for (const r of input.groups.flatMap((group) => group.rules)) {
        const key = `${r['field']} ${r['operator']}`;
        const seen = covered.get(key) ?? covered.set(key, new Set()).get(key)!;
        for (const p of people) seen.add(ruleHolds(p, r));
      }
    }
    // The run means something only if each operator both held and did not.
    // Every contact has an address, and with it a domain.
    const oneSided = [...covered].filter(([key, seen]) => seen.size < 2 && !/^address.* (not_)?exists$/.test(key)).map(([key]) => key);
    expect(oneSided).toEqual([]);
    expect(covered.size).toBeGreaterThan(80);
  });

  it('makes a missing value false, except for not_exists, not_equals and not_contains (EM-062)', async () => {
    const without = people.filter((p) => p.company === null).map((p) => p.id);
    for (const [operator, value, expected] of [['equals', 'x', false], ['contains', 'x', false], ['starts_with', 'x', false], ['ends_with', 'x', false], ['one_of', ['x'], false], ['exists', undefined, false], ['not_exists', undefined, true], ['not_equals', 'x', true], ['not_contains', 'x', true]] as const) {
      const { ids } = await selected(one({ field: 'company', operator, ...(value === undefined ? {} : { value }) }));
      expect(without.every((id) => ids.includes(id)), operator).toBe(expected);
      expect(without.some((id) => ids.includes(id)), operator).toBe(expected);
    }
  });

  it.each([
    [{}, ['groups']],
    [{ groups: [] }, ['groups']],
    [{ groups: [{ rules: [] }] }, ['groups.0.rules']],
    [{ groups: [{ rules: [{ field: 'userId', operator: 'exists' }] }, { match: 'any', rules: [] }] }, ['groups.1.rules']],
    [{ match: 'every', groups: [{ rules: [{ field: 'userId', operator: 'exists' }] }] }, ['match']],
    [{ groups: Array.from({ length: 6 }, () => ({ rules: [{ field: 'userId', operator: 'exists' }] })) }, ['groups']],
    [{ groups: [{ rules: Array.from({ length: 11 }, () => ({ field: 'userId', operator: 'exists' })) }] }, ['groups.0.rules']],
    [one({ field: 'plan', operator: 'equals', value: 'pro' }), ['groups.0.rules.0.field']],
    [one({ field: 'crashGroup', operator: 'hit', value: 'cgr_1' }), ['groups.0.rules.0.field']],
    [one({ field: 'attribute', key: '', operator: 'not_equals', value: 'pro' }), ['groups.0.rules.0.key']],
    [one({ field: 'attribute', operator: 'not_equals', value: 'pro' }), ['groups.0.rules.0.key']],
    [one({ field: 'attribute', key: 'plna', operator: 'not_equals', value: 'pro' }), ['groups.0.rules.0.key']],
    [one({ field: 'attribute', key: 'seats', operator: 'greater', value: '3' }), ['groups.0.rules.0.value']],
    [one({ field: 'firstName', operator: 'matches', value: 'a' }), ['groups.0.rules.0.operator']],
    [one({ field: 'firstName', operator: 'not_contains', value: '' }), ['groups.0.rules.0.value']],
    [one({ field: 'firstName', operator: 'one_of', value: [] }), ['groups.0.rules.0.value']],
    [one({ field: 'address', operator: 'not_equals', value: 'nobody' }), ['groups.0.rules.0.value']],
    [one({ field: 'language', operator: 'not_equals', value: 'zz-nope' }), ['groups.0.rules.0.value']],
    // What a field can never hold would make its negation hold for everyone.
    [one({ field: 'addressDomain', operator: 'not_contains', value: '@example.com' }), ['groups.0.rules.0.value']],
    [one({ field: 'address', operator: 'not_contains', value: 'münchen' }), ['groups.0.rules.0.value']],
    [one({ field: 'language', operator: 'not_contains', value: 'fr_CA' }), ['groups.0.rules.0.value']],
    [one({ field: 'timezone', operator: 'not_contains', value: 'New York' }), ['groups.0.rules.0.value']],
    [one({ field: 'attribute', key: 'size', operator: 'not_equals', value: '3' }), ['groups.0.rules.0.value']],
    [one({ field: 'attribute', key: 'size', operator: 'not_equals', value: true }), ['groups.0.rules.0.value']],
    [one({ field: 'attribute', key: 'size', operator: 'not_contains', value: '3' }), ['groups.0.rules.0.value']],
    [one({ field: 'attribute', key: 'renewal', operator: 'not_equals', value: 3 }), ['groups.0.rules.0.value']],
    [one({ field: 'attribute', key: 'plan', operator: 'not_equals', value: 'pro ' }), ['groups.0.rules.0.value']],
    [one({ field: 'list', list: 'gone', operator: 'not_equals', value: 'subscribed' }), ['groups.0.rules.0.list']],
    [one({ field: 'engagement', operator: 'not_received', sending: 'cmp_gone' }), ['groups.0.rules.0.sending']],
    [one({ field: 'engagement', operator: 'not_received', lits: 'beta' }), ['groups.0.rules.0']],
    [one({ field: 'engagement', operator: 'not_opened' }), ['groups.0.rules.0.days']],
    [one({ field: 'engagement', operator: 'clicked', days: 396 }), ['groups.0.rules.0.days']],
    [one({ field: 'createdAt', operator: 'before', value: 'yesterday' }), ['groups.0.rules.0.value']],
  ])('refuses %j as segment_invalid, naming the path (EM-063, EM-064)', async (input, paths) => {
    const total = (await api().search({ limit: 1 })).total;
    expect(total).toBe(250);
    expect(problemsOf(await call('POST', '/segments', { name: 'S', definition: input }))).toEqual(paths);
    expect(problemsOf(await call('POST', '/segments/preview', { definition: input }))).toEqual(paths);
    expect((await call('GET', '/segments')).json().segments).toEqual([]);
  });

  it('a rule that names a service campaign tells who received it from who did not', async () => {
    const received = people.filter((p) => p.received.some((one) => one.sending === 'cmp_service')).map((p) => p.id);
    expect(received.length).toBeGreaterThan(10);
    const asked = async (operator: string) => (await selected(one({ field: 'engagement', operator, sending: 'cmp_service' }))).ids;
    expect(await asked('received')).toEqual(received);
    expect(await asked('not_received')).toEqual(people.map((p) => p.id).filter((id) => !received.includes(id)));
    // Of no sending by name, it is not marketing (EM-064).
    const service = people.filter((p) => p.received.length > 0 && p.received.every((one) => one.sending === 'cmp_service')).map((p) => p.id);
    expect(service.length).toBeGreaterThan(0);
    expect((await selected(one({ field: 'engagement', operator: 'not_received' }))).ids).toEqual(expect.arrayContaining(service));
    // Under a list it was not sent to, "received none" would hold for everyone.
    expect(problemsOf(await call('POST', '/segments/preview', { definition: one({ field: 'engagement', operator: 'not_received', sending: 'cmp_service', list: lists[0]!.id }) }))).toEqual(['groups.0.rules.0.list']);
  });

  it('compares a name as contacts store one, whatever was pasted with it', async () => {
    const acme = people.filter((p) => p.company === 'Ada').length;
    expect(acme).toBeGreaterThan(0);
    const total = async (rule: Record<string, unknown>) => (await selected(one({ field: 'company', ...rule }))).ids.length;
    expect(await total({ operator: 'not_equals', value: ' Ada\n' })).toBe(await total({ operator: 'not_equals', value: 'Ada' }));
    expect(await total({ operator: 'one_of', value: ['\tada lovelace '] })).toBe(await total({ operator: 'equals', value: 'ada lovelace' }));
    expect(await total({ operator: 'not_contains', value: 'ada\tlove' })).toBe(await total({ operator: 'not_contains', value: 'ada love' }));
    // A negation is trimmed, which leaves more people out; elsewhere a space means what it says.
    expect(await total({ operator: 'not_contains', value: 'Ada ' })).toBe(await total({ operator: 'not_contains', value: 'ada' }));
    expect(await total({ operator: 'starts_with', value: 'ada ' })).toBe(await total({ operator: 'equals', value: 'ada lovelace' }));
  });

  it('is saved, changed, copied, used as a filter and deleted (EM-060, EM-068, EM-019)', async () => {
    const saved = await call('POST', '/segments', { name: ' Pro ', definition: { groups: [{ rules: [{ field: 'attribute', key: 'plan', operator: 'equals', value: 'pro' }, { field: 'list', list: 'beta', operator: 'equals', value: 'subscribed' }] }] } });
    expect(saved.statusCode).toBe(201);
    const beta = lists.find((list) => list.key === 'beta')!.id;
    // The list by its ID: another one created later under the same key is not this one.
    expect(saved.json()).toMatchObject({ id: expect.stringMatching(/^seg_/), name: 'Pro', description: '', problems: [], definition: { match: 'all', groups: [{ match: 'all', rules: [{}, { list: beta }] }] } });
    const { id } = saved.json();
    const expected = people.filter((p) => holds(p, saved.json().definition));
    expect(expected.length).toBeGreaterThan(0);
    const preview = (await call('POST', '/segments/preview', { segmentId: id })).json();
    expect(preview.total).toBe(expected.length);
    expect(preview.tracking).toBeNull();
    expect(preview.contacts.map((c: { id: string }) => c.id)).toEqual(expected.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1)).slice(0, 25).map((p) => p.id));
    const found = await api().search({ segment: id, limit: 200 });
    expect(found.total).toBe(expected.length);
    expect((await api().search({ segment: id, language: 'fr' })).total).toBe(expected.filter((p) => p.language?.startsWith('fr')).length);
    expect(errorCode(await call('POST', '/contacts/search', { segment: 'seg_none' }))).toBe('not_found');

    const copy = (await call('POST', `/segments/${id}/duplicate`)).json();
    expect(copy).toMatchObject({ name: 'Pro (copy)', definition: saved.json().definition });
    expect((await call('PATCH', `/segments/${copy.id}`, { definition: one({ field: 'userId', operator: 'exists' }) })).json()).toMatchObject({ name: 'Pro (copy)', definition: { groups: [{ rules: [{ field: 'userId' }] }] } });
    expect(problemsOf(await call('PATCH', `/segments/${copy.id}`, { definition: { groups: [] } }))).toEqual(['groups']);
    expect((await call('GET', '/segments')).json().segments.map((segment: { name: string }) => segment.name)).toEqual(['Pro', 'Pro (copy)']);

    // EM-068, for Release 11: what depends on a segment counts itself here.
    segmentUseCounters.push(async (_, databaseId, segmentId) => (databaseId === database.id && segmentId === copy.id ? 1 : 0));
    try {
      expect(errorCode(await call('DELETE', `/segments/${copy.id}`))).toBe('segment_in_use');
    } finally {
      segmentUseCounters.pop();
    }
    expect((await call('DELETE', `/segments/${copy.id}`)).json()).toEqual({ deleted: true });
    expect((await call('GET', `/segments/${copy.id}`)).statusCode).toBe(404);
    await call('DELETE', `/segments/${id}`);
  });

  it('never widens when a list it names has gone: it is invalid until corrected (EM-037)', async () => {
    const list = await api().list({ name: 'Trials', doubleOptIn: false });
    const segment = (await call('POST', '/segments', { name: 'Not in trials', definition: one({ field: 'list', list: 'trials', operator: 'not_equals', value: 'subscribed' }) })).json();
    expect((await call('POST', '/segments/preview', { segmentId: segment.id })).json().total).toBe(250);
    await call('DELETE', `/lists/${list.id}?confirm=Trials`);
    expect((await api().list({ name: 'Trials', doubleOptIn: false })).id).not.toBe(list.id);
    expect(problemsOf(await call('POST', '/segments/preview', { segmentId: segment.id }))).toEqual(['groups.0.rules.0.list']);
    expect(problemsOf(await call('POST', '/contacts/search', { segment: segment.id }))).toEqual(['groups.0.rules.0.list']);
    expect((await call('GET', `/segments/${segment.id}`)).json().problems).toEqual([{ path: 'groups.0.rules.0.list', message: expect.stringContaining(list.id) }]);
    await call('DELETE', `/segments/${segment.id}`);
  });

  it('says how many contacts a rule on opens or clicks can judge (EM-064)', async () => {
    const input = { match: 'any', groups: [{ rules: [{ field: 'engagement', operator: 'not_opened', days: 90 }] }, { rules: [{ field: 'userId', operator: 'exists' }, { field: 'engagement', operator: 'clicked', days: 7, list: 'beta' }] }] };
    const { tracking, total } = (await call('POST', '/segments/preview', { definition: input })).json();
    const beta = lists.find((list) => list.key === 'beta')!.id;
    const canJudge = (days: number, list?: string) => people.filter((p) => ruleHolds(p, { field: 'engagement', operator: 'not_opened', days, list }) || (p.tracking === 'granted' && p.messages.some((m) => m.stream === 'marketing' && !m.test && m.tracked && ['accepted', 'delivered'].includes(m.state) && m.accepted >= NOW - days * DAY && (list === undefined || m.list === list)))).length;
    expect(tracking).toEqual({ contacts: 250, acceptTracking: people.filter((p) => p.tracking === 'granted').length, rules: [{ path: 'groups.0.rules.0', contacts: canJudge(90) }, { path: 'groups.1.rules.1', contacts: canJudge(7, beta) }] });
    expect(total).toBeGreaterThan(0);
  });

  it('stops a read that takes too long, and says so', async () => {
    const slow = boundedRead(h.ctx, (tx) => tx.execute(sql`select pg_sleep(5)`), 50);
    await expect(slow).rejects.toMatchObject({ code: 'query_limit_exceeded', status: 503 });
    expect((await h.ctx.db.execute(sql`show statement_timeout`)).rows).toEqual([{ statement_timeout: '0' }]);
  });

  it('binds what it is given and never writes it into the query', async () => {
    const hostile = `x'; drop table email_contacts; --`;
    const checked = await checkSegment(h.ctx.db, h.ctx.env.limits, database, { groups: [{ rules: [{ field: 'firstName', operator: 'not_contains', value: hostile }, { field: 'attribute', key: 'plan', operator: 'one_of', value: [hostile, 3] }, { field: 'tag', operator: 'equals', value: hostile }] }] });
    const query = h.ctx.db.select().from(emailContacts).where(segmentSql(checked, { databaseId: database.id, now: new Date(NOW) })).toSQL();
    expect(query.sql).not.toContain('drop table');
    expect(query.params.filter((param) => String(param).includes('drop table'))).toHaveLength(3);
  });

  it('holds at most what the deployment allows, reads for a Viewer and writes for a key (EM-007, 7.2)', async () => {
    const key = (await createCredential(h, projectId, 'secret')).secret;
    const publishable = (await createCredential(h, projectId, 'publishable')).secret;
    const url = `/v1/email-databases/${database.id}/segments`;
    const { emailSegmentsMax } = h.ctx.env.limits;
    h.ctx.env.limits.emailSegmentsMax = 1;
    try {
      const body = { name: 'S', definition: one({ field: 'userId', operator: 'exists' }) };
      expect(errorCode(await withKey(h.app, publishable, 'POST', url, body))).toBe('insufficient_scope');
      const { id } = (await withKey(h.app, key, 'POST', url, body)).json();
      expect(errorCode(await withKey(h.app, key, 'POST', url, body))).toBe('email_limit_reached');
      expect((await withKey(h.app, key, 'DELETE', `${url}/${id}`)).statusCode).toBe(200);
    } finally {
      h.ctx.env.limits.emailSegmentsMax = emailSegmentsMax;
    }
  });
});

