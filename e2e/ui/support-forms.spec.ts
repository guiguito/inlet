import { randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { memberPage, seed, signIn, unreadable, type Seeded } from './support-helpers';

/** Channels, Forms (SU-071): submissions that open conversations, by whom the rules are made, and one that no longer works. */

test.use({ viewport: { width: 1440, height: 900 } });
const at = (s: Seeded) => `/support-databases/${s.databaseId}?tab=channels&panel=forms`;
const dialog = (page: Page) => page.getByRole('dialog');
const newId = (prefix: string) => `${prefix}_${[...randomBytes(12)].map((byte) => '0123456789abcdefghjkmnpqrstvwxyz'[byte % 32]).join('')}`;

/** A contact form that asks why somebody writes, and for their address unless `anonymous`. */
async function contactForm(request: APIRequestContext, s: Seeded, { name = 'Contact form', anonymous = false } = {}) {
  const id = (await (await request.post(`/v1/projects/${s.projectId}/feedback-databases`, { data: { name } })).json()).id as string;
  const [topic, bug, idea, other, text, email] = [newId('el'), newId('op'), newId('op'), newId('op'), newId('el'), newId('el')];
  const publish = async (labels: Record<string, string>, asks = true) => {
    const before = await (await request.get(`/v1/feedback-databases/${id}/form/draft`)).json();
    const elements = [
      ...(asks ? [{ id: topic, type: 'choice', label: 'Why do you write?', required: true, optionKind: 'text', selection: 'single', orientation: 'vertical', options: Object.entries(labels).map(([option, label]) => ({ id: option, label })) }] : []),
      { id: text, type: 'text', label: 'Tell us more', required: true, multiline: true, maxLength: 500 },
      ...(anonymous ? [] : [{ id: email, type: 'email', label: 'Your address', required: false }]),
    ];
    const draft = await request.put(`/v1/feedback-databases/${id}/form/draft`, { data: { definition: { pages: [{ id: newId('pg'), elements }] }, expectedRevision: before.revision } });
    expect(draft.ok(), await draft.text()).toBe(true);
    const published = await request.post(`/v1/feedback-databases/${id}/form/publish`, { data: { expectedRevision: (await draft.json()).revision } });
    expect(published.ok(), await published.text()).toBe(true);
  };
  await publish({ [bug]: 'Something is broken', [idea]: 'An idea', [other]: 'Something else' });
  return { id, topic, bug, idea, other, publish };
}
const rules = async (request: APIRequestContext, s: Seeded) => (await (await request.get(`${s.base}/rules`)).json()).rules as { id: string; problem: string | null; question: unknown; options: { id: string }[] | null }[];

test('an Admin makes a rule for some answers, then for every submission, and removes one', async ({ page, request }) => {
  const s = await seed(request, 'rules');
  const form = await contactForm(request, s);
  await signIn(page);
  await page.goto(at(s));
  await expect(page.getByText('No submission opens a conversation by itself')).toBeVisible();
  // Nobody can be written back to while no email is linked: said before the rule is made.
  await expect(page.getByTestId('forms-reach')).toContainText('nobody can receive an answer');
  await page.getByRole('button', { name: 'Add a rule' }).click();
  await expect(dialog(page).getByLabel('Feedback database')).toHaveValue(form.id);
  await dialog(page).getByRole('radio', { name: 'Only some answers' }).click();
  await expect(dialog(page).getByLabel('Question').locator('option:checked')).toHaveText('Why do you write?');
  await expect(dialog(page).getByRole('button', { name: 'Add the rule' })).toBeDisabled();
  await dialog(page).getByRole('checkbox', { name: 'Something is broken' }).click();
  await dialog(page).getByRole('checkbox', { name: 'Something else' }).click();
  await dialog(page).getByRole('button', { name: 'Add the rule' }).dblclick();
  const row = page.getByTestId('rule-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Contact form');
  await expect(row).toContainText('“Why do you write?” is answered “Something is broken” or “Something else”');
  await expect(page.getByRole('button', { name: 'Add a rule' })).toBeFocused();
  expect((await rules(request, s))[0]!.options!.map(({ id }) => id).sort()).toEqual([form.bug, form.other].sort());

  await page.getByRole('button', { name: 'Add a rule' }).click();
  await dialog(page).getByRole('button', { name: 'Add the rule' }).click();
  await expect(row).toHaveCount(2);
  await expect(row.nth(1)).toContainText('Every submission');
  await row.nth(1).getByRole('button', { name: /^Remove the rule/ }).click();
  await expect(dialog(page)).toContainText('The conversations it opened stay');
  await dialog(page).getByRole('button', { name: 'Remove' }).click();
  await expect(row).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Add a rule' })).toBeFocused();
});

test('a rule whose question or options are gone says that it opens nothing, and one that lost some says which count', async ({ page, request }) => {
  const s = await seed(request, 'gone');
  const form = await contactForm(request, s);
  const add = (optionIds: string[]) => request.post(`${s.base}/rules`, { data: { feedbackDatabaseId: form.id, questionId: form.topic, optionIds } });
  await add([form.bug]);
  await add([form.bug, form.idea]);
  await form.publish({ [form.idea]: 'An idea', [form.other]: 'Something else' });
  await signIn(page);
  await page.goto(at(s));
  const row = page.getByTestId('rule-row');
  await expect(row.nth(0)).toContainText('It opens nothing: the published form has none of its answers any more.');
  await expect(row.nth(1)).toContainText('1 of its answers is not in the published form any more, and no longer counts.');
  await expect(row.nth(1)).toContainText('“An idea”');
  await form.publish({}, false);
  await page.reload();
  for (const index of [0, 1]) await expect(row.nth(index)).toContainText('It opens nothing: the published form no longer has its question.');
  await expect(row.nth(0)).toContainText('Remove it, and add one for the form as it is.');
});

test('a form without an address, without a choice, or without a published form is said for what it is', async ({ page, request }) => {
  const s = await seed(request, 'kinds');
  const blank = (await (await request.post(`/v1/projects/${s.projectId}/feedback-databases`, { data: { name: 'A blank form' } })).json()).id as string;
  const silent = await contactForm(request, s, { name: 'Anonymous form', anonymous: true });
  await silent.publish({}, false);
  await signIn(page);
  await page.goto(at(s));
  await page.getByRole('button', { name: 'Add a rule' }).click();
  await dialog(page).getByLabel('Feedback database').selectOption(blank);
  await expect(dialog(page)).toContainText('has no published form');
  await expect(dialog(page).getByRole('radio', { name: 'Only some answers' })).toBeDisabled();
  await dialog(page).getByLabel('Feedback database').selectOption(silent.id);
  await expect(dialog(page)).toContainText('asks for no email address, so nobody who fills it in can receive an answer');
  await expect(dialog(page)).toContainText('no choice question');
});

test('a refused, a lost and a slow answer, and Escape meanwhile', async ({ page, request }) => {
  const s = await seed(request, 'forms answers');
  await contactForm(request, s);
  await signIn(page);
  await page.goto(at(s));
  const posting = (handler: (route: import('@playwright/test').Route) => Promise<void>) => page.route('**/rules', (route) => (route.request().method() === 'POST' ? handler(route) : route.continue()));
  await posting((route) => route.fulfill({ status: 409, json: { error: { code: 'support_limit_reached', message: 'A support database has at most 20 rules. Remove one first.' } } }));
  await page.getByRole('button', { name: 'Add a rule' }).click();
  await dialog(page).getByRole('button', { name: 'Add the rule' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('at most 20 rules');
  await page.unroute('**/rules');
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  await posting(async (route) => {
    await held;
    await route.fetch();
    await route.abort();
  });
  await dialog(page).getByRole('button', { name: 'Add the rule' }).click();
  await page.keyboard.press('Escape');
  await expect(dialog(page).getByRole('button', { name: 'Adding' })).toBeDisabled();
  answer();
  // It was made: the list behind shows it, and the words say to look there before a second one.
  await expect(dialog(page).getByRole('alert')).toContainText('No answer came');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('rule-row')).toHaveCount(1);
});

test('a Viewer and a Creator read, and an Admin of support alone is told whom to ask', async ({ browser, request }) => {
  const s = await seed(request, 'forms readers');
  const form = await contactForm(request, s);
  await request.post(`${s.base}/rules`, { data: { feedbackDatabaseId: form.id, questionId: form.topic, optionIds: [form.bug] } });
  for (const role of ['viewer', 'creator', 'admin'] as const) {
    const page = await memberPage(browser, request, s, role);
    const refused: string[] = [];
    page.on('response', (response) => void (response.status() >= 400 && refused.push(new URL(response.url()).pathname)));
    await page.goto(at(s));
    // They cannot read the feedback database: neither its name nor what it asks is told.
    await expect(page.getByTestId('rule-row')).toContainText('A feedback database you cannot open');
    await expect(page.getByText('Something is broken')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Remove the rule/ })).toHaveCount(role === 'admin' ? 1 : 0);
    if (role === 'admin') {
      await page.getByRole('button', { name: 'Add a rule' }).click();
      await expect(dialog(page)).toContainText('Ask an Admin of the project');
      await expect(dialog(page).getByRole('button', { name: 'Add the rule' })).toHaveCount(0);
    } else {
      await expect(page.getByRole('button', { name: 'Add a rule' })).toHaveCount(0);
      await expect(page.getByText('An Admin of this support database and of the feedback database makes them.')).toBeVisible();
    }
    expect(refused.filter((path) => !path.startsWith(`/v1/projects/${s.projectId}`)), role).toEqual([]);
    await page.context().close();
  }
});

test('each screen at both widths in both themes', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'forms screens');
  await signIn(page);
  const look = async (name: string, ready: () => Promise<void>) => {
    for (const [width, theme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(at(s));
      await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
      await page.reload();
      await ready();
      await page.waitForLoadState('networkidle');
      expect(await page.evaluate(unreadable), `${name} ${theme} ${width}`).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`forms-${name}-${width}-${theme}.png`), fullPage: true });
    }
  };
  await look('empty', () => expect(page.getByText('No submission opens a conversation by itself')).toBeVisible());
  const form = await contactForm(request, s);
  await request.post(`${s.base}/rules`, { data: { feedbackDatabaseId: form.id, questionId: form.topic, optionIds: [form.bug] } });
  await request.post(`${s.base}/rules`, { data: { feedbackDatabaseId: form.id, questionId: form.topic, optionIds: [form.idea, form.other] } });
  await request.post(`${s.base}/rules`, { data: { feedbackDatabaseId: form.id } });
  await form.publish({ [form.idea]: 'An idea', [newId('op')]: 'Something new' });
  await look('rules', () => expect(page.getByTestId('rule-row')).toHaveCount(3));
  await look('dialog', async () => {
    await page.getByRole('button', { name: 'Add a rule' }).click();
    await dialog(page).getByRole('radio', { name: 'Only some answers' }).click();
    await dialog(page).getByRole('checkbox', { name: 'An idea' }).click();
  });
});
