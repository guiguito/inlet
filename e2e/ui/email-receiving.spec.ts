import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from '@playwright/test';
import { Client } from 'pg';
import { FakeDns } from '../../apps/api/test/setup/fake-dns';
import { domainOf, FakeResend, FULL_KEY } from '../../apps/api/test/setup/fake-resend';
import { FakeSes, REGION } from '../../apps/api/test/setup/fake-ses';
import { E2E } from '../env';
import { signIn, unreadable } from './support-helpers';

/**
 * Receiving domains in the browser (EM-247, EM-289, EM-297): from nothing to mail that arrives, through the real server, with local
 * fakes of the providers and of the DNS. The last test leaves a picture of each screen in the output directory.
 */

const CREDENTIAL = { accessKeyId: 'AKIAE2ETEST000000001', secretAccessKey: 'e2eSecretOfNobody0123456789abcdefghijkl' };
const MX = `inbound-smtp.${REGION}.amazonaws.com`;

let ses: FakeSes;
const resend = new FakeResend();
const dns = new FakeDns();
test.beforeAll(async () => void (await Promise.all([resend.start(E2E.resendPort), dns.start(E2E.dnsPort)])));
test.afterAll(async () => void (await Promise.all([resend.stop(), dns.stop()])));
test.beforeEach(async () => {
  ses = await new FakeSes().open(E2E.sesPort);
  ses.identities.set('example.com', ses.identities.get('mail.example.com')!);
  dns.zone.clear();
  dns.set('example.com', { SOA: true });
  resend.domains = [];
});
test.afterEach(() => ses.close());
test.use({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });

type Json = Record<string, any>;
type Seeded = Awaited<ReturnType<typeof seed>>;
async function seed(request: APIRequestContext) {
  await request.post('/v1/auth/sign-in', { data: { email: E2E.adminEmail, password: E2E.adminPassword } });
  const projectId = (await (await request.post('/v1/projects', { data: { name: `Receiving ${Date.now()}` } })).json()).id as string;
  const databaseId = (await (await request.post(`/v1/projects/${projectId}/email-databases`, { data: { name: 'Harbour mail' } })).json()).id as string;
  const api = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<Json> => {
    const response = await request.fetch(`/v1/email-databases/${databaseId}${path}`, { method, ...(body === undefined ? {} : { data: body }) });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.json();
  };
  const connect = async (region: string = REGION, name = 'Amazon SES') => (await api('/connections', { name, provider: 'ses', settings: { region, ...CREDENTIAL } })).id as string;
  // A name has one owner in the deployment, and every test runs on the same one.
  const name = (label: string) => `${label}-${databaseId.slice(-6)}.example.com`;
  return { projectId, databaseId, api, connect, name, at: (search: string) => `/email-databases/${databaseId}?tab=delivery&panel=${search}` };
}

async function query(text: string, values: unknown[]) {
  const db = new Client({ connectionString: `postgresql://inlet:inlet@127.0.0.1:5433/${E2E.database}` });
  await db.connect();
  await db.query(text, values).finally(() => db.end());
}

async function as(browser: Browser, request: APIRequestContext, s: Seeded, role: 'viewer' | 'creator'): Promise<Page> {
  const { token } = await (await request.post(`/v1/email-databases/${s.databaseId}/invitations`, { data: { role } })).json();
  const context = await browser.newContext({ baseURL: E2E.baseUrl });
  expect((await context.request.post(`/v1/invitations/${token}/redeem`, { data: { email: `${role}-${randomUUID()}@example.com`, password: 'a-long-enough-password' } })).status()).toBe(200);
  return context.newPage();
}

/** One that receives: its record is there, and it was set up. */
async function receiving(s: Seeded, connectionId: string, name: string): Promise<string> {
  dns.set(name, { MX: [MX] });
  const { id } = await s.api('/receiving-domains', { connectionId, domain: name });
  expect((await s.api(`/receiving-domains/${id}/setup`, { create: true })).domain).toMatchObject({ state: 'found', problems: [] });
  return id;
}

const copied = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

test('an Admin is warned that the domain has mail, takes the subdomain, sets it up, copies its MX record and sees it found', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request);
  await s.connect();
  const [busy, help] = [s.name('shop'), `help.${s.name('shop')}`];
  dns.set(busy, { MX: ['10 mx1.mailboxes.example', '20 mx2.mailboxes.example'] });
  await signIn(page);
  await page.goto(s.at('domains'));
  const card = page.getByTestId('receiving-domains');
  await expect(card).toContainText('No mail arrives here yet');
  await card.getByRole('link', { name: 'Add a receiving domain' }).click();
  await expect(page.getByRole('heading', { name: 'Add a receiving domain' })).toBeFocused();
  // One that receives is chosen, and not the test connection.
  await expect(page.getByLabel('Connection').locator('option:checked')).toHaveText('Amazon SES');
  await page.getByLabel('Domain', { exact: true }).fill('not a domain');
  await page.getByRole('button', { name: 'Add the domain' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByLabel('Domain', { exact: true }).fill(busy);
  await page.getByRole('button', { name: 'Add the domain' }).click();

  // The warning stands before the record that would take the mail away.
  const one = page.getByTestId('receiving-page');
  await expect(one.getByRole('note').first()).toContainText(`${busy} has mail already, at mx1.mailboxes.example and mx2.mailboxes.example.`);
  await expect(one.getByRole('note').first()).toContainText('would receive nothing more in it');
  await expect(one.getByText('10 mx1.mailboxes.example')).toBeVisible();
  await one.getByRole('button', { name: `Use ${help} instead` }).click();
  await expect(one.getByRole('heading', { name: help, level: 2 })).toBeFocused();
  await expect(one.getByText('has mail already')).toHaveCount(0);
  expect((await s.api('/receiving-domains')).domains.map(({ name }: Json) => name)).toEqual([help]);

  // First the provider: what it will make is named before anything is.
  await expect(one.getByText('Not set up yet', { exact: true })).toBeVisible();
  await expect(one.getByText('Set up receiving again')).toHaveCount(0);
  const setUp = one.getByTestId('receiving-set-up');
  await expect(setUp.getByRole('heading', { name: 'First, have Amazon SES take its mail' })).toBeVisible();
  await expect(setUp.getByRole('listitem').filter({ hasText: 'S3 bucket' })).toContainText('inlet-ecn-');
  expect(ses.buckets.size).toBe(0);
  await setUp.getByRole('button', { name: 'Set up receiving' }).click();
  await expect(setUp.getByRole('heading', { name: 'Amazon SES takes its mail' })).toBeFocused({ timeout: 20_000 });
  await expect(setUp).toContainText('and nothing is missing');
  expect(ses.brings(help)).toBe(true);

  // Then the record, each part with its button.
  await expect(one.getByText('Waiting for its MX record', { exact: true })).toBeVisible();
  const record = one.getByTestId('dns-record');
  await expect(record).toContainText('priority 10');
  await expect(one.getByTestId('receiving-record')).toContainText('Open the DNS records of example.com there');
  await record.getByRole('button', { name: 'Copy the value of the record MX' }).click();
  expect(await copied(page)).toBe(MX);
  await record.getByRole('button', { name: 'Copy the whole name of the record MX' }).click();
  expect(await copied(page)).toBe(help);
  await record.getByRole('button', { name: 'Copy the short name of the record MX' }).click();
  expect(await copied(page)).toBe(help.replace('.example.com', ''));

  // Beside another, half of the mail goes elsewhere: found, and not right.
  await page.waitForTimeout(5_100);
  dns.set(help, { MX: [MX, '10 old.example'] });
  await one.getByRole('button', { name: 'Check now' }).click();
  await expect(one.getByTestId('receiving-record')).toContainText('mail goes to old.example as well');
  await expect(one.getByText('would replace that')).toHaveCount(0);

  // Nobody presses anything on this page: the check is made elsewhere, as the worker's is.
  dns.set(help, { MX: [MX] });
  await page.waitForTimeout(5_100);
  await s.api(`/receiving-domains/${new URL(page.url()).searchParams.get('open')}/check`, {});
  await expect(one.getByText('Receives mail', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(one.getByRole('status').filter({ hasText: `${help}: Receives mail.` })).toBeAttached();
  await expect(one.getByRole('heading', { name: 'Its MX record is in place' })).toBeVisible();
  await expect(one.getByTestId('received')).toContainText('None yet');

  await page.getByRole('button', { name: 'Domains and senders' }).click();
  await expect(card.getByTestId('receiving-row')).toContainText('Receives mail');
  // Back from what the list opened, the keyboard goes on from its line.
  await card.getByRole('link', { name: help }).click();
  await expect(one.getByRole('heading', { name: help, level: 2 })).toBeFocused();
  await page.getByRole('button', { name: 'Domains and senders' }).click();
  await expect(card.getByRole('link', { name: help })).toBeFocused();
});

test('without the permission: the refusal, the template, its two outputs in the settings, and it is right', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request);
  const connectionId = await s.connect();
  const name = s.name('help');
  const { id } = await s.api('/receiving-domains', { connectionId, domain: name });
  await signIn(page);
  await page.goto(s.at(`domains&open=${id}`));
  const setUp = page.getByTestId('receiving-set-up');
  ses.denied.add('SNS:CreateTopic');
  await setUp.getByRole('button', { name: 'Set up receiving' }).click();
  await expect(setUp.getByRole('alert')).toContainText('The provider refused');
  await expect(setUp).toContainText('use the template below');
  await setUp.getByText('Create them yourself, with a template').click();
  await setUp.getByRole('button', { name: 'Copy the template' }).click();
  expect(Object.values(JSON.parse(await copied(page)).Resources as Json).map(({ Type }) => Type)).toContain('AWS::SES::ReceiptRule');
  await expect(setUp).toContainText('MailQueueAddress and MailBucket');
  const bucket = await setUp.getByRole('listitem').filter({ hasText: /^S3 bucket/ }).locator('code').innerText();

  // What the stack makes, and what a person then copies.
  const queue = `inlet-${connectionId}-mail`;
  const actual = bucket.replace(/\(.*\)/, ses.arn('sns', '').split(':')[4]!);
  ses.withMail(queue, actual, name);
  await setUp.getByRole('link', { name: 'Amazon SES' }).click();
  const connection = page.getByTestId('connection-page');
  await connection.getByLabel(/^Address of the mail queue/).fill(ses.queueUrl(queue));
  await connection.getByLabel(/^Mail bucket/).fill(actual);
  await connection.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(connection.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await connection.getByTestId('receiving-of').getByRole('link', { name }).click();
  await page.waitForTimeout(5_100);
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(setUp).toContainText('Nothing is missing there. It was set up by hand.');
  await expect(page.getByTestId('receiving-page').getByText('Waiting for its MX record', { exact: true })).toBeVisible();
});

test('a region that cannot receive is said before anything is tried, on the form and on the connection', async ({ page, request }) => {
  const s = await seed(request);
  const connectionId = await s.connect('eu-central-2', 'SES Zurich');
  await signIn(page);
  await page.goto(s.at(`connections&open=${connectionId}`));
  const own = page.getByTestId('receiving-of');
  await expect(own).toContainText('does not receive mail in its region, eu-central-2');
  await expect(own.getByRole('link', { name: 'Add a receiving domain' })).toHaveCount(0);
  await page.goto(s.at(`domains&open=new-receiving-domain`));
  await expect(page.getByLabel('Connection').locator('option:checked')).toHaveText('SES Zurich, which cannot receive');
  await expect(page.getByRole('note')).toContainText('such as eu-west-1 or us-east-1');
  await page.getByLabel('Domain', { exact: true }).fill('help.example.com');
  await expect(page.getByRole('button', { name: 'Add the domain' })).toBeDisabled();

  // The test connection can, for a name that nobody owns.
  await page.getByLabel('Connection').selectOption({ label: 'Test connection' });
  await expect(page.getByRole('note')).toContainText('receives nothing from outside');
  await page.getByLabel('Domain', { exact: true }).fill(s.name('try'));
  await page.getByRole('button', { name: 'Add the domain' }).click();
  await expect(page.getByTestId('receiving-page').getByText('Receives mail', { exact: true })).toBeVisible();
});

test('Resend: the domain it needs, no record before the set-up, what it still waits for, and what is left once it is deleted', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request);
  const name = s.name('in');
  const { id: connectionId } = await s.api('/connections', { name: 'Resend', provider: 'resend', settings: { apiKey: FULL_KEY } });
  const { id } = await s.api('/receiving-domains', { connectionId, domain: name });
  await signIn(page);
  await page.goto(s.at(`domains&open=${id}`));
  const one = page.getByTestId('receiving-page');
  await expect(one.getByTestId('receiving-set-up')).toContainText(`This Resend account has no domain ${name}`);
  await expect(one.getByTestId('receiving-set-up').getByRole('link', { name: `Add ${name} as a sending domain` }).first()).toHaveAttribute('href', new RegExp(`open=new-domain.*on=${connectionId}|on=${connectionId}.*open=new-domain`));
  await expect(one.getByTestId('receiving-record')).toContainText('the record to create is shown here');
  await expect(one.getByTestId('dns-record')).toHaveCount(0);

  resend.domains = [domainOf(name, { capabilities: { sending: 'enabled', receiving: 'disabled' } })];
  await one.getByRole('button', { name: 'Set up receiving' }).click();
  await expect(one.getByTestId('dns-record')).toContainText('inbound-smtp.us-east-1.amazonaws.com', { timeout: 20_000 });
  // What Resend waits for is the record, and nothing is left to set up.
  await expect(one.getByText('Waiting for its MX record', { exact: true })).toBeVisible();
  await expect(one.getByTestId('receiving-set-up')).toContainText('Resend has not found the MX record');
  await expect(one.getByRole('button', { name: 'Set up receiving' })).toHaveCount(0);

  // The page of the domain says what the check of the connection knows of mail that could not be opened.
  await query(`update email_connections set state_reasons = '[{"code":"receiving_unread","message":"Inlet could not open 2 messages."}]' where id = $1`, [connectionId]);
  await page.reload();
  await expect(one.getByTestId('received')).toContainText('Inlet could not open 2 messages.');

  // It only receives, so Resend cannot switch it off: a person deletes it there. The record too is theirs.
  (resend.domains[0]!.capabilities as Json).sending = 'disabled';
  dns.set(name, { MX: ['inbound-smtp.us-east-1.amazonaws.com'] });
  await page.waitForTimeout(5_100);
  await one.getByRole('button', { name: 'Check now' }).click();
  await expect(one.getByRole('heading', { name: 'Its MX record is in place' })).toBeVisible();
  await one.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  const gone = page.getByTestId('receiving-deleted');
  await expect(gone.getByRole('heading', { name: `${name} is deleted` })).toBeFocused();
  await expect(gone).toContainText(`domain that only receives ${name}`);
  await expect(gone).toContainText(`${name} MX 10 inbound-smtp.us-east-1.amazonaws.com`);
});

test('mail for unknown addresses is counted, a lost record is said where one looks, and a domain in use is not deleted', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request);
  const name = s.name('help');
  const id = await receiving(s, await s.connect(), name);
  await query(`update email_receiving_domains set unknown_mail = 1204, last_mail_at = now() - interval '2 hours' where id = $1`, [id]);
  await signIn(page);
  await page.goto(s.at('domains'));
  await expect(page.getByTestId('receiving-row')).toContainText('1,204 to unknown addresses');
  await page.getByTestId('receiving-row').getByRole('link').click();
  const one = page.getByTestId('receiving-page');
  await expect(one.getByTestId('received')).toContainText('1,204 messages, deleted unread');

  dns.set(name, { MX: ['mx.elsewhere.example'] });
  await page.waitForTimeout(5_100);
  await one.getByRole('button', { name: 'Check now' }).click();
  await expect(one.getByRole('note')).toContainText(`The mail of ${name} goes to mx.elsewhere.example now, and not to ${MX}.`);
  await page.goto(s.at('health'));
  await page.getByTestId('incidents-open').getByRole('link', { name: 'Open the receiving domain' }).click();
  await expect(one.getByRole('heading', { name, level: 2 })).toBeVisible();
  await page.goto(`/email-databases/${s.databaseId}?tab=messages`);
  await page.getByTestId('attention').getByRole('link', { name: 'Open the receiving domain' }).click();
  await expect(one.getByRole('heading', { name, level: 2 })).toBeVisible();

  const support = (await (await request.post(`/v1/projects/${s.projectId}/support-databases`, { data: { name: 'Mobile support' } })).json()).id as string;
  await query('update support_databases set receiving_domain_id = $1 where id = $2', [id, support]);
  await one.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('is used by the support database Mobile support');
  await page.keyboard.press('Escape');
  await expect(one.getByRole('button', { name: 'Delete', exact: true })).toBeFocused();
});

test('a Creator checks, a Viewer reads, and neither sees a button that would be refused', async ({ browser, request }) => {
  const s = await seed(request);
  const connectionId = await s.connect();
  const [busy, half] = [s.name('shop'), s.name('help')];
  dns.set(busy, { MX: ['mx1.mailboxes.example'] });
  const { id } = await s.api('/receiving-domains', { connectionId, domain: busy });
  await s.api('/receiving-domains', { connectionId, domain: half });
  for (const role of ['creator', 'viewer'] as const) {
    const page = await as(browser, request, s, role);
    // Nothing the page asks for by itself is refused either.
    const refused: string[] = [];
    page.on('response', (response) => void (response.status() === 403 && refused.push(response.url())));
    await page.goto(s.at('domains'));
    await expect(page.getByTestId('receiving-row')).toHaveCount(2);
    await expect(page.getByRole('link', { name: 'Add a receiving domain' })).toHaveCount(0);
    await page.getByRole('link', { name: busy, exact: true }).click();
    const one = page.getByTestId('receiving-page');
    await expect(one.getByRole('note').first()).toContainText('has mail already');
    await expect(one.getByTestId('dns-record')).toContainText(MX);
    await expect(one).toContainText('Only an Admin can set it up.');
    await expect(one.getByRole('button', { name: /Set up|instead|Delete/ })).toHaveCount(0);
    await expect(one.getByRole('button', { name: 'Check now' })).toHaveCount(role === 'creator' ? 1 : 0);
    await page.goto(s.at('domains&open=new-receiving-domain'));
    await expect(page.getByText('An Admin adds receiving domains')).toBeVisible();
    expect(refused, role).toEqual([]);
    await page.context().close();
  }
  expect(id).toMatch(/^rcd_/);
});

test('with the keyboard alone: added, set up, its record copied, deleted', async ({ page, request }) => {
  test.setTimeout(90_000);
  const s = await seed(request);
  await s.connect();
  const name = s.name('keys');
  await signIn(page);
  await page.goto(s.at('domains'));
  const reach = async (target: Locator) => {
    await expect(target).toBeVisible();
    for (let i = 0; i < 80; i += 1) {
      if (await target.evaluate((one) => one === document.activeElement)) return;
      await page.keyboard.press('Tab');
    }
    throw new Error(`not reached with Tab: ${target}`);
  };
  await reach(page.getByRole('link', { name: 'Add a receiving domain' }));
  await page.keyboard.press('Enter');
  await reach(page.getByLabel('Domain', { exact: true }));
  await page.keyboard.type(name);
  await page.keyboard.press('Enter');
  const one = page.getByTestId('receiving-page');
  await expect(one.getByRole('heading', { name, level: 2 })).toBeFocused();
  await reach(one.getByRole('button', { name: 'Set up receiving' }));
  await page.keyboard.press('Enter');
  await expect(one.getByRole('heading', { name: 'Amazon SES takes its mail' })).toBeFocused({ timeout: 20_000 });
  await reach(one.getByRole('button', { name: 'Copy the value of the record MX' }));
  await page.keyboard.press('Enter');
  expect(await copied(page)).toBe(MX);
  await reach(one.getByRole('button', { name: 'Delete', exact: true }));
  await page.keyboard.press('Enter');
  await reach(page.getByRole('dialog').getByRole('button', { name: 'Delete' }));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: `${name} is deleted` })).toBeFocused();
  expect(ses.brings(name)).toBe(false);
});

test('every screen, in both themes, wide and on a phone', async ({ page, request }) => {
  test.setTimeout(240_000);
  const s = await seed(request);
  const connectionId = await s.connect();
  const cannot = await s.connect('eu-central-2', 'SES Zurich');
  const works = await receiving(s, connectionId, s.name('help'));
  await query(`update email_receiving_domains set unknown_mail = 1204, last_mail_at = now() - interval '2 hours' where id = $1`, [works]);
  dns.set(s.name('shop'), { MX: ['10 mx1.mailboxes.example', '20 mx2.mailboxes.example'] });
  const { id: busy } = await s.api('/receiving-domains', { connectionId, domain: s.name('shop') });
  const { id: waits } = await s.api('/receiving-domains', { connectionId, domain: `a-rather-long-name-of-a-domain.${s.name('waits')}` });
  ses.identities.delete('example.com');
  const { id: lost } = await s.api('/receiving-domains', { connectionId, domain: s.name('lost') });
  await query(`update email_receiving_domains set state = 'lost', next_check_at = now() + interval '1 day' where id = $1`, [lost]);
  await signIn(page);
  const problems: string[] = [];
  for (const theme of ['light', 'dark'])
    for (const width of [1440, 390, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => localStorage.setItem('inlet-theme', value), theme);
      for (const [name, search] of [['list', 'domains'], ['new', 'domains&open=new-receiving-domain'], ['new-cannot', `domains&open=new-receiving-domain&on=${cannot}`], ['works', `domains&open=${works}`], ['busy', `domains&open=${busy}`], ['waits', `domains&open=${waits}`], ['lost', `domains&open=${lost}`], ['connection', `connections&open=${connectionId}`], ['connection-cannot', `connections&open=${cannot}`]] as const) {
        await page.goto(s.at(search));
        await page.waitForLoadState('networkidle');
        await expect(page.locator('main .animate-pulse')).toHaveCount(0);
        problems.push(...(await page.evaluate(unreadable)).map((one) => `${name}, ${theme}, ${width}: ${one}`));
        await page.screenshot({ path: test.info().outputPath(`${width}-${theme}-${name}.png`), fullPage: true, animations: 'disabled' });
      }
    }
  expect(problems).toEqual([]);
});
