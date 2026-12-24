import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { emailLists, emailMessages, type EmailDatabaseRow } from '../../src/db/schema.js';
import { createMessage, lockMessages } from '../../src/services/email/states.js';
import { asAdmin, createProject } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { countersAndTruth, databaseRow } from '../setup/mail.js';
import { fill, linkOf, press, visit } from '../setup/public.js';

/**
 * What readers do on the public pages, twice (Email PRD EM-031, EM-034, EM-040 to EM-045, EM-057, EM-251): in
 * tabs opened at any time before, on links of several messages, while the team changes the same people, and two at
 * once. Random sequences are played on the server and on the small model below, written from the PRD. After
 * each step the two agree on every subscription, opt-out, choice and figure.
 *
 * `INLET_MODEL_SEQUENCES=300 INLET_MODEL_SEED=1` plays more of them, or one that failed again.
 */
const SEQUENCES = Number(process.env['INLET_MODEL_SEQUENCES'] ?? 8);
const SEED = Number(process.env['INLET_MODEL_SEED'] ?? 1);
const STEPS = 40;
const REASONS = ['too_many', 'not_relevant', 'never_signed_up', 'other'];

type State = 'pending' | 'subscribed' | 'unsubscribed';
type List = { id: string; public: boolean; doubleOptIn: boolean };
type Message = { id: string; list: string; left: boolean; reason: string | null };
/** One page as it was shown: what `was.…` says, and what is ticked. */
type Tab = { page: string; shown: string[]; on: string[]; name: string; tracking: string; paused: boolean };

class Person {
  subs: Record<string, State> = {};
  /** The consent records of its lists, by the act that wrote them. */
  records: { act: number; list: string; state: State | 'removed' }[] = [];
  out: string[] = [];
  everything = false;
  tracking = 'unknown';
  name = '';
  paused = false;
  messages: Message[] = [];
  act = 0;
  constructor(readonly address: string) {}
}

class Model {
  constructor(readonly lists: List[]) {}
  private set(who: Person, list: string, state: State | null): boolean {
    if ((who.subs[list] ?? null) === state) return false;
    if (state === null) delete who.subs[list];
    else who.subs[list] = state;
    who.records.push({ act: who.act, list, state: state ?? 'removed' });
    return true;
  }
  private leave(who: Person, list: string): boolean {
    if (!who.out.includes(list)) who.out.push(list);
    return this.set(who, list, 'unsubscribed');
  }
  /** EM-043: back on that list alone. */
  private join(who: Person, list: string) {
    who.out = who.out.filter((one) => one !== list);
    who.everything = false;
    this.set(who, list, 'subscribed');
  }
  private count(message: Message, left: boolean) {
    if (left) message.left = true;
    else Object.assign(message, { left: false, reason: null });
  }
  private mayReturn(who: Person, id: string): boolean {
    if (who.subs[id] !== 'unsubscribed') return false;
    const [last, before] = who.records.filter(({ list }) => list === id).reverse();
    return this.lists.find((list) => list.id === id)!.public || (last!.state === 'unsubscribed' && before?.state === 'subscribed');
  }

  shown = (who: Person) => this.lists.filter((list) => list.public || who.subs[list.id] === 'subscribed' || who.subs[list.id] === 'pending').map(({ id }) => id);

  save(who: Person, tab: Tab, wanted: { on: string[]; name: string; tracking: string; pause: '30' | 'none' | null }, message: Message) {
    who.act += 1;
    let left = false;
    for (const id of this.shown(who)) {
      if (!tab.shown.includes(id) || tab.on.includes(id) === wanted.on.includes(id)) continue;
      if (!wanted.on.includes(id)) left = this.leave(who, id) || left;
      else if (this.lists.find((list) => list.id === id)!.public || who.subs[id] === 'pending') this.join(who, id);
    }
    if (left) this.count(message, true);
    if (wanted.name !== tab.name) who.name = wanted.name;
    if (wanted.tracking !== tab.tracking) who.tracking = wanted.tracking;
    if (wanted.pause === '30') who.paused = true;
    if (wanted.pause === 'none' && tab.paused) who.paused = false;
  }
  leaveList(who: Person, message: Message) {
    who.act += 1;
    const known = who.out.includes(message.list);
    if (this.leave(who, message.list) || !known) this.count(message, true);
  }
  /** Answers the lists that an undo on the page that follows gives back. */
  leaveAll(who: Person, message: Message): string[] {
    who.act += 1;
    const ended = this.lists.filter(({ id }) => who.subs[id] === 'subscribed').map(({ id }) => id);
    const changed = Object.keys(who.subs).map((id) => this.leave(who, id)).some(Boolean);
    if (changed || !who.everything) {
      who.everything = true;
      this.count(message, true);
      return ended;
    }
    const last = who.records.at(-1);
    return who.records.flatMap(({ act, list, state }, at) => (act === last?.act && state === 'unsubscribed' && who.records.slice(0, at).filter((one) => one.list === list).at(-1)?.state === 'subscribed' ? [list] : []));
  }
  undo(who: Person, message: Message, ended: string[] | null) {
    who.act += 1;
    let undone = false;
    for (const id of ended ?? [message.list]) {
      if (!this.mayReturn(who, id)) continue;
      this.join(who, id);
      undone = true;
    }
    if (ended && !undone && who.everything) {
      who.everything = false;
      undone = true;
    }
    if (undone) this.count(message, false);
  }
  reason(message: Message, reason: string) {
    if (message.left) message.reason = reason;
  }
  /** By the team, who undoes no unsubscribe (EM-032). */
  team(who: Person, id: string, wish: 'subscribed' | 'asked' | 'unsubscribed' | 'removed') {
    who.act += 1;
    if (wish === 'unsubscribed') this.leave(who, id);
    else if (wish === 'removed') {
      if (who.subs[id] !== 'unsubscribed') this.set(who, id, null);
    } else if (who.subs[id] !== 'subscribed' && who.subs[id] !== 'unsubscribed' && !who.out.includes(id) && !who.everything) {
      this.set(who, id, wish === 'asked' && this.lists.find((list) => list.id === id)!.doubleOptIn ? 'pending' : 'subscribed');
    }
  }
}

/** Numbers from 0 to 1, the same for the same seed (mulberry32). */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe('the public pages, against a model of their rules', () => {
  let h: Harness;
  let projectId: string;
  beforeAll(async () => {
    h = await createHarness();
    await h.reset();
    projectId = await createProject(h, 'Shop');
  });
  afterAll(() => h.close());

  it.each(Array.from({ length: SEQUENCES }, (_, index) => SEED + index))('sequence %i', async (seed) => {
    const next = random(seed);
    const chance = (p: number) => next() < p;
    const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
    const databaseId = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: `Pages ${seed}` })).json().id as string;
    const database: EmailDatabaseRow = await databaseRow(h.ctx, databaseId);
    const call = async (method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => {
      const answer = await asAdmin(h, method, `/v1/email-databases/${databaseId}${path}`, body);
      if (answer.statusCode >= 500) throw new Error(`${path}: ${answer.body}`);
      return answer;
    };
    const [first] = await h.ctx.db.select().from(emailLists).where(eq(emailLists.emailDatabaseId, databaseId));
    const lists: List[] = [{ id: first!.id, public: first!.public, doubleOptIn: first!.doubleOptIn }];
    for (const [name, open, doubleOptIn] of [['News', true, true], ['Beta', false, false], ['Staff', false, true]] as const) lists.push({ id: (await call('POST', '/lists', { name, public: open, doubleOptIn })).json().id, public: open, doubleOptIn });
    const model = new Model(lists);

    // Two people, each with a message of two lists.
    let people = ['a@example.com', 'b@example.com'].map((address) => new Person(address));
    const ids = new Map<string, string>();
    for (const who of people) {
      const contactId = (await call('POST', '/contacts', { address: who.address })).json().contact.id as string;
      ids.set(who.address, contactId);
      for (const list of [lists[0]!, lists[2]!]) {
        const id = `msg_${databaseId.slice(4)}_${who.address[0]}${lists.indexOf(list)}`;
        const at = new Date();
        await h.ctx.db.transaction((tx) => createMessage(tx, {
          id, emailDatabaseId: databaseId, contactId, address: who.address, addressNormalized: who.address, recipientDomain: 'example.com', sendingKind: 'campaign', sendingId: `cmp_${lists.indexOf(list)}`, stream: 'marketing', listId: list.id,
          senderDomain: 'mail.example.com', priority: 3, state: 'delivered', attempts: 1, acceptedAt: at, deliveredAt: at, stateAt: at, createdAt: at,
        }));
        who.messages.push({ id, list: list.id, left: false, reason: null });
      }
    }
    const link = (who: Person, purpose: 'unsubscribe' | 'preferences', message: Message) => linkOf(h.ctx, database, purpose, who.address, { listId: message.list, messageId: message.id, sendingId: message.list === lists[0]!.id ? 'cmp_0' : 'cmp_2' });

    const tabs = new Map(people.map((who): [string, Tab[]] => [who.address, []]));
    /** The pages that followed leaving everything, each with the lists an undo on it gives back. */
    const lefts = new Map(people.map((who): [string, { page: string; ended: string[]; message: number }[]] => [who.address, []]));
    const log: string[] = [];
    let worlds = [people];

    /** `rule` answers false when what the server showed is not what the model expects. */
    type Step = { name: string; person: string; server: () => Promise<unknown>; rule: (who: Person) => boolean | void };
    const step = async (): Promise<Step> => {
      const who = pick(people);
      const at = Math.floor(next() * who.messages.length);
      const message = who.messages[at]!;
      const [preferences, unsubscribe] = [await link(who, 'preferences', message), await link(who, 'unsubscribe', message)];
      const own = tabs.get(who.address)!;
      const kind = pick(['open', 'save', 'save', 'save', 'leave', 'leave', 'undo', 'reason', 'leave all', 'leave all', 'undo all', 'undo all', 'team', 'team', 'team']);
      const make = (name: string, server: Step['server'], rule: Step['rule']): Step => ({ name, person: who.address, server, rule });
      if (kind === 'open' || (kind === 'save' && own.length === 0)) {
        const page = (await visit(h.app, preferences)).body;
        const shown = model.shown(who);
        expect([...page.matchAll(/name="list\.(lst_\w+)"/g)].map(([, id]) => id), log.join('\n')).toEqual(shown);
        const tab: Tab = { page, shown, on: shown.filter((id) => who.subs[id] === 'subscribed'), name: who.name, tracking: who.tracking, paused: who.paused };
        own.push(tab);
        return make('open', async () => undefined, () => undefined);
      }
      if (kind === 'save') {
        const tab = pick(own);
        const wanted = {
          on: tab.shown.filter((id) => tab.on.includes(id) !== chance(0.3)), name: chance(0.2) ? pick(['Ada', 'Zoé', '<b>']) : tab.name,
          tracking: chance(0.3) ? pick(['granted', 'refused']) : tab.tracking, pause: chance(0.2) ? pick(['30', 'none'] as const) : null,
        };
        const fields = fill(tab.page, 'save', {
          ...Object.fromEntries(tab.shown.map((id) => [`list.${id}`, wanted.on.includes(id) ? '1' : null])), first_name: wanted.name, ...(wanted.tracking === 'unknown' ? {} : { tracking: wanted.tracking }), ...(wanted.pause ? { pause: wanted.pause } : {}),
        });
        return make(`save ${JSON.stringify(wanted)} in ${own.indexOf(tab)}`, async () => expect((await press(h.app, preferences, fields)).statusCode).toBe(200), (person) => model.save(person, tab, wanted, person.messages[at]!));
      }
      if (kind === 'leave') return make(`leave ${at}`, async () => {
        const answer = await press(h.app, unsubscribe, chance(0.5) ? { act: 'leave' } : { 'List-Unsubscribe': 'One-Click' });
        expect(answer.body).toContain('You are unsubscribed.');
      }, (person) => model.leaveList(person, person.messages[at]!));
      if (kind === 'undo') return make(`undo ${at}`, () => press(h.app, unsubscribe, { act: 'undo' }), (person) => model.undo(person, person.messages[at]!, null));
      if (kind === 'reason') {
        const reason = pick(REASONS);
        return make(`reason ${at} ${reason}`, () => press(h.app, chance(0.5) ? unsubscribe : preferences, { act: 'reason', reason }), (person) => model.reason(person.messages[at]!, reason));
      }
      if (kind === 'leave all') {
        let ended: string[] = [];
        return make(`leave all ${at}`, async () => {
          const page = (await press(h.app, preferences, { act: 'leave' })).body;
          ended = [fill(page, 'undo').ended ?? []].flat();
          lefts.get(who.address)!.push({ page, ended, message: at });
        }, (person) => model.leaveAll(person, person.messages[at]!).sort().join() === [...ended].sort().join());
      }
      const left = lefts.get(who.address)!;
      if (kind === 'undo all' && left.length > 0) {
        const one = chance(0.7) ? left.at(-1)! : pick(left);
        const url = await link(who, 'preferences', who.messages[one.message]!);
        return make(`undo all ${left.indexOf(one)}`, () => press(h.app, url, fill(one.page, 'undo')), (person) => model.undo(person, person.messages[one.message]!, one.ended));
      }
      const list = pick(lists);
      const wish = pick(['subscribed', 'subscribed', 'asked', 'unsubscribed', 'removed'] as const);
      return make(`team ${wish} ${lists.indexOf(list)}`, () => call('POST', `/lists/${list.id}/subscriptions`, { contactId: ids.get(who.address), ...(wish === 'asked' ? {} : wish === 'subscribed' ? { consent: 'Asked by mail' } : { state: wish }) }), (person) => model.team(person, list.id, wish));
    };

    /** The server as the model tells a person. */
    const read = async (who: Person) => {
      const contactId = ids.get(who.address)!;
      const [row] = (await h.ctx.db.execute<{ subs: Record<string, State>; out: string[] | null; name: string | null; tracking: string; paused: boolean; suppressed: boolean; proven: Record<string, string> }>(sql`
        select c.first_name as name, c.tracking_choice as tracking, coalesce(c.marketing_paused_until > now(), false) as paused,
          coalesce((select jsonb_object_agg(s.list_id, s.state) from email_subscriptions s where s.contact_id = c.id), '{}') as subs,
          (select array_agg(o.subject order by o.subject) from email_opt_outs o where o.email_database_id = c.email_database_id and o.address_hash = c.address_hash) as out,
          exists (select 1 from email_suppressions u where u.email_database_id = c.email_database_id and u.address_normalized = c.address_normalized and u.lifted_at is null) as suppressed,
          coalesce((select jsonb_object_agg(r.list_id, r.state) from (select distinct on (list_id) list_id, state from email_consent_records where contact_id = c.id and list_id is not null order by list_id, id desc) r where r.state <> 'removed'), '{}') as proven
        from email_contacts c where c.id = ${contactId}`)).rows;
      const messages = (await h.ctx.db.select().from(emailMessages).where(eq(emailMessages.contactId, contactId)).orderBy(emailMessages.id)).filter(({ sendingKind }) => sendingKind === 'campaign');
      return { ...row!, out: row!.out ?? [], messages: messages.map(({ id, unsubscribedAt, unsubscribeReason }) => ({ id, left: unsubscribedAt !== null, reason: unsubscribeReason })) };
    };
    const told = (who: Person) => ({
      subs: who.subs, proven: who.subs, out: [...who.out, ...(who.everything ? ['unsubscribed_all'] : [])].sort(), suppressed: who.everything, name: who.name || null, tracking: who.tracking, paused: who.paused,
      messages: who.messages.map(({ id, left, reason }) => ({ id, left, reason })),
    });

    for (let n = 0; n < STEPS; n += 1) {
      const one = await step();
      const other = chance(0.3) ? await step() : null;
      log.push(`${n} ${one.person} ${one.name}${other ? ` | ${other.person} ${other.name}` : ''}`);
      const where = `sequence ${seed}, after:\n${log.join('\n')}`;
      // Two at once end as one after the other, whichever was first. What cannot be told apart yet is kept.
      await Promise.all([one, other].map((act) => act?.server()));
      const server = await Promise.all(people.map(read));
      const ends = worlds.flatMap((world) => (other ? [[one, other], [other, one]] : [[one]]).map((order) => {
        const after = structuredClone(world).map((plain) => Object.assign(new Person(plain.address), plain));
        const said = order.map(({ person, rule }) => rule(after.find(({ address }) => address === person)!));
        return { after, as: !said.includes(false) };
      }));
      worlds = ends.filter(({ after, as }) => as && isDeepStrictEqual(server, after.map(told))).map(({ after }) => after);
      if (worlds.length === 0) {
        expect(server, where).toEqual(ends[0]!.after.map(told));
        throw new Error(`An undo would give back other lists, ${where}`);
      }
      worlds = [...new Map(worlds.map((world) => [JSON.stringify(world.map(({ records }) => records.map(({ list, state, act }) => [list, state, act]))), world])).values()].slice(0, 8);
      people = worlds[0]!;
      const { counted, truth } = await countersAndTruth(h.ctx, databaseId);
      expect(counted, where).toEqual(truth);
    }
    expect(await h.ctx.db.transaction((tx) => lockMessages(tx, people.flatMap(({ messages }) => messages.map(({ id }) => id))))).toHaveLength(4);
  });
});
