import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, todayIn } from '../../src/services/analytics-query.js';
import { announceLate } from '../../src/services/support/late.js';
import { measureChanged } from '../../src/services/support/measures.js';
import { asAdmin } from '../setup/api.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { setupSupport, type SupportSetup } from '../setup/support.js';

/**
 * The reports at the reference workload of Customer Support 9.4: 200,000 conversations over 200 days, and what they cost whoever never opens one.
 * `INLET_LOAD=1 INLET_TEST_SLOT=3 npx vitest run test/load/support-reports-budget.test.ts`.
 */
const COUNT = 200_000;
const BUDGET_MS = 300;

describe.runIf(process.env.INLET_LOAD === '1')('the budget of the reports of support', () => {
  let h: Harness;
  let s: SupportSetup;
  const timed = async (work: () => Promise<unknown>) => {
    const began = performance.now();
    await work();
    return Math.round(performance.now() - began);
  };

  beforeAll(async () => {
    h = await createHarness();
    await h.reset();
    s = await setupSupport(h);
    const run = (query: ReturnType<typeof sql>) => h.ctx.db.execute(query);
    await run(sql`insert into support_tags (id, support_database_id, name, name_key, color) select 'tag_l' || n, ${s.databaseId}, 'Tag ' || n, 'tag ' || n, 'gray' from generate_series(1, 40) n`);
    await run(sql`
      insert into support_conversations (id, support_database_id, number, subject, state, source, app_version, times_reopened, awaiting_since, created_at, state_since, last_entry_at, updated_at)
      select 'cnv_l' || n, ${s.databaseId}, n, 'Subject ' || n, (case when n % 50 = 0 then 'open' else 'solved' end)::inlet_support_state, (case when n % 3 = 0 then 'email' else 'app' end)::inlet_support_source, '1.' || n % 60, 0, case when n % 50 = 0 then at end, at, at, at, at
        from (select n, now() - n * interval '200 days' / ${COUNT}::int as at from generate_series(1, ${COUNT}::int) n) x`);
    await run(sql`
      insert into support_entries (id, support_database_id, conversation_id, position, client_position, kind, participant_id, user_id, text, leaves_at, released_at, activity_kind, details, created_at)
      select 'ent_l' || c.number || '_' || k, ${s.databaseId}, c.id, k, case when k < 3 then k end, (case k when 1 then 'message' when 2 then 'reply' else 'activity' end)::inlet_support_entry_kind, case when k = 1 then 'prt_x' end, case when k > 1 then 'usr_x' end,
             case when k < 3 then 'Text' end, case when k = 2 then t end, case when k = 2 then t end, case when k = 3 then 'state_changed' end, case when k = 3 then '{"from":"open","to":"solved"}'::jsonb end, t
        from support_conversations c cross join generate_series(1, 3) k cross join lateral (select c.created_at + (k - 1) * (c.number % 977) * interval '1 minute' as t) x where k < 3 or c.state = 'solved'`);
    await run(sql`insert into support_conversation_tags (conversation_id, tag_id) select 'cnv_l' || n, 'tag_l' || (n * k) % 40 + 1 from generate_series(1, ${COUNT}::int) n cross join generate_series(1, 2) k on conflict do nothing`);
    for (const table of ['support_conversations', 'support_entries', 'support_conversation_tags']) await run(sql`analyze ${sql.identifier(table)}`);
  }, 600_000);
  afterAll(() => h.close());

  it('measures what an installation has already, then costs next to nothing', async () => {
    const all = await timed(async () => expect(await measureChanged(h.ctx)).toBe(COUNT));
    await h.ctx.db.execute(sql`analyze support_measures`);
    const idle: number[] = [];
    const whole: number[] = [];
    const late: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      idle.push(await timed(() => measureChanged(h.ctx, new Date(Date.now() - 900_000))));
      whole.push(await timed(() => measureChanged(h.ctx)));
      late.push(await timed(() => announceLate(h.ctx)));
    }
    console.log({ all, idle, whole, late });
    expect(Math.max(...idle)).toBeLessThan(200);
  }, 600_000);

  it('answers within 300 ms on 200,000 measures', async () => {
    const today = todayIn('UTC', Date.now());
    const took: Record<string, number[]> = {};
    for (const days of [30, 90, 200]) {
      for (const split of ['', '&split=channel', '&split=version', '&split=tag', '&split=assignee']) {
        const name = `${days} days${split}`;
        took[name] = [];
        for (let i = 0; i < 20; i += 1) {
          took[name].push(await timed(async () => expect((await asAdmin(h, 'GET', `${s.base}/report?from=${addDays(today, 1 - days)}&to=${today}${split}`)).statusCode).toBe(200)));
        }
        took[name].sort((a, b) => a - b);
      }
    }
    const p95 = Object.fromEntries(Object.entries(took).map(([name, all]) => [name, all[18]!]));
    console.log(Object.fromEntries(Object.entries(took).map(([name, all]) => [name, `median ${all[10]}, p95 ${all[18]}`])));
    expect(Object.entries(p95).filter(([, ms]) => ms > BUDGET_MS)).toEqual([]);
  }, 600_000);
});
