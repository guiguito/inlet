import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { normalizeAddress } from '@inlet/shared/email';
import { emailContacts, emailDatabases, emailLists, emailMessages, type EmailDatabaseRow, type EmailListRow } from '../../src/db/schema.js';
import type { Proof } from '../../src/services/email/consent.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { runImports } from '../../src/services/email/imports.js';
import { leaveByLink, leaveEverything, personJoins, personLeaves } from '../../src/services/email/subscriptions.js';
import { addressHash, readRefusal, refusalsFor, refusalSql, suppressAddress, type Recipient } from '../../src/services/email/suppressions.js';
import { confirmSecret } from '../../src/services/email/public-tokens.js';
import { press } from '../setup/public.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { asAdmin, createProject, errorCode } from '../setup/api.js';

/**
 * The rules about who may be written to, twice (Email PRD EM-012, EM-023, EM-031 to EM-036, EM-042,
 * EM-043, EM-051 to EM-057). Random sequences of everything that can happen to a few addresses are
 * played on the server and on the small model below, which was written from the PRD and shares no
 * code with it. After each step both must agree on every contact, list, stream and suppression, for
 * one message and for many at once.
 *
 * `INLET_MODEL_SEQUENCES=500 INLET_MODEL_SEED=1` plays more of them, or one that failed again.
 */
const SEQUENCES = Number(process.env['INLET_MODEL_SEQUENCES'] ?? 12);
const SEED = Number(process.env['INLET_MODEL_SEED'] ?? 1);
const STEPS = 35;

const PERSON: Proof = { source: 'public_page', actor: { userId: null, credentialId: null } };
/** Each address in two ways of writing it, one of which is a domain in its own script. */
const ADDRESSES = [['a@example.com', 'A@EXAMPLE.com'], ['b@example.com', ' B@example.com '], ['c@münchen.example', 'C@xn--mnchen-3ya.example'], ['d@example.com', 'D@Example.com']] as const;
const USERS = ['u1', 'u2'];
const REASONS = ['hard_bounce', 'complaint', 'manual', 'unsubscribed_all'];

type State = 'pending' | 'subscribed' | 'unsubscribed';
type Person = { at: number; before: number[]; userId: string | null; subs: Record<string, State>; paused: boolean; id: string; /** EM-032: the lists somebody else asked them to come back to, less than 30 days ago. */ asked: string[] };
type List = { id: string; key: string; doubleOptIn: boolean; also: string[] };
type Wish = { list: string; state: State | 'removed'; consent?: string; askAgain?: boolean };
type Write = { at?: number; userId?: string; changeAddress?: boolean; moveUserId?: boolean; subscriptions: Wish[] };
type Line = { at: number; userId?: string; states: Record<string, State>; reasons: string[] };

class Refused extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** What the PRD says. An address is its place in `ADDRESSES`, and a list its ID. */
class Model {
  people: Person[] = [];
  /** EM-057: what each address left or is suppressed for. */
  out: string[][] = ADDRESSES.map(() => []);
  lists: List[] = [];
  /** EM-035: the confirmations queued, in their order. None leaves here, so an address with one that waits is asked no more. */
  sent: { person: Person; at: number; list: string; waits: boolean; open: boolean }[] = [];

  /** EM-032, EM-035: `returning` is the team asking somebody who left. */
  ask(person: Person, list: string, returning: boolean) {
    if (returning && person.asked.includes(list)) throw new Refused('contact_unsubscribed');
    if (this.sent.some(({ at, waits }) => at === person.at && waits)) return;
    this.sent.push({ person, at: person.at, list, waits: true, open: true });
    if (returning) person.asked.push(list);
  }
  /** The contact is deleted, or moves: what waits does not leave, and its link is dead. */
  silence(person: Person) {
    for (const one of this.sent) if (one.person === person && one.open) Object.assign(one, { waits: false, open: false });
    for (const one of this.sent) if (one.person === person) one.waits = false;
  }
  /** EM-035: a press on the page of a confirmation, whose link works once, while it is still asked. */
  confirm(one: Model['sent'][number]) {
    const list = this.lists.find(({ id }) => id === one.list);
    if (!one.open || !list || !['pending', 'unsubscribed'].includes(one.person.subs[one.list] ?? '')) return;
    one.open = false;
    this.joins(one.person, list);
  }

  /** All or nothing: a refusal leaves the model as it was. */
  attempt(act: () => string[] | void): string[] {
    const before = structuredClone({ people: this.people, out: this.out, sent: this.sent });
    try {
      return act() ?? ['ok'];
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      Object.assign(this, before);
      return [error.code];
    }
  }

  reason = (at: number) => REASONS.find((reason) => this.out[at]!.includes(reason)) ?? null;
  add = (at: number, what: string) => void (this.out[at]!.includes(what) || this.out[at]!.push(what));
  forget = (at: number, what: string) => void (this.out[at] = this.out[at]!.filter((one) => one !== what));
  holder = (at: number) => this.people.find((person) => person.at === at);
  /** EM-023: whoever holds the address, else those who did. */
  concerned = (at: number) => (this.holder(at) ? [this.holder(at)!] : this.people.filter((person) => person.before.includes(at)));

  leave(person: Person, list: string) {
    person.subs[list] = 'unsubscribed';
    this.add(person.at, list);
    // A question about it that waits does not leave any more.
    for (const one of this.sent) if (one.person === person && one.list === list) one.waits = false;
  }
  leaveAll(person: Person) {
    for (const list of Object.keys(person.subs)) this.leave(person, list);
    this.add(person.at, 'unsubscribed_all');
  }
  /** EM-057: a contact at an address takes back what that address had left. */
  takeBack(person: Person) {
    for (const list of this.lists) if (this.out[person.at]!.includes(list.id)) person.subs[list.id] = 'unsubscribed';
    if (this.out[person.at]!.includes('unsubscribed_all')) this.leaveAll(person);
  }
  move(person: Person, to: number) {
    for (const what of this.out[person.at]!) if (what !== 'hard_bounce') this.add(to, what);
    this.silence(person);
    person.before = [...person.before, person.at].filter((at) => at !== to);
    person.at = to;
    this.takeBack(person);
    const reachable = [null, 'unsubscribed_all'].includes(this.reason(to));
    for (const { id, doubleOptIn } of this.lists) {
      if (!doubleOptIn || !['subscribed', 'pending'].includes(person.subs[id] ?? '')) continue;
      person.subs[id] = 'pending';
      if (reachable) this.ask(person, id, false);
    }
  }

  subscribed(person: Person, list: List, confirmed: boolean, many: boolean) {
    person.subs[list.id] = 'subscribed';
    for (const other of this.lists.filter(({ id }) => list.also.includes(id))) {
      if (this.out[person.at]!.includes(other.id) || person.subs[other.id] === 'subscribed') continue;
      if (confirmed || !other.doubleOptIn) person.subs[other.id] = 'subscribed';
      else if (!many) {
        person.subs[other.id] = 'pending';
        this.ask(person, other.id, false);
      }
    }
  }
  joins(person: Person, list: List) {
    this.forget(person.at, list.id);
    const returning = this.out[person.at]!.includes('unsubscribed_all');
    this.forget(person.at, 'unsubscribed_all');
    if (returning) person.subs[list.id] = 'subscribed';
    else if (person.subs[list.id] !== 'subscribed') this.subscribed(person, list, true, false);
  }
  wish(person: Person, { list: id, state, consent, askAgain }: Wish, many: boolean) {
    const list = this.lists.find((one) => one.id === id);
    if (!list) throw new Refused('not_found');
    if (state === 'unsubscribed') return this.leave(person, id);
    if (state === 'removed') {
      if (person.subs[id] !== 'unsubscribed') {
        delete person.subs[id];
        person.asked = person.asked.filter((one) => one !== id);
      }
      return;
    }
    if (person.subs[id] === 'subscribed') return;
    const reason = this.reason(person.at);
    if (reason !== null && reason !== 'unsubscribed_all') throw new Refused('recipient_suppressed');
    if (person.subs[id] === 'unsubscribed' || reason !== null) {
      if (!askAgain || many) throw new Refused('contact_unsubscribed');
      person.subs[id] ??= 'pending';
      this.ask(person, id, true);
    } else if (list.doubleOptIn && consent === undefined) {
      if (many) throw new Refused('validation_failed');
      person.subs[id] = 'pending';
      this.ask(person, id, false);
    } else this.subscribed(person, list, consent !== undefined, many);
  }

  write(input: Write, many: boolean, id: () => string): string[] {
    const { at, userId, moveUserId, changeAddress } = input;
    const byUser = userId === undefined ? undefined : this.people.find((person) => person.userId === userId);
    let person = at === undefined ? byUser : this.holder(at);
    if (at !== undefined && byUser && person !== byUser && !moveUserId) {
      if (person) throw new Refused('contact_conflict');
      if (!changeAddress || many) throw new Refused('address_change_required');
      person = byUser;
      this.move(person, at);
    }
    if (!person) {
      if (at === undefined) throw new Refused('not_found');
      person = { at, before: [], userId: null, subs: {}, paused: false, id: id(), asked: [] };
      this.people.push(person);
      this.takeBack(person);
    }
    return this.finish(person, input, many);
  }
  patch(person: Person, input: Write): string[] {
    if (input.at !== undefined && this.holder(input.at) && this.holder(input.at) !== person) throw new Refused('contact_conflict');
    const byUser = input.userId === undefined ? undefined : this.people.find((one) => one.userId === input.userId);
    if (byUser && byUser !== person && !input.moveUserId) throw new Refused('user_id_taken');
    if (input.at !== undefined && input.at !== person.at) this.move(person, input.at);
    return this.finish(person, input, false);
  }
  private finish(person: Person, { userId, subscriptions }: Write, many: boolean): string[] {
    if (userId !== undefined) {
      for (const other of this.people) if (other.userId === userId) other.userId = null;
      person.userId = userId;
    }
    return ['ok', ...subscriptions.map((wish) => {
      try {
        this.wish(person, wish, many);
        return 'ok';
      } catch (error) {
        if (!many || !(error instanceof Refused)) throw error;
        return error.code;
      }
    })];
  }

  /** EM-018, EM-024: a line of a file, which says itself which lists the contact is on, and brings no others. Answers what it left alone. */
  importLine({ at, states, reasons, userId }: Line, id: () => string): string[] {
    this.write({ at, ...(userId === undefined ? {} : { userId }), subscriptions: [] }, true, id);
    const person = this.holder(at)!;
    const left: string[] = [];
    for (const [list, state] of Object.entries(states)) {
      const held = person.subs[list];
      const reason = this.reason(at);
      if (held === state) continue;
      if (state === 'unsubscribed') this.leave(person, list);
      else if (state === 'pending') {
        if (held === undefined && reason === null) person.subs[list] = 'pending';
      } else if (reason !== null && reason !== 'unsubscribed_all') left.push('recipient_suppressed');
      else if (held === 'unsubscribed' || reason !== null) left.push('contact_unsubscribed');
      else person.subs[list] = 'subscribed';
    }
    for (const reason of reasons) {
      if (this.out[at]!.includes(reason)) continue;
      if (reason === 'unsubscribed_all') this.leaveAll(person);
      else this.add(at, reason);
    }
    return ['ok', ...left];
  }

  /** EM-051 and EM-228, in words. */
  refusal(at: number, person: Person | null, stream: Recipient['stream'], critical: boolean, list: string | null): string | null {
    const reason = this.reason(at);
    if (reason === 'hard_bounce') return reason;
    if ((reason === 'complaint' || reason === 'manual') && !(critical && stream === 'transactional')) return reason;
    if (stream === 'transactional') return null;
    if (!person) return 'contact_deleted';
    if (reason === 'unsubscribed_all') return reason;
    if (stream === 'service') return null;
    if (person.subs[list!] !== 'subscribed') return 'not_subscribed';
    return person.paused ? 'marketing_paused' : null;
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

describe('consent, against a model of its rules', () => {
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
    const { id: databaseId } = (await asAdmin(h, 'POST', `/v1/projects/${projectId}/email-databases`, { name: `Model ${seed}` })).json();
    const [database] = (await h.ctx.db.select().from(emailDatabases).where(eq(emailDatabases.id, databaseId))) as [EmailDatabaseRow];
    const call = async (method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<string[]> => {
      const answer = await asAdmin(h, method, `/v1/email-databases/${databaseId}${path}`, body);
      if (answer.statusCode >= 500) throw new Error(`${path}: ${answer.body}`);
      if (answer.statusCode >= 400) return [errorCode(answer)];
      return ['ok', ...((answer.json().subscriptions ?? []) as unknown[]).map(() => 'ok')];
    };
    const hashes = ADDRESSES.map(([address]) => addressHash(database, normalizeAddress(address)!));
    const model = new Model();
    /** Links are followed long after: of contacts since deleted, from addresses since changed, to lists since gone. */
    const links: { contactId: string; at: number; listId: string | null }[] = [];
    const provider: { at: number; reason: 'hard_bounce' | 'complaint' }[] = [];
    const log: string[] = [];

    const createList = async (key: string, doubleOptIn: boolean, also: string[] = []) => {
      const answer = (await asAdmin(h, 'POST', `/v1/email-databases/${databaseId}/lists`, { name: key, key, doubleOptIn, alsoSubscribeTo: also })).json();
      model.lists.push({ id: answer.id, key, doubleOptIn, also });
      model.lists.sort((a, b) => (a.id < b.id ? -1 : 1));
      return answer.id as string;
    };
    await asAdmin(h, 'DELETE', `/v1/email-databases/${databaseId}/lists/${(await h.ctx.db.select().from(emailLists).where(eq(emailLists.emailDatabaseId, databaseId)))[0]!.id}?confirm=Product%20updates`);
    const [asks, open] = [await createList('asks', true), await createList('open', false)];
    await createList('brings', false, [asks, open]);
    await createList('brings-more', true, [model.lists.find(({ key }) => key === 'brings')!.id, open]);

    const listRow = async (id: string) => (await h.ctx.db.select().from(emailLists).where(eq(emailLists.id, id)))[0] as EmailListRow;
    const person = <T>(who: Person, act: (tx: Parameters<typeof personJoins>[0], contact: typeof emailContacts.$inferSelect) => Promise<T>) =>
      contactTransaction(h.ctx, async (tx) => {
        const [contact] = await tx.select().from(emailContacts).where(eq(emailContacts.id, who.id)).for('update');
        return act(tx, contact!);
      });
    const wishes = (): Wish[] => Array.from({ length: pick([0, 1, 1, 1, 2]) }, () => ({ list: chance(0.03) ? 'lst_nope' : pick(model.lists).id, state: pick(['subscribed', 'subscribed', 'subscribed', 'subscribed', 'unsubscribed', 'removed'] as const), ...(chance(0.5) ? { consent: 'Checkout' } : {}), ...(chance(0.2) ? { askAgain: true } : {}) }));
    const change = (): Write => ({ ...(chance(0.8) ? { at: Math.floor(next() * ADDRESSES.length) } : {}), ...(chance(0.4) ? { userId: pick(USERS) } : {}), subscriptions: wishes() });
    const body = ({ at, ...rest }: Write) => ({ ...(at === undefined ? {} : { address: pick(ADDRESSES[at]!) }), ...rest });
    const newest = async (at: number) => (await h.ctx.db.select({ id: emailContacts.id }).from(emailContacts).where(eq(emailContacts.addressHash, hashes[at]!)))[0]?.id ?? '';

    type Step = [name: string, detail: unknown, server: () => Promise<string[]>, model: () => string[] | void];
    const step = (): Step => {
      const who = model.people.length > 0 ? pick(model.people) : null;
      const at = Math.floor(next() * ADDRESSES.length);
      const list = pick(model.lists);
      const kind = pick(['write', 'write', 'write', 'batch', 'patch', 'patch', 'patch', 'delete', 'joins', 'joins', 'leaves', 'leaves', 'leaves all', 'link', 'link', 'confirm', 'confirm', 'reported', 'provider', 'suppress', 'lift', 'lift', 'pause', 'list', 'import', 'import', 'bulk']);
      if (kind === 'write' || (who === null && !['link', 'reported', 'suppress', 'lift', 'list', 'provider', 'batch', 'import'].includes(kind))) {
        const input = { ...change(), ...(chance(0.3) ? { changeAddress: true } : chance(0.3) ? { moveUserId: true } : {}) };
        if (input.at === undefined) input.userId ??= pick(USERS);
        return ['write', input, () => call('POST', '/contacts', body(input)), () => model.write(input, false, () => '')];
      }
      if (kind === 'batch') {
        const input = { at, ...(chance(0.2) ? { userId: pick(USERS), ...(chance(0.5) ? { moveUserId: true } : { changeAddress: true }) } : {}), subscriptions: wishes() };
        const server = async () => {
          const [item] = (await asAdmin(h, 'POST', `/v1/email-databases/${databaseId}/contacts/batch`, { contacts: [body(input)] })).json().results;
          return item.error ? [item.error.code] : ['ok', ...item.subscriptions.map((one: { error?: { code: string } }) => one.error?.code ?? 'ok')];
        };
        return ['batch', input, server, () => model.write(input, true, () => '')];
      }
      if (kind === 'import') {
        const line: Line = { at, ...(chance(0.2) ? { userId: pick(USERS) } : {}), states: Object.fromEntries(model.lists.filter(() => chance(0.5)).map(({ id }) => [id, pick(['subscribed', 'subscribed', 'unsubscribed', 'pending'] as const)])), reasons: chance(0.2) ? [pick(REASONS)] : [] };
        const server = async () => {
          const lists = Object.entries(line.states);
          const url = `/v1/email-databases/${databaseId}/imports`;
          const { id } = (await asAdmin(h, 'POST', url, { csv: `address,userId,suppressions${lists.map(([list]) => `,${list}`).join('')}\n${pick(ADDRESSES[at]!)},${line.userId ?? ''},${line.reasons.join(' ')}${lists.map(([, state]) => `,${state}`).join('')}\n` })).json();
          await asAdmin(h, 'POST', `${url}/${id}/start`, { consent: 'Old tool', columns: [{ column: 0, to: 'address' }, { column: 1, to: 'userId' }, { column: 2, to: 'suppressions' }, ...lists.map(([list], i) => ({ column: 3 + i, to: 'list', list }))] });
          await runImports(h.ctx);
          const { problems } = (await asAdmin(h, 'GET', `${url}/${id}/problems`)).json() as { problems: { refused: boolean; code: string }[] };
          return problems[0]?.refused ? [problems[0].code] : ['ok', ...problems.map(({ code }) => code)];
        };
        return ['import', line, server, () => model.importLine(line, () => '')];
      }
      if (kind === 'bulk') {
        const action = pick(['subscribe', 'unsubscribe', 'take_off'] as const);
        const server = async () => {
          const answer = (await asAdmin(h, 'POST', `/v1/email-databases/${databaseId}/contacts/bulk`, { contactIds: [who!.id], action: { do: action, list: list.id, ...(action === 'subscribe' ? { consent: 'Old tool' } : {}) }, confirmContactCount: 1 })).json();
          return [answer.refusals[0]?.code ?? 'ok'];
        };
        return ['bulk', [who!.id, action, list.key], server, () => model.wish(who!, { list: list.id, state: ({ subscribe: 'subscribed', unsubscribe: 'unsubscribed', take_off: 'removed' } as const)[action], consent: 'Old tool' }, true)];
      }
      if (kind === 'patch') {
        const input = { ...change(), at, ...(chance(0.3) ? { moveUserId: true } : {}) };
        return ['patch', [who!.id, input], () => call('PATCH', `/contacts/${who!.id}`, body(input)), () => model.patch(who!, input)];
      }
      if (kind === 'delete') return ['delete', who!.id, () => call('DELETE', `/contacts/${who!.id}`), () => {
        model.silence(who!);
        model.people = model.people.filter((one) => one !== who);
      }];
      const done = (work: Promise<unknown>) => work.then(() => ['ok']);
      if (kind === 'confirm' && model.sent.length > 0) {
        const nth = Math.floor(next() * model.sent.length);
        const server = async () => {
          const message = (await h.ctx.db.select({ id: emailMessages.id }).from(emailMessages).where(sql`${emailMessages.emailDatabaseId} = ${databaseId} and ${emailMessages.sendingKind} = 'confirmation'`).orderBy(emailMessages.createdAt))[nth];
          const answer = await press(h.app, `/e/c/${confirmSecret(database, message!.id)}`, { act: 'confirm' });
          if (![200, 404, 410].includes(answer.statusCode)) throw new Error(answer.body);
          return ['ok'];
        };
        return ['confirm', nth, server, () => model.confirm(model.sent[nth]!)];
      }
      if (kind === 'joins') return ['joins', [who!.id, list.key], async () => done(person(who!, async (tx, contact) => personJoins(tx, { database, contact, list: await listRow(list.id), proof: PERSON }))), () => model.joins(who!, list)];
      if (kind === 'leaves') return ['leaves', [who!.id, list.key], async () => done(person(who!, async (tx, contact) => personLeaves(tx, { database, contact, list: await listRow(list.id), proof: PERSON }))), () => model.leave(who!, list.id)];
      if (kind === 'leaves all') return ['leaves all', who!.id, () => done(person(who!, (tx, contact) => leaveEverything(tx, database, contact, PERSON))), () => model.leaveAll(who!)];
      if (kind === 'link') {
        const link = links.length > 0 && chance(0.7) ? pick(links) : { contactId: 'ctc_gone', at, listId: chance(0.3) ? null : list.id };
        return ['link', link, () => done(contactTransaction(h.ctx, (tx) => leaveByLink(tx, database, { contactId: link.contactId, addressHash: hashes[link.at]!, listId: link.listId }, PERSON))), () => {
          if (link.listId !== null && !model.lists.some(({ id }) => id === link.listId)) return;
          const concerned = new Set([...model.people.filter(({ id }) => id === link.contactId), ...model.concerned(link.at)]);
          model.add(link.at, link.listId ?? 'unsubscribed_all');
          for (const one of concerned) link.listId === null ? model.leaveAll(one) : model.leave(one, link.listId);
        }];
      }
      if (kind === 'reported') {
        const reason = pick(['hard_bounce', 'complaint'] as const);
        return ['reported', [at, reason], () => done(contactTransaction(h.ctx, (tx) => suppressAddress(tx, database, { address: normalizeAddress(pick(ADDRESSES[at]!))!, reason, source: reason === 'complaint' ? 'complaint' : 'bounce' }))), () => {
          if (model.holder(at)) provider.push({ at, reason });
          model.add(at, reason);
          if (reason === 'complaint') for (const one of model.concerned(at)) model.add(one.at, reason);
        }];
      }
      if (kind === 'provider' && provider.length > 0) {
        // EM-236: reading the provider's list again every day brings nothing new, whatever was lifted or moved since.
        const entry = pick(provider);
        return ['provider', entry, () => done(contactTransaction(h.ctx, (tx) => suppressAddress(tx, database, { address: normalizeAddress(ADDRESSES[entry.at]![0])!, reason: entry.reason, source: 'provider', enteredAt: new Date(0) }))), () => undefined];
      }
      if (kind === 'lift') {
        const reason = pick(REASONS);
        const address = pick(ADDRESSES[at]!);
        return ['lift', [at, reason], () => call('POST', '/suppressions/remove', { address, reason, confirm: ADDRESSES[at]![0] }), () => {
          if (reason === 'unsubscribed_all') throw new Refused('contact_unsubscribed');
          if (!model.out[at]!.includes(reason)) throw new Refused('not_found');
          model.forget(at, reason);
        }];
      }
      if (kind === 'pause') {
        const until = who!.paused ? null : new Date(Date.now() + 3_600_000);
        return ['pause', who!.id, () => done(h.ctx.db.update(emailContacts).set({ marketingPausedUntil: until }).where(eq(emailContacts.id, who!.id))), () => void (who!.paused = until !== null)];
      }
      if (kind === 'list' && chance(0.3)) {
        // The same key is another list, and an old link must not act on it.
        return ['list', list.key, async () => {
          const gone = await call('DELETE', `/lists/${list.id}?confirm=${list.key}`);
          await createList(list.key, list.doubleOptIn, list.also.filter((id) => id !== list.id && model.lists.some((one) => one.id === id)));
          return gone;
        }, () => {
          model.lists = model.lists.filter((one) => one !== list);
          for (const one of model.lists) one.also = one.also.filter((id) => id !== list.id);
          for (const one of model.people) {
            delete one.subs[list.id];
            one.asked = one.asked.filter((id) => id !== list.id);
          }
        }];
      }
      const reason = pick(['manual', 'manual', 'unsubscribed_all'] as const);
      return ['suppress', [at, reason], () => call('POST', '/suppressions', { address: pick(ADDRESSES[at]!), reason }), () => {
        model.add(at, reason);
        for (const one of model.concerned(at)) reason === 'manual' ? model.add(one.at, reason) : model.leaveAll(one);
      }];
    };

    const agree = async () => {
      const where = () => `after:\n${log.join('\n')}`;
      const contacts = (await h.ctx.db.execute<{ id: string; hash: string; user_id: string | null; subs: Record<string, State>; reasons: string[] | null; proven: Record<string, string>; paused: boolean }>(sql`
        select c.id, c.address_hash as hash, c.user_id, c.marketing_paused_until is not null as paused,
          coalesce((select jsonb_object_agg(s.list_id, s.state) from email_subscriptions s where s.contact_id = c.id), '{}') as subs,
          (select array_agg(u.reason::text order by u.reason) from email_suppressions u where u.email_database_id = c.email_database_id and u.address_normalized = c.address_normalized and u.lifted_at is null) as reasons,
          coalesce((select jsonb_object_agg(r.list_id, r.state) from (select distinct on (list_id) list_id, state from email_consent_records where contact_id = c.id and list_id in (select id from email_lists) order by list_id, id desc) r where r.state <> 'removed'), '{}') as proven
        from email_contacts c where c.email_database_id = ${databaseId} order by c.address_hash collate "C"`)).rows;
      const expected = [...model.people].sort((a, b) => (hashes[a.at]! < hashes[b.at]! ? -1 : 1));
      expect(contacts.map(({ hash, user_id, subs, paused }) => ({ hash, user_id, subs, paused })), where()).toEqual(expected.map((one) => ({ hash: hashes[one.at], user_id: one.userId, subs: one.subs, paused: one.paused })));
      for (const [index, one] of expected.entries()) {
        // What people read is what stops the address, and the last proof is the state.
        expect(contacts[index]!.reasons ?? [], `suppressions of ${one.at} ${where()}`).toEqual(REASONS.filter((reason) => model.out[one.at]!.includes(reason)));
        expect(contacts[index]!.proven, `consent of ${one.at} ${where()}`).toEqual(one.subs);
      }
      const out = await h.ctx.db.execute<{ hash: string; subject: string }>(sql`select address_hash as hash, subject from email_opt_outs where email_database_id = ${databaseId}`);
      expect(out.rows.map(({ hash, subject }) => `${hashes.indexOf(hash)} ${subject}`).sort(), where()).toEqual(model.out.flatMap((subjects, at) => subjects.map((subject) => `${at} ${subject}`)).sort());
      const waiting = await h.ctx.db.execute<{ hash: string }>(sql`select address_normalized as hash from email_messages where email_database_id = ${databaseId} and sending_kind = 'confirmation' and state = 'queued'`);
      expect(waiting.rows.map(({ hash }) => ADDRESSES.findIndex(([address]) => normalizeAddress(address)!.key === hash)).sort(), `confirmations ${where()}`).toEqual(model.sent.filter(({ waits }) => waits).map(({ at }) => at).sort());
      const daily = await h.ctx.db.execute<{ id: string; net: number }>(sql`select list_id as id, sum(subscribed - unsubscribed - removed)::int as net from email_list_daily where list_id in (select id from email_lists where email_database_id = ${databaseId}) group by 1`);
      for (const { id, net } of daily.rows) expect(net, `figures of a list ${where()}`).toBe(model.people.filter((one) => one.subs[id] === 'subscribed').length);

      const asked = ADDRESSES.flatMap(([address], at) => {
        const one = model.holder(at) ?? null;
        const to = { contactId: one?.id ?? null, addressNormalized: normalizeAddress(address)!.key };
        const kinds: Omit<Recipient, 'contactId' | 'addressNormalized'>[] = [
          ...[false, true].flatMap((critical) => (['transactional', 'service'] as const).map((stream) => ({ stream, critical, listId: null }))),
          ...model.lists.flatMap(({ id }) => [false, true].map((critical) => ({ stream: 'marketing' as const, critical, listId: id }))),
        ];
        return kinds.map((kind) => ({ to: { ...to, ...kind }, expected: kind.stream !== 'transactional' && !one ? 'contact_deleted' : model.refusal(at, one, kind.stream, kind.critical, kind.listId) }));
      });
      const code = (refusal: ReturnType<typeof readRefusal>) => (refusal === null ? null : refusal.reason === 'suppressed' ? refusal.suppression : refusal.reason);
      expect((await refusalsFor(h.ctx.db, database, asked.map(({ to }) => to))).map(code), where()).toEqual(asked.map((one) => one.expected));
      // The same question over a table, as a segment and a staging ask it.
      const many = await h.ctx.db.execute<{ id: string; list: string | null; stream: Recipient['stream']; critical: boolean; refusal: string | null }>(sql`
        select c.id, k.list, k.stream, k.critical, ${refusalSql({ databaseId, addressHash: sql`c.address_hash`, contactId: sql`c.id`, pausedUntil: sql`c.marketing_paused_until`, stream: sql`k.stream`, critical: sql`k.critical`, listId: sql`k.list` })} as refusal
        from email_contacts c cross join (
          select 'marketing' as stream, id as list, critical from email_lists cross join (values (true), (false)) v (critical) where email_database_id = ${databaseId}
          union all select stream, null, critical from (values ('service'), ('transactional')) s (stream) cross join (values (true), (false)) v (critical)
        ) k where c.email_database_id = ${databaseId}`);
      const table = new Map(many.rows.map((row) => [`${row.id} ${row.stream} ${row.critical} ${row.list}`, row.refusal]));
      for (const { to, expected: answer } of asked) if (to.contactId) expect(table.get(`${to.contactId} ${to.stream} ${to.critical} ${to.listId}`), where()).toBe(answer);
    };

    for (let n = 0; n < STEPS; n += 1) {
      const [name, detail, server, rule] = step();
      log.push(`${n} ${name} ${JSON.stringify(detail)}`);
      const expected = model.attempt(rule);
      expect(await server(), `after:\n${log.join('\n')}`).toEqual(expected);
      for (const one of model.people) if (one.id === '') one.id = await newest(one.at);
      if (model.people.length > 0 && chance(0.4)) {
        const { id, at } = pick(model.people);
        links.push({ contactId: id, at, listId: chance(0.3) ? null : pick(model.lists).id });
      }
      await agree();
    }
  });
});
