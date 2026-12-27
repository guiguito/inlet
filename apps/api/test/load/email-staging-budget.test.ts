import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { countAudience, FOLLOWS_NOBODY } from '../../src/services/email/audience.js';
import { stageMessages } from '../../src/services/email/staging.js';
import { asAdmin, createProject } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, databaseRow } from '../setup/mail.js';
import { draftOf, draw, edition, sendingRow, startedSending } from '../setup/sendings.js';

/**
 * A campaign to 100,000 people beside 200,000 contacts: counted, drawn and staged. By itself:
 * `INLET_LOAD=1 npx vitest run test/load/email-staging-budget.test.ts`.
 */
const RECIPIENTS = 100_000;

describe.runIf(process.env.INLET_LOAD === '1')('the pace of staging', () => {
  let h: Harness;
  let id: string;
  let listId: string;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
    installFakeProvider();
    id = (await asAdmin(h, 'POST', `/v1/projects/${await createProject(h, 'Shop')}/email-databases`, { name: 'Harbour' })).json().id;
    await connectFake(h.ctx, id);
    listId = (await asAdmin(h, 'GET', `/v1/email-databases/${id}/lists`)).json().lists[0].id;
    const run = (query: ReturnType<typeof sql>) => h.ctx.db.execute(query);
    await run(sql`
      insert into email_contacts (id, email_database_id, address, address_normalized, address_hash, first_name, company, language, attributes, source)
      select 'ctc_' || substr(md5(i::text), 1, 16), ${id}, 'p' || i || '@d' || i % 300 || '.example', 'p' || i || '@d' || i % 300 || '.example', md5('h' || i), 'P' || i, 'Company ' || i % 1000, (array['en', 'fr', 'fr-CA', 'de', null])[i % 5 + 1], jsonb_build_object('plan', case when i % 2 = 0 then 'pro' else 'free' end), 'import' from generate_series(1, ${RECIPIENTS * 2 + 4_000}) i`);
    await run(sql`insert into email_attribute_keys (email_database_id, key, observed_types) values (${id}, 'plan', '{string}')`);
    // Half of them on the list, and 2,000 of those suppressed.
    await run(sql`insert into email_subscriptions (contact_id, list_id, state, source) select id, ${listId}, 'subscribed', 'import' from email_contacts where attributes ->> 'plan' = 'pro'`);
    await run(sql`insert into email_opt_outs (email_database_id, address_hash, subject, source) select ${id}, address_hash, 'hard_bounce', 'bounce' from (select address_hash from email_contacts where attributes ->> 'plan' = 'pro' limit 2000) s`);
    for (const table of ['email_contacts', 'email_subscriptions', 'email_opt_outs']) await run(sql`vacuum analyze ${sql.identifier(table)}`);
  }, 300_000);
  afterAll(() => h.close());

  it('100,000 recipients in under 30 seconds beside 200,000 contacts', async () => {
    const draft = {
      listId, content: { en: edition('News {{first_name | "you"}}', 'For {{company | "you"}}, on {{attr.plan | "a plan"}}'), fr: edition('Nouvelles', 'Bonjour {{first_name | "vous"}}') },
      audience: { rules: { match: 'all' as const, groups: [{ match: 'all' as const, rules: [{ field: 'attribute' as const, key: 'plan', operator: 'equals' as const, value: 'pro' }] }] } },
      test: { what: 'subject' as const, b: { subjects: { en: 'Other' } } },
    };
    const took = async (work: () => Promise<unknown>) => {
      const began = performance.now();
      await work();
      return Math.round(performance.now() - began);
    };
    const countMs = await took(async () => expect((await countAudience(h.ctx, await databaseRow(h.ctx, id), draftOf(draft), FOLLOWS_NOBODY)).recipients).toBe(RECIPIENTS));
    const sending = await startedSending(h.ctx, id, draft);
    const drawMs = await took(() => draw(h.ctx, sending));
    const stageMs = await took(() => stageMessages(h.ctx, sending));
    console.log({ countMs, drawMs, stageMs });
    expect((await sendingRow(h.ctx, sending)).stagedAt).not.toBeNull();
    expect((await h.ctx.db.execute(sql`select count(*)::int as n, count(distinct contact_id)::int as people from email_messages where sending_id = ${sending}`)).rows).toEqual([{ n: RECIPIENTS, people: RECIPIENTS }]);
    expect(drawMs + stageMs).toBeLessThan(30_000);

    // EM-620: again, with a cap to ask about each of them, which half have reached.
    await h.ctx.db.execute(sql`update email_messages set state = 'accepted', attempts = 1, last_attempt_at = now(), on_test_connection = false where sending_id = ${sending} and place <= ${RECIPIENTS / 2}`);
    await h.ctx.db.execute(sql`update email_databases set cap_messages = 1, cap_days = 7 where id = ${id}`);
    const cappedCountMs = await took(async () => expect(await countAudience(h.ctx, await databaseRow(h.ctx, id), draftOf(draft), FOLLOWS_NOBODY)).toMatchObject({ recipients: RECIPIENTS / 2, leftOut: { frequency_cap: RECIPIENTS / 2 } }));
    const next = await startedSending(h.ctx, id, draft, { confirmedCount: RECIPIENTS / 2 });
    const cappedDrawMs = await took(() => draw(h.ctx, next));
    console.log({ cappedCountMs, cappedDrawMs });
    expect(cappedDrawMs).toBeLessThan(10_000);
  }, 300_000);
});
