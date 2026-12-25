import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { memberPage, person, seed, signIn, unreadable, type Seeded } from './support-helpers';

/**
 * From the pages of the other capabilities to the conversations that carry the same ID (Customer Support SU-104, Crash Reports
 * CR-122, UX Analytics AN-128, Email EM-020, Feedback Collection FR-213), against the real server. Limits of time have room for
 * a machine ten times slower.
 */
const SLOW = 45_000;
const card = (page: Page) => page.getByRole('region', { name: 'Support conversations' });
const row = (page: Page, subject: string) => card(page).getByRole('listitem').filter({ hasText: subject });

/** Whether it came before the events of a profile or after them. */
const opened = async (page: Page) => {
  const show = card(page).getByRole('button', { name: 'Show', exact: true });
  await expect(show.or(card(page).getByRole('listitem').first())).toBeVisible({ timeout: SLOW });
  if (await show.isVisible()) await show.click();
};

const A = '0123456789abcdefghjkmnpqrstvwxyz';
const id = (prefix: string) => `${prefix}_${Array.from({ length: 12 }, () => A[Math.floor(Math.random() * A.length)]).join('')}`;
const ok = async (answer: { status(): number; text(): Promise<string>; json(): Promise<any> }) => {
  expect(answer.status(), await answer.text()).toBeLessThan(300);
  return answer.status() === 204 ? undefined : answer.json();
};

/** Ana's crash, submission, usage and contact, and a contact known by an address alone. Each with the address of its page. */
async function places(page: Page, request: APIRequestContext, s: Seeded) {
  const make = async (kind: string, name: string) => (await ok(await request.post(`/v1/projects/${s.projectId}/${kind}-databases`, { data: { name, ...(kind === 'analytics' ? { timezone: 'Europe/Paris' } : {}) } }))).id as string;
  const [crashes, usage, letters, survey] = [await make('crash', 'Shop app'), await make('analytics', 'Shop usage'), await make('email', 'Letters'), await make('feedback', 'Survey')];
  const app = { authorization: `Bearer ${s.publishable}` };
  const [installationId, sessionId, now] = [randomUUID(), randomUUID(), new Date().toISOString()];
  const sdk = { name: 'inlet-sdk', version: '0.6.0' };

  const { groupId } = await ok(
    await request.post(`/v1/crash-databases/${crashes}/reports`, {
      headers: app,
      data: { eventId: randomUUID(), timestamp: now, sdk, kind: 'exception', release: { version: '1.5.0' }, exception: { type: 'PaymentError', message: 'boom', handled: false, frames: [{ function: 'pay', file: 'main.js', inApp: true }] }, installationId, sessionId, user: { id: 'user_ana' } },
    }),
  );
  const detail = id('el');
  const draft = await ok(await request.put(`/v1/feedback-databases/${survey}/form/draft`, { data: { definition: { pages: [{ id: id('pg'), elements: [{ id: detail, type: 'text', label: 'What went wrong?', required: true, multiline: true, maxLength: 500 }] }] } } }));
  await ok(await request.post(`/v1/feedback-databases/${survey}/form/publish`, { data: { expectedRevision: draft.revision } }));
  const intent = await ok(await request.post(`/v1/feedback-databases/${survey}/submission-intents`, { headers: app, data: {} }));
  const { submissionId } = await ok(
    await request.post(`/v1/feedback-databases/${survey}/submission-intents/${intent.intentId}/submit`, {
      headers: { ...app, 'x-inlet-intent-token': intent.token },
      data: { formVersion: 1, answers: { [detail]: { value: 'Paying did nothing, twice.' } }, installationId, sessionId, userId: 'user_ana' },
    }),
  );
  const batch = () => request.post(`/v1/analytics-databases/${usage}/batch`, { headers: app, data: { sentAt: now, events: [{ eventId: randomUUID(), sessionId, platform: 'ios', app: { version: '1.5.0' }, sdk, name: 'cart_viewed', installationId, userId: 'user_ana', timestamp: now }] } });
  // A server just started answers 503 until its event store is ready.
  await expect.poll(async () => (await batch()).status(), { timeout: SLOW }).toBe(200);
  const contact = async (data: object) => (await ok(await request.post(`/v1/email-databases/${letters}/contacts`, { data }))).contact.id as string;

  return {
    crashes,
    groupId: groupId as string,
    installationId,
    sessionId,
    group: `/crash-databases/${crashes}/groups/${groupId}`,
    submission: `/databases/${survey}/submissions/${submissionId}`,
    installation: `/analytics-databases/${usage}?tab=users&installation=${installationId}`,
    user: `/analytics-databases/${usage}?tab=users&user=user_ana`,
    contact: `/email-databases/${letters}?tab=people&open=${await contact({ address: 'ana@example.com', userId: 'user_ana' })}`,
    byAddress: `/email-databases/${letters}?tab=people&open=${await contact({ address: 'zoe@example.com' })}`,
  };
}
type Places = Awaited<ReturnType<typeof places>>;
/** What each page shows of its own, with or without support. */
const visits = (at: Places): [string, (page: Page) => ReturnType<Page['getByText']>][] => [
  [at.group, (page) => page.getByTestId('crash-report-view')],
  [at.submission, (page) => page.getByText('Paying did nothing, twice.')],
  [at.installation, (page) => page.getByTestId('profile-installation-id')],
  [at.user, (page) => page.getByTestId('profile-user-id')],
  [at.contact, (page) => page.getByTestId('contact-links')],
];
async function visit(page: Page, address: string) {
  await page.goto(address);
  if (address.includes('/groups/')) await page.getByTestId('crash-report-row').getByRole('button', { name: 'Open' }).click();
}

const LONG = `<b>لا أستطيع الدفع</b> ${'VeryLongWordWithoutAnySpace'.repeat(6)}`;
/** Ana proven, somebody who claims to be Ana, and Zoe, whom a backend vouches for. */
async function conversations(browser: Browser, request: APIRequestContext, s: Seeded, at: Places) {
  const ana = await person(browser, s, { userId: 'user_ana', name: 'Ana Ruiz' });
  const stranger = await person(browser, s, { name: 'Ana?' });
  const [proven, claimed] = [await ana.open('I cannot pay', { installationId: at.installationId, sessionId: at.sessionId }), await stranger.open('Give me my account', { userId: 'user_ana' })];
  const token = (await ok(await request.post(`/v1/projects/${s.projectId}/user-tokens`, { headers: { authorization: `Bearer ${s.secret}` }, data: { userId: 'user_zoe', email: 'zoe@example.com' } }))).token as string;
  const { conversation: zoe } = await ok(await request.post(`${s.base}/client/conversations`, { headers: { authorization: `Bearer ${s.publishable}`, 'inlet-user-token': token }, data: { messageId: randomUUID(), text: 'Where is my invoice?' } }));
  await Promise.all([ana.close(), stranger.close()]);
  return { proven, claimed, zoe: zoe as { id: string; number: number } };
}

test('five pages lead to the conversations that carry their IDs, and say how sure each is', async ({ page, request, browser }) => {
  test.setTimeout(240_000);
  const s = await seed(request, 'links');
  const at = await places(page, request, s);
  const { proven, zoe } = await conversations(browser, request, s, at);
  const me = (await ok(await request.get(`${s.base}/members`)))[0] as { userId: string; displayName: string };
  await ok(await request.patch(`${s.base}/conversations/${proven.id}`, { data: { assigneeId: me.userId } }));
  await signIn(page);

  for (const [address, own] of visits(at)) {
    await visit(page, address);
    await expect(own(page)).toBeVisible({ timeout: SLOW });
    await opened(page);
    await expect(card(page).getByRole('listitem'), address).toHaveCount(2, { timeout: SLOW });
    await expect(row(page, 'I cannot pay')).toContainText(`Conversation ${proven.number}`);
    await expect(row(page, 'I cannot pay')).toContainText(`Assigned to ${me.displayName}`);
    await expect(row(page, 'I cannot pay')).toContainText('user ID (verified)');
    await expect(row(page, 'Give me my account')).toContainText('Unassigned');
    await expect(row(page, 'Give me my account')).toContainText('Found by user ID (claimed, not verified)');
    // What the page holds beside the user ID is asked for too.
    const others = address === at.contact ? null : address === at.group || address === at.submission ? /installation ID and session ID \(claimed, not verified\)/ : /installation ID \(claimed, not verified\)/;
    if (others) await expect(row(page, 'I cannot pay')).toContainText(others);
  }
  await row(page, 'I cannot pay').getByRole('link', { name: 'I cannot pay' }).click();
  await expect(page).toHaveURL(new RegExp(`/support-databases/${s.databaseId}\\?tab=inbox&conversation=${proven.id}`));
  await expect(page.getByRole('region', { name: 'Timeline' })).toContainText('I cannot pay', { timeout: SLOW });

  // A contact without a user ID, by the address, which goes in a body and never in an address.
  const asked: { url: string; body: string | null }[] = [];
  page.on('request', (sent) => asked.push({ url: decodeURIComponent(sent.url()), body: sent.postData() }));
  await visit(page, at.byAddress);
  await expect(card(page).getByRole('listitem')).toHaveCount(1, { timeout: SLOW });
  await expect(row(page, 'Where is my invoice?')).toContainText('Found by address (given by your backend)');
  await expect(row(page, 'Where is my invoice?')).toContainText(`Conversation ${zoe.number}`);
  expect(asked.filter(({ body }) => body?.includes('zoe@example.com')).map(({ url }) => new URL(url).pathname)).toEqual([`/v1/projects/${s.projectId}/support-conversations/find`]);
  expect(asked.filter(({ url }) => url.includes('zoe@'))).toEqual([]);
  expect(page.url()).not.toContain('zoe');
});

test('a crash group says how many conversations are linked and how many wait, and leads to them', async ({ page, request, browser }) => {
  test.setTimeout(180_000);
  const s = await seed(request, 'counts');
  const at = await places(page, request, s);
  await signIn(page);
  await page.goto(at.group);
  await expect(page.getByRole('heading', { name: 'Recent reports' })).toBeVisible({ timeout: SLOW });
  await expect(page.getByRole('region', { name: 'Support', exact: true })).toHaveCount(0);

  const ids: string[] = [];
  for (const name of ['One', 'Two', 'Three']) {
    const somebody = await person(browser, s, { userId: `user_${name}`, name });
    const { id: opened } = await somebody.open(`Question ${name}`);
    await ok(await request.post(`${s.base}/conversations/${opened}/links`, { data: { crashDatabaseId: at.crashes, groupId: at.groupId } }));
    if (name !== 'Three') await ok(await request.patch(`${s.base}/conversations/${opened}`, { data: { snooze: { crashGroupId: at.groupId } } }));
    ids.push(opened);
    await somebody.close();
  }
  await page.reload();
  const support = page.getByRole('region', { name: 'Support', exact: true });
  await expect(support).toContainText('3 conversations, 2 wait for this, in Mobile support', { timeout: SLOW });
  const list = page.getByRole('list', { name: 'Conversations' });
  await support.getByRole('link', { name: '3 conversations' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(3, { timeout: SLOW });
  await page.goBack();
  await support.getByRole('link', { name: '2 wait for this' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(2, { timeout: SLOW });
  await expect(page).toHaveURL(new RegExp(`crashGroupId=${at.groupId}&waits=true`));

  // Not known is not none, and can be asked again.
  let known = false;
  await page.route(`**/groups/${at.groupId}?*`, async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ response: answer, json: { ...(await answer.json()), ...(known ? {} : { support: null }) } });
  });
  await page.goto(at.group);
  await expect(support).toContainText('Not known: support did not answer.', { timeout: SLOW });
  await expect(page.getByRole('heading', { name: 'Recent reports' })).toBeVisible();
  known = true;
  await support.getByRole('button', { name: 'Try again' }).click();
  await expect(support).toContainText('3 conversations, 2 wait for this', { timeout: SLOW });

  // Nothing waits for a crash that is resolved: the worker brings them back some seconds later.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.getByRole('button', { name: 'Resolve', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Resolve/ }).click();
  await expect(page.getByText('Resolved.', { exact: true })).toBeVisible({ timeout: SLOW });
  await expect(support).toHaveText(/3 conversations, in Mobile support/, { timeout: SLOW });
});

test('who can read no support database is shown nothing of it, on any page', async ({ page, request, browser }) => {
  test.setTimeout(180_000);
  const s = await seed(request, 'unread');
  const at = await places(page, request, s);
  const { proven } = await conversations(browser, request, s, at);
  await ok(await request.post(`${s.base}/conversations/${proven.id}/links`, { data: { crashDatabaseId: at.crashes, groupId: at.groupId } }));
  const other = await memberPage(browser, request, { ...s, base: `/v1/crash-databases/${at.crashes}` }, 'viewer');
  const answered = other.waitForResponse('**/support-conversations/find');
  await visit(other, at.group);
  await expect(other.getByTestId('crash-report-view')).toBeVisible({ timeout: SLOW });
  expect((await answered).status()).toBe(200);
  await expect(other.getByRole('main').getByText(/support|conversation/i)).toHaveCount(0);
  await other.context().close();

  // A project without any.
  await ok(await request.delete(s.base, { data: { confirm: 'Mobile support' } }));
  await signIn(page);
  for (const [address, own] of visits(at)) {
    const found = page.waitForResponse('**/support-conversations/find');
    await visit(page, address);
    await expect(own(page)).toBeVisible({ timeout: SLOW });
    expect(await (await found).json()).toEqual({ items: [] });
    await expect(page.getByRole('main').getByText(/support|conversation/i), address).toHaveCount(0);
  }
});

test('support that fails or hangs holds no page, is never told as none, and can be asked again', async ({ page, request, browser }) => {
  test.setTimeout(240_000);
  const s = await seed(request, 'busy');
  const at = await places(page, request, s);
  await conversations(browser, request, s, at);
  await signIn(page);
  let state: 'busy' | 'hangs' | 'none' | 'well' = 'busy';
  await page.route('**/support-conversations/find', (route) => {
    if (state === 'busy') return route.fulfill({ status: 503, headers: { 'retry-after': '5' }, json: { error: { code: 'support_busy', message: 'Support did not answer within a second.' } } });
    if (state === 'none') return route.fulfill({ json: { items: [] } });
    return state === 'well' ? route.continue() : undefined;
  });
  for (const [address, own] of visits(at)) {
    state = 'busy';
    await visit(page, address);
    await expect(own(page)).toBeVisible({ timeout: SLOW });
    await expect(card(page), address).toContainText('Not known: support did not answer.', { timeout: SLOW });
    state = 'well';
    await card(page).getByRole('button', { name: 'Try again' }).click();
    await expect(card(page).getByRole('listitem')).toHaveCount(2, { timeout: SLOW });
    await expect(card(page).getByRole('heading', { name: 'Support conversations' })).toBeFocused();
  }
  // Asked for, "none" is said.
  state = 'busy';
  await visit(page, at.submission);
  await expect(card(page)).toContainText('Not known: support did not answer.', { timeout: SLOW });
  state = 'none';
  await card(page).getByRole('button', { name: 'Try again' }).click();
  await expect(card(page)).toContainText('None carries them.', { timeout: SLOW });

  state = 'hangs';
  await visit(page, at.submission);
  await expect(page.getByText('Paying did nothing, twice.')).toBeVisible({ timeout: SLOW });
  await expect(card(page)).toHaveCount(0);
  await expect(card(page)).toContainText('Not known: support did not answer.', { timeout: SLOW });
});

test('under another session, or none, nothing of support is said', async ({ page, request, browser }) => {
  test.setTimeout(180_000);
  const s = await seed(request, 'sessions');
  const at = await places(page, request, s);
  await conversations(browser, request, s, at);
  await memberPage(browser, request, s, 'admin', 'Max Weber').then((other) => other.context().close());
  const members = (await ok(await request.get(`${s.base}/members`))) as { displayName: string; email: string }[];
  const become = {
    signed_in_as_another: () => page.request.post('/v1/auth/sign-in', { data: { email: members.find(({ displayName }) => displayName === 'Max Weber')!.email, password: 'a-long-enough-password' } }),
    unauthenticated: () => page.request.post('/v1/auth/sign-out'),
  };
  for (const [code, change] of Object.entries(become)) {
    await page.context().clearCookies();
    await signIn(page);
    await page.route('**/support-conversations/find', (route) => route.fulfill({ status: 503, json: { error: { code: 'support_busy', message: 'Support did not answer within a second.' } } }));
    await visit(page, at.submission);
    await expect(card(page)).toContainText('Not known: support did not answer.', { timeout: SLOW });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await ok(await change());
    const answer = page.waitForResponse('**/support-conversations/find');
    await card(page).getByRole('button', { name: 'Try again' }).click();
    expect((await (await answer).json()).error.code).toBe(code);
    await expect(card(page)).toHaveCount(0);
    await expect(page.getByText('Paying did nothing, twice.')).toBeVisible();
  }
});

test('an answer that comes after the events of a profile takes one line, and opens when it is asked to', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'late');
  const at = await places(page, request, s);
  await conversations(browser, request, s, at);
  await signIn(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/support-conversations/find', async (route) => {
    await held;
    const answer = await route.fetch();
    const { items } = (await answer.json()) as { items: { subject: string }[] };
    // Of characters that nobody sees.
    items[0]!.subject = '\u200B\u3164\u2800 ';
    await route.fulfill({ response: answer, json: { items } });
  });
  await visit(page, at.installation);
  const events = page.getByTestId('profile-events');
  await expect(events).toContainText('cart_viewed', { timeout: SLOW });
  const before = (await events.boundingBox())!.y;
  release();
  await expect(card(page)).toContainText('Found after the rest.', { timeout: SLOW });
  await expect(card(page).getByRole('listitem')).toHaveCount(0);
  expect((await events.boundingBox())!.y - before).toBeLessThan(110);
  for (const width of process.env.INLET_SHOTS ? [390, 1280] : []) {
    await page.setViewportSize({ width, height: 900 });
    await card(page).screenshot({ path: `${process.env.INLET_SHOTS}/late-${width}.png` });
  }
  await card(page).getByRole('button', { name: 'Show' }).click();
  await expect(card(page).getByRole('listitem')).toHaveCount(2);
  await expect(card(page).getByRole('link', { name: 'No subject' })).toBeVisible();
  await expect(card(page).getByRole('heading', { name: 'Support conversations' })).toBeFocused();
});

test('that it is not known takes one short line under its heading, at both widths', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'line');
  const at = await places(page, request, s);
  await signIn(page);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/support-conversations/find', async (route) => {
      await held;
      await route.fulfill({ status: 503, json: { error: { code: 'support_busy', message: 'Support did not answer within a second.' } } });
    });
    await visit(page, at.installation);
    const events = page.getByTestId('profile-events');
    await expect(events).toContainText('cart_viewed', { timeout: SLOW });
    const before = (await events.boundingBox())!.y;
    release();
    const words = card(page).getByText('Not known: support did not answer.', { exact: true });
    await expect(words).toBeVisible({ timeout: SLOW });
    expect((await words.boundingBox())!.height, `${width}`).toBeLessThan(25);
    expect((await events.boundingBox())!.y - before, `${width}`).toBeLessThan(110);
    if (process.env.INLET_SHOTS) await card(page).screenshot({ path: `${process.env.INLET_SHOTS}/not-known-${width}.png` });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('the five places read at AA in both themes and at both widths, whatever strangers wrote', async ({ page, request, browser }) => {
  test.setTimeout(300_000);
  const s = await seed(request, 'places-looks');
  const at = await places(page, request, s);
  const { proven, claimed } = await conversations(browser, request, s, at);
  await ok(await request.patch(`${s.base}/conversations/${proven.id}`, { data: { subject: LONG.slice(0, 200) } }));
  for (const one of [proven, claimed]) await ok(await request.post(`${s.base}/conversations/${one.id}/links`, { data: { crashDatabaseId: at.crashes, groupId: at.groupId } }));
  await ok(await request.patch(`${s.base}/conversations/${proven.id}`, { data: { snooze: { crashGroupId: at.groupId } } }));
  await signIn(page);
  const named = { group: at.group, submission: at.submission, installation: at.installation, contact: at.contact, 'contact-by-address': at.byAddress };
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
    for (const width of [1280, 390])
      for (const [name, address] of Object.entries(named)) {
        await page.setViewportSize({ width, height: 900 });
        await visit(page, address);
        await opened(page);
        await expect(card(page).getByRole('listitem')).toHaveCount(name === 'contact-by-address' ? 1 : 2, { timeout: SLOW });
        if (name !== 'contact-by-address') await expect(row(page, '<b>لا أستطيع الدفع</b>')).toBeVisible();
        await page.waitForTimeout(250);
        // Of the card alone: the pages have tests of their own.
        const texts = await card(page).evaluate((element) => [element.scrollWidth - element.clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth]);
        expect(texts, `${name} ${theme} ${width}`).toEqual([0, 0]);
        // Nor is the table it stands in made wider than the screen by what somebody wrote.
        const box = (await card(page).boundingBox())!;
        expect(box.x + box.width, `${name} ${theme} ${width}`).toBeLessThanOrEqual(width);
        expect((await page.evaluate(unreadable)).filter((line) => /Conversation \d|Found by|support|wait for|Unassigned/i.test(line)), `${name} ${theme} ${width}`).toEqual([]);
        const shots = process.env.INLET_SHOTS;
        if (shots) {
          // The header stays over whatever the page is scrolled to.
          await page.evaluate(() => scrollTo(0, 0));
          await page.screenshot({ path: `${shots}/${name}-${width}-${theme}.png`, fullPage: true });
        }
      }
  }
});
