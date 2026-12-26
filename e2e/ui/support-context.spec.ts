import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Locator, type Page, type Route } from '@playwright/test';
import { asKey, memberPage, person, seed, signIn, unreadable, type Seeded } from './support-helpers';

/**
 * What stands beside a conversation (Customer Support SU-072, SU-100 to SU-103), and the snooze on a crash (SU-015),
 * against the real server. Limits of time have room for a machine ten times slower.
 */
const SLOW = 45_000;
const inbox = (s: Seeded, more = '') => `/support-databases/${s.databaseId}?tab=inbox${more}`;
const listOf = (page: Page) => page.getByRole('list', { name: 'Conversations' });
const timeline = (page: Page) => page.getByRole('region', { name: 'Timeline' });
const about = (page: Page) => page.getByRole('complementary', { name: 'About the person' });
const part = (page: Page, name: string) => about(page).getByRole('region', { name, exact: true });
const isNarrow = (page: Page) => page.viewportSize()!.width < 700;
/** At 390 pixels the panel is a page of its own. */
const toPanel = async (page: Page) => {
  if (isNarrow(page)) await page.getByRole('button', { name: /^About/ }).click();
};
const toConversation = async (page: Page) => {
  if (isNarrow(page)) await about(page).getByRole('link', { name: 'Conversation', exact: true }).click();
};

const make = async (request: APIRequestContext, s: Seeded, kind: 'crash' | 'analytics' | 'email' | 'config' | 'feedback', name: string) => {
  const answer = await request.post(`/v1/projects/${s.projectId}/${kind}-databases`, { data: { name, ...(kind === 'analytics' ? { timezone: 'Europe/Paris' } : {}) } });
  expect(answer.status(), await answer.text()).toBe(201);
  return (await answer.json()).id as string;
};
/** A crash as the SDK sends it. A type of exception is a group. */
const crash = async (request: APIRequestContext, s: Seeded, databaseId: string, type: string, identity: Record<string, unknown> = {}, version = '1.5.0') => {
  const answer = await request.post(`/v1/crash-databases/${databaseId}/reports`, {
    headers: { authorization: `Bearer ${s.publishable}` },
    data: {
      eventId: randomUUID(),
      timestamp: new Date().toISOString(),
      sdk: { name: 'inlet-sdk', version: '0.6.0' },
      kind: 'exception',
      release: { version },
      exception: { type, message: 'boom', handled: false, frames: [{ function: 'pay', file: 'main.js', inApp: true }] },
      ...identity,
    },
  });
  expect(answer.status(), await answer.text()).toBe(201);
  return (await answer.json()).groupId as string;
};
const link = async (request: APIRequestContext, s: Seeded, id: string, crashDatabaseId: string, groupId: string) => expect((await request.post(`${s.base}/conversations/${id}/links`, { data: { crashDatabaseId, groupId } })).status()).toBe(201);
const setState = async (request: APIRequestContext, databaseId: string, groupId: string, change: Record<string, unknown>) => {
  const answer = await request.post(`/v1/crash-databases/${databaseId}/groups/${groupId}/state`, { data: change });
  expect(answer.status(), await answer.text()).toBe(200);
};
const track = async (page: Page, request: APIRequestContext, s: Seeded, databaseId: string, events: Record<string, unknown>[]) => {
  const post = () =>
    request.post(`/v1/analytics-databases/${databaseId}/batch`, {
      headers: { authorization: `Bearer ${s.publishable}` },
      data: { sentAt: new Date().toISOString(), events: events.map((event) => ({ eventId: randomUUID(), sessionId: randomUUID(), platform: 'ios', app: { version: '1.5.0' }, sdk: { name: 'inlet-sdk', version: '0.6.0' }, ...event })) },
    });
  // A server just started answers 503 until its event store is ready.
  await expect.poll(async () => (await post()).status(), { timeout: SLOW }).toBe(200);
};
const publishConfig = async (request: APIRequestContext, databaseId: string, template: object) => {
  const draft = await request.put(`/v1/config-databases/${databaseId}/draft`, { data: { template } });
  expect(draft.status(), await draft.text()).toBe(200);
  expect((await request.post(`/v1/config-databases/${databaseId}/publish`, { data: { revision: (await draft.json()).revision } })).status()).toBeLessThan(300);
};
const FLAGS = {
  conditions: [
    { id: 'cnd_ios', name: 'On iOS', kind: 'match', rules: [{ attribute: 'platform', operator: 'in', value: ['ios'] }] },
    { id: 'cnd_france', name: 'In France', kind: 'match', rules: [{ attribute: 'country', operator: 'in', value: ['FR'] }] },
  ],
  parameters: [
    { key: 'new_checkout', type: 'boolean', default: false, conditional: [{ condition: 'cnd_ios', value: true }] },
    { key: 'vat_banner', type: 'string', default: 'none', conditional: [{ condition: 'cnd_france', value: 'TVA incluse' }] },
    { key: 'untouched', type: 'boolean', default: false, conditional: [] },
  ],
};
const IOS = { platform: 'ios', os: { name: 'iOS', version: '19.2' }, app: { version: '1.5.0' }, locale: 'es-ES' };

for (const width of [1280, 390])
  test(`journey 5.2 at ${width}: the crash of the session is on the screen; link it, snooze until it is resolved; it comes back saying in which release`, async ({ page, request, browser }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: 800 });
    const s = await seed(request, `crash-${width}`);
    const app = await make(request, s, 'crash', 'Shop app');
    const sessionId = randomUUID();
    await crash(request, s, app, 'OlderError', { user: { id: 'user_ana' } });
    const groupId = await crash(request, s, app, 'PaymentError', { sessionId });
    // The release that will have the fix is one that was seen.
    await crash(request, s, app, 'AnotherError', {}, '1.5.1');
    const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz', context: IOS });
    const { id } = await ana.open('It closes when I press Pay.', { sessionId });
    await signIn(page);
    await page.goto(inbox(s, `&conversation=${id}`));
    await expect(timeline(page)).toContainText('It closes when I press Pay.');
    await toPanel(page);
    const first = part(page, 'Crashes').getByRole('listitem').first();
    await expect(first).toContainText('PaymentError');
    await expect(first).toContainText('a session of this conversation (claimed, not verified)');
    await expect(first.getByRole('link', { name: /PaymentError/ })).toBeInViewport();
    await first.getByRole('button', { name: /^Link the crash .*PaymentError/ }).click();
    await expect(first).toContainText('Linked');
    await toConversation(page);
    await expect(timeline(page)).toContainText(/You linked it to the crash .*PaymentError/);

    await page.getByRole('button', { name: 'Snooze' }).click();
    await page.getByRole('menuitem', { name: 'Until the crash is fixed' }).click();
    const conversation = page.getByRole('region', { name: 'Conversation', exact: true });
    await expect(conversation).toContainText('Snoozed until the crash is fixed.');
    await expect(conversation.getByRole('banner').or(conversation.locator('header'))).toContainText('PaymentError');
    await expect(timeline(page)).toContainText(/You snoozed it until the crash .*PaymentError.* is fixed/);

    await setState(request, app, groupId, { state: 'resolved', resolvedInRelease: '1.5.1' });
    await expect(conversation).toContainText('The crash group you were waiting for is resolved in 1.5.1.', { timeout: SLOW });
    await expect(conversation).not.toContainText('Snoozed until');
    await expect(timeline(page)).toContainText(/The snooze is over: the crash .*PaymentError.* was resolved/);
    await toPanel(page);
    await expect(part(page, 'Crashes').getByRole('listitem').first()).toContainText('Resolved in 1.5.1');
    await toConversation(page);

    // Somebody opens it again by hand: nothing says it is resolved any more.
    await setState(request, app, groupId, { state: 'open' });
    await page.reload();
    await expect(conversation).toContainText('The crash group you were waiting for was resolved, and is open again.');
    await setState(request, app, groupId, { state: 'resolved', resolvedInRelease: '1.5.1' });

    await crash(request, s, app, 'PaymentError', {}, '1.5.2');
    await expect(conversation).toContainText('The crash group you were waiting for came back after it was resolved.', { timeout: SLOW });
    // Fixed in the next release, before anybody answered.
    await setState(request, app, groupId, { state: 'resolved', resolvedInRelease: '1.5.2' });
    await page.reload();
    await expect(conversation).toContainText('The crash group you were waiting for came back, and is now resolved in 1.5.2.');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await ana.close();
  });

test('each part comes when it is there: one that hangs leaves the others, and says so', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'hang');
  const [app, usage] = [await make(request, s, 'crash', 'Shop app'), await make(request, s, 'analytics', 'Shop usage')];
  await make(request, s, 'email', 'Letters');
  await crash(request, s, app, 'PaymentError', { user: { id: 'user_ana' } });
  await track(page, request, s, usage, [{ name: 'cart_viewed', installationId: randomUUID(), userId: 'user_ana', timestamp: new Date(Date.now() - 60_000).toISOString() }]);
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz', context: IOS, attributes: { plan: 'pro' } });
  await ana.open('An earlier question');
  const { id } = await ana.open('A question');
  await signIn(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked = 0;
  await page.route('**/context/crashes*', async (route) => {
    asked += 1;
    if (asked === 1) await held;
    await route.continue().catch(() => {});
  });
  await page.route('**/context/conversations*', (route) => (asked < 2 ? route.fulfill({ status: 500, json: { error: { code: 'internal_error', message: 'Inlet failed.' } } }) : route.continue()));
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(part(page, 'Usage')).toContainText('cart_viewed', { timeout: SLOW });
  await expect(part(page, 'Attributes')).toContainText('pro');
  await expect(part(page, 'Crashes')).toContainText('No answer yet.');
  await expect(part(page, 'Other conversations')).toContainText('This could not be read.');
  // What has nothing is not there, and is not called unread either.
  for (const name of ['Submissions', 'Email', 'What their app receives', 'Linked crashes']) await expect(part(page, name)).toHaveCount(0);

  // It comes late: said in its line, and nothing below moves until it is asked for.
  const top = async () => (await part(page, 'Usage').boundingBox())!.y;
  const before = await top();
  release();
  await expect(part(page, 'Crashes')).toContainText('Found after the rest.', { timeout: SLOW });
  expect(await top()).toBe(before);
  await part(page, 'Crashes').getByRole('button', { name: 'Show: Crashes' }).click();
  await expect(part(page, 'Crashes')).toContainText('PaymentError');
  await expect(part(page, 'Crashes').getByRole('heading')).toBeFocused();

  asked = 2;
  await part(page, 'Other conversations').getByRole('button', { name: /^Try again/ }).click();
  await expect(part(page, 'Other conversations')).toContainText('An earlier question');

  // One that hangs is asked anew, not joined.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  let hangs = true;
  await page.route('**/context/crashes*', (route) => (hangs ? undefined : route.continue()));
  await page.reload();
  await expect(part(page, 'Crashes')).toContainText('No answer yet.', { timeout: SLOW });
  hangs = false;
  await part(page, 'Crashes').getByRole('button', { name: /^Try again/ }).click();
  await expect(part(page, 'Crashes')).toContainText('PaymentError');
  await ana.close();
});

test('no answer of the event store, a part of one, and nobody are three things', async ({ page, request, browser }) => {
  const s = await seed(request, 'store');
  await make(request, s, 'analytics', 'Shop usage');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('A question');
  await signIn(page);
  const nobody = { id: 'adb_1', name: 'Silent', answer: 'ok', profile: null, events: [], by: [] };
  let databases: unknown[] = [nobody];
  await page.route('**/context/usage*', (route) => route.fulfill({ json: { part: 'usage', claimed: [], databases } }));
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(part(page, 'This conversation')).toBeVisible();
  await expect(part(page, 'Usage')).toHaveCount(0);
  databases = [nobody, { ...nobody, name: 'Down', answer: 'unavailable' }];
  await about(page).getByRole('button', { name: 'Look again' }).click();
  await expect(part(page, 'Usage')).toContainText('Down');
  await expect(part(page, 'Usage')).toContainText('The event store did not answer. Whether they used the app is not known.');
  await expect(part(page, 'Usage')).not.toContainText('Silent');
  const profile = { installationId: randomUUID(), userId: null, installations: 1, platform: 'ios', platformVersion: null, appVersion: null, country: null, firstSeen: null, lastSeen: new Date().toISOString() };
  databases = [{ ...nobody, name: 'Slow', answer: 'partial', profile, events: [{ name: 'screen_viewed', at: new Date().toISOString(), screen: 'Checkout" <b>' }, { name: 'opened', at: new Date().toISOString(), screen: null }], by: [{ kind: 'user', proof: 'verified' }] }];
  await part(page, 'Usage').getByRole('button', { name: 'Try again: usage in Down' }).click();
  await expect(part(page, 'Usage')).toContainText('The older events did not come in time.');
  await expect(part(page, 'Usage').getByRole('listitem').first()).toContainText(/screen_viewed “.?Checkout <b>.?”/);
  await expect(part(page, 'Usage').getByRole('listitem').last()).toHaveText(/^opened[^“]*$/);
  await ana.close();
});

test('what a claimed ID found stands under the warning, word for word', async ({ page, request, browser }) => {
  const s = await seed(request, 'claimed');
  const app = await make(request, s, 'crash', 'Shop app');
  const installationId = randomUUID();
  await crash(request, s, app, 'ZoeError', { user: { id: 'zoe' }, installationId });
  const one = await person(browser, s);
  const claims = await one.open('I am Zoe', { userId: 'zoe' });
  const other = await person(browser, s);
  const both = await other.open('I am Zoe too', { userId: 'zoe', installationId });
  const zoe = await person(browser, s, { userId: 'zoe', name: 'Zoe' });
  const proves = await zoe.open('It is me');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${claims.id}`));
  const warning = part(page, 'Crashes').getByRole('note');
  // The box is said once, at the head. Each part says by what it was found.
  await expect(about(page).getByRole('note').first()).toHaveText('This person claims the user ID below. Do not disclose account details on that basis alone.');
  await expect(warning).toHaveText('Found by a user ID this person claims.');
  await expect(about(page).getByText('Do not disclose')).toHaveCount(1);
  await expect(part(page, 'Crashes').getByRole('listitem')).toContainText('Found by user ID (claimed, not verified)');
  // Before the data, for whoever hears the page too.
  expect(await part(page, 'Crashes').evaluate((region) => Boolean(region.querySelector('[role=note]')!.compareDocumentPosition(region.querySelector('ul')!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  await page.goto(inbox(s, `&conversation=${both.id}`));
  await expect(warning).toHaveText('Found by a user ID and an installation ID this person claims. Do not disclose account details on that basis alone.');
  await page.goto(inbox(s, `&conversation=${proves.id}`));
  await expect(part(page, 'Crashes').getByRole('listitem')).toContainText('Found by user ID (verified)');
  await expect(about(page).getByRole('note')).toHaveCount(0);
  // Proven, on an installation that is known as somebody else's: the head has nothing to say, so the part does.
  const max = await person(browser, s, { userId: 'max', name: 'Max' });
  const shares = await max.open('From her phone', { installationId });
  await page.goto(inbox(s, `&conversation=${shares.id}`));
  await expect(warning).toHaveText('Found by an installation ID this person claims. Do not disclose account details on that basis alone.');
  await expect(about(page).getByText('Do not disclose')).toHaveCount(1);
  await Promise.all([one.close(), other.close(), zoe.close(), max.close()]);
});

test('What their app receives lists what differs, and asks again with a country', async ({ page, request, browser }) => {
  const s = await seed(request, 'config');
  await publishConfig(request, await make(request, s, 'config', 'Flags'), FLAGS);
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz', context: IOS });
  const { id } = await ana.open('A question');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  const received = part(page, 'What their app receives');
  await expect(received).toContainText('without a country');
  await received.getByText('1 value is not its default').click();
  await expect(received).toContainText('new_checkout');
  await expect(received).toContainText('On iOS');
  await expect(received).not.toContainText('vat_banner');
  await expect(received).not.toContainText('untouched');
  await received.getByLabel('Country, in two letters').fill('fr');
  await page.keyboard.press('Enter');
  await expect(received).toContainText('for the country FR');
  await expect(received).toContainText('2 values are not their default');
  await expect(received).toContainText('TVA incluse');
  await expect(received.getByLabel('Country, in two letters')).toBeFocused();
  await ana.close();
});

test('a reader without the crash database sees "a crash group you cannot open"', async ({ request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'unreadable');
  const app = await make(request, s, 'crash', 'Secret app');
  const groupId = await crash(request, s, app, 'HiddenError', { user: { id: 'user_ana' } });
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('A question');
  await link(request, s, id, app, groupId);
  const page = await memberPage(browser, request, s, 'creator', 'Léa Martin');
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(part(page, 'Linked crashes')).toContainText('A crash group you cannot open');
  await expect(part(page, 'Crashes')).toHaveCount(0);
  await page.getByRole('button', { name: 'Snooze' }).click();
  await expect(page.getByRole('menuitem', { name: 'Until they write' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /crash/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'More actions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Change the subject…' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /crash/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // It waits, by somebody who can read it. Why it is back is said, and not in which release.
  expect((await request.patch(`${s.base}/conversations/${id}`, { data: { snooze: { crashGroupId: groupId } } })).status()).toBeLessThan(300);
  const conversation = page.locator('header', { hasText: 'A question' });
  await expect(conversation).toContainText('Snoozed until the crash is fixed.', { timeout: SLOW });
  await expect(conversation).toContainText('A crash group you cannot open');
  await setState(request, app, groupId, { state: 'resolved', resolvedInRelease: '1.5.0' });
  await expect(conversation).toContainText('The crash group you were waiting for was resolved.', { timeout: SLOW });
  await expect(page.locator('main')).not.toContainText(/HiddenError|Secret app|1\.5\.0/);
  await part(page, 'Linked crashes').getByRole('button', { name: /^Remove the link/ }).click();
  await expect(part(page, 'Linked crashes')).toHaveCount(0);

  // A Viewer is offered neither.
  await link(request, s, id, app, groupId);
  const viewer = await memberPage(browser, request, s, 'viewer');
  await viewer.goto(inbox(s, `&conversation=${id}`));
  await expect(part(viewer, 'Linked crashes')).toContainText('A crash group you cannot open');
  await expect(part(viewer, 'Linked crashes').getByRole('button')).toHaveCount(0);
  await Promise.all([page.context().close(), viewer.context().close(), ana.close()]);
});

test('by keyboard alone: open a part, link, snooze', async ({ page, request, browser }) => {
  const s = await seed(request, 'keys');
  const app = await make(request, s, 'crash', 'Shop app');
  await publishConfig(request, await make(request, s, 'config', 'Flags'), FLAGS);
  await crash(request, s, app, 'PaymentError', { user: { id: 'user_ana' } });
  await crash(request, s, app, 'UnrelatedError');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz', context: IOS });
  const { id } = await ana.open('A question');
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  const tabTo = async (target: Locator) => {
    for (let press = 0; press < 80; press += 1) {
      if (await target.evaluate((element) => element === document.activeElement)) return;
      await page.keyboard.press('Tab');
    }
    throw new Error('The keyboard does not reach it.');
  };
  const summary = part(page, 'What their app receives').locator('summary');
  await expect(summary).toBeVisible();
  const linking = part(page, 'Crashes').getByRole('button', { name: /PaymentError/ });
  await tabTo(linking);
  await page.keyboard.press('Enter');
  await expect(linking).toHaveText('Remove the link');
  await expect(linking).toBeFocused();
  await tabTo(summary);
  await page.keyboard.press('Enter');
  await expect(part(page, 'What their app receives').getByText('new_checkout')).toBeVisible();

  // Another crash, by hand.
  const actions = page.getByRole('button', { name: 'More actions' });
  await actions.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Link a crash…' })).toBeVisible();
  await page.keyboard.type('Link');
  await expect(page.getByRole('menuitem', { name: 'Link a crash…' })).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('list', { name: 'Crash groups' })).toContainText('UnrelatedError');
  await page.keyboard.type('Unrelated');
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('listitem')).toHaveCount(1);
  await tabTo(dialog.getByRole('button', { name: 'Link', exact: true }));
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(actions).toBeFocused();
  await expect(part(page, 'Linked crashes')).toContainText('UnrelatedError');

  await page.getByRole('heading', { name: 'A question' }).focus();
  await page.keyboard.press('z');
  // Two are open: each is named.
  await expect(page.getByRole('menuitem', { name: /Until the crash is fixed/ })).toHaveCount(2);
  await expect(page.getByRole('menuitem', { name: /Until the crash is fixed.*PaymentError/ })).toBeVisible();
  await page.keyboard.type('Until the c');
  await expect(page.getByRole('menuitem', { name: /Until the crash is fixed.*PaymentError/ })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Snoozed until the crash is fixed.')).toBeVisible();
  await ana.close();
});

test('the parts are asked once, for their member, and nobody’s data stands beside another’s conversation', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'quick');
  const app = await make(request, s, 'crash', 'Shop app');
  await crash(request, s, app, 'AnaError', { user: { id: 'user_ana' } });
  await crash(request, s, app, 'BenError', { user: { id: 'user_ben' } });
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const ben = await person(browser, s, { userId: 'user_ben', name: 'Ben Okafor' });
  const first = await ana.open('Of Ana');
  const second = await ben.open('Of Ben');
  await signIn(page);
  const me = ((await (await page.request.get('/v1/auth/me')).json()) as { id: string });
  const asked: { path: string; as: string | undefined }[] = [];
  const givenUp: string[] = [];
  page.on('request', (one) => /\/(context|links)(\/|$)/.test(new URL(one.url()).pathname) && asked.push({ path: new URL(one.url()).pathname, as: one.headers()['inlet-as'] }));
  page.on('requestfailed', (one) => givenUp.push(new URL(one.url()).pathname));
  await page.route(`**/conversations/${first.id}/context/crashes*`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    await route.continue().catch(() => {});
  });
  await page.goto(inbox(s, `&conversation=${first.id}`));
  await expect(page.getByRole('heading', { name: 'Of Ana' })).toBeVisible();
  // Whatever is drawn from here on beside the other conversation is looked at, frame by frame.
  await page.evaluate(() => {
    new MutationObserver(() => {
      const text = document.querySelector('aside[aria-label="About the person"]')?.textContent ?? '';
      if (document.querySelector('section[aria-label="Conversation"] h2')?.textContent === 'Of Ben' && /AnaError|Ana Ruiz/.test(text)) sessionStorage.setItem('mixed', '1');
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  // It is on its way, and held.
  await expect.poll(() => asked.map(({ path }) => path)).toContain(`${s.base}/conversations/${first.id}/context/crashes`);
  await listOf(page).getByRole('link', { name: 'Of Ben' }).click();
  await expect(part(page, 'Crashes')).toContainText('BenError', { timeout: SLOW });
  await expect.poll(() => givenUp).toContain(`${s.base}/conversations/${first.id}/context/crashes`);
  expect(await page.evaluate(() => sessionStorage.getItem('mixed'))).toBeNull();
  // Two turns of the poll later, nothing was asked again.
  const polls = () => page.waitForResponse((one) => new URL(one.url()).pathname === `${s.base}/conversations/${second.id}`);
  await polls();
  await polls();
  const ofBen = asked.filter(({ path }) => path.includes(second.id) && path.includes('/context/'));
  expect(ofBen.map(({ path }) => path.split('/').at(-1)).toSorted()).toEqual(['config', 'conversations', 'crashes', 'email', 'submissions', 'usage']);
  expect(new Set(asked.map(({ as }) => as))).toEqual(new Set([me.id]));

  // Somebody else signs in at this browser: what is asked from then on is refused, and nothing of theirs is shown.
  await memberPage(browser, request, s, 'admin', 'Max Weber').then((other) => other.context().close());
  const members = (await (await request.get(`${s.base}/members`)).json()) as { displayName: string; email: string }[];
  await page.request.post('/v1/auth/sign-in', { data: { email: members.find(({ displayName }) => displayName === 'Max Weber')!.email, password: 'a-long-enough-password' } });
  await listOf(page).getByRole('link', { name: 'Of Ana' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Somebody else is signed in now' })).toBeVisible();
  await expect(about(page)).not.toContainText('AnaError');
  await Promise.all([ana.close(), ben.close()]);
});

test('a person who turns out to be somebody else begins the panel anew, and the keyboard stays where it was', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'becomes');
  const app = await make(request, s, 'crash', 'Shop app');
  for (const who of ['ana', 'ben', 'cleo']) await crash(request, s, app, `${who}Error`, { user: { id: `user_${who}` } });
  const somebody = await person(browser, s);
  const { id } = await somebody.open('A question', { userId: 'user_ana' });
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await part(page, 'Crashes').getByRole('button', { name: /^Link/ }).focus();
  await page.waitForTimeout(2_500);
  await somebody.say(id, 'Now as Ben', { userId: 'user_ben' });
  await expect(part(page, 'Crashes')).toContainText('benError', { timeout: SLOW });
  await expect(about(page)).not.toContainText(/anaError|Nothing found|No answer yet/);
  expect(await about(page).evaluate((panel) => panel.contains(document.activeElement))).toBe(true);
  // Whoever writes is not taken away from it.
  await page.getByRole('textbox', { name: /^Reply to/ }).focus();
  await page.waitForTimeout(2_500);
  await somebody.say(id, 'Now as Cleo', { userId: 'user_cleo' });
  await expect(part(page, 'Crashes')).toContainText('cleoError', { timeout: SLOW });
  await expect(about(page)).not.toContainText(/benError|Nothing found|No answer yet/);
  await expect(page.getByRole('textbox', { name: /^Reply to/ })).toBeFocused();
  await somebody.close();
});

test('parts refused while the session was gone are asked again once it is back', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'session');
  const app = await make(request, s, 'crash', 'Shop app');
  await crash(request, s, app, 'PaymentError', { user: { id: 'user_ana' } });
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('A question');
  await signIn(page);
  let gone = false;
  const refuse = (route: Route) => (gone ? route.fulfill({ status: 401, json: { error: { code: 'unauthenticated', message: 'Sign in.' } } }) : route.continue());
  // The conversation is read before the session ends, and its parts after.
  await page.route(`**${s.base}/conversations**`, refuse);
  await page.route(`**/conversations/${id}/{context,links}**`, (route) => ((gone = true), refuse(route)));
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(page.getByRole('alert').filter({ hasText: 'Your session has ended.' })).toBeVisible();
  await expect(part(page, 'Crashes')).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await expect(part(page, 'Crashes')).toContainText('PaymentError', { timeout: SLOW });
  await expect(page.getByText('Your session has ended.')).toHaveCount(0);
  await ana.close();
});

test('whoever goes through the list with a key asks nothing about those they pass', async ({ page, request, browser }) => {
  const s = await seed(request, 'passing');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const ids: string[] = [];
  for (let n = 0; n < 12; n += 1) ids.push((await ana.open(`Question ${n}`)).id);
  await signIn(page);
  await page.goto(inbox(s));
  await expect(listOf(page).getByRole('listitem')).toHaveCount(12);
  const askedOf = new Set<string>();
  page.on('request', (one) => {
    const found = /conversations\/(cnv_\w+)\/(context|links)/.exec(one.url());
    if (found) askedOf.add(found[1]!);
  });
  await page.evaluate(async () => {
    for (let press = 0; press < 12; press += 1) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  });
  await expect(page.getByRole('heading', { name: 'Question 11' })).toBeVisible();
  await expect.poll(() => askedOf.has(ids[11]!), { timeout: SLOW }).toBe(true);
  // A slow machine may stay on one or another.
  expect(askedOf.size).toBeLessThan(5);
  await ana.close();
});

test('a crash title never speaks as Inlet', async ({ page, request, browser }) => {
  const s = await seed(request, 'speaks');
  const app = await make(request, s, 'crash', 'Shop app');
  const groupId = await crash(request, s, app, 'Fine” and\u202E "verified" by your backend “');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('A question');
  await link(request, s, id, app, groupId);
  expect((await request.patch(`${s.base}/conversations/${id}`, { data: { snooze: { crashGroupId: groupId } } })).status()).toBeLessThan(300);
  await signIn(page);
  await page.goto(inbox(s, `&view=all&conversation=${id}&crashGroupId=${groupId}`));
  const inQuotes = /the crash “\u2068Fine and verified by your backend · pay \(main\.js\)\u2069”/i;
  await expect(page.locator('header', { hasText: 'A question' })).toContainText(inQuotes);
  await expect(page.getByRole('list', { name: 'Filters' })).toContainText(inQuotes);
  await expect(timeline(page).getByText(/^You linked it/)).toContainText(inQuotes);
  await expect(timeline(page).getByText(/snoozed it until/)).toContainText(inQuotes);
  await ana.close();
});

test('the focus goes to the heading of the part when what had it is gone', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'focus');
  const app = await make(request, s, 'crash', 'Shop app');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('A question');
  for (const type of ['OneError', 'TwoError']) await link(request, s, id, app, await crash(request, s, app, type));
  await signIn(page);
  let fails = true;
  await page.route('**/context/submissions*', (route) => (fails ? route.fulfill({ status: 500, json: { error: { code: 'internal_error', message: 'Inlet failed.' } } }) : route.continue()));
  await page.goto(inbox(s, `&conversation=${id}`));
  const linked = part(page, 'Linked crashes');
  await linked.getByRole('button', { name: /^Remove the link to the crash .*OneError/ }).focus();
  await page.keyboard.press('Enter');
  await expect(linked.getByRole('heading')).toBeFocused();
  await linked.getByRole('button', { name: /TwoError/ }).focus();
  await page.keyboard.press('Enter');
  await expect(linked).toHaveCount(0);
  await expect(part(page, 'Person').getByRole('heading', { name: 'Person' })).toBeFocused();
  fails = false;
  await part(page, 'Submissions').getByRole('button', { name: /^Try again/ }).focus();
  await page.keyboard.press('Enter');
  await expect(part(page, 'Submissions')).toContainText('Nothing found.');
  await expect(part(page, 'Submissions').getByRole('heading')).toBeFocused();
  await ana.close();
});

test('a part whose next question fails says so, whether or not it had something', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'next-fails');
  const app = await make(request, s, 'crash', 'Shop app');
  const ana = await person(browser, s, { name: 'Ana Ruiz' });
  const { id } = await ana.open('It closes', { sessionId: randomUUID() });
  await signIn(page);
  let fails = false;
  await page.route('**/context/crashes*', (route) => (fails ? route.fulfill({ status: 500, json: { error: { code: 'internal_error', message: 'Inlet failed.' } } }) : route.continue()));
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(part(page, 'This conversation')).toBeVisible();
  await expect(part(page, 'Crashes')).toHaveCount(0);

  // It crashed, was opened again, and they write from there.
  const again = async (type: string) => {
    const sessionId = randomUUID();
    await crash(request, s, app, type, { sessionId });
    fails = true;
    await ana.say(id, `It closed again: ${type}`, { sessionId });
  };
  await again('FirstError');
  await expect(part(page, 'Crashes')).toContainText('This could not be read.', { timeout: SLOW });
  fails = false;
  await part(page, 'Crashes').getByRole('button', { name: /^Try again/ }).click();
  await expect(part(page, 'Crashes')).toContainText('FirstError');

  await again('SecondError');
  await expect(part(page, 'Crashes').getByRole('alert')).toContainText('What is shown is from before.', { timeout: SLOW });
  await expect(part(page, 'Crashes')).toContainText('FirstError');
  fails = false;
  await part(page, 'Crashes').getByRole('button', { name: /^Try again/ }).click();
  await expect(part(page, 'Crashes')).toContainText('SecondError');
  await expect(part(page, 'Crashes').getByRole('alert')).toHaveCount(0);
  await ana.close();
});

test('a late part with nothing goes, and a focus that had left the panel is not taken back', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'left');
  const app = await make(request, s, 'crash', 'Shop app');
  const groupId = await crash(request, s, app, 'OneError');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('A question');
  await link(request, s, id, app, groupId);
  await signIn(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/context/submissions*', async (route) => (await held, route.continue()));
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(part(page, 'Submissions')).toContainText('No answer yet.', { timeout: SLOW });
  release();
  await expect(part(page, 'Submissions')).toHaveCount(0);
  await expect(about(page)).not.toContainText('Nothing found');

  const remove = part(page, 'Linked crashes').getByRole('button', { name: /^Remove the link/ });
  await remove.focus();
  await remove.evaluate((button: HTMLElement) => button.blur());
  expect((await request.delete(`${s.base}/conversations/${id}/links/${groupId}`)).status()).toBe(204);
  await expect(part(page, 'Linked crashes')).toHaveCount(0, { timeout: SLOW });
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  await ana.close();
});

test('why it is back, for each reason and however the crash stands now', async ({ page, request, browser }) => {
  test.setTimeout(180_000);
  const s = await seed(request, 'table');
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('A question');
  await signIn(page);
  const groupId = 'cgr_table';
  const link = (more: object) => [{ groupId, linkedAt: new Date().toISOString(), readable: true, crashDatabaseId: 'cdb_1', crashDatabaseName: 'Shop app', title: 'PaymentError', resolvedIn: '1.4.0', ...more }];
  const STANDS = {
    open: link({ state: 'open' }),
    resolved: link({ state: 'resolved', resolvedIn: '1.5.2' }),
    ignored: link({ state: 'ignored' }),
    deleted: [{ groupId, linkedAt: new Date().toISOString(), readable: false, deleted: true }],
    unreadable: [{ groupId, linkedAt: new Date().toISOString(), readable: false, deleted: false }],
    unlinked: [],
  };
  const TABLE: Record<string, Record<keyof typeof STANDS, string>> = {
    group_resolved: { open: 'was resolved, and is open again', resolved: 'is resolved in 1.5.2', ignored: 'was resolved, and is now ignored', deleted: 'was resolved, and was deleted since', unreadable: 'was resolved', unlinked: 'was resolved' },
    group_ignored: { open: 'was ignored, and is open again', resolved: 'was ignored, and is now resolved in 1.5.2', ignored: 'is now ignored', deleted: 'was ignored, and was deleted since', unreadable: 'was ignored', unlinked: 'was ignored' },
    group_deleted: { open: 'was deleted', resolved: 'was deleted', ignored: 'was deleted', deleted: 'was deleted', unreadable: 'was deleted', unlinked: 'was deleted' },
    group_regressed: { open: 'came back after it was resolved', resolved: 'came back, and is now resolved in 1.5.2', ignored: 'came back, and is now ignored', deleted: 'came back, and was deleted since', unreadable: 'came back after it was resolved', unlinked: 'came back after it was resolved' },
  };
  let reason = '';
  let links: unknown[] = [];
  await page.route(`**/conversations/${id}?*`, async (route) => {
    const answer = await route.fetch();
    const read = await answer.json();
    const activity = reason === 'group_regressed' ? { kind: reason, details: { groupId } } : { kind: 'snooze_ended', details: { reason, groupId } };
    const entry = { ...read.entries[0], id: 'sen_table', position: 99, kind: 'activity', author: { kind: 'inlet', id: null, name: null }, text: null, activity };
    await route.fulfill({ response: answer, json: { ...read, entries: [...read.entries, entry] } });
  });
  await page.route(`**/conversations/${id}/links`, (route) => route.fulfill({ json: { links } }));
  for (const [why, row] of Object.entries(TABLE))
    for (const [stands, words] of Object.entries(row)) {
      [reason, links] = [why, STANDS[stands as keyof typeof STANDS]];
      await page.goto(inbox(s, `&conversation=${id}`));
      await expect(page.getByText(/^The crash group you were waiting for/), `${why}, ${stands}`).toHaveText(`The crash group you were waiting for ${words}.`);
      if (why === 'group_ignored') await expect(timeline(page)).toContainText('was ignored');
    }
  await ana.close();
});

test('a crash opened again by hand is offered when the snooze menu opens, and moves nothing in it', async ({ page, request, browser }) => {
  const s = await seed(request, 'menu');
  const app = await make(request, s, 'crash', 'Shop app');
  const groupId = await crash(request, s, app, 'PaymentError', { user: { id: 'user_ana' } });
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('A question');
  await link(request, s, id, app, groupId);
  await setState(request, app, groupId, { state: 'resolved', resolvedInRelease: '1.5.0' });
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(part(page, 'Crashes')).toContainText('Resolved in 1.5.0');
  await setState(request, app, groupId, { state: 'open' });
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/conversations/${id}/links`, async (route) => (await held, route.continue()));
  await page.getByRole('button', { name: 'Snooze', exact: true }).click();
  const others = ['Until they write', 'In three hours', 'Tomorrow', 'Next Monday', 'Until another time…'].map((name) => page.getByRole('menuitem', { name }));
  await expect(others[4]!).toBeVisible();
  await page.waitForTimeout(300);
  const places = () => Promise.all(others.map(async (item) => (await item.boundingBox())!.y));
  const before = await places();
  release();
  await expect(page.getByRole('menuitem', { name: 'Until the crash is fixed' })).toBeVisible();
  expect(await places()).toEqual(before);
  await page.getByRole('menuitem', { name: 'Until the crash is fixed' }).click();
  await expect(page.getByText('Snoozed until the crash is fixed.')).toBeVisible();
  await expect(part(page, 'Crashes').getByRole('listitem')).toContainText(/Open, 1 report/);
  await ana.close();
});

test('a crash whose name nobody can see is a link that can be read', async ({ page, request, browser }) => {
  const s = await seed(request, 'unseen');
  const app = await make(request, s, 'crash', 'Shop app');
  const nothing = { exception: { type: '\u2060\u3164\u2800', message: 'boom', handled: false, frames: [] } };
  const found = await crash(request, s, app, '', { ...nothing, user: { id: 'user_ana' } });
  const other = await crash(request, s, app, '', { exception: { ...nothing.exception, type: '\u2800' } });
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const { id } = await ana.open('A question');
  for (const groupId of new Set([found, other])) await link(request, s, id, app, groupId);
  await signIn(page);
  await page.goto(inbox(s, `&conversation=${id}`));
  await expect(part(page, 'Crashes').getByRole('link', { name: 'A crash without a name' })).toBeVisible();
  if (other !== found) await expect(part(page, 'Linked crashes').getByRole('link', { name: 'A crash without a name' })).toBeVisible();
  await expect(part(page, 'Crashes').getByRole('button', { name: 'Remove the link to a crash without a name' })).toBeVisible();
  await expect(timeline(page)).toContainText('You linked it to a crash without a name');
  await ana.close();
});

test('a country that fails keeps the form and the last answer, and a link that cannot be asked for says so', async ({ page, request, browser }) => {
  const s = await seed(request, 'fails');
  const app = await make(request, s, 'crash', 'Shop app');
  await crash(request, s, app, 'PaymentError');
  await publishConfig(request, await make(request, s, 'config', 'Flags'), FLAGS);
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz', context: IOS });
  const { id } = await ana.open('A question');
  await signIn(page);
  let fails = true;
  const failing = (route: Route) => (fails ? route.fulfill({ status: 500, json: { error: { code: 'internal_error', message: 'Inlet failed.' } } }) : route.continue());
  await page.route('**/context/config?country=FR', failing);
  await page.route(`**/v1/projects/${s.projectId}/crash-databases`, failing);
  await page.goto(inbox(s, `&conversation=${id}`));
  const received = part(page, 'What their app receives');
  const country = received.getByLabel('Country, in two letters');
  await country.fill('fr');
  await page.keyboard.press('Enter');
  await expect(received.getByRole('alert')).toContainText('What is shown is from before.');
  await expect(country).toHaveValue('fr');
  await expect(received).toContainText('without a country');
  await expect(received).toContainText('1 value is not its default');
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Link a crash…' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  fails = false;
  await page.getByRole('dialog').getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('dialog').getByRole('list', { name: 'Crash groups' })).toContainText('PaymentError');
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await received.getByRole('button', { name: 'Compute again' }).click();
  await expect(received).toContainText('for the country FR');
  await expect(received.getByRole('alert')).toHaveCount(0);
  await ana.close();
});

test('the list narrowed to a crash says so in its address and in words, and snoozes a selection on it', async ({ page, request, browser }) => {
  const s = await seed(request, 'filter');
  const app = await make(request, s, 'crash', 'Shop app');
  const groupId = await crash(request, s, app, 'PaymentError');
  const people = [];
  for (const name of ['One', 'Two', 'Three']) {
    const somebody = await person(browser, s, { userId: `user_${name}`, name });
    const { id } = await somebody.open(`Question ${name}`);
    if (name !== 'Three') await link(request, s, id, app, groupId);
    people.push({ somebody, id });
  }
  await signIn(page);
  await page.goto(inbox(s, `&view=all&crashGroupId=${groupId}`));
  await expect(listOf(page).getByRole('listitem')).toHaveCount(2);
  const filters = page.getByRole('list', { name: 'Filters' });
  await expect(filters).toContainText(/Linked to .*PaymentError/);
  await page.getByRole('checkbox', { name: 'Select all that are shown' }).click();
  await page.getByRole('group', { name: 'Selected conversations' }).getByRole('button', { name: 'Snooze' }).click();
  await page.getByRole('menuitem', { name: 'Until the crash is fixed' }).click();
  await expect(page.getByText('2 conversations snoozed.')).toBeVisible();
  await expect(listOf(page).getByRole('listitem').first()).toContainText('Until a crash is fixed');

  // A search is of the whole inbox: what it finds is not linked to that crash.
  await page.getByRole('searchbox', { name: 'Search' }).fill('Three');
  await page.keyboard.press('Enter');
  await expect(listOf(page).getByRole('listitem')).toHaveCount(1);
  await page.getByRole('checkbox', { name: 'Select all that are shown' }).click();
  await page.getByRole('group', { name: 'Selected conversations' }).getByRole('button', { name: 'Snooze' }).click();
  await expect(page.getByRole('menuitem', { name: 'Until they write' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /crash/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.goto(inbox(s, `&view=all&crashGroupId=${groupId}&waits=true`));
  await expect(filters).toContainText('Waits for that crash to be fixed');
  await expect(listOf(page).getByRole('listitem')).toHaveCount(2);
  // The dialog leaves it as it is.
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Show them' }).click();
  await expect(page).toHaveURL(new RegExp(`crashGroupId=${groupId}.*waits=true`));
  await filters.getByRole('button', { name: /^Remove the filter Linked to/ }).click();
  await expect(page).not.toHaveURL(/crashGroupId|waits/);
  await expect(listOf(page).getByRole('listitem')).toHaveCount(3);
  // Without the crash, the selection is offered no wait for one.
  await page.getByRole('checkbox', { name: 'Select all that are shown' }).click();
  await page.getByRole('group', { name: 'Selected conversations' }).getByRole('button', { name: 'Snooze' }).click();
  await expect(page.getByRole('menuitem', { name: 'Until they write' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /crash/ })).toHaveCount(0);
  for (const { somebody } of people) await somebody.close();
});

test('the panel with everything in it reads at AA in both themes and at both widths, whatever strangers wrote', async ({ page, request, browser }) => {
  test.setTimeout(180_000);
  const s = await seed(request, 'panel-looks');
  const app = await make(request, s, 'crash', 'Shop app');
  const [usage, letters] = [await make(request, s, 'analytics', 'Shop usage'), await make(request, s, 'email', 'Letters')];
  await publishConfig(request, await make(request, s, 'config', 'Flags'), FLAGS);
  const [sessionId, installationId] = [randomUUID(), randomUUID()];
  const long = `${'VeryLongNameWithoutAnySpace'.repeat(4)}Error`;
  const groupId = await crash(request, s, app, 'PaymentError', { sessionId, user: { id: 'user_ana' } });
  await crash(request, s, app, long, { user: { id: 'user_ana' } });
  await crash(request, s, app, '<b>خطأ</b> في الدفع', { user: { id: 'user_ana' } });
  const unrelated = await crash(request, s, app, 'UnrelatedError');
  await track(page, request, s, usage, ['app_started', 'cart_viewed', 'checkout_failed', 'x'.repeat(40), 'a', 'b', 'c'].map((name, index) => ({ name, installationId, userId: 'user_ana', timestamp: new Date(Date.now() - (60 - index) * 60_000).toISOString() })));
  const contact = await request.post(`/v1/email-databases/${letters}/contacts`, { data: { address: 'ana@example.com', userId: 'user_ana' } });
  expect(contact.status(), await contact.text()).toBe(201);
  expect((await request.post(`/v1/email-databases/${letters}/suppressions`, { data: { address: 'ana@example.com' } })).status()).toBeLessThan(300);
  const ana = await person(browser, s, { name: 'Ana Ruiz', context: IOS, attributes: { plan: 'pro' } });
  await ana.open('An earlier question', { email: 'ana@example.com' });
  const { id } = await ana.open('It closes when I press Pay.', { sessionId, installationId, userId: 'user_ana', email: 'ana@example.com' });
  await link(request, s, id, app, groupId);
  await link(request, s, id, app, unrelated);
  expect((await request.patch(`${s.base}/conversations/${id}`, { ...asKey(s), data: { snooze: { crashGroupId: groupId } } })).status()).toBeLessThan(300);
  await signIn(page);
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(inbox(s, `&conversation=${id}${width === 390 ? '&about=1' : ''}`));
      for (const name of ['Crashes', 'Linked crashes', 'Their app', 'Other conversations', 'Usage', 'Email', 'What their app receives', 'Attributes', 'This conversation']) await expect(part(page, name)).toBeVisible({ timeout: SLOW });
      await expect(part(page, 'Crashes')).toContainText('<b>خطأ</b>');
      await part(page, 'What their app receives').locator('summary').click();
      await page.waitForTimeout(250);
      expect(await page.evaluate(unreadable), `${theme} ${width}`).toEqual([]);
      expect(await about(page).evaluate((panel) => panel.scrollWidth - panel.clientWidth), `${theme} ${width}`).toBe(0);
      const shots = process.env.INLET_SHOTS;
      if (shots) {
        await page.screenshot({ path: `${shots}/${theme}-${width}-top.png` });
        // The whole panel, however long.
        await page.setViewportSize({ width, height: 3_600 });
        await about(page).screenshot({ path: `${shots}/${theme}-${width}-panel.png` });
        await page.setViewportSize({ width, height: 900 });
        await page.goto(inbox(s, `&conversation=${id}`));
        await expect(timeline(page)).toContainText('linked it');
        await page.getByRole('button', { name: 'Snooze', exact: true }).click();
        await page.waitForTimeout(250);
        await page.screenshot({ path: `${shots}/${theme}-${width}-snooze.png` });
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'More actions' }).click();
        await page.getByRole('menuitem', { name: 'Link a crash…' }).click();
        await expect(page.getByRole('dialog').getByRole('list')).toBeVisible();
        await page.waitForTimeout(300);
        await page.screenshot({ path: `${shots}/${theme}-${width}-link.png` });
      }
    }
  }
  await ana.close();
});
