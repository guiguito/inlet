import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Locator, type Page, type Route } from '@playwright/test';
import { FakeDns } from '../../apps/api/test/setup/fake-dns';
import { FakeSes } from '../../apps/api/test/setup/fake-ses';
import { E2E } from '../env';
import { serverEnv } from '../server-env.mjs';
import { memberPage, seed, signIn, unreadable, type Seeded } from './support-helpers';
import { harbourMail, MX, sql, waitingReply } from './support-mail-helpers';

/**
 * Channels, Email, and the settings that go with it (SU-003, SU-050 to SU-053, SU-061, SU-062, SU-064, SU-083, section 11): from a project
 * without any email to an address that was seen to receive, through the real server, with local fakes of Amazon SES and of the DNS.
 */

let ses: FakeSes;
const dns = new FakeDns();
test.beforeAll(async () => void (await dns.start(E2E.dnsPort)));
test.afterAll(async () => void (await dns.stop()));
test.beforeEach(async () => {
  ses = await new FakeSes().open(E2E.sesPort);
  // SES receives for a name under a domain that is verified there.
  ses.identities.set('example.com', ses.identities.get('mail.example.com')!);
  dns.zone.clear();
  dns.set('example.com', { SOA: true });
});
test.afterEach(() => ses.close());
test.use({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });

const at = (s: Seeded, search = 'tab=channels&panel=email') => `/support-databases/${s.databaseId}?${search}`;
const dialog = (page: Page) => page.getByRole('dialog');
const now = (page: Page) => page.getByTestId('channel-steps').locator('[aria-current="step"]');

/** The server does it, and its answer never comes. */
const loses = async (route: Route) => {
  await route.fetch();
  await route.abort();
};
/** A press and Escape in one breath, before the page has drawn that it is busy. */
const pressThenEscape = (button: Locator) =>
  button.evaluate((element: HTMLElement) => {
    element.click();
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
/** The answer to `method` waits until it is let go, and Escape meanwhile hides nothing. */
async function staysOpen(page: Page, url: string, method: string, name: string) {
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  let asked = 0;
  await page.route(url, async (route) => {
    if (route.request().method() !== method) return route.continue();
    asked += 1;
    await held;
    return route.fulfill({ status: 503, json: { error: { code: 'support_busy', message: 'It is busy. Try again in a moment.' } } });
  });
  await pressThenEscape(dialog(page).getByRole('button', { name, exact: true }));
  await expect.poll(() => asked).toBe(1);
  await page.waitForTimeout(300);
  await expect(dialog(page)).toBeVisible();
  answer();
  await expect(dialog(page).getByRole('alert')).toContainText('It is busy');
  await page.unroute(url);
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
}
/** Nobody looks at its record or its provider meanwhile. */
const domainIs = (id: string, set: string) => sql(`update email_receiving_domains set next_check_at = now() + interval '1 day', ${set} where id = $1`, [id]);

/** What the page was refused while somebody only read. */
function refusals(page: Page): string[] {
  const all: string[] = [];
  page.on('response', (response) => void (response.status() >= 400 && all.push(`${response.request().method()} ${new URL(response.url()).pathname}`)));
  return all;
}

test('from a project without any email to an address that was seen to receive', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'path');
  await signIn(page);
  await page.goto(at(s, 'tab=channels'));
  await page.getByRole('tab', { name: 'Email' }).click();

  // Nothing is there: what an email database is, and where one is made.
  await expect(now(page)).toContainText('Link an email database');
  await expect(page.getByText('This project has no email database')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open the project' })).toHaveAttribute('href', `/projects/${s.projectId}`);

  // One without a receiving domain cannot be linked, and the page says where to add one.
  const mail = await harbourMail(request, s, ses, dns);
  await page.reload();
  const form = page.getByTestId('channel-link');
  await expect(form.getByLabel('Email database')).toHaveValue(mail.emailId);
  await expect(form.getByLabel('Replies come from').locator('option:checked')).toHaveText(`Harbour help <${mail.sender}>`);
  await expect(form).toContainText('Harbour mail has no receiving domain yet');
  await expect(form.getByRole('link', { name: 'Add a receiving domain' })).toHaveAttribute('href', `/email-databases/${mail.emailId}?tab=delivery&panel=domains&open=new-receiving-domain`);
  await expect(form.getByRole('button', { name: 'Link', exact: true })).toBeDisabled();

  const help = mail.name('help');
  const { id: domainId } = await mail.api('/receiving-domains', { connectionId: mail.connectionId, domain: help });
  await page.reload();
  await expect(form.getByLabel('Answers come to').locator('option:checked')).toContainText(help);
  await form.getByRole('button', { name: 'Link', exact: true }).click();
  await expect(page.getByTestId('channel-linked')).toContainText('Harbour mail');
  await expect(page.getByRole('heading', { name: 'Linked to Harbour mail' })).toBeFocused();

  // First the provider, and only then the record: mail that comes in between would be refused.
  await expect(now(page)).toContainText(`Let ${help} receive mail`);
  await expect(now(page)).toContainText('the mail provider has to take its mail');
  await expect(page.getByTestId('dns-record')).toHaveCount(0);
  await expect(now(page).getByRole('link', { name: `Open ${help}` })).toHaveAttribute('href', `/email-databases/${mail.emailId}?tab=delivery&panel=domains&open=${domainId}`);
  await mail.api(`/receiving-domains/${domainId}/setup`, { create: true });
  await expect(now(page)).toContainText('Create its MX record', { timeout: 20_000 });
  await expect(page.getByTestId('dns-record')).toContainText(MX);
  await expect(page.getByTestId('dns-record')).toContainText('priority 10');

  // Nothing says that mail arrives before the record was found.
  await expect(page.getByText('Receives mail')).toHaveCount(0);
  dns.set(help, { MX: [MX] });
  await page.waitForTimeout(5_100);
  // As on a slow line: the button is disabled for longer than the browser keeps the focus on it.
  await page.route('**/receiving-domains/*/check', async (route) => (await new Promise((resolve) => setTimeout(resolve, 700)), route.continue()));
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(now(page)).toContainText('Add a support address');
  // The button that was pressed went with its card.
  await expect(page.getByTestId('support-addresses').getByRole('button', { name: 'Add an address' })).toBeFocused();
  await expect(page.getByTestId('dns-record')).toHaveCount(0);

  await page.getByRole('button', { name: 'Add an address' }).first().click();
  await expect(dialog(page).getByLabel('Address')).toBeFocused();
  await dialog(page).getByLabel('Address').fill('support');
  await dialog(page).getByLabel('Name').fill('Help desk');
  await dialog(page).getByRole('button', { name: 'Add the address' }).click();
  const address = `support@${help}`;
  const one = page.getByTestId('address-page');
  await expect(one.getByRole('heading', { name: address, level: 2 })).toBeFocused();

  // How to forward a mailbox, while its confirmation would be seen.
  const forwarding = one.getByTestId('address-forwarding');
  await expect(forwarding).toContainText('a confirmation');
  await expect(forwarding.getByTestId('confirmation-window')).toContainText('opens a conversation in the Inbox');
  await forwarding.getByRole('button', { name: 'Copy the support address' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address);

  // The test: sent, awaited, come back. Nothing claims more on the way.
  const test_ = one.getByTestId('address-test');
  await expect(test_).toContainText('Not tested yet');
  await test_.getByRole('button', { name: 'Send a test' }).click();
  await expect(test_.getByRole('status')).toHaveText('Sent, and not back yet.');
  await expect(test_).not.toContainText('came back');
  await expect.poll(() => ses.sent.length).toBe(1);
  const { Content, Destination } = ses.sent[0]!;
  expect(Destination.ToAddresses[0]).toContain(address);
  mail.arrive({ to: address, subject: Content.Simple.Subject.Data, from: `Harbour help <${mail.sender}>` });
  await expect(test_.getByRole('status')).toHaveText('The test came back.', { timeout: 30_000 });
  expect((await (await request.get(`${s.base}/conversations?view=all`)).json()).conversations).toEqual([]);

  // The path is walked: the steps go, and the list says what was seen.
  await page.getByRole('button', { name: 'Email', exact: true }).click();
  await expect(page.getByTestId('channel-steps')).toHaveCount(0);
  await expect(page.getByRole('link', { name: address })).toBeFocused();
  await expect(page.getByTestId('address-row')).toContainText('The last test came back');
  await expect(page.getByTestId('address-row')).toContainText('Nobody has written yet');
  // Somebody writes: now it is a message.
  mail.arrive({ to: address, subject: 'It does not start' });
  await expect(page.getByTestId('address-row')).toContainText('Last message', { timeout: 40_000 });
});

test('a domain that has mail already is said before its record is, with the way out', async ({ page, request }) => {
  const s = await seed(request, 'busy');
  const mail = await harbourMail(request, s, ses, dns);
  const shop = mail.name('shop');
  dns.set(shop, { MX: ['10 mx1.mailboxes.example'] });
  const { id } = await mail.api('/receiving-domains', { connectionId: mail.connectionId, domain: shop });
  await mail.api(`/receiving-domains/${id}/setup`, { create: true });
  await mail.link(id);
  await signIn(page);
  await page.goto(at(s));
  const warning = page.getByTestId('channel-domain').getByRole('note');
  await expect(warning).toContainText(`${shop} has mail already, at mx1.mailboxes.example.`);
  await expect(warning).toContainText('would receive nothing more');
  await expect(warning.getByRole('link', { name: `See how to use help.${shop} instead` })).toHaveAttribute('href', new RegExp(`open=${id}`));
  await expect(page.getByTestId('dns-record')).toHaveCount(0);
});

test('on a slow machine too, linking and unlinking leave the keyboard at the title of the page that comes, and not of the one that goes', async ({ page, request }) => {
  const s = await seed(request, 'late');
  const mail = await harbourMail(request, s, ses, dns);
  await mail.receiving();
  // What was read is drawn some frames after it is known.
  await page.addInitScript(() => {
    const soon = window.setTimeout;
    window.setTimeout = ((act: TimerHandler, after = 0, ...given: unknown[]) => soon(act, Math.max(after, 100), ...given)) as typeof window.setTimeout;
  });
  await signIn(page);
  await page.goto(at(s));
  await page.route('**/channel', (route) => (route.request().method() === 'PUT' ? loses(route) : route.continue()));
  await page.getByTestId('channel-link').getByRole('button', { name: 'Link', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Linked to Harbour mail' })).toBeFocused();
  await page.getByRole('button', { name: 'Unlink' }).click();
  await dialog(page).getByRole('button', { name: 'Unlink' }).click();
  await expect(page.getByTestId('channel-link')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Link an email database' })).toBeFocused();
});

test('each button survives a slow, a refused and a lost answer, a double press, and Escape', async ({ page, request }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'answers');
  const mail = await harbourMail(request, s, ses, dns);
  const help = await mail.receiving();
  await signIn(page);
  await page.goto(at(s));

  // Linking: refused, then lost although it was done.
  const form = page.getByTestId('channel-link');
  await page.route('**/channel', (route) => (route.request().method() === 'PUT' ? route.fulfill({ status: 503, json: { error: { code: 'support_busy', message: 'This support database is busy. Try again in a moment.' } } }) : route.continue()));
  await form.getByRole('button', { name: 'Link', exact: true }).click();
  await expect(form.getByRole('alert')).toContainText('busy');
  await page.unroute('**/channel');
  await page.route('**/channel', (route) => (route.request().method() === 'PUT' ? loses(route) : route.continue()));
  await form.getByRole('button', { name: 'Link', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Linked to Harbour mail' })).toBeFocused();
  await page.unroute('**/channel');

  // An address: Escape does not hide the answer that is awaited, and two presses make one.
  let posts = 0;
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route('**/addresses', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    posts += 1;
    await held;
    return route.continue();
  });
  await page.getByRole('button', { name: 'Add an address' }).first().click();
  await dialog(page).getByLabel('Address').fill('support');
  await dialog(page).getByLabel('Name').fill('Help desk');
  await dialog(page).getByRole('button', { name: 'Add the address' }).dblclick();
  await page.keyboard.press('Escape');
  await expect(dialog(page).getByRole('button', { name: 'Adding' })).toBeDisabled();
  answer();
  const one = page.getByTestId('address-page');
  await expect(one.getByRole('heading', { name: `support@${help.name}` })).toBeVisible();
  expect(posts).toBe(1);
  await page.unroute('**/addresses');

  // A test: refused with the reason, then lost, and the page shows what happened all the same.
  const tested = one.getByTestId('address-test');
  await sql(`update email_connections set state = 'paused', paused_by = 'person' where id = $1`, [mail.connectionId]);
  await tested.getByRole('button', { name: 'Send a test' }).click();
  await expect(tested.getByRole('alert')).toContainText('cannot send');
  await expect(tested).toContainText('Not tested yet');
  await sql(`update email_connections set state = 'ready', paused_by = null where id = $1`, [mail.connectionId]);
  await page.route('**/test', loses);
  await tested.getByRole('button', { name: 'Send a test' }).click();
  await expect(tested.getByRole('status')).toHaveText('Sent, and not back yet.');
  // It was sent, as the page now shows: nothing goes on saying that no answer came.
  await expect(tested.getByRole('alert')).toHaveCount(0);
  await page.unroute('**/test');
  // Minutes later it is still not back: what to look at, and no more waiting in silence.
  await sql(`update support_addresses set test_sent_at = now() - interval '6 minutes' where address = $1`, [`support@${help.name}`]);
  await expect(tested.getByRole('status')).toHaveText('Sent, and still not back.', { timeout: 15_000 });
  await expect(tested.getByRole('link', { name: 'the log of Harbour mail' })).toHaveAttribute('href', `/email-databases/${mail.emailId}?tab=messages`);

  // Its name, then its deletion, which is lost: the list tells what became of it.
  await one.getByLabel('Name').fill('Front desk');
  await one.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('The address is saved.')).toBeVisible();
  await page.route('**/addresses/*', (route) => (route.request().method() === 'DELETE' ? loses(route) : route.continue()));
  await one.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(dialog(page)).toContainText('goes on forwarding');
  await dialog(page).getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('This address is not here any more')).toBeVisible();
});

test('the confirmation of a mailbox is let through for a day, and an Admin opens it again', async ({ page, request, browser }) => {
  const s = await seed(request, 'forward');
  const mail = await harbourMail(request, s, ses, dns);
  const help = await mail.receiving();
  await mail.link(help.id);
  const { id } = await mail.support('/addresses', { address: `support@${help.name}`, name: 'Help desk' });
  await sql(`update support_addresses set forwarding_opened_at = now() - interval '24 hours' + interval '12 seconds' where id = $1`, [id]);
  await signIn(page);
  await page.goto(`${at(s)}&open=${id}`);
  const forwarding = page.getByTestId('address-forwarding');
  await expect(forwarding.getByTestId('confirmation-window')).toContainText('opens a conversation in the Inbox');
  // It ends while the page is open, and the page does not go on saying it.
  await expect(forwarding.getByTestId('confirmation-window')).toContainText('goes to Filtered', { timeout: 20_000 });
  const guest = await memberPage(browser, request, s, 'creator');
  await guest.goto(`${at(s)}&open=${id}`);
  await expect(guest.getByTestId('address-forwarding')).toContainText('goes to Filtered');
  await expect(guest.getByRole('button', { name: 'Set up forwarding' })).toHaveCount(0);
  await guest.context().close();
  await forwarding.getByRole('button', { name: 'Set up forwarding' }).click();
  await expect(forwarding.getByTestId('confirmation-window')).toContainText('opens a conversation in the Inbox');
  await expect(forwarding.getByRole('link', { name: 'Open the Inbox' })).toBeFocused();
  expect(Date.parse((await mail.support('/addresses')).addresses[0].automaticMailUntil)).toBeGreaterThan(Date.now() + 23 * 3_600_000);
});

test('what somebody wrote and what a test brought are told apart, in whichever order they came', async ({ page, request }) => {
  test.setTimeout(150_000);
  const s = await seed(request, 'apart');
  const mail = await harbourMail(request, s, ses, dns);
  const help = await mail.receiving();
  await mail.link(help.id);
  const [written, tested] = [`written@${help.name}`, `tested@${help.name}`];
  const ids = [await mail.support('/addresses', { address: written, name: 'Written' }), await mail.support('/addresses', { address: tested, name: 'Tested' })].map(({ id }) => id as string);
  const one = async (address: string) => (await mail.support('/addresses')).addresses.find((each: { address: string }) => each.address === address);
  const sendTest = async (id: string, address: string, comesBack = true) => {
    const before = ses.sent.length;
    await mail.support(`/addresses/${id}/test`, {});
    await expect.poll(() => ses.sent.length).toBe(before + 1);
    if (!comesBack) return;
    mail.arrive({ to: address, subject: ses.sent.at(-1)!.Content.Simple.Subject.Data, from: `Harbour help <${mail.sender}>` });
    await expect.poll(async () => (await one(address)).test.receivedAt, { timeout: 40_000 }).not.toBeNull();
  };
  mail.arrive({ to: written, subject: 'It does not start' });
  await expect.poll(async () => (await one(written)).lastMailAt, { timeout: 40_000 }).not.toBeNull();
  await sendTest(ids[0]!, written);
  await sendTest(ids[1]!, tested);
  await sendTest(ids[1]!, tested, false);

  await signIn(page);
  await page.goto(at(s));
  const row = (address: string) => page.getByTestId('address-row').filter({ hasText: address });
  await expect(row(written)).toContainText('Last message');
  await expect(row(tested)).toContainText('A test is not back yet');
  await expect(row(tested)).toContainText('Nobody has written yet');
  await page.goto(`${at(s)}&open=${ids[0]}`);
  await expect(page.getByTestId('address-test')).toContainText('Last message: ');
  await page.goto(`${at(s)}&open=${ids[1]}`);
  await expect(page.getByTestId('address-test')).toContainText('Nobody has written to');
  await expect(page.getByTestId('address-test')).toContainText('The one before came back on');
});

test('a test that bounced says why and what to do, and a new one closes it', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'bounced');
  const mail = await harbourMail(request, s, ses, dns);
  const help = await mail.receiving();
  await mail.link(help.id);
  const address = `support@${help.name}`;
  const { id } = await mail.support('/addresses', { address, name: 'Help desk' });
  await mail.support(`/addresses/${id}/test`, {});
  let bounced = true;
  await page.route(`**${s.base}/addresses`, async (route) => {
    const answer = await route.fetch();
    const body = await answer.json();
    if (bounced) for (const one of body.addresses) one.test = { ...one.test, bouncedAt: new Date().toISOString(), reason: '550 5.1.1 No such user' };
    return route.fulfill({ response: answer, json: body });
  });
  await signIn(page);
  await page.goto(at(s));
  await expect(page.getByTestId('address-row')).toContainText('The last test did not arrive');
  await expect(now(page)).toContainText('See a message arrive');
  await expect(now(page)).toContainText('The last test did not arrive.');
  await page.getByRole('link', { name: address, exact: true }).click();
  const card = page.getByTestId('address-test');
  await expect(card.getByRole('status')).toHaveText('The test did not arrive.');
  await expect(card).toContainText('Why: 550 5.1.1 No such user');
  await expect(card).toContainText('then send another test');
  await expect(card).not.toContainText('This page looks for it by itself');
  await expect(card.getByRole('link', { name: 'its page' })).toHaveAttribute('href', new RegExp(`open=${help.id}`));
  await expect(page.getByTestId('forwarding-waits')).toContainText('Wait: mail to it does not arrive now.');
  await expect(page.getByTestId('forwarding-waits')).toContainText('The last test was refused');
  await expect(page.getByTestId('confirmation-window')).toHaveCount(0);
  bounced = false;
  const before = ses.sent.length;
  await card.getByRole('button', { name: 'Send another test' }).click();
  await expect(card.getByRole('status')).toHaveText('Sent, and not back yet.');
  await expect.poll(() => ses.sent.length).toBeGreaterThan(before);
  mail.arrive({ to: address, subject: ses.sent.at(-1)!.Content.Simple.Subject.Data, from: `Harbour help <${mail.sender}>` });
  await expect(card.getByRole('status')).toHaveText('The test came back.', { timeout: 40_000 });
  await page.goto(at(s));
  await expect(page.getByTestId('address-row')).toContainText('The last test came back');
  await expect(page.getByTestId('channel-steps')).toHaveCount(0);
});

test('that a provider takes the mail is not claimed before it is known, to who cannot look either', async ({ request, browser }) => {
  const s = await seed(request, 'known');
  const mail = await harbourMail(request, s, ses, dns);
  const help = await mail.receiving();
  await mail.link(help.id);
  const page = await memberPage(browser, request, s, 'admin');
  // The record was created before the provider took the domain.
  await domainIs(help.id, `problems = '[{"code": "domain_not_verified", "message": "SES has not verified it"}]'`);
  await page.goto(at(s));
  await expect(now(page)).toContainText(`Let ${help.name} receive mail`);
  await expect(now(page)).toContainText('the mail provider does not take its mail');
  await expect(now(page)).toContainText('Ask an Admin of the project');
  await domainIs(help.id, `problems = '[]', problems_read_at = null`);
  await page.reload();
  await expect(now(page)).toContainText(`Let ${help.name} receive mail`);
  await expect(now(page)).toContainText('Whether the mail provider takes its mail is not known yet');
  await expect(page.getByText('Receives mail')).toHaveCount(0);
  // A message that was seen to arrive says it as well.
  const { id } = await mail.support('/addresses', { address: `support@${help.name}`, name: 'Help desk' });
  await sql(`update support_addresses set last_mail_at = now() where id = $1`, [id]);
  await page.reload();
  await expect(page.getByTestId('address-row')).toBeVisible();
  await expect(page.getByTestId('channel-steps')).toHaveCount(0);
  await page.context().close();
});

test('nobody is told to forward a mailbox to an address that does not receive', async ({ page, request }) => {
  const s = await seed(request, 'wait');
  const mail = await harbourMail(request, s, ses, dns);
  const help = mail.name('help');
  const { id: domainId } = await mail.api('/receiving-domains', { connectionId: mail.connectionId, domain: help });
  await mail.api(`/receiving-domains/${domainId}/setup`, { create: true });
  await mail.link(domainId);
  const { id } = await mail.support('/addresses', { address: `support@${help}`, name: 'Help desk' });
  await signIn(page);
  await page.goto(`${at(s)}&open=${id}`);
  const forwarding = page.getByTestId('address-forwarding');
  const waits = async (words: string, missing: string) => {
    await expect(forwarding.getByTestId('forwarding-waits')).toContainText(words);
    await expect(forwarding.getByTestId('forwarding-waits')).toContainText(missing);
    await expect(forwarding.getByRole('link', { name: `Open ${help}` })).toHaveAttribute('href', new RegExp(`open=${domainId}`));
    await expect(forwarding).not.toContainText('opens a conversation in the Inbox');
    await expect(forwarding).not.toContainText('give them this address');
    await expect(forwarding.getByRole('button')).toHaveCount(0);
  };
  await waits('Wait: mail to it does not arrive yet.', `The MX record of ${help} is not found yet`);
  await domainIs(domainId, `state = 'found', found_at = now(), problems = '[{"code": "domain_not_verified", "message": "SES has not verified it"}]', problems_read_at = now()`);
  await page.reload();
  await waits('Wait: mail to it does not arrive yet.', `The mail provider does not take the mail of ${help}`);
  await expect(page.getByTestId('address-test')).toContainText('does not take the mail');
  await expect(page.getByRole('button', { name: 'Send a test' })).toHaveCount(0);
  await domainIs(domainId, `problems = '[]'`);
  await page.reload();
  await expect(forwarding.getByTestId('confirmation-window')).toContainText('opens a conversation in the Inbox');
  await expect(forwarding.getByRole('button', { name: 'Copy the support address' })).toBeVisible();
  // It was right, and is lost: the page of the address says what Channels says.
  await domainIs(domainId, `state = 'lost'`);
  await sql(`insert into email_incidents (id, email_database_id, kind, subject, opened_at, figures) values ($1, $2, 'receiving_domain', $3, now(), '{}')`, [`ein_${randomUUID().slice(0, 12)}`, mail.emailId, `${domainId} record`]);
  await page.reload();
  await waits('Wait: mail to it does not arrive now.', `The MX record of ${help} is not as it was`);
  await expect(page.getByTestId('channel-problems')).toContainText('Mail to a receiving domain that is used here does not arrive.');
});

test('a fault at the provider is named before the record is asked for', async ({ page, request }) => {
  const s = await seed(request, 'fault first');
  const mail = await harbourMail(request, s, ses, dns);
  const help = mail.name('help');
  const { id } = await mail.api('/receiving-domains', { connectionId: mail.connectionId, domain: help });
  await mail.api(`/receiving-domains/${id}/setup`, { create: true });
  await mail.link(id);
  await domainIs(id, `problems = '[{"code": "domain_not_verified", "message": "SES has not verified the domain yet."}]', problems_read_at = now()`);
  await signIn(page);
  await page.goto(at(s));
  await expect(now(page)).toContainText('SES has not verified the domain yet.');
  await expect(now(page)).toContainText('The MX record comes after that');
  await expect(page.getByTestId('dns-record')).toHaveCount(0);
});

for (const [act, search, opens, url, name] of [
  ['unlinking', 'tab=channels&panel=email', 'Unlink', '**/channel', 'Unlink'],
  ['deleting an address', 'tab=channels&panel=email&open=ADDRESS', 'Delete', '**/addresses/*', 'Delete'],
  ['removing a rule', 'tab=channels&panel=forms', 'Remove the rule on Contact form: Every submission opens a conversation.', '**/rules/*', 'Remove'],
  ['lifting a block', 'tab=settings&panel=blocked', 'Lift', '**/blocks/*', 'Lift the block'],
] as const)
  test(`a press and Escape in one breath hide no answer: ${act}`, async ({ page, request }) => {
    const s = await seed(request, 'breath');
    const mail = await harbourMail(request, s, ses, dns);
    const help = await mail.receiving();
    await mail.link(help.id);
    const { id } = await mail.support('/addresses', { address: `support@${help.name}`, name: 'Help desk' });
    const form = (await (await request.post(`/v1/projects/${s.projectId}/feedback-databases`, { data: { name: 'Contact form' } })).json()).id as string;
    await mail.support('/rules', { feedbackDatabaseId: form });
    await mail.support('/blocks', { kind: 'address', value: 'bo@example.org', note: null });
    await signIn(page);
    await page.goto(at(s, search.replace('ADDRESS', id)));
    await page.getByRole('button', { name: opens, exact: true }).click();
    await staysOpen(page, url, 'DELETE', name);
  });

test('a block that is lifted while its answer is lost ends as lifted', async ({ page, request }) => {
  const s = await seed(request, 'lifted');
  await request.post(`${s.base}/blocks`, { data: { kind: 'address', value: 'bo@example.org', note: null } });
  await signIn(page);
  await page.goto(at(s, 'tab=settings&panel=blocked'));
  await page.route('**/blocks/*', loses);
  await page.getByRole('button', { name: 'Lift', exact: true }).click();
  await dialog(page).getByRole('button', { name: 'Lift the block' }).click();
  await expect(page.getByText('Nobody is blocked')).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByText('The block is lifted.')).toBeVisible();
});

/** The question that deletes the project of `s`, answered up to the last press. */
async function askToDelete(page: Page, request: APIRequestContext, s: Seeded) {
  const project = ((await (await request.get(`/v1/projects/${s.projectId}`)).json()).name) as string;
  await signIn(page);
  await page.goto(`/projects/${s.projectId}?tab=settings`);
  await page.getByRole('button', { name: 'Delete project' }).click();
  await dialog(page).getByLabel(/to confirm/).fill(project);
  return `**/v1/projects/${s.projectId}`;
}

test('a deletion of a project without an answer is not said to have failed, and ends as done once it is', async ({ page, request }) => {
  const s = await seed(request, 'unanswered');
  const url = await askToDelete(page, request, s);
  await page.route(url, (route) => (route.request().method() === 'DELETE' ? route.abort() : route.continue()));
  await dialog(page).getByRole('button', { name: 'Delete project' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('No answer came');
  await expect(page.getByText('could not be deleted')).toHaveCount(0);
  await page.unroute(url);
  await page.route(url, (route) => (route.request().method() === 'DELETE' ? loses(route) : route.continue()));
  await dialog(page).getByRole('button', { name: 'Delete project' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByText('Project deleted.')).toBeVisible();
});

test('two presses delete a project once', async ({ page, request }) => {
  const s = await seed(request, 'twice');
  const url = await askToDelete(page, request, s);
  let asked = 0;
  await page.route(url, (route) => (route.request().method() === 'DELETE' ? ((asked += 1), route.continue()) : route.continue()));
  await dialog(page).getByRole('button', { name: 'Delete project' }).evaluate((button: HTMLElement) => (button.click(), button.click()));
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByText('Project deleted.')).toBeVisible();
  expect(asked).toBe(1);
});

test('unlinking names what it ends, and replies that wait are lost only when somebody says so', async ({ page, request }) => {
  const s = await seed(request, 'unlink');
  const mail = await harbourMail(request, s, ses, dns);
  const help = await mail.receiving();
  await mail.link(help.id);
  await mail.support('/addresses', { address: `support@${help.name}`, name: 'Help desk' });
  await signIn(page);
  await page.goto(at(s));
  await page.getByRole('button', { name: 'Unlink', exact: true }).click();
  await expect(dialog(page)).toContainText(`support@${help.name}`);
  await expect(dialog(page)).toContainText('Every conversation stays');
  await expect(dialog(page)).toContainText('Answers to replies already sent still arrive');
  await expect(dialog(page).getByRole('checkbox')).toHaveCount(0);
  // A colleague answers while the question is on screen.
  await waitingReply(request, s, 'ana');
  await dialog(page).getByRole('button', { name: 'Unlink' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('1 reply waits to leave by email');
  await expect(dialog(page).getByRole('alert')).not.toContainText('acceptLosingReplies');
  await expect(dialog(page).getByRole('button', { name: 'Unlink' })).toBeDisabled();
  await page.keyboard.press('Escape');

  // Known from the start, and asked again each time.
  await page.reload();
  await page.getByRole('button', { name: 'Unlink', exact: true }).click();
  await expect(dialog(page)).toContainText('1 reply waits to leave by email');
  await dialog(page).getByRole('checkbox', { name: 'What waits will never be sent. Unlink all the same.' }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Unlink', exact: true }).click();
  await expect(dialog(page).getByRole('button', { name: 'Unlink' })).toBeDisabled();
  await dialog(page).getByRole('checkbox').click();
  // What was accepted was one: with another that waits, it is asked again.
  await waitingReply(request, s, 'bea');
  await expect(dialog(page)).toContainText('2 replies wait to leave by email', { timeout: 40_000 });
  await expect(dialog(page).getByRole('checkbox')).not.toBeChecked();
  await dialog(page).getByRole('checkbox').click();
  // Done, and its answer lost: the page says what is.
  await page.route('**/channel?*', loses);
  await dialog(page).getByRole('button', { name: 'Unlink' }).click();
  await expect(page.getByRole('heading', { name: 'Link an email database' })).toBeFocused();
  await expect(page.getByText('Harbour mail is unlinked.')).toBeVisible();
  expect(await mail.support('/channel')).toEqual({ linked: null, repliesWaiting: 0 });
  expect((await mail.support('/addresses')).addresses).toEqual([]);
});

test('what does not work is on top, with who can put it right; another tab follows', async ({ page, request, browser }) => {
  test.setTimeout(90_000);
  const s = await seed(request, 'faults');
  const mail = await harbourMail(request, s, ses, dns);
  const help = await mail.receiving();
  await mail.link(help.id);
  await mail.support('/addresses', { address: `support@${help.name}`, name: 'Help desk' });
  await sql(`update email_receiving_domains set unknown_mail = 1204 where id = $1`, [help.id]);
  await signIn(page);
  await page.goto(at(s));
  await expect(page.getByTestId('channel-problems')).toHaveCount(0);
  await expect(page.getByTestId('channel-linked')).toContainText('1,204 messages came to it for no address in use, and were deleted unread');
  await sql(`update email_connections set state = 'paused', paused_by = 'person' where id = $1`, [mail.connectionId]);
  await expect(page.getByTestId('channel-problems')).toContainText('no reply leaves by email', { timeout: 40_000 });
  await expect(page.getByTestId('channel-problems').getByRole('link', { name: 'Open its connections' })).toHaveAttribute('href', `/email-databases/${mail.emailId}?tab=delivery&panel=connections`);
  // An Admin of the support database who is nothing in the email database is told whom to ask, and is offered nothing that would be refused.
  const other = await memberPage(browser, request, s, 'admin');
  const refused = refusals(other);
  await other.goto(at(s));
  await expect(other.getByTestId('channel-problems')).toContainText('Ask an Admin of the project');
  await expect(other.getByTestId('channel-problems').getByRole('link')).toHaveCount(0);
  await expect(other.getByRole('heading', { name: 'Linked to an email database' })).toBeVisible();
  await expect(other.getByRole('button', { name: 'Change' })).toHaveCount(0);
  await expect(other.getByRole('button', { name: 'Unlink', exact: true })).toBeVisible();
  await expect(other.getByRole('button', { name: 'Add an address' })).toBeVisible();
  expect(refused.filter((one) => !one.startsWith(`GET /v1/projects/${s.projectId}`))).toEqual([]);
  // Unlinked there: here, nothing goes on speaking of it.
  await request.delete(`${s.base}/channel`);
  await expect(page.getByRole('heading', { name: 'Link an email database' })).toBeVisible({ timeout: 40_000 });
  // Not a member of the project, they cannot see what there is to link.
  await other.reload();
  await expect(other.getByText('Ask an Admin of the project to link one')).toBeVisible();
  await other.context().close();
});

test('an Admin of support who only reads the email database is given the names of its Admins', async ({ browser, request }) => {
  const s = await seed(request, 'names');
  const mail = await harbourMail(request, s, ses, dns);
  await mail.receiving();
  const page = await memberPage(browser, request, s, 'admin', 'Bo');
  const me = (await (await request.get(`${s.base}/members`)).json()).find(({ displayName }: { displayName: string }) => displayName === 'Bo').userId as string;
  const { token } = await (await request.post(`/v1/projects/${s.projectId}/invitations`, { data: { role: 'viewer' } })).json();
  expect((await page.request.post(`/v1/invitations/${token}/redeem`, { data: {} })).status()).toBe(200);
  expect(me).toBeTruthy();
  const refused = refusals(page);
  await page.goto(at(s));
  await expect(page.getByTestId('channel-link')).toContainText('An Admin of both databases links them');
  await expect(page.getByTestId('channel-link')).toContainText('Harbour mail: Operator');
  await expect(page.getByRole('button', { name: 'Link', exact: true })).toHaveCount(0);
  expect(refused).toEqual([]);
  await page.context().close();
});

test('a Viewer reads all of it and a Creator tests, and neither sees a button that would be refused', async ({ browser, request }) => {
  const s = await seed(request, 'readers');
  const mail = await harbourMail(request, s, ses, dns);
  const help = await mail.receiving();
  for (const role of ['viewer', 'creator'] as const) {
    const page = await memberPage(browser, request, s, role);
    const refused = refusals(page);
    await request.delete(`${s.base}/channel`);
    await page.goto(at(s));
    await expect(page.getByText('An Admin of both databases links them')).toBeVisible();
    await mail.link(help.id);
    const { id } = await mail.support('/addresses', { address: `support@${help.name}`, name: 'Help desk' });
    await page.reload();
    await expect(page.getByTestId('address-row').getByRole('link', { name: `support@${help.name}` })).toBeVisible();
    await expect(page.getByRole('button', { name: /Add an address|Unlink|Change|Link/ })).toHaveCount(0);
    await page.goto(`${at(s)}&open=${id}`);
    await expect(page.getByTestId('address-forwarding')).toContainText('Forward');
    await expect(page.getByRole('button', { name: 'Send a test' })).toHaveCount(role === 'creator' ? 1 : 0);
    await expect(page.getByRole('button', { name: /Delete|Save|Set up forwarding/ })).toHaveCount(0);

    await page.goto(at(s, 'tab=settings&panel=replies'));
    await expect(page.getByRole('textbox', { name: 'Your signature' })).toHaveCount(role === 'creator' ? 1 : 0);
    await expect(page.getByRole('textbox', { name: 'Common signature' })).toBeDisabled();
    await expect(page.getByLabel('Minutes before a reply is emailed')).toBeDisabled();
    await expect(page.getByRole('switch', { name: 'Send an acknowledgement' })).toBeDisabled();
    await page.goto(at(s, 'tab=settings&panel=blocked'));
    await expect(page.getByText('Nobody is blocked')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Block an address or a domain' })).toHaveCount(role === 'creator' ? 1 : 0);
    expect(refused.filter((one) => !one.startsWith('GET /v1/projects/')), role).toEqual([]);
    await page.context().close();
  }
});

test('the test connection is never said to work', async ({ page, request }) => {
  const s = await seed(request, 'pretend');
  const emailId = (await (await request.post(`/v1/projects/${s.projectId}/email-databases`, { data: { name: 'Trial mail' } })).json()).id as string;
  const get = async (path: string) => (await request.get(`/v1/email-databases/${emailId}${path}`)).json();
  const connectionId = (await get('/connections')).connections[0].id as string;
  const name = `try-${emailId.slice(-6)}.example.com`;
  const { id } = await (await request.post(`/v1/email-databases/${emailId}/receiving-domains`, { data: { connectionId, domain: name } })).json();
  await request.put(`${s.base}/channel`, { data: { emailDatabaseId: emailId, senderId: (await get('/senders')).senders[0].id, receivingDomainId: id } });
  const address = (await (await request.post(`${s.base}/addresses`, { data: { address: `support@${name}`, name: 'Trial' } })).json()).id as string;
  await signIn(page);
  await page.goto(at(s));
  await expect(page.getByTestId('channel-trial')).toContainText('delivers nothing');
  await expect(page.getByTestId('address-row')).toContainText('Cannot be tested through the test connection');
  await page.goto(`${at(s)}&open=${address}`);
  await expect(page.getByTestId('address-test')).toContainText('cannot come back');
  await expect(page.getByRole('button', { name: 'Send a test' })).toHaveCount(0);
});

test('a receiving domain on the test connection is never said to receive, though replies leave through a provider', async ({ page, request }) => {
  const s = await seed(request, 'half');
  const mail = await harbourMail(request, s, ses, dns);
  const trial = (await mail.api('/connections')).connections.find(({ test: isTest }: { test: boolean }) => isTest).id as string;
  const name = mail.name('trial');
  const { id } = await mail.api('/receiving-domains', { connectionId: trial, domain: name });
  await signIn(page);
  await page.goto(at(s));
  await expect(page.getByTestId('channel-link').getByLabel('Answers come to').locator('option:checked')).toHaveText(`${name}, for tests`);
  await mail.link(id);
  const { id: address } = await mail.support('/addresses', { address: `support@${name}`, name: 'Trial' });
  await page.reload();
  await expect(now(page)).toContainText(`Let ${name} receive mail`);
  await expect(now(page)).toContainText('on the test connection, which receives nothing from people');
  await expect(now(page).getByRole('link', { name: 'Add a receiving domain' })).toHaveAttribute('href', `/email-databases/${mail.emailId}?tab=delivery&panel=domains&open=new-receiving-domain`);
  await expect(page.getByTestId('channel-trial')).toHaveCount(0);
  await expect(page.getByText('Receives mail')).toHaveCount(0);
  await expect(page.getByTestId('dns-record')).toHaveCount(0);
  await expect(page.getByTestId('address-row')).toContainText('For tests');
  await page.goto(`${at(s)}&open=${address}`);
  await expect(page.getByTestId('forwarding-waits')).toContainText('Wait: mail to it does not arrive yet.');
  await expect(page.getByTestId('forwarding-waits')).toContainText('test connection');
  await expect(page.getByTestId('confirmation-window')).toHaveCount(0);
  await expect(page.getByTestId('address-test')).toContainText('on the test connection');
  await expect(page.getByRole('button', { name: 'Send a test' })).toHaveCount(0);
});

test('what Inlet cannot tell of a provider hides neither the record nor the test, and calls no mail lost', async ({ page, request }) => {
  const s = await seed(request, 'doubt');
  const mail = await harbourMail(request, s, ses, dns);
  const help = await mail.receiving();
  await mail.link(help.id);
  const { id } = await mail.support('/addresses', { address: `support@${help.name}`, name: 'Help desk' });
  const doubt = `problems = '[{"code": "receipt_rule_stopped", "message": "Another rule comes first."}]', problems_read_at = now()`;
  await domainIs(help.id, `state = 'pending', mx_found = '[]', ${doubt}`);
  await signIn(page);
  await page.goto(at(s));
  await expect(page.getByTestId('dns-record')).toBeVisible();
  await expect(now(page)).toContainText('Create its MX record');
  await domainIs(help.id, `state = 'found', ${doubt}`);
  await page.reload();
  await expect(now(page)).toContainText('Whether the mail provider takes its mail is not known');
  await expect(now(page)).toContainText('Another rule comes first.');
  await page.goto(`${at(s)}&open=${id}`);
  await expect(page.getByTestId('forwarding-waits')).toContainText('it is not known yet whether mail to it arrives');
  await expect(page.getByRole('button', { name: 'Send a test' })).toBeVisible();
  // Mail arrives there every day.
  await sql(`update support_addresses set last_mail_at = now() where id = $1`, [id]);
  await page.reload();
  await expect(page.getByTestId('confirmation-window')).toContainText('opens a conversation in the Inbox');
  // An open problem says more than an old message, for as long as it is open.
  await sql(`insert into email_incidents (id, email_database_id, kind, subject, opened_at, figures) values ($1, $2, 'receiving_domain', $3, now(), '{}')`, [`ein_${randomUUID().slice(0, 12)}`, mail.emailId, `${help.id} record`]);
  await page.reload();
  await expect(page.getByTestId('forwarding-waits')).toContainText('it is not known yet whether mail to it arrives');
  await page.goto(at(s));
  await expect(now(page)).toContainText(`Let ${help.name} receive mail`);
});

test('mail that cannot be read on one connection says nothing of an address on another', async ({ page, request }) => {
  const s = await seed(request, 'other');
  const mail = await harbourMail(request, s, ses, dns);
  const help = await mail.receiving();
  await mail.link(help.id);
  const trial = (await mail.api('/connections')).connections.find(({ test: isTest }: { test: boolean }) => isTest).id as string;
  await mail.api('/receiving-domains', { connectionId: trial, domain: mail.name('trial') });
  const { id } = await mail.support('/addresses', { address: `support@${help.name}`, name: 'Help desk' });
  await mail.support('/addresses', { address: `support@${mail.name('trial')}`, name: 'Trial' });
  // Not `reading`: the server closes that one as soon as the connection answers it.
  await sql(`insert into email_incidents (id, email_database_id, kind, subject, opened_at, figures) values ($1, $2, 'receiving', $3, now(), '{"code": "mail_unreadable"}')`, [`ein_${randomUUID().slice(0, 12)}`, mail.emailId, `${trial} lost`]);
  await signIn(page);
  await page.goto(`${at(s)}&open=${id}`);
  await expect(page.getByTestId('channel-problems')).toContainText('cannot be read at the mail provider');
  await expect(page.getByTestId('confirmation-window')).toContainText('opens a conversation in the Inbox');
});

test('a support or an email database whose deletion had no answer is not said to be there', async ({ page, request }) => {
  const s = await seed(request, 'silence');
  const mail = await harbourMail(request, s, ses, dns);
  await signIn(page);
  for (const [path, url, name] of [[`/email-databases/${mail.emailId}`, `**/v1/email-databases/${mail.emailId}`, 'Harbour mail'], [`/support-databases/${s.databaseId}`, `**/v1/support-databases/${s.databaseId}`, 'Mobile support']] as const) {
    await page.goto(`${path}?tab=settings&panel=general`);
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await dialog(page).getByLabel(/to confirm/).fill(name);
    await page.route(url, (route) => (route.request().method() === 'DELETE' ? route.abort() : route.continue()));
    await dialog(page).getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(dialog(page).getByRole('alert')).toContainText('No answer came, so it may be deleted already');
    await page.unroute(url);
    await page.route(url, (route) => (route.request().method() === 'DELETE' ? loses(route) : route.continue()));
    await dialog(page).getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${s.projectId}$`));
  }
});

test('signatures, the delay, and an acknowledgement in the languages of the people who write', async ({ page, request }) => {
  const s = await seed(request, 'signed');
  await signIn(page);
  await page.goto(at(s, 'tab=settings&panel=replies'));
  const read = async () => (await request.get(s.base)).json();

  // Nothing leaves by email here yet, and neither pretends.
  for (const card of ['own-signature', 'common-signature', 'email-delay']) await expect(page.getByTestId(card)).toContainText('Nothing is linked to email yet');
  await page.getByRole('textbox', { name: 'Your signature' }).fill('Léa\n**Harbour**');
  await page.getByRole('button', { name: 'Save your signature' }).click();
  await expect(page.getByText('Your signature is saved.')).toBeVisible();
  expect((await (await request.get(`${s.base}/members/me`)).json()).signature).toBe('Léa\n**Harbour**');
  await expect(page.getByText('The common signature stands in its place.')).toHaveCount(0);

  // What is typed is kept when the save fails.
  await page.getByRole('textbox', { name: 'Common signature' }).fill('The Harbour team');
  await page.route(`**${s.base}`, (route) => (route.request().method() === 'PATCH' ? route.abort() : route.continue()));
  await page.getByRole('button', { name: 'Save the common signature' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Common signature' })).toHaveValue('The Harbour team');
  await page.unroute(`**${s.base}`);
  await page.getByRole('button', { name: 'Save the common signature' }).click();
  await expect(page.getByText('The common signature is saved.')).toBeVisible();
  await expect(page.getByText('The common signature stands in its place.')).toBeVisible();

  await page.getByLabel('Minutes before a reply is emailed').fill('45');
  await page.getByRole('button', { name: 'Save the delay' }).click();
  await expect(page.getByText('The delay is saved.')).toBeVisible();

  // On without a text in the default language, nobody would be sent anything: it is asked for before it is refused.
  const card = page.getByTestId('acknowledgement');
  await expect(card).toContainText('once a day');
  await card.getByRole('switch', { name: 'Send an acknowledgement' }).click();
  await expect(card.getByRole('button', { name: 'Save the acknowledgement' })).toBeDisabled();
  await card.getByLabel('Text in English').fill('We have your message.');
  await card.getByLabel('Another language').fill('fr');
  await card.getByRole('button', { name: 'Add the language' }).click();
  await expect(card).toContainText('Write the text in French, or remove it.');
  await card.getByLabel('Text in French').fill('Nous avons votre message.');
  await card.getByRole('button', { name: 'Save the acknowledgement' }).click();
  await expect(page.getByText('The acknowledgement is saved.')).toBeVisible();
  expect(await read()).toMatchObject({ commonSignature: 'The Harbour team', emailDelayMinutes: 45, acknowledges: true, acknowledgements: { en: 'We have your message.', fr: 'Nous avons votre message.' } });
  // Nothing leaves by email here yet, and the card does not pretend.
  await expect(card).toContainText('Nothing is linked to email yet');

  // Another tab wrote in French meanwhile: only the language changed here is replaced.
  await request.patch(s.base, { data: { acknowledgements: { en: 'We have your message.', fr: 'Bien reçu.' } } });
  await card.getByLabel('Text in English').fill('Your message is here.');
  await card.getByRole('button', { name: 'Save the acknowledgement' }).click();
  await expect.poll(async () => (await read()).acknowledgements).toEqual({ en: 'Your message is here.', fr: 'Bien reçu.' });

  // The default language needs its text: the refusal says where to write it.
  await page.goto(at(s, 'tab=settings&panel=general'));
  await page.getByLabel('Default language').fill('de');
  await page.getByRole('button', { name: 'Save what people see' }).click();
  await expect(page.getByRole('alert')).toContainText('Write the acknowledgement in de');
  await expect(page.getByRole('link', { name: 'Settings, Replies' })).toBeVisible();
});

test('an address or a domain is blocked by a member, and a public mailbox domain is not', async ({ page, request }) => {
  const s = await seed(request, 'blocks');
  await signIn(page);
  await page.goto(at(s, 'tab=settings&panel=blocked'));
  const open = page.getByRole('button', { name: 'Block an address or a domain' });
  await open.click();
  await dialog(page).getByRole('radio', { name: 'A domain' }).click();
  await dialog(page).getByRole('textbox', { name: 'Domain' }).fill('gmail.com');
  await dialog(page).getByRole('button', { name: 'Block', exact: true }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('Block the address, and not the domain');
  await dialog(page).getByRole('textbox', { name: 'Domain' }).fill('@Spam.Example');
  await dialog(page).getByLabel('Note').fill('Casino');
  await dialog(page).getByRole('button', { name: 'Block', exact: true }).dblclick();
  await expect(page.getByRole('row').filter({ hasText: 'spam.example' })).toContainText('Casino');
  await expect(open).toBeFocused();
  await expect(page.getByText('goes to Filtered')).toBeVisible();
  // Lost, and done: the list says so.
  await page.route('**/blocks', (route) => (route.request().method() === 'POST' ? loses(route) : route.continue()));
  await open.click();
  await dialog(page).getByRole('textbox', { name: 'Address' }).fill('bo@example.org');
  await dialog(page).getByRole('button', { name: 'Block', exact: true }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('No answer came');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('row').filter({ hasText: 'bo@example.org' })).toBeVisible();
  await page.getByRole('row').filter({ hasText: 'bo@example.org' }).getByRole('button', { name: 'Lift' }).click();
  await expect(dialog(page)).toContainText('no longer goes to Filtered for it');
});

test('deleting an email database or a project says which replies would be lost', async ({ page, request }) => {
  const s = await seed(request, 'losing');
  const mail = await harbourMail(request, s, ses, dns);
  const help = await mail.receiving();
  await mail.link(help.id);
  await mail.support('/addresses', { address: `support@${help.name}`, name: 'Help desk' });
  await waitingReply(request, s, 'ana');
  await signIn(page);

  await page.goto(at(s, 'tab=settings&panel=general'));
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(dialog(page)).toContainText(`support@${help.name}`);
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();

  await page.goto(`/projects/${s.projectId}?tab=settings`);
  await page.getByRole('button', { name: 'Delete project' }).click();
  const project = ((await (await request.get(`/v1/projects/${s.projectId}`)).json()).name) as string;
  await dialog(page).getByLabel(/to confirm/).fill(project);
  await dialog(page).getByRole('button', { name: 'Delete project' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('1 reply waits to leave by email');
  await expect(dialog(page).getByRole('checkbox', { name: 'What waits will never be sent. Delete all the same.' })).not.toBeChecked();
  await expect(dialog(page).getByRole('button', { name: 'Delete project' })).toBeDisabled();
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();

  await page.goto(`/email-databases/${mail.emailId}?tab=settings&panel=general`);
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(dialog(page)).toContainText('1 support database is linked to it');
  await expect(dialog(page)).toContainText('1 reply waits to leave by email');
  await dialog(page).getByLabel(/to confirm/).fill('Harbour mail');
  await expect(dialog(page).getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();
  await dialog(page).getByRole('checkbox').click();
  await dialog(page).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${s.projectId}$`));
  expect((await mail.support('/channel')).linked).toBeNull();
});

/** Somebody signed in at a second server, on the same data. */
async function signedIn(browser: Browser, origin: string) {
  const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } });
  await context.request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  return context;
}

test('restored from a backup: nothing leaves, an Admin releases it, and a person decides of each reply', async ({ request, browser }) => {
  test.setTimeout(120_000);
  const s = await seed(request, 'restored');
  const mail = await harbourMail(request, s, ses, dns);
  const help = await mail.receiving();
  await mail.link(help.id);
  const address = (await mail.support('/addresses', { address: `support@${help.name}`, name: 'Help desk' })).id as string;
  const conversation = await waitingReply(request, s, 'ana');
  const port = E2E.linkDomainPort + 60;
  const origin = `http://127.0.0.1:${port}`;
  const label = `support-${randomUUID().slice(0, 8)}`;
  const server = spawn('node', ['--import', './e2e/server-fakes.mjs', 'apps/api/dist/server.js'], { env: { ...process.env, ...serverEnv(), INLET_PORT: String(port), INLET_PUBLIC_URL: origin, INLET_EMAIL_HOLD: label }, stdio: 'ignore' });
  try {
    await expect.poll(async () => (await fetch(`${origin}/v1/health`).catch(() => null))?.status, { timeout: 40_000 }).toBe(200);
    const { token } = await (await request.post(`${s.base}/invitations`, { data: { role: 'viewer' } })).json();
    const guest = await browser.newContext({ baseURL: origin });
    await guest.request.post(`/v1/invitations/${token}/redeem`, { data: { email: `held-${Date.now()}@example.com`, password: 'a-long-enough-password' } });
    const viewer = await guest.newPage();
    await viewer.goto(at(s));
    await expect(viewer.getByTestId('support-hold')).toContainText('Only an Admin can release it.');
    await expect(viewer.getByRole('button', { name: 'Release it' })).toHaveCount(0);
    await expect(viewer.getByTestId('support-undecided')).toContainText('A Creator or an Admin decides');
    await expect(viewer.getByTestId('support-undecided')).not.toContainText('press Send again');
    await guest.close();

    const context = await signedIn(browser, origin);
    const page = await context.newPage();
    const banner = page.getByTestId('support-hold');
    for (const [width, search, theme] of [[390, 'tab=inbox', 'dark'], [1440, 'tab=inbox', 'light'], [390, 'tab=channels&panel=email', 'light'], [1440, 'tab=settings', 'dark']] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(at(s, search));
      await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
      await page.reload();
      await expect(banner.getByRole('heading', { name: 'Nothing leaves: this support database was restored from a backup' })).toBeVisible();
      await expect(banner).toContainText('1 reply');
      await page.waitForLoadState('networkidle');
      expect(await page.evaluate(unreadable), `${theme} ${width} ${search}`).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`hold-${width}-${theme}-${search.replace(/\W+/g, '-')}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    // A test would be refused, so it is not offered.
    await page.goto(`${at(s)}&open=${address}`);
    await expect(page.getByTestId('address-test')).toContainText('restored from a backup');
    await expect(page.getByRole('button', { name: 'Send a test' })).toHaveCount(0);
    await expect(banner).toContainText('Harbour mail is held too');
    await banner.getByRole('button', { name: 'Release it' }).click();
    await expect(dialog(page)).toContainText('1 reply that waited in the backup is not sent by this');
    await dialog(page).getByLabel(/to confirm/).fill(label);
    await staysOpen(page, '**/hold/release', 'POST', 'Release it');
    await banner.getByRole('button', { name: 'Release it' }).click();
    await dialog(page).getByLabel(/to confirm/).fill(label);
    // Done, and its answer lost.
    await page.route('**/hold/release', loses);
    await dialog(page).getByRole('button', { name: 'Release it' }).click();
    await expect(page.getByText('Released. Replies leave once')).toBeVisible();
    // Released, and not over: nobody knows whether that reply left.
    const asked = page.getByTestId('support-undecided');
    await expect(asked.getByRole('heading', { name: 'Had it left? 1 reply that the backup brought back' })).toBeFocused();
    await expect(asked).toContainText('Send again');
    await expect(asked).toContainText('solve the conversation');
    await expect(asked).toContainText('may be missing');
    await expect(asked).toContainText('Harbour mail is still held');
    await asked.getByRole('link', { name: `Conversation ${conversation.number}` }).click();
    await expect(page).toHaveURL(new RegExp(`conversation=${conversation.id}`));
    expect((await context.request.patch(`${s.base}/conversations/${conversation.id}`, { data: { state: 'solved' } })).ok()).toBe(true);
    await page.goto(at(s));
    await expect(page.getByTestId('channel-linked')).toBeVisible();
    await expect(asked).toHaveCount(0);
    // Only the email database is held now. It is released elsewhere, and the page hears of it.
    await page.goto(`${at(s)}&open=${address}`);
    await expect(page.getByTestId('address-test')).toContainText('The email database it is linked to was restored from a backup');
    // Refused while the list of the provider is being read.
    await expect.poll(async () => (await context.request.post(`/v1/email-databases/${mail.emailId}/hold/release`, { data: { label } })).status(), { timeout: 25_000 }).toBe(200);
    await expect(page.getByRole('button', { name: 'Send a test' })).toBeVisible({ timeout: 25_000 });
    await context.close();
  } finally {
    if (server.exitCode === null) await new Promise((resolve) => (server.once('exit', resolve), server.kill('SIGTERM')));
  }
});

test('with the keyboard alone, and read by everybody: each screen at both widths in both themes', async ({ page, request }) => {
  test.setTimeout(180_000);
  const s = await seed(request, 'screens');
  const mail = await harbourMail(request, s, ses, dns);
  await signIn(page);
  const look = async (name: string, search: string, ready: string) => {
    for (const [width, theme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(at(s, search));
      await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
      await page.reload();
      await expect(page.getByTestId(ready).first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      expect(await page.evaluate(unreadable), `${name} ${theme} ${width}`).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`${name}-${width}-${theme}.png`), fullPage: true });
    }
  };
  const email = 'tab=channels&panel=email';
  await look('1-link-no-domain', email, 'channel-link');
  const help = mail.name('help');
  const { id } = await mail.api('/receiving-domains', { connectionId: mail.connectionId, domain: help });
  await look('2-link', email, 'channel-link');
  await mail.link(id);
  await look('3-provider-first', email, 'channel-steps');
  await mail.api(`/receiving-domains/${id}/setup`, { create: true });
  await look('4-record', email, 'dns-record');
  dns.set(help, { MX: [MX] });
  await page.waitForTimeout(5_100);
  await mail.api(`/receiving-domains/${id}/check`, {});
  await look('5-no-address', email, 'channel-steps');
  await request.post(`${s.base}/tags`, { data: { name: 'Billing' } });
  const first = (await mail.support('/addresses', { address: `support@${help}`, name: 'Help desk' })).id as string;
  await mail.support('/addresses', { address: `billing@${help}`, name: 'Invoices' });
  await look('6-address', `${email}&open=${first}`, 'address-page');
  await sql(`update support_addresses set test_token = 'x', test_sent_at = now() - interval '6 minutes', forwarding_opened_at = now() - interval '2 days' where id = $1`, [first]);
  await look('7-not-back', `${email}&open=${first}`, 'address-page');
  await sql(`update support_addresses set test_received_at = test_sent_at + interval '14 seconds', test_back_at = test_sent_at + interval '14 seconds', last_mail_at = now() - interval '1 minute' where id = $1`, [first]);
  await look('8-works', email, 'address-row');
  await sql(`insert into email_incidents (id, email_database_id, kind, subject, opened_at, figures) values ($1, $2, 'receiving_domain', $3, now(), '{}')`, [`ein_${randomUUID().slice(0, 12)}`, mail.emailId, `${id} lost`]);
  await sql(`update email_connections set state = 'paused', paused_by = 'person' where id = $1`, [mail.connectionId]);
  await look('9-faults', email, 'channel-problems');
  // What fails is not said to work further down.
  await expect(page.getByText('Receives mail', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Its mail may not arrive')).toBeVisible();
  await domainIs(id, `state = 'lost'`);
  await look('9-lost', email, 'channel-problems');
  await look('9-lost-address', `${email}&open=${first}`, 'forwarding-waits');
  await request.patch(s.base, { data: { commonSignature: 'The Harbour team', acknowledges: true, acknowledgements: { en: 'We have your message, and answer within a day.', fr: 'Nous avons votre message.' } } });
  await look('10-replies', 'tab=settings&panel=replies', 'acknowledgement');
  await request.post(`${s.base}/blocks`, { data: { kind: 'domain', value: 'spam.example', note: 'Casino' } });
  await look('11-blocked', 'tab=settings&panel=blocked', 'blocks');

  // The keyboard, from the tabs to a new address.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(at(s));
  const add = page.getByRole('button', { name: 'Add an address' });
  await add.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.type('sales');
  await page.keyboard.press('Tab');
  await expect(dialog(page).getByLabel('On')).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Sales');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: `sales@${help}`, level: 2 })).toBeFocused();
});
