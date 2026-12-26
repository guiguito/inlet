import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { WORDS_LANGUAGES, wordsFor } from '@inlet/shared/email';
import { createDb } from '../../src/db/index.js';
import { emailConfirmations, emailConsentRecords, emailContacts, emailMessages, emailSubscriptions } from '../../src/db/schema.js';
import { forgetReach } from '../../src/services/email/key-ceilings.js';
import { forgetSendRates } from '../../src/services/email/messages.js';
import { signUpRetries, stopSignUps } from '../../src/services/email/sign-up.js';
import { campaigns, type Campaigns } from '../setup/campaigns.js';
import { TEST_ENCRYPTION_KEYS } from '../setup/config.js';
import { installFakeProvider, type FakeProvider } from '../setup/fake-provider.js';
import { createHarness, type Harness } from '../setup/harness.js';
import { deliver, messagesOf } from '../setup/mail.js';
import { fill, press, visit } from '../setup/public.js';
import { CONTENT } from '../setup/sendings.js';

/** The subscribe page of a newsletter and its embed (Email Newsletters EM-460 to EM-463, EM-461; Email EM-032 to EM-036), and what somebody hostile may try. */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const PAGE = '/n/harbour-notes';
const ACT = `${PAGE}/subscribe`;

describe('the subscribe page of a newsletter', () => {
  let h: Harness;
  let c: Campaigns;
  let fake: FakeProvider;
  let n: Json;

  beforeAll(async () => {
    h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]!, INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com' });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    forgetReach();
    forgetSendRates();
    fake = installFakeProvider();
    c = await campaigns(h);
    n = await c.ok('POST', '/newsletters', { name: 'Harbour Notes', description: 'The sea, weekly.' });
  });

  const change = async (more: Json) => void (n = await c.ok('PATCH', `/newsletters/${n.id}`, { revision: n.revision, ...more }));
  const list = (more: Json, id = n.listId) => c.ok('PATCH', `/lists/${id}`, more);
  const page = (path = PAGE, headers: Record<string, string> = {}) => visit(h.app, path, headers);
  /** As a browser that opened the page and typed: its form, posted where it says. */
  const send = async (address: string, more: Record<string, string | null> = {}, path = PAGE) => {
    const { body } = await page(path);
    const [, action] = /<form method="post" action="([^"]+)"/.exec(body)!;
    return press(h.app, action!.replaceAll('&amp;', '&'), fill(body, 'subscribe', { email: address, ...more }));
  };
  const contact = async (address: string) => (await h.ctx.db.select().from(emailContacts).where(eq(emailContacts.addressNormalized, address)))[0];
  const stateOf = async (address: string, listId = n.listId) => (await h.ctx.db.select({ state: emailSubscriptions.state }).from(emailSubscriptions).innerJoin(emailContacts, eq(emailContacts.id, emailSubscriptions.contactId)).where(and(eq(emailContacts.addressNormalized, address), eq(emailSubscriptions.listId, listId))))[0]?.state ?? null;
  const records = async (address: string) => h.ctx.db.select().from(emailConsentRecords).where(eq(emailConsentRecords.contactId, (await contact(address))!.id)).orderBy(emailConsentRecords.id);
  const to = (address: string) => fake.accepted.filter((sent) => sent.to.address === address);
  const on = (address: string, more: Json = {}) => c.ok('POST', '/contacts', { address, subscriptions: [{ list: n.listId, consent: 'At the counter' }], ...more });
  const leaves = (address: string) => c.ok('POST', '/contacts', { address, subscriptions: [{ list: n.listId, state: 'unsubscribed' }] });
  const suppress = (address: string) => c.ok('POST', '/suppressions', { address });
  const confirmLink = (address: string) => /https:\/\/[^\s"]+(\/e\/c\/[\w-]+)/.exec(to(address).at(-1)!.text)![1]!;
  /** As a browser does it: the form of the page, untouched but for `changes`. */
  const confirm = async (address: string, changes: Record<string, string> = {}) => {
    const link = confirmLink(address);
    const { body: shown } = await visit(h.app, link);
    return { shown, answer: await press(h.app, link, fill(shown, 'confirm', changes)) };
  };
  const choice = async (address: string) => (await contact(address))!.trackingChoice;
  const ago = (days: number) => h.ctx.db.execute(sql`update email_messages set created_at = created_at - make_interval(days => ${days}), first_attempt_at = first_attempt_at - make_interval(days => ${days})`);

  it('answers the same to a new, a subscribed, a suppressed and a refused address, in the same words and status', async () => {
    for (const doubleOptIn of [true, false]) {
      await list({ doubleOptIn });
      const tag = doubleOptIn ? 'a' : 'b';
      await on(`on.${tag}@example.com`);
      await on(`left.${tag}@example.com`);
      await leaves(`left.${tag}@example.com`);
      await on(`gone.${tag}@example.com`);
      await suppress(`gone.${tag}@example.com`);
      await suppress(`never.${tag}@example.com`);
      const answers = [];
      const people = ['new', 'new', 'on', 'on', 'left', 'left', 'gone', 'never'].map((one) => `${one}.${tag}@example.com`);
      for (const address of people) {
        const began = performance.now();
        const { statusCode, headers: { date: _, ...headers }, body } = await send(address);
        // The answer waits for the next beat, whatever was done.
        expect(performance.now() - began, address).toBeGreaterThan(390);
        answers.push({ statusCode, headers, body });
      }
      for (const answer of answers) expect(answer).toEqual(answers[0]);
      expect(answers[0]!.statusCode).toBe(200);
      expect(answers[0]!.body).toContain(doubleOptIn ? 'Check your inbox to confirm.' : 'If this address needs to confirm, a message is on its way.');
      for (const address of people) expect(answers[0]!.body).not.toContain(address);
      await deliver(h.ctx);
      // One message each, though they asked twice: the second time, the new one of a list without confirmation is subscribed already. None to who is suppressed.
      expect(people.map((address) => to(address).length)).toEqual([1, 1, 1, 1, 1, 1, 0, 0]);
      expect(await Promise.all(['new', 'on', 'left', 'gone', 'never'].map((one) => stateOf(`${one}.${tag}@example.com`)))).toEqual([doubleOptIn ? 'pending' : 'subscribed', 'subscribed', 'unsubscribed', 'subscribed', null]);
      expect(await contact(`never.${tag}@example.com`)).toBeUndefined();
    }
  });

  it('a message that cannot be made is not told by the answer', async () => {
    await on('on@example.com');
    const same = await send('on@example.com');
    // The most contacts this email database may hold: a new address has no place, and one that is known does.
    const { emailContactsMax } = h.ctx.env.limits;
    h.ctx.env.limits.emailContactsMax = 1;
    try {
      const answer = await send('new@example.com');
      expect([answer.statusCode, answer.body]).toEqual([same.statusCode, same.body]);
      expect(await contact('new@example.com')).toBeUndefined();
    } finally {
      h.ctx.env.limits.emailContactsMax = emailContactsMax;
    }
  });

  it('somebody already subscribed is told by a message, once a day', async () => {
    await on('ada@example.com', { firstName: 'Ada', language: 'fr' });
    await Promise.all([send('ada@example.com'), send('Ada@Example.com')]);
    await send('ada@example.com');
    await deliver(h.ctx);
    expect(to('ada@example.com')).toMatchObject([{ subject: 'Vous êtes déjà abonné à Harbour Notes' }]);
    expect(await messagesOf(h.ctx, c.id)).toMatchObject([{ sendingKind: 'already_subscribed', stream: 'service', listId: n.listId, sendingId: n.listId, state: 'accepted', causedByUserId: null, causedByCredentialId: null, countsTowardCap: false }]);
    const [, link] = /https:\/\/inlet\.example\.com(\/e\/p\/[^\s"]+)/.exec(to('ada@example.com')[0]!.text)!;
    expect((await visit(h.app, link!)).body).toContain('ada@example.com');

    // For each list, and again the day after.
    const other = await c.ok('POST', '/newsletters', { name: 'Tide Tables' });
    await c.ok('POST', '/contacts', { address: 'ada@example.com', subscriptions: [{ list: other.listId, consent: 'x' }] });
    await send('ada@example.com', {}, '/n/tide-tables');
    await deliver(h.ctx);
    expect(to('ada@example.com')).toHaveLength(2);
    await ago(1);
    await change({ name: 'Harbour Letter' });
    await send('ada@example.com');
    await deliver(h.ctx);
    // By the name it has now.
    expect(to('ada@example.com').at(-1)!.subject).toBe('Vous êtes déjà abonné à Harbour Letter');
    expect(to('ada@example.com')).toHaveLength(3);
    // Nothing else changed.
    expect(await stateOf('ada@example.com')).toBe('subscribed');
  });

  it('who left this list is asked to confirm, whatever its setting', async () => {
    await list({ doubleOptIn: false });
    await on('ada@example.com');
    await leaves('ada@example.com');
    await send('ada@example.com');
    expect(await stateOf('ada@example.com')).toBe('unsubscribed');
    await deliver(h.ctx);
    await confirm('ada@example.com');
    expect(await stateOf('ada@example.com')).toBe('subscribed');

    // And whoever left everything.
    await on('zoe@example.com');
    await c.ok('POST', '/suppressions', { address: 'zoe@example.com', reason: 'unsubscribed_all' });
    await send('zoe@example.com');
    await deliver(h.ctx);
    await confirm('zoe@example.com');
    expect(await stateOf('zoe@example.com')).toBe('subscribed');
  });

  it('a filled hidden field subscribes nobody and says the same', async () => {
    const said = await send('person@example.com');
    const program = await send('program@example.com', { homepage: 'https://spam.example' });
    expect([program.statusCode, program.body]).toEqual([said.statusCode, said.body]);
    expect(await contact('program@example.com')).toBeUndefined();
    // Nobody sees it, and a screen reader or a keyboard does not meet it.
    expect((await page()).body).toMatch(/<div class="empty" aria-hidden="true"><label>Leave this field empty<input name="homepage" tabindex="-1" autocomplete="off"><\/label><\/div>/);
  });

  it('the box for tracking starts empty and its words are in the consent record', async () => {
    expect((await page()).body).not.toContain('name="tracking"');
    await change({ asks: { trackingConsent: true }, words: { en: { trackingConsent: 'Harbour may count\nwhat I <open>.' } } });
    const { body } = await page();
    expect(body).toMatch(/<input type="checkbox" name="tracking" value="1">/);
    expect(body).toContain('what I &lt;open&gt;.');

    await send('no@example.com');
    await send('yes@example.com', { tracking: '1', wording: 'I agree to everything' });
    // Nobody has proved that the address is theirs yet.
    expect((await contact('yes@example.com'))!.trackingChoice).not.toBe('granted');
    await deliver(h.ctx);
    // Asked again there, beside the same words, and empty again: whoever ticked it may have been anybody.
    const { shown } = await confirm('yes@example.com', { tracking: '1' });
    expect(shown).toMatch(/<form method="post"[^>]*><input[^>]*value="confirm"><label class="choice"><input type="checkbox" name="tracking" value="1"><span class="text">Harbour may count\nwhat I &lt;open&gt;\.<\/span><\/label><button/);
    // Nobody is asked who did not tick it, nor agrees by saying so.
    expect((await confirm('no@example.com', { tracking: '1' })).shown).not.toContain('name="tracking"');
    expect([(await contact('yes@example.com'))!.trackingChoice, (await contact('no@example.com'))!.trackingChoice]).toEqual(['granted', 'unknown']);
    expect(await records('yes@example.com')).toMatchObject([
      { state: 'pending', source: 'public_page', placement: 'subscribe_page', language: 'en', pageAddress: 'https://inlet.example.com/n/harbour-notes', wording: 'You will receive Harbour Notes. You can unsubscribe at any time.', wordingVersion: `newsletter-${n.revision}`, actorUserId: null, actorCredentialId: null },
      { state: 'subscribed', source: 'public_page', placement: 'subscribe_page', wording: 'You will receive Harbour Notes. You can unsubscribe at any time.', requestedAt: expect.any(Date) },
      { state: 'granted', listId: null, source: 'public_page', placement: 'subscribe_page', wording: 'Harbour may count\nwhat I <open>.', wordingVersion: `newsletter-${n.revision}` },
    ]);

    // Without a confirmation, at once; but nobody undoes on a form what a person refused.
    await list({ doubleOptIn: false });
    await send('single@example.com', { tracking: '1' });
    expect((await records('single@example.com')).map(({ state }) => state)).toEqual(['subscribed', 'granted']);
    await c.ok('POST', '/contacts', { address: 'refused@example.com', tracking: { choice: 'refused' } });
    await c.ok('POST', '/contacts', { address: 'known@example.com' });
    for (const address of ['refused@example.com', 'known@example.com']) await send(address, { tracking: '1' });
    expect([await choice('refused@example.com'), await stateOf('refused@example.com')]).toEqual(['refused', 'subscribed']);
    // Nor agrees for a contact who was there before: the form does not prove that it is theirs.
    expect([await choice('known@example.com'), await stateOf('known@example.com')]).toEqual(['unknown', 'subscribed']);
    expect((await records('known@example.com')).map(({ state }) => state)).toEqual(['subscribed']);
    // Nor does a stranger decide for somebody who is subscribed.
    await on('on@example.com');
    await send('on@example.com', { tracking: '1' });
    expect((await contact('on@example.com'))!.trackingChoice).toBe('unknown');
  });

  it('a stranger’s tick grants nothing: only the box of the confirmation does, a refusal made since included', async () => {
    await change({ asks: { trackingConsent: true } });
    const people = ['unknown.no', 'unknown.yes', 'refused.no', 'refused.yes', 'later.no', 'later.yes'].map((one) => `${one}@example.com`);
    for (const address of people) {
      await c.ok('POST', '/contacts', { address, ...(address.startsWith('refused') ? { tracking: { choice: 'refused' } } : {}) });
      await send(address, { tracking: '1' });
      if (address.startsWith('later')) await c.ok('POST', '/contacts', { address, tracking: { choice: 'refused' } });
    }
    await deliver(h.ctx);
    for (const address of people) {
      expect((await confirm(address, address.includes('yes') ? { tracking: '1' } : {})).answer.statusCode).toBe(200);
      expect(await stateOf(address)).toBe('subscribed');
    }
    expect(await Promise.all(people.map(choice))).toEqual(['unknown', 'granted', 'refused', 'granted', 'refused', 'granted']);
    // A press of an old button, or by a program, is no tick.
    await send('bare@example.com', { tracking: '1' });
    await deliver(h.ctx);
    await press(h.app, confirmLink('bare@example.com'), {});
    expect([await stateOf('bare@example.com'), await choice('bare@example.com')]).toEqual(['subscribed', 'unknown']);
  });

  it('forms that wait for one contact hold up nobody else, and answer as any other', async () => {
    await on('held@example.com');
    const same = await send('other@example.com');
    const letGo = await hold('held@example.com', 8_000);
    try {
      const began = performance.now();
      const forms = Array.from({ length: 12 }, () => press(h.app, `${ACT}?from=subscribe_page&language=en`, { email: 'held@example.com' }));
      await new Promise((resolve) => setTimeout(resolve, 60));
      const opened = performance.now();
      expect((await page('/e/u/not-a-link')).statusCode).toBe(404);
      for (let i = 0; i < 5; i += 1) expect((await page()).statusCode).toBe(200);
      expect(performance.now() - opened).toBeLessThan(400);
      for (const answer of await Promise.all(forms)) expect([answer.statusCode, answer.body]).toEqual([same.statusCode, same.body]);
      // Though nobody let go of it.
      expect(performance.now() - began).toBeLessThan(5_000);

      // More than may wait are told to try again, whoever they are, and what they typed stays.
      const crowd = Array.from({ length: 100 }, () => press(h.app, ACT, { email: 'held@example.com' }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      const over = await Promise.all(['held@example.com', 'new@example.com'].map((email) => press(h.app, ACT, { email, first_name: 'Ada' })));
      for (const [i, answer] of over.entries()) {
        expect([answer.statusCode, answer.headers['retry-after']]).toEqual([503, '60']);
        expect(answer.body).toContain('Wait a minute, then try again.');
        expect(answer.body.replace('new@', 'held@')).toBe(over[0]!.body);
        expect(fill(answer.body, 'subscribe')).toMatchObject({ email: i === 0 ? 'held@example.com' : 'new@example.com', first_name: 'Ada' });
      }
      expect(await contact('new@example.com')).toBeUndefined();
      expect(new Set((await Promise.all(crowd)).map(({ statusCode }) => statusCode))).toEqual(new Set([200, 503]));
    } finally {
      await letGo();
    }
    // And the places are free again.
    expect((await send('after@example.com')).statusCode).toBe(200);
    expect(await stateOf('after@example.com')).toBe('pending');
  });

  /** Somebody else writes this contact until `letGo`, or for `atMost`. */
  async function hold(address: string, atMost: number) {
    const outside = createDb(h.ctx.env.INLET_DATABASE_URL);
    let letGo!: () => void;
    const until = new Promise<void>((resolve) => { letGo = resolve; setTimeout(resolve, atMost); });
    let held!: () => void;
    const isHeld = new Promise<void>((resolve) => { held = resolve; });
    const done = outside.db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from email_contacts where address_normalized = ${address} for update`);
      held();
      await until;
    }).finally(() => outside.pool.end());
    await isHeld;
    return () => { letGo(); return done; };
  }
  const heard = () => ({ warn: vi.spyOn(h.ctx.log, 'warn'), error: vi.spyOn(h.ctx.log, 'error') });
  const saying = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter(([, words]) => String(words).includes('newsletter'));

  it('a sign-up that met a lock is written once it is let go, once, though it was sent twice', async () => {
    const [same, before] = [await send('other@example.com'), signUpRetries.delaysMs];
    signUpRetries.delaysMs = [300, 2_000, 5_000];
    const { warn, error } = heard();
    await c.ok('POST', '/contacts', { address: 'held@example.com' });
    const letGo = await hold('held@example.com', 10_000);
    try {
      const began = performance.now();
      for (const answer of await Promise.all([1, 2].map(() => press(h.app, `${ACT}?from=subscribe_page&language=en`, { email: 'held@example.com' })))) expect([answer.statusCode, answer.body]).toEqual([same.statusCode, same.body]);
      // Long before the lock is let go. One beat on a machine at rest; the limit leaves room for one that is not.
      expect(performance.now() - began).toBeLessThan(1_900);
      expect(await stateOf('held@example.com')).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 2_000 - (performance.now() - began)));
      await letGo();
      await vi.waitFor(async () => expect(await stateOf('held@example.com')).toBe('pending'), { timeout: 5_000, interval: 50 });
      expect((await messagesOf(h.ctx, c.id)).filter(({ addressNormalized }) => addressNormalized === 'held@example.com')).toHaveLength(1);
      expect((await records('held@example.com')).map(({ state }) => state)).toEqual(['pending']);
      expect([saying(warn).length, saying(error).length]).toEqual([1, 0]);
      expect(JSON.stringify([...warn.mock.calls, ...error.mock.calls])).not.toContain('held@');
    } finally {
      await letGo();
      signUpRetries.delaysMs = before;
      vi.restoreAllMocks();
    }
  });

  it('a lock that outlasts every try is given up, once in the log, and holds no place', async () => {
    const before = signUpRetries.delaysMs;
    signUpRetries.delaysMs = [50, 50, 50];
    const { warn, error } = heard();
    await c.ok('POST', '/contacts', { address: 'held@example.com' });
    const letGo = await hold('held@example.com', 15_000);
    try {
      await press(h.app, ACT, { email: 'held@example.com' });
      await vi.waitFor(() => expect(saying(error)).toHaveLength(1), { timeout: 5_000, interval: 50 });
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect([saying(warn).length, saying(error).length]).toEqual([1, 1]);
      expect(JSON.stringify([...warn.mock.calls, ...error.mock.calls])).not.toContain('held@');
      // Three at once, none of which waits for a place.
      const began = performance.now();
      for (const answer of await Promise.all(['a', 'b', 'c'].map((one) => press(h.app, ACT, { email: `${one}@example.com` })))) expect(answer.statusCode).toBe(200);
      // The lock is held for fifteen seconds.
      expect(performance.now() - began).toBeLessThan(1_900);
    } finally {
      await letGo();
      signUpRetries.delaysMs = before;
      vi.restoreAllMocks();
    }
  });

  it('those that wait for another try are dropped as the server stops, and counted in its log', async () => {
    // What a test before this one still waits for, on a busy machine.
    stopSignUps(h.ctx);
    const error = vi.spyOn(h.ctx.log, 'error');
    await c.ok('POST', '/contacts', { address: 'held@example.com' });
    const letGo = await hold('held@example.com', 10_000);
    try {
      await press(h.app, ACT, { email: 'held@example.com' });
      stopSignUps(h.ctx);
      stopSignUps(h.ctx);
      expect(saying(error).map(([facts]) => facts)).toEqual([{ dropped: 1 }]);
    } finally {
      await letGo();
      vi.restoreAllMocks();
    }
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(await stateOf('held@example.com')).toBeNull();
  });

  it.each(['57P01', '08006', '53300', '25006', 'ECONNREFUSED'])('when the server itself fails (%s), the page says so, on the beat', async (code) => {
    const begin = vi.spyOn(h.ctx.db, 'transaction').mockRejectedValue(Object.assign(new Error('Failed query'), { cause: Object.assign(new Error('gone'), { code }) }));
    const began = performance.now();
    const answer = await press(h.app, `${ACT}?from=embed&language=en`, { email: 'two@example.com' }).finally(() => begin.mockRestore());
    expect(performance.now() - began).toBeGreaterThan(390);
    expect(answer.statusCode).toBe(500);
    expect(answer.body).toContain('Nothing was changed.');
    expect(answer.headers['content-security-policy']).toContain('frame-ancestors *');
  });

  it('a failure of any kind waits for the beat, and tells no address from another', async () => {
    const same = await send('one@example.com');
    const begin = vi.spyOn(h.ctx.db, 'transaction').mockRejectedValue(new Error('the connection was lost'));
    const began = performance.now();
    const answer = await press(h.app, `${ACT}?from=subscribe_page&language=en`, { email: 'two@example.com' }).finally(() => begin.mockRestore());
    expect(performance.now() - began).toBeGreaterThan(390);
    expect([answer.statusCode, answer.body]).toEqual([same.statusCode, same.body]);
  });

  it('a first name that is a web address is not kept', async () => {
    const names = { 'https://spam.example/win': null, 'Win at WWW.spam.example': null, 'spam.com': null, 'Go to spam.example/x now': null, 'spam.COM': null, 'spam.com!': null, 'Spam.Com9': null, 'spam.\u200bcom': null, 'sp\u00adam\u2060.c\u200dom': null, 'ｓｐａｍ．ｃｏｍ': null, 'хост.рф': null, 'J.R. Smith': 'J.R. Smith', 'Anne-Marie': 'Anne-Marie', 'St. John': 'St. John', 'Zoé': 'Zoé' };
    for (const [i, [name, kept]] of Object.entries(names).entries()) {
      await send(`n${i}@example.com`, { first_name: name });
      expect((await contact(`n${i}@example.com`))!.firstName, name).toBe(kept);
    }
  });

  it('words changed since the page was opened are not agreed to', async () => {
    await change({ asks: { trackingConsent: true } });
    await list({ doubleOptIn: false });
    const open = fill((await page()).body, 'subscribe', { email: 'ada@example.com', tracking: '1' });
    await change({ words: { en: { trackingConsent: 'Everything, for ever.' } } });
    expect((await press(h.app, `${ACT}?from=subscribe_page`, open)).statusCode).toBe(200);
    expect([await stateOf('ada@example.com'), (await contact('ada@example.com'))!.trackingChoice]).toEqual(['subscribed', 'unknown']);
  });

  it('a user ID in the form is ignored, and so is whatever else it was not asked', async () => {
    await c.ok('POST', '/contacts', { address: 'ada@example.com', userId: 'u1' });
    const more = { userId: 'u1', user_id: 'u1', list: c.listId, listId: c.listId, source: 'import', placement: 'x', attributes: '{"plan":"pro"}', 'attributes[plan]': 'pro', tags: 'vip', consent: 'I said so', wording: 'I said so', act: 'confirm', first_name: 'Zoé', language: 'fr' };
    await send('zoe@example.com', more);
    const zoe = (await contact('zoe@example.com'))!;
    // This form asks for a first name and for no language.
    expect(zoe).toMatchObject({ userId: null, attributes: {}, firstName: 'Zoé', language: null, source: 'public_page' });
    expect([await stateOf('zoe@example.com'), await stateOf('zoe@example.com', c.listId)]).toEqual(['pending', null]);
    expect(await records('zoe@example.com')).toMatchObject([{ source: 'public_page', placement: 'subscribe_page', wording: 'You will receive Harbour Notes. You can unsubscribe at any time.' }]);
    expect((await contact('ada@example.com'))!.userId).toBe('u1');
  });

  it('whoever is a contact already keeps their name and their language: a form proves nothing', async () => {
    await change({ languages: ['en', 'fr'], asks: { language: true } });
    await c.ok('POST', '/contacts', { address: 'ada@example.com', firstName: 'Ada', language: 'en' });
    await c.ok('POST', '/contacts', { address: 'bare@example.com' });
    for (const address of ['ada@example.com', 'bare@example.com', 'new@example.com']) await send(address, { first_name: 'Win a prize', language: 'fr' });
    expect([await contact('ada@example.com'), await contact('bare@example.com'), await contact('new@example.com')]).toMatchObject([{ firstName: 'Ada', language: 'en' }, { firstName: null, language: null }, { firstName: 'Win a prize', language: 'fr' }]);
    // One the newsletter does not have is not kept.
    await send('odd@example.com', { language: 'tlh' });
    expect(await contact('odd@example.com')).toMatchObject({ language: 'en' });
  });

  it('sets no cookie, needs no script', async () => {
    for (const path of [PAGE, `${PAGE}/embed`]) {
      const answer = await page(path);
      expect(answer.statusCode).toBe(200);
      expect(answer.headers['set-cookie']).toBeUndefined();
      expect(answer.body).not.toMatch(/ on\w+=|javascript:|localStorage|sessionStorage|document\.cookie/);
      expect(answer.headers['content-security-policy']).toMatch(/^default-src 'none'; style-src 'sha256-[^']+';/);
      expect(answer.headers['content-security-policy']).not.toContain('unsafe');
    }
    expect((await page()).body).not.toContain('<script');
    expect((await page()).headers['content-security-policy']).not.toContain('script-src');
    expect((await send('ada@example.com')).headers['set-cookie']).toBeUndefined();

    // The one script tells the height, and is the one the policy allows.
    for (const answer of [await page(`${PAGE}/embed`), await send('ada@example.com', {}, `${PAGE}/embed`)]) {
      const [, script] = /<script>([\s\S]*?)<\/script>/.exec(answer.body)!;
      expect(answer.body.match(/<script/g)).toHaveLength(1);
      expect(answer.headers['content-security-policy']).toContain(`script-src 'sha256-${createHash('sha256').update(script!).digest('base64')}'`);
      const told: unknown[] = [];
      const element = { getBoundingClientRect: () => ({ height: 311.2 }) };
      new Function('window', 'parent', 'document', 'ResizeObserver', script!)({}, { postMessage: (message: unknown, origin: string) => told.push([message, origin]) }, { documentElement: element }, class { constructor(readonly tell: () => void) {} observe = () => this.tell(); });
      expect(told[0]).toEqual([{ source: 'inlet', type: 'height', slug: 'harbour-notes', height: 312 }, '*']);
    }
  });

  it('framed on a listed origin and nowhere else', async () => {
    const framing = async (path: string) => {
      const { headers } = await page(path);
      return [/frame-ancestors [^;]+/.exec(String(headers['content-security-policy']))![0], headers['x-frame-options']];
    };
    expect(await framing(`${PAGE}/embed`)).toEqual(['frame-ancestors *', undefined]);
    await change({ embedding: 'listed', embedOrigins: ['https://shop.example.com'] });
    expect(await framing(`${PAGE}/embed`)).toEqual(["frame-ancestors 'self' https://shop.example.com", undefined]);
    const answer = await send('ada@example.com', {}, `${PAGE}/embed`);
    expect(answer.headers['content-security-policy']).toContain("frame-ancestors 'self' https://shop.example.com");
    expect((await records('ada@example.com'))[0]).toMatchObject({ placement: 'embed', pageAddress: 'https://inlet.example.com/n/harbour-notes/embed' });
    await change({ embedding: 'nowhere' });
    expect(await framing(`${PAGE}/embed`)).toEqual(["frame-ancestors 'self'", 'SAMEORIGIN']);
    // The page itself is never framed, whatever the rule.
    await change({ embedding: 'anywhere' });
    expect(await framing(PAGE)).toEqual(["frame-ancestors 'none'", 'DENY']);
  });

  it('a private list, a page switched off and one that does not exist answer 404 alike, on the page, the embed and the act', async () => {
    const all = async (slug: string) => {
      const answers = [await page(`/n/${slug}`), await page(`/n/${slug}/embed`), await press(h.app, `/n/${slug}/subscribe`, { email: 'ada@example.com' })];
      return answers.map(({ statusCode, headers: { date: _, ...headers }, body }) => ({ statusCode, headers, body }));
    };
    const none = await all('no-such-letter');
    expect(none.map(({ statusCode }) => statusCode)).toEqual([404, 404, 404]);
    await change({ slug: 'harbour-letter' });
    await list({ public: false });
    for (const slug of ['harbour-letter', 'harbour-notes']) expect(await all(slug)).toEqual(none);
    await list({ public: true });
    await change({ pages: { subscribe: false } });
    for (const slug of ['harbour-letter', 'harbour-notes']) expect(await all(slug)).toEqual(none);
    expect(await contact('ada@example.com')).toBeUndefined();
    // What nobody serves is a page of ours too, and not the interface.
    expect(await page('/n/harbour-notes/unknown', { accept: 'text/html' })).toMatchObject({ statusCode: 404, body: none[0]!.body });
  });

  it('the former address leads to the new one, and a form that was open there loses nothing', async () => {
    const open = await page(`${PAGE}/embed`);
    await change({ slug: 'harbour-letter' });
    for (const [path, there] of [[PAGE, '/n/harbour-letter'], [`${PAGE}?language=fr`, '/n/harbour-letter?language=fr'], [`${PAGE}/embed`, '/n/harbour-letter/embed']] as const) {
      const moved = await page(path);
      // Not for ever: another newsletter may take the address.
      expect([moved.statusCode, moved.headers.location, moved.headers['cache-control']]).toEqual([302, there, expect.stringContaining('no-store')]);
    }
    const [, action] = /<form method="post" action="([^"]+)"/.exec(open.body)!;
    const answer = await press(h.app, action!.replaceAll('&amp;', '&'), fill(open.body, 'subscribe', { email: 'ada@example.com', first_name: 'Ada' }));
    expect(answer.statusCode).toBe(200);
    expect(await contact('ada@example.com')).toMatchObject({ firstName: 'Ada' });
    expect(await stateOf('ada@example.com')).toBe('pending');
  });

  it('a plain form of another site subscribes, whatever its encoding, and says where it came from', async () => {
    for (const [i, [type, payload]] of ([['application/x-www-form-urlencoded', 'email=p0%40example.com'], ['multipart/form-data; boundary=b', '--b\r\ncontent-disposition: form-data; name="email"\r\n\r\np1@example.com\r\n--b--\r\n']] as const).entries()) {
      const answer = await h.app.inject({ method: 'POST', url: ACT, headers: { 'content-type': type, origin: 'https://shop.example.com' }, payload });
      expect(answer.statusCode).toBe(200);
      expect(answer.headers['access-control-allow-origin']).toBeUndefined();
      // The words beside it are the site's own, which Inlet has not seen.
      expect((await records(`p${i}@example.com`))[0]).toMatchObject({ source: 'public_page', placement: 'form', wording: null, pageAddress: null });
    }
    // It cannot agree to tracking in words that Inlet did not show.
    await change({ asks: { trackingConsent: true } });
    await press(h.app, ACT, { email: 'ada@example.com', tracking: '1' });
    expect((await h.ctx.db.select().from(emailConfirmations)).map(({ trackingWording }) => trackingWording)).toEqual([null, null, null]);
  });

  it('an address that is not one is said beside the form, which keeps what was typed', async () => {
    await change({ languages: ['en', 'fr'], asks: { language: true, trackingConsent: true } });
    for (const address of ['', 'ada', 'ada@', 'a\u0000@example.com', '"<script>"@x']) {
      const answer = await send(address, { first_name: 'Ada "B"', language: 'fr', tracking: '1' });
      expect(answer.statusCode, address).toBe(400);
      expect(answer.body).toMatch(/role="alert"[^>]*>Give a complete email address, such as ada@example\.com\./);
      expect(answer.body).toContain('aria-invalid="true"');
      expect(fill(answer.body, 'subscribe')).toMatchObject({ first_name: 'Ada "B"', language: 'fr' });
      expect(answer.body).toContain('name="tracking" value="1" checked');
      expect(answer.body).not.toContain('<script>');
    }
    for (const body of ['', '{"email":"ada@example.com"}', '--broken']) expect((await h.app.inject({ method: 'POST', url: ACT, headers: { 'content-type': 'application/json' }, payload: body })).statusCode).toBe(400);
    expect((await h.app.inject({ method: 'POST', url: ACT, headers: { 'content-type': 'text/plain' }, payload: 'x'.repeat(100_000) })).statusCode).toBe(413);
  });

  it('speaks the language asked for, else that of the browser, else its own, in the words of the team where it has them', async () => {
    await change({ defaultLanguage: 'fr', languages: ['fr', 'en', 'ar'], asks: { language: true }, words: { en: { headline: 'A letter from the <harbour>', formButton: 'Send it to me', description: '' }, ar: { headline: 'رسالة من الميناء' } } });
    const language = async (path: string, accept?: string) => (await page(path, accept ? { 'accept-language': accept } : {})).headers['content-language'];
    expect([await language(PAGE), await language(PAGE, 'en-GB,en;q=0.9'), await language(PAGE, 'ca,en;q=0.8'), await language(PAGE, 'de'), await language(`${PAGE}?language=ar`, 'en'), await language(`${PAGE}?language=xx`, 'en')]).toEqual(['fr', 'en', 'en', 'fr', 'ar', 'en']);
    const english = (await page(`${PAGE}?language=en`)).body;
    expect(english).toContain('<h1>A letter from the &lt;harbour&gt;</h1>');
    expect(english).toContain('>Send it to me</button>');
    // Empty is Inlet's own, which is the newsletter's description.
    expect(english).toContain('The sea, weekly.');
    const arabic = (await page(`${PAGE}?language=ar`)).body;
    expect(arabic).toContain('<html lang="ar" dir="rtl">');
    // The language is proposed, and chosen among those of the newsletter.
    expect([...arabic.matchAll(/<option value="([^"]+)" lang="[^"]+"( selected)?>/g)].map(([, value, selected]) => [value, selected !== undefined])).toEqual([['fr', false], ['en', false], ['ar', true]]);
    const answer = await press(h.app, /action="([^"]+)"/.exec(arabic)![1]!.replaceAll('&amp;', '&'), fill(arabic, 'subscribe', { email: 'layla@example.com' }));
    expect(answer.body).toContain(wordsFor('ar').words.preferencesPage.checkInbox);
    expect(await contact('layla@example.com')).toMatchObject({ language: 'ar' });
    expect((await records('layla@example.com'))[0]).toMatchObject({ language: 'ar', wording: expect.stringContaining('Harbour Notes') });
    await deliver(h.ctx);
    expect(to('layla@example.com')[0]!.subject).toBe('تأكيد الاشتراك في Harbour Notes');
  });

  it('opens in each of the 18 languages', async () => {
    await change({ languages: [...WORDS_LANGUAGES], asks: { trackingConsent: true }, pages: { readerCount: true } });
    for (const language of WORDS_LANGUAGES) {
      const { body, statusCode } = await page(`${PAGE}?language=${language}`);
      expect(statusCode).toBe(200);
      expect(body).toContain(wordsFor(language).words.subscribePage.email);
      expect(body, language).not.toMatch(/\{\w+\}|undefined/);
    }
  });

  it('names the lists it brings beside the form, and keeps them in the proof', async () => {
    const other = await c.ok('POST', '/lists', { name: 'Sea <Shop>', doubleOptIn: false });
    await list({ alsoSubscribeTo: [other.id], doubleOptIn: false });
    expect((await page()).body).toContain('You will receive <bdi>Harbour Notes and Sea &lt;Shop&gt;</bdi>. You can unsubscribe at any time.');
    await send('ada@example.com');
    expect(await stateOf('ada@example.com', other.id)).toBe('subscribed');
    expect((await records('ada@example.com')).map(({ wording }) => wording)).toEqual(Array(2).fill('You will receive Harbour Notes and Sea <Shop>. You can unsubscribe at any time.'));
  });

  it('shows the number of readers and the latest six issues only when they are switched on, and never one that is private or unsent', async () => {
    const issue = async (name: string, more: Json = {}) => {
      const made = await c.ok('POST', `/newsletters/${n.id}/issues`, { name, content: CONTENT, ...more });
      return made as { id: string; revision: number };
    };
    const publish = async (name: string) => {
      const { id, revision } = await issue(name);
      await c.ok('POST', `/issues/${id}/publish-web`, { revision });
      return id;
    };
    for (let i = 1; i <= 7; i += 1) await publish(`Issue <${i}>`);
    await issue('A draft');
    await issue('A secret', { public: false });
    for (let i = 0; i < 3; i += 1) await on(`p${i}@example.com`);
    await leaves('p0@example.com');

    const titles = async (path = PAGE) => [...(await page(path)).body.matchAll(/Issue &lt;(\d)&gt;/g)].map(([, number]) => Number(number));
    expect(await titles()).toEqual([7, 6, 5, 4, 3, 2]);
    expect((await page()).body).not.toMatch(/Readers:|A draft|A secret/);
    // Each leads to its page, while the reader is on.
    expect((await page()).body).toContain('<li><a href="/n/harbour-notes/issue-7"><b>Issue &lt;7&gt;</b></a>');
    await change({ pages: { reader: false } });
    expect([await titles(), (await page()).body.includes('href="/n/harbour-notes/issue')]).toEqual([[7, 6, 5, 4, 3, 2], false]);
    expect(await titles(`${PAGE}/embed`)).toEqual([]);
    await change({ pages: { readerCount: true, latestIssues: false } });
    expect((await page()).body).toContain('Readers: <bdi>2</bdi>');
    expect(await titles()).toEqual([]);
    await change({ pages: { latestIssues: true, archive: false } });
    expect(await titles()).toEqual([]);
  });

  it('may be found by a search engine, unless the newsletter asks otherwise; the embed and the answers may not', async () => {
    const robots = async (answer: Promise<{ headers: Record<string, unknown>; body: string }>) => [(await answer).headers['x-robots-tag'], (await answer).body.includes('name="robots"')];
    expect(await robots(page() as never)).toEqual([undefined, false]);
    expect(await robots(page(`${PAGE}/embed`) as never)).toEqual(['noindex, nofollow', true]);
    expect(await robots(send('ada@example.com') as never)).toEqual(['noindex, nofollow', true]);
    await change({ pages: { noindex: true } });
    expect(await robots(page() as never)).toEqual(['noindex, nofollow', true]);
  });

  it('the pages of /e/ keep the headers they had', async () => {
    const { headers: { date: _, ...headers } } = await page('/e/u/not-a-link');
    expect(headers).toEqual({
      'cache-control': 'no-store, no-cache, must-revalidate, private', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'sha256-lWhyh7P/4bSCNOYi6VS5MYeCgjCFWKgzAbc7187J+e8='; img-src data: ; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", 'content-language': 'en', 'content-length': '3655', connection: 'keep-alive',
    });
  });

  it('a question that a key asked and that waits gives way to the person’s own', async () => {
    for (const address of ['ada@example.com', 'bob@example.com']) {
      await on(address);
      await leaves(address);
    }
    await c.ok('PATCH', '', { keyLimits: { automaticPerHour: 1, automaticPerDay: 1 } });
    const askAgain = async (address: string) => (await c.byKey('POST', '/contacts', { address, subscriptions: [{ list: n.listId, askAgain: true }] })).json().automaticMessagesHeld;
    expect([await askAgain('bob@example.com'), await askAgain('ada@example.com')]).toEqual([0, 1]);
    await send('ada@example.com');
    expect((await messagesOf(h.ctx, c.id)).filter(({ addressNormalized }) => addressNormalized === 'ada@example.com').map(({ state, stateReason }) => [state, stateReason]).toSorted()).toEqual([['canceled', 'asked_again'], ['queued', null]]);
    await deliver(h.ctx);
    await confirm('ada@example.com');
    expect(await stateOf('ada@example.com')).toBe('subscribed');
  });

  it('a welcome follows a person who joins by the page, and never waits for anybody', async () => {
    await list({ doubleOptIn: false, welcomeOn: true });
    await send('ada@example.com');
    await deliver(h.ctx);
    expect(to('ada@example.com')).toMatchObject([{ subject: 'You are now subscribed to Harbour Notes' }]);
    expect(await h.ctx.db.select().from(emailMessages)).toMatchObject([{ sendingKind: 'welcome', state: 'accepted' }]);
  });

  it('nobody is counted twice by a page opened by two at once', async () => {
    await list({ doubleOptIn: false });
    await Promise.all(Array.from({ length: 5 }, () => send('ada@example.com')));
    expect(await h.ctx.db.$count(emailContacts)).toBe(1);
    expect((await records('ada@example.com')).map(({ state }) => state)).toEqual(['subscribed']);
  });
});

describe('how often it may be asked', () => {
  const start = async (more: Record<string, string>) => {
    const h = await createHarness({ INLET_ENCRYPTION_KEY: TEST_ENCRYPTION_KEYS[0]!, INLET_CLICKHOUSE_URL: '', INLET_PUBLIC_URL: 'https://inlet.example.com', INLET_DISABLE_RATE_LIMITS: 'false', INLET_LIMIT_EMAIL_SUBSCRIBE_PER_ADDRESS_PER_MINUTE: '3', INLET_LIMIT_EMAIL_PREFERENCES_PER_ADDRESS_PER_MINUTE: '5', ...more });
    installFakeProvider();
    const c = await campaigns(h);
    await c.ok('POST', '/newsletters', { name: 'Harbour Notes' });
    return h;
  };
  afterAll(() => void vi.restoreAllMocks());

  it('behind a proxy that is named, so many times a minute for each client address', async () => {
    const h = await start({ INLET_TRUSTED_PROXIES: 'true' });
    const from = (ip: string, email: string) => press(h.app, `${ACT}?from=subscribe_page`, { email, first_name: 'Ada' }, { 'x-forwarded-for': ip });
    for (let i = 0; i < 3; i += 1) expect((await from('203.0.113.1', `p${i}@example.com`)).statusCode).toBe(200);
    const over = await from('203.0.113.1', 'p3@example.com');
    expect([over.statusCode, Number(over.headers['retry-after'])]).toEqual([429, expect.any(Number)]);
    expect(over.body).toContain('Too many requests.');
    // Refused before anything is read, a newsletter that is not there included, and shown in a frame too.
    expect((await press(h.app, '/n/no-such-letter/subscribe', { email: 'x@example.com' }, { 'x-forwarded-for': '203.0.113.1' })).statusCode).toBe(429);
    const framed = await press(h.app, `${ACT}?from=embed&language=fr`, { email: 'x@example.com' }, { 'x-forwarded-for': '203.0.113.1' });
    expect([framed.statusCode, framed.headers['content-language'], framed.headers['x-frame-options'], String(framed.headers['content-security-policy']).endsWith('frame-ancestors *')]).toEqual([429, 'fr', undefined, true]);
    expect((await from('203.0.113.2', 'p4@example.com')).statusCode).toBe(200);
    // A host on IPv6 has a /64 to itself, and counts as one.
    const network = [];
    for (let i = 0; i < 4; i += 1) network.push((await from(`2001:db8:0:7:${i + 1}::1`, `n${i}@example.com`)).statusCode);
    expect([...network, (await from('2001:db8:0:8::1', 'n5@example.com')).statusCode]).toEqual([200, 200, 200, 429, 200]);
    const opened = [];
    for (let i = 0; i < 6; i += 1) opened.push((await visit(h.app, PAGE, { 'x-forwarded-for': '203.0.113.9' })).statusCode);
    expect(opened).toEqual([200, 200, 200, 200, 200, 429]);
    await h.close();
  });

  it('without one, nobody pays for another: only the form as a whole has a limit', async () => {
    const h = await start({ INLET_TRUSTED_PROXIES: 'false' });
    for (let i = 0; i < 5; i += 1) expect((await press(h.app, ACT, { email: `p${i}@example.com` })).statusCode).toBe(200);
    await h.close();
  });
});
