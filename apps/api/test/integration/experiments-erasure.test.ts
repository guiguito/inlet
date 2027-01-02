import { isNull } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { analyticsPendingErasures } from '../../src/db/schema.js';
import { runAnalyticsErasures } from '../../src/services/analytics-erasure.js';
import { lockEnrolments } from '../../src/services/experiments/enrol.js';
import { runExperiments } from '../../src/services/experiments/pass.js';
import { asAdmin } from '../setup/api.js';
import { DAY, HOUR, installation, observed, world, type World } from '../setup/experiment-runs.js';
import { createHarness, type Harness } from '../setup/harness.js';

/** An erasure takes who is enrolled, and no figure (Experiments EX-076; UX Analytics AN-183 to AN-185). */

describe('the erasure of a unit', () => {
  let h: Harness;
  let w: World;
  let s: number;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    w = await world(h);
    s = w.start;
  });

  const erase = async (kind: 'installation' | 'user', id: string) => {
    const answer = await asAdmin(h, 'POST', `/v1/projects/${w.projectId}/erasures`, { kind, id, confirm: id, databases: [w.database.id] });
    expect(answer.statusCode, answer.body).toBeLessThan(300);
  };
  const pending = async () => (await h.ctx.db.select().from(analyticsPendingErasures).where(isNull(analyticsPendingErasures.deletedAt))).length;
  const settle = async () => {
    for (let n = 0; n < 300; n += 1) {
      const [row] = await h.ctx.eventStore!.query<{ n: string }>('SELECT count() AS n FROM system.mutations WHERE database = currentDatabase() AND NOT is_done');
      if (Number(row!.n) === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('a mutation never finished');
  };
  const complete = async () => {
    for (let n = 0; n < 12 && (await pending()) > 0; n += 1) {
      await runAnalyticsErasures(h.ctx);
      await settle();
    }
    expect(await pending()).toBe(0);
  };

  it('takes the enrolments of an installation and of a user ID with their events, and leaves the past figures as they are', async () => {
    const window = { value: 1, unit: 'hour' as const };
    const installations = await w.begin({ window });
    const people = await w.begin({ window, unit: 'user', key: 'people' });
    await w.send([1, 2, 3].map((unit) => ({ at: s + unit * HOUR, unit, user: `user-${unit}`, name: 'bought', experiments: { exp: 'a', people: 'a' } })));
    await w.daily(s + 5 * HOUR, s + 2 * DAY + 5 * HOUR);
    const figures = async () => JSON.stringify([await w.figuresOf(installations), await w.figuresOf(people)]);
    const past = await figures();
    expect([await w.units(installations), await w.units(people)]).toEqual([{ a: 3 }, { a: 3 }]);

    await erase('installation', installation(1));
    await erase('user', 'user-2');
    await complete();
    // user-2 was the only one on the second installation, which goes with them.
    expect((await w.enrolled(installations)).map((one) => one.unit)).toEqual([3]);
    expect((await w.enrolled(people)).map((one) => one.unit)).toEqual(['user-1', 'user-3']);
    await w.daily(s + 3 * DAY + 5 * HOUR, s + 4 * DAY + 5 * HOUR);
    expect(await figures()).toBe(past);
    const said = await h.ctx.eventStore!.query<{ command: string }>("SELECT command FROM system.mutations WHERE database = currentDatabase()");
    expect(said.some((one) => one.command.includes('analytics_erasure_targets'))).toBe(true);
    for (const { command } of said) expect(command).not.toMatch(/user-\d|0192f5a0/);

    // Somebody who comes back is somebody new.
    await w.send([{ at: s + 5 * DAY, unit: 1, variant: 'b' }]);
    await w.daily(s + 5 * DAY + 5 * HOUR, s + 7 * DAY + 5 * HOUR);
    expect(await w.enrolled(installations)).toMatchObject([{ unit: 1, variant: 'b', hours: 120 }, { unit: 3 }]);
    expect(await w.units(installations)).toEqual({ a: 3, b: 1 });
  });

  it('erases again who was erased by the version before, which leaves the enrolments: a user ID reaches the runs that count people, and an installation ID the others', async () => {
    const installations = await w.begin();
    const people = await w.begin({ unit: 'user', key: 'people' });
    await w.send([1, 2, 3].map((unit) => ({ at: s + unit * HOUR, unit, user: `user-${unit}`, experiments: { exp: 'a', people: 'a' } })));
    await w.pass(s + 4 * HOUR);
    const who = async () => [(await w.enrolled(installations)).map((one) => one.unit), (await w.enrolled(people)).map((one) => one.unit)];
    // What DEPLOYMENT tells the operator to write down first.
    const profile = await asAdmin(h, 'GET', `/v1/analytics-databases/${w.database.id}/profiles/users/user-1`);
    const [seen] = profile.json().identity as { installationId: string }[];
    expect(seen!.installationId).toBe(installation(1));

    const store = h.ctx.eventStore!;
    const command: typeof store.command = async (sql, ...rest) => (sql.startsWith('DELETE FROM experiment_enrolments') ? undefined : store.command(sql, ...rest));
    h.ctx.eventStore = Object.assign(Object.create(store) as typeof store, { command });
    try {
      await erase('user', 'user-1');
      await complete();
    } finally {
      h.ctx.eventStore = store;
    }
    expect(await who()).toEqual([[1, 2, 3], ['user-1', 'user-2', 'user-3']]);

    await erase('user', 'user-1');
    await complete();
    // Its link to the installation went with the first erasure.
    expect(await who()).toEqual([[1, 2, 3], ['user-2', 'user-3']]);
    await erase('installation', seen!.installationId);
    await complete();
    expect(await who()).toEqual([[2, 3], ['user-2', 'user-3']]);
  });

  it('leaves nothing behind of an erasure that is asked for during a pass', async () => {
    const run = await w.begin();
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }, { at: s + HOUR, unit: 2, variant: 'b' }]);
    let asked = false;
    const eventStore = observed(h.ctx.eventStore!, {
      before: async (sql) => {
        if (!sql.includes('arrayMax') || asked) return;
        asked = true;
        await erase('installation', installation(1));
        // The worker ticks meanwhile, and waits for its next.
        for (let n = 0; n < 4; n += 1) await runAnalyticsErasures(h.ctx);
        expect(await pending()).toBe(1);
        expect(Number((await h.ctx.eventStore!.query<{ n: string }>(`SELECT count() AS n FROM events WHERE installation_id = '${installation(1)}'`))[0]!.n)).toBe(1);
      },
    });
    await w.pass(s + 2 * HOUR, { ...h.ctx, eventStore });
    expect((await w.enrolled(run)).map((one) => one.unit)).toEqual([1, 2]);
    // Hidden before it is gone.
    await w.pass(s + 3 * HOUR + 1);
    expect(await w.standing(run)).toMatchObject({ a: { enrolled: 0 }, b: { enrolled: 1 } });
    await complete();
    await w.pass(s + 5 * HOUR);
    expect((await w.enrolled(run)).map((one) => one.unit)).toEqual([2]);
  });

  it('has its turn between two runs, and after a pass, when every run fails', async () => {
    await w.begin();
    await w.begin({ key: 'other' });
    await w.send([{ at: s + HOUR, unit: 1, experiments: { exp: 'a', other: 'a' } }]);
    let tried = 0;
    const failing = {
      ...h.ctx,
      eventStore: observed(h.ctx.eventStore!, {
        before: async (sql) => {
          if (!sql.includes('arrayMax')) return;
          if ((tried += 1) === 1) await erase('installation', installation(1));
          throw new Error('broken');
        },
      }),
    };
    const at = s + 2 * HOUR;
    await runExperiments(failing, () => at);
    expect(tried).toBe(1);
    // The next tick of the worker, should it come before that of the erasures.
    await runExperiments(failing, () => at + 30_000);
    expect(tried).toBe(1);
    await runExperiments(failing, () => at + 60_000);
    expect(tried).toBe(2);
    await complete();
  });

  it('enrols who came back while the erasure was pending, from then', async () => {
    const run = await w.begin();
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }]);
    await w.pass(s + 2 * HOUR);
    await erase('installation', installation(1));
    await w.send([{ at: s + 3 * HOUR, unit: 1, variant: 'b' }]);
    await w.pass(s + 4 * HOUR);
    await complete();
    expect(await w.enrolled(run)).toEqual([]);
    // Nothing but these events says so, and they are of a day that no later one reached.
    await w.send([{ at: s + DAY + 2 * HOUR, unit: 2, variant: 'b' }]);
    await w.pass(s + DAY + 3 * HOUR);
    expect(await w.enrolled(run)).toMatchObject([{ unit: 1, variant: 'b', hours: 3 }, { unit: 2 }]);
  });

  it('shares one lock with the pass', async () => {
    const run = await w.begin();
    await w.send([{ at: s + HOUR, unit: 1, variant: 'a' }]);
    await erase('installation', installation(1));
    await h.ctx.db.transaction(async (tx) => {
      expect(await lockEnrolments(tx, w.database.key)).toBe(true);
      await runAnalyticsErasures(h.ctx);
      await w.pass(s + 2 * HOUR);
      const [row] = await h.ctx.eventStore!.query<{ n: string }>("SELECT count() AS n FROM system.mutations WHERE database = currentDatabase() AND NOT is_done");
      expect(Number(row!.n)).toBe(0);
      expect(Number((await h.ctx.eventStore!.query<{ n: string }>('SELECT count() AS n FROM events'))[0]!.n)).toBe(1);
      expect((await w.runOf(run)).readAt).toBeNull();
    });
    await complete();
    await w.pass(s + 2 * HOUR);
    expect((await w.runOf(run)).readAt).not.toBeNull();
    expect(await w.enrolled(run)).toEqual([]);
  });
});
