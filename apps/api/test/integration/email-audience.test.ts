import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { groupSizes, planSteps, WAVE_PLANS } from '@inlet/shared/email';
import type { AppContext } from '../../src/context.js';
import { emailContacts, emailLists, emailMessages, emailSendings } from '../../src/db/schema.js';
import { audienceSql, countAudience, drawAudience, FOLLOWS_NOBODY, SendingChanged, waveEnd } from '../../src/services/email/audience.js';
import { figuresOf } from '../../src/services/email/counters.js';
import { deleteContact, removeContact } from '../../src/services/email/contacts.js';
import { stillToReceive } from '../../src/services/email/sending-acts.js';
import { contactTransaction } from '../../src/services/email/contacts-transaction.js';
import { stageMessages } from '../../src/services/email/staging.js';
import { changeMessages, forgetRecipient } from '../../src/services/email/states.js';
import { refusalSql } from '../../src/services/email/suppressions.js';
import { asAdmin, createCredential, createProject, errorCode, withKey } from '../setup/api.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { connectFake, countersAndTruth, databaseRow, deliver } from '../setup/mail.js';
import { addPeople, audienceOf, CONTENT, draftOf, draw, edition, sendingRow, stage, stagedOf, startedSending } from '../setup/sendings.js';

/** Who a sending is for (EM-601 to EM-604, EM-617, EM-626, Email Campaigns A.1): counted, drawn once, and staged. */
describe('the audience of a sending', () => {
  let h: Harness;
  let id: string;
  let news: string;
  let beta: string;
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => asAdmin(h, method, `/v1/email-databases/${id}${path}`, body);
  const count = async (draft: Parameters<typeof draftOf>[0]) => countAudience(h.ctx, await databaseRow(h.ctx, id), draftOf(draft), FOLLOWS_NOBODY);
  const createDatabase = async (name: string) => (await asAdmin(h, 'POST', `/v1/projects/${await createProject(h, name)}/email-databases`, { name })).json().id as string;
  const createList = async (name: string) => (await call('POST', '/lists', { name, doubleOptIn: false })).json().id as string;
  const segment = async (rule: unknown) => (await call('POST', '/segments', { name: 'S', definition: { groups: [{ rules: [rule] }] } })).json().id as string;
  const addressesOf = async (draft: Parameters<typeof draftOf>[0]) => {
    const condition = await audienceSql(h.ctx, h.ctx.db, await databaseRow(h.ctx, id), draftOf(draft), FOLLOWS_NOBODY, new Date());
    return (await h.ctx.db.select({ key: emailContacts.addressNormalized }).from(emailContacts).where(condition).orderBy(emailContacts.addressNormalized)).map(({ key }) => key);
  };
  const refusal = async (draft: Parameters<typeof draftOf>[0]) => {
    const error = await count(draft).then(() => null, (thrown: unknown) => thrown as { code: string; details?: { path: string }[] });
    return error && [error.code, ...(error.details ?? []).map(({ path }) => path)];
  };

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0], INLET_CLICKHOUSE_URL: '' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    installFakeProvider();
    id = await createDatabase('Harbour');
    await connectFake(h.ctx, id);
    [news, beta] = [await createList('News'), await createList('Beta')];
  });

  describe('the condition (EM-601 to EM-603)', () => {
    it('asks whether somebody is on a list by the person, also of a list that PostgreSQL has no statistics of yet, as after an import', async () => {
      await h.ctx.db.execute(sql`insert into email_contacts (id, email_database_id, address, address_normalized, address_hash, source) select 'ctc_' || i, ${id}, 'p' || i || '@example.com', 'p' || i || '@example.com', 'h' || i, 'import' from generate_series(1, 20000) i`);
      await h.ctx.db.execute(sql`insert into email_subscriptions (contact_id, list_id, state, source) select id, ${beta}, 'subscribed', 'import' from email_contacts`);
      await h.ctx.db.execute(sql`analyze email_contacts, email_subscriptions`);
      await h.ctx.db.execute(sql`insert into email_subscriptions (contact_id, list_id, state, source) select id, ${news}, 'subscribed', 'import' from email_contacts limit 1500`);
      const asked = refusalSql({ databaseId: id, addressHash: sql`c.address_hash`, contactId: sql`c.id`, pausedUntil: sql`c.marketing_paused_until`, stream: sql`'marketing'`, critical: sql`false`, listId: sql`${news}::text` });
      const { rows } = await h.ctx.db.execute(sql`explain select ${asked} from email_contacts c where exists (select 1 from email_subscriptions s where s.contact_id = c.id and s.list_id = ${news} and s.state = 'subscribed')`);
      const plan = rows.map((row) => Object.values(row)[0]).join('\n');
      // Through the list, each person would read all of it: 100,000 people did not count in 20 seconds.
      expect(plan.slice(plan.indexOf('SubPlan'))).toContain('email_subscriptions_contact_id_list_id_pk');
      expect(plan.slice(plan.indexOf('SubPlan'))).not.toContain('email_subscriptions_list_idx');
      expect((await count({ listId: news })).recipients).toBe(1_500);
    });

    it('narrows a list by a segment and tags, and leaves out lists, tags and an earlier campaign with its follow-ups', async () => {
      await addPeople(h.ctx, id, 2, { prefix: 'plain', lists: [news], language: 'fr' });
      await addPeople(h.ctx, id, 2, { prefix: 'vip', lists: [news], language: 'fr', tags: ['VIP'] });
      await addPeople(h.ctx, id, 1, { prefix: 'english', lists: [news], language: 'en', tags: ['VIP'] });
      await addPeople(h.ctx, id, 1, { prefix: 'both', lists: [news, beta], language: 'fr', tags: ['VIP'] });
      await addPeople(h.ctx, id, 1, { prefix: 'left', lists: [news], state: 'unsubscribed', language: 'fr', tags: ['VIP'] });
      await addPeople(h.ctx, id, 1, { prefix: 'waits', lists: [news], state: 'pending', language: 'fr', tags: ['VIP'] });
      await addPeople(h.ctx, id, 1, { prefix: 'nowhere', language: 'fr', tags: ['VIP'] });
      await addPeople(h.ctx, id, 1, { prefix: 'staff', lists: [news], language: 'fr', tags: ['VIP', 'Staff'] });
      const [first, second, third] = await addPeople(h.ctx, id, 3, { prefix: 'had', lists: [news], language: 'fr', tags: ['vip'] });
      const french = await segment({ field: 'language', operator: 'equals', value: 'fr' });
      const earlier = await startedSending(h.ctx, id, { listId: news });
      const follow = await startedSending(h.ctx, id, { listId: news }, { followsId: earlier });
      const again = await startedSending(h.ctx, id, { listId: news }, { followsId: follow });
      for (const [contact, sending] of [[first, earlier], [second, follow], [third, again]]) await h.ctx.db.execute(sql`insert into email_recipients (contact_id, sending_id, sending_kind, list_id) values (${contact}, ${sending}, 'campaign', ${news})`);

      const all = ['both1', 'english1', 'had1', 'had2', 'had3', 'plain1', 'plain2', 'staff1', 'vip1', 'vip2'].map((one) => `${one}@example.com`);
      const without = (...names: string[]) => all.filter((one) => !names.some((name) => one.startsWith(name)));
      expect(await addressesOf({ listId: news })).toEqual(all);
      expect(await addressesOf({ listId: news, audience: { segmentId: french } })).toEqual(without('english'));
      expect(await addressesOf({ listId: news, audience: { rules: { match: 'all', groups: [{ match: 'all', rules: [{ field: 'language', operator: 'equals', value: 'fr' }] }] } } })).toEqual(without('english'));
      expect(await addressesOf({ listId: news, audience: { tags: ['Vip'] } })).toEqual(without('plain'));
      expect(await addressesOf({ listId: news, audience: { exclude: { lists: [beta] } } })).toEqual(without('both'));
      expect(await addressesOf({ listId: news, audience: { exclude: { tags: ['STAFF'] } } })).toEqual(without('staff'));
      expect(await addressesOf({ listId: news, audience: { exclude: { segments: [french] } } })).toEqual(['english1@example.com']);
      expect(await addressesOf({ listId: news, audience: { exclude: { sendings: [earlier] } } })).toEqual(without('had'));
      expect(await addressesOf({ listId: news, audience: { exclude: { sendings: [again] } } })).toEqual(without('had3'));
      const whole = { listId: news, audience: { segmentId: french, tags: ['vip'], exclude: { lists: [beta], tags: ['staff'], sendings: [earlier] } } };
      expect(await addressesOf(whole)).toEqual(['vip1@example.com', 'vip2@example.com']);
      expect(await count(whole)).toMatchObject({ recipients: 2, matched: 2 });
    });

    it('excludes by a segment only those it holds for, a missing value among those it does not', async () => {
      await addPeople(h.ctx, id, 1, { prefix: 'named', lists: [news], firstName: 'Bob' });
      await addPeople(h.ctx, id, 1, { prefix: 'unnamed', lists: [news], firstName: null });
      expect(await addressesOf({ listId: news, audience: { exclude: { segments: [await segment({ field: 'firstName', operator: 'equals', value: 'bob' })] } } })).toEqual(['unnamed1@example.com']);
    });

    it('a tag that nobody carries matches nobody, and excludes nobody', async () => {
      await addPeople(h.ctx, id, 2, { lists: [news] });
      expect(await addressesOf({ listId: news, audience: { tags: ['gone'] } })).toEqual([]);
      expect(await addressesOf({ listId: news, audience: { exclude: { tags: ['gone'] } } })).toHaveLength(2);
    });

    it('a list, a segment or a sending that is gone refuses, and never means everyone', async () => {
      await addPeople(h.ctx, id, 3, { lists: [news, beta] });
      const inBeta = { field: 'list', list: beta, operator: 'not_equals', value: 'subscribed' };
      const saved = await segment(inBeta);
      const gone = await segment(inBeta);
      await call('DELETE', `/segments/${gone}`);
      // Of another email database: as good as gone.
      const other = await createDatabase('Elsewhere');
      const [theirs] = await h.ctx.db.select().from(emailLists).where(eq(emailLists.emailDatabaseId, other));
      const theirSegment = (await asAdmin(h, 'POST', `/v1/email-databases/${other}/segments`, { name: 'S', definition: { groups: [{ rules: [{ field: 'userId', operator: 'not_exists' }] }] } })).json().id as string;
      await h.ctx.db.insert(emailSendings).values({ id: 'cmp_theirs', emailDatabaseId: other, kind: 'campaign', name: 'Theirs', draft: draftOf(), audienceSize: 0 });

      expect(await refusal({ listId: null })).toEqual(['validation_failed', 'listId']);
      for (const list of ['lst_gone', theirs!.id, 'beta']) {
        expect(await refusal({ listId: list })).toEqual(['not_found', 'listId']);
        expect(await refusal({ listId: news, audience: { exclude: { lists: [beta, list] } } })).toEqual(['not_found', 'audience.exclude.lists.1']);
      }
      for (const one of [gone, theirSegment, 'x']) {
        expect(await refusal({ listId: news, audience: { segmentId: one } })).toEqual(['not_found', 'audience.segmentId']);
        expect(await refusal({ listId: news, audience: { exclude: { segments: [one] } } })).toEqual(['not_found', 'audience.exclude.segments.0']);
      }
      for (const one of ['cmp_gone', 'cmp_theirs']) {
        expect(await refusal({ listId: news, audience: { exclude: { sendings: [one] } } })).toEqual(['not_found', 'audience.exclude.sendings.0']);
        expect(await refusal({ listId: news, audience: { rules: { groups: [{ rules: [{ field: 'engagement', operator: 'not_received', sending: one }] }] } as never } })).toEqual(['segment_invalid', 'audience.rules.groups.0.rules.0.sending']);
      }
      expect(await refusal({ listId: null, stream: 'service' })).toBeNull();
      expect(await refusal({ listId: news, stream: 'service' })).toEqual(['validation_failed', 'listId']);
      const empty = { ...draftOf({ listId: news }), audience: { ...draftOf().audience, rules: { match: 'all', groups: [] } } };
      await expect(countAudience(h.ctx, await databaseRow(h.ctx, id), empty as never, FOLLOWS_NOBODY)).rejects.toMatchObject({ code: 'segment_invalid', details: [{ path: 'audience.rules.groups' }] });

      // The list named inside a segment, and one made again under its key.
      await call('DELETE', `/lists/${beta}?confirm=Beta`);
      const again = await createList('Beta');
      expect(again).not.toBe(beta);
      const inside = 'groups.0.rules.0.list';
      expect(await refusal({ listId: beta })).toEqual(['not_found', 'listId']);
      expect(await refusal({ listId: news, audience: { segmentId: saved } })).toEqual(['segment_invalid', `audience.segmentId.${inside}`]);
      expect(await refusal({ listId: news, audience: { exclude: { segments: [saved] } } })).toEqual(['segment_invalid', `audience.exclude.segments.0.${inside}`]);
      expect(await refusal({ listId: news, audience: { rules: { groups: [{ rules: [inBeta] }] } as never } })).toEqual(['segment_invalid', `audience.rules.${inside}`]);

      // The same when it starts: nobody is drawn.
      const sending = await startedSending(h.ctx, id, { listId: news, audience: { exclude: { lists: [beta] } } });
      await expect(draw(h.ctx, sending)).rejects.toMatchObject({ code: 'not_found' });
      expect(await audienceOf(h.ctx, sending)).toEqual([]);
      expect((await sendingRow(h.ctx, sending)).audienceSize).toBeNull();
    });

    it('a rule about a sending that has not begun is refused, since "received none" would hold for everyone', async () => {
      const sending = await startedSending(h.ctx, id, { listId: news });
      const rules = { groups: [{ rules: [{ field: 'engagement', operator: 'not_received', sending }] }] } as never;
      expect(await refusal({ listId: news, audience: { rules } })).toEqual(['segment_invalid', 'audience.rules.groups.0.rules.0.sending']);
      await draw(h.ctx, sending);
      expect(await refusal({ listId: news, audience: { rules } })).toBeNull();
    });

    it('a service campaign reaches who is on no list, and not who only awaits confirmation', async () => {
      await addPeople(h.ctx, id, 1, { prefix: 'nowhere' });
      await addPeople(h.ctx, id, 1, { prefix: 'left', lists: [news], state: 'unsubscribed' });
      await addPeople(h.ctx, id, 1, { prefix: 'waits', lists: [news, beta], state: 'pending' });
      const [mixed] = await addPeople(h.ctx, id, 1, { prefix: 'mixed', lists: [news], state: 'pending' });
      await h.ctx.db.execute(sql`insert into email_subscriptions (contact_id, list_id, state, source) values (${mixed}, ${beta}, 'subscribed', 'user')`);
      await addPeople(h.ctx, id, 1, { prefix: 'quiet' });
      await h.ctx.db.execute(sql`insert into email_opt_outs (email_database_id, address_hash, subject, source) select ${id}, address_hash, 'unsubscribed_all', 'user' from email_contacts where address_normalized = 'quiet1@example.com'`);
      const service = { stream: 'service' as const };
      expect(await addressesOf(service)).toEqual(['left1@example.com', 'mixed1@example.com', 'nowhere1@example.com', 'quiet1@example.com']);
      expect(await count(service)).toMatchObject({ recipients: 3, matched: 4, leftOut: { suppressed: 1 } });
      const sending = await startedSending(h.ctx, id, service);
      expect(await stage(h.ctx, sending)).toBe(true);
      const messages = await stagedOf(h.ctx, sending);
      expect(messages.map((one) => one.address).sort()).toEqual(['left1@example.com', 'mixed1@example.com', 'nowhere1@example.com']);
      expect(messages[0]).toMatchObject({ stream: 'service', listId: null, priority: 2, countsTowardCap: false });
    });
  });

  it('says who is left out and why, what they read, and which values are missing (EM-601)', async () => {
    await addPeople(h.ctx, id, 6, { prefix: 'none', lists: [news] });
    await addPeople(h.ctx, id, 3, { prefix: 'fr', lists: [news], language: 'fr-CA', firstName: null });
    await addPeople(h.ctx, id, 2, { prefix: 'de', lists: [news], language: 'de', firstName: null });
    await h.ctx.db.execute(sql`insert into email_opt_outs (email_database_id, address_hash, subject, source) select ${id}, address_hash, 'complaint', 'user' from email_contacts where address_normalized = 'none1@example.com'`);
    await h.ctx.db.execute(sql`update email_contacts set marketing_paused_until = now() + interval '1 day' where address_normalized = 'none2@example.com'`);
    // Of the two who agreed, one receives nothing.
    await h.ctx.db.execute(sql`update email_contacts set tracking_choice = 'granted' where address_normalized in ('none1@example.com', 'none3@example.com')`);
    const content = { en: edition('News {{company}}', 'Hello {{first_name}}'), fr: edition('Nouvelles', 'Bonjour {{first_name | "vous"}}'), de: edition('', 'Hallo') };
    expect(await count({ listId: news, content, holdoutPercent: 10 })).toEqual({
      recipients: 8, matched: 11,
      leftOut: { suppressed: 1, marketing_paused: 1, not_subscribed: 0, contact_deleted: 0, frequency_cap: 0, held_out: 1 },
      languages: [{ language: 'en', people: 4, edition: 'en' }, { language: 'fr-CA', people: 3, edition: 'fr' }, { language: 'de', people: 2, edition: 'en' }],
      // The French edition has a fallback; German readers get the English one.
      agreed: { en: 1, 'fr-CA': 0, de: 0 },
      emptyValues: { company: 6, first_name: 2 },
    });
    // A draft of which nothing is written yet, or whose sender has gone, is counted all the same.
    expect(await count({ listId: news, content: {}, senderId: 'snd_gone' })).toMatchObject({ recipients: 9, emptyValues: {} });
    // What is counted is what is drawn.
    const sending = await startedSending(h.ctx, id, { listId: news, content, holdoutPercent: 10 });
    expect(await draw(h.ctx, sending)).toBe(9);
    expect(await sendingRow(h.ctx, sending)).toMatchObject({ audienceSize: 9, heldOut: 1, leftOut: { suppressed: 1, marketing_paused: 1 } });
  });

  it('an exclusion holds after the messages of that campaign are deleted', async () => {
    await addPeople(h.ctx, id, 4, { prefix: 'early', lists: [news] });
    const [first, second] = [await startedSending(h.ctx, id, { listId: news, holdoutPercent: 25 }), await startedSending(h.ctx, id, { listId: news })];
    await stage(h.ctx, first);
    const waiting = await stagedOf(h.ctx, first);
    expect(waiting).toHaveLength(3);
    expect((await count({ listId: news, audience: { exclude: { sendings: [first] } } })).recipients).toBe(4);
    await h.ctx.db.transaction((tx) => changeMessages(tx, waiting.map((one) => one.id), () => ({ state: 'queued', wave: 1 })));
    await deliver(h.ctx);
    expect((await stagedOf(h.ctx, first)).map((one) => one.state)).toEqual(['accepted', 'accepted', 'accepted']);
    const facts = async () => (await h.ctx.db.execute(sql`select contact_id, sending_kind, list_id from email_recipients where sending_id = ${first} order by contact_id`)).rows;
    expect(await facts()).toEqual(waiting.map((one) => ({ contact_id: one.contactId, sending_kind: 'campaign', list_id: news })).sort((a, b) => (a.contact_id! < b.contact_id! ? -1 : 1)));
    await h.ctx.db.delete(emailMessages);
    const excluding = await count({ listId: news, audience: { exclude: { sendings: [first] } } });
    // The one held out of it received nothing.
    expect(excluding).toMatchObject({ recipients: 1, matched: 1 });
    expect((await count({ listId: news, audience: { exclude: { sendings: [second] } } })).recipients).toBe(4);
  });

  it('an acceptance waits for a deletion of its contact before it holds the message, so that neither waits for the other', async () => {
    const [ada, bob] = await addPeople(h.ctx, id, 2, { lists: [news] });
    const sending = await startedSending(h.ctx, id, { listId: news });
    await stage(h.ctx, sending);
    await h.ctx.db.transaction(async (tx) => changeMessages(tx, (await stagedOf(h.ctx, sending)).map((one) => one.id), () => ({ state: 'queued' })));
    let delivery = Promise.resolve();
    let waited = 0;
    await h.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from email_contacts where id = ${ada} for update`);
      delivery = deliver(h.ctx);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const began = performance.now();
      await forgetRecipient(tx, ada!);
      await tx.delete(emailContacts).where(eq(emailContacts.id, ada!));
      waited = performance.now() - began;
    });
    await delivery;
    // PostgreSQL looks for a deadlock after a second.
    expect(waited).toBeLessThan(700);
    expect((await stagedOf(h.ctx, sending)).map((one) => [one.contactId, one.state]).sort()).toEqual([[bob, 'accepted'], [null, 'accepted']].sort());
    expect((await h.ctx.db.execute(sql`select contact_id from email_recipients`)).rows).toEqual([{ contact_id: bob }]);
  });

  it('what leaves by the test connection made nobody a recipient (EM-202)', async () => {
    await h.ctx.db.execute(sql`update email_stream_assignments a set connection_id = c.id, default_sender_id = s.id from email_connections c, email_senders s where a.email_database_id = ${id} and c.email_database_id = ${id} and c.provider = 'test' and s.email_database_id = ${id} and s.sample`);
    await addPeople(h.ctx, id, 2, { lists: [news] });
    const sending = await startedSending(h.ctx, id, { listId: news });
    await stage(h.ctx, sending);
    const messages = await stagedOf(h.ctx, sending);
    expect(messages.map((one) => one.onTestConnection)).toEqual([true, true]);
    await h.ctx.db.transaction((tx) => changeMessages(tx, messages.map((one) => one.id), () => ({ state: 'queued' })));
    await deliver(h.ctx);
    expect((await stagedOf(h.ctx, sending)).every((one) => one.acceptedAt !== null)).toBe(true);
    expect((await h.ctx.db.execute(sql`select 1 from email_recipients`)).rows).toEqual([]);
  });

  describe('the draw (EM-604, A.1)', () => {
    const sha = (salt: string, word: string, contact: string) => createHash('sha256').update(`${salt}:${word}:${contact}`).digest('hex');
    const by = (salt: string, word: string, ids: readonly string[]) => [...ids].sort((a, b) => (sha(salt, word, a) < sha(salt, word, b) ? -1 : 1));

    it.each([
      { en: 300, fr: 0, holdoutPercent: 0, sharePercent: 0, splitPercent: 50 },
      { en: 230, fr: 70, holdoutPercent: 13, sharePercent: 20, splitPercent: 35 },
      { en: 40, fr: 260, holdoutPercent: 50, sharePercent: 60, splitPercent: 50 },
      { en: 101, fr: 0, holdoutPercent: 50, sharePercent: 100, splitPercent: 90 },
      { en: 3, fr: 1, holdoutPercent: 10, sharePercent: 5, splitPercent: 50 },
      { en: 1, fr: 0, holdoutPercent: 50, sharePercent: 100, splitPercent: 50 },
    ])('draws the same places for the same salt: $en and $fr people, $holdoutPercent % held out, $sharePercent % tested', async ({ en, fr, holdoutPercent, sharePercent, splitPercent }) => {
      const english = await addPeople(h.ctx, id, en, { prefix: 'en', lists: [news], language: 'en' });
      const french = fr === 0 ? [] : await addPeople(h.ctx, id, fr, { prefix: 'fr', lists: [news], language: 'fr' });
      const all = [...english, ...french];
      // Version B has other words in English only, so readers of French receive A whichever wins (EM-617).
      const test = sharePercent === 0 ? null : { what: 'subject' as const, b: { subjects: { en: 'Other news' } }, sharePercent, splitPercent };
      const draft = { listId: news, content: { ...CONTENT, fr: edition('Nouvelles', 'Bonjour') }, holdoutPercent, test };
      const salt = 'a salt\\of its own';
      const { heldOut } = groupSizes(all.length, { holdoutPercent, sharePercent, splitPercent });

      const held = new Set(by(salt, 'holdout', all).slice(0, heldOut));
      const testable = by(salt, 'test', english).filter((one) => !held.has(one));
      const sizes = groupSizes(all.length, { holdoutPercent, sharePercent, splitPercent, canTakePart: testable.length });
      const tested = testable.slice(0, sizes.test);
      const a = new Set(by(salt, 'variant', tested).slice(0, sizes.a));
      // Somebody held out is of the test when the next of the others is, or when it takes them all.
      const order = by(salt, 'test', english);
      const inTest = new Set(tested.length === 0 ? [] : order.filter((one, i) => tested.includes(one) || (held.has(one) && (tested.length === testable.length || tested.includes(order.slice(i).find((next) => !held.has(next)) ?? '')))));
      const places = [...by(salt, 'place', all.filter((one) => inTest.has(one))), ...by(salt, 'place', all.filter((one) => !inTest.has(one)))];
      const expected = places.map((contactId, i) => ({
        contactId, place: i + 1, heldOut: held.has(contactId), inTest: inTest.has(contactId), language: french.includes(contactId) ? 'fr' : 'en',
        variant: held.has(contactId) || test === null ? null : french.includes(contactId) || sizes.test === 0 ? 'a' : inTest.has(contactId) ? (a.has(contactId) ? 'a' : 'b') : null,
      }));

      const [first, second] = [await startedSending(h.ctx, id, draft, { salt }), await startedSending(h.ctx, id, draft, { salt })];
      for (const sending of [first, second]) {
        expect(await draw(h.ctx, sending)).toBe(all.length);
        expect((await audienceOf(h.ctx, sending)).map(({ contactId, place, heldOut, inTest: tests, language, variant }) => ({ contactId, place, heldOut, inTest: tests, language, variant }))).toEqual(expected);
        expect(await sendingRow(h.ctx, sending)).toMatchObject({ salt, audienceSize: all.length, heldOut: sizes.heldOut, testSize: inTest.size });
      }
    });

    it('gives each sending a salt of its own, and is drawn once however often it is asked', async () => {
      await addPeople(h.ctx, id, 50, { lists: [news] });
      const [first, second] = [await startedSending(h.ctx, id, { listId: news }), await startedSending(h.ctx, id, { listId: news })];
      expect(await Promise.all([draw(h.ctx, first), draw(h.ctx, first), draw(h.ctx, first)])).toEqual([50, 50, 50]);
      const drawn = await audienceOf(h.ctx, first);
      await addPeople(h.ctx, id, 5, { prefix: 'late', lists: [news] });
      expect(await draw(h.ctx, first)).toBe(50);
      expect(await audienceOf(h.ctx, first)).toEqual(drawn);
      expect(await draw(h.ctx, second)).toBe(55);
      expect((await sendingRow(h.ctx, first)).salt).not.toBe((await sendingRow(h.ctx, second)).salt);
      // One that fails after it leaves nothing of it.
      const third = await startedSending(h.ctx, id, { listId: news });
      await expect(h.ctx.db.transaction(async (tx) => {
        await drawAudience(h.ctx, tx, { id: third }, new Date());
        throw new Error('stopped');
      })).rejects.toThrow('stopped');
      expect([await audienceOf(h.ctx, third), (await sendingRow(h.ctx, third)).audienceSize]).toEqual([[], null]);
    });

    it.each([
      ['updated', { versionRevision: 1 }],
      ['given another content', { contentVersionId: 'ecv_other' }],
      ['unscheduled', { state: 'draft' as const }],
    ])('keeps nothing of a draw during which the sending was %s', async (_, change) => {
      const [first] = await addPeople(h.ctx, id, 5, { lists: [news] });
      const sending = await startedSending(h.ctx, id, { listId: news });
      let drawing: Promise<unknown> = Promise.resolve();
      await h.ctx.db.transaction(async (tx) => {
        // The draw has read the sending, and waits for a contact that somebody writes.
        await tx.execute(sql`select 1 from email_contacts where id = ${first} for update`);
        drawing = draw(h.ctx, sending).then((size) => size, (error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await h.ctx.db.update(emailSendings).set(change).where(eq(emailSendings.id, sending));
      });
      expect(await drawing).toBeInstanceOf(SendingChanged);
      expect(await audienceOf(h.ctx, sending)).toEqual([]);
      expect(await sendingRow(h.ctx, sending)).toMatchObject({ ...change, audienceSize: null, salt: null });
    });

    it('a test that rounds to nobody is no test: both people get A, or the only version of their language', async () => {
      await addPeople(h.ctx, id, 1, { prefix: 'en', lists: [news], language: 'en' });
      await addPeople(h.ctx, id, 1, { prefix: 'fr', lists: [news], language: 'fr' });
      const test = { what: 'content' as const, b: { content: { en: edition('Other', 'Other'), fr: edition('Autres', 'Autres') } }, sharePercent: 20 };
      const sending = await startedSending(h.ctx, id, { listId: news, test });
      expect(await stage(h.ctx, sending)).toBe(true);
      expect((await stagedOf(h.ctx, sending)).map((one) => [one.language, one.variant]).sort()).toEqual([['en', 'a'], ['fr', 'b']]);
      expect((await audienceOf(h.ctx, sending)).some((one) => one.inTest)).toBe(false);
      expect((await sendingRow(h.ctx, sending)).testSize).toBe(0);
    });

    it('a holdout of 10% of 1,000 is 100 people without a message', async () => {
      await addPeople(h.ctx, id, 1_000, { lists: [news] });
      const sending = await startedSending(h.ctx, id, { listId: news, holdoutPercent: 10 });
      expect((await count({ listId: news, holdoutPercent: 10 })).recipients).toBe(900);
      expect(await stage(h.ctx, sending)).toBe(true);
      const held = (await audienceOf(h.ctx, sending)).filter((one) => one.heldOut).map((one) => one.contactId);
      const written = (await stagedOf(h.ctx, sending)).map((one) => one.contactId);
      expect([held.length, new Set(written).size, written.length]).toEqual([100, 900, 900]);
      expect(written.filter((one) => held.includes(one!))).toEqual([]);
    });

    it.each(['before', 'after'])('somebody deleted as they are drawn, %s the draw holds them, is nobody or left out, and never named', async (when) => {
      const people = await addPeople(h.ctx, id, 20, { lists: [news] });
      const sending = await startedSending(h.ctx, id, { listId: news });
      const remove = () => contactTransaction(h.ctx, async (tx) => {
        const [contact] = await tx.select().from(emailContacts).where(eq(emailContacts.id, people[0]!)).for('update');
        await new Promise((resolve) => setTimeout(resolve, 200));
        await removeContact(tx, contact!);
      });
      const drawing = () => h.ctx.db.transaction(async (tx) => {
        await drawAudience(h.ctx, tx, { id: sending }, new Date());
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
      const [first, second] = when === 'before' ? [remove, drawing] : [drawing, remove];
      const began = first();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await Promise.all([began, second()]);
      const audience = await audienceOf(h.ctx, sending);
      expect(audience.filter(({ contactId }) => people.slice(1).includes(contactId))).toHaveLength(19);
      expect(audience.map(({ contactId }) => contactId)).not.toContain(people[0]);
      expect([audience.length, (await sendingRow(h.ctx, sending)).audienceSize]).toEqual(when === 'before' ? [19, 19] : [20, 20]);
      expect(await stageMessages(h.ctx, sending)).toBe(true);
      expect(await stagedOf(h.ctx, sending)).toHaveLength(19);
    });

    it('cuts waves of people into places, everybody once, whoever is held out or gone (EM-614, EM-626)', async () => {
      const people = await addPeople(h.ctx, id, 200, { lists: [news] });
      const sending = await startedSending(h.ctx, id, { listId: news, holdoutPercent: 30 });
      const size = await draw(h.ctx, sending);
      for (const one of [people[3]!, people[77]!]) expect((await call('DELETE', `/contacts/${one}`)).statusCode).toBe(200);
      const audience = await audienceOf(h.ctx, sending);
      expect(audience.map(({ place }) => place)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
      const receives = (one: (typeof audience)[number]) => !one.heldOut && people.includes(one.contactId);
      const treated = audience.filter(receives).length;
      let after = 0;
      for (const wave of planSteps(WAVE_PLANS[0]!, treated)) {
        const end = await waveEnd(h.ctx.db, sending, { after, upTo: size, people: wave });
        expect(audience.filter((one) => receives(one) && one.place > after && one.place <= end)).toHaveLength(wave);
        after = end;
      }
      expect(after).toBe(size);
      // No further than the test while it has no winner, and nobody of an audience that is empty.
      expect(await waveEnd(h.ctx.db, sending, { after: 0, upTo: 10, people: 100 })).toBe(10);
      const empty = await startedSending(h.ctx, id, { listId: beta });
      expect(await stage(h.ctx, empty)).toBe(true);
      expect(await sendingRow(h.ctx, empty)).toMatchObject({ audienceSize: 0, stagedPlace: 0, stagedAt: expect.any(Date) });
      expect(await waveEnd(h.ctx.db, empty, { after: 0, upTo: 0, people: 5 })).toBe(0);
    });
  });

  describe('staging', () => {
    /** The database as a process sees it that dies at its nth transaction, before or after the commit. */
    const dying = (nth: number, when: 'before' | 'after'): AppContext => {
      let n = 0;
      const transaction = async (work: (tx: unknown) => Promise<unknown>) => {
        n += 1;
        const last = n === nth;
        const done = await h.ctx.db.transaction(async (tx) => {
          const answer = await work(tx);
          if (last && when === 'before') throw new Error('killed');
          return answer;
        });
        if (last) throw new Error('killed');
        return done;
      };
      return { ...h.ctx, db: Object.create(h.ctx.db, { transaction: { value: transaction } }) as AppContext['db'] };
    };

    it('writes what a message of the queue holds, for the edition and the version each person gets', async () => {
      const [ada] = await addPeople(h.ctx, id, 1, { prefix: 'ada', lists: [news, beta], language: 'fr-CA', tags: ['VIP'] });
      await addPeople(h.ctx, id, 4, { prefix: 'en', lists: [news], firstName: null });
      await h.ctx.db.execute(sql`update email_contacts set company = 'Unread', attributes = '{"plan": "pro", "unread": 1}' where id = ${ada}`);
      await h.ctx.db.execute(sql`insert into email_attribute_keys (email_database_id, key, observed_types) values (${id}, 'plan', '{string}')`);
      await h.ctx.db.execute(sql`update email_lists set translations = '{"fr": {"name": "Nouvelles", "description": ""}}' where id = ${news}`);
      const body = 'Hello {{first_name | "there"}}\n\n{% if attr.plan == "pro" and tag == "VIP" and list == "beta" %}\nPro\n{% endif %}';
      const content = { en: { format: 'text' as const, subject: 'News', preheader: '', text: body }, fr: { format: 'text' as const, subject: 'Nouvelles', preheader: '', text: body } };
      const sending = await startedSending(h.ctx, id, { listId: news, content, test: { what: 'subject', b: { subjects: { en: 'Other' } }, sharePercent: 50 } }, { startedByUserId: 'usr_1' });
      const row = await sendingRow(h.ctx, sending);
      expect(await stage(h.ctx, sending)).toBe(true);
      const messages = await stagedOf(h.ctx, sending);
      const hers = messages.find((one) => one.contactId === ada)!;
      expect(hers).toMatchObject({
        emailDatabaseId: id, address: 'ada1@example.com', addressNormalized: 'ada1@example.com', recipientDomain: 'example.com', sendingKind: 'campaign', wave: null, variant: 'a', stream: 'marketing', listId: news, labels: [], critical: false,
        causedByUserId: 'usr_1', causedByCredentialId: null, language: 'fr', contentVersionId: row.contentVersionId, inlineContent: null, senderId: expect.stringMatching(/^snd_/), senderDomain: 'mail.example.com', priority: 3, state: 'pending', onTestConnection: false, countsTowardCap: true, connectionId: null, scheduledAt: null,
      });
      expect(hers.values).toEqual({ first_name: 'Ada', 'attr.plan': 'pro', tag: ['VIP'], list: expect.arrayContaining(['news', 'beta']), list_name: 'Nouvelles' });
      const others = messages.filter((one) => one !== hers);
      expect(others[0]!.values).toEqual({ tag: [], list: ['news'], list_name: 'News' });
      // The test is half of the four who read English. She and the two others leave after it, and those two wait for the winner, without a version.
      expect(others.map((one) => one.variant)).toEqual([expect.stringMatching(/^[ab]$/), expect.stringMatching(/^[ab]$/), null, null]);
      expect(messages.map((one) => one.place)).toEqual([1, 2, 3, 4, 5]);
    });

    it('an issue counts toward the cap when its newsletter says so (EM-474)', async () => {
      await addPeople(h.ctx, id, 1, { lists: [news] });
      await h.ctx.db.execute(sql`insert into email_newsletters (id, email_database_id, list_id, name, slug, timezone, default_language) values ('nwl_1', ${id}, ${news}, 'News', 'news', 'UTC', 'en')`);
      const quiet = await startedSending(h.ctx, id, { listId: news }, { kind: 'issue', newsletterId: 'nwl_1', slug: 'one' });
      await stage(h.ctx, quiet);
      await h.ctx.db.execute(sql`update email_newsletters set frequency_cap = true`);
      const counts = await startedSending(h.ctx, id, { listId: news }, { kind: 'issue', newsletterId: 'nwl_1', slug: 'two' });
      await stage(h.ctx, counts);
      expect([(await stagedOf(h.ctx, quiet))[0]!.countsTowardCap, (await stagedOf(h.ctx, counts))[0]!.countsTowardCap]).toEqual([false, true]);
    });

    it.each([[1, 'before'], [1, 'after'], [2, 'before'], [2, 'after'], [3, 'before'], [3, 'after']] as const)('killed between two batches, staging goes on and makes one message for each person: batch %i, %s its commit', async (nth, when) => {
      await addPeople(h.ctx, id, 2_100, { lists: [news] });
      const sending = await startedSending(h.ctx, id, { listId: news, holdoutPercent: 5 });
      await draw(h.ctx, sending);
      await expect(stageMessages(dying(nth, when), sending)).rejects.toThrow('killed');
      const done = Math.min(2_100, 1_000 * (when === 'after' ? nth : nth - 1));
      const audience = await audienceOf(h.ctx, sending);
      expect((await sendingRow(h.ctx, sending)).stagedPlace).toBe(done);
      expect((await stagedOf(h.ctx, sending)).map((one) => one.place)).toEqual(audience.filter((one) => !one.heldOut && one.place <= done).map((one) => one.place));
      // Two at once, as a second worker that takes over from one that is slow.
      expect(await Promise.all([stageMessages(h.ctx, sending), stageMessages(h.ctx, sending)])).toEqual([true, true]);
      expect((await stagedOf(h.ctx, sending)).map((one) => [one.contactId, one.place])).toEqual(audience.filter((one) => !one.heldOut).map((one) => [one.contactId, one.place]));
      expect(await sendingRow(h.ctx, sending)).toMatchObject({ stagedPlace: 2_100, stagedAt: expect.any(Date) });
      const { counted, truth } = await countersAndTruth(h.ctx, id);
      expect(counted).toEqual(truth);
    });

    it('stops when it is told, and makes nothing for a sending that has ended', async () => {
      await addPeople(h.ctx, id, 1_500, { lists: [news] });
      const sending = await startedSending(h.ctx, id, { listId: news });
      await draw(h.ctx, sending);
      let asked = 0;
      expect(await stageMessages(h.ctx, sending, () => (asked += 1) > 1)).toBe(false);
      expect(await stagedOf(h.ctx, sending)).toHaveLength(1_000);
      await h.ctx.db.update(emailSendings).set({ state: 'stopped' }).where(eq(emailSendings.id, sending));
      expect(await stageMessages(h.ctx, sending)).toBe(true);
      expect(await stagedOf(h.ctx, sending)).toHaveLength(1_000);
      await h.ctx.db.update(emailSendings).set({ state: 'paused' }).where(eq(emailSendings.id, sending));
      expect(await stageMessages(h.ctx, sending)).toBe(true);
      expect(await stagedOf(h.ctx, sending)).toHaveLength(1_500);
      expect(await stageMessages(h.ctx, 'cmp_gone')).toBe(true);
      // Held at its time, before anybody was drawn.
      const held = await startedSending(h.ctx, id, { listId: news }, { state: 'held' });
      expect(await stageMessages(h.ctx, held)).toBe(true);
      expect((await sendingRow(h.ctx, held)).stagedAt).toBeNull();
    });

    it('a contact deleted while it is staged leaves no message and no gap that stops it', async () => {
      const people = await addPeople(h.ctx, id, 2_300, { lists: [news] });
      const sending = await startedSending(h.ctx, id, { listId: news });
      await draw(h.ctx, sending);
      const audience = await audienceOf(h.ctx, sending);
      const principal = { kind: 'user', user: { id: 'usr_1' } } as never;
      const database = await databaseRow(h.ctx, id);
      const remove = (place: number) => deleteContact(h.ctx, database, principal, audience[place - 1]!.contactId);
      // The last of a batch and the first of the next, before; then some while it runs.
      await remove(1_000);
      await remove(1_001);
      // One is being deleted, and holds its contact, when the batch that has it begins.
      let letGo = () => {};
      const waits = new Promise<void>((resolve) => (letGo = resolve));
      const deletion = contactTransaction(h.ctx, async (tx) => {
        const [contact] = await tx.select().from(emailContacts).where(eq(emailContacts.id, audience[4]!.contactId)).for('update');
        await waits;
        await removeContact(tx, contact!);
      });
      const staging = stageMessages(h.ctx, sending);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const reached = (await sendingRow(h.ctx, sending)).stagedPlace;
      letGo();
      await deletion;
      expect(reached).toBe(0);
      const during = Array.from({ length: 20 }, (_, i) => 20 + i * 110).map(remove);
      expect(await staging).toBe(true);
      await Promise.all(during);

      const messages = await stagedOf(h.ctx, sending);
      const left = (await audienceOf(h.ctx, sending)).filter(({ contactId }) => people.includes(contactId));
      expect(left).toHaveLength(people.length - 23);
      expect(messages.filter((one) => one.contactId !== null).map((one) => one.place)).toEqual(left.map((one) => one.place));
      // Those deleted after their batch had a message, which nobody will receive.
      expect(messages.filter((one) => one.contactId === null).every((one) => one.state === 'skipped' && one.address === null)).toBe(true);
      expect(messages.some((one) => [5, 1_000, 1_001].includes(one.place))).toBe(false);
      expect((await sendingRow(h.ctx, sending)).stagedAt).not.toBeNull();
      const { counted, truth } = await countersAndTruth(h.ctx, id);
      expect(counted).toEqual(truth);
    });

    it('who is still to receive one that is not staged yet is counted without those deleted since', async () => {
      const people = await addPeople(h.ctx, id, 5, { lists: [news] });
      const sending = await startedSending(h.ctx, id, { listId: news });
      await draw(h.ctx, sending);
      expect((await call('DELETE', `/contacts/${people[0]}`)).statusCode).toBe(200);
      expect(await stillToReceive(h.ctx.db, await databaseRow(h.ctx, id), await sendingRow(h.ctx, sending))).toBe(4);
    });

    it('takes the address and the values of the moment, and nobody who joined since the draw', async () => {
      const [ada] = await addPeople(h.ctx, id, 1, { lists: [news] });
      const sending = await startedSending(h.ctx, id, { listId: news });
      await draw(h.ctx, sending);
      await addPeople(h.ctx, id, 1, { prefix: 'late', lists: [news] });
      await asAdmin(h, 'PATCH', `/v1/email-databases/${id}/contacts/${ada}`, { address: 'new@example.com', firstName: 'Augusta' });
      await stageMessages(h.ctx, sending);
      expect(await stagedOf(h.ctx, sending)).toMatchObject([{ contactId: ada, address: 'new@example.com', values: { first_name: 'Augusta' } }]);
    });

    it('is dated after a restore that is not released yet, so that the release does not doubt it', async () => {
      await addPeople(h.ctx, id, 1, { lists: [news] });
      const sending = await startedSending(h.ctx, id, { listId: news });
      const since = new Date(Date.now() + 60_000);
      await h.ctx.db.execute(sql`update email_databases set hold_label = 'r1', hold_since = ${since.toISOString()} where id = ${id}`);
      await draw(h.ctx, sending);
      await stageMessages({ ...h.ctx, env: { ...h.ctx.env, INLET_EMAIL_HOLD: 'r1' } }, sending);
      expect((await stagedOf(h.ctx, sending))[0]!.createdAt.getTime()).toBe(since.getTime() + 1);
    });
  });

  it('a wave given to a message moves its figures', async () => {
    await addPeople(h.ctx, id, 12, { lists: [news] });
    const sending = await startedSending(h.ctx, id, { listId: news, test: { what: 'subject', b: { subjects: { en: 'Other' } }, sharePercent: 50 } });
    await stage(h.ctx, sending);
    const released = (await stagedOf(h.ctx, sending)).slice(0, 8);
    await h.ctx.db.transaction((tx) => changeMessages(tx, released.map((one) => one.id), ({ variant }) => ({ state: 'queued', wave: 1, variant: variant ?? 'b' })));
    await deliver(h.ctx);
    const truth: Record<string, number> = {};
    for (const message of await stagedOf(h.ctx, sending)) {
      for (const { figure } of figuresOf(message)) {
        if (!['recipients', 'accepted'].includes(figure)) continue;
        const key = `${message.wave ?? 0} ${message.variant ?? ''} ${figure}`;
        truth[key] = (truth[key] ?? 0) + 1;
      }
    }
    const { rows } = await h.ctx.db.execute<{ wave: number; variant: string; recipients: number; accepted: number }>(sql`select wave, variant, recipients, accepted from email_counters where sending_id = ${sending} and dimension = 'total'`);
    const counted: Record<string, number> = {};
    for (const { wave, variant, ...figures } of rows) for (const [figure, n] of Object.entries(figures)) if (n !== 0) counted[`${wave} ${variant} ${figure}`] = (counted[`${wave} ${variant} ${figure}`] ?? 0) + n;
    expect(counted).toEqual(truth);
    expect(counted['0  recipients']).toBe(4);
  });

  it('a list or a segment that a sending depends on is not deleted, until it is over (EM-037, EM-068)', async () => {
    const [used, idle] = [await segment({ field: 'userId', operator: 'exists' }), await segment({ field: 'userId', operator: 'exists' })];
    const sending = await startedSending(h.ctx, id, { listId: news, audience: { segmentId: used, exclude: { lists: [beta] } } }, { segmentIds: [used] });
    const codes = async () => [errorCode(await call('DELETE', `/segments/${used}`)), errorCode(await call('DELETE', `/lists/${news}?confirm=News`)), errorCode(await call('DELETE', `/lists/${beta}?confirm=Beta`))];
    for (const state of ['scheduled', 'held', 'sending', 'paused'] as const) {
      await h.ctx.db.update(emailSendings).set({ state }).where(eq(emailSendings.id, sending));
      expect(await codes(), state).toEqual(['segment_in_use', 'list_in_use', 'list_in_use']);
      expect((await call('GET', `/lists/${beta}`)).json().usedBy).toBe(1);
    }
    expect((await call('DELETE', `/segments/${idle}`)).statusCode).toBe(200);
    await h.ctx.db.update(emailSendings).set({ state: 'sent' }).where(eq(emailSendings.id, sending));
    expect((await call('GET', `/lists/${beta}`)).json().usedBy).toBe(0);
    for (const path of [`/segments/${used}`, `/lists/${news}?confirm=News`, `/lists/${beta}?confirm=Beta`]) expect((await call('DELETE', path)).statusCode).toBe(200);
  });

  it('a segment says which scheduled sendings it is for, and a key that may not send to many does not change whom they reach (EM-068)', async () => {
    const { projectId } = await databaseRow(h.ctx, id);
    const used = await segment({ field: 'userId', operator: 'exists' });
    const sending = await startedSending(h.ctx, id, { listId: news, audience: { segmentId: used } }, { segmentIds: [used] });
    await h.ctx.db.update(emailSendings).set({ state: 'scheduled', audienceSize: null }).where(eq(emailSendings.id, sending));
    const usedBy = async () => (await call('GET', `/segments/${used}`)).json().usedBy.map((one: { id: string }) => one.id);
    expect(await usedBy()).toEqual([sending]);
    const { secret } = await createCredential(h, projectId, 'secret');
    const byKey = (body: unknown) => withKey(h.app, secret, 'PATCH', `/v1/email-databases/${id}/segments/${used}`, body);
    const definition = { groups: [{ rules: [{ field: 'language', operator: 'equals', value: 'fr' }] }] };
    expect(errorCode(await byKey({ definition }))).toBe('key_sending_disabled');
    expect((await byKey({ name: 'Renamed' })).statusCode).toBe(200);
    expect((await call('PATCH', `/segments/${used}`, { definition })).statusCode).toBe(200);
    // Once its people are drawn, a change of the segment changes nothing of it.
    await h.ctx.db.update(emailSendings).set({ state: 'sending', audienceSize: 3 }).where(eq(emailSendings.id, sending));
    expect(await usedBy()).toEqual([]);
    expect((await byKey({ definition })).statusCode).toBe(200);
  });

  it('nor is a list that only a rule or a segment of a sending names (EM-037)', async () => {
    const [byRule, bySegment, byExclusion, unused] = [await createList('Rule'), await createList('Segment'), await createList('Exclusion'), await createList('Unused')];
    const inList = (list: string) => ({ field: 'list' as const, list, operator: 'equals' as const, value: 'subscribed' as const });
    const [narrowing, excluding] = [await segment(inList(bySegment)), await segment({ field: 'subscribedAt', list: byExclusion, operator: 'within_last', days: 30 })];
    await segment(inList(unused));
    const rules = { match: 'all' as const, groups: [{ match: 'any' as const, rules: [{ field: 'userId' as const, operator: 'exists' as const }, inList(byRule)] }] };
    await startedSending(h.ctx, id, { listId: news, audience: { rules, exclude: { segments: [excluding] } } }, { segmentIds: [excluding] });
    await startedSending(h.ctx, id, { listId: news, audience: { segmentId: narrowing } }, { segmentIds: [narrowing] });
    const remove = async (list: string, name: string) => call('DELETE', `/lists/${list}?confirm=${name}`);
    const all = [[byRule, 'Rule'], [bySegment, 'Segment'], [byExclusion, 'Exclusion']] as const;
    for (const state of ['scheduled', 'held', 'sending', 'paused'] as const) {
      await h.ctx.db.update(emailSendings).set({ state });
      for (const [list, name] of all) expect(errorCode(await remove(list, name)), `${name}, ${state}`).toBe('list_in_use');
    }
    expect((await remove(unused, 'Unused')).statusCode).toBe(200);
    await h.ctx.db.update(emailSendings).set({ state: 'stopped' });
    for (const [list, name] of all) expect((await remove(list, name)).statusCode, name).toBe(200);
  });
});
