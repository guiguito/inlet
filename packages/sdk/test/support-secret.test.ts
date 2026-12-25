import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { sharedIdentity } from '../src/identity.js';
import { getClient, init, participantKey, type SupportClient, type SupportInitOptions } from '../src/support/index.js';
import { init as initReactNative } from '../src/support/react-native.js';
import { ARRIVALS, DATABASE, FakeSupport, KEY, MOMENTS, resetSupportSlots } from './support-helpers.js';

/**
 * A device's secret in the store of an application, which cannot be read or written for a while (Customer Support SU-165, ruling
 * R36). It is not taken for none, or the next message would replace it and its conversations be lost; and what happens
 * meanwhile counts for it, or somebody else would read them.
 */

/** `inTime`: read while that run was on. */
type Op = { kind: 'get' | 'set'; run: number; value?: string; failed?: boolean; inTime?: boolean };
let inlet: FakeSupport;
let said: string[];
let values: Map<string, string>;
/** What was done with the secret. Everything else in the store always works. */
let ops: Op[];
let run: number;
let unreadable: boolean;
let unwritable: boolean;
let ms: number;
/** How long what waits takes to be read, which the client waits for before it begins. */
let queueMs: number;
/** Writes, and says that it could not. */
let lies: boolean;
/** Holds a read of the secret until it is let go. */
let gate: Promise<void> | null;

/** What was under way ends first: the next to use the secret in this process waits for it. */
const finish = async () => {
  getClient()?.close();
  await vi.advanceTimersByTimeAsync(61_000);
  resetSupportSlots();
};
const setUp = async () => {
  await finish();
  inlet = new FakeSupport();
  said = [];
  values = new Map();
  ops = [];
  run = 0;
  unreadable = unwritable = false;
  ms = 5;
  queueMs = 0;
  lies = false;
  gate = null;
};
beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T10:00:00.000Z') });
  await setUp();
});
afterEach(async () => {
  await finish();
  vi.useRealTimers();
});
const settle = (time = 2_000) => vi.advanceTimersByTimeAsync(time);
const passes = () => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : undefined);
/** A store as one run has it. */
const place = (by: number) => ({
  get: async (key: string) => {
    if (!key.includes('participant')) {
      if (queueMs > 0) await new Promise((resolve) => setTimeout(resolve, queueMs));
      return values.get(key) ?? null;
    }
    const op: Op = { kind: 'get', run: by };
    ops.push(op);
    await gate;
    await passes();
    if ((op.failed = unreadable)) throw new Error('unreadable');
    op.inTime = getClient() !== null && run === by;
    return values.get(key) ?? null;
  },
  set: async (key: string, value: string) => {
    if (!key.includes('participant')) return void values.set(key, value);
    const op: Op = { kind: 'set', run: by, value };
    ops.push(op);
    await passes();
    if ((op.failed = unwritable)) throw new Error('unwritable');
    values.set(key, value);
    if ((op.failed = lies)) throw new Error('unwritable, it says');
  },
});
const options = (more: Partial<SupportInitOptions>): SupportInitOptions => ({ baseUrl: 'https://inlet.example.com', publishableKey: KEY, databaseId: DATABASE, app: { version: '1.0.0' }, fetch: inlet.fetch, debug: (message) => said.push(message), ...more });
const tokens = (): Partial<SupportInitOptions> => ({ getUserToken: async () => inlet.token(sharedIdentity().userId!) });

const entries: [string, (more?: Partial<SupportInitOptions>) => SupportClient][] = [
  ['the bare entry with a store', (more = {}) => init(options({ store: place((run += 1)), ...more }))],
  [
    'React Native',
    (more = {}) => {
      const { store: _, ...rest } = options(more);
      const { get, set } = place((run += 1));
      return initReactNative({ ...rest, Platform: { OS: 'ios', Version: '17.4' }, AppState: { addEventListener: () => ({ remove() {} }) }, store: { getItem: get, setItem: set, removeItem: async (key: string) => void values.delete(key) } });
    },
  ],
];

const stored = () => [...values].find(([key]) => key.endsWith(participantKey(options({}))))?.[1] ?? '';
const subjects = () => getClient()!.getSnapshot().conversations.map((c) => c.subject);
const used = (secret: string) => inlet.requests.filter(({ headers }) => headers['inlet-participant'] === secret);
/** What the runs since `from` did to it. */
const since = (from: number) => ops.filter((op) => op.run >= from);
const end = () => {
  getClient()!.close();
  resetSupportSlots();
};

describe.each(entries)('%s', (_name, start) => {
  /** A run that wrote `before`, as `user` if one is given, and the secret it left. */
  async function wrote(user?: string): Promise<string> {
    const client = start();
    if (user) client.setUserId(user);
    client.openConversation({ text: 'before' });
    await settle();
    end();
    await settle(10);
    said = [];
    expect(stored()).toContain('isp_');
    return inlet.devices[0]!.secret;
  }
  /** The next, which cannot read it. */
  async function launch(more: Partial<SupportInitOptions> = {}, user?: string): Promise<{ client: SupportClient; secret: string }> {
    const secret = await wrote(user);
    unreadable = true;
    const client = start(more);
    client.subscribe(() => {});
    await settle(500);
    return { client, secret };
  }
  /** What the next run reads, with nobody signed in or with `user`. */
  async function next(user?: string): Promise<string[]> {
    end();
    unreadable = unwritable = false;
    const client = start();
    if (user) client.setUserId(user);
    void client.refresh();
    await settle();
    return subjects();
  }

  it('until it is read, messages wait as `sending`, and then leave with it (R36.1)', async () => {
    const { client, secret } = await launch();
    const c = client.openConversation({ text: 'meanwhile' });
    await settle(14_000);
    expect(c.getSnapshot().entries.map(({ status }) => status)).toEqual(['sending']);
    expect(inlet.asked('POST', '/conversations')).toHaveLength(1);
    expect(since(2).map(({ kind }) => kind)).toEqual(['get', 'get', 'get']);
    unreadable = false;
    await settle(6_000);
    expect(subjects()).toEqual(['meanwhile', 'before']);
    expect(inlet.devices.map((device) => device.secret)).toEqual([secret]);
  });

  it('it is used once it can be read, without anything else having to happen', async () => {
    await launch();
    expect(subjects()).toEqual([]);
    unreadable = false;
    await settle(10_000);
    expect(subjects()).toEqual(['before']);
  });

  it('with a user token everything works, and only the claim waits (R36.1)', async () => {
    const { client, secret } = await launch(tokens());
    client.setUserId('A');
    client.openConversation({ text: 'of A' });
    await settle();
    expect(subjects()).toEqual(['of A']);
    expect(used(secret)).toHaveLength(1);
    unreadable = false;
    await settle(5_000);
    void client.refresh();
    await settle();
    expect(subjects().toSorted()).toEqual(['before', 'of A']);
    expect(stored()).toBe('');
  });

  it('whoever comes with a token while a message waits does not wait for it', async () => {
    const { client } = await launch(tokens());
    client.openConversation({ text: 'meanwhile' });
    await settle();
    expect(inlet.asked('POST', '/conversations')).toHaveLength(1);
    client.setUserId('A');
    await settle();
    expect(inlet.messagesOf('A')).toEqual(['meanwhile']);
  });

  it('it is of the first who signed in, whenever the next one comes (finding 1)', async () => {
    for (let ticks = 0; ticks < 40; ticks += 1) {
      await setUp();
      const { client, secret } = await launch();
      const before = used(secret).length;
      client.setUserId('A');
      await settle(4_000);
      unreadable = false;
      ms = 0;
      let open = () => {};
      gate = new Promise((resolve) => (open = resolve));
      await settle(5_000);
      open();
      for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
      client.setUserId('B');
      void client.refresh();
      const asked = inlet.requests.length;
      await settle(10_000);
      expect(subjects(), `after ${ticks} ticks`).toEqual([]);
      expect(used(secret).filter((one) => inlet.requests.indexOf(one) >= asked), `after ${ticks} ticks`).toEqual([]);
      expect(used(secret).length - before).toBeLessThan(3);
      expect(await next('B'), `after ${ticks} ticks, the next run`).toEqual([]);
      end();
    }
  });

  it('it is of the first who signed in, also when nothing asks while they are there', async () => {
    await wrote();
    unreadable = true;
    const client = start();
    await settle(500);
    client.setUserId('A');
    unreadable = false;
    await settle(6_000);
    client.setUserId('B');
    void client.refresh();
    await settle();
    expect(subjects()).toEqual([]);
    expect(await next('B')).toEqual([]);
  });

  it('two different people in the run: it goes, unread, and nobody gets it (R36.3)', async () => {
    const { client } = await launch();
    client.setUserId('A');
    client.setUserId('B');
    await settle(500);
    expect(stored()).toBe('');
    expect(await next()).toEqual([]);
  });

  it('one person alone: it stays, and the next launch binds it (R36.4)', async () => {
    const { client, secret } = await launch();
    client.setUserId('A');
    await settle(40_000);
    expect(since(2).filter(({ kind }) => kind === 'set')).toEqual([]);
    expect(await next('A')).toEqual(['before']);
    expect(JSON.parse(stored())).toMatchObject({ secret, owner: expect.any(String) });
  });

  it('after 30 seconds this run has a device in memory, and looks no more (R36.2)', async () => {
    const { client } = await launch();
    const kept = stored();
    const c = client.openConversation({ text: 'meanwhile' });
    await settle(31_000);
    c.send({ text: 'again' });
    await settle();
    expect(c.getSnapshot().entries.map(({ text, status }) => [text, status])).toEqual([['meanwhile', 'sent'], ['again', 'sent']]);
    expect(inlet.devices).toHaveLength(2);
    expect(said.filter((line) => /secret of this device cannot be read/.test(line))).toHaveLength(1);
    const looked = ops.length;
    unreadable = false;
    await settle(60_000);
    expect(ops).toHaveLength(looked);
    expect(subjects()).toEqual(['meanwhile']);
    expect(stored()).toBe(kept);
    expect(await next()).toEqual(['before']);
  });

  it('a read that never answers is given up as well', async () => {
    await wrote();
    // But for this test's own end: whoever comes next in this process waits for its turn.
    gate = new Promise((open) => setTimeout(open, 60_000));
    const c = start().openConversation({ text: 'meanwhile' });
    await settle(29_000);
    expect(c.getSnapshot().entries.map(({ status }) => status)).toEqual(['sending']);
    await settle(3_000);
    expect(c.getSnapshot().entries.map(({ status }) => status)).toEqual(['sent']);
    await settle(40_000);
    expect(subjects()).toEqual(['meanwhile']);
    // Also where nothing was written: what comes now comes too late.
    await setUp();
    const secret = await wrote();
    const before = used(secret).length;
    gate = new Promise((resolve) => setTimeout(resolve, 60_000));
    const client = start();
    client.subscribe(() => {});
    await settle(70_000);
    void client.refresh();
    await settle();
    expect(used(secret)).toHaveLength(before);
  });

  it.each([
    ['who is bound to it', {}],
    ['who claims it', { claims: true }],
  ])('a sign-in with a device in memory, %s, leaves the stored one (finding 2)', async (_how, how: { claims?: boolean }) => {
    const { client } = await launch(how.claims ? tokens() : {});
    const kept = stored();
    client.openConversation({ text: 'meanwhile' });
    await settle(32_000);
    client.setUserId('A');
    client.openConversation({ text: 'of A' });
    await settle(10_000);
    expect(subjects().toSorted()).toEqual(['meanwhile', 'of A']);
    expect(stored()).toBe(kept);
    expect(await next('A')).toEqual(['before']);
  });

  it.each([
    ['forget()', undefined, (client: SupportClient) => void client.forget()],
    ['a sign-out', undefined, (client: SupportClient) => (client.setUserId('A'), client.setUserId(null))],
    ['a sign-out of nobody', 'A', (client: SupportClient) => client.setUserId(null)],
    ['two people', undefined, (client: SupportClient) => (client.setUserId('A'), client.setUserId('B'), void 0)],
  ])('%s is tried again until it is written, and nothing uses it in between (finding 3)', async (_what, user, leave) => {
    for (const later of [0, 35_000]) {
      await setUp();
      const { client, secret } = await launch({}, user);
      const before = used(secret).length;
      await settle(later);
      unwritable = true;
      leave(client);
      await settle(1_000);
      unreadable = false;
      const c = client.openConversation({ text: 'since' });
      await settle(12_000);
      expect(c.getSnapshot().entries.map(({ status }) => status)).toEqual(['sent']);
      expect(stored()).toContain(secret);
      expect(used(secret)).toHaveLength(before);
      unwritable = false;
      await settle(6_000);
      expect(stored()).not.toContain(secret);
      expect(await next(user)).not.toContain('before');
      end();
    }
  });

  it('forget() of one that was read is tried again too, as is who it is bound to', async () => {
    await wrote();
    let client = start();
    await settle();
    unwritable = true;
    client.setUserId('A');
    await settle(7_000);
    expect(JSON.parse(stored()).owner).toBeNull();
    unwritable = false;
    await settle(5_000);
    expect(JSON.parse(stored()).owner).not.toBeNull();
    unwritable = true;
    void client.forget();
    await settle(7_000);
    unwritable = false;
    await settle(5_000);
    expect(stored()).toBe('');
    end();
    client = start();
    client.setUserId('A');
    void client.refresh();
    await settle();
    expect(subjects()).toEqual([]);
  });

  it('setUserId(null) at each launch of somebody who never signed in keeps what they wrote', async () => {
    await wrote();
    for (let time = 0; time < 2; time += 1) {
      const client = start();
      client.setUserId(null);
      if (time === 0) {
        // Drawn twice, as React does: closed before anything was read.
        end();
        start().setUserId(null);
      }
      void getClient()!.refresh();
      await settle();
      expect(subjects()).toEqual(['before']);
      end();
    }
  });

  it.each(ARRIVALS)('%s, said while it starts, with a store that works: the first who signed in reads what nobody had written, and nobody else (round 5)', async (_said, people, reads) => {
    for (const [before, between] of MOMENTS) {
      await setUp();
      queueMs = 5;
      const secret = await wrote();
      const earlier = used(secret).length;
      const client = start();
      if (before > 0) await settle(before);
      for (const [at, person] of people.entries()) {
        if (at === 1 && between > 0) await settle(between);
        client.setUserId(person);
      }
      void client.refresh();
      await settle();
      expect(subjects(), `${before} ms, then ${between}`).toEqual(reads ? ['before'] : []);
      if (!reads) expect(used(secret).length, `${before} ms, then ${between}`).toBe(earlier);
      expect(await next(people.at(-1)!), `${before} ms, then ${between}, the next run`).toEqual(reads ? ['before'] : []);
    }
  });

  it('closed while it is read: no timer, no other read and no write (finding 4)', async () => {
    for (const fails of [true, false]) {
      await setUp();
      const { client } = await launch();
      client.setUserId('A');
      ms = 100;
      await settle(4_600);
      unreadable = fails;
      const done = ops.length;
      client.close();
      expect(vi.getTimerCount(), 'the read under way').toBe(1);
      await settle(60_000);
      expect(ops).toHaveLength(done);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('closed with a deletion owed: once more, before the next run reads (R36.5)', async () => {
    for (const works of [true, false]) {
      await setUp();
      const { client, secret } = await launch();
      unwritable = true;
      void client.forget();
      await settle(1_000);
      const done = ops.length;
      unwritable = !works;
      unreadable = false;
      end();
      if (works) {
        const c = start().openConversation({ text: 'new' });
        await settle();
        expect(ops.slice(done, done + 2)).toMatchObject([{ kind: 'set', run: 2, value: '' }, { kind: 'get', run: 3 }]);
        expect(c.getSnapshot().entries.map(({ status }) => status)).toEqual(['sent']);
        expect(stored()).not.toContain(secret);
        expect(inlet.devices).toHaveLength(2);
        await settle(60_000);
        expect(stored()).toContain(inlet.devices[1]!.secret);
        end();
      } else {
        await settle(60_000);
        expect(ops.slice(done)).toMatchObject([{ kind: 'set', run: 2, value: '' }]);
      }
    }
  });

  it('closed while it is written: what was asked for since is one deletion, whether or not it works', async () => {
    await wrote();
    const client = start();
    await settle();
    ms = 100;
    unwritable = true;
    client.setUserId('A');
    await settle(1);
    void client.forget();
    const done = ops.length;
    end();
    await settle(1_000);
    expect(vi.getTimerCount()).toBe(0);
    await settle(60_000);
    expect(ops.slice(done)).toMatchObject([{ kind: 'set', run: 2, value: '', failed: true }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a write that fails may have been done all the same', async () => {
    const client = start();
    await settle();
    lies = true;
    client.openConversation({ text: 'before' });
    await settle(1_000);
    expect(stored()).toContain('isp_');
    void client.forget();
    lies = false;
    await settle(6_000);
    expect(stored()).toBe('');
  });

  it('a sign-out after it was read and before the client has begun is kept, closed at once or not', async () => {
    await wrote();
    queueMs = 500;
    const client = start();
    await settle(100);
    client.setUserId('A');
    client.setUserId(null);
    end();
    const again = start();
    again.setUserId('B');
    void again.refresh();
    await settle(5_000);
    expect(subjects()).toEqual([]);
  });

  it('nobody, then somebody, in a run that is closed while it is read: it stays (round 5)', async () => {
    await wrote();
    const client = start();
    client.setUserId(null);
    client.setUserId('ann');
    expect(await next('ann')).toEqual(['before']);
  });

  it('a sign-out in the first moment of a run that is closed at once is kept', async () => {
    for (const fails of [true, false]) {
      await setUp();
      await wrote();
      unreadable = fails;
      const client = start();
      client.setUserId('A');
      client.setUserId(null);
      end();
      const again = start();
      unreadable = false;
      again.setUserId('B');
      void again.refresh();
      await settle(10_000);
      expect(subjects()).toEqual([]);
    }
  });
});

/** One story for each seed: people, failures, closing and launching again, at any moment. */
describe.each(entries)('whatever happens to the store, %s', (_name, start) => {
  const dice = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const SEEDS = Number(process.env.SEEDS ?? 150);

  /** `owner`: whose it is, null for nobody yet. `by`: the runs that so decided, and how. */
  type Known = { owner: string | null; dead: boolean; by: { run: number; dead: boolean }[] };

  it.each(['with tokens', 'without'])('nobody reads what is another’s, what was forgotten stays so, and nothing runs once closed, %s', async (how) => {
    const { random } = Math;
    onTestFinished(() => void (Math.random = random));
    let excused = 0;
    let kept = 0;
    for (let seed = Number(process.env.FROM ?? 1); seed <= SEEDS; seed += 1) {
      const roll = dice(seed);
      const pick = <T>(of: T[]) => of[Math.floor(roll() * of.length)]!;
      await setUp();
      inlet.limits.open = inlet.limits.message = inlet.limits.read = [10_000, 1];
      Math.random = roll;
      ms = pick([0, 0, 5, 700]);
      queueMs = pick([0, 5]);
      const secrets = new Map<string, Known>();
      let who: string | null = null;
      let turn = 0;
      let live = 0;
      /** For the run that is on: what it found, and whether anything but one person alone happened. */
      let found = '';
      let calm = true;
      const wrong: string[] = [];
      const lastSet = (by: number) => ops.findLast((op) => op.kind === 'set' && op.run === by);
      /** What could not be known, or not be stored, by the run that decided it. */
      const excuse = (known: Known) => known.by.some((one) => one.run < live && (lastSet(one.run)?.failed === true || (!one.dead && !ops.some((op) => op.kind === 'get' && op.run === one.run && op.inTime))));
      const decide = (known: Known, now: Partial<Known>) => Object.assign(known, now).by.push({ run: live, dead: known.dead });
      /** Runs of one person alone, or nobody, who found one that nobody had forgotten: it must not be deleted by them. */
      const quiet: number[] = [];
      const launch = () => {
        const by = run + 1;
        live = by;
        who = null;
        found = stored();
        calm = true;
        const call: typeof fetch = async (input, request) => {
          const headers = (request?.headers ?? {}) as Record<string, string>;
          const secret = headers['inlet-participant'];
          const token = headers['inlet-user-token'];
          if (by !== live && !String(input).endsWith('/health')) wrong.push(`run ${by} asked after it was closed`);
          if (token && token !== inlet.token(who!) && !token.startsWith(inlet.token(who!).slice(0, 20))) wrong.push(`a token that is not of ${who}`);
          if (token && secret) calm = false;
          const known = secret && secrets.get(secret);
          if (known) {
            if (known.dead || known.owner !== who) {
              if (excuse(known)) {
                excused += 1;
                Object.assign(known, { owner: who, dead: false, by: [{ run: live, dead: false }] });
              } else wrong.push(`${who} used that of ${known.owner}${known.dead ? ', which was forgotten' : ''}`);
            }
            if (found.includes(secret)) kept += 1;
          }
          const [turned, mine] = [turn, who];
          await new Promise((resolve) => setTimeout(resolve, roll() * 300));
          const answer = await inlet.fetch(input, request);
          for (const device of inlet.devices) if (!secrets.has(device.secret)) secrets.set(device.secret, { owner: mine, dead: turned !== turn, by: [] });
          await new Promise((resolve) => setTimeout(resolve, roll() * 300));
          const made = secrets.get(((await answer.clone().json().catch(() => null)) as any)?.participantSecret);
          if (made && turned !== turn) made.dead = true;
          return answer;
        };
        const client = start({ fetch: call, ...(how === 'with tokens' && { getUserToken: async () => (who === null ? null : inlet.token(who)) }) });
        if (roll() < 0.5) client.subscribe(() => {});
        return client;
      };
      let client = launch();
      /** As an authentication listener does: nobody is there yet, and then perhaps somebody is. */
      const listen = async () => {
        if (roll() < 0.5) return;
        person(null);
        await settle(roll() * pick([0, 10, 1_500]));
        if (roll() < 0.6) person(pick(['A', 'B']));
      };
      const person = (to: string | null) => {
        if (to !== who) turn += 1;
        // Nobody who was nobody already is not a sign-out, unless somebody's is there.
        const bound = [...secrets.values()].some((known) => known.owner !== null && !known.dead);
        if (to === null ? who !== null || bound : who !== null && to !== who) calm = false;
        for (const known of secrets.values()) {
          if (to === null ? known.owner !== null && !known.dead : known.owner === null) decide(known, to === null ? { dead: true } : { owner: to });
        }
        who = to;
        client.setUserId(to);
      };
      const close = () => {
        turn += 1;
        const { secret } = JSON.parse(found || '{}') as { secret?: string };
        // One that was claimed is refused by the server, and dropped.
        if (calm && secret && !secrets.get(secret)!.dead && inlet.devices.some((device) => device.secret === secret && device.claimedBy === null)) quiet.push(live);
        live = -1;
        client.close();
        resetSupportSlots();
      };
      for (let step = 0; step < 24; step += 1) {
        const act = pick(['write', 'write', 'A', 'A', 'B', 'out', 'forget', 'launch', 'launch', 'reads', 'reads', 'writes', 'writes', 'wait']);
        if (act === 'write') client.openConversation({ text: `${who ?? '-'}:${step}` });
        else if (act === 'A' || act === 'B') person(act);
        else if (act === 'out') person(null);
        else if (act === 'forget') {
          turn += 1;
          calm = false;
          for (const known of secrets.values()) decide(known, { dead: true });
          void client.forget();
        } else if (act === 'launch') {
          close();
          if (roll() < 0.5) for (let tick = roll() * 20; tick > 0; tick -= 1) await Promise.resolve();
          client = launch();
          await listen();
        } else if (act === 'reads') unreadable = roll() < 0.6;
        else if (act === 'writes') unwritable = roll() < 0.4;
        if (roll() < 0.5) for (let tick = roll() * 20; tick > 0; tick -= 1) await Promise.resolve();
        else await settle(roll() * pick([50, 6_000, 40_000]));
        if (wrong.length > 0) throw new Error(`seed ${seed}, step ${step}: ${wrong.join('; ')}`);
      }
      // It goes on: whoever is there writes, and it arrives.
      unreadable = unwritable = false;
      const last = client.openConversation({ text: 'last' });
      await settle(45_000);
      expect(last.getSnapshot().entries.map(({ status }) => status), `seed ${seed}`).toEqual(['sent']);
      close();
      const done = ops.length;
      await settle(60_000);
      const after = ops.slice(done);
      if (after.length > 1 || after.some((op) => op.value !== '')) throw new Error(`seed ${seed}: ${JSON.stringify(after)} after it was closed`);
      for (const by of quiet) {
        const did = ops.filter((op) => op.run === by);
        if (did.some((op) => op.value === '') && !did.some((op) => op.failed)) wrong.push(`run ${by} deleted what was nobody’s to delete`);
      }
      if (wrong.length > 0) throw new Error(`seed ${seed}: ${wrong.join('; ')}`);
    }
    // The stories are of something.
    expect(kept).toBeGreaterThan(SEEDS / 10);
    if (process.env.SEEDS) console.log(`excused ${excused}, kept ${kept}`);
  }, 60_000 + SEEDS * 60);
});
